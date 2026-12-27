/**
 * Whoever stops being a member of an organization no longer has it active. Better Auth (1.7.28) clears it only on the
 * session of the person who leaves by themselves: somebody removed by another, by a command, or with the organization keeps
 * `activeOrganizationId`, and every later token kept the claim `org`.
 *
 * Held by the delete itself, so every path has it. At N = 1 the members and the sessions are in one database. At N > 1 a
 * person's sessions are on their home, which hears of each delete already (`mDel`, `shards/mirror.ts`): there the trigger is
 * on the mirror's rows, and no message is new. The update is one like any other: the refresh feed ends what was minted from
 * the session, and an app that listens to session events hears of it.
 *
 * It is no proof of membership: a request that makes an organization active at that same moment may have looked before the
 * delete, and a token lives until it expires.
 */
import type { BetterAuthOptions } from "better-auth";
import { tableSpecs } from "./ddl.ts";
import { MEMBERSHIPS } from "./shards/mirror.ts";

const NAME = "_ember_active_org";
const q = (ident: string) => `"${ident.replaceAll('"', '""')}"`;

/**
 * In the unit that makes the table it is on: `migrate()` at N = 1, the directory's DDL with the mirror's tables at N > 1.
 * Only the drop for an app without organizations.
 */
export function activeOrgDDL(options: BetterAuthOptions, sharded: boolean): string[] {
  const specs = tableSpecs(options);
  const [session, member] = ["session", "member"].map((key) => specs.find((t) => t.key === key));
  const col = (t: typeof session, field: string) => t?.columns.find((c) => c.field === field)?.name;
  const drop = `DROP TRIGGER IF EXISTS "${NAME}"`;
  const [user, active, team] = [col(session, "userId"), col(session, "activeOrganizationId"), col(session, "activeTeamId")];
  const [mUser, mOrg] = [col(member, "userId"), col(member, "organizationId")];
  if (!session || !member || !user || !active || !mUser || !mOrg) return [drop];
  const clear = (u: string, o: string, unless = "") =>
    `UPDATE ${q(session.name)} SET ${[active, ...(team ? [team] : [])].map((c) => `${q(c)} = NULL`).join(", ")} WHERE ${q(user)} = OLD.${q(u)} AND ${q(active)} = OLD.${q(o)}${unless};`;
  if (sharded) return [drop, `CREATE TRIGGER "${NAME}" AFTER DELETE ON "${MEMBERSHIPS}" BEGIN ${clear("userId", "orgId")} END`];
  // Two rows of one person in one organization, from before #611: the other one still makes them a member.
  const still = ` AND NOT EXISTS (SELECT 1 FROM ${q(member.name)} WHERE ${q(mUser)} = OLD.${q(mUser)} AND +${q(mOrg)} = OLD.${q(mOrg)})`;
  return [drop, `CREATE TRIGGER "${NAME}" AFTER DELETE ON ${q(member.name)} BEGIN ${clear(mUser, mOrg, still)} END`];
}
