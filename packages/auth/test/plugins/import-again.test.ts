// The same rows imported again (`importAuthTables`; a delta import, a seed script): they are skipped and the new rows of the
// call go in, whatever changed since, in the source or here (#1145). With integer ids the answer names those that look like
// another row (`maybeTaken`); a text id never goes to somebody else. With `existing: "refuse"` such a call is refused (#1184).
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

  it("a number for a text column is stored as that text, so a sign-in finds the account; one that is rounded already is refused", async () => {
    const [u, o] = [user({ prefs: true }), organization()];
    const provider = n + 583_231_000;
    const [mine, active]: Row[] = [{ ...account(), userId: u.id, providerId: "github", accountId: provider }, { ...session(), userId: u.id, activeOrganizationId: 42 }];
    expect(await load({ user: [u], organization: [o], account: [mine!], session: [active!] })).toMatchObject({ ok: true, skipped: 0 });
    const [found, stored] = await runInDurableObject(stub, async (i, s) => {
      const { internalAdapter } = await (i as unknown as { auth: { $context: Promise<{ internalAdapter: { findAccountOwnerByKey(k: Row): Promise<{ kind: string; user: Row } | null> } }> } }).auth.$context;
      const owner = await internalAdapter.findAccountOwnerByKey({ providerId: "github", accountId: String(provider) });
      return [owner && [owner.kind, String(owner.user.id)], s.storage.sql.exec(`SELECT "accountId", (SELECT "activeOrganizationId" FROM "session" WHERE "token" = ?) AS org, (SELECT "prefs" FROM "user" WHERE "id" = "userId") AS prefs FROM "account" WHERE "providerId" = 'github'`, active!.token as string).one()] as const;
    });
    expect(found).toEqual(["owned", String(u.id)]);
    expect(stored).toEqual({ accountId: String(provider), org: "42", prefs: "true" });
    const rounded: Row = { ...mine, id: id(), accountId: 2 ** 60 };
    expect(await load({ account: [rounded] })).toEqual({ ok: false, error: expect.stringContaining(`an account row (id "${rounded.id}") whose accountId is a number that JavaScript cannot hold exactly`) });
  });

  describe('existing: "refuse" (#1184)', () => {
    const refuse = (tables: Record<string, Row[]>) => stub.importAuthTables({ tables, existing: "refuse" });
    const stored = (model: string, r: Row) => runInDurableObject(stub, (_i, s) => s.storage.sql.exec(`SELECT * FROM "${model}" WHERE "id" = ?`, r.id as string).toArray()[0]);

    it("a call made again as it was finds its own rows, of any table, and goes on with what is new", async () => {
      const [u, o] = [user({ image: null, createdAt: Date.parse(T0), emailVerified: 0 }), organization({ metadata: '{"plan":"x"}' })];
      const rows = {
        user: [u],
        organization: [o],
        account: [{ ...account(), userId: u.id, accountId: String(u.id), createdAt: now() }],
        session: [{ ...session(), userId: u.id, createdAt: now() }],
        member: [{ ...member(), userId: u.id, organizationId: o.id, createdAt: now() }],
        team: [team({ organizationId: o.id })],
        verification: [verification()],
      };
      const first = await refuse(rows);
      expect(first).toEqual({ ok: true, imported: Object.fromEntries(Object.keys(rows).map((k) => [k, 1])), skipped: 0 });
      expect(await refuse(rows)).toEqual({ ok: true, imported: {}, skipped: 7 });
      expect(await refuse({ ...rows, user: [u, u, user()] })).toEqual({ ok: true, imported: { user: 1 }, skipped: 8 });
    });

    const cases: Array<[what: string, given: () => Row, other: Row]> = [
      ["a username with capitals", () => ({ username: `Alice_${++n}` }), { username: "bob" }],
      ["null where a default goes in", () => ({ emailVerified: null }), { emailVerified: true }],
      ["null where the time goes in", () => ({ createdAt: null }), { name: "B" }],
      ["1 as text for a boolean", () => ({ emailVerified: "1" }), { emailVerified: false }],
      ["a bigint date", () => ({ createdAt: BigInt(Date.parse(T0)) }), { createdAt: T0.replace("123Z", "124Z") }],
      ["a number in a text column", () => ({ locale: 12345 }), { locale: 12346 }],
      ["a boolean in a text column", () => ({ locale: true }), { locale: false }],
      ["json as text with spaces", () => ({ prefs: '{ "a": 1 }' }), { prefs: '{ "a": 2 }' }],
      ["json that is true", () => ({ prefs: true }), { prefs: false }],
      ["json that is a number", () => ({ prefs: 5 }), { prefs: 6 }],
      ["json with a date without milliseconds", () => ({ prefs: { at: "2024-03-01T10:20:30Z" } }), { prefs: { at: "2024-03-01T10:20:31Z" } }],
      ["a list as text with spaces", () => ({ tags: '["a", "b"]' }), { tags: '["a", "c"]' }],
      ["a list", () => ({ tags: ["a", "b"] }), { tags: ["b", "a"] }],
      ["a column that is encrypted anew each time", () => ({ sealed: "x" }), { sealed: "y" }],
    ];
    it.each(cases)("%s: the same call passes again, another value does not", async (_what, given, other) => {
      const row = user(given());
      expect(await refuse({ user: [row, row] })).toEqual({ ok: true, imported: { user: 1 }, skipped: 1 });
      expect(await refuse({ user: [row] })).toEqual({ ok: true, imported: {}, skipped: 1 });
      expect(await refuse({ user: [{ ...row, ...other }] })).toEqual({ ok: false, error: expect.stringContaining(`: user "${row.id}". `) });
    });

    it("a column whose value nothing gives back, another each time, is refused again: leave it out", async () => {
      const row = user({ salted: "x" });
      expect(await refuse({ user: [row] })).toMatchObject({ ok: true });
      expect(await refuse({ user: [row] })).toMatchObject({ ok: false });
      expect(await refuse({ user: [(({ salted: _, ...r }) => r)(row)] })).toMatchObject({ ok: true, skipped: 1 });
    });

    it("one row with other values under its id: nothing of the call is written, and the error has the ids alone", async () => {
      const [mine, theirs] = [user(), user({ name: "Zed" })];
      expect(await refuse({ user: [mine, theirs] })).toMatchObject({ ok: true });
      const before = await stored("user", theirs);
      const [fresh, imported] = [user(), { ...theirs, name: "S", email: `old-${rnd()}@example.test`, createdAt: LATER }];
      const accounts = [fresh, imported].map((u: Row) => ({ ...account(), id: id(), userId: u.id, accountId: String(u.id), createdAt: T0 }));
      const r = await refuse({ user: [fresh, mine, imported], account: accounts });
      const error = expect.stringMatching(new RegExp(`nothing was imported, as existing: "refuse" asks: user "${theirs.id}"\\. `));
      expect(r).toEqual({ ok: false, error });
      expect(JSON.stringify(r)).not.toMatch(/@example|Zed/);
      for (const [model, row] of [["user", fresh], ["account", accounts[0]!], ["account", accounts[1]!]] as const) expect(await stored(model, row)).toBeUndefined();
      expect(await stored("user", theirs)).toEqual(before);
      expect(await stub.importUsers({ users: [fresh, imported], existing: "refuse" })).toEqual({ ok: false, error });
      expect(await stored("user", fresh)).toBeUndefined();
      // The same id twice in the call, once with other values.
      expect(await refuse({ user: [fresh, { ...fresh, name: "B" }] })).toEqual({ ok: false, error: expect.stringContaining(`user "${fresh.id}"`) });
      expect(await stored("user", fresh)).toBeUndefined();
    });

    it("it names twenty ids of a table and counts the rest; another word than the two is refused", async () => {
      const users = Array.from({ length: 23 }, () => user());
      expect(await refuse({ user: users })).toMatchObject({ ok: true });
      const r = await refuse({ user: users.map((u) => ({ ...u, name: "B" })) });
      expect(r).toEqual({ ok: false, error: expect.stringContaining(`"${users[19]!.id}" and 3 more. `) });
      expect(JSON.stringify(r)).not.toContain(String(users[20]!.id));
      expect(await stub.importAuthTables({ tables: { user: [user()] }, existing: "refused" as never })).toEqual({ ok: false, error: 'existing must be "skip" or "refuse"' });
    });
  });
});
