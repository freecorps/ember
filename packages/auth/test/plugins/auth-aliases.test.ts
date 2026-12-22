/**
 * A `where`, `sortBy` or `select` names a field by its schema key only (#235, docs/design/auth-commands.md §7.2, §11).
 * Better Auth's own `getDefaultFieldName` also takes a renamed column (`fieldName`) and `_id`, so a name let through would
 * reach a hidden field past the check of its key: every other name is a `ValidationError`, before anything is read, from
 * every class of source, for commands and for `ctx.authAdmin`. Synthetic data only.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { ActionRunner } from "@freecorps/ember-runtime";
import type { AuthAdmin, AuthAdminModel, AuthCommandValue } from "@freecorps/ember-server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthCommandIn, AuthCommandOut } from "../../src/commands.ts";
import { randomAlnum, taggedRandom } from "../../src/routing.ts";
import type { AuthRpc } from "../../src/worker.ts";
import * as app from "./app.ts";
import { CMD_SHARDS, cmdShardName, renamedFour, renamedOne, tenantCommands } from "./worker.ts";

const now = () => Date.now();
const eq = (field: string, value: AuthCommandValue) => ({ field, value });
const codeOf = (p: Promise<unknown>) => p.then((x) => `answered ${JSON.stringify(x)}`, (e: { code: string; message: string }) => e.code);

beforeEach(() => void Object.assign(tenantCommands, { userShard: "user", orgMemberUsers: true }));
afterEach(() => {
  for (const k of Object.keys(tenantCommands)) delete tenantCommands[k as keyof typeof tenantCommands];
});

describe.each([1, CMD_SHARDS])("N = %i", (N) => {
  const hook = N === 1 ? renamedOne : renamedFour;
  // Every id is Auth shard 0's, so its SQL is all there is to watch.
  const ID = N === 1 ? randomAlnum(32) : taggedRandom(0);
  const stub = () => (N === 1 ? env.AUTH_RENAMED_ONE.get(env.AUTH_RENAMED_ONE.idFromName("auth")) : env.AUTH_RENAMED_FOUR.get(env.AUTH_RENAMED_FOUR.idFromName(cmdShardName(0))));
  const admin = (source: string, auth: { commands: typeof hook.commands } = hook) =>
    new ActionRunner({ schema: app.schema, functions: { app }, auth } as never, env as never, () => { throw new Error("no shard call"); }).ctx(source, null).authAdmin as unknown as AuthAdmin & Record<string, AuthAdminModel>;
  const command = async (source: string, model: string, op: string, where: unknown[], data: Record<string, unknown> = {}) => {
    const c: AuthCommandIn = { id: crypto.randomUUID().replaceAll("-", ""), model, op, where, data, createdAt: now() };
    const [a] = (await (stub() as unknown as AuthRpc).applyCommands(source, [c])) as AuthCommandOut[];
    return "error" in a! ? a.error.code : JSON.stringify(a);
  };
  /** What `fn` answers, and the statements on Better Auth's tables it ran on the Auth shard. */
  const watched = async <T>(fn: () => Promise<T>): Promise<{ got: T; read: string[] }> => {
    const read: string[] = [];
    const undo = await runInDurableObject(stub(), (_i, s) => {
      const sql = s.storage.sql;
      const exec = sql.exec;
      sql.exec = ((q: string, ...a: SqlStorageValue[]) => {
        if (/"?\b(user|session|organization|member|team|teamMember)\b"?/.test(q) && !/_ember_/.test(q)) read.push(q);
        return exec.call(sql, q, ...a);
      }) as typeof sql.exec;
      return () => void (sql.exec = exec);
    });
    try {
      return { got: await fn(), read };
    } finally {
      await runInDurableObject(stub(), undo);
    }
  };
  const ORG = `org:${ID}`;
  const USER = `user:${ID}`;
  const named = (cases: typeof CASES) => cases.map((c) => [c[0].split(":")[0]!, c[1], c[2], c] as const);
  /** Source, model, the column of its renamed field, and a command it may send. */
  const CASES: Array<[string, string, string, string, Record<string, unknown>]> = [
    ["global:main", "session", "session_token", "update", { activeOrganizationId: null }],
    ["global:main", "session", "session_token", "deleteMany", {}],
    ["global:main", "user", "vault_col", "update", { name: "x" }],
    ["global:main", "teamMember", "member_key", "delete", {}],
    ["global:main", "organization", "org_name", "update", { name: "x" }],
    [ORG, "session", "session_token", "delete", {}],
    [ORG, "user", "vault_col", "update", { name: "x" }],
    [ORG, "teamMember", "member_key", "delete", {}],
    [ORG, "organization", "org_name", "update", { name: "x" }],
    [USER, "session", "session_token", "deleteMany", {}],
    [USER, "user", "vault_col", "update", { name: "x" }],
  ];

  it("the columns are renamed, and the schema key is the name that works (and is watched)", async () => {
    const { got, read } = await watched(() => admin("global:main").organization.findMany([eq("id", ID), eq("name", "x")]));
    expect(got).toEqual([]);
    expect(read.some((q) => q.includes("org_name")), JSON.stringify(read)).toBe(true);
    const columns = await runInDurableObject(stub(), (_i, s) => ["session", "user", "teamMember"].flatMap((t) => s.storage.sql.exec(`SELECT name FROM pragma_table_info(?)`, t).toArray().map((r) => r.name)));
    expect(columns).toEqual(expect.arrayContaining(["session_token", "vault_col", "member_key"]));
  });

  it.each(named(CASES))("%s, %s: a command's where by %s, _id or an unknown name", async (_s, _m, _c, [source, model, column, op, data]) => {
    // What names the row's shard: a `deleteMany` goes by its owner.
    const base = op === "deleteMany" ? "userId" : "id";
    for (const name of [column, "_id", "nope"]) {
      const { got, read } = await watched(async () => [
        await command(source, model, op, [eq(base, ID), eq(name, "x")], data),
        await command(source, model, op, [eq(name, ID)], data),
        await command(source, model, op, [eq(base, ID), { field: name, operator: "starts_with", value: "x", connector: "OR" }], data),
        await codeOf(admin(source)[model]![op as "delete"](...([[eq(base, ID), eq(name, "x")], ...(op === "update" ? [data] : [])] as unknown as [never]))),
      ]);
      expect([name, got, read]).toEqual([name, Array(4).fill("ValidationError"), []]);
    }
  });

  it.each(named(CASES.filter(([source, model, , op]) => op !== "deleteMany" && (source === "global:main" || model !== "session"))))("%s, %s: a read's where, sortBy and select by %s, _id or an unknown name", async (_s, _m, _c, [source, model, column]) => {
    const m = admin(source)[model]!;
    const id = [eq("id", ID)] as never;
    for (const name of [column, "_id", "nope"]) {
      const where = [eq("id", ID), eq(name, "x")] as never;
      const { got, read } = await watched(() =>
        Promise.all([m.findOne(where), m.findMany(where), m.count(where), m.findMany([{ field: "id", value: ID }, { field: name, operator: "starts_with", value: "x", connector: "OR" }]), m.findOne([eq(name, ID)] as never), m.findMany(id, { sortBy: { field: name } }), m.findMany(id, { select: ["id", name] }), m.findOne(id, { select: [name] })].map(codeOf)),
      );
      expect([name, got, read]).toEqual([name, Array(8).fill("ValidationError"), []]);
    }
  });

  it.runIf(N > 1).each(named(CASES))("%s, %s: a write whose where is only %s, _id or an unknown name is CommandNotRoutable on the app shard: nothing is sent", async (_s, _m, column, [source, model, , op, data]) => {
    const sent: string[] = [];
    const commands: typeof hook.commands = {
      ...hook.commands,
      resolve: async (...a) => (sent.push("resolve"), hook.commands.resolve!(...a)),
      apply: async (...a) => (sent.push("apply"), hook.commands.apply(...a)),
    };
    const write = (where: unknown[]) => codeOf(admin(source, { commands })[model]![op as "delete"](...([where, ...(op === "update" ? [data] : [])] as unknown as [never])));
    for (const name of [column, "_id", "nope"]) expect([name, await write([eq(name, ID)]), sent]).toEqual([name, "CommandNotRoutable", []]);
    // By what names the row's shard, it is sent.
    await write([eq(op === "deleteMany" ? "userId" : "id", ID)]);
    expect(sent).toEqual(["apply"]);
  });

  it("a source of no class, and a model its class does not read, are refused for that, whatever the name, with nothing read", async () => {
    for (const name of ["session_token", "_id", "nope", "token"]) {
      const where = [eq("id", ID), eq(name, "x")];
      const { got, read } = await watched(async () => [
        await command("room:1", "session", "delete", where),
        await codeOf(admin("room:1").session.findMany(where as never)),
        await codeOf(admin(ORG).session.findMany(where as never)),
        await codeOf(admin(USER).session.findMany(where as never)),
      ]);
      expect([name, got, read]).toEqual([name, Array(4).fill("CommandRefused"), []]);
    }
  });
});
