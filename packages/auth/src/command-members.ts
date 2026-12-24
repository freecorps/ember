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
import { ALREADY_A_MEMBER } from "./one-member.ts";

type Db = DBAdapter<BetterAuthOptions> | DBTransactionAdapter<BetterAuthOptions>;
type Row = Record<string, unknown>;

/** The fields that say which row another one would repeat. */
const SAME: Record<string, readonly string[]> = { member: ["organizationId", "userId"], invitation: ["organizationId", "email"] };
/** An invitation that can still be accepted (`status` has the plugin's default when a create leaves it out). */
const open = (r: Row, now: number) => (r.status ?? "pending") === "pending" && new Date(r.expiresAt as string | number | Date).getTime() > now;

/** `row` as a command writes it, after the hooks: an invitation's address in lower case. */
export const asStored = (model: string, row: Row): Row => (model === "invitation" && typeof row.email === "string" ? { ...row, email: row.email.toLowerCase() } : row);

/**
 * A command's or a read's clause on an invitation's address. One that names whole addresses means both spellings, the
 * lower case and the capitals it is given: `eq` and `in` find the rows of either, `ne` and `not_in` spare them (a
 * `deleteMany` of everyone but one address must not take its row, which a command wrote in lower case). `lower` checks a
 * value and answers it in lower case. Any other operator is as given: a `deleteMany` by a part of an address never takes
 * more rows for it. A list and not a match without case, because at
 * N > 1 the router answers a read by the address alone from an exact clause only.
 */
export function addressWhere(c: Where, lower: (x: unknown) => unknown): Where {
  const given = Array.isArray(c.value) ? (c.value as unknown[]) : [c.value];
  const lowered = given.map(lower);
  const op = c.operator ?? "eq";
  const not = op === "ne" || op === "not_in";
  if (op !== "eq" && op !== "in" && !not) return c;
  const all = [...new Set([...given, ...lowered])] as string[];
  return all.length === 1 && !Array.isArray(c.value) ? { ...c, value: all[0]! } : { ...c, operator: not ? "not_in" : "in", value: all };
}

/**
 * The one row an `update`, a `delete` or a `findOne` takes: the first that matches, but of invitations the open one, when
 * there is one. An address may have closed and expired ones beside it (an expired one keeps the status `pending`), and a
 * cancel that took one of those would leave the open one to be accepted.
 */
export async function oneRow<T extends Row>(db: Db, q: { model: string; where: Where[]; select?: string[] }, now: number): Promise<T | null> {
  const first = await db.findOne<T>(q);
  if (!first || q.model !== "invitation" || open(first, now)) return first;
  return (await db.findMany<T>({ ...q, limit: ALL_ROWS })).find((r) => open(r, now)) ?? first;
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
  if (others.length) throw new Permanent("Conflict", invitation ? "the address already has an open invitation to the organization" : ALREADY_A_MEMBER.message);
}
