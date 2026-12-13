/**
 * #217 c5b3 (docs/design/auth-sharding.md §6.6, §18 c5b row): SSO tenants homed by email, on four in-process Auth
 * shards (`directory-harness.ts`: real Better Auth and `@better-auth/sso` on Ember's adapter and router). A provider
 * registered by an organization's owner lives on O (the organization's shard), found anywhere through the directory by
 * its id, or by its domain through the SSO domain index (#402). Each request goes where the Worker sends it: `routeRequest` names the shard (the start by the
 * email, D(email); IdP-initiated SAML by the provider, O), and the shard's own redirect to an existing user's home is
 * the directory's owner (asserted, then followed, as `sendRouted` does).
 *
 * - SP-initiated, a new user: the start runs on D(email), reads the provider from O by its domain, and the callback
 *   (the flow cookie's shard: the same) creates the user there, its member row provisioned on O;
 * - SP-initiated, an existing user homed on H ≠ D(email): the start is redirected to H, the account linked there;
 * - IdP-initiated, a new user: created on O (§6.6: the only shard that finds the provider); an existing user homed on
 *   H: the account linked on H (c3b's re-run);
 * - what stays served answers as at N = 1, a true N = 1 (`plain`: no layout, no router): a start for an organization
 *   with no provider, another organization's provider for a mismatched email, `/sso/providers` and the register's
 *   `providersLimit` count (D-97's two scatters);
 * - #402 (D-99): a start by domain alone runs on its domain's shard (`sso-start:` + domain), not O; its new user claims its email in the
 *   directory there, and a second sign-up with that email on another shard is refused as at N = 1;
 * - #402 (D-99): the start's scan of every provider (an email whose domain has no exact provider: sso's subdomain
 *   match) is answered from the SSO domain index as at N = 1; the verified-domain paging outside a social callback is
 *   still refused (`AuthNotRoutable`). `shard-sso-domains.test.ts` holds the index's own matrix.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sso } from "@better-auth/sso";
import { organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { importPlaceKey, shardOf } from "../../src/routing.ts";
import { routeRequest, type RouteHost } from "../../src/shards/route.ts";
import type { RouteTrace } from "../../src/shards/flag.ts";
import { IDP } from "../plugins/fakes.ts";
import { cluster, KEY, ORIGIN, pluginsConfig, type Cluster } from "./directory-harness.ts";

const PASSWORD = "password-1234";
const N = 4;
const HERE = dirname(fileURLToPath(import.meta.url));
const SAML_CERT = readFileSync(join(HERE, "../plugins/fixtures/saml-idp.crt"), "utf8");
const SAML_KEY = readFileSync(join(HERE, "../plugins/fixtures/saml-idp.key"), "utf8");
const SAML_IDP = `${IDP}/saml`;
const SAML_ENTRY = `${IDP}/saml/sso`;
const PROVIDER = "corp-saml";
const DOMAIN = "corp.test";

/** The Worker's routing (`routeRequest`), over the cluster's place key: only the shard it names is used here. */
const host: RouteHost = {
  n: N,
  project: "acme",
  apiKeyHeader: "x-api-key",
  placeKey: () => importPlaceKey(KEY),
  secret: () => "unused",
  stub: () => {
    throw new Error("routeRequest calls no shard");
  },
};

/** N shards; at n = 1 a true N = 1 (`plain`: the Auth DO with no layout, no router), the baseline. */
async function world(n: number, providersLimit?: number, findManyLimit?: number) {
  const traces: Array<[number, RouteTrace]> = [];
  const config = pluginsConfig({ ...(findManyLimit ? { advanced: { database: { defaultFindManyLimit: findManyLimit } } } : {}), plugins: [organization({ async sendInvitationEmail() {} }), sso({ saml: { allowIdpInitiated: true }, domainVerification: { enabled: true }, ...(providersLimit ? { providersLimit } : {}) })] });
  const c = await cluster(n, n === 1 ? { config, plain: true } : { config, router: { trace: (k, t) => void traces.push([k, t]) }, withReferences: true });
  return { c, traces };
}

/** A browser: its cookies, and its requests to the shard named. */
class Browser {
  jar = new Map<string, string>();
  constructor(readonly c: Cluster) {}
  request(path: string, o: { body?: unknown; form?: Record<string, string> } = {}) {
    const headers = new Headers({ origin: ORIGIN });
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    let body: string | undefined;
    if (o.form) {
      headers.set("content-type", "application/x-www-form-urlencoded");
      body = new URLSearchParams(o.form).toString();
    } else if (o.body !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(o.body);
    }
    return new Request(new URL(`/api/auth${path}`, ORIGIN), { method: body === undefined ? "GET" : "POST", headers, ...(body === undefined ? {} : { body }), redirect: "manual" });
  }
  async send(shard: number, request: Request) {
    const res = await this.c.handle(shard, request);
    for (const s of res.headers.getSetCookie()) {
      const [pair] = s.split(";");
      const at = pair!.indexOf("=");
      const v = pair!.slice(at + 1);
      if (v) this.jar.set(pair!.slice(0, at), v);
      else this.jar.delete(pair!.slice(0, at));
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, text, json, location: res.headers.get("location") };
  }
}

/** The shard the Worker reaches first for `request` (`route`: the table's row). */
const routed = async (request: Request, route: string) => (await routeRequest(host, request.clone(), route, {})).shard;

/** The SAML parties of provider `PROVIDER`: the SP as sso derives it, and the fake IdP signing its responses. */
async function saml() {
  const mod = await import("samlify");
  const samlify = (mod as unknown as { default?: typeof mod }).default ?? mod;
  const acs = `${ORIGIN}/api/auth/sso/saml2/sp/acs/${PROVIDER}`;
  const spEntity = `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${PROVIDER}`;
  const sp = samlify.ServiceProvider({ entityID: spEntity, assertionConsumerService: [{ Binding: samlify.Constants.namespace.binding.post, Location: acs }], wantAssertionsSigned: true });
  const idp = samlify.IdentityProvider({ entityID: SAML_IDP, privateKey: SAML_KEY, signingCert: SAML_CERT, singleSignOnService: [{ Binding: samlify.Constants.namespace.binding.redirect, Location: SAML_ENTRY }] });
  return {
    spEntity,
    response: async (email: string) => ({ SAMLResponse: (await idp.createLoginResponse(sp, { extract: { request: { id: "" } } } as never, "post", { email })).context }),
  };
}

/** An organization on shard `o`, its owner homed there, with provider `PROVIDER` registered by the owner (on O). */
async function tenant(c: Cluster, o: number) {
  const owner = new Browser(c);
  expect((await owner.send(o, owner.request("/sign-up/email", { body: { email: "owner@example.com", password: PASSWORD, name: "Owner" } }))).status).toBe(200);
  const org = (await owner.send(o, owner.request("/organization/create", { body: { name: "Corp", slug: "corp" } }))).json as { id: string };
  const { spEntity } = await saml();
  const reg = owner.request("/sso/register", {
    body: {
      providerId: PROVIDER,
      issuer: SAML_IDP,
      domain: DOMAIN,
      organizationId: org.id,
      samlConfig: { entryPoint: SAML_ENTRY, cert: SAML_CERT, callbackUrl: "/home", idpMetadata: { entityID: SAML_IDP }, spMetadata: { entityID: spEntity }, wantAssertionsSigned: true },
    },
  });
  if (c.n === N) expect(await routed(reg, "/sso/register")).toBe(o);
  const r = await owner.send(o, reg);
  expect(r.status, r.text).toBe(200);
  // Better Auth links an SSO identity to an existing user only through a provider whose domain is verified.
  c.shards[o]!.store.sql.exec(`UPDATE "ssoProvider" SET "domainVerified" = 1 WHERE "providerId" = ?`, PROVIDER);
  return org.id;
}

/** An email of `DOMAIN` whose directory shard is `d` (drawn deterministically: the cluster's place key is fixed). */
async function emailAt(c: Cluster, d: number, prefix: string) {
  for (let i = 0; i < 512; i++) {
    const e = `${prefix}-${i}@${DOMAIN}`;
    if ((await c.dirOf("email", e)) === d) return e;
  }
  throw new Error(`shard-sso-email: no email among 512 on directory shard ${d}`);
}

const userOn = (c: Cluster, k: number, email: string) => c.shards[k]!.store.peek(`SELECT "id" FROM "user" WHERE "email" = ?`, email) as Array<{ id: string }>;
const memberOn = (c: Cluster, k: number, userId: string) => c.shards[k]!.store.peek(`SELECT "organizationId", "role" FROM "member" WHERE "userId" = ?`, userId);

describe("SSO tenants homed by email at N = 4 (§6.6, #217 c5b3)", () => {
  it("SP-initiated, a new user: the start runs on D(email) and reads the provider from O by its domain; the callback creates the user there, the member on O", async () => {
    const { c, traces } = await world(N);
    const O = 2;
    const org = await tenant(c, O);
    expect(shardOf(org, N)).toBe(O);
    const D = 1;
    const email = await emailAt(c, D, "new");
    const b = new Browser(c);
    const start = b.request("/sign-in/sso", { body: { email, callbackURL: "/home" } });
    expect(await routed(start, "/sign-in/sso")).toBe(D);
    traces.length = 0;
    const s = await b.send(D, start);
    expect(s.status, s.text).toBe(200);
    expect(String(s.json.url)).toContain(SAML_ENTRY);
    // The provider found by its domain through the SSO domain index (#402), then read on O.
    expect(traces.filter(([, t]) => t.model === "ssoProvider").map(([k, t]) => `${k}:${t.op}>${Array.isArray(t.to) ? t.to.join(",") : t.to}`)).toEqual([`${D}:findOne>index`]);
    // The callback comes back to the start's shard (the flow cookie's, §3.1).
    const done = await b.send(D, b.request(`/sso/saml2/sp/acs/${PROVIDER}`, { form: await (await saml()).response(email) }));
    expect(done.status, done.text).toBe(302);
    const [u] = userOn(c, D, email);
    expect(shardOf(u!.id, N)).toBe(D);
    for (const k of [0, 1, 2, 3]) if (k !== D) expect(userOn(c, k, email), `user on ${k}`).toEqual([]);
    expect(memberOn(c, O, u!.id)).toEqual([{ organizationId: org, role: "member" }]);
    expect(c.shards[D]!.store.peek(`SELECT "shard", "live" FROM "_ember_auth_refs" WHERE "userId" = ?`, u!.id)).toEqual([{ shard: O, live: 1 }]);
    expect(c.inTx).toEqual([]);
  });

  it("#402: a start by domain alone runs on its domain's shard, not O; its new user claims its email there, and a sign-up with that email on another shard is refused as at N = 1", async () => {
    const answers: unknown[] = [];
    for (const n of [1, N]) {
      const { c } = await world(n);
      const b = new Browser(c);
      const start = b.request("/sign-in/sso", { body: { domain: DOMAIN, callbackURL: "/home" } });
      // The Worker's route: the domain's own shard, S (no directory entry redirects it to O); O away from it.
      const S = n === 1 ? 0 : await routed(start, "/sign-in/sso");
      const O = n === 1 ? 0 : (S + 1) % N;
      await tenant(c, O);
      // An email whose directory shard is neither S nor O, and a third shard for the second sign-up.
      const D = n === 1 ? 0 : [0, 1, 2, 3].find((k) => k !== S && k !== O)!;
      const email = n === 1 ? `domain-only@${DOMAIN}` : await emailAt(c, D, "domain-only");
      const X = n === 1 ? 0 : [0, 1, 2, 3].find((k) => k !== S && k !== D)!;
      const s = await b.send(S, start);
      expect(s.status, s.text).toBe(200);
      const done = await b.send(S, b.request(`/sso/saml2/sp/acs/${PROVIDER}`, { form: await (await saml()).response(email) }));
      expect(done.status, done.text).toBe(302);
      const [u] = userOn(c, S, email);
      expect(u, "the user on the start's shard").toBeDefined();
      if (n === N) {
        expect(shardOf(u!.id, N)).toBe(S);
        // The email's entry on D(email): homed on S, owned by the user (pending until its confirm arrives).
        expect(c.shards[D]!.store.peek(`SELECT "home", "owner" FROM "_ember_auth_dir" WHERE "kind" = 'email' AND "key" = ?`, email)).toEqual([{ home: S, owner: u!.id }]);
      }
      const again = new Browser(c);
      const r = await again.send(X, again.request("/sign-up/email", { body: { email, password: PASSWORD, name: "Again" } }));
      if (n === N) {
        await c.alarms({ rounds: 2, all: true });
        expect(c.shards[D]!.store.peek(`SELECT "home", "state", "owner" FROM "_ember_auth_dir" WHERE "kind" = 'email' AND "key" = ?`, email)).toEqual([{ home: S, state: 2, owner: u!.id }]);
      }
      answers.push([s.status, done.status, r.status, r.json?.code, c.shards.flatMap((sh) => userOn(c, sh.self, email)).length]);
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[0]).toEqual([200, 302, 422, "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", 1]);
  });

  it("SP-initiated, an existing user homed on H ≠ D(email): the start goes to D(email), whose owner is H; served on H, the account linked there", async () => {
    const { c } = await world(N);
    const O = 2;
    const org = await tenant(c, O);
    // D(email) away from H, O and the provider id's directory shard: a start routed by the provider is told apart.
    const H = 3;
    const viaProvider = await c.dirOf("ssoProvider", PROVIDER);
    const D = [0, 1].find((k) => k !== viaProvider)!;
    const email = await emailAt(c, D, "old");
    const existing = await c.call(H, "signUpEmail", { body: { email, password: PASSWORD, name: "Existing" } });
    c.shards[H]!.store.sql.exec(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`, existing.user.id);
    const b = new Browser(c);
    const start = b.request("/sign-in/sso", { body: { email, providerId: PROVIDER, callbackURL: "/home" } });
    // The Worker reaches D(email) first; its directory names the owner, homed on H: the one redirect (§3.2).
    expect(await routed(start, "/sign-in/sso")).toBe(D);
    expect(c.shards[D]!.store.peek(`SELECT "home" FROM "_ember_auth_dir" WHERE "kind" = 'email' AND "key" = ?`, email)).toEqual([{ home: H }]);
    const s = await b.send(H, start);
    expect(s.status, s.text).toBe(200);
    const done = await b.send(H, b.request(`/sso/saml2/sp/acs/${PROVIDER}`, { form: await (await saml()).response(email) }));
    expect(done.status, done.text).toBe(302);
    expect(userOn(c, H, email)).toEqual([{ id: existing.user.id }]);
    expect(c.shards[H]!.store.peek(`SELECT "providerId" FROM "account" WHERE "userId" = ? ORDER BY "providerId"`, existing.user.id)).toEqual([{ providerId: PROVIDER }, { providerId: "credential" }]);
    expect(memberOn(c, O, existing.user.id)).toEqual([{ organizationId: org, role: "member" }]);
    for (const k of [0, 1, 2]) expect(c.shards[k]!.store.peek(`SELECT COUNT(*) AS n FROM "account" WHERE "providerId" = ?`, PROVIDER), `account on ${k}`).toEqual([{ n: 0 }]);
    expect(c.inTx).toEqual([]);
  });

  it("IdP-initiated: routed by the provider to O; a new user is created on O, an existing one homed on H gets its account on H", async () => {
    const { c } = await world(N);
    const O = 2;
    const org = await tenant(c, O);
    const { response } = await saml();
    const fresh = await emailAt(c, 1, "idp-new");
    const b = new Browser(c);
    const acs = b.request(`/sso/saml2/sp/acs/${PROVIDER}`, { form: await response(fresh) });
    // The Worker reaches the provider id's directory shard, whose owner is homed on O: the one redirect (§3.2).
    const d = await routed(acs, `/sso/saml2/sp/acs/:providerId`);
    expect(d).toBe(await c.dirOf("ssoProvider", PROVIDER));
    expect(c.shards[d]!.store.peek(`SELECT "home" FROM "_ember_auth_dir" WHERE "kind" = 'ssoProvider' AND "key" = ?`, PROVIDER)).toEqual([{ home: O }]);
    const done = await b.send(O, acs);
    expect(done.status, done.text).toBe(302);
    const [u] = userOn(c, O, fresh);
    expect(shardOf(u!.id, N)).toBe(O);
    expect(memberOn(c, O, u!.id)).toEqual([{ organizationId: org, role: "member" }]);

    const H = 3;
    const email = await emailAt(c, 0, "idp-old");
    const existing = await c.call(H, "signUpEmail", { body: { email, password: PASSWORD, name: "Existing" } });
    c.shards[H]!.store.sql.exec(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`, existing.user.id);
    const again = await new Browser(c).send(O, b.request(`/sso/saml2/sp/acs/${PROVIDER}`, { form: await response(email) }));
    expect(again.status, again.text).toBe(302);
    expect(c.shards[H]!.store.peek(`SELECT "providerId" FROM "account" WHERE "userId" = ? ORDER BY "providerId"`, existing.user.id)).toEqual([{ providerId: PROVIDER }, { providerId: "credential" }]);
    expect(userOn(c, O, email)).toEqual([]);
    expect(memberOn(c, O, existing.user.id)).toEqual([{ organizationId: org, role: "member" }]);
    expect(c.inTx).toEqual([]);
  });

  it("what stays served answers as at N = 1 (no router): an organization with no provider, another organization's provider for a mismatched email and its callback", async () => {
    const answers: unknown[] = [];
    for (const n of [1, N]) {
      const { c } = await world(n);
      const at = (k: number) => (n === 1 ? 0 : k);
      await tenant(c, at(2));
      // A second organization, on 3 at N = 4, with no provider.
      const other = new Browser(c);
      await other.send(at(3), other.request("/sign-up/email", { body: { email: "other@example.com", password: PASSWORD, name: "Other" } }));
      expect((await other.send(at(3), other.request("/organization/create", { body: { name: "Bare", slug: "bare" } }))).status).toBe(200);
      const out: unknown[] = [];
      const b = new Browser(c);
      const bare = b.request("/sign-in/sso", { body: { organizationSlug: "bare", callbackURL: "/home" } });
      const r = await b.send(n === 1 ? 0 : await routed(bare, "/sign-in/sso"), bare);
      out.push([r.status, r.json?.code ?? r.json?.message ?? r.text]);
      // corp.test's provider named for an email of another domain: the start, then the IdP's answer for that email.
      const email = "someone@elsewhere.test";
      const m = new Browser(c);
      const start = m.request("/sign-in/sso", { body: { email, providerId: PROVIDER, callbackURL: "/home" } });
      const k = n === 1 ? 0 : await routed(start, "/sign-in/sso");
      const s = await m.send(k, start);
      out.push([s.status, s.json?.code ?? s.json?.message ?? (s.json?.url ? "url" : s.text)]);
      const done = await m.send(k, m.request(`/sso/saml2/sp/acs/${PROVIDER}`, { form: await (await saml()).response(email) }));
      out.push([done.status, done.location?.replace(/\?.*$/, "") ?? done.text, c.shards.flatMap((sh) => userOn(c, sh.self, email)).length]);
      answers.push(out);
    }
    expect(answers[1]).toEqual(answers[0]);
    // Better Auth's own answer at N = 1: the named provider serves an email outside its domain (one user, signed in).
    expect(answers[0]).toEqual([[404, "No provider found for the issuer"], [200, "url"], [302, "/home", 1]]);
  });

  it("#402: the start's scan of every provider is answered from the SSO domain index as at N = 1; the verified-domain paging outside a callback stays refused", async () => {
    const answers: unknown[] = [];
    for (const n of [1, N]) {
      const { c, traces } = await world(n);
      await tenant(c, n === 1 ? 0 : 2);
      // An email whose domain has no exact provider: sso scans every provider for a suffix match (eu.corp.test finds
      // corp.test's); at N = 4 the index's suffixes, on the start's shard, then the one provider read on its home.
      const out: unknown[] = [];
      for (const email of ["someone@elsewhere.test", `someone@eu.${DOMAIN}`]) {
        const b = new Browser(c);
        const start = b.request("/sign-in/sso", { body: { email, callbackURL: "/home" } });
        const k = n === 1 ? 0 : await routed(start, "/sign-in/sso");
        traces.length = 0;
        const r = await b.send(k, start);
        out.push([r.status, r.json?.url ? new URL(String(r.json.url)).origin + new URL(String(r.json.url)).pathname : (r.json?.message ?? r.text)]);
        if (n === N) expect(traces.filter(([, t]) => t.model === "ssoProvider").map(([at, t]) => `${at}:${t.op}>${Array.isArray(t.to) ? t.to.join(",") : t.to}`)).toEqual([`${k}:findOne>index`, `${k}:findMany>index`]);
      }
      answers.push(out);
      if (n === 1) continue;
      // sso's `findVerifiedDomainProviders` outside a social callback (no canonical user read first): refused, unread.
      traces.length = 0;
      const read = c.inRequest(1, [], async (s) => {
        const ctx = (await s.auth.$context) as unknown as { adapter: { findMany(a: unknown): Promise<unknown[]> } };
        return ctx.adapter.findMany({ model: "ssoProvider", where: [{ field: "domainVerified", value: true }], limit: 100, offset: 0, sortBy: { field: "providerId", direction: "asc" } });
      });
      await expect(read).rejects.toMatchObject({ name: "AuthNotRoutable" });
      expect(traces.map(([at, t]) => `${at}:${t.model}:${t.op}>${String(t.to)}`)).toEqual(["1:ssoProvider:findMany>refused"]);
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[0]).toEqual([[404, "No provider found for the issuer"], [200, SAML_ENTRY]]);
  });

  it.each([
    [undefined, ["p-z", "p-a", "p-m", "p-org"]],
    // A page of 2 (Better Auth's `defaultFindManyLimit`): N = 1's first two rows; at N = 4 the merge is cut to them.
    [2, ["p-z", "p-a"]],
  ] as const)("/sso/providers reads every shard's providers (D-97's scatter), a page of %s: the list is N = 1's, each shard's in its insertion order", async (limit, expected) => {
    const lists: unknown[] = [];
    for (const n of [1, N]) {
      const { c, traces } = await world(n, undefined, limit);
      const at = (k: number) => (n === 1 ? 0 : k);
      // The caller owns an organization on 3 and providers of its own (on its home, 1); others' are not listed.
      const me = new Browser(c);
      expect((await me.send(at(1), me.request("/sign-up/email", { body: { email: "me@example.com", password: PASSWORD, name: "Me" } }))).status).toBe(200);
      const someone = new Browser(c);
      expect((await someone.send(at(3), someone.request("/sign-up/email", { body: { email: "w@example.com", password: PASSWORD, name: "W" } }))).status).toBe(200);
      const org = (await someone.send(at(3), someone.request("/organization/create", { body: { name: "W", slug: "w" } }))).json as { id: string };
      await c.call(at(3), "addMember", { body: { userId: (await me.send(at(1), me.request("/get-session"))).json.user.id, organizationId: org.id, role: "admin" } });
      const register = (b: Browser, k: number, providerId: string, organizationId?: string) =>
        b.send(at(k), b.request("/sso/register", { body: { providerId, issuer: SAML_IDP, domain: `${providerId}.test`, ...(organizationId ? { organizationId } : {}), samlConfig: { entryPoint: SAML_ENTRY, cert: SAML_CERT, callbackUrl: "/home", idpMetadata: { entityID: SAML_IDP }, spMetadata: { entityID: `sp-${providerId}` } } } }));
      // Shard 1's in an order their ids do not sort in, then the organization's on 3.
      for (const id of ["p-z", "p-a", "p-m"]) expect((await register(me, 1, id)).status).toBe(200);
      expect((await register(someone, 3, "p-org", org.id)).status).toBe(200);
      expect((await register(someone, 3, "p-theirs")).status).toBe(200);
      traces.length = 0;
      const r = await me.send(at(1), me.request("/sso/providers"));
      expect(r.status, r.text).toBe(200);
      lists.push((r.json.providers as Array<{ providerId: string }>).map((p) => p.providerId));
      if (n === N) expect(traces.filter(([, t]) => t.model === "ssoProvider").map(([k, t]) => `${k}:${t.op}>${String(t.to)}`)).toEqual(["1:findMany>scatter"]);
    }
    expect(lists[1]).toEqual(lists[0]);
    expect(lists[0]).toEqual(expected);
  });

  it("sso's providersLimit counts a user's providers on every shard: an admin's second provider, for an organization on another shard, is refused as at N = 1", async () => {
    const answers: unknown[] = [];
    for (const n of [1, N]) {
      const { c } = await world(n, 1);
      const at = (k: number) => (n === 1 ? 0 : k);
      const owner = new Browser(c);
      expect((await owner.send(at(3), owner.request("/sign-up/email", { body: { email: "w@example.com", password: PASSWORD, name: "W" } }))).status).toBe(200);
      const org = (await owner.send(at(3), owner.request("/organization/create", { body: { name: "W", slug: "w" } }))).json as { id: string };
      const admin = new Browser(c);
      const up = await admin.send(at(1), admin.request("/sign-up/email", { body: { email: "u@example.com", password: PASSWORD, name: "U" } }));
      await c.call(at(3), "addMember", { body: { userId: up.json.user.id, organizationId: org.id, role: "admin" } });
      const register = (providerId: string, organizationId?: string) =>
        admin.request("/sso/register", { body: { providerId, issuer: SAML_IDP, domain: `${providerId}.test`, ...(organizationId ? { organizationId } : {}), samlConfig: { entryPoint: SAML_ENTRY, cert: SAML_CERT, callbackUrl: "/home", idpMetadata: { entityID: SAML_IDP }, spMetadata: { entityID: `sp-${providerId}` } } } });
      // The first on the admin's home (1), the second for the organization, on its shard (3).
      expect((await admin.send(at(1), register("mine"))).status).toBe(200);
      const second = await admin.send(at(3), register("theirs", org.id));
      answers.push([second.status, second.json?.message]);
      expect(c.shards[at(3)]!.store.peek(`SELECT COUNT(*) AS n FROM "ssoProvider" WHERE "providerId" = 'theirs'`)).toEqual([{ n: 0 }]);
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[0]).toEqual([403, "You have reached the maximum number of SSO providers"]);
  });
});
