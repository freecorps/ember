// Better Auth organizations in each org shard (PLAN §22 L3) on workerd, with the real Auth Durable Object: every
// organization, member, invitation, team and team member — and the user row of each member — reaches the shard
// `org:<organizationId>` as a read-only `auth:*` table, through the replication outbox of the Auth DO (journaled by
// SQLite triggers in the same transaction as each write). Functions there read them locally (ember/orgs.ts).
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { unsafeRef } from "@freecorps/ember-client";
import type { AuthReplicationStatus } from "@freecorps/ember-runtime";
import { selfFetch, testClient } from "@freecorps/ember-example-testing";
import { describe, expect, it } from "vitest";
import { api } from "../ember/_generated/api";

const BASE = "http://localhost:8787";
const auth = () => env.AUTH.get(env.AUTH.idFromName("auth")) as unknown as {
  replicaStatus(shard?: string): Promise<AuthReplicationStatus>;
  replicaResync(shard: string | null): Promise<{ ok: boolean; targets?: number }>;
  importAuthTables(rows: { tables: Record<string, Record<string, unknown>[]> }): Promise<{ ok: boolean; imported?: Record<string, number>; error?: string }>;
};
const shard = (org: string) => env.SHARD.get(env.SHARD.idFromName(`org:${org}`));

/** `/api/auth/*` with a session token (bearer), as a non-browser client. */
async function call(path: string, o: { token?: string | null; body?: unknown } = {}) {
  const res = await selfFetch(`${BASE}/api/auth${path}`, {
    method: o.body === undefined ? "GET" : "POST",
    headers: { origin: BASE, ...(o.body !== undefined ? { "content-type": "application/json" } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const json = (await res.json().catch(() => null)) as any;
  if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return { json, token: res.headers.get("set-auth-token") };
}

let n = 0;
async function signUp(name: string) {
  const email = `${name}-${Date.now()}-${n++}@example.test`.toLowerCase();
  const r = await call("/sign-up/email", { body: { email, password: "correct horse battery staple", name } });
  const token = r.token!;
  return { email, token, id: r.json.user.id as string, jwt: async () => (await call("/token", { token })).json.token as string };
}

/** Runs the Auth DO's alarm until the journal is converted and every target is delivered. */
async function settle(): Promise<AuthReplicationStatus> {
  for (let i = 0; i < 200; i++) {
    await runDurableObjectAlarm(auth() as never);
    const s = await auth().replicaStatus();
    if (s.journal === 0 && s.targets.every((t) => t.pending === 0 && t.snapshot === 0 && t.dead === 0)) return s;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`replication did not settle: ${JSON.stringify(await auth().replicaStatus())}`);
}

/** `orgs.overview` as `user` (members only; signed out without one). */
const overview = (org: string, user?: { jwt(): Promise<string> }) => {
  const client = testClient(user ? { auth: () => user.jwt() } : {});
  return client.query(api.orgs.overview, {}, { shard: `org:${org}` }).finally(() => client.close());
};
/** Raw rows of a replica table in an org shard (what the engine holds, without any function). */
const rows = (org: string, table: string) =>
  runInDurableObject(shard(org), (_i, state) => state.storage.sql.exec(`SELECT * FROM "${table}"`).toArray()) as Promise<Array<Record<string, unknown>>>;

/** Better Auth lists invitations only to a verified email: mark it so (this example sends no verification mail). */
const verifyEmail = (userId: string) =>
  runInDurableObject(auth() as never, (_i, state: DurableObjectState) => void state.storage.sql.exec(`UPDATE "user" SET emailVerified = 1 WHERE id = ?`, userId));

/** Invite, then accept as the invitee. */
async function join(owner: { token: string }, org: string, user: { id: string; email: string; token: string }, role = "member") {
  await call("/organization/invite-member", { token: owner.token, body: { email: user.email, role, organizationId: org } });
  await verifyEmail(user.id);
  const inv = (await call("/organization/list-user-invitations", { token: user.token })).json as Array<{ id: string; organizationId: string }>;
  await call("/organization/accept-invitation", { token: user.token, body: { invitationId: inv.find((i) => i.organizationId === org)!.id } });
}

async function createOrg(owner: { token: string }, name: string) {
  const slug = `${name.toLowerCase()}-${Date.now()}-${n++}`;
  return (await call("/organization/create", { token: owner.token, body: { name, slug } })).json as { id: string; slug: string };
}

describe("organizations in the org shard", () => {
  // B1 on PR #477: the Auth DO delivers what a command wrote as what a request wrote. No alarm is run here by hand.
  it("an Auth command's organization and member writes reach the org shard on their own (#235)", async () => {
    const ana = await signUp("Ana");
    const bob = await signUp("Bob");
    const org = await createOrg(ana, "Before");
    await join(ana, org.id, bob);
    await settle();
    const members = (await overview(org.id, ana))!.members;
    expect(members.map((m) => m.userId).sort()).toEqual([ana.id, bob.id].sort());
    const commands = async (args: Record<string, unknown>) => {
      const client = testClient();
      await client.mutation(unsafeRef<"mutation">("testing:orgCommands"), { orgId: org.id, ...args }, { shard: "global:main" }).finally(() => client.close());
    };
    await commands({ name: "After" });
    await expect.poll(async () => (await overview(org.id, ana))?.name, { timeout: 5000 }).toBe("After");
    // A removed member is no longer authorized there.
    await commands({ removeMember: members.find((m) => m.userId === bob.id)!.memberId });
    await expect.poll(() => overview(org.id, bob), { timeout: 5000 }).toBeNull();
  });

  it("create, invite, accept, change role, teams, remove member, delete: the shard follows, a live query gets patches", async () => {
    const ana = await signUp("Ana");
    const org = await createOrg(ana, "Acme");
    await settle();
    expect(await overview(org.id, ana)).toMatchObject({ id: org.id, name: "Acme", members: [{ userId: ana.id, role: "owner", name: "Ana", email: ana.email }], invitations: [] });

    // A live query on the org shard (as the owner): every membership change below is a patch to it.
    const client = testClient({ auth: () => ana.jwt() });
    const seen: Array<{ status: string; value: any }> = [];
    const stop = client.subscribe(api.orgs.overview, {}, { shard: `org:${org.id}` }, (s) => seen.push(s));
    await expect.poll(() => seen.at(-1)?.status).toBe("success");

    const bob = await signUp("Bob");
    await call("/organization/invite-member", { token: ana.token, body: { email: bob.email, role: "member", organizationId: org.id } });
    await settle();
    await expect.poll(() => seen.at(-1)?.value?.invitations).toEqual([{ email: bob.email, role: "member" }]);

    await verifyEmail(bob.id);
    const invitations = (await call("/organization/list-user-invitations", { token: bob.token })).json as Array<{ id: string }>;
    await call("/organization/accept-invitation", { token: bob.token, body: { invitationId: invitations[0]!.id } });
    await settle();
    await expect.poll(() => seen.at(-1)?.value?.members?.length).toBe(2);
    const bobMember = seen.at(-1)!.value.members.find((m: { userId: string }) => m.userId === bob.id);
    expect(bobMember).toMatchObject({ role: "member", name: "Bob", email: bob.email });
    expect(seen.at(-1)!.value.invitations).toEqual([]);

    // Role check from the member's own token: a local read of `auth:member` in the org shard.
    const bobClient = testClient({ auth: () => bob.jwt() });
    expect(await bobClient.query(api.orgs.myRole, {}, { shard: `org:${org.id}` })).toBe("member");
    await call("/organization/update-member-role", { token: ana.token, body: { memberId: bobMember.memberId, role: "admin", organizationId: org.id } });
    await settle();
    await expect.poll(() => bobClient.query(api.orgs.myRole, {}, { shard: `org:${org.id}` })).toBe("admin");

    const team = (await call("/organization/create-team", { token: ana.token, body: { name: "Core", organizationId: org.id } })).json as { id: string };
    await call("/organization/add-team-member", { token: ana.token, body: { teamId: team.id, userId: bob.id } });
    await settle();
    // (Better Auth also creates a default team named after the organization.)
    await expect.poll(() => seen.at(-1)?.value?.teams).toContainEqual({ name: "Core", members: 1 });

    await call("/organization/remove-member", { token: ana.token, body: { memberIdOrEmail: bob.email, organizationId: org.id } });
    await settle();
    await expect.poll(() => seen.at(-1)?.value?.members?.map((m: { userId: string }) => m.userId)).toEqual([ana.id]);
    expect(await bobClient.query(api.orgs.myRole, {}, { shard: `org:${org.id}` })).toBeNull();
    // Bob's user row left the shard with his only membership there.
    expect((await rows(org.id, "auth:user")).map((u) => u.id)).toEqual([ana.id]);

    await call("/organization/delete", { token: ana.token, body: { organizationId: org.id } });
    await settle();
    await expect.poll(() => seen.at(-1)?.value).toBeNull();
    for (const t of ["auth:organization", "auth:member", "auth:invitation", "auth:team", "auth:teamMember", "auth:user"]) expect(await rows(org.id, t)).toEqual([]);
    stop();
    client.close();
    bobClient.close();
  });

  it("overview is for members only: signed out, or signed in without a membership there, gets null", async () => {
    const lia = await signUp("Lia");
    const max = await signUp("Max");
    const org = await createOrg(lia, "Lima");
    await createOrg(max, "Mike");
    await settle();
    expect(await overview(org.id, lia)).toMatchObject({ name: "Lima", members: [{ email: lia.email }] });
    // Naming the shard is not enough to read its members' and invitees' emails.
    expect(await overview(org.id, max)).toBeNull();
    expect(await overview(org.id)).toBeNull();
    const maxClient = testClient({ auth: () => max.jwt() });
    expect(await maxClient.query(api.orgs.myRole, {}, { shard: `org:${org.id}` })).toBeNull();
    maxClient.close();
    await join(lia, org.id, max);
    await settle();
    expect((await overview(org.id, max))?.members.map((m) => m.userId).sort()).toEqual([lia.id, max.id].sort());
  });

  it("a user's update reaches every org shard the user belongs to; hidden fields never leave the Auth DO", async () => {
    const cleo = await signUp("Cleo");
    const a = await createOrg(cleo, "Alpha");
    const b = await createOrg(cleo, "Beta");
    await settle();
    await call("/update-user", { token: cleo.token, body: { name: "Cleo Renamed" } });
    await settle();
    for (const org of [a, b]) expect((await overview(org.id, cleo))?.members).toEqual([expect.objectContaining({ userId: cleo.id, name: "Cleo Renamed" })]);
    const [user] = await rows(a.id, "auth:user");
    expect(JSON.stringify(user)).not.toMatch(/password|token/i);
  });

  it("app code cannot write replica tables (ReadOnlyTable)", async () => {
    const dan = await signUp("Dan");
    const org = await createOrg(dan, "Delta");
    await settle();
    const client = testClient({ auth: () => dan.jwt() });
    await expect(client.mutation(unsafeRef<"mutation">("testing:writeMember"), {}, { shard: `org:${org.id}` })).rejects.toMatchObject({ code: "ReadOnlyTable" });
    client.close();
  });

  it("crash safety: a write whose request never finished (no alarm armed) is recovered from the journal on the next start", async () => {
    const eve = await signUp("Eve");
    const fay = await signUp("Fay");
    const org = await createOrg(eve, "Echo");
    await settle();
    // Written straight into SQLite (around Better Auth, as a crash right after the commit would leave it): only the
    // triggers saw it, and no alarm is armed.
    await runInDurableObject(auth() as never, async (_i, state: DurableObjectState) => {
      state.storage.sql.exec(`INSERT INTO "member" (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'member', ?)`, `mem_${n++}`, org.id, fay.id, new Date().toISOString());
      await state.storage.deleteAlarm();
    });
    evictDurableObject(auth() as never);
    // The next start (any request) sees the journal and arms the alarm.
    await auth().replicaStatus();
    await settle();
    expect((await overview(org.id, eve))?.members.map((m) => m.userId).sort()).toEqual([eve.id, fay.id].sort());
  });

  it("a shard that lost its replica (gap) is resynced, and converges with writes made meanwhile", async () => {
    const gus = await signUp("Gus");
    const hal = await signUp("Hal");
    const org = await createOrg(gus, "Golf");
    await join(gus, org.id, hal);
    await settle();
    // The shard loses its rows and its high-water mark (e.g. a restore to an earlier point).
    await runInDurableObject(shard(org.id), (_i, state) => {
      state.storage.sql.exec(`DELETE FROM "_ember_replicas"`);
      state.storage.sql.exec(`DELETE FROM "auth:member"`);
    });
    // Writes made while the shard is behind: the next delivery reveals the gap, the source resyncs the shard, and the
    // deltas after the resync's cut apply on top.
    const ivy = await signUp("Ivy");
    const halMember = ((await call(`/organization/get-full-organization?organizationId=${org.id}`, { token: gus.token })).json.members as Array<{ id: string; userId: string }>).find((m) => m.userId === hal.id)!;
    await call("/organization/update-member-role", { token: gus.token, body: { memberId: halMember.id, role: "admin", organizationId: org.id } });
    await runDurableObjectAlarm(auth() as never);
    await call("/organization/invite-member", { token: gus.token, body: { email: ivy.email, role: "member", organizationId: org.id } });
    await settle();
    const o = await overview(org.id, gus);
    expect(o?.members.map((m) => [m.userId, m.role]).sort()).toEqual([[gus.id, "owner"], [hal.id, "admin"]].sort());
    expect(o?.invitations).toEqual([{ email: ivy.email, role: "member" }]);
  });

  it("bootstrap: replication enabled after organizations exist resyncs every one of them; the admin endpoint resyncs one", async () => {
    const jo = await signUp("Jo");
    const org = await createOrg(jo, "Juliet");
    await settle();
    await runInDurableObject(shard(org.id), (_i, state) => {
      for (const t of ["_ember_replicas", "auth:member", "auth:organization", "auth:user"]) state.storage.sql.exec(`DELETE FROM "${t}"`);
    });
    // As if `ember.replicate` had just been turned on: the Auth DO has no record of a previous bootstrap.
    await runInDurableObject(auth() as never, (_i, state: DurableObjectState) => void state.storage.sql.exec(`DELETE FROM _ember_replication_meta`));
    evictDurableObject(auth() as never);
    await auth().replicaStatus();
    await settle();
    expect(await overview(org.id, jo)).toMatchObject({ name: "Juliet", members: [{ userId: jo.id, role: "owner", name: "Jo" }] });

    // Admin: state of one target, then a resync of it.
    const admin = (path: string, init?: RequestInit) => selfFetch(`${BASE}/api/_ember/${path}`, { ...init, headers: { authorization: "Bearer admin-secret", "content-type": "application/json" } });
    const status = (await (await admin(`replicas?shard=org:${org.id}`)).json()) as any;
    expect(status).toMatchObject({ ok: true, sources: { auth: { enabled: true, targets: [{ target: `org:${org.id}`, pending: 0, dead: 0 }] } } });
    expect(status.tables.map((t: { name: string }) => t.name)).toContain("auth:member");
    await runInDurableObject(shard(org.id), (_i, state) => void state.storage.sql.exec(`DELETE FROM "auth:organization"`));
    expect(await (await admin("replicas/resync", { method: "POST", body: JSON.stringify({ shard: `org:${org.id}` }) })).json()).toEqual({ ok: true, value: { auth: { ok: true, targets: 1 }, "global:main": { ok: true, targets: 1 } } });
    await settle();
    expect((await rows(org.id, "auth:organization")).map((r) => r.name)).toEqual(["Juliet"]);
    expect((await admin("replicas/resync", { method: "POST", body: JSON.stringify({}) })).status).toBe(400);
    // Only real source names: inherited keys of the sources object are unknown sources, not a 500.
    for (const name of ["constructor", "toString", "__proto__"]) {
      expect(await (await admin(`replicas?source=${name}`)).json()).toMatchObject({ ok: false, error: { code: "unknown_source" } });
      const r = await admin("replicas/resync", { method: "POST", body: JSON.stringify({ all: true, source: name }) });
      expect([r.status, ((await r.json()) as any).error?.code]).toEqual([404, "unknown_source"]);
    }
  });

  it("replication turned off and on again: writes made while it was off reach the org shards (resync of every org)", async () => {
    const kim = await signUp("Kim");
    const org = await createOrg(kim, "Kilo");
    await settle();
    // Off (what a boot without `ember.replicate` does: the triggers go away), then a write nobody journals.
    await runInDurableObject(auth() as never, (_i, state: DurableObjectState) => {
      const sql = state.storage.sql;
      for (const t of sql.exec(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '_ember_replica_journal%'`).toArray()) sql.exec(`DROP TRIGGER "${String(t.name)}"`);
      sql.exec(`UPDATE "organization" SET name = 'Kilo Renamed' WHERE id = ?`, org.id);
    });
    await settle();
    expect((await rows(org.id, "auth:organization")).map((r) => r.name)).toEqual(["Kilo"]);
    // On again (same tables and fields: the spec's fingerprint did not change): the next boot's journal asks for a
    // resync of every organization.
    evictDurableObject(auth() as never);
    await call("/get-session", { token: kim.token });
    await settle();
    expect((await rows(org.id, "auth:organization")).map((r) => r.name)).toEqual(["Kilo Renamed"]);
  });

  it("importAuthTables: imported users, organizations and members reach the org shard", async () => {
    const at = new Date().toISOString();
    const u = `usr_imp_${n++}`;
    const o = `org_imp_${n++}`;
    const r = await auth().importAuthTables({
      tables: {
        member: [{ id: `mem_imp_${n++}`, organizationId: o, userId: u, role: "owner", createdAt: at }],
        user: [{ id: u, email: `${u}@example.test`, name: "Imported", emailVerified: 1, createdAt: at, updatedAt: at }],
        organization: [{ id: o, name: "Imported Org", slug: `imported-${n++}`, createdAt: at }],
      },
    });
    expect(r).toEqual({ ok: true, imported: { user: 1, organization: 1, member: 1 }, skipped: 0 });
    await settle();
    // (The imported user has no session to call `overview` with: the raw replica rows.)
    expect((await rows(o, "auth:organization")).map((r) => r.name)).toEqual(["Imported Org"]);
    expect((await rows(o, "auth:member")).map((r) => [r.userId, r.role])).toEqual([[u, "owner"]]);
    expect((await rows(o, "auth:user")).map((r) => r.name)).toEqual(["Imported"]);
    expect(await auth().importAuthTables({ tables: { nope: [] } })).toMatchObject({ ok: false, error: expect.stringMatching(/unknown auth table/) });
  });

  it("a live ctx.auth.user() waiting for the first copy answers once it is complete, also when its last page has no user", async () => {
    const eve = await signUp("Eve");
    const org = `first-copy-${Date.now()}`;
    const stub = shard(org) as unknown as { mutation(shard: string, fn: string, args: unknown, identity: null, internal: boolean): Promise<{ ok: boolean }> };
    const page = (snapshot: unknown) => stub.mutation(`org:${org}`, "_ember:replicaApply", { source: "auth", snapshot }, null, true);
    const client = testClient({ auth: () => eve.jwt() });
    const seen: Array<{ value?: unknown; error?: { code?: string } }> = [];
    const stop = client.subscribe(api.orgs.myEmail, {}, { shard: `org:${org}` }, (s) => seen.push(s as never));
    const last = () => seen.at(-1);
    await expect.poll(() => last()?.error?.code).toBe("Unavailable");
    // The copy arrives in two pages. The caller is in neither: their row never changes, the state does.
    const user = { name: "Ana", email: "ana@example.test", emailVerified: true, createdAt: 1, updatedAt: 1 };
    expect(await page({ id: "s1", first: true, rows: [{ table: "auth:user", id: "ana", doc: user }] })).toMatchObject({ ok: true });
    await expect.poll(() => last()?.error?.code).toBe("Unavailable");
    expect(await page({ id: "s1", rows: [{ table: "auth:organization", id: org, doc: { name: "Acme", slug: org, createdAt: 1 } }], end: { cut: 1 } })).toMatchObject({ ok: true });
    await expect.poll(() => [last()?.error?.code, last()?.value]).toEqual([undefined, null]);
    stop();
    client.close();
  });
});

describe("invitation links (ctx.tokens, ember/invites.ts)", () => {
  /** What the page does: a POST with the token of the link's fragment, and no word about the organization. */
  const post = async (path: "look" | "accept", token: string, user?: { jwt(): Promise<string> }) => {
    const res = await selfFetch(`${BASE}/invites/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(user ? { authorization: `Bearer ${await user.jwt()}` } : {}) },
      body: JSON.stringify({ token }),
    });
    const json = (await res.json()) as { error?: { code: string } } & Record<string, unknown>;
    return { status: res.status, ...(json.error ? { code: json.error.code } : { value: json }) };
  };
  const as = async <T>(user: { jwt(): Promise<string> }, f: (c: ReturnType<typeof testClient>) => Promise<T>): Promise<T> => {
    const client = testClient({ auth: () => user.jwt() });
    return f(client).finally(() => client.close());
  };
  const link = (user: { jwt(): Promise<string> }, org: string) => as(user, (c) => c.mutation(api.invites.create, { org }));
  const memberIds = async (org: string, user: { jwt(): Promise<string> }) => (await overview(org, user))?.members.map((m) => m.userId).sort();
  const GONE = { status: 410, code: "InviteGone" };

  it("the token alone finds the organization; looking uses nothing up; one person joins, once", async () => {
    const [ana, bob, eva] = [await signUp("Ana"), await signUp("Bob"), await signUp("Eva")];
    const org = await createOrg(ana, "Linked");
    const other = await createOrg(eva, "Other");
    await settle();
    const { token } = await link(ana, org.id);
    // Of the organization, the token shows nothing; the table keeps only its hash.
    expect(token).not.toContain(org.id);
    expect(JSON.stringify(await rows(org.id, "inviteLinks"))).not.toContain(token);

    for (const user of [undefined, bob]) expect(await post("look", token, user)).toEqual({ status: 200, value: { org: org.id, name: "Linked" } });
    expect(await post("accept", token)).toMatchObject({ status: 401 });
    // Two people at once: one joins.
    const both = await Promise.all([post("accept", token, bob), post("accept", token, eva)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 410]);
    const [joined, refused] = both[0]!.status === 200 ? [bob, eva] : [eva, bob];
    await settle();
    await expect.poll(() => memberIds(org.id, ana), { timeout: 5000 }).toEqual([ana.id, joined.id].sort());
    expect(await memberIds(other.id, eva)).toEqual([eva.id]);

    // Whoever joined and lost the answer asks again, and gets the same one. For anybody else the link is gone.
    expect(await post("accept", token, joined)).toEqual({ status: 200, value: { org: org.id } });
    expect([await post("accept", token, refused), await post("look", token)]).toEqual([GONE, GONE]);
    await settle();
    expect(await memberIds(org.id, ana)).toHaveLength(2);
  });

  it("only an owner or an admin makes one; a revoked, expired or made-up one is gone; a member uses none up", async () => {
    const [ana, bob, eva] = [await signUp("Ana"), await signUp("Bob"), await signUp("Eva")];
    const org = await createOrg(ana, "Strict");
    await join(ana, org.id, bob);
    await settle();
    await expect(link(bob, org.id)).rejects.toThrow(/Only an owner or an admin/);
    await expect(link(eva, org.id)).rejects.toThrow(/Only an owner or an admin/);

    const [revoked, late, good, second] = [await link(ana, org.id), await link(ana, org.id), await link(ana, org.id), await link(ana, org.id)];
    await expect(as(bob, (c) => c.mutation(api.invites.revoke, { org: org.id, id: revoked.id }))).rejects.toThrow(/Only an owner or an admin/);
    await as(ana, (c) => c.mutation(api.invites.revoke, { org: org.id, id: revoked.id }));
    await runInDurableObject(shard(org.id), (_i, state) => void state.storage.sql.exec(`UPDATE inviteLinks SET expiresAt = ? WHERE _id = ?`, Date.now() - 1, late.id));
    for (const token of [revoked.token, late.token, `${good.token.slice(0, -1)}${good.token.endsWith("A") ? "B" : "A"}`, "", "et1_x"]) expect(await post("accept", token, eva), token).toEqual(GONE);

    expect(await post("accept", good.token, bob)).toEqual({ status: 200, value: { org: org.id } });
    // Still good for Eva. With a second link before the member row is here, she is not added twice.
    expect(await post("accept", good.token, eva)).toEqual({ status: 200, value: { org: org.id } });
    expect(await post("accept", second.token, eva)).toEqual({ status: 409, code: "StillJoining" });
    await settle();
    await expect.poll(() => memberIds(org.id, ana), { timeout: 5000 }).toEqual([ana.id, bob.id, eva.id].sort());
    expect(await post("accept", second.token, eva)).toEqual({ status: 200, value: { org: org.id } });
    expect((await post("look", second.token)).status).toBe(200);
  });

  it("a link ends with its maker's role and with the organization; who was removed does not come back with an old one", async () => {
    const [ana, bob, eva] = [await signUp("Ana"), await signUp("Bob"), await signUp("Eva")];
    const org = await createOrg(ana, "Ends");
    await join(ana, org.id, bob, "admin");
    await settle();
    const [bobs, evas, fresh] = [await link(bob, org.id), await link(ana, org.id), await link(ana, org.id)];
    const role = async (to: string) => {
      const { memberId } = (await overview(org.id, ana))!.members.find((m) => m.userId === bob.id)!;
      await call("/organization/update-member-role", { token: ana.token, body: { memberId, role: to, organizationId: org.id } });
      await settle();
      await expect.poll(async () => (await overview(org.id, ana))!.members.find((m) => m.userId === bob.id)!.role, { timeout: 5000 }).toBe(to);
    };
    await role("member");
    expect(await post("look", bobs.token)).toEqual(GONE);
    await role("admin");
    expect((await post("look", bobs.token)).status).toBe(200);
    expect(await post("accept", evas.token, eva)).toEqual({ status: 200, value: { org: org.id } });
    await settle();
    await expect.poll(() => memberIds(org.id, ana), { timeout: 5000 }).toHaveLength(3);

    for (const user of [bob, eva]) await call("/organization/remove-member", { token: ana.token, body: { memberIdOrEmail: user.email, organizationId: org.id } });
    await settle();
    await expect.poll(() => memberIds(org.id, ana), { timeout: 5000 }).toEqual([ana.id]);
    expect([await post("look", bobs.token), await post("accept", bobs.token, bob), await post("accept", bobs.token, eva)]).toEqual([GONE, GONE, GONE]);
    // Eva was removed within a minute of joining: a fresh link says to wait, never that she is in.
    expect(await post("accept", fresh.token, eva)).toEqual({ status: 409, code: "StillJoining" });
    await runInDurableObject(shard(org.id), (_i, state) => void state.storage.sql.exec(`UPDATE inviteLinks SET usedAt = ? WHERE _id = ?`, Date.now() - 61_000, evas.id));
    expect(await post("accept", evas.token, eva)).toEqual(GONE);
    expect(await memberIds(org.id, ana)).toEqual([ana.id]);

    await call("/organization/delete", { token: ana.token, body: { organizationId: org.id } });
    await settle();
    await expect.poll(() => rows(org.id, "auth:organization"), { timeout: 5000 }).toEqual([]);
    expect([await post("look", fresh.token), await post("accept", fresh.token, eva)]).toEqual([GONE, GONE]);
    // The organization's row counts by itself: its members' rows may go later than it.
    const half = await createOrg(ana, "Half");
    await settle();
    const { token } = await link(ana, half.id);
    await runInDurableObject(shard(half.id), (_i, state) => void state.storage.sql.exec(`DELETE FROM "auth:organization"`));
    expect([await post("look", token), await post("accept", token, bob)]).toEqual([GONE, GONE]);
  });
});
