// The same rows imported again (`importAuthTables`; a delta import, a seed script): they are skipped and the new rows of the
// call go in, whatever changed since, in the source or here (#1145). With integer ids the answer names those that look like
// another row (`maybeTaken`); a text id never goes to somebody else.
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthRpc } from "../../src/worker.ts";
import { rnd } from "./helpers.ts";

type Row = Record<string, unknown>;
const T0 = "2024-03-01T10:20:30.123Z";
const LATER = "2030-01-01T00:00:00.000Z";
const without = ({ createdAt: _, ...row }: Row): Row => row;

afterEach(() => void vi.restoreAllMocks());

describe.each(["text", "integer"] as const)("%s ids", (kind) => {
  const ns = kind === "text" ? env.AUTH_TENANT_ONE : env.AUTH_TENANT_SERIAL;
  const stub = ns.get(ns.idFromName(`again-${rnd()}`)) as unknown as DurableObjectStub & AuthRpc;
  const load = (tables: Record<string, Row[]>) => stub.importAuthTables({ tables });
  let n = 1000;
  const id = () => (kind === "text" ? `id${++n}${rnd()}` : ++n);
  /** The present time as a script writes it, another on each run. */
  const now = () => new Date(Date.now() + ++n * 1000).toISOString();
  const user = (o: Row = {}): Row => ({ id: id(), name: "S", email: `u${n}-${rnd()}@example.test`, emailVerified: true, createdAt: T0, updatedAt: T0, ...o });
  const organization = (o: Row = {}): Row => ({ id: id(), name: "S", slug: `s${n}-${rnd()}`, createdAt: T0, ...o });
  const [U, O] = [user(), organization()];
  const team = (o: Row = {}): Row => ({ id: id(), name: "T", organizationId: O.id, createdAt: T0, ...o });
  const invitation = (): Row => ({ id: id(), organizationId: O.id, email: `i-${rnd()}@example.test`, role: "member", status: "pending", expiresAt: LATER, inviterId: U.id });
  const verification = (o: Row = {}): Row => ({ id: id(), identifier: `v-${rnd()}`, value: "x", expiresAt: LATER, createdAt: T0, updatedAt: T0, ...o });
  const account = (): Row => ({ id: id(), accountId: String(U.id), providerId: "credential", userId: U.id, password: "x", updatedAt: T0 });
  const session = (): Row => ({ id: id(), userId: U.id, token: `t-${rnd()}`, expiresAt: LATER, updatedAt: T0 });
  const member = (): Row => ({ id: id(), userId: U.id, organizationId: O.id, role: "member" });

  /** What changes here between the two runs. */
  const change = { user: ["email", () => `new-${rnd()}@example.test`], organization: ["slug", () => `new-${rnd()}`] } as const;
  /** Each: the model, what the first run writes, what the second does, whether the row changed here since, and whether it is named. */
  const cases: Array<[what: string, model: string, first: () => Row, second: (first: Row) => Row, changed: boolean, named?: true]> = [
    ["the same rows", "user", user, (r) => r, false],
    ["the email changed since", "user", user, (r) => r, true],
    ["a source without createdAt", "user", user, without, false],
    ["a source without createdAt, the email changed since", "user", user, without, true, true],
    ["createdAt is now on each run, the email changed since", "user", user, (r) => ({ ...r, createdAt: now() }), true, true],
    ["seconds now, milliseconds the first time, the email changed since", "user", user, (r) => ({ ...r, createdAt: "2024-03-01T10:20:30Z" }), true, true],
    ["microseconds in text after a number, the email changed since", "user", () => user({ createdAt: Date.parse(T0) }), (r) => ({ ...r, createdAt: "2024-03-01T10:20:30.123456Z" }), true],
    ["createdAt is a bigint, a type that no date column names", "user", user, (r) => ({ ...r, createdAt: BigInt(Date.parse(T0)) }), false],
    ["an organization without createdAt, its slug changed since", "organization", organization, without, true, true],
    ["a team, createdAt now on each run", "team", team, (r) => ({ ...r, createdAt: now() }), false],
    ["an invitation, createdAt now on each run", "invitation", () => ({ ...invitation(), createdAt: now() }), (r) => ({ ...r, createdAt: now() }), false],
    ["a verification, createdAt now on each run", "verification", verification, (r) => ({ ...r, createdAt: now() }), false],
    ["a verification, seconds then milliseconds", "verification", () => verification({ createdAt: "2024-03-01T10:20:30Z" }), (r) => ({ ...r, createdAt: T0 }), false],
    ["an account, createdAt now on each run", "account", () => ({ ...account(), createdAt: now() }), (r) => ({ ...r, createdAt: now(), password: "y" }), false],
    ["a session, createdAt now on each run", "session", () => ({ ...session(), createdAt: now() }), (r) => ({ ...r, createdAt: now() }), false],
    ["a member, createdAt now on each run", "member", () => ({ ...member(), createdAt: now() }), (r) => ({ ...r, createdAt: now() }), false],
    ["another verification of that id, without createdAt", "verification", verification, (r) => without({ ...r, identifier: "another", value: "z" }), false],
    ["another team of that id, without createdAt", "team", team, (r) => without({ ...r, name: "B" }), false],
  ];
  it.each(cases)("%s: skipped, and the rest of the call is imported", async (_what, model, make, next, changed, named) => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(await load({ user: [U], organization: [O] })).toMatchObject({ ok: true });
    const first = make();
    expect(await load({ [model]: [first] })).toEqual({ ok: true, imported: { [model]: 1 }, skipped: 0 });
    if (changed) {
      const [field, value] = change[model as keyof typeof change];
      await runInDurableObject(stub, (_i, s) => void s.storage.sql.exec(`UPDATE "${model}" SET "${field}" = ? WHERE "id" = ?`, value(), first.id as string));
    }
    const fresh = user();
    const rows = model === "user" ? { user: [next(first), fresh] } : { [model]: [next(first)], user: [fresh] };
    const told = named && kind === "integer";
    expect(await load(rows)).toEqual({ ok: true, imported: { user: 1 }, skipped: 1, ...(told ? { maybeTaken: { [model]: [String(first.id)] } } : {}) });
    expect(warned.mock.calls.filter(([m]) => /an import skipped/.test(String(m)))).toHaveLength(told ? 1 : 0);
  });
});
