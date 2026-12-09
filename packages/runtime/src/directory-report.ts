// A shard's reports to its bucket (#218 slice 7a′1, docs/design/catalog.md §7.1, CR8, DD13, EE6, EE7, EE13, EE14,
// EE18, FF1, FF2): the shard's side of the protocol, pure logic over its meta. Each rule below is one guard of
// sub-model G (test/directory-model/g.ts), which seeds a bug per guard.
//
// - Rule 1: the shard keeps `(dir_report_epoch, dir_report_seq)`; `seq` is a counter, persisted + 1 before each send
//   (`take`), never a clock reading, so no `(epoch, seq)` is sent twice and a clock rollback changes nothing.
// - Rule 2: while `restorePrepare` holds its reservation (`reserved`), nothing is sent (no report, no report on a
//   registration), adopted or re-sent; an answer that arrives meanwhile changes nothing but the flag an applied newer
//   answer clears.
// - Rule 2a: every restored shard owes a fence (`dir_refence`, set by `restoreFinish`), retried with the gate's backoff
//   until a call succeeds; its answer is handled like a refusal and clears the debt only outside a reservation (II2).
// - Rule 3: a refusal is adopted only when its pair is above the shard's own (EE7), which sets the flag and re-sends at
//   once; a refusal keeps the flag (EE6).
// - Rule 4: every event that sets `dir_report_due` stores `dir_report_due_from` = the current pair in the same write, and
//   only an applied answer whose echoed pair is above it clears the flag (FF1).

import type { DirReportAnswer } from "./directory.ts";

/** A report's order (§7.1 rule 1). */
export interface ReportPair {
  epoch: number;
  seq: number;
}

/** Lexicographic `(epoch, seq)` order: whether `a` is strictly above `b`. */
export const above = (a: ReportPair, b: ReportPair): boolean => a.epoch > b.epoch || (a.epoch === b.epoch && a.seq > b.seq);

/** The meta keys of the protocol: persisted, so an eviction or a crash keeps the counter, the flag and the debt. */
export const REPORT_META = {
  epoch: "dir_report_epoch",
  seq: "dir_report_seq",
  due: "dir_report_due",
  from: "dir_report_due_from",
  /** When the due report may be sent (a migration's jittered time, a retry's). */
  at: "dir_report_at",
  /** The size the last applied report carried, and when the size tick last set the flag (§7.1: once a day). */
  size: "dir_report_size",
  sizeAt: "dir_report_size_at",
  /** Rule 2a's debt (the restore's nonce) and its backoff (the gate's schedule, §5). */
  refence: "dir_refence",
  backoff: "dir_refence_backoff",
  until: "dir_refence_until",
} as const;

/** A report is due once after each schema migration, at `migrated_at + hash(name) mod` this (§7.1, F11). */
export const REPORT_SPREAD_MS = 3_600_000;
/** A report that failed (not shed) is sent again after this. */
export const REPORT_RETRY_MS = 5 * 60_000;
/** The size tick (§7.1): a report when the size doubled or quartered since the last one, floor 1 MiB, once a day. */
export const REPORT_SIZE_FLOOR = 1 << 20;
export const REPORT_SIZE_EVERY_MS = 86_400_000;
/** Rule 2a's retry: the gate's backoff (§5), 1 s doubling to 60 s, lengthened by up to 50% jitter. */
export const REFENCE_BACKOFF_MIN_MS = 1_000;
export const REFENCE_BACKOFF_MAX_MS = 60_000;
/** Rule 2a's retry after a refusal that will not end by itself (a `DirectoryMismatch`, review A m1). */
export const REFENCE_REFUSED_MS = 3_600_000;

export interface ReportHost {
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  deleteMeta(k: string): void;
  transaction(fn: () => void): void;
  /** `restorePrepare` holds its reservation (rule 2). */
  reserved(): boolean;
}

/** What an answer asks of the shard: send again now (an adoption), register with the report (`unknown`), or nothing. */
export type ReportOutcome = "resend" | "register" | "cleared" | "kept";

const pairText = (p: ReportPair) => `${p.epoch}:${p.seq}`;
function pairOf(v: string | null): ReportPair | null {
  const m = v === null ? null : /^(\d+):(\d+)$/.exec(v);
  return m ? { epoch: Number(m[1]), seq: Number(m[2]) } : null;
}

export class ShardReports {
  constructor(private readonly host: ReportHost) {}

  /** The shard's persisted pair (0, 0 before it learned one). */
  pair(): ReportPair {
    return { epoch: Number(this.host.getMeta(REPORT_META.epoch) ?? "0"), seq: Number(this.host.getMeta(REPORT_META.seq) ?? "0") };
  }

  /** When the due report may be sent; null when none is due. */
  dueAt(): number | null {
    if (this.host.getMeta(REPORT_META.due) === null) return null;
    return Number(this.host.getMeta(REPORT_META.at) ?? "0");
  }

  /** `dir_report_due_from` (rule 4); null when the flag is clear. */
  dueFrom(): ReportPair | null {
    return this.host.getMeta(REPORT_META.due) === null ? null : (pairOf(this.host.getMeta(REPORT_META.from)) ?? { epoch: 0, seq: 0 });
  }

  /**
   * Sets the flag (rule 4): `dir_report_due_from` = the current pair, in one meta write; sendable from `at` (or sooner).
   * `also`: further writes of the same event, in the same transaction.
   */
  markDue(at: number, also?: () => void): void {
    const cur = this.dueAt();
    const from = pairText(this.pair());
    this.host.transaction(() => {
      this.host.setMeta(REPORT_META.due, "1");
      this.host.setMeta(REPORT_META.from, from);
      this.host.setMeta(REPORT_META.at, String(cur === null ? at : Math.min(cur, at)));
      also?.();
    });
  }

  /** A failed or shed send: the flag stays (EE6), sent again from `at`. */
  retryAt(at: number): void {
    if (this.dueAt() !== null) this.host.setMeta(REPORT_META.at, String(at));
  }

  /**
   * The next pair to send, its `seq` persisted before the send (rule 1); null while reserved (rule 2) or when nothing
   * is due.
   */
  take(): ReportPair | null {
    if (this.host.reserved() || this.dueAt() === null) return null;
    const p = this.pair();
    const next = { epoch: p.epoch, seq: p.seq + 1 };
    this.host.setMeta(REPORT_META.seq, String(next.seq));
    return next;
  }

  /**
   * An answer to a report the shard sent (from `dirReport`, or carried by a registration). `size`: the size that report
   * carried, remembered by the answer that clears the flag (the size tick compares with it).
   */
  answer(a: DirReportAnswer, now: number, size: number): ReportOutcome {
    // Rule 2: a reserved shard registers nothing again from an answer (its registration would carry no report, and the
    // flag stays for the alarm once the reservation ends).
    if ("unknown" in a) return this.host.reserved() ? "kept" : "register";
    if (a.applied) {
      const from = this.dueFrom();
      // FF1: only an answer for a report produced after the flag was set clears it.
      if (from === null || !above(a, from)) return "kept";
      this.host.transaction(() => {
        this.host.deleteMeta(REPORT_META.due);
        this.host.deleteMeta(REPORT_META.from);
        this.host.deleteMeta(REPORT_META.at);
        this.host.setMeta(REPORT_META.size, String(size));
      });
      return "cleared";
    }
    // EE14: a reserved shard adopts nothing; EE7: a refusal not above the shard's own pair changes nothing (EE6: the flag stays).
    if (this.host.reserved() || !above(a, this.pair())) return "kept";
    this.adopt(a, now);
    return "resend";
  }

  /** Rule 3: the refusal's (or the fence's) pair, with the flag set from it, in one meta write. */
  private adopt(a: ReportPair, now: number): void {
    this.host.transaction(() => {
      this.host.setMeta(REPORT_META.epoch, String(a.epoch));
      this.host.setMeta(REPORT_META.seq, String(a.seq));
      this.host.setMeta(REPORT_META.due, "1");
      this.host.setMeta(REPORT_META.from, pairText(a));
      this.host.setMeta(REPORT_META.at, String(now));
    });
  }

  /**
   * The hourly tick's size check (§7.1): the flag when the size doubled or quartered since the last applied report
   * (both floored at 1 MiB), at most once a day. True when it set the flag.
   */
  sizeTick(size: number, now: number): boolean {
    const last = this.host.getMeta(REPORT_META.sizeAt);
    if (last !== null && now - Number(last) < REPORT_SIZE_EVERY_MS) return false;
    const was = Math.max(Number(this.host.getMeta(REPORT_META.size) ?? "0"), REPORT_SIZE_FLOOR);
    const is = Math.max(size, REPORT_SIZE_FLOOR);
    if (is < 2 * was && is > was / 4) return false;
    // The day's mark with the flag, in one transaction: a crash between them cannot fire the tick twice in a day.
    this.markDue(now, () => this.host.setMeta(REPORT_META.sizeAt, String(now)));
    return true;
  }

  // ---------------------------------------------------------------- rule 2a: the post-restore fence

  /** `restoreFinish`, inside the transaction that records `applied`: the restored shard owes a fence. */
  owe(nonce: string): void {
    this.host.setMeta(REPORT_META.refence, nonce);
    this.host.deleteMeta(REPORT_META.backoff);
    this.host.deleteMeta(REPORT_META.until);
  }

  /** When the owed fence may be sent (null: none owed). */
  refenceAt(): number | null {
    if (this.host.getMeta(REPORT_META.refence) === null) return null;
    return Number(this.host.getMeta(REPORT_META.until) ?? "0");
  }

  /**
   * A failed fence: the gate's schedule (1 s doubling to 60 s, lengthened by up to 50% jitter), persisted; `lasting`
   * (a refusal that will not end by itself): an hour, so an idle restored shard does not wake every minute.
   */
  refenceFailed(now: number, random: number, lasting = false): number {
    const prev = Number(this.host.getMeta(REPORT_META.backoff) ?? "0");
    const backoff = lasting ? REFENCE_REFUSED_MS : prev > 0 ? Math.min(prev * 2, REFENCE_BACKOFF_MAX_MS) : REFENCE_BACKOFF_MIN_MS;
    const until = now + Math.ceil(backoff * (1 + random / 2));
    this.host.transaction(() => {
      this.host.setMeta(REPORT_META.backoff, String(backoff));
      this.host.setMeta(REPORT_META.until, String(until));
    });
    return until;
  }

  /**
   * The fence's answer `(new epoch, 0)`, adopted when above the shard's pair (rule 3's test). It always is in practice:
   * the bucket is the only issuer of epochs and a fence raises the row's above any pair it answered before. The debt is
   * paid by the fence's success, adopted or not (an answer not above means the shard already holds a newer epoch, so its
   * reports are fenced), but only outside a reservation (II2: an answer reaching a later `restorePrepare`'s reservation
   * changes nothing and the alarm retries once it ends). True when the shard adopted it (a report is then due at once).
   */
  fenced(a: ReportPair, now: number): boolean {
    if (this.host.reserved()) return false;
    const adopt = above(a, this.pair());
    this.host.transaction(() => {
      if (adopt) this.adopt(a, now);
      this.host.deleteMeta(REPORT_META.refence);
      this.host.deleteMeta(REPORT_META.backoff);
      this.host.deleteMeta(REPORT_META.until);
    });
    return adopt;
  }
}
