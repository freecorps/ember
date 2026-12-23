/**
 * An organization's people by command (#585): what Better Auth's organization endpoints look up before they write, and no
 * unique index holds (1.7.28, `plugins/organization/routes/crud-invites.mjs`, `crud-members.mjs`). A second `member` row
 * for a user lists them twice, and `remove-member` takes one row and leaves the other; a second open invitation to an
 * address makes the same two rows once both are accepted, since accepting looks for no member.
 *
 * Looked up in the write's own transaction, on the Auth shard that holds the organization and so all of its rows; nothing
 * else runs on it meanwhile.
 */
import type { DBAdapter, DBTransactionAdapter, Where } from "@better-auth/core/db/adapter";
import type { BetterAuthOptions } from "better-auth";
import { ALL_ROWS } from "./adapter.ts";
import { Permanent } from "./command-authority.ts";

type Db = DBAdapter<BetterAuthOptions> | DBTransactionAdapter<BetterAuthOptions>;
type Row = Record<string, unknown>;

/** The fields that say which row another one would repeat. */
const SAME: Record<string, readonly string[]> = { member: ["organizationId", "userId"], invitation: ["organizationId", "email"] };
/** An invitation that can still be accepted (`status` has the plugin's default when a create leaves it out). */
const open = (r: Row, now: number) => (r.status ?? "pending") === "pending" && new Date(r.expiresAt as string | number | Date).getTime() > now;

/**
 * Refuses a write that leaves `next` beside another row of the same member, or of an open invitation to the same address.
 * `before`: the row an update changes. One that changes none of these fields is never refused, whatever was there already.
 */
export async function onlyOne(db: Db, model: string, next: Row, now: number, before?: Row): Promise<void> {
  const fields = SAME[model];
  if (!fields || fields.some((f) => typeof next[f] !== "string")) return;
  const invitation = model === "invitation";
  if (invitation && !open(next, now)) return;
  if (before && fields.every((f) => before[f] === next[f]) && (!invitation || open(before, now))) return;
  const where: Where[] = fields.map((f) => ({ field: f, value: next[f] as string }));
  const others = (await db.findMany<Row>({ model, where, limit: ALL_ROWS })).filter((r) => r.id !== before?.id && (!invitation || open(r, now)));
  if (others.length) throw new Permanent("Conflict", invitation ? "the address already has an open invitation to the organization" : "the user is already a member of the organization");
}
