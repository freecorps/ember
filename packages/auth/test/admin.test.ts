// Users and sessions for the dashboard (admin.ts): what leaves the Auth DO never includes a session token,
// credentials or account rows; search, pages and revocation go through Better Auth's adapter.
import { describe, expect, it } from "vitest";
import { listSessions, listUsers, REVOKE_CLAIM_ROWS, revokeClaims, revokeSessions, toAdminSession, type AdminAdapter } from "../src/admin.ts";

function fakeAdapter(rows: Record<string, Array<Record<string, unknown>>>) {
  const calls: Array<{ op: string; o: unknown }> = [];
  const match = (r: Record<string, unknown>, where: Array<{ field: string; value: unknown; operator?: string; connector?: string }> = []) => {
    const ors = where.filter((w) => w.connector === "OR");
    const ands = where.filter((w) => w.connector !== "OR");
    const test = (w: (typeof where)[number]) => (w.operator === "contains" ? String(r[w.field] ?? "").toLowerCase().includes(String(w.value).toLowerCase()) : r[w.field] === w.value);
    return ands.every(test) && (!ors.length || ors.some(test));
  };
  const adapter: AdminAdapter = {
    async findMany(o) {
      calls.push({ op: "findMany", o });
      const all = (rows[o.model] ?? []).filter((r) => match(r, o.where));
      return all.slice(o.offset ?? 0, (o.offset ?? 0) + (o.limit ?? all.length));
    },
    async count(o) {
      calls.push({ op: "count", o });
      return (rows[o.model] ?? []).filter((r) => match(r, o.where)).length;
    },
    async deleteMany(o) {
      calls.push({ op: "deleteMany", o });
      const before = rows[o.model]!.length;
      rows[o.model] = rows[o.model]!.filter((r) => !match(r, o.where));
      return before - rows[o.model]!.length;
    },
  };
  return { adapter, calls };
}

const user = (id: string, email: string, name: string) => ({ id, email, name, emailVerified: 1, image: null, createdAt: new Date(1000), updatedAt: new Date(2000), password: "hash!" });
const session = (id: string, userId: string, expiresAt: number) => ({ id, userId, token: `tok-${id}`, expiresAt: new Date(expiresAt), createdAt: new Date(1), updatedAt: null, ipAddress: "1.2.3.4", userAgent: "UA" });

describe("dashboard users and sessions", () => {
  it("users: search email or name in any case, pages, no credential fields", async () => {
    const { adapter } = fakeAdapter({ user: [user("u1", "ana@x.test", "Ana"), user("u2", "bo@x.test", "Bo"), user("u3", "cy@y.test", "ANNA")] });
    const r = await listUsers(adapter, { q: "an", limit: 1 });
    expect(r.total).toBe(2);
    expect(r.users).toHaveLength(1);
    expect(r.next).toBe(1);
    expect((await listUsers(adapter, { q: "an", cursor: 1, limit: 1 })).next).toBeNull();
    expect(JSON.stringify(r)).not.toContain("hash!");
    expect(r.users[0]).toEqual({ id: "u1", email: "ana@x.test", name: "Ana", emailVerified: true, image: null, createdAt: 1000, updatedAt: 2000 });
  });

  it("users: a short page gives the total without a count (one scan); a full or past-the-end page counts", async () => {
    const { adapter, calls } = fakeAdapter({ user: [user("u1", "ana@x.test", "Ana"), user("u2", "bo@x.test", "Bo"), user("u3", "cy@y.test", "ANNA")] });
    const counts = () => calls.filter((c) => c.op === "count").length;
    expect(await listUsers(adapter, { limit: 50 })).toMatchObject({ total: 3, next: null });
    expect(await listUsers(adapter, { q: "an", limit: 50 })).toMatchObject({ total: 2, next: null });
    expect(await listUsers(adapter, { cursor: 2, limit: 2 })).toMatchObject({ total: 3, next: null });
    expect(counts()).toBe(0);
    expect(await listUsers(adapter, { limit: 3 })).toMatchObject({ total: 3, next: null });
    expect(await listUsers(adapter, { limit: 2 })).toMatchObject({ total: 3, next: 2 });
    expect(await listUsers(adapter, { cursor: 10, limit: 2 })).toMatchObject({ users: [], total: 3, next: null });
    expect(counts()).toBe(3);
  });

  it("users: the total is the count for every offset, page size and search (OFFSET/LIMIT over N rows gives min(limit, N − offset))", async () => {
    const names = ["Ana", "Bo", "Cy", "Dan", "Eva", "Fay", "Gal"];
    const { adapter } = fakeAdapter({ user: names.map((n, i) => user(`u${i}`, `${n.toLowerCase()}@x.test`, n)) });
    for (const q of [undefined, "a", "zz"]) {
      const real = names.filter((n) => !q || n.toLowerCase().includes(q) || `${n.toLowerCase()}@x.test`.includes(q)).length;
      for (let limit = 1; limit <= 8; limit++) {
        for (let cursor = 0; cursor <= 9; cursor++) {
          const r = await listUsers(adapter, { ...(q ? { q } : {}), cursor, limit });
          expect({ q, limit, cursor, total: r.total, next: r.next }).toEqual({ q, limit, cursor, total: real, next: cursor + r.users.length < real ? cursor + r.users.length : null });
        }
      }
    }
  });

  it("sessions never carry their token; expired ones are marked", async () => {
    const now = Date.now();
    const { adapter } = fakeAdapter({ session: [session("s1", "u1", now + 60_000), session("s2", "u1", now - 1), session("s3", "u2", now + 1)] });
    const list = await listSessions(adapter, "u1");
    expect(list.map((s) => [s.id, s.active])).toEqual([
      ["s1", true],
      ["s2", false],
    ]);
    expect(JSON.stringify(list)).not.toContain("tok-");
    expect(toAdminSession(session("x", "u", now + 1))).not.toHaveProperty("token");
  });

  it("revoke: one session, or all of a user's, never another user's", async () => {
    const { adapter } = fakeAdapter({ session: [session("s1", "u1", 9e15), session("s2", "u1", 9e15), session("s3", "u2", 9e15)] });
    expect(await revokeSessions(adapter, { userId: "u2", sessionId: "s1" })).toEqual({ revoked: 0 });
    expect(await revokeSessions(adapter, { userId: "u1", sessionId: "s1" })).toEqual({ revoked: 1 });
    expect(await revokeSessions(adapter, { userId: "u1" })).toEqual({ revoked: 1 });
    expect((await listSessions(adapter, "u2")).map((s) => s.id)).toEqual(["s3"]);
  });
});

describe("revokeClaims: what the runtime derives revoke targets from (catalog §7.2, W22)", () => {
  const member = (userId: string, organizationId: string) => ({ id: `m-${userId}-${organizationId}`, userId, organizationId, role: "member" });
  const withOrg = (s: ReturnType<typeof session>, org: string | null) => ({ ...s, activeOrganizationId: org });
  const failing = (a: AdminAdapter, model: string): AdminAdapter => ({ ...a, findMany: async (o) => (o.model === model ? Promise.reject(new Error(`Model ${model} not found`)) : a.findMany(o)) });

  it("the user row's email and name, emailVerified known without a key, sid per session, org from memberships and every session's active org", async () => {
    const { adapter } = fakeAdapter({
      user: [user("u1", "ana@x.test", "Ana"), user("u2", "bo@x.test", "Bo")],
      member: [member("u1", "o2"), member("u1", "o1"), member("u2", "o9")],
      // A session still naming an org the user left (its token may carry it until it expires).
      session: [withOrg(session("s1", "u1", 1), "o3"), withOrg(session("s2", "u1", 1), "o1"), withOrg(session("s3", "u1", 1), null), withOrg(session("s4", "u2", 1), "o8")],
    });
    expect(await revokeClaims(adapter, "u1", { orgs: true })).toEqual({ claims: { email: ["ana@x.test"], name: ["Ana"], emailVerified: [], sid: ["s1", "s2", "s3"], org: ["o1", "o2", "o3"] }, partial: [] });
    // Without the organization plugin (or on Auth shards): `org` is not known, so its kinds are reported underived.
    expect(await revokeClaims(adapter, "u1", { orgs: false })).toEqual({ claims: { email: ["ana@x.test"], name: ["Ana"], emailVerified: [], sid: ["s1", "s2", "s3"] }, partial: [] });
  });

  it("each source on its own: a missing member model keeps the sessions' orgs, marked partial; a full page is partial; no user row (or a failed read): undefined", async () => {
    const { adapter } = fakeAdapter({ user: [user("u1", "ana@x.test", "")], member: [member("u1", "o1")], session: [withOrg(session("s1", "u1", 1), "o5")] });
    expect(await revokeClaims(adapter, "ghost", { orgs: true })).toBeUndefined();
    expect(await revokeClaims(failing(adapter, "user"), "u1", { orgs: true })).toBeUndefined();
    expect(await revokeClaims(failing(adapter, "member"), "u1", { orgs: true })).toEqual({ claims: { email: ["ana@x.test"], name: [], emailVerified: [], sid: ["s1"], org: ["o5"] }, partial: ["org"] });
    // No session read: neither `sid` nor the sessions' orgs; the memberships alone are partial.
    expect(await revokeClaims(failing(adapter, "session"), "u1", { orgs: true })).toEqual({ claims: { email: ["ana@x.test"], name: [], emailVerified: [], org: ["o1"] }, partial: ["org"] });
    expect((await revokeClaims(failing(failing(adapter, "session"), "member"), "u1", { orgs: true }))?.claims).not.toHaveProperty("org");
    // The cap's edges: exactly REVOKE_CLAIM_ROWS rows is the whole source; one more is cut at the cap and partial.
    const members = (n: number) => fakeAdapter({ user: [user("u1", "a@x.test", "A")], member: Array.from({ length: n }, (_, i) => member("u1", `o${i}`)), session: [] }).adapter;
    const exact = await revokeClaims(members(REVOKE_CLAIM_ROWS), "u1", { orgs: true });
    expect([exact?.claims.org?.length, exact?.partial]).toEqual([REVOKE_CLAIM_ROWS, []]);
    const over = await revokeClaims(members(REVOKE_CLAIM_ROWS + 1), "u1", { orgs: true });
    expect([over?.claims.org?.length, over?.claims.org?.includes(`o${REVOKE_CLAIM_ROWS}`), over?.partial]).toEqual([REVOKE_CLAIM_ROWS, false, ["org"]]);
  });

  it("ember.claims runs over the same session rows: overrides and custom claims are derived as minted; where it throws, and with sessions not read whole, every claim it may override is partial", async () => {
    const { adapter } = fakeAdapter({ user: [user("u1", "ana@x.test", "Ana")], member: [member("u1", "o1")], session: [withOrg(session("s1", "u1", 1), "o1"), withOrg(session("s2", "u1", 1), "o2")] });
    const seen: unknown[] = [];
    const appClaims = (s: { session: Record<string, unknown>; user: Record<string, unknown> }) => {
      seen.push([s.session.id, s.user.email]);
      return { org: `slug-${String(s.session.activeOrganizationId)}`, tier: 3, flag: true, sid: "forged" };
    };
    expect(await revokeClaims(adapter, "u1", { orgs: true, appClaims: appClaims as never })).toEqual({
      claims: { email: ["ana@x.test"], name: ["Ana"], emailVerified: [], sid: ["s1", "s2"], org: ["o1", "o2", "slug-o1", "slug-o2"], tier: ["3"], flag: [] },
      partial: [],
    });
    expect(seen).toEqual([["s1", "ana@x.test"], ["s2", "ana@x.test"]]);
    // It throws: what does not come from it is given all the same, and only a claim of its own is not known. Asked once.
    let asked = 0;
    const base = { email: ["ana@x.test"], name: ["Ana"], emailVerified: [], sid: ["s1", "s2"], org: ["o1", "o2"] };
    expect(await revokeClaims(adapter, "u1", { orgs: true, appClaims: () => (asked++, Promise.reject(new Error("boom"))) })).toEqual({ claims: base, partial: ["email", "emailVerified", "name", "org"] });
    expect(asked).toBe(1);
    // It throws for the second session: the first one's values stay, known in part.
    expect(await revokeClaims(adapter, "u1", { orgs: true, appClaims: (async (s: { session: Record<string, unknown> }) => { if (s.session.id === "s2") throw new Error("boom"); return { org: "slug-o1", tier: 3 }; }) as never })).toEqual({
      claims: { ...base, org: ["o1", "o2", "slug-o1"], tier: ["3"] },
      partial: ["email", "emailVerified", "name", "org", "tier"],
    });
    // Sessions not read whole (Mira 4863898164): an unread session may override any claim, so the values known are
    // derived and every claim is partial, never complete; nothing is dropped to underived.
    expect(await revokeClaims(failing(adapter, "session"), "u1", { orgs: true, appClaims: () => ({}) })).toEqual({
      claims: { email: ["ana@x.test"], name: ["Ana"], emailVerified: [], org: ["o1"] },
      partial: ["email", "emailVerified", "name", "org"],
    });
    const cut = fakeAdapter({ user: [user("u1", "ana@x.test", "Ana")], member: [], session: Array.from({ length: REVOKE_CLAIM_ROWS + 1 }, (_, i) => withOrg(session(`s${i}`, "u1", 1), "o1")) });
    const r = await revokeClaims(cut.adapter, "u1", { orgs: true, appClaims: ((x: { session: Record<string, unknown> }) => ({ org: `slug-${String(x.session.activeOrganizationId)}`, tier: 3 })) as never });
    expect([r?.claims.org, r?.claims.tier, r?.claims.sid?.length, r?.partial]).toEqual([["o1", "slug-o1"], ["3"], REVOKE_CLAIM_ROWS, ["email", "emailVerified", "name", "org", "sid", "tier"]]);
    // Whole sessions: nothing partial (the case above at REVOKE_CLAIM_ROWS rows is whole).
    expect((await revokeClaims(fakeAdapter({ user: [user("u1", "a@x.test", "A")], member: [], session: Array.from({ length: REVOKE_CLAIM_ROWS }, (_, i) => session(`s${i}`, "u1", 1)) }).adapter, "u1", { orgs: true, appClaims: () => ({ tier: 1 }) }))?.partial).toEqual([]);
  });
});
