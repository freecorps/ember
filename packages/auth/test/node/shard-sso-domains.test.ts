/**
 * #217 c5b4 (#402, D-99, docs/design/auth-sharding.md §5.5): `@better-auth/sso`'s lookups by domain through the SSO
 * domain index, on four in-process Auth shards (`directory-harness.ts`: real Better Auth and sso on Ember's adapter and
 * router), against a true N = 1 (`plain`: no layout, no router) running the same requests.
 *
 * - **The start** (`/sign-in/sso` by email or domain): sso's exact lookup (`domain = V`, oldest first) and its scan of
 *   every provider (`.find(domainMatches)`): exact, subdomain, a parent and a child in both orders, a duplicate domain
 *   whose ids sort against their registration, a mixed-case comma list, an unparseable entry, a non-dot suffix, no
 *   match; with domain verification off and on. Same provider, status and message as at N = 1, and the cost pinned
 *   from the transport's log: no RPC without a match, one read at the provider's home with one.
 * - **The assignment** (a real Google sign-in's callback, sso's after-hook): one verified provider, two organizations
 *   (ambiguous), several candidates of one organization on two homes (each read without `oidcConfig`/`samlConfig`, then
 *   the pick read whole), an unverified domain. The same memberships and the same picked provider as at N = 1.
 * - **Lag**: a held `ssoSet` delivery answers as if the start came before the register; a delete racing a start, held
 *   either way, answers the next provider, as at N = 1 after the delete; a home past its deadline answers AUTH_BUSY.
 * - **Seeds**: the scan by scatter, a delete trigger that neither clears nor queues, the candidates by id, a suffix left
 *   out, a home that does not answer taken as empty: each caught.
 * - **The parser**: `tldts-core`'s `parseImpl` at its hostname step equals tldts' `getHostname` (sso's) on a corpus.
 *
 * The clock is per request (`tick`): each register commits at its own instant, as requests seconds apart do.
 */
import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sso } from "@better-auth/sso";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware } from "better-auth/api";
import { organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { importPlaceKey } from "../../src/routing.ts";
import type { RouteTrace } from "../../src/shards/flag.ts";
import { routeRequest, type RouteHost } from "../../src/shards/route.ts";
import { classify, type FieldNames, type RouterHost } from "../../src/shards/router.ts";
import { hostnames, SSO_INDEX } from "../../src/shards/sso-domains.ts";
import { GOOGLE_APIS, google, IDP, interceptFetch } from "../plugins/fakes.ts";
import { cluster, KEY, ORIGIN, pluginsConfig, type Call, type Cluster } from "./directory-harness.ts";

const N = 4;
type Seed = NonNullable<RouterHost["seeded"]>;
const PASSWORD = "password-1234";
const HERE = dirname(fileURLToPath(import.meta.url));
const SAML_CERT = readFileSync(join(HERE, "../plugins/fixtures/saml-idp.crt"), "utf8");
const GOOGLE_CLIENT_ID = "ember-sso-domains.apps.googleusercontent.com";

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

// Google's token endpoint: a code stands for the identity the test gave it.
const codes = new Map<string, { sub: string; email: string; name: string }>();
interceptFetch("https://oauth2.googleapis.com", async (request) => {
  const who = codes.get(new URLSearchParams(await request.text()).get("code") ?? "");
  if (!who) return Response.json({ error: "invalid_grant" }, { status: 400 });
  return Response.json({ access_token: "at", token_type: "Bearer", expires_in: 3600, id_token: await google.idToken({ aud: GOOGLE_CLIENT_ID, ...who }), scope: "openid email profile" });
});
interceptFetch(GOOGLE_APIS, (r) => google.handle(r));

class Browser {
  jar = new Map<string, string>();
  constructor(readonly c: Cluster) {}
  request(path: string, body?: unknown) {
    const headers = new Headers({ origin: ORIGIN });
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    if (body !== undefined) headers.set("content-type", "application/json");
    return new Request(new URL(`/api/auth${path}`, ORIGIN), { method: body === undefined ? "GET" : "POST", headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "manual" });
  }
  async send(shard: number, request: Request) {
    const res = await this.c.handle(shard, request);
    for (const s of res.headers.getSetCookie()) {
      const [pair] = s.split(";");
      const at = pair!.indexOf("=");
      if (pair!.slice(at + 1)) this.jar.set(pair!.slice(0, at), pair!.slice(at + 1));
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

interface World {
  c: Cluster;
  traces: Array<[number, RouteTrace]>;
  /** The provider sso's assignment handed `getRole`: its id, and whether its SAML config came with it. */
  picks: Array<[string, boolean]>;
  /** The shard a request runs on: as given at N = 4, 0 at N = 1. */
  at(k: number): number;
  /** The clock moves on before each register (one instant per request). */
  tick(): void;
}

/**
 * `before`: plugins ahead of sso (their after-hooks run first); `noSsoOn`: a shard whose config has no sso (#407 m-1).
 */
async function world(n: number, o: { verify?: boolean; seeded?: Seed; mutateTrigger?: (s: string) => string; before?: BetterAuthPlugin[]; noSsoOn?: number } = {}): Promise<World> {
  const traces: World["traces"] = [];
  const picks: World["picks"] = [];
  const configOf = (withSso: boolean) =>
    pluginsConfig({
      socialProviders: { google: { clientId: GOOGLE_CLIENT_ID, clientSecret: "google-secret" } },
      plugins: [
        organization({ async sendInvitationEmail() {} }),
        ...(o.before ?? []),
        ...(withSso ? [sso({ providersLimit: 1000, domainVerification: { enabled: !!o.verify }, organizationProvisioning: { getRole: async ({ provider }) => (picks.push([provider.providerId, !!provider.samlConfig]), "member") } })] : []),
      ],
    });
  const config = configOf(true);
  const c = await cluster(
    n,
    n === 1
      ? { config, plain: true }
      : { config, withReferences: true, router: { trace: (k, t) => void traces.push([k, t]), ...(o.seeded ? { seeded: o.seeded } : {}) }, ...(o.mutateTrigger ? { mutateTrigger: o.mutateTrigger } : {}), ...(o.noSsoOn !== undefined ? { configOf: (i: number) => (i === o.noSsoOn ? configOf(false) : undefined) } : {}) },
  );
  let t = Date.now();
  return { c, traces, picks, at: (k) => (n === 1 ? 0 : k), tick: () => void c.clock.at.fill((t += 1000)) };
}

/** A user signed up on `k`, with an organization `slug` there when asked. */
async function owner(w: World, k: number, slug: string, withOrg = true) {
  const b = new Browser(w.c);
  expect((await b.send(w.at(k), b.request("/sign-up/email", { email: `${slug}@owners.example`, password: PASSWORD, name: slug }))).status).toBe(200);
  const id = withOrg ? ((await b.send(w.at(k), b.request("/organization/create", { name: slug, slug }))).json as { id: string }).id : undefined;
  return { b, k: w.at(k), id };
}
type Owner = Awaited<ReturnType<typeof owner>>;

/** sso's own register, on the owner's shard (the organization's, or the user's home): each provider its IdP entry. */
async function register(w: World, o: Owner, providerId: string, domain: string, tick = true) {
  if (tick) w.tick();
  const body = { providerId, issuer: `${IDP}/saml/${providerId}`, domain, ...(o.id ? { organizationId: o.id } : {}), samlConfig: { entryPoint: `${IDP}/saml/${providerId}/sso`, cert: SAML_CERT, callbackUrl: "/home", idpMetadata: { entityID: `${IDP}/saml/${providerId}` }, spMetadata: { entityID: `sp-${providerId}` } } };
  const r = await o.b.send(o.k, o.b.request("/sso/register", body));
  expect(r.status, r.text).toBe(200);
}
const pidOf = (w: World, o: Owner, providerId: string) => String(w.c.shards[o.k]!.store.peek(`SELECT "id" FROM "ssoProvider" WHERE "providerId" = ?`, providerId)[0]!.id);
const verify = (w: World, o: Owner, ...providerIds: string[]) => {
  for (const p of providerIds) w.c.shards[o.k]!.store.sql.exec(`UPDATE "ssoProvider" SET "domainVerified" = 1 WHERE "providerId" = ?`, p);
};

/**
 * Two providers, the later one's id sorting before the earlier one's (#401 m-1: the setup never matches the order by
 * construction), both then moved to `domain` by sso's update, which keeps each one's place (N = 1's rowid, the index's
 * `(at, home, seq)`). Drawn by turns under domains of their own: 8 on `o1` (`<a>-i`), then up to 64 on `o2` (`<b>-j`)
 * until one sorts below the 8's highest, so with N = 1's random ids a draw fails only when all 64 sort above all 8
 * (1 in C(72, 8) ≈ 10^10). `tick`: each write at its own instant (else the world's clock as it is). Their providerIds.
 */
async function pairAgainst(w: World, o1: Owner, o2: Owner, [a, b]: [string, string], domain: string, tick = true): Promise<[string, string]> {
  for (let i = 0; i < 8; i++) await register(w, o1, `${a}-${i}`, `${a}-${i}.example`, tick);
  const first = Array.from({ length: 8 }, (_, i) => `${a}-${i}`).reduce((x, y) => (pidOf(w, o1, y) > pidOf(w, o1, x) ? y : x));
  for (let j = 0; j < 64; j++) {
    const second = `${b}-${j}`;
    await register(w, o2, second, `${second}.example`, tick);
    if (pidOf(w, o2, second) >= pidOf(w, o1, first)) continue;
    for (const [o, id] of [[o1, first], [o2, second]] as const) {
      if (tick) w.tick();
      const r = await o.b.send(o.k, o.b.request("/sso/update-provider", { providerId: id, domain }));
      expect(r.status, r.text).toBe(200);
    }
    return [first, second];
  }
  throw new Error("shard-sso-domains: no id sorting below the first 8 among 64 draws");
}

/**
 * A provider deleted on its home through the adapter. sso's `/sso/delete-provider` also deletes the provider's accounts
 * by `providerId`, a scan of every shard that N > 1 does not serve (`AuthNotRoutable`, outside #402).
 */
const remove = (w: World, o: Owner, providerId: string) =>
  w.c.inRequest(o.k, [], async (s) => ((await s.auth.$context) as unknown as { adapter: { delete(a: unknown): Promise<void> } }).adapter.delete({ model: "ssoProvider", where: [{ field: "providerId", value: providerId }] }));

/** The start for `body` on the shard the Worker routes it to: its status and the provider it picked (or its message). */
async function start(w: World, body: Record<string, string>): Promise<{ k: number; answer: [number, string] }> {
  const b = new Browser(w.c);
  const req = b.request("/sign-in/sso", { ...body, callbackURL: "/home" });
  const k = w.c.n === 1 ? 0 : (await routeRequest(host, req.clone(), "/sign-in/sso", {})).shard;
  const r = await b.send(k, req);
  const url = typeof r.json?.url === "string" ? new URL(r.json.url) : null;
  const picked = url ? (url.pathname.match(/^\/saml\/(.+)\/sso$/)?.[1] ?? url.pathname).replace(/^(dup[12])-\d+$/, "$1") : null;
  return { k, answer: [r.status, picked ?? String(r.json?.code ?? r.json?.message ?? r.text)] };
}

/**
 * The transport's reads of `ssoProvider` from `from` since `mark` (`c.log`): `to:op`, `+secrets` when unrestricted, and
 * with `domains`, `@d` for a read conditioned on the stored domain `d`.
 */
const reads = (c: Cluster, mark: number, from?: number, domains = false) =>
  c.log
    .slice(mark)
    .filter((l) => l.op === "remote" && (from === undefined || l.from === from) && (l.arg as { args: { model: string } }).args.model === "ssoProvider")
    .map((l) => {
      const a = l.arg as { op: string; args: { select?: string[]; where?: Array<{ field: string; value: unknown }> } };
      const secret = !a.args.select || a.args.select.includes("oidcConfig") || a.args.select.includes("samlConfig");
      const d = domains ? a.args.where?.find((x) => x.field === "domain") : undefined;
      return `${l.to}:${a.op}${secret ? "+secrets" : ""}${d ? `@${String(d.value)}` : ""}`;
    });

/** The providers of the matrix: four owners (three organizations on 1, 2, 3; a user on 0 with none). */
async function providers(w: World) {
  const [A, B, C] = [await owner(w, 1, "orga"), await owner(w, 2, "orgb"), await owner(w, 3, "orgc")];
  await register(w, A, "exact", "exact.test");
  // A parent, then its child on another home; a child, then its parent.
  await register(w, A, "parent", "acme.test");
  await register(w, B, "child", "x.acme.test");
  await register(w, B, "child2", "x.beta.test");
  await register(w, A, "parent2", "beta.test");
  // A duplicate domain (sso refuses none) in two organizations, the later one's id sorting first. At N = 4 an id's
  // tag is its organization's bucket: the first goes to the organization whose ids sort last.
  const [D1, D2] = w.c.n === 1 || A.id! > B.id! ? [A, B] : [B, A];
  const [dup1, dup2] = await pairAgainst(w, D1, D2, ["dup1", "dup2"], "dup.test");
  await register(w, C, "multi", " Multi.TEST, other-multi.test ");
  await register(w, C, "bad", "*.bad.test");
  return { A, B, C, D1, D2, dup1, dup2 };
}

/** The starts of the matrix, by email or by domain. */
const STARTS: Array<Record<string, string>> = [
  { email: "u@exact.test" },
  { email: "u@x.acme.test" },
  { email: "u@y.x.acme.test" },
  { email: "u@eu.acme.test" },
  { email: "u@y.x.beta.test" },
  { email: "u@dup.test" },
  { email: "u@sub.dup.test" },
  { email: "u@other-multi.test" },
  { email: "u@Sub.Multi.Test" },
  { domain: "ACME.test" },
  { domain: "*.bad.test" },
  { email: "u@x.bad.test" },
  { email: "u@notacme.test" },
  { email: "u@nomatch.test" },
];
const NONE = "No provider found for the issuer";
const UNVERIFIED = "Provider domain has not been verified";

/**
 * The matrix on `w`: every start's answer. At N = 4 each start's reads of `ssoProvider` are pinned: none without a
 * match, one at the provider's home with one (none when the start runs there), never with another's secrets.
 */
async function matrix(w: World, verified = false) {
  const { A, B, C, D1, D2, dup1, dup2 } = await providers(w);
  if (verified) for (const [o, ps] of [[A, ["exact", "parent"]], [D1, [dup1]], [D2, [dup2]], [C, ["multi"]]] as const) verify(w, o, ...ps);
  const home = new Map<string, number>([...["exact", "parent", "parent2"].map((p) => [p, A.k] as const), ...["child", "child2"].map((p) => [p, B.k] as const), ...["multi", "bad"].map((p) => [p, C.k] as const), ["dup1", D1.k], ["dup2", D2.k]]);
  const out: Array<[number, string]> = [];
  for (const body of STARTS) {
    const mark = w.c.log.length;
    w.traces.length = 0;
    const { k, answer } = await start(w, body);
    out.push(answer);
    if (w.c.n === 1) continue;
    const picked = answer[0] === 200 || answer[1] === UNVERIFIED ? STARTS_PICK(body) : null;
    const h = picked === null ? null : home.get(picked)!;
    expect(reads(w.c, mark, k), JSON.stringify(body)).toEqual(h === null || h === k ? [] : [`${h}:findOne+secrets`]);
    // Routed by the index, on the start's shard alone: the exact lookup, then the scan when it found nothing.
    expect(w.traces.filter(([, t]) => t.model === "ssoProvider").map(([s, t]) => `${s}:${t.op}>${String(t.to)}`)[0], JSON.stringify(body)).toBe(`${k}:findOne>index`);
    expect(new Set(w.traces.filter(([, t]) => t.model === "ssoProvider").map(([, t]) => String(t.to))), JSON.stringify(body)).toEqual(new Set(["index"]));
  }
  return out;
}
/** The provider N = 1 picks for each start of `STARTS` (the expected answers below, by name). */
const PICKS = ["exact", "child", "parent", "parent", "child2", "dup1", "dup1", "multi", "multi", "parent", "bad", null, null, null] as const;
const STARTS_PICK = (body: Record<string, string>) => PICKS[STARTS.indexOf(body)]!;

const answersOf = (verified: boolean): Array<[number, string]> =>
  PICKS.map((p) => (p === null ? [404, NONE] : verified && !["exact", "parent", "dup1", "multi"].includes(p) ? [401, UNVERIFIED] : [200, p]));

/** A Google sign-in started and called back on `k` (the flow cookie's shard: the start's, §3.1). */
async function googleSignIn(w: World, k: number, email: string) {
  const b = new Browser(w.c);
  const begun = await b.send(w.at(k), b.request("/sign-in/social", { provider: "google", callbackURL: "/done" }));
  expect(begun.status, begun.text).toBe(200);
  const code = `code-${email}-${w.c.n}`;
  codes.set(code, { sub: `g-${email}-${w.c.n}`, email, name: "G" });
  const state = new URL(begun.json.url).searchParams.get("state")!;
  const done = await b.send(w.at(k), b.request(`/callback/google?code=${code}&state=${encodeURIComponent(state)}`));
  expect(done.status, done.text).toBe(302);
}
const memberships = (w: World, email: string) => {
  const ids = w.c.shards.flatMap((s) => s.store.peek(`SELECT "id" FROM "user" WHERE "email" = ?`, email)).map((r) => r.id);
  expect(ids).toHaveLength(1);
  return w.c.shards.flatMap((s) => s.store.peek(`SELECT o."slug", m."role" FROM "member" m JOIN "organization" o ON o."id" = m."organizationId" WHERE m."userId" = ?`, ids[0]!));
};

/** A start whose shard is not `not` (an email of `domain` drawn by turns). */
async function startAway(w: World, domain: string, not: number[]) {
  for (let i = 0; i < 64; i++) {
    const email = `u${i}@${domain}`;
    const k = (await routeRequest(host, new Browser(w.c).request("/sign-in/sso", { email, callbackURL: "/home" }), "/sign-in/sso", {})).shard;
    if (!not.includes(k)) return { email, k };
  }
  throw new Error("shard-sso-domains: no start away from those shards among 64 draws");
}

/** dup1 (on A) and dup2 (on B) of race.test; a start away from both, while dup1 is deleted around it. */
async function race(w: World, how: "start-held" | "delivery-held" | "deadline") {
  const [A, B] = [await owner(w, 1, "orga"), await owner(w, 2, "orgb")];
  await register(w, A, "dup1", "race.test");
  await register(w, B, "dup2", "race.test");
  const { email, k } = await startAway(w, "race.test", [A.k, B.k]);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let reached!: () => void;
  const atA = new Promise<void>((r) => (reached = r));
  const readAtA = (call: Call) => call.op === "remote" && call.from === k && call.to === A.k && (call.arg as { args: { model: string } }).args.model === "ssoProvider";
  w.c.hold = (call: Call) => (how === "delivery-held" ? (call.op === "deliver" && call.from === A.k ? held : undefined) : readAtA(call) ? (reached(), held) : undefined);
  // The deadline: past at once for the start's first read (dup1's, at A), the default for the others.
  let late = how === "deadline";
  w.c.deadline = (of) => {
    if (of === "flush") return Promise.resolve();
    if (of !== "sso" || !late) return undefined;
    late = false;
    return Promise.resolve();
  };
  const del = () => remove(w, A, "dup1");
  let answer: [number, string];
  if (how === "start-held") {
    // The start's read of dup1 waits at A; dup1 is deleted meanwhile; the read then finds nothing: dup2, next.
    const s = start(w, { email });
    await Promise.race([atA, s.then(() => Promise.reject(new Error("the start answered before its read at A")))]);
    await del();
    release();
    answer = (await s).answer;
  } else if (how === "delivery-held") {
    // The delete's empty set waits: every other shard's index still names dup1, read at A and found gone.
    await del();
    answer = (await start(w, { email })).answer;
    release();
  } else {
    answer = (await start(w, { email })).answer;
    release();
  }
  w.c.hold = () => undefined;
  w.c.deadline = () => undefined;
  await w.c.alarms({ all: true, rounds: 2 });
  w.c.invariants();
  return answer;
}

describe("SSO domain lookups through the index at N = 4, as at N = 1 (#402, D-99)", () => {
  for (const verified of [false, true]) {
    it(`the start: every lookup by domain answers N = 1's provider, status and message (domain verification ${verified ? "on" : "off"}), one read at the provider's home`, async () => {
      const one = await matrix(await world(1, { verify: verified }), verified);
      expect(one).toEqual(answersOf(verified));
      const w = await world(N, { verify: verified });
      expect(await matrix(w, verified)).toEqual(one);
      w.c.invariants();
      expect(w.c.inTx).toEqual([]);
    });
  }

  it("the index is every shard's: a provider's rows reach each shard with its register, none holds a secret", async () => {
    const w = await world(N);
    await providers(w);
    const cols = (k: number) => w.c.shards[k]!.store.peek(`SELECT name FROM pragma_table_info('${SSO_INDEX}')`).map((r) => r.name);
    const all = w.c.shards.reduce((n, s) => n + Number(s.store.peek(`SELECT COUNT(*) AS n FROM "ssoProvider"`)[0]!.n), 0);
    expect(all).toBeGreaterThanOrEqual(9);
    for (const s of w.c.shards) {
      expect(s.store.peek(`SELECT COUNT(DISTINCT "pid") AS n FROM "${SSO_INDEX}"`), `shard ${s.self}`).toEqual([{ n: all }]);
      expect(cols(s.self)).toEqual(["key", "pid", "home", "raw", "walk", "at", "seq"]);
    }
    expect(w.c.shards[0]!.store.peek(`SELECT "key", "walk" FROM "${SSO_INDEX}" WHERE "raw" = ? ORDER BY "key"`, " Multi.TEST, other-multi.test ")).toEqual([
      { key: "multi.test", walk: 1 },
      { key: "other-multi.test", walk: 1 },
    ]);
    expect(w.c.shards[0]!.store.peek(`SELECT "key", "walk" FROM "${SSO_INDEX}" WHERE "raw" = ?`, "*.bad.test")).toEqual([{ key: "*.bad.test", walk: 0 }]);
    // Queued with the register and sent before it answered (D-93's flush): nothing left for the alarm.
    for (const s of w.c.shards) expect(s.store.peek(`SELECT COUNT(*) AS n FROM "_ember_auth_queue" WHERE json_extract("msg", '$.t') = 'ssoSet'`), `queue of ${s.self}`).toEqual([{ n: 0 }]);
  });

  it("the assignment on a real Google callback: N = 1's memberships and pick; with several candidates, only the pick's secrets cross shards", async () => {
    const outcomes: unknown[] = [];
    for (const n of [1, N]) {
      const w = await world(n, { verify: true });
      const [A, B, solo] = [await owner(w, 1, "orga"), await owner(w, 2, "orgb"), await owner(w, 0, "solo", false)];
      await register(w, A, "pa", "corp-a.test");
      await register(w, A, "amb-a", "amb.test");
      await register(w, B, "amb-b", "amb.test");
      // sub.two.test: two of A's providers (two-a2's id first: the pick is by providerId) and one with no organization.
      await register(w, A, "two-a2", "sub.two.test");
      await register(w, solo, "two-solo", "two.test");
      await register(w, A, "two-a1", "two.test");
      await register(w, A, "unv", "unverified.test");
      verify(w, A, "pa", "amb-a", "two-a1", "two-a2");
      verify(w, B, "amb-b");
      verify(w, solo, "two-solo");
      const out: unknown[] = [];
      for (const email of ["g@corp-a.test", "g@amb.test", "g@sub.two.test", "g@unverified.test"]) {
        const mark = w.c.log.length;
        await googleSignIn(w, 3, email);
        out.push([email, memberships(w, email)]);
        if (n === 1) continue;
        // One read per candidate home: whole under its indexed domain for a lone candidate; else without secrets, then
        // the pick's row whole under the domain read (#407 re-check B m-3). An unverified lone candidate costs one more.
        const expected: Record<string, string[]> = {
          "g@corp-a.test": [`${A.k}:findMany+secrets@corp-a.test`],
          "g@amb.test": [`${A.k}:findMany`, `${B.k}:findMany`],
          "g@sub.two.test": [`${A.k}:findMany`, `${A.k}:findOne+secrets@two.test`, `${solo.k}:findMany`],
          "g@unverified.test": [`${A.k}:findMany+secrets@unverified.test`, `${A.k}:findMany`],
        };
        expect(reads(w.c, mark, undefined, true).sort(), email).toEqual(expected[email]!.sort());
      }
      out.push(w.picks);
      outcomes.push(out);
      if (n === N) w.c.invariants();
    }
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[0]).toEqual([
      ["g@corp-a.test", [{ slug: "orga", role: "member" }]],
      ["g@amb.test", []],
      ["g@sub.two.test", [{ slug: "orga", role: "member" }]],
      ["g@unverified.test", []],
      [
        ["pa", true],
        ["two-a1", true],
      ],
    ]);
  });

  it("a database made before #402 loses the removed ssoDomain kind's commit triggers at boot (the index's DDL drops them)", async () => {
    const w = await world(N);
    const A = await owner(w, 1, "orga");
    const db = w.c.shards[A.k]!.store.sql;
    // c5b3's trigger names for the kind, with the refusal they made of a domain written with no binding.
    for (const s of ["i", "u"]) db.exec(`CREATE TRIGGER "_ember_auth_dir_ssoDomain_ssoProvider_${s}" BEFORE ${s === "i" ? "INSERT" : "UPDATE OF \"domain\""} ON "ssoProvider" BEGIN SELECT RAISE(ABORT, 'AuthDirectory: ssoDomain set without a grant of its own request'); END`);
    w.tick();
    const refused = await A.b.send(A.k, A.b.request("/sso/register", { providerId: "old", issuer: `${IDP}/saml/old`, domain: "old.test", organizationId: A.id, samlConfig: { entryPoint: `${IDP}/saml/old/sso`, cert: SAML_CERT, callbackUrl: "/home", idpMetadata: { entityID: `${IDP}/saml/old` }, spMetadata: { entityID: "sp-old" } } }));
    expect(refused.status).toBe(500);
    // The Auth DO's boot runs the index's DDL with the directory's.
    for (const stmt of w.c.shards[A.k]!.dir.sso!.ddl()) db.exec(stmt);
    expect(w.c.shards[A.k]!.store.peek(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '_ember_auth_dir_ssoDomain_%'`)).toEqual([]);
    // A new providerId: the refused register's reservation of "old" stands until its grant is fenced and released.
    await register(w, A, "after", "old.test");
    expect((await start(w, { email: "u@old.test" })).answer).toEqual([200, "after"]);
  });

  it("a held delivery: the start on a lagging shard answers as if it came before the register, then the provider once it lands", async () => {
    const w = await world(N);
    const A = await owner(w, 1, "orga");
    const { email, k } = await startAway(w, "held.test", [A.k]);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    w.c.hold = (call: Call) => (call.op === "deliver" && call.from === A.k && call.to === k ? held : undefined);
    // The register's flush gives up on the held pair at once (its deadline), and the register answers.
    w.c.deadline = (of) => (of === "flush" ? Promise.resolve() : undefined);
    await register(w, A, "held", "held.test");
    expect(w.c.shards[k]!.store.peek(`SELECT * FROM "${SSO_INDEX}" WHERE "pid" = ?`, pidOf(w, A, "held"))).toEqual([]);
    expect((await start(w, { email })).answer).toEqual([404, NONE]);
    expect((await start(w, { email: email.replace("@", "@sub.") })).answer[0]).toBe(404);
    release();
    w.c.hold = () => undefined;
    await w.c.alarms({ all: true, rounds: 2 });
    expect((await start(w, { email })).answer).toEqual([200, "held"]);
    w.c.invariants();
  });

  it("a delete racing a start, the start's read or the delete's delivery held: the next provider, as at N = 1 after the delete", async () => {
    const one = await world(1);
    const [A, B] = [await owner(one, 1, "orga"), await owner(one, 2, "orgb")];
    await register(one, A, "dup1", "race.test");
    await register(one, B, "dup2", "race.test");
    await remove(one, A, "dup1");
    const baseline = (await start(one, { email: "u@race.test" })).answer;
    expect(baseline).toEqual([200, "dup2"]);
    expect(await race(await world(N), "start-held")).toEqual(baseline);
    expect(await race(await world(N), "delivery-held")).toEqual(baseline);
  });

  it("a home past its deadline answers AUTH_BUSY, never the next candidate", async () => {
    expect(await race(await world(N), "deadline")).toEqual([503, "AUTH_BUSY"]);
  });
});

describe("seeded bugs are caught (#402)", () => {
  it("the start's scan by scatter: its reads and its route, pinned", async () => {
    await expect(matrix(await world(N, { seeded: "sso-scatter" }))).rejects.toThrow(/findMany|scatter/);
  });
  it("the candidates by id, not N = 1's order: a pick against its registration (the duplicate domain's, forced)", async () => {
    await expect(matrix(await world(N, { seeded: "sso-id-order" }))).rejects.toThrow(/"u@(y\.x\.beta|dup|sub\.dup)\.test"/);
  });
  it("a suffix of the search left out: y.x.beta.test misses x.beta.test's older provider for beta.test's", async () => {
    await expect(matrix(await world(N, { seeded: "sso-skip-suffix" }))).rejects.toThrow(/"u@y\.x\.beta\.test"/);
  });
  it("a home that does not answer taken as holding nothing: the next candidate instead of AUTH_BUSY", async () => {
    expect(await race(await world(N, { seeded: "sso-partial" }), "deadline")).toEqual([200, "dup2"]);
  });
  it("a delete trigger that neither clears nor queues: the index invariant", async () => {
    const w = await world(N, { mutateTrigger: (s) => (s.startsWith(`CREATE TRIGGER "_ember_auth_sso_d"`) ? s.replace(/BEGIN .* END$/, `BEGIN SELECT 1; END`) : s) });
    const A = await owner(w, 1, "orga");
    await register(w, A, "gone", "gone.test");
    await expect(remove(w, A, "gone")).rejects.toThrow(/SSO index: shard 1 indexes 1 providers of its own, it holds 0/);
  });
});

/** A Google sign-in started on 3 (0 at N = 1); its callback still running, and the browser. */
async function callback(w: World, email: string, code: string) {
  const b = new Browser(w.c);
  const begun = await b.send(w.at(3), b.request("/sign-in/social", { provider: "google", callbackURL: "/done" }));
  codes.set(code, { sub: `g-${email}-${w.c.n}`, email, name: "G" });
  const state = new URL(begun.json.url).searchParams.get("state")!;
  return { b, done: b.send(w.at(3), b.request(`/callback/google?code=${code}&state=${encodeURIComponent(state)}`)) };
}
/** A callback's answer: its status, its code (else its redirect), whether it set a session cookie; then the sessions. */
async function answered(w: World, email: string, cb: Awaited<ReturnType<typeof callback>>) {
  const r = await cb.done;
  const sessions = w.c.shards.flatMap((s) => s.store.peek(`SELECT s."id" FROM "session" s JOIN "user" u ON u."id" = s."userId" WHERE u."email" = ?`, email)).length;
  return [r.status, r.json?.code ?? (r.location ? "redirect" : r.text), [...cb.b.jar.keys()].some((k) => k.endsWith("session_token")), sessions];
}
/** A read of a provider at shard `to` (`op`, if given), from any shard. */
const providerRead = (to: number, op?: string) => (call: Call) => call.op === "remote" && call.to === to && (call.arg as { op: string; args: { model: string } }).args.model === "ssoProvider" && (op === undefined || (call.arg as { op: string }).op === op);
const gate = () => {
  let open!: () => void;
  let reached!: () => void;
  const at = new Promise<void>((r) => (reached = r));
  return { held: new Promise<void>((r) => (open = r)), open: () => open(), reached: () => reached(), at };
};

/**
 * #407 M-1: the assignment's one candidate home held past its deadline: the callback answers 503 AUTH_BUSY with no
 * session cookie (its session row committed, c4a-12's shape); released, a new sign-in assigns as at N = 1.
 */
async function busyCallback(n: number, seeded?: Seed) {
  const w = await world(n, { verify: true, ...(seeded ? { seeded } : {}) });
  const A = await owner(w, 1, "orga");
  await register(w, A, "dl-a", "dl.test");
  verify(w, A, "dl-a");
  const g = gate();
  if (n > 1) {
    w.c.hold = (call) => (providerRead(A.k)(call) ? g.held : undefined);
    w.c.deadline = (of) => (of === "sso" ? Promise.resolve() : undefined);
  }
  const first = await answered(w, "g@dl.test", await callback(w, "g@dl.test", `code-dl1-${n}-${seeded}`));
  const members = memberships(w, "g@dl.test");
  g.open();
  w.c.hold = () => undefined;
  w.c.deadline = () => undefined;
  const retry = await answered(w, "g@dl.test", await callback(w, "g@dl.test", `code-dl2-${n}-${seeded}`));
  if (n > 1) await w.c.alarms({ all: true, rounds: 2 });
  return { first, members, retry, after: memberships(w, "g@dl.test") };
}

/**
 * #407 M-1, m-3: the pick of several candidates deleted between its secret-free read and its whole read (`ph-a` on A,
 * the organization's one; `ph-solo` on 0, none): 503 AUTH_BUSY, no session cookie; a new sign-in answers N = 1's after
 * the delete (no organization left to assign).
 */
async function pickGone(seeded?: Seed) {
  const w = await world(N, { verify: true, ...(seeded ? { seeded } : {}) });
  const A = await owner(w, 1, "orga");
  const solo = await owner(w, 0, "solo", false);
  await register(w, A, "ph-a", "ph.test");
  await register(w, solo, "ph-solo", "ph.test");
  verify(w, A, "ph-a");
  verify(w, solo, "ph-solo");
  const g = gate();
  w.c.hold = (call) => (providerRead(A.k, "findOne")(call) ? (g.reached(), g.held) : undefined);
  const mark = w.c.log.length;
  const cb = await callback(w, "g@ph.test", `code-ph1-${seeded}`);
  await Promise.race([g.at, cb.done.then(() => Promise.reject(new Error("the callback answered before its pick's whole read")))]);
  await remove(w, A, "ph-a");
  g.open();
  const first = await answered(w, "g@ph.test", cb);
  w.c.hold = () => undefined;
  const pinned = reads(w.c, mark).sort();
  const members = memberships(w, "g@ph.test");
  const retry = await answered(w, "g@ph.test", await callback(w, "g@ph.test", `code-ph2-${seeded}`));
  await w.c.alarms({ all: true, rounds: 2 });
  w.c.invariants();
  return { first, pinned, members, retry, after: memberships(w, "g@ph.test"), picks: w.picks };
}

/** #407 m-3 (review A's P4): one home, one instant (a frozen clock), the later provider's id sorting first. */
async function oneInstant(n: number, seeded?: Seed) {
  const w = await world(n, seeded ? { seeded } : {});
  const A = await owner(w, 1, "orga");
  w.tick(); // frozen: every write below commits at this one instant
  const [first, second] = await pairAgainst(w, A, A, ["first", "second"], "frz.test", false);
  const named = ([status, p]: [number, string]) => [status, p === first ? "first" : p === second ? "second" : p];
  return [named((await start(w, { email: "u@sub.frz.test" })).answer), named((await start(w, { email: "u@frz.test" })).answer)];
}

/** #407 m-3: the home's clock goes back 5 s between two registers of one domain: the order stays the registration's. */
async function clockBack(n: number, seeded?: Seed) {
  const w = await world(n, seeded ? { seeded } : {});
  const A = await owner(w, 1, "orga");
  await register(w, A, "before", "clk.test");
  w.c.clock.at[A.k] = w.c.clock.at[A.k]! - 5000;
  await register(w, A, "after", "clk.test", false);
  return [(await start(w, { email: "u@clk.test" })).answer, (await start(w, { email: "u@eu.clk.test" })).answer];
}

describe("#407 round 1", () => {
  it("M-1: a candidate home past its deadline in a callback's assignment answers 503 AUTH_BUSY, no session cookie; a new sign-in assigns as at N = 1", async () => {
    const one = await busyCallback(1);
    expect(one).toEqual({ first: [302, "redirect", true, 1], members: [{ slug: "orga", role: "member" }], retry: [302, "redirect", true, 2], after: [{ slug: "orga", role: "member" }] });
    expect(await busyCallback(N)).toEqual({ first: [503, "AUTH_BUSY", false, 1], members: [], retry: [302, "redirect", true, 2], after: one.after });
  });

  it("M-1, m-3: the assignment's pick deleted between its two reads answers 503 AUTH_BUSY, no session cookie; a new sign-in answers N = 1's after the delete", async () => {
    const w1 = await world(1, { verify: true });
    const [A1, solo1] = [await owner(w1, 1, "orga"), await owner(w1, 0, "solo", false)];
    await register(w1, A1, "ph-a", "ph.test");
    await register(w1, solo1, "ph-solo", "ph.test");
    verify(w1, A1, "ph-a");
    verify(w1, solo1, "ph-solo");
    await remove(w1, A1, "ph-a");
    await googleSignIn(w1, 3, "g@ph.test");
    const after = memberships(w1, "g@ph.test");
    expect(after).toEqual([]);
    const got = await pickGone();
    // Both homes read without secrets, then the pick's whole read (held, then empty): no secret crossed.
    expect(got).toEqual({ first: [503, "AUTH_BUSY", false, 1], pinned: ["0:findMany", "1:findMany", "1:findOne+secrets"], members: [], retry: [302, "redirect", true, 2], after, picks: [] });
  });

  it("m-1: a shard whose config has no sso applies every ssoSet (register, update, delete): its pairs drain, its copy is the home's", async () => {
    const w = await world(N, { noSsoOn: 2 });
    const A = await owner(w, 1, "orga");
    const adapter = async (fn: (a: { create(x: unknown): Promise<unknown>; update(x: unknown): Promise<unknown> }) => Promise<unknown>) =>
      w.c.inRequest(A.k, [], async (s) => fn(((await s.auth.$context) as unknown as { adapter: { create(x: unknown): Promise<unknown>; update(x: unknown): Promise<unknown> } }).adapter));
    // Through the adapter: sso's register counts its user's providers on every shard, and shard 2 has no provider table.
    await adapter((a) => a.create({ model: "ssoProvider", data: { providerId: "nosso", issuer: `${IDP}/saml/nosso`, domain: "nosso.test", organizationId: A.id, userId: w.c.shards.flatMap((x) => x.store.peek(`SELECT "id" FROM "user" WHERE "email" = ?`, "orga@owners.example"))[0]!.id, domainVerified: false } }));
    const pid = pidOf(w, A, "nosso");
    // Queued, not flushed (an adapter call outside a request's end): the alarm delivers each, which once threw on 2.
    const rows = async () => (await w.c.alarms({ all: true, rounds: 2 }), w.c.shards[2]!.store.peek(`SELECT "key", "raw" FROM "${SSO_INDEX}" WHERE "pid" = ?`, pid));
    expect(await rows()).toEqual([{ key: "nosso.test", raw: "nosso.test" }]);
    await adapter((a) => a.update({ model: "ssoProvider", where: [{ field: "providerId", value: "nosso" }], update: { domain: "moved.test" } }));
    expect(await rows()).toEqual([{ key: "moved.test", raw: "moved.test" }]);
    await remove(w, A, "nosso");
    expect(await rows()).toEqual([]);
    const pending = w.c.shards[A.k]!.store.peek(`SELECT COUNT(*) AS n FROM "_ember_auth_queue" WHERE "target" = 2 AND "seq" > COALESCE((SELECT "seq" FROM "_ember_auth_queue_in" WHERE "source" = ${A.k}), 0)`);
    expect(pending).toEqual([{ n: 0 }]);
    expect(w.c.shards[2]!.store.peek(`SELECT "seq" FROM "_ember_auth_queue_in" WHERE "source" = ?`, A.k)[0]?.seq).toBeGreaterThan(0);
    w.c.invariants();
  });

  it("m-2: a start's candidate whose domain changed on a lagging shard is read without its secrets, never whole; the next provider is read whole", async () => {
    const w = await world(N);
    const [A, B] = [await owner(w, 1, "orga"), await owner(w, 2, "orgb")];
    await register(w, A, "p-old", "c3.test");
    await register(w, B, "p-new", "c3.test");
    const { email, k } = await startAway(w, "x.c3.test", [A.k, B.k]);
    const g = gate();
    w.c.hold = (call) => (call.op === "deliver" && call.from === A.k && call.to === k ? g.held : undefined);
    w.c.deadline = (of) => (of === "flush" ? Promise.resolve() : undefined);
    w.tick();
    const u = await A.b.send(A.k, A.b.request("/sso/update-provider", { providerId: "p-old", domain: "elsewhere.test" }));
    expect(u.status, u.text).toBe(200);
    const mark = w.c.log.length;
    expect((await start(w, { email })).answer).toEqual([200, "p-new"]);
    // p-old's whole read is conditioned on the domain the index names (c3.test, no longer stored: no row, no secret);
    // its live row comes without secrets and no longer matches; p-new's whole read is the pick's.
    expect(reads(w.c, mark, k, true)).toEqual([`${A.k}:findOne+secrets@c3.test`, `${A.k}:findOne`, `${B.k}:findOne+secrets@c3.test`]);
    g.open();
    w.c.hold = () => undefined;
    w.c.deadline = () => undefined;
    await w.c.alarms({ all: true, rounds: 2 });
    w.c.invariants();
  });

  it("m-2: a candidate changed to another domain that still matches: its live row, then its whole row under that domain, as at N = 1", async () => {
    const answers: unknown[] = [];
    for (const n of [1, N]) {
      const w = await world(n);
      const [A, B] = [await owner(w, 1, "orga"), await owner(w, 2, "orgb")];
      await register(w, A, "p-old", "c4.test");
      await register(w, B, "p-new", "c4.test");
      const { email, k } = n === 1 ? { email: "u@x.c4.test", k: 0 } : await startAway(w, "x.c4.test", [A.k, B.k]);
      const g = gate();
      if (n > 1) {
        w.c.hold = (call) => (call.op === "deliver" && call.from === A.k && call.to === k ? g.held : undefined);
        w.c.deadline = (of) => (of === "flush" ? Promise.resolve() : undefined);
      }
      w.tick();
      expect((await A.b.send(A.k, A.b.request("/sso/update-provider", { providerId: "p-old", domain: "x.c4.test" }))).status).toBe(200);
      const mark = w.c.log.length;
      answers.push((await start(w, { email })).answer);
      if (n > 1) expect(reads(w.c, mark, k, true)).toEqual([`${A.k}:findOne+secrets@c4.test`, `${A.k}:findOne`, `${A.k}:findOne+secrets@x.c4.test`]);
      g.open();
      w.c.hold = () => undefined;
      w.c.deadline = () => undefined;
    }
    expect(answers).toEqual([
      [200, "p-old"],
      [200, "p-old"],
    ]);
  });

  it("m-3: one home, one instant: the order is seq's, as N = 1's rowid", async () => {
    const one = await oneInstant(1);
    expect(one).toEqual([
      [200, "first"],
      [200, "first"],
    ]);
    expect(await oneInstant(N)).toEqual(one);
  });

  it("m-3: a home whose clock goes back keeps `at` at its latest: the order stays the registration's", async () => {
    const one = await clockBack(1);
    expect(one).toEqual([
      [200, "before"],
      [200, "before"],
    ]);
    expect(await clockBack(N)).toEqual(one);
  });

  it("m-6: only sso's own shapes read the index; a read by domain with sortBy, select, join, or as a findMany is refused", () => {
    const names: FieldNames = { logical: (_m, f) => f, physical: (_m, f) => f, has: () => true };
    const where = [{ field: "domain", value: "acme.test", operator: "eq" as const, connector: "AND" as const }];
    const shape = (op: "findOne" | "findMany", extra: Record<string, unknown> = {}) => classify(N, op, { model: "ssoProvider", modelKey: "ssoProvider", where, ...extra }, names, [], false, "start").t;
    expect(shape("findOne")).toBe("ssoDomain");
    expect([shape("findOne", { sortBy: { field: "providerId", direction: "asc" } }), shape("findOne", { select: ["id", "domain"] }), shape("findOne", { join: { user: true } }), shape("findMany"), shape("findMany", { sortBy: { field: "providerId", direction: "asc" } })]).toEqual(["refused", "refused", "refused", "refused", "refused"]);
    const all = (extra: Record<string, unknown> = {}) => classify(N, "findMany", { model: "ssoProvider", modelKey: "ssoProvider", ...extra }, names, [], false, "start").t;
    expect([all(), all({ select: ["id"] }), all({ join: { user: true } })]).toEqual(["ssoWalk", "refused", "refused"]);
  });

  it("Mira: mixed-case and padded starts by domain alone answer as at N = 1, and land on one shard per domain", async () => {
    const bodies = [{ domain: "  ACME.test " }, { domain: "Exact.Test" }, { domain: "x.ACME.test\t" }, { domain: "acme.test" }, { domain: " DUP.test" }];
    const answers: unknown[] = [];
    for (const n of [1, N]) {
      const w = await world(n);
      await providers(w);
      const out: unknown[] = [];
      for (const body of bodies) out.push((await start(w, body)).answer);
      answers.push(out);
    }
    expect(answers[1]).toEqual(answers[0]);
    expect(answers[0]).toEqual([
      [200, "parent"],
      [200, "exact"],
      [200, "parent"],
      [200, "parent"],
      [200, "dup1"],
    ]);
    const shardOf = async (domain: string) => (await routeRequest(host, new Browser((await world(N)).c).request("/sign-in/sso", { domain, callbackURL: "/home" }), "/sign-in/sso", {})).shard;
    expect(await shardOf("  ACME.test ")).toBe(await shardOf("acme.test"));
  });

  it("nit-2: an earlier read of another user in the callback (a plugin's after-hook ahead of sso's) changes nothing: N = 1's memberships", async () => {
    const out: unknown[] = [];
    for (const n of [1, N]) {
      let other = "";
      const before: BetterAuthPlugin = {
        id: "reads-another-user",
        hooks: { after: [{ matcher: (ctx) => ctx.path?.startsWith("/callback/") ?? false, handler: createAuthMiddleware(async (ctx) => void (await ctx.context.internalAdapter.findUserById(other))) }] },
      };
      const w = await world(n, { verify: true, before: [before] });
      const [A, B] = [await owner(w, 1, "orga"), await owner(w, 2, "orgb")];
      other = w.c.shards.flatMap((s) => s.store.peek(`SELECT "id" FROM "user" WHERE "email" = ?`, "orgb@owners.example"))[0]!.id as string;
      await register(w, A, "mine", "mine.test");
      await register(w, B, "owners", "owners.example");
      verify(w, A, "mine");
      verify(w, B, "owners");
      await googleSignIn(w, 3, "g@mine.test");
      out.push([memberships(w, "g@mine.test"), w.picks]);
    }
    expect(out[1]).toEqual(out[0]);
    expect(out[0]).toEqual([[{ slug: "orga", role: "member" }], [["mine", true]]]);
  });
});

describe("seeded bugs are caught (#407)", () => {
  it("busy-unrecorded: AUTH_BUSY thrown, not recorded: Better Auth's after-hook swallows it (the deadline, the pick gone)", async () => {
    const busy = await busyCallback(N, "busy-unrecorded");
    expect(busy.first).not.toEqual([503, "AUTH_BUSY", false, 1]);
    expect(busy.first[2]).toBe(true);
    const gone = await pickGone("busy-unrecorded");
    expect(gone.first).not.toEqual([503, "AUTH_BUSY", false, 1]);
    expect(gone.first[2]).toBe(true);
  });
  it("sso-pick-stale: the pick gone kept from its secret-free read: assigned to a deleted provider", async () => {
    const gone = await pickGone("sso-pick-stale");
    expect(gone.members).toEqual([{ slug: "orga", role: "member" }]);
    expect(gone.picks).toEqual([["ph-a", false]]);
  });
  it("sso-no-recheck: the start's candidate taken without its live domain: read whole, then dropped by sso's own match, no provider", async () => {
    const w = await world(N, { seeded: "sso-no-recheck" });
    const [A, B] = [await owner(w, 1, "orga"), await owner(w, 2, "orgb")];
    await register(w, A, "p-old", "c3.test");
    await register(w, B, "p-new", "c3.test");
    const { email, k } = await startAway(w, "x.c3.test", [A.k, B.k]);
    const g = gate();
    w.c.hold = (call) => (call.op === "deliver" && call.from === A.k && call.to === k ? g.held : undefined);
    w.c.deadline = (of) => (of === "flush" ? Promise.resolve() : undefined);
    w.tick();
    expect((await A.b.send(A.k, A.b.request("/sso/update-provider", { providerId: "p-old", domain: "elsewhere.test" }))).status).toBe(200);
    const mark = w.c.log.length;
    expect((await start(w, { email })).answer).toEqual([404, NONE]);
    expect(reads(w.c, mark, k, true)).toEqual([`${A.k}:findOne+secrets@c3.test`, `${A.k}:findOne`, `${A.k}:findOne+secrets@elsewhere.test`]);
    g.open();
    w.c.hold = () => undefined;
  });
  it("sso-no-seq: one home's providers of one instant by id: the later provider first", async () => {
    expect(await oneInstant(N, "sso-no-seq")).not.toEqual(await oneInstant(1));
  });
  it("sso-clock: `at` from the home's clock alone: its instants go back (the index invariant)", async () => {
    await expect(clockBack(N, "sso-clock")).rejects.toThrow(/instants go back by seq/);
  });
});

/**
 * #407 (the manager's follow-up): sso's assignment creates the member on O, which registers the user with its home
 * first (`refAdd`, §6.2). That home held past the `refAdd` deadline: O answers AUTH_BUSY, which the callback's shard
 * rebuilds and records (`authBusy`), so the swallowing after-hook still answers 503 with no cookie; released, a new
 * sign-in assigns as at N = 1. The callback runs on 3, where the new user is homed; O is 1.
 */
async function refAddBusy(n: number, seeded?: Seed) {
  const w = await world(n, { verify: true, ...(seeded ? { seeded } : {}) });
  const A = await owner(w, 1, "orga");
  await register(w, A, "rf-a", "rf.test");
  verify(w, A, "rf-a");
  const g = gate();
  const held: string[] = [];
  if (n > 1) {
    w.c.hold = (call) => (call.op === "refAdd" ? (held.push(`${call.from}>${call.to}`), g.held) : undefined);
    w.c.deadline = (of) => (of === "refAdd" ? Promise.resolve() : undefined);
  }
  const first = await answered(w, "g@rf.test", await callback(w, "g@rf.test", `code-rf1-${n}-${seeded}`));
  const members = memberships(w, "g@rf.test");
  g.open();
  w.c.hold = () => undefined;
  w.c.deadline = () => undefined;
  if (n > 1) await w.c.alarms({ all: true, rounds: 2 });
  const retry = await answered(w, "g@rf.test", await callback(w, "g@rf.test", `code-rf2-${n}-${seeded}`));
  if (n > 1) await w.c.alarms({ all: true, rounds: 2 });
  return { first, held: [...new Set(held)], members, retry, after: memberships(w, "g@rf.test") };
}

/** A response whole: status, body, headers (sorted). */
const whole = async (res: Response) => ({ status: res.status, body: await res.text(), headers: [...res.headers].sort() });

/**
 * Two AUTH_BUSYs that reach Better Auth's answer (no library swallows them): the start's read past its deadline, and
 * `/sso/providers`' scatter with a shard past its deadline. Each answer whole, recorded (`seeded` none) or not.
 */
async function propagated(seeded?: Seed) {
  const w = await world(N, seeded ? { seeded } : {});
  const [A, B] = [await owner(w, 1, "orga"), await owner(w, 2, "orgb")];
  await register(w, A, "pp-a", "pp.test");
  await register(w, B, "pp-b", "pp.test");
  const { email, k } = await startAway(w, "pp.test", [A.k, B.k]);
  const g = gate();
  w.c.hold = (call) => (call.op === "remote" && call.to === A.k && (call.arg as { args: { model: string } }).args.model === "ssoProvider" ? g.held : undefined);
  w.c.deadline = (of) => (of === "sso" || of === "scatter" ? Promise.resolve() : undefined);
  const b = new Browser(w.c);
  const start = await whole(await w.c.handle(k, b.request("/sign-in/sso", { email, callbackURL: "/home" })));
  const list = await whole(await w.c.handle(B.k, B.b.request("/sso/providers")));
  g.open();
  w.c.hold = () => undefined;
  w.c.deadline = () => undefined;
  return { start, list };
}

describe("#407: every AUTH_BUSY recorded where it is built", () => {
  it("the assignment's refAdd to the user's home past its deadline: 503 AUTH_BUSY, no session cookie; a new sign-in assigns as at N = 1", async () => {
    const one = await refAddBusy(1);
    expect(one).toEqual({ first: [302, "redirect", true, 1], held: [], members: [{ slug: "orga", role: "member" }], retry: [302, "redirect", true, 2], after: [{ slug: "orga", role: "member" }] });
    expect(await refAddBusy(N)).toEqual({ first: [503, "AUTH_BUSY", false, 1], held: ["1>3"], members: [], retry: [302, "redirect", true, 2], after: one.after });
  });

  it("an AUTH_BUSY that reached Better Auth's answer is answered as before: the same status, body and headers, recorded or not", async () => {
    const recorded = await propagated();
    expect(recorded.start.status).toBe(503);
    expect(recorded.list.status).toBe(503);
    expect(JSON.parse(recorded.start.body).code).toBe("AUTH_BUSY");
    expect(JSON.parse(recorded.list.body).code).toBe("AUTH_BUSY");
    expect(recorded.start.headers).toContainEqual(["retry-after", "1"]);
    // The messages name random ids (the start's email, the shards' providers): compared with them masked.
    const masked = (x: Awaited<ReturnType<typeof propagated>>) => JSON.stringify(x).replace(/u\d+@pp\.test/g, "<email>");
    expect(masked(await propagated("busy-unrecorded"))).toBe(masked(recorded));
  });
});

/**
 * #407 re-check B m-3: the assignment's lone candidate `ls-a` changed from `from` to `to` on its home (and verified
 * again: sso's update resets it) while the callback's shard (3) lags. Its whole read is conditioned on the domain the
 * index names, so a stale one ships no secret; its live row comes without, and is read whole only if it still matches.
 */
async function loneStale(n: number, from: string, to: string, email: string) {
  const w = await world(n, { verify: true });
  const A = await owner(w, 1, "orga");
  await register(w, A, "ls-a", from);
  verify(w, A, "ls-a");
  const g = gate();
  if (n > 1) {
    w.c.hold = (call) => (call.op === "deliver" && call.from === A.k && call.to === 3 ? g.held : undefined);
    w.c.deadline = (of) => (of === "flush" ? Promise.resolve() : undefined);
  }
  w.tick();
  expect((await A.b.send(A.k, A.b.request("/sso/update-provider", { providerId: "ls-a", domain: to }))).status).toBe(200);
  verify(w, A, "ls-a");
  const mark = w.c.log.length;
  const first = await answered(w, email, await callback(w, email, `code-ls-${n}-${to}`));
  const pinned = reads(w.c, mark, undefined, true);
  g.open();
  w.c.hold = () => undefined;
  w.c.deadline = () => undefined;
  return { first, pinned, members: memberships(w, email), picks: w.picks };
}

describe("#407 round 2 (re-check B)", () => {
  it("m-3: the assignment's lone candidate under a stale index: no secret crosses unless it still matches; the answer is N = 1's", async () => {
    for (const [from, to, email] of [
      ["one.test", "elsewhere.test", "g@one.test"],
      ["x.mv.test", "mv.test", "g@y.x.mv.test"],
    ] as const) {
      const one = await loneStale(1, from, to, email);
      const four = await loneStale(N, from, to, email);
      expect({ ...four, pinned: [] }, email).toEqual(one);
      // The index still names `from` on 3: the whole read under it finds nothing; the live row comes without secrets.
      expect(four.pinned, email).toEqual(to === "elsewhere.test" ? ["1:findMany+secrets@one.test", "1:findMany"] : ["1:findMany+secrets@x.mv.test", "1:findMany", "1:findOne+secrets@mv.test"]);
    }
  });

  it("nit-1: the start's stale candidate changed again between its secret-free and its whole read: 503 AUTH_BUSY, no secret read", async () => {
    const w = await world(N);
    const [A, B] = [await owner(w, 1, "orga"), await owner(w, 2, "orgb")];
    await register(w, A, "p-old", "c5.test");
    await register(w, B, "p-new", "c5.test");
    const { email, k } = await startAway(w, "x.c5.test", [A.k, B.k]);
    const g = gate();
    w.c.hold = (call) => (call.op === "deliver" && call.from === A.k && call.to === k ? g.held : undefined);
    w.c.deadline = (of) => (of === "flush" ? Promise.resolve() : undefined);
    w.tick();
    // Still matching (x.c5.test): the walk reads it whole under x.c5.test; that read held, the domain changes again.
    expect((await A.b.send(A.k, A.b.request("/sso/update-provider", { providerId: "p-old", domain: "x.c5.test" }))).status).toBe(200);
    const third = gate();
    let seen = 0;
    const lagging = w.c.hold;
    w.c.hold = (call) => (providerRead(A.k)(call) && call.from === k && ++seen === 3 ? (third.reached(), third.held) : lagging(call));
    const mark = w.c.log.length;
    const s = start(w, { email });
    await third.at;
    w.tick();
    expect((await A.b.send(A.k, A.b.request("/sso/update-provider", { providerId: "p-old", domain: "gone.test" }))).status).toBe(200);
    third.open();
    expect((await s).answer).toEqual([503, "AUTH_BUSY"]);
    expect(reads(w.c, mark, k, true)).toEqual([`${A.k}:findOne+secrets@c5.test`, `${A.k}:findOne`, `${A.k}:findOne+secrets@x.c5.test`]);
    g.open();
    w.c.hold = () => undefined;
    w.c.deadline = () => undefined;
  });
});

describe("seeded bugs are caught (#407, the recording)", () => {
  it("busy-unrecorded: the refAdd's AUTH_BUSY swallowed by the after-hook: 302 with the session cookie, no membership", async () => {
    const got = await refAddBusy(N, "busy-unrecorded");
    expect(got.first).not.toEqual([503, "AUTH_BUSY", false, 1]);
    expect(got.first[2]).toBe(true);
    expect(got.members).toEqual([]);
  });
});

/**
 * sso's own tldts (the copy its package resolves, not this package's): drift between it and `tldts-core` fails here
 * (#407 nit-4).
 */
const { getHostname } = createRequire(join(realpathSync(join(HERE, "../../node_modules/@better-auth/sso")), "package.json"))("tldts") as typeof import("tldts");

describe("the parser: tldts-core's hostname step is sso's getHostname", () => {
  it("on a corpus and 4000 seeded random strings, against sso's installed tldts", async () => {
    const hn = await hostnames();
    const corpus = ["Acme.COM", "https://acme.com/x", "acme.com:8080", "foo bar", ".acme.com", "*.acme.com", "-a.com", "a..b.com", "@acme.com", "", " ", "acme.com.", "ACME.com,", "http://[::1]/", "127.0.0.1", "xn--bcher-kva.example", "bücher.example", "a_b.example", "user@host.example", "mailto:a@b.example", "//acme.com", "acme.com/path?q=1#f", "a.b.c.d.e.f.example", "a".repeat(64) + ".example", "localhost", "exa mple.com", "\tacme.com\n"];
    let seed = 402;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed / 2 ** 31);
    const alphabet = "abcAB019.-_:/@*[] %?#\\,ü";
    for (let i = 0; i < 4000; i++) corpus.push(Array.from({ length: 1 + Math.floor(rnd() * 16) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join(""));
    for (const s of corpus) expect(hn(s), JSON.stringify(s)).toBe(getHostname(s));
  });
});
