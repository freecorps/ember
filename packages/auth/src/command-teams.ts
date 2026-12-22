/**
 * A team's memberships by command (#235, docs/design/auth-commands.md §7.2): what Better Auth's organization plugin keeps
 * beside the `teamMember` row, which a raw write would leave wrong (1.7.28, `plugins/organization/adapter.mjs`):
 * - **`teamMember.membershipKey`**, the hash of the pair (team, user), unique: it is what makes a user's second row in a
 *   team impossible, and what the plugin looks a membership up by first. A row is created with it; it is never moved to
 *   another team or user (`commands.ts` refuses that for every source), which would leave the old pair's key on it;
 * - **`team.memberCount`**, the seats `maximumMembersPerTeam` is checked against. The plugin itself only raises it to the
 *   rows there are, so a delete that left it alone would leave a full team full for ever.
 */
import { createHash } from "@better-auth/utils/hash";
import { base64Url } from "@better-auth/utils/base64";
import type { DBAdapter, DBTransactionAdapter, Where } from "@better-auth/core/db/adapter";
import type { BetterAuthOptions } from "better-auth";
import { ALL_ROWS } from "./adapter.ts";
import { Permanent } from "./command-authority.ts";

type Db = DBAdapter<BetterAuthOptions> | DBTransactionAdapter<BetterAuthOptions>;
type Row = Record<string, unknown>;

/** `computeTeamMembershipKey` of the plugin, which does not export it (a test compares the two). */
export async function membershipKey(teamId: unknown, userId: unknown): Promise<string> {
  const digest = await createHash("SHA-256").digest(new TextEncoder().encode(JSON.stringify([teamId, userId])));
  return base64Url.encode(new Uint8Array(digest), { padding: false });
}

/** The create of a `teamMember` row, as the hooks left it: with its key, and never the pair's second row. */
export async function createTeamMember(db: Db, data: Row): Promise<Row> {
  const { teamId, userId } = data;
  if (typeof teamId !== "string" || typeof userId !== "string") throw new Permanent("ValidationError", "a teamMember row names its team and its user");
  // By the pair too: a row written before this key was (or by the app's own SQL) has none.
  const pair: Where[] = [{ field: "teamId", value: teamId }, { field: "userId", value: userId }];
  if (await db.findOne({ model: "teamMember", where: pair })) throw new Permanent("Conflict", "the user is already in the team");
  const row: Row = await db.create({ model: "teamMember", data: { ...data, membershipKey: await membershipKey(teamId, userId) }, forceAllowId: true });
  await countSeats(db, [teamId]);
  return row;
}

/** The teams of the rows a delete is about to take. */
export async function teamsOf(db: Db, where: Where[]): Promise<unknown[]> {
  const rows = await db.findMany<{ teamId: unknown }>({ model: "teamMember", where, limit: ALL_ROWS });
  return [...new Set(rows.map((r) => r.teamId))];
}

/** Sets each team's `memberCount` to the rows it has, in the write's own transaction. */
export async function countSeats(db: Db, teams: readonly unknown[]): Promise<void> {
  for (const id of teams) {
    if (typeof id !== "string") continue;
    const memberCount = await db.count({ model: "teamMember", where: [{ field: "teamId", value: id }] });
    await db.incrementOne({ model: "team", where: [{ field: "id", value: id }, { field: "memberCount", operator: "ne", value: memberCount }], increment: {}, set: { memberCount } });
  }
}
