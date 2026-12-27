/**
 * #217 c5b3 in workerd (docs/design/auth-sharding.md §3.1 step 4.3, §4.4, §6.7–§6.9, §18 c5b row): the organization
 * endpoints on 4 real Auth shards (`AUTH_SHARDS`, through the Worker): the `auth_org` cookie and the active-org check
 * (one redirect at most, a raced set-active served with remote reads), the invitations scatter (N calls, `(createdAt,
 * id)`, AUTH_BUSY and never a partial list), accept-invitation (at most once, only by its invitee, the invitee's
 * session read from its home), and an org's deletion that nothing brings back. No real-time wait: every hold is a
 * test hook released by the test, every bounded wait (`scatter`, `refAdd`) ends on the test's own promise.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { importPlaceKey, shardOf } from "../src/routing.ts";
import { uncountedAuthStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { Client, rnd } from "./helpers.ts";
import { SHARDS_ACCEPT_HOOK, SHARDS_DEADLINE, SHARDS_HANDLE_HOOK, SHARDS_PLACE_KEY, SHARDS_REFADD_HOOK, SHARDS_REMOTE_HOOK, SHARDS_RPCS } from "./worker.ts";

const N = 4;
const bindings = env as unknown as Record<string, unknown>;
const raw = (k: number) => uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS", "auth", { shard: k });
const sql = (k: number, q: string, ...p: unknown[]) => runInDurableObject(raw(k), (_i, st) => st.storage.sql.exec(q, ...p).toArray());
const hooks = globalThis as unknown as Record<symbol, ((m: unknown, shard?: number) => unknown) | undefined>;

afterEach(() => {
  for (const h of [SHARDS_ACCEPT_HOOK, SHARDS_HANDLE_HOOK, SHARDS_REFADD_HOOK, SHARDS_REMOTE_HOOK]) delete hooks[h];
  delete SHARDS_DEADLINE.of;
  SHARDS_RPCS.length = 0;
});

/**
 * Whether `held` (a hold the test set) was reached before any of `requests` answered: a request that answers without
 * reaching it fails the test by assertion, never by its timeout.
 */
const reached = (held: Promise<unknown>, ...requests: Promise<unknown>[]) => Promise.race([held.then(() => true), ...requests.map((r) => r.then(() => false))]);

/** A promise and its resolver: a gate the test opens. */
function gate<T = void>() {
  let open!: (v: T) => void;
  const p = new Promise<T>((r) => (open = r));
  return { p, open };
}

/** An email whose directory shard (its new user's home, D-c3) is `d`; `prefix` keeps mixed case (§2.2 lowercases it). */
async function emailAt(d: number, prefix = "u"): Promise<string> {
  const key = await importPlaceKey(SHARDS_PLACE_KEY);
  // A quarter of the draws land on d: 512 of them all missing it is (3/4)^512, never a flake.
  for (let i = 0; i < 512; i++) {
    const email = `${prefix}${rnd()}@Org.Test`;
    const v = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`email:${email.toLowerCase()}`)));
    if ((((v[0]! << 8) | v[1]!) % 4096) % N === d) return email;
  }
  throw new Error(`org-endpoints: no email among 512 on directory shard ${d}`);
}

type User = { c: Client; token: string; id: string; email: string; home: number };
const H = { "x-auth": "shards" };
const bearer = (u: User) => ({ ...H, authorization: `Bearer ${u.token}` });

/** A user signed up in a browser (its cookies in `c`), homed on `home`, its email verified there. */
async function user(home: number, prefix?: string): Promise<User> {
  const c = new Client();
  const email = await emailAt(home, prefix);
  const up = await c.req("/api/auth/sign-up/email", { headers: H, body: { email, password: "password-123456", name: "U" } });
  expect(up.status, up.text).toBe(200);
  expect(shardOf(up.json.user.id, N)).toBe(home);
  await sql(home, `UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`, up.json.user.id);
  return { c, token: up.json.token, id: up.json.user.id, email, home };
}
/** An organization of `owner`'s (on its home, §6.9 `create`). */
async function orgOf(owner: User): Promise<{ id: string; slug: string }> {
  const o = await owner.c.req("/api/auth/organization/create", { headers: bearer(owner), body: { name: `Org ${rnd()}`, slug: `org-${rnd()}` } });
  expect(o.status, o.text).toBe(200);
  return { id: o.json.id, slug: o.json.slug };
}
async function invite(by: User, orgId: string, email: string, role = "member"): Promise<string> {
  const r = await by.c.req("/api/auth/organization/invite-member", { headers: bearer(by), body: { email, role, organizationId: orgId } });
  expect(r.status, r.text).toBe(200);
  return r.json.id as string;
}
/** A request as a browser sends it (its cookies, the session among them), or as a bearer client (no cookie jar). */
const browser = (u: User, path: string, body?: unknown) => u.c.req(`/api/auth${path}`, { headers: H, ...(body !== undefined ? { body } : {}) });
const asBearer = (u: User, path: string, body?: unknown) => new Client().req(`/api/auth${path}`, { headers: bearer(u), ...(body !== undefined ? { body } : {}) });
/** The shards whose `handle` a call reached, in order. */
async function handled<R>(fn: () => Promise<R>): Promise<{ r: R; shards: number[]; remotes: Array<[number, string]> }> {
  SHARDS_RPCS.length = 0;
  const r = await fn();
  return { r, shards: SHARDS_RPCS.filter(([, m]) => m === "handle").map(([k]) => k), remotes: SHARDS_RPCS.filter(([, m]) => m === "remote") };
}
const orgCookie = (u: User | Client) => ("c" in u ? u.c : u).jar.get("acme.auth_org");
/**
 * A bearer client that keeps its route cookies (`auth_org`) but has no cookie cache: Better Auth reads its session's
 * row on its home, as the active-org check does (a browser's cookie cache answers both without a call).
 */
function cli(u: User, org?: string) {
  const c = new Client();
  if (org) c.jar.set("acme.auth_org", org);
  const req = async (path: string, body?: unknown) => {
    const r = await c.req(`/api/auth${path}`, { headers: bearer(u), ...(body !== undefined ? { body } : {}) });
    // Only the route cookie is kept: a cookie cache the answer set would be read before the session's row.
    for (const k of [...c.jar.keys()]) if (k !== "acme.auth_org") c.jar.delete(k);
    return r;
  };
  return Object.assign(c, { call: req });
}

describe("the auth_org cookie and the active-org check (§3.1 step 4.3, §6.9 'active org')", () => {
  it("set by the accept and set-active; the cookie's shard serves with no redirect, the session's home redirects once without it, and the check costs no call", async () => {
    // A owns X (on 1); B (homed on 2) accepts its invitation: X becomes B's active organization.
    const A = await user(1);
    const X = await orgOf(A);
    const B = await user(2);
    const inv = await invite(A, X.id, B.email);
    const acc = await handled(() => browser(B, "/organization/accept-invitation", { invitationId: inv }));
    expect(acc.r.status, acc.r.text).toBe(200);
    expect(acc.shards).toEqual([1]);
    expect(orgCookie(B)).toMatch(/^1\./);
    expect(acc.r.headers.has("x-ember-auth-org")).toBe(false);
    // set-active X refreshes the browser's cookie cache (the accept does not, at N = 1 either); on B's home (§6.9).
    const set = await handled(() => browser(B, "/organization/set-active", { organizationId: X.id }));
    expect([set.r.status, set.shards]).toEqual([200, [2]]);
    expect(orgCookie(B)).toMatch(/^1\./);
    // With the cookie: shard 1 checks the cookie cache, as Better Auth reads it, and serves: no call to B's home.
    const full = await handled(() => browser(B, "/organization/get-full-organization"));
    expect(full.r.status, full.r.text).toBe(200);
    expect(full.r.json.id).toBe(X.id);
    expect(full.shards).toEqual([1]);
    expect(full.remotes).toEqual([]);
    // A client without a cookie cache: the check reads B's session row on 2, and Better Auth's own read of it is
    // answered by the check's (`remember`): the same 2 calls as without any check (the session and its user).
    const rows = await handled(() => cli(B, orgCookie(B)).call("/organization/get-full-organization"));
    expect(rows.r.json).toEqual(full.r.json);
    expect(rows.shards).toEqual([1]);
    // Seeded (the check's reads not kept): 4, caught here.
    expect(rows.remotes).toEqual([
      [2, "remote"],
      [2, "remote"],
    ]);
    // A bearer client (no cookie jar): its home checks, one redirect to 1, the same body (§3.2: +1 call).
    const viaHome = await handled(() => asBearer(B, "/organization/get-full-organization"));
    expect(viaHome.r.status).toBe(200);
    expect(viaHome.shards).toEqual([2, 1]);
    expect(viaHome.r.json).toEqual(full.r.json);
    expect(viaHome.r.headers.getSetCookie().find((c) => c.startsWith("acme.auth_org="))).toMatch(/^acme\.auth_org=1\./);
    // Old-Worker-new-DO compatibility: `x-ember-auth-active-org` header still triggers the active-org redirect (#250).
    const oldWorkerOrg = await raw(2).handle(
      new Request("https://app.example/api/auth/organization/get-full-organization", {
        headers: { authorization: `Bearer ${B.token}`, "x-ember-auth-shard": "2", "x-ember-auth-active-org": "1" },
      }),
    );
    expect([oldWorkerOrg.status, oldWorkerOrg.headers.get("x-ember-auth-route")]).toEqual([307, "1"]);
    // New-Worker options form: `opts.activeOrg` triggers the same redirect without any header.
    const newWorkerOrg = await raw(2).handle(
      new Request("https://app.example/api/auth/organization/get-full-organization", {
        headers: { authorization: `Bearer ${B.token}` },
      }),
      undefined,
      { shard: 2, activeOrg: true },
    );
    expect([newWorkerOrg.status, newWorkerOrg.headers.get("x-ember-auth-route")]).toEqual([307, "1"]);
    // Review finding 2: when a new Worker passes `opts.shard` without `activeOrg`, a stray `x-ember-auth-active-org` header is ignored.
    const strayOrgHeader = await raw(2).handle(
      new Request("https://app.example/api/auth/organization/get-full-organization", {
        headers: { authorization: `Bearer ${B.token}`, "x-ember-auth-active-org": "1" },
      }),
      undefined,
      { shard: 2 },
    );
    expect([strayOrgHeader.status, strayOrgHeader.headers.get("x-ember-auth-route")]).toEqual([200, null]);
    // Every active-org row of §6.9 lands on 1 with the cookie.
    for (const path of ["/organization/get-organization", "/organization/get-active-member", "/organization/get-active-member-role", "/organization/list-members", "/organization/list-invitations", "/organization/list-teams"]) {
      const r = await handled(() => browser(B, path));
      expect(r.r.status, `${path}: ${r.r.text}`).toBeLessThan(500);
      expect(r.shards, path).toEqual([1]);
    }
    // set-active (null): the cookie is cleared; the next active-org request goes to B's home and is not redirected.
    const off = await handled(() => browser(B, "/organization/set-active", { organizationId: null }));
    expect(off.r.status, off.r.text).toBe(200);
    expect(off.shards).toEqual([2]);
    expect(orgCookie(B)).toBeUndefined();
    const none = await handled(() => browser(B, "/organization/get-full-organization"));
    expect(none.shards).toEqual([2]);
    // set-active X: on B's home (§6.9), the cookie set to X's shard again.
    expect((await browser(B, "/organization/set-active", { organizationId: X.id })).status).toBe(200);
    expect(orgCookie(B)).toMatch(/^1\./);
  });

  it("get-organization answers N = 1's body by id and, through the Worker with the auth_org cookie, by the active organization (re-check B m-1 on #401)", async () => {
    /** The owner (homed on `homes[0]`) and a member (on `homes[1]`, a browser), at N = 1 without `homes`. */
    const run = async (headers: Record<string, string>, homes?: readonly [number, number]) => {
      const signUp = async (home?: number) => {
        const c = new Client();
        const email = home === undefined ? `n1-${rnd()}@org.test` : await emailAt(home);
        const up = await c.req("/api/auth/sign-up/email", { headers, body: { email, password: "password-123456", name: "U" } });
        expect(up.status, up.text).toBe(200);
        return { c, auth: { ...headers, authorization: `Bearer ${up.json.token}` }, id: up.json.user.id as string, email };
      };
      const owner = await signUp(homes?.[0]);
      const slug = `g-${rnd()}`;
      const o = await owner.c.req("/api/auth/organization/create", { headers: owner.auth, body: { name: "G", slug, metadata: { tier: "gold" } } });
      expect(o.status, o.text).toBe(200);
      const member = await signUp(homes?.[1]);
      const inv = await owner.c.req("/api/auth/organization/invite-member", { headers: owner.auth, body: { email: member.email, role: "member", organizationId: o.json.id } });
      expect(inv.status, inv.text).toBe(200);
      // The member's browser: the accept sets auth_org, set-active refreshes its cookie cache.
      for (const [path, body] of [["/organization/accept-invitation", { invitationId: inv.json.id }], ["/organization/set-active", { organizationId: o.json.id }]] as const) {
        const r = await member.c.req(`/api/auth${path}`, { headers, body });
        expect(r.status, `${path}: ${r.text}`).toBe(200);
      }
      const byId = await owner.c.req(`/api/auth/organization/get-organization?organizationId=${o.json.id}`, { headers: owner.auth });
      const active = await handled(() => member.c.req("/api/auth/organization/get-organization", { headers }));
      expect([byId.status, active.r.status], active.r.text).toEqual([200, 200]);
      const labels = new Map([[o.json.id as string, "O"], [slug, "slug"], [owner.id, "W"], [member.id, "M"]]);
      const norm = (v: unknown) => JSON.parse(JSON.stringify(v, (k, x: unknown) => (typeof x !== "string" ? x : labels.get(x) ?? (k === "createdAt" || k === "updatedAt" ? "<t>" : x))));
      return { bodies: norm({ byId: byId.json, active: active.r.json }), shards: active.shards, cookie: member.c.jar.get("acme.auth_org") };
    };
    const one = await run({ "x-auth": "shards-n1" });
    // Owner and organization on 1, the member homed on 2: its cookie names 1, which serves with no redirect.
    const four = await run(H, [1, 2]);
    expect([four.shards, four.cookie]).toEqual([[1], expect.stringMatching(/^1\./)]);
    expect(one.cookie).toBeUndefined();
    // Better Auth 1.7.28 answers the stored metadata, a string, here (get-full-organization parses it).
    expect(one.bodies).toEqual({ byId: { id: "O", name: "G", slug: "slug", logo: null, createdAt: "<t>", metadata: JSON.stringify({ tier: "gold" }) }, active: expect.anything() });
    expect(one.bodies.active).toEqual(one.bodies.byId);
    expect(four.bodies).toEqual(one.bodies);
  });

  it("a stale cookie is checked and redirected once, then names the right shard; a forged one is ignored; a non-member's copy of it decides nothing", async () => {
    const [A, C] = [await user(1), await user(3)];
    const [X, Y] = [await orgOf(A), await orgOf(C)];
    const B = await user(2);
    const [i1, i2] = [await invite(A, X.id, B.email), await invite(C, Y.id, B.email)];
    const b = cli(B);
    expect((await b.call("/organization/accept-invitation", { invitationId: i1 })).status).toBe(200);
    // Y's accept by another client: the session's active org is Y (on 3), this client's cookie still names 1.
    expect((await asBearer(B, "/organization/accept-invitation", { invitationId: i2 })).status).toBe(200);
    expect(orgCookie(b)).toMatch(/^1\./);
    const stale = await handled(() => b.call("/organization/get-full-organization"));
    expect(stale.r.status).toBe(200);
    expect(stale.r.json.id).toBe(Y.id);
    // Seeded (no redirect when stale: served on 1 with remote reads), caught: the shards would be [1].
    expect(stale.shards).toEqual([1, 3]);
    expect(orgCookie(b)).toMatch(/^3\./);
    // Its MAC's first character changed (#391): ignored, the session's home decides and redirects to 3.
    const mac = orgCookie(b)!.split(".")[1]!;
    const f = await handled(() => cli(B, `3.${mac[0] === "A" ? "B" : "A"}${mac.slice(1)}`).call("/organization/get-full-organization"));
    expect(f.r.json?.id).toBe(Y.id);
    expect(f.shards).toEqual([2, 3]);
    // D, a member of nothing, with B's valid cookie (it names a shard, never an org or a user): the same answer as
    // without it, from its own session's check; and Y by its id is Better Auth's 403 either way.
    const D = await user(0);
    const copied = await handled(() => cli(D, orgCookie(b)).call("/organization/get-full-organization"));
    const own = await cli(D).call("/organization/get-full-organization");
    expect(copied.shards).toEqual([3]);
    expect([copied.r.status, copied.r.text]).toEqual([own.status, own.text]);
    const byId = await cli(D, orgCookie(b)).call(`/organization/get-full-organization?organizationId=${Y.id}`);
    expect([byId.status, byId.json?.code]).toEqual([403, (await cli(D).call(`/organization/get-full-organization?organizationId=${Y.id}`)).json?.code]);
    // Better Auth clears the active organization before its 403 (a committed write): the same answer clears the cookie
    // the request carried (nit-1 on #401). Seeded (only a 2xx's write taken): the cookie kept, caught here.
    expect(byId.headers.getSetCookie().find((c) => c.startsWith("acme.auth_org=")), "the 403 clears auth_org").toMatch(/^acme\.auth_org=; .*Max-Age=0/);
  });

  it("one redirect at most: a set-active that races the redirect is served by the shard redirected to with remote reads, never redirected again", async () => {
    const [A, C] = [await user(1), await user(3)];
    const [X, Y] = [await orgOf(A), await orgOf(C)];
    const B = await user(2);
    expect((await asBearer(B, "/organization/accept-invitation", { invitationId: await invite(C, Y.id, B.email) })).status).toBe(200);
    expect((await asBearer(B, "/organization/accept-invitation", { invitationId: await invite(A, X.id, B.email) })).status).toBe(200);
    // B's active org is X (on 1). A bearer request: its home (2) checks and redirects to 1; the re-send is held at 1.
    const at1 = gate();
    const release = gate();
    hooks[SHARDS_HANDLE_HOOK] = async (r, k) => {
      if (k === 1 && new URL((r as Request).url).pathname.endsWith("/get-full-organization")) {
        at1.open();
        await release.p;
      }
    };
    SHARDS_RPCS.length = 0;
    const pending = asBearer(B, "/organization/get-full-organization");
    expect(await reached(at1.p, pending), "the redirect's re-send reached shard 1").toBe(true);
    delete hooks[SHARDS_HANDLE_HOOK];
    // Meanwhile B switches to Y (on 3), on its home.
    expect((await asBearer(B, "/organization/set-active", { organizationId: Y.id })).status).toBe(200);
    release.open();
    const res = await pending;
    // Seeded (the re-send keeps the check): shard 1 redirects again, and the Worker answers AuthRouteLoop, caught here.
    expect(res.status, res.text).toBe(200);
    expect(res.json.id).toBe(Y.id);
    expect(SHARDS_RPCS.filter(([, m]) => m === "handle").map(([k]) => k)).toEqual([2, 1, 2]);
  });
});

describe("the invitations scatter (§4.4, §6.7): every shard's own rows, N calls, ordered by (createdAt, id)", () => {
  it("lists every invitation of a mixed-case email once, from three organizations' shards; a shard that does not answer is AUTH_BUSY, never a partial list", async () => {
    const owners = [await user(0), await user(1), await user(3)];
    const orgs = await Promise.all(owners.map(orgOf));
    const E = await user(2, "Mixed.Case.");
    expect(E.email).toMatch(/[A-Z]/);
    // Invited under another case: Better Auth lowercases at the invite and at the list, as at N = 1.
    const ids: string[] = [];
    for (const [i, o] of orgs.entries()) ids.push(await invite(owners[i]!, o.id, E.email.toUpperCase()));
    for (const [i, o] of orgs.entries()) expect(await sql(shardOf(o.id, N), `SELECT "email" FROM "invitation" WHERE "id" = ?`, ids[i])).toEqual([{ email: E.email.toLowerCase() }]);
    // Their createdAt (the test's own instants, stored as the adapter stores a Date): 3's first, then 0's, then 1's,
    // so the shards' order is not the list's (review A m-1). Seeded (no sort): [0, 1, 3]'s, caught below.
    const t0 = Date.UTC(2026, 0, 1);
    for (const [i, at] of [1, 2, 0].entries()) await sql(shardOf(orgs[i]!.id, N), `UPDATE "invitation" SET "createdAt" = ? WHERE "id" = ?`, new Date(t0 + at * 1000).toISOString(), ids[i]);
    const list = await handled(() => cli(E).call("/organization/list-user-invitations"));
    expect(list.r.status, list.r.text).toBe(200);
    expect(list.shards).toEqual([2]);
    // N calls: one remote read per other shard, the organization rows carried with them (no join call).
    expect(list.remotes.map(([k]) => k).sort()).toEqual([0, 1, 3]);
    const got = list.r.json as Array<{ id: string; createdAt: string; organizationName: string; organizationId: string }>;
    expect(got.map((g) => g.id).sort()).toEqual([...ids].sort());
    expect(got.map((g) => g.id)).toEqual([ids[2], ids[0], ids[1]]);
    for (const g of got) expect(g.organizationName).toMatch(/^Org /);
    // Shard 3 holds its part until the scatter's deadline (the test's promise) ends the call: 503, no list.
    const held = gate();
    const deadline = gate();
    hooks[SHARDS_REMOTE_HOOK] = async (m, k) => {
      if (k === 3 && (m as { op: string; args: { model: string } }).op === "findMany" && (m as { args: { model: string } }).args.model === "invitation") {
        deadline.open();
        await held.p;
      }
    };
    SHARDS_DEADLINE.of = (of) => (of === "scatter" ? deadline.p : undefined);
    // The call raced against the hold (Mira r4902676927): a scatter that never reaches 3 fails here, not by a timeout.
    const busyP = cli(E).call("/organization/list-user-invitations");
    expect(await reached(deadline.p, busyP), "the scatter reached shard 3").toBe(true);
    const busy = await busyP;
    held.open();
    // Seeded (a failure dropped from the merge): 200 with two invitations, caught here.
    expect(busy.status, busy.text).toBe(503);
    expect(busy.json).toMatchObject({ code: "AUTH_BUSY" });
  });
});

describe("accept-invitation (§6.7, §6.9): at most once, only by its invitee, with its session read from its home", () => {
  // Held at its refAdd, before Ember's check that the user is no member (#596): the second finds the first's row. Held in
  // the app's hook, after that check: Better Auth's conditional update of the invitation alone decides.
  it.each([
    { held: "at its refAdd", hook: SHARDS_REFADD_HOOK, of: (m: unknown, k?: number) => (k === 2 ? (m as { userId: string }).userId : null), code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION" },
    { held: "in the app's beforeAcceptInvitation", hook: SHARDS_ACCEPT_HOOK, of: (d: unknown) => (d as { user: { id: string } }).user.id, code: "INVITATION_NOT_FOUND" },
  ])("two accepts racing past the pending check (each held $held): one member row, one 200, $code for the other", async ({ hook, of, code }) => {
    const A = await user(1);
    const X = await orgOf(A);
    const F = await user(2);
    const inv = await invite(A, X.id, F.email);
    // Another user's session: Better Auth's 403, nothing changed.
    const G = await user(3);
    const wrong = await asBearer(G, "/organization/accept-invitation", { invitationId: inv });
    expect([wrong.status, wrong.json?.code]).toEqual([403, "YOU_ARE_NOT_THE_RECIPIENT_OF_THE_INVITATION"]);
    const both = gate();
    let arrived = 0;
    const release = gate();
    hooks[hook] = async (m, k) => {
      if (of(m, k) !== F.id) return;
      if (++arrived === 2) both.open();
      await release.p;
    };
    // The refAdds' own 2 s end on a promise the test never settles: no real-time window.
    SHARDS_DEADLINE.of = (what) => (what === "refAdd" ? new Promise(() => {}) : undefined);
    const runs = [asBearer(F, "/organization/accept-invitation", { invitationId: inv }), asBearer(F, "/organization/accept-invitation", { invitationId: inv })];
    expect(await reached(both.p, ...runs), "both accepts were held").toBe(true);
    release.open();
    const out = await Promise.all(runs);
    // Seeded (the accept's conditional update dropped): held in the hook, two 200s and two member rows, caught here.
    expect(out.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(out.find((r) => r.status === 400)!.json?.code).toBe(code);
    expect(await sql(1, `SELECT COUNT(*) AS n FROM "member" WHERE "userId" = ? AND "organizationId" = ?`, F.id, X.id)).toEqual([{ n: 1 }]);
    expect(await sql(1, `SELECT "status" FROM "invitation" WHERE "id" = ?`, inv)).toEqual([{ status: "accepted" }]);
  });

  it("inviter, organization and invitee on three shards: the accept runs on O with the invitee's session read from its home", async () => {
    const A = await user(1);
    const X = await orgOf(A);
    const J = await user(0);
    expect((await asBearer(J, "/organization/accept-invitation", { invitationId: await invite(A, X.id, J.email, "admin") })).status).toBe(200);
    const K = await user(3);
    const inv = await invite(J, X.id, K.email);
    const acc = await handled(() => browser(K, "/organization/accept-invitation", { invitationId: inv }));
    expect(acc.r.status, acc.r.text).toBe(200);
    expect(acc.shards).toEqual([1]);
    expect(acc.remotes.some(([k]) => k === 3)).toBe(true);
    expect(orgCookie(K)).toMatch(/^1\./);
    expect(await sql(3, `SELECT "activeOrganizationId" AS a FROM "session" WHERE "userId" = ?`, K.id)).toEqual([{ a: X.id }]);
    expect(await sql(1, `SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?`, K.id, X.id)).toEqual([{ role: "member" }]);
    const list = await browser(K, "/organization/list");
    expect((list.json as Array<{ id: string }>).map((o) => o.id)).toEqual([X.id]);
  });
});

describe("an organization's deletion (§6.8, D-92): nothing brings it back", () => {
  it("an accept held at its refAdd while the organization is deleted answers Better Auth's INVITATION_NOT_FOUND; no row of it is left on any shard, its slug is free, and a stale auth_org gets Better Auth's own answer", async () => {
    const A = await user(1);
    const X = await orgOf(A);
    const M = await user(2);
    const m = cli(M);
    expect((await m.call("/organization/accept-invitation", { invitationId: await invite(A, X.id, M.email) })).status).toBe(200);
    expect(await sql(2, `SELECT COUNT(*) AS n FROM "_ember_auth_memberships" WHERE "orgId" = ?`, X.id)).toEqual([{ n: 1 }]);
    const team = await A.c.req("/api/auth/organization/create-team", { headers: bearer(A), body: { name: "t", organizationId: X.id } });
    expect(team.status).toBe(200);
    const P = await user(3);
    const inv = await invite(A, X.id, P.email);
    const arrived = gate();
    const release = gate();
    hooks[SHARDS_REFADD_HOOK] = async (m, k) => {
      if (k === 3 && (m as { userId: string }).userId === P.id) {
        arrived.open();
        await release.p;
      }
    };
    SHARDS_DEADLINE.of = (of) => (of === "refAdd" ? new Promise(() => {}) : undefined);
    const accept = asBearer(P, "/organization/accept-invitation", { invitationId: inv });
    expect(await reached(arrived.p, accept), "the accept reached its refAdd").toBe(true);
    const del = await asBearer(A, "/organization/delete", { organizationId: X.id });
    expect(del.status, del.text).toBe(200);
    release.open();
    const late = await accept;
    expect([late.status, late.json?.code]).toEqual([400, "INVITATION_NOT_FOUND"]);
    // Nothing of X on any shard: its row, members, invitations, teams, team members, and the mirror's rows of it (the
    // request's own flush sent them before it answered, §6.4). Its roles: `shard-org-bodies.test.ts` (dynamic roles).
    const T = team.json.id as string;
    for (const k of [0, 1, 2, 3]) {
      for (const [t, c, v] of [["organization", "id", X.id], ["member", "organizationId", X.id], ["invitation", "organizationId", X.id], ["team", "organizationId", X.id], ["teamMember", "teamId", T], ["_ember_auth_memberships", "orgId", X.id], ["_ember_auth_team_memberships", "teamId", T]] as const) {
        expect(await sql(k, `SELECT COUNT(*) AS n FROM "${t}" WHERE "${c}" = ?`, v), `${t} on ${k}`).toEqual([{ n: 0 }]);
      }
    }
    // O's copy of M's user row and M's home's reference to O (nit-3 on #401): what the deletion's refDel left.
    expect(await sql(1, `SELECT COUNT(*) AS n FROM "_ember_auth_member_users" WHERE "id" IN (?, ?)`, M.id, P.id)).toEqual([{ n: 0 }]);
    expect(await sql(2, `SELECT "shard", "live" FROM "_ember_auth_refs" WHERE "userId" = ?`, M.id)).toEqual([{ shard: 1, live: 0 }]);
    // P's accept registered it on its home before the deletion won: §6.2's "registration without a commit", a harmless
    // superset (c5a2-2: O's `refDel` ends it at P's next profile update), not a membership.
    expect(await sql(3, `SELECT "shard", "live" FROM "_ember_auth_refs" WHERE "userId" = ?`, P.id)).toEqual([{ shard: 1, live: 1 }]);
    // Its slug is free again (through its directory shard).
    const check = await A.c.req("/api/auth/organization/check-slug", { headers: bearer(A), body: { slug: X.slug } });
    expect([check.status, check.json]).toEqual([200, { status: true }]);
    // M's session has no active organization any more (`active-org.ts`), though its `auth_org` cookie still names X's
    // shard. The request lands there, and answers as Better Auth does for somebody with no active organization.
    expect(await sql(2, `SELECT "activeOrganizationId" AS a FROM "session" WHERE "userId" = ?`, M.id)).toEqual([{ a: null }]);
    expect(orgCookie(m)).toMatch(/^1\./);
    const gone = await handled(() => m.call("/organization/get-full-organization"));
    expect(gone.shards).toEqual([1]);
    expect([gone.r.status, gone.r.json]).toEqual([200, null]);
  });
});

describe("N = 1 is unchanged (#217 c5b3)", () => {
  it("one Auth shard (AUTH_SHARDS_N1): no auth_org cookie and no routing header is set, and a client's are ignored", async () => {
    const N1 = { "x-auth": "shards-n1" };
    const c = new Client();
    const up = await c.req("/api/auth/sign-up/email", { headers: N1, body: { email: `n1-${rnd()}@org.test`, password: "password-123456", name: "N1" } });
    expect(up.status, up.text).toBe(200);
    const auth = { ...N1, authorization: `Bearer ${up.json.token}` };
    const o = await c.req("/api/auth/organization/create", { headers: auth, body: { name: "N1", slug: `n1-${rnd()}` } });
    expect(o.status, o.text).toBe(200);
    // A client's own routing header and a forged auth_org cookie change nothing.
    c.jar.set("acme.auth_org", "3.forged");
    for (const [path, body] of [["/organization/set-active", { organizationId: o.json.id }], ["/organization/get-full-organization", undefined], ["/organization/set-active", { organizationId: null }]] as const) {
      const r = await c.req(`/api/auth${path}`, { headers: { ...auth, "x-ember-auth-active-org": "1", "x-ember-auth-org": "2" }, ...(body !== undefined ? { body } : {}) });
      expect(r.status, `${path}: ${r.text}`).toBe(200);
      expect(r.headers.getSetCookie().filter((s) => s.includes("auth_org")), path).toEqual([]);
      for (const h of ["x-ember-auth-org", "x-ember-auth-active-org", "x-ember-auth-route"]) expect(r.headers.has(h), `${path} ${h}`).toBe(false);
    }
    expect(c.jar.get("acme.auth_org")).toBe("3.forged");
  });
});
