/**
 * #765: an app whose Better Auth ids are integers (`generateId: "serial"`) with its organizations copied into their
 * shards, on the real Auth and Shard objects. An id is text wherever the app meets it, in the copies as in Better Auth's
 * API, and so what a copy holds is what `ctx.authCommands` and `ctx.authAdmin` take. Integer ids are N = 1's only
 * (`shards-option.test.ts`): at N = 4 the same runs with text ids. Synthetic data only.
 */
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { ActionRunner } from "@freecorps/ember-runtime";
import type { AuthAdmin, AuthAdminModel, AuthCommandWhere } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { importPlaceKey, shardOf } from "../../src/routing.ts";
import * as app from "./app.ts";
import { ORIGIN, password, rnd, sendCommandsTo, until } from "./helpers.ts";
import { SUBS_PLACE_KEY, SUBS_SHARDS, subsFour, subsSerial } from "./subscriptions-world.ts";

type Row = Record<string, unknown> & { id: string };
const MODELS = ["organization", "member", "invitation", "team", "teamMember", "user"] as const;
type Copies = Record<(typeof MODELS)[number], Row[]> & { log: Array<[op: string, id: unknown, userId: unknown, role: unknown]> };
/** The fields of each model that hold another row's id. */
const REFERENCES = { organization: [], member: ["organizationId", "userId"], invitation: ["organizationId", "inviterId"], team: ["organizationId"], teamMember: ["teamId", "userId"], user: [] } as const;
const by = (field: string, value: unknown) => [{ field, value }] as AuthCommandWhere[];

describe.each([["integer ids", 1], ["text ids", SUBS_SHARDS]])("%s, N = %i", (_, N) => {
  const serial = N === 1;
  const auth = serial ? subsSerial : subsFour;
  const ns = serial ? env.AUTH_SUBS_SERIAL : env.AUTH_SUBS_FOUR;
  const homeOf = (id: string) => (serial ? 0 : shardOf(id, N));
  const authAt = (k: number) => ns.get(ns.idFromName(k === 0 ? "auth" : `auth:${k}`)) as unknown as DurableObjectStub & { replicaResync(shard: string | null): Promise<{ ok: boolean }>; replicaStatus(shard?: string): Promise<{ journal: number; targets: Array<{ dead: number; pending: number; snapshot: unknown }> }> };
  const stored = (org: string, q: string, ...args: SqlStorageValue[]) => runInDurableObject(authAt(homeOf(org)), (_i, s) => s.storage.sql.exec(q, ...args).toArray());

  async function call(path: string, token: string | null, body: unknown): Promise<any> {
    const res = (await auth.fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }), env as never))!;
    const text = await res.text();
    expect(res.status, `${path}: ${text}`).toBe(200);
    return JSON.parse(text);
  }
  async function run<T>(kind: "query" | "mutation", shard: string, fn: string, args: object): Promise<T> {
    const res = await SELF.fetch(`${ORIGIN}/api/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn, args, shard }) });
    const body = (await res.json()) as { value?: T };
    if (!("value" in body)) throw new Error(JSON.stringify(body));
    return body.value as T;
  }
  const copies = (org: string) => run<Copies>("query", `org:${org}`, "app:organizationCopies", {});
  const copied = async (org: string, ok: (c: Copies) => boolean) => {
    const c = await until(() => copies(org), ok, 15_000);
    expect(ok(c), JSON.stringify([c, await authAt(homeOf(org)).replicaStatus()])).toBe(true);
    // By the deliveries themselves: a resync after refused ones would end with the same rows.
    expect(await stored(org, `SELECT "tbl", "sid", "op" FROM "_ember_replication" WHERE "dead" <> 0 AND "target" = ?`, `org:${org}`)).toEqual([]);
    return c;
  };
  const roleOf = (c: Copies, member: string) => c.member.find((m) => m.id === member)?.role;

  async function person() {
    let email = `serial-${rnd()}@example.test`;
    if (!serial) {
      // Homed away from the shard an unplaced row would fall on.
      const key = await importPlaceKey(SUBS_PLACE_KEY);
      for (;; email = `serial-${rnd()}@example.test`) {
        const v = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`email:${email}`)));
        if ((((v[0]! << 8) | v[1]!) % 4096) % N === 3) break;
      }
    }
    const { user, token } = await call("/sign-up/email", null, { email, password, name: "Synthetic" });
    return { id: user.id as string, email, token: token as string };
  }
  /** An organization with an owner, a member in a team, and an open invitation. */
  async function world() {
    const [owner, other] = [await person(), await person()];
    const org = (await call("/organization/create", owner.token, { name: "Synthetic", slug: `serial-${rnd()}` })).id as string;
    const team = (await call("/organization/create-team", owner.token, { name: "Synthetic team", organizationId: org })).id as string;
    const invited = await call("/organization/invite-member", owner.token, { email: other.email, role: "member", organizationId: org, teamId: team });
    // Better Auth wants a verified address where an invitation's id can be guessed.
    if (serial) await stored(org, `UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`, other.id);
    const { member } = await call("/organization/accept-invitation", other.token, { invitationId: invited.id });
    const open = await call("/organization/invite-member", owner.token, { email: `serial-${rnd()}@example.test`, role: "member", organizationId: org });
    return { org, owner, other, team, member: member.id as string, invitation: open.id as string };
  }

  it("every copy holds text ids and references, the ones Better Auth's API answers", async () => {
    const w = await world();
    const c = await copied(w.org, (c) => c.invitation.length === 2 && c.teamMember.length > 0 && c.user.length === 2 && c.member.length === 2);
    for (const m of MODELS) {
      for (const row of c[m]) expect([m, "id", typeof row.id, ...REFERENCES[m].map((f) => typeof row[f])]).toEqual([m, "id", "string", ...REFERENCES[m].map(() => "string")]);
      const kinds = await stored(w.org, `SELECT DISTINCT typeof("id") AS t FROM "${m}"`);
      expect([m, kinds]).toEqual([m, [{ t: serial ? "integer" : "text" }]]);
    }
    expect(c.organization.map((o) => o.id)).toEqual([w.org]);
    expect(c.user.map((u) => u.id).sort()).toEqual([w.owner.id, w.other.id].sort());
    expect(c.team.map((t) => t.id)).toContain(w.team);
    expect(c.invitation.map((i) => i.id)).toContain(w.invitation);
    expect(c.member.find((m) => m.id === w.member)).toMatchObject({ organizationId: w.org, userId: w.other.id, role: "member" });
    expect(c.log).toContainEqual(["insert", w.member, w.other.id, "member"]);

    // An app's own lookups, by the id another copy holds.
    const found = await run<{ members: Row[]; users: Row[] }>("query", `org:${w.org}`, "app:membersOf", { organizationId: c.organization[0]!.id, userId: c.member.find((m) => m.id === w.member)!.userId });
    expect([found.members.length, found.users.map((u) => u.id)]).toEqual([2, [w.other.id]]);
  });

  it("an update and a delete reach the copy, and so does the user of a member who left", async () => {
    const w = await world();
    await copied(w.org, (c) => c.member.length === 2 && c.user.length === 2);
    await call("/update-user", w.other.token, { name: "Renamed" });
    await copied(w.org, (c) => c.user.find((u) => u.id === w.other.id)?.name === "Renamed");
    await call("/organization/update-member-role", w.owner.token, { memberId: w.member, role: "admin", organizationId: w.org });
    await copied(w.org, (c) => roleOf(c, w.member) === "admin");
    await call("/organization/remove-member", w.owner.token, { memberIdOrEmail: w.member, organizationId: w.org });
    const c = await copied(w.org, (c) => c.member.length === 1 && c.user.length === 1);
    expect(c.user.map((u) => u.id)).toEqual([w.owner.id]);
    expect(c.log.filter((l) => l[1] === w.member)).toEqual([["insert", w.member, w.other.id, "member"], ["update", w.member, w.other.id, "admin"], ["delete", w.member, w.other.id, null]]);
    await call("/organization/delete", w.owner.token, { organizationId: w.org });
    await copied(w.org, (c) => MODELS.every((m) => c[m].length === 0));
  });

  it("a resync answers what the changes did, and one for another spelling of the id copies nothing", async () => {
    const w = await world();
    const rows = (c: Copies) => MODELS.map((m) => c[m].map(({ _id, _creationTime, ...r }) => r).sort((a, b) => (a.id! < b.id! ? -1 : 1)));
    const before = await copied(w.org, (c) => c.invitation.length === 2 && c.teamMember.length > 0 && c.user.length === 2);
    await runInDurableObject(env.SHARD.get(env.SHARD.idFromName(`org:${w.org}`)), (_i, s) => { for (const m of MODELS) s.storage.sql.exec(`DELETE FROM "auth:${m}"`); });
    expect(await authAt(homeOf(w.org)).replicaResync(`org:${w.org}`)).toMatchObject({ ok: true });
    expect(rows(await copied(w.org, (c) => c.teamMember.length === before.teamMember.length && c.user.length === 2))).toEqual(rows(before));
    if (!serial) return;
    for (const other of [`0${w.org}`, `${w.org}.0`]) {
      expect(await authAt(0).replicaResync(`org:${other}`)).toMatchObject({ ok: true });
      const { targets } = await until(() => authAt(0).replicaStatus(`org:${other}`), (s) => s.targets.length === 1 && !s.targets[0]!.snapshot, 15_000);
      expect(targets).toMatchObject([{ snapshot: 0, last_error: null }]);
      const c = await copies(other);
      expect([other, ...MODELS.map((m) => c[m].length)]).toEqual([other, 0, 0, 0, 0, 0, 0]);
    }
  });

  it("ctx.authCommands takes an id from a copy, and answers one", async () => {
    const w = await world();
    const shard = `org:${w.org}`;
    await sendCommandsTo(shard, auth);
    try {
      const c = await copied(w.org, (c) => c.member.length === 2);
      const row = c.member.find((m) => m.userId === w.other.id)!;
      const command = async (o: object): Promise<any> => {
        const [issued] = await run<Array<{ id: string }>>("mutation", shard, "app:issue", { commands: [o] });
        const results = await until(() => run<unknown[][]>("query", shard, "app:commandResults", { ids: [issued!.id] }), (r) => r[0]!.length > 0, 15_000);
        return results[0]![0];
      };
      expect(await command({ model: "member", op: "update", where: by("id", row.id), data: { role: "admin" } })).toMatchObject({ ok: true, result: { id: w.member, organizationId: w.org, userId: w.other.id } });
      await copied(w.org, (c) => roleOf(c, w.member) === "admin");
      // The number itself is no id, at the commands as at Better Auth's API.
      if (serial) expect(await command({ model: "member", op: "update", where: by("id", Number(row.id)), data: { role: "owner" } })).toMatchObject({ ok: false, error: { code: "ValidationError", message: "member.id does not hold a number" } });
      const made = await command({ model: "team", op: "create", data: { organizationId: w.org, name: "Another", createdAt: Date.now() } });
      // The database draws an integer id: a create, which names its row before it is sent, is refused by name.
      if (serial) expect(made).toMatchObject({ ok: false, error: { code: "CommandUnsupported", message: expect.stringMatching(/generateId "serial"/) } });
      else expect(made).toMatchObject({ ok: true });
      expect(await command({ model: "member", op: "delete", where: by("id", row.id) })).toMatchObject({ ok: true });
      await copied(w.org, (c) => c.member.length === 1 && c.user.length === 1);
    } finally {
      await sendCommandsTo(shard);
    }
  });

  it("ctx.authAdmin takes an id from a copy, and answers the copy's ids", async () => {
    const w = await world();
    const c = await copied(w.org, (c) => c.member.length === 2 && c.user.length === 2 && c.team.some((t) => t.id === w.team));
    const runner = new ActionRunner({ schema: app.schema, functions: { app }, auth } as never, env as never, () => { throw new Error("no shard call"); });
    const admin = runner.ctx(`org:${w.org}`, null).authAdmin as AuthAdmin & Record<string, AuthAdminModel>;
    const refs = (rows: object[]) => (rows as Row[]).map((r) => [r.id, r.organizationId, r.userId]).sort();
    expect(refs(await admin.member.findMany(by("organizationId", c.organization[0]!.id)))).toEqual(refs(c.member));
    const main = runner.ctx("global:main", null).authAdmin as AuthAdmin;
    expect(await main.user.findOne(by("id", c.member.find((m) => m.id === w.member)!.userId))).toMatchObject({ id: w.other.id });
    expect(await admin.member.count([{ field: "id", operator: "in", value: c.member.map((m) => m.id) }] as AuthCommandWhere[])).toBe(2);
    if (serial) {
      await expect(admin.member.findOne(by("id", Number(w.member)))).rejects.toMatchObject({ code: "ValidationError" });
      await expect(admin.team.create({ organizationId: w.org, name: "Another", createdAt: Date.now() })).rejects.toMatchObject({ code: "CommandUnsupported" });
    }
    expect(await admin.team.update(by("id", c.team.find((t) => t.id === w.team)!.id), { name: "Renamed" })).toMatchObject({ id: w.team, organizationId: w.org, name: "Renamed" });
    await copied(w.org, (c) => c.team.find((t) => t.id === w.team)?.name === "Renamed");
  });
});
