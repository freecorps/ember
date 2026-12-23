/**
 * An organization's people by command (#585): what Better Auth's organization endpoints look up before they write, and no
 * unique index holds (1.7.28, `plugins/organization/routes/crud-invites.mjs`, `crud-members.mjs`). A second `member` row
 * for a user lists them twice, and `remove-member` takes one row and leaves the other; a second open invitation to an
 * address makes the same two rows once both are accepted, since accepting looks for no member.
 *
 * Looked up in the write's own transaction, on the Auth shard that holds the organization and so all of its rows; nothing
 * else runs on it meanwhile.
 *
 * An invitation's address is written in lower case, as Better Auth does. A row can still hold capitals (written by an app's
 * hook, by an import, or by a command before this): it is found by the address as it is stored, and it counts as the same
 * address here.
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

/** `row` as a command writes it, after the hooks: an invitation's address in lower case. */
export const asStored = (model: string, row: Row): Row => (model === "invitation" && typeof row.email === "string" ? { ...row, email: row.email.toLowerCase() } : row);

/**
 * A command's or a read's clause on an invitation's address, for rows in lower case and rows with the capitals it names.
 * `lower` checks a value and answers it in lower case. A list and not a match without case, because at N > 1 the router
 * answers a read by the address alone from an exact clause only.
 */
export function addressWhere(c: Where, lower: (x: unknown) => unknown): Where {
  const op = c.operator ?? "eq";
  if (op === "contains" || op === "starts_with" || op === "ends_with") return { ...c, value: lower(c.value) as string, mode: "insensitive" };
  if (op !== "eq" && op !== "in" && op !== "ne" && op !== "not_in") return { ...c, value: lower(c.value) as string };
  const all = [...new Set((Array.isArray(c.value) ? (c.value as unknown[]) : [c.value]).flatMap((x) => [x, lower(x)]))];
  if (all.length === 1 && !Array.isArray(c.value)) return { ...c, value: all[0] as string };
  return { ...c, operator: op === "eq" || op === "in" ? "in" : "not_in", value: all as string[] };
}

/**
 * Refuses a write that leaves `written` beside another row of the same member, or of an open invitation to the same address.
 * `before`: the row an update changes. One that changes none of these fields is never refused, whatever was there already.
 */
export async function onlyOne(db: Db, model: string, written: Row, now: number, before?: Row): Promise<void> {
  const next = asStored(model, written);
  const fields = SAME[model];
  if (!fields || fields.some((f) => typeof next[f] !== "string")) return;
  const invitation = model === "invitation";
  if (invitation && !open(next, now)) return;
  if (before) {
    const was = asStored(model, before);
    if (fields.every((f) => was[f] === next[f]) && (!invitation || open(before, now))) return;
  }
  // Without case (SQLite's `LOWER`: A to Z).
  const where: Where[] = fields.map((f) => ({ field: f, value: next[f] as string, ...(f === "email" ? { mode: "insensitive" as const } : {}) }));
  const others = (await db.findMany<Row>({ model, where, limit: ALL_ROWS })).filter((r) => r.id !== before?.id && (!invitation || open(r, now)));
  if (others.length) throw new Permanent("Conflict", invitation ? "the address already has an open invitation to the organization" : "the user is already a member of the organization");
}
