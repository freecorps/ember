/**
 * What an import checks about its rows. Of those skipped, since their id is there: which look like another row
 * (`maybeAnother`, #1145), and with `existing: "refuse"`, before it writes any, which are not the row there (`refusedIds`, #1184). Of its `member` rows, before it writes any (#611): `one-member.ts` refuses the second row of a
 * person in an organization, and here is which rows those are. Not in that file: a config file reaches it (`defineAuth`),
 * and `adapter.ts` must stay out of its imports (test/node/config-entry.test.ts).
 */
import type { DBAdapter } from "@better-auth/core/db/adapter";
import type { BetterAuthOptions } from "better-auth";
import { ALL_ROWS } from "./adapter.ts";
import type { ColumnSpec } from "./ddl.ts";

type Row = Record<string, unknown>;
type Reads = Pick<DBAdapter<BetterAuthOptions>, "findOne" | "findMany">;
const list = (ids: string[]) => ids.map((x) => JSON.stringify(x)).join(", ");
/** Pairs, or ids of a model, that a refusal names; the rest are counted. */
const NAMED = 20;
const named = (ids: Record<string, string[]>) =>
  Object.entries(ids).map(([model, of]) => `${model} ${list(of.slice(0, NAMED))}${of.length > NAMED ? ` and ${of.length - NAMED} more` : ""}`).join("; ");

/**
 * Why these `member` rows cannot be imported as they are, or null: two of them, or one and a row there already, make the
 * same person a member of the same organization twice. A row whose id is there is not written, so it is no second one.
 * Read before anything is written, from the Auth shard of each organization: past the commit a refusal comes too late.
 */
export async function doubledMembers(db: Reads, rows: readonly Row[]): Promise<string | null> {
  const orgs = new Map<string, { organizationId: string; users: Map<string, { userId: string; ids: Set<string> }> }>();
  for (const r of rows) {
    const [o, u] = [r.organizationId as string, r.userId as string];
    if (o == null || u == null) continue; // refused by its column
    const org = orgs.get(String(o)) ?? { organizationId: o, users: new Map() };
    orgs.set(String(o), org);
    const user = org.users.get(String(u)) ?? { userId: u, ids: new Set() };
    org.users.set(String(u), user);
    user.ids.add(String(r.id));
  }
  const said: string[] = [];
  for (const [o, { organizationId, users }] of orgs) {
    const there = await db.findMany<Row>({ model: "member", where: [{ field: "organizationId", value: organizationId }, { field: "userId", operator: "in", value: [...users.values()].map((u) => u.userId) }], limit: ALL_ROWS });
    for (const [u, { ids }] of users) {
      const stored = there.filter((r) => String(r.userId) === u).map((r) => String(r.id));
      let fresh = [...ids].filter((id) => !stored.includes(id));
      if (!fresh.length || fresh.length + stored.length < 2) continue;
      // An id there as somebody else's row is skipped too.
      const found = await Promise.all(fresh.map((id) => db.findOne({ model: "member", where: [{ field: "id", value: id }] })));
      fresh = fresh.filter((_, i) => !found[i]);
      if (!fresh.length || fresh.length + stored.length < 2) continue;
      said.push(`user ${JSON.stringify(u)} in organization ${JSON.stringify(o)}: ${list(fresh)}${stored.length ? ` (stored already: ${list(stored)})` : ""}`);
    }
  }
  if (!said.length) return null;
  return `these member rows would make somebody a member of an organization twice, so nothing was imported. ${said.slice(0, NAMED).join("; ")}${said.length > NAMED ? `; and ${said.length - NAMED} more` : ""}. Keep one row for each, the one with the role the person should have, and import again`;
}

/** What tells a row of a model from another one, besides when it was made. */
const KEYS: Record<string, readonly string[]> = {
  user: ["email"],
  account: ["providerId", "accountId"],
  session: ["token"],
  organization: ["slug"],
  member: ["organizationId", "userId"],
};
const instant = (v: unknown) => (typeof v === "string" || typeof v === "number" || v instanceof Date ? new Date(v).getTime() : NaN);

/**
 * Whether the row `there` looks like another than the imported `row` of the same id (#1145): not known to
 * be made at the same time, and with other keys. After a restore an integer id can have gone to somebody who signed up since. Only a hint, never a reason to
 * stop: a script that writes the present time on each run, for a person who changed their email since, looks the same.
 */
export function maybeAnother(model: string, row: Row, there: Row): boolean {
  const times = [instant(row.createdAt), instant(there.createdAt)] as const;
  if (times[0] === times[1]) return false;
  return (KEYS[model] ?? []).some((k) => row[k] != null && there[k] != null && String(row[k]).toLowerCase() !== String(there[k]).toLowerCase());
}

/** What the log says of them, and of the rows that the import has for them (`dependents`). */
export const maybeTakenLine = (taken: Record<string, string[]>, dependents: Record<string, string[]>) =>
  `ember: auth: an import skipped rows whose id is there already, on a row with other keys that is not known to be made at the same time: ${named(taken)}. ` +
  `Each may be the same one with, say, a changed email, or somebody else who got the id after a restore: then the imported rows that name it are theirs now${Object.keys(dependents).length ? `: ${named(dependents)}` : ""}`;

const kindOf = (c: ColumnSpec) => (c.kind === "date" || c.kind === "boolean" || c.kind === "number" || c.kind === "json" ? c.kind : c.kind?.endsWith("[]") ? "list" : "text");

/**
 * A row as the import hands it to the adapter: dates as `Date`, 0/1 as booleans, and what is no text as text where the
 * column holds text. SQLite would store the number 12345 there as `12345.0`, which no sign-in finds.
 */
export function rowToWrite(columns: readonly ColumnSpec[], row: Row): Row {
  const out: Row = { ...row };
  for (const c of columns) {
    const [v, kind] = [out[c.field], kindOf(c)];
    if (kind === "date" && (typeof v === "string" || typeof v === "number" || typeof v === "bigint")) out[c.field] = new Date(typeof v === "bigint" ? Number(v) : v);
    else if (kind === "boolean" && typeof v === "number") out[c.field] = v !== 0;
    else if ((kind === "text" || kind === "json") && c.sqlType === "TEXT" && (typeof v === "number" || typeof v === "bigint" || typeof v === "boolean")) out[c.field] = String(v);
  }
  return out;
}

/** The column of an id or a text whose number JavaScript cannot hold exactly: it was another one in the source. */
export const inexact = (columns: readonly ColumnSpec[], row: Row): string | undefined =>
  columns.find((c) => {
    const v = row[c.field];
    return kindOf(c) === "text" && typeof v === "number" && (Number.isInteger(v) ? !Number.isSafeInteger(v) : !Number.isFinite(v));
  })?.field;

const same = (a: unknown, b: unknown) => plain(a) === plain(b);
const plain = (v: unknown) => (v == null ? null : v instanceof Date ? v.getTime() : typeof v === "object" ? JSON.stringify(v) : String(v));

/**
 * `existing: "refuse"` (#1184): why these rows cannot be imported, or null. Each whose id is there has to be the same row, in
 * every column that the import gives: a call made again because its answer was lost finds its own. Compared as they are read
 * back (`stored`: `storedForm`), since many a value is stored in another form than it is given. Read before anything is
 * written, in the transaction that writes. The refusal has models and ids alone, none of the values.
 */
export async function refusedIds(db: Pick<Reads, "findOne">, stored: (model: string, row: Row) => Promise<Row>, tables: ReadonlyMap<string, readonly Row[]>): Promise<string | null> {
  const others: Record<string, string[]> = {};
  for (const [model, rows] of tables) {
    const given = new Map<string, Row>();
    for (const row of rows) {
      const id = String(row.id);
      const before = given.get(id);
      const there = before ? await stored(model, before) : await db.findOne<Row>({ model, where: [{ field: "id", value: row.id as string }] });
      if (!there) given.set(id, row);
      else if (Object.entries(await stored(model, row)).some(([k, v]) => !same(v, there[k]))) (others[model] ??= []).push(id);
    }
  }
  if (!Object.keys(others).length) return null;
  return `these ids are there already on a row with other values (or twice in the call), so nothing was imported, as existing: "refuse" asks: ${named(others)}. Somebody else may have the id, or the row changed since it was imported. Look at each: leave out the ones that are the same, and give the others another id, in the rows that name them too`;
}
