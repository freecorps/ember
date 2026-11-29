/**
 * The server side of the vault (`e2eeComponent` `vault.*`, docs/design/e2ee.md §6.1): the `user_vaults` rows of the
 * user directory's shard (`global:main` with `directoryMode: "replicated"`, `e2ee_dir:<userId>` with `"sharded"`; the
 * table itself is never replicated). Only the signed-in user reads or writes their own slots. The server checks the
 * FORMAT of each slot (`parseVaultSlot`: the body names the same user, slot id and kind as the row) and a few rules
 * that keep an honest server's vault usable; it cannot check, and never needs, anything cryptographic:
 * - a vault's first write includes a Recovery Key slot (mandatory at creation), and the last Recovery Key slot is
 *   never removed (rotate it by adding the new one first);
 * - at most `VAULT_LIMITS.slotsPerUser` slots of at most `VAULT_LIMITS.slotBytes`; an existing slot id is replaced
 *   only with `replace: true` and the same kind; a slot id matches `VAULT_SLOT_ID`.
 * A batch is checked WHOLE before any row is written: a refusal leaves the vault as it was.
 * Internal: `component.ts` registers these handlers.
 */
import { parseVaultSlot, VAULT_LIMITS, VAULT_SLOT_ID, VAULT_SLOT_KINDS } from "./custody/vault.ts";

type Row = Record<string, unknown> & { _id: string };
interface Range {
  eq(field: string, value: unknown): Range;
}
interface Db {
  query(table: string): { withIndex(name: string, f: (q: Range) => Range): { collect(): Row[] } };
  insert(table: string, doc: Record<string, unknown>): string;
  replace(id: string, doc: Record<string, unknown>): void;
  delete(id: string): void;
}
type Ctx = { db: unknown; auth: { getUserIdentity(): { subject: string } | null }; now: number };
type Errors = { forbidden(reason: string): Error; badRequest(what: string): Error; conflict(what: string): Error };

export type VaultSlotInput = { slot: string; kind: string; data: Uint8Array };
export type VaultSlotOut = { slot: string; kind: string; data: Uint8Array; updatedAt: number };

const TABLE = "user_vaults";

function rowsOf(ctx: Ctx, userId: string): Row[] {
  return (ctx.db as Db)
    .query(TABLE)
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .collect();
}

function requireSelf(ctx: Ctx, userId: string, err: Errors): void {
  const me = ctx.auth.getUserIdentity();
  if (!me || me.subject !== userId) throw err.forbidden("identity");
}

export function vaultSlots(ctx: Ctx, userId: string, err: Errors): VaultSlotOut[] {
  requireSelf(ctx, userId, err);
  return rowsOf(ctx, userId).map((r) => ({ slot: r.slot as string, kind: r.kind as string, data: r.data as Uint8Array, updatedAt: r.updatedAt as number }));
}

export function putVaultSlots(ctx: Ctx, userId: string, slots: readonly VaultSlotInput[], replace: boolean, err: Errors): number {
  requireSelf(ctx, userId, err);
  if (slots.length === 0 || slots.length > VAULT_LIMITS.slotsPerUser) throw err.badRequest("slots");
  const seen = new Set<string>();
  for (const s of slots) {
    if (typeof s.slot !== "string" || !VAULT_SLOT_ID.test(s.slot)) throw err.badRequest("slot");
    if (!(VAULT_SLOT_KINDS as readonly string[]).includes(s.kind) || !(s.data instanceof Uint8Array) || s.data.length > VAULT_LIMITS.slotBytes) throw err.badRequest("slot");
    if (seen.has(s.slot)) throw err.badRequest("slot");
    seen.add(s.slot);
    let p;
    try {
      p = parseVaultSlot(s.data);
    } catch {
      throw err.badRequest("slot");
    }
    if (p.userId !== userId || p.slot !== s.slot || p.kind !== s.kind) throw err.badRequest("slot");
  }
  const db = ctx.db as Db;
  const existing = new Map(rowsOf(ctx, userId).map((r) => [r.slot as string, r]));
  if (existing.size === 0 && !slots.some((s) => s.kind === "recovery-key")) throw err.badRequest("recovery");
  let added = 0;
  for (const s of slots) if (!existing.has(s.slot)) added++;
  if (existing.size + added > VAULT_LIMITS.slotsPerUser) throw err.badRequest("slots");
  // Every refusal first, then the writes: never a half-written batch.
  for (const s of slots) {
    const row = existing.get(s.slot);
    if (row && !replace) throw err.conflict("slot");
    if (row && row.kind !== s.kind) throw err.badRequest("kind");
  }
  for (const s of slots) {
    const row = existing.get(s.slot);
    const doc = { userId, slot: s.slot, kind: s.kind, data: s.data, updatedAt: ctx.now };
    if (!row) db.insert(TABLE, doc);
    else db.replace(row._id, doc);
  }
  return existing.size + added;
}

export function removeVaultSlots(ctx: Ctx, userId: string, slotIds: readonly string[], err: Errors): number {
  requireSelf(ctx, userId, err);
  const rows = rowsOf(ctx, userId);
  const drop = new Set(slotIds);
  const left = rows.filter((r) => !drop.has(r.slot as string));
  if (rows.some((r) => r.kind === "recovery-key") && !left.some((r) => r.kind === "recovery-key")) throw err.badRequest("recovery");
  let n = 0;
  for (const r of rows)
    if (drop.has(r.slot as string)) {
      (ctx.db as Db).delete(r._id);
      n++;
    }
  return n;
}
