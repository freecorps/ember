/**
 * What an import checks about its `member` rows before it writes any (#611): `one-member.ts` refuses the second row of a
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
