/**
 * What an import checks about its rows. Of those skipped, since their id is there: which look like another row
 * (`maybeAnother`, #1145). Of its `member` rows, before it writes any (#611): `one-member.ts` refuses the second row of a
 * person in an organization, and here is which rows those are. Not in that file: a config file reaches it (`defineAuth`),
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

/** What the log says of them. */
export const maybeTakenLine = (taken: Record<string, string[]>) =>
  `ember: auth: an import skipped rows whose id is there already, on a row with other keys that is not known to be made at the same time: ${Object.entries(taken)
    .map(([model, ids]) => `${model} ${list(ids.slice(0, NAMED))}${ids.length > NAMED ? ` and ${ids.length - NAMED} more` : ""}`)
    .join("; ")}. Each may be the same one with, say, a changed email, or somebody else who got the id after a restore: then the imported rows that name it are theirs now`;
