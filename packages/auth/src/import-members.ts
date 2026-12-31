/**
 * What an import checks about its rows: that a row whose id is there already is that row (`isAnother`, #1145), and about its
 * `member` rows before it writes any (#611): `one-member.ts` refuses the second row of a person in an organization, and here
 * is which rows those are. Not in that file: a config file reaches it (`defineAuth`),
 * and `adapter.ts` must stay out of its imports (test/node/config-entry.test.ts).
 */
import type { DBAdapter } from "@better-auth/core/db/adapter";
import type { BetterAuthOptions } from "better-auth";
import { ALL_ROWS } from "./adapter.ts";

type Row = Record<string, unknown>;
type Reads = Pick<DBAdapter<BetterAuthOptions>, "findOne" | "findMany">;
const list = (ids: string[]) => ids.map((x) => JSON.stringify(x)).join(", ");
/** Pairs a refusal names; the rest are counted. */
const NAMED = 20;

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
      // An id there as somebody else's row is refused by itself (`isAnother`).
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
const instant = (v: unknown) => (v === null || v === undefined ? NaN : new Date(v as string | number | Date).getTime());

/**
 * Whether the row `there` is another than the imported `row` of the same id (#1145): made at another time, and with other
 * keys. After a restore an integer id can have gone to somebody who signed up since. Skipped as if it were there already,
 * the imported user would be left out in silence, and their accounts and memberships would become the other one's. One of
 * the two is enough to be the same row: a user can change their email, and an import can leave `createdAt` out.
 */
export function isAnother(model: string, row: Row, there: Row): boolean {
  const times = [instant(row.createdAt), instant(there.createdAt)] as const;
  const timed = !times.some(Number.isNaN);
  if (timed && times[0] === times[1]) return false;
  const keys = (KEYS[model] ?? []).filter((k) => row[k] != null && there[k] != null);
  if (!keys.length) return timed;
  return keys.some((k) => String(row[k]).toLowerCase() !== String(there[k]).toLowerCase());
}

/** The refusal of an import that has such rows. */
export const anotherThere = (model: string, ids: string[]) =>
  `the ${model} ids ${list(ids.slice(0, NAMED))}${ids.length > NAMED ? ` and ${ids.length - NAMED} more` : ""} belong to other rows here (made at another time, with other keys), so nothing was imported: skipped, what names them in the import would become those rows'. Give the imported rows other ids, in the rows that name them too, and import again`;
