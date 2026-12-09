/**
 * #217 c3a, SSO on two Auth shards (docs/design/auth-sharding.md §4.2, §18 c3a row as amended by D-76 Q1):
 *
 * - an SSO sign-in (IdP-initiated SAML, a new user) whose provider provisions an organization on another shard: the
 *   provisioning write runs after the sign-in's transaction committed; when it fails, the answer is a 500
 *   `AuthRemoteUnavailable`, the user and account stay committed, and a retried sign-in provisions the member. (Not
 *   OIDC: sso 1.7.28 refuses a `defaultSSO` OIDC provider bound to an organization at its callback, since the start
 *   leaves `organizationId` out of the provider's fingerprint, and a registered provider's row lives on O, which the
 *   callback's transaction reads: c3b.)
 * - IdP-initiated SAML for an existing user homed on another shard: refused cleanly in c3a, it signs in with c3b's
 *   re-run (D-76): its transaction's reads of H are needs, and the account link is written first on H (D-77).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sso } from "@better-auth/sso";
import { organization } from "better-auth/plugins";
import { describe, expect, it, vi } from "vitest";
import { shardOf } from "../../src/routing.ts";
import { IDP } from "../plugins/fakes.ts";
import { cluster, ORIGIN, pluginsConfig, type Cluster, type RouterOptions } from "./directory-harness.ts";

const PASSWORD = "password-1234";
const HERE = dirname(fileURLToPath(import.meta.url));
const SAML_CERT = readFileSync(join(HERE, "../plugins/fixtures/saml-idp.crt"), "utf8");
const SAML_KEY = readFileSync(join(HERE, "../plugins/fixtures/saml-idp.key"), "utf8");
const SAML_IDP = `${IDP}/saml`;
const SAML_ENTRY = `${IDP}/saml/sso`;

/** A browser against one shard: its cookies, and its requests through the shard's handler (`Auth.handle`). */
class Browser {
  jar = new Map<string, string>();
  constructor(
    readonly c: Cluster,
    readonly shard: number,
  ) {}
  async req(path: string, o: { body?: unknown; form?: Record<string, string> } = {}) {
    const headers = new Headers({ origin: ORIGIN });
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    let body: BodyInit | undefined;
    if (o.form) {
      headers.set("content-type", "application/x-www-form-urlencoded");
      body = new URLSearchParams(o.form).toString();
    } else if (o.body !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(o.body);
    }
    const res = await this.c.handle(this.shard, new Request(new URL(path, ORIGIN), { method: body === undefined ? "GET" : "POST", headers, ...(body === undefined ? {} : { body }), redirect: "manual" }));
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
    return { status: res.status, headers: res.headers, text, json };
  }
}

/**
 * Two shards with the sso plugin, and the `defaultSSO` list its plugin holds (this cluster's own). `withReferences`:
 * the member tables' foreign key to the user table kept (the DDL before c5a); dropped by default (c3b's model).
 */
async function ssoCluster(extra: Parameters<typeof pluginsConfig>[0] = {}, router: RouterOptions = {}, withReferences = false) {
  const providers: Array<Record<string, unknown>> = [];
  const config = pluginsConfig({
    plugins: [organization({ async sendInvitationEmail() {} }), sso({ defaultSSO: providers as never, saml: { allowIdpInitiated: true } })],
    ...extra,
  });
  return { c: await cluster(2, { config, router, withReferences }), providers };
}

/** A `defaultSSO` SAML provider (bound to `organizationId` when given) and the fake IdP that signs its responses. */
async function samlParties(providers: Array<Record<string, unknown>>, providerId: string, organizationId?: string) {
  const mod = await import("samlify");
  const samlify = (mod as unknown as { default?: typeof mod }).default ?? mod;
  const acs = `${ORIGIN}/api/auth/sso/saml2/sp/acs/${providerId}`;
  const spEntity = `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${providerId}`;
  providers.push({
    providerId,
    domain: "corp.test",
    ...(organizationId ? { organizationId } : {}),
    samlConfig: { issuer: spEntity, entryPoint: SAML_ENTRY, cert: SAML_CERT, callbackUrl: "/home", idpMetadata: { entityID: SAML_IDP }, spMetadata: {}, wantAssertionsSigned: true },
  });
  const sp = samlify.ServiceProvider({ entityID: spEntity, assertionConsumerService: [{ Binding: samlify.Constants.namespace.binding.post, Location: acs }], wantAssertionsSigned: true });
  const idp = samlify.IdentityProvider({ entityID: SAML_IDP, privateKey: SAML_KEY, signingCert: SAML_CERT, singleSignOnService: [{ Binding: samlify.Constants.namespace.binding.redirect, Location: SAML_ENTRY }] });
  return { sp, idp, acs: new URL(acs).pathname };
}

describe("SSO on two Auth shards", () => {
  it("SSO provisioning on another shard fails after the commit: 500 AuthRemoteUnavailable, user and account kept; a retry provisions", async () => {
    const { c, providers } = await ssoCluster();
    const H = 1; // the ACS shard, where the new user is created
    const O = 0; // the organization's
    const owner = await c.call(O, "signUpEmail", { body: { email: "corp-owner@example.com", password: PASSWORD, name: "Owner" }, returnHeaders: true });
    const cookie = owner.headers.getSetCookie().map((s: string) => s.split(";")[0]).join("; ");
    const org = (await c.call(O, "createOrganization", { body: { name: "Corp", slug: "corp-sso-org" }, headers: new Headers({ cookie }) })) as { id: string };
    expect(shardOf(org.id, 2)).toBe(O);
    const providerId = "corp-saml-provisioned";
    const { idp: idpEntity, sp, acs } = await samlParties(providers, providerId, org.id);
    // Both keys of the sign-in (the email, the SAML account: its NameID, here the email) are directory-local on H, so
    // the sign-in's transaction reads only H; the provisioning on O runs after it, outside any transaction.
    // Drawn deterministically (the cluster's place key is fixed): the first such email.
    let email = "";
    for (let i = 0; i < 256 && !email; i++) {
      const e = `emp-${i}@corp.test`;
      if ((await c.dirOf("email", e)) === H && (await c.dirOf("account", `${providerId}\u001f${e}`)) === H) email = e;
    }
    if (!email) throw new Error("shard-router-sso: no email among 256 with both keys' directory shard on H (check KEY and N)");
    const signIn = async () => {
      const response = await idpEntity.createLoginResponse(sp, { extract: { request: { id: "" } } } as never, "post", { email });
      return new Browser(c, H).req(acs, { form: { SAMLResponse: response.context } });
    };

    c.fault = (call) => (call.op === "remote" && call.to === O ? "loss" : undefined);
    const failed = await signIn();
    c.fault = () => undefined;
    expect(failed.status, failed.text).toBe(500);
    expect(failed.json).toMatchObject({ code: "AuthRemoteUnavailable" });
    const users = c.shards[H]!.store.peek(`SELECT "id" FROM "user" WHERE "email" = ?`, email) as Array<{ id: string }>;
    expect(users).toHaveLength(1);
    expect(c.shards[H]!.store.peek(`SELECT "userId" FROM "account" WHERE "providerId" = ? AND "accountId" = ?`, providerId, email)).toEqual([{ userId: users[0]!.id }]);
    expect(c.shards[O]!.store.peek(`SELECT 1 FROM "member" WHERE "userId" = ?`, users[0]!.id)).toEqual([]);

    const retried = await signIn();
    expect(retried.status, retried.text).toBe(302);
    expect(c.shards[O]!.store.peek(`SELECT "organizationId", "role" FROM "member" WHERE "userId" = ?`, users[0]!.id)).toEqual([{ organizationId: org.id, role: "member" }]);
    expect(c.shards[H]!.store.peek(`SELECT "id" FROM "user" WHERE "email" = ?`, email)).toEqual(users);
  });

  it("the same sign-in whatever the directory shards of its email and account keys (X or H): the write-first re-run reaches its site, no AuthWriteFirstKept (review A3 on #376)", async () => {
    const H = 1;
    const X = 0;
    const seen: Record<string, unknown> = {};
    for (const [dEmail, dAccount] of [[H, H], [H, X], [X, H], [X, X]] as const) {
      const { c, providers } = await ssoCluster({}, { countRuns: true });
      let email = "";
      for (let i = 0; i < 512 && !email; i++) {
        const e = `saml-d${dEmail}${dAccount}-${i}@corp.test`;
        if ((await c.dirOf("email", e)) === dEmail && (await c.dirOf("account", `corp-saml\u001f${e}`)) === dAccount) email = e;
      }
      if (!email) throw new Error("shard-router-sso: no email among 512 with these directory shards (check KEY and N)");
      const existing = await c.call(H, "signUpEmail", { body: { email, password: PASSWORD, name: "Existing" } });
      const { idp: idpEntity, sp, acs } = await samlParties(providers, "corp-saml");
      providers[providers.length - 1]!.domainVerified = true;
      c.shards[H]!.store.sql.exec(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`, existing.user.id);
      const errors: string[] = [];
      const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void errors.push(a.map(String).join(" ")));
      const at = c.transactions.length;
      const response = await idpEntity.createLoginResponse(sp, { extract: { request: { id: "" } } } as never, "post", { email });
      const done = await new Browser(c, X).req(acs, { form: { SAMLResponse: response.context } });
      spy.mockRestore();
      expect(done.status, done.text).toBe(302);
      expect(c.shards[H]!.store.peek(`SELECT 1 FROM "account" WHERE "userId" = ? AND "providerId" = 'corp-saml'`, existing.user.id)).toHaveLength(1);
      seen[`D(email)=${dEmail === X ? "X" : "H"}, D(account)=${dAccount === X ? "X" : "H"}`] = { runs: c.transactions.slice(at).map((t) => t.runs), kept: errors.filter((e) => e.includes("AuthWriteFirstKept")) };
    }
    // At most 5 runs (§4.2's table): with D(account) = X the owner's lookup is answered here ("none", kept for the
    // re-runs), one need fewer. Before the fix, D(account) = X took 7 runs and left the write-first site.
    expect(seen).toEqual({
      "D(email)=H, D(account)=H": { runs: [5], kept: [] },
      "D(email)=H, D(account)=X": { runs: [4], kept: [] },
      "D(email)=X, D(account)=H": { runs: [5], kept: [] },
      "D(email)=X, D(account)=X": { runs: [4], kept: [] },
    });
  });

  it("LATER (#217 c5a): SSO's organization provisioning for a user homed off the organization's shard, foreign key in place: the sign-in commits on H, the member row is refused (AuthNotRoutable naming c5a), never SQLite's error (review B-2)", async () => {
    const { c, providers } = await ssoCluster({}, {}, true);
    const H = 1;
    const O = 0;
    const owner = await c.call(O, "signUpEmail", { body: { email: "corp-owner@example.com", password: PASSWORD, name: "Owner" }, returnHeaders: true });
    const cookie = owner.headers.getSetCookie().map((s: string) => s.split(";")[0]).join("; ");
    const org = (await c.call(O, "createOrganization", { body: { name: "Corp", slug: "corp-sso-later" }, headers: new Headers({ cookie }) })) as { id: string };
    expect(shardOf(org.id, 2)).toBe(O);
    expect(c.shards[O]!.store.peek(`SELECT "sql" FROM "sqlite_master" WHERE "name" = 'member'`)[0]!.sql).toMatch(/REFERENCES "user"/);
    // A user homed on H, signing in through the provider bound to the organization on O, at the ACS on O.
    const email = "saml-later@corp.test";
    const existing = await c.call(H, "signUpEmail", { body: { email, password: PASSWORD, name: "Existing" } });
    const { idp: idpEntity, sp, acs } = await samlParties(providers, "corp-saml-later", org.id);
    providers[providers.length - 1]!.domainVerified = true;
    c.shards[H]!.store.sql.exec(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`, existing.user.id);
    const members = () => [O, H].map((k) => c.shards[k]!.store.peek(`SELECT "userId" FROM "member" ORDER BY "id"`));
    const before = members();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await idpEntity.createLoginResponse(sp, { extract: { request: { id: "" } } } as never, "post", { email });
    const done = await new Browser(c, O).req(acs, { form: { SAMLResponse: response.context } });
    errors.mockRestore();
    // The exact outcome until c5a: the provisioning runs after the sign-in committed (sso 1.7.28 `assignOrganization`,
    // `adapter.create({ model: "member" })`), so the answer is a 500 naming c5a, while the SAML account and the session
    // stay committed on H; no member row anywhere. c5a's refAdd serves it.
    expect(done.status, done.text).toBe(500);
    expect(done.json).toMatchObject({ code: "AuthNotRoutable", message: expect.stringMatching(/member row for a user homed on Auth shard 1 in an organization on shard 0.*#217 c5a/) });
    expect(done.text).not.toMatch(/FOREIGN KEY/);
    expect(members()).toEqual(before);
    expect(c.shards[H]!.store.peek(`SELECT "providerId" FROM "account" WHERE "userId" = ? ORDER BY "providerId"`, existing.user.id)).toEqual([{ providerId: "corp-saml-later" }, { providerId: "credential" }]);
    expect(c.shards[H]!.store.peek(`SELECT COUNT(*) AS n FROM "session" WHERE "userId" = ?`, existing.user.id)).toEqual([{ n: 2 }]);
  });

  it("IdP-initiated SAML for an existing user homed on another shard signs in (#217 c3b): the account linked on H, written first (D-77), the session on H, a second sign-in finds them", async () => {
    const { c, providers } = await ssoCluster();
    const H = 1;
    const X = 0;
    const email = "saml-existing@corp.test";
    const existing = await c.call(H, "signUpEmail", { body: { email, password: PASSWORD, name: "Existing" } });
    const { idp: idpEntity, sp, acs } = await samlParties(providers, "corp-saml");
    // Better Auth links an SSO identity to an existing user only from a trusted provider (a verified domain matching the
    // email) and to a verified local email (`requireLocalEmailVerified`); `account_not_linked` otherwise.
    providers[providers.length - 1]!.domainVerified = true;
    c.shards[H]!.store.sql.exec(`UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`, existing.user.id);
    const signIn = async () => {
      // IdP-initiated: no AuthnRequest, so no InResponseTo.
      const response = await idpEntity.createLoginResponse(sp, { extract: { request: { id: "" } } } as never, "post", { email });
      return new Browser(c, X).req(acs, { form: { SAMLResponse: response.context } });
    };
    const at = c.log.length;
    const done = await signIn();
    expect(done.status, done.text).toBe(302);
    // The user stays the one on H; its SAML account and its session are on H, the account's key bound there.
    expect(c.shards[H]!.store.peek(`SELECT "id" FROM "user" WHERE "email" = ?`, email)).toEqual([{ id: existing.user.id }]);
    const accounts = c.shards[H]!.store.peek(`SELECT "id", "providerId" FROM "account" WHERE "userId" = ? ORDER BY "providerId"`, existing.user.id) as Array<{ id: string; providerId: string }>;
    expect(accounts.map((a) => a.providerId)).toEqual(["corp-saml", "credential"]);
    const saml = accounts.find((a) => a.providerId === "corp-saml")!;
    expect(c.shards[H]!.store.peek(`SELECT "owner" FROM "_ember_auth_bindings" WHERE "kind" = 'account'`)).toContainEqual({ owner: saml.id });
    expect(c.shards[H]!.store.peek(`SELECT 1 FROM "session" WHERE "userId" = ?`, existing.user.id).length).toBeGreaterThanOrEqual(2);
    for (const t of ["user", "account", "session"]) expect(c.shards[X]!.store.peek(`SELECT COUNT(*) AS n FROM "${t}"`)[0]!.n).toBe(0);
    // No call sent from inside a transaction, and one account create on H.
    expect(c.inTx).toEqual([]);
    const creates = c.log.slice(at).filter((l) => l.op === "remote" && l.to === H && (l.arg as { op: string; args: { model: string } }).op === "create" && (l.arg as { args: { model: string } }).args.model === "account");
    expect(creates).toHaveLength(1);
    // A second sign-in finds the linked account: no new account, one more session.
    const again = await signIn();
    expect(again.status, again.text).toBe(302);
    expect(c.shards[H]!.store.peek(`SELECT "id" FROM "account" WHERE "userId" = ? AND "providerId" = 'corp-saml'`, existing.user.id)).toEqual([{ id: saml.id }]);
  });
});
