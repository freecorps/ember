// Auth commands on the app shard (#235, docs/design/auth-commands.md §4.2, §4.3, §5, §6.1): the Shard alarm's sender.
// Pure SQL over the shard's driver (no Cloudflare API): `shard.ts` runs it around the RPC.
//
// - **Rows**: `ctx.authCommands` writes them to `_ember_auth_commands` in the mutation's transaction (server
//   `auth-commands.ts`), one FIFO per (this shard, Auth shard) pair, in `seq` order.
// - **Resolve** (N > 1): a command by a directory key has no target until the alarm computes its directory shard D(key)
//   (`cmdResolveKeys`). Every such row is resolved before any pair is read, so no pair ever skips one of its rows.
// - **Send**: the alarm sends a pair's first `batch` rows (32, or 1 MiB of them) as one `applyCommands(source, rows)` call, one call per
//   pair at a time. A call past its timeout (10 s) is a failed call: its rows are sent again and the Auth shard
//   answers them from `seen` (§5).
// - **Record** (`cmdRecord`): the answer, one result per command up to the first `retry`, in ONE transaction. A result
//   (`ok` true or false) deletes its row and schedules its `onComplete`; the first `retry` backs that row off (its own
//   `attempts`/`next_at`) and keeps it and the rows behind it: the FIFO holds. D's `redirect` moves its row to the
//   holder's pair with the binding's `bid`; the holder's `notHeld` moves it back to D with the `bid` that failed, one
//   more attempt of the command. A moved row keeps its id, its issuance time and its backoff, and goes last in its pair.
// - **Backoff and report**: a failed call backs the pair off (1 s, doubling, capped at 5 minutes); a pair is never
//   parked. A pair whose head has failed for 10 minutes is reported (`stuckAuthCommands`).

import { authIdBucket, type SqlDriver } from "@freecorps/ember-server";

type Sql = Pick<SqlDriver, "exec">;

/** Commands per call (§4.3). */
export const AUTH_COMMANDS_BATCH = 32;
/** The `where` and `data` bytes of one call, at most (a call carries one row whatever its size): far below the RPC's 32 MiB. */
export const AUTH_COMMANDS_BATCH_BYTES = 1024 * 1024;
/** A call not answered within this is a failed call (§4.3). */
export const AUTH_COMMANDS_TIMEOUT_MS = 10_000;
export const AUTH_COMMANDS_BACKOFF_BASE_MS = 1000;
export const AUTH_COMMANDS_BACKOFF_MAX_MS = 5 * 60_000;
/** A pair whose head has failed this long is reported (§4.3). */
export const AUTH_COMMANDS_STUCK_MS = 10 * 60_000;

/** One command as the Auth shard receives it (`applyCommands`, §4.3, §4.4). */
export interface AuthCommandSend {
  id: string;
  model: string;
  op: string;
  where: unknown[];
  data: Record<string, unknown>;
  /** The issuance time (§5.2): every target refuses a command older than the cutoff that it has no `seen` entry for. */
  createdAt: number;
  /** Since when it waits for a user nobody is creating here (§4.2's create-then-reference wait). */
  retrySince?: number;
  /** N > 1: the directory key the command names its row by (§4.2 rule 3), so its target is the key's directory shard. */
  key?: { kind: string; key: string };
  /** The binding a redirect named: the target is that key's holder, and applies only under it (§4.3). */
  bid?: string;
  /** The binding a holder no longer had: D resolves the key again (§4.3's compare-and-set). */
  notHeld?: string;
}

/**
 * The Auth shard's answer for one command (§4.3): a result, `retry` (transient: the batch stops there), or, for a
 * command by a directory key at N > 1, where it goes next: D's `redirect` to the key's holder, or that holder's
 * `notHeld`, naming the `bid` it was sent.
 */
export type AuthCommandAnswer =
  | { id: string; ok: true; result?: unknown }
  | { id: string; ok: false; error: { code: string; message: string } }
  | { id: string; retry: string; /** §4.2: the user it names, which its home has no trace of. */ unknownUser?: string }
  | { id: string; redirect: { holder: number; bid: string } }
  | { id: string; notHeld: string };

/** A row of `_ember_auth_commands`, read for a send. */
export interface CmdRow {
  seq: number;
  id: string;
  target: number;
  model: string;
  op: string;
  where: string;
  data: string;
  onComplete: string | null;
  createdAt: number;
  attempts: number;
  nextAt: number;
  retrySince: number | null;
  keyKind: string | null;
  key: string | null;
  bid: string | null;
  notHeld: string | null;
}

/** The backoff's row in `_ember_auth_cmd_pairs` of the keys the alarm cannot resolve (no pair is −1). */
export const CMD_KEYS_PAIR = -1;

/** Whether the command tables exist (the first command a shard writes creates them). */
export function cmdTablesExist(sql: Sql): boolean {
  return sql.exec(`SELECT 1 AS x FROM pragma_table_info('_ember_auth_commands') LIMIT 1`).rows.length > 0;
}

/**
 * Each pair: its head and when it is due, the later of its head's own backoff and the pair's call backoff. Read after
 * every commit that wrote a command, so it looks up each pair's first row through the `(target, seq)` index and never
 * scans the rows behind it: a constant number of reads per pair, however many commands wait.
 */
export function cmdPairs(sql: Sql): Array<{ target: number; head: string; dueAt: number }> {
  return sql
    .exec(
      `WITH RECURSIVE h(target) AS (` +
        `SELECT (SELECT "target" FROM "_ember_auth_commands" WHERE "target" IS NOT NULL ORDER BY "target" LIMIT 1) ` +
        `UNION ALL SELECT (SELECT c."target" FROM "_ember_auth_commands" c WHERE c."target" > h.target ORDER BY c."target" LIMIT 1) FROM h WHERE h.target IS NOT NULL) ` +
        `SELECT h.target AS target, c."id" AS head, MAX(c."next_at", COALESCE(p."next_at", 0)) AS due FROM h ` +
        `CROSS JOIN "_ember_auth_commands" c ON c."seq" = (SELECT f."seq" FROM "_ember_auth_commands" f WHERE f."target" = h.target ORDER BY f."seq" LIMIT 1) ` +
        `LEFT JOIN "_ember_auth_cmd_pairs" p ON p."target" = h.target WHERE h.target IS NOT NULL`,
    )
    .rows.map((r) => ({ target: Number(r.target), head: String(r.head), dueAt: Number(r.due) }));
}

/** When the rows waiting for D(key) are due (null: none waits). */
export function cmdKeysAt(sql: Sql): number | null {
  if (!sql.exec(`SELECT 1 AS x FROM "_ember_auth_commands" WHERE "target" IS NULL LIMIT 1`).rows.length) return null;
  return Number(sql.exec(`SELECT "next_at" FROM "_ember_auth_cmd_pairs" WHERE "target" = ?`, CMD_KEYS_PAIR).rows[0]?.next_at ?? 0);
}

/**
 * §4.2 rule 3: gives every row waiting for its directory shard its target, `resolve`'s, in a transaction per page.
 * Until no such row is left (a mutation may add one while `resolve` runs): the caller then reads its batches in the same
 * turn, so a pair is never sent past a row of its own that had no target yet.
 */
export async function cmdResolveKeys(sql: Sql & Pick<SqlDriver, "transaction">, shards: number, resolve: (kind: string, key: string) => Promise<number>): Promise<void> {
  for (let resolved = false; ; resolved = true) {
    const rows = sql.exec(`SELECT "seq", "key_kind", "key" FROM "_ember_auth_commands" WHERE "target" IS NULL ORDER BY "seq" LIMIT 256`).rows;
    if (!rows.length) {
      if (resolved) sql.exec(`DELETE FROM "_ember_auth_cmd_pairs" WHERE "target" = ?`, CMD_KEYS_PAIR);
      return;
    }
    const targets = await Promise.all(rows.map((r) => resolve(String(r.key_kind), String(r.key))));
    const bad = targets.find((t) => !isShard(t, shards));
    if (bad !== undefined) throw new Error(`the directory shard of a key is ${bad}, not one of ${shards} Auth shards`);
    sql.transaction(() => rows.forEach((r, i) => sql.exec(`UPDATE "_ember_auth_commands" SET "target" = ? WHERE "seq" = ?`, targets[i]!, Number(r.seq))));
  }
}
const isShard = (k: unknown, shards: number): k is number => Number.isInteger(k) && (k as number) >= 0 && (k as number) < shards;

/**
 * The earliest pair due (null: no command waits). While a key waits for its directory shard, that comes first: nothing
 * is sent until it is resolved.
 */
export function cmdNextAt(sql: Sql): number | null {
  const keys = cmdKeysAt(sql);
  if (keys !== null) return keys;
  let at: number | null = null;
  for (const p of cmdPairs(sql)) if (at === null || p.dueAt < at) at = p.dueAt;
  return at;
}

/** A pair's first rows, in `seq` order: at most `limit`, and as many as hold `maxBytes` of `where` and `data` (at least one). */
export function cmdBatch(sql: Sql, target: number, limit: number, maxBytes = AUTH_COMMANDS_BATCH_BYTES): CmdRow[] {
  let bytes = 0;
  const rows = sql
    .exec(
      `SELECT "seq", "id", "target", "model", "op", "where", "data", "on_complete", "created_at", "attempts", "next_at", "retry_since", "key_kind", "key", "bid", "not_held", LENGTH(CAST("where" AS BLOB)) + LENGTH(CAST("data" AS BLOB)) AS bytes FROM "_ember_auth_commands" WHERE "target" = ? ORDER BY "seq" LIMIT ?`,
      target,
      limit,
    )
    .rows;
  const cut = rows.findIndex((r) => (bytes += Number(r.bytes)) > maxBytes);
  return rows
    .slice(0, cut < 0 ? rows.length : Math.max(cut, 1))
    .map((r) => ({
      seq: Number(r.seq),
      id: String(r.id),
      target: Number(r.target),
      model: String(r.model),
      op: String(r.op),
      where: String(r.where),
      data: String(r.data),
      onComplete: r.on_complete === null || r.on_complete === undefined ? null : String(r.on_complete),
      createdAt: Number(r.created_at),
      attempts: Number(r.attempts),
      nextAt: Number(r.next_at),
      retrySince: r.retry_since === null || r.retry_since === undefined ? null : Number(r.retry_since),
      keyKind: text(r.key_kind),
      key: text(r.key),
      bid: text(r.bid),
      notHeld: text(r.not_held),
    }));
}
const text = (x: unknown): string | null => (x === null || x === undefined ? null : String(x));

/** A row as `applyCommands` takes it. */
export function cmdSend(r: CmdRow): AuthCommandSend {
  return {
    id: r.id,
    model: r.model,
    op: r.op,
    where: JSON.parse(r.where) as unknown[],
    data: JSON.parse(r.data) as Record<string, unknown>,
    createdAt: r.createdAt,
    ...(r.retrySince !== null ? { retrySince: r.retrySince } : {}),
    ...(r.keyKind !== null && r.key !== null ? { key: { kind: r.keyKind, key: r.key } } : {}),
    ...(r.bid !== null ? { bid: r.bid } : {}),
    ...(r.notHeld !== null ? { notHeld: r.notHeld } : {}),
  };
}

/** Whether `a` is an answer `applyCommands` may give (an older or broken Auth DO answers something else). */
function isAnswer(a: unknown): a is AuthCommandAnswer {
  if (!a || typeof a !== "object") return false;
  const x = a as Record<string, unknown>;
  if (typeof x.id !== "string") return false;
  if (typeof x.retry === "string") return x.unknownUser === undefined || typeof x.unknownUser === "string";
  if (typeof x.notHeld === "string") return true;
  if (x.redirect !== undefined) return !!x.redirect && typeof (x.redirect as { bid?: unknown }).bid === "string" && (x.redirect as { bid: string }).bid !== "";
  if (x.ok === true) return true;
  const e = x.error as Record<string, unknown> | undefined;
  return x.ok === false && !!e && typeof e.code === "string" && typeof e.message === "string";
}

/**
 * The answer is one result per command, in order, up to the first `retry` included, and nothing past it. Anything
 * else (more answers than rows, an id out of order, a malformed one) is refused whole: the call is a failed call and
 * the rows are sent again, so nothing is recorded from an answer the alarm cannot match row by row. A `redirect` only
 * answers a row by key sent to D, naming another of the `shards` Auth shards; a `notHeld` only a row sent under a `bid`,
 * naming that `bid`.
 */
export function cmdCheckAnswer(sent: ReadonlyArray<Pick<CmdRow, "id" | "key" | "bid" | "target">>, answers: unknown, shards = 1): string | null {
  if (!Array.isArray(answers) || (sent.length > 0 && answers.length === 0)) return "applyCommands answered no result";
  if (answers.length > sent.length) return `applyCommands answered ${answers.length} results for ${sent.length} commands`;
  for (let i = 0; i < answers.length; i++) {
    const a: unknown = answers[i];
    if (!isAnswer(a)) return `applyCommands answered a malformed result at ${i}`;
    if (a.id !== sent[i]!.id) return `applyCommands answered ${a.id} where ${sent[i]!.id} was sent`;
    if ("retry" in a && i !== answers.length - 1) return "applyCommands answered past a retry";
    const row = sent[i]!;
    if ("redirect" in a && (row.key === null || row.bid !== null || !isShard(a.redirect.holder, shards) || a.redirect.holder === row.target)) {
      return `applyCommands redirected ${a.id} to ${String(a.redirect.holder)}, not another holder of a key it was sent`;
    }
    if ("notHeld" in a && (row.bid === null || a.notHeld !== row.bid)) return `applyCommands answered notHeld for ${a.id} under a binding it was not sent`;
  }
  return null;
}

/** What recording an answer does besides its own rows (the shard's). */
export interface CmdRecordHost {
  /** The number of Auth shards. */
  shards: number;
  backoff(attempts: number): number;
  /** Schedules the row's `onComplete` with the result, in this transaction (a `_jobs` row due now). */
  onComplete(fn: string, args: { id: string; ok: boolean; result?: unknown; error?: { code: string; message: string } }): void;
  /** A failure with no `onComplete` (§6.1): logged as `AuthCommandFailed`, and counted. */
  failed(row: CmdRow, error: { code: string; message: string }): void;
}

/**
 * §4.3: the row goes to another pair, behind its rows (a new `seq`), as the same command: its id, issuance time and
 * `retry_since` stay. `target` null: back to D, resolved again (D(key) is a function of the key).
 */
function cmdMove(sql: Sql, row: CmdRow, to: { target: number | null; bid: string | null; notHeld: string | null; attempts: number; nextAt: number }): void {
  sql.exec(`DELETE FROM "_ember_auth_commands" WHERE "seq" = ?`, row.seq);
  sql.exec(
    `INSERT INTO "_ember_auth_commands" ("id", "target", "key_kind", "key", "model", "op", "where", "data", "on_complete", "created_at", "attempts", "next_at", "retry_since", "bid", "not_held") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    row.id, to.target, row.keyKind, row.key, row.model, row.op, row.where, row.data, row.onComplete, row.createdAt, to.attempts, to.nextAt, row.retrySince, to.bid, to.notHeld,
  );
}

/**
 * Whether a command of this shard creating the user `id`, issued before the row `seq`, is still unanswered (§4.2). One
 * behind it (`opts.key` names a row id before its create) does not count: it may be waiting for that very row's pair.
 */
const cmdCreatesUser = (sql: Sql, id: string, shards: number, seq: number): boolean =>
  sql.exec(`SELECT 1 AS x FROM "_ember_auth_commands" WHERE "target" = ? AND "seq" < ? AND "model" = 'user' AND "op" = 'create' AND json_extract("data", '$.id') = ? LIMIT 1`, authIdBucket(id) % shards, seq, id).rows.length > 0;

/**
 * Records a checked answer (`cmdCheckAnswer`) in the caller's transaction (§4.3): the results delete their rows and
 * schedule their `onComplete`; a `redirect` or a `notHeld` moves its row to another pair; the first `retry` backs its
 * row off and holds the pair. Answers how many rows it ended.
 */
export function cmdRecord(sql: Sql, target: number, sent: readonly CmdRow[], answers: readonly AuthCommandAnswer[], now: number, host: CmdRecordHost): number {
  let ended = 0;
  for (let i = 0; i < answers.length; i++) {
    const a = answers[i]!;
    const row = sent[i]!;
    if ("retry" in a) {
      // A transient failure (§4.4 step 3): the command's own attempt, backed off with its row; its pair waits for it.
      const attempts = row.attempts + 1;
      // §4.2: the wait for a user no home knows starts at the first answer that says so, never at another failure, and
      // not while this shard's own earlier command creating the user is unanswered: held by an outage, a backoff or its pair's
      // head for however long, that create still comes.
      const since = a.unknownUser === undefined ? row.retrySince : cmdCreatesUser(sql, a.unknownUser, host.shards, row.seq) ? null : (row.retrySince ?? now);
      sql.exec(`UPDATE "_ember_auth_commands" SET "attempts" = ?, "next_at" = ?, "retry_since" = ? WHERE "seq" = ?`, attempts, now + host.backoff(attempts), since, row.seq);
      if (i > 0) sql.exec(`DELETE FROM "_ember_auth_cmd_pairs" WHERE "target" = ?`, target);
      // The head is failing since its first retry (the report's `since`); the call itself answered, so the pair's
      // call backoff is over.
      sql.exec(
        `INSERT INTO "_ember_auth_cmd_pairs" ("target", "attempts", "next_at", "failing_since", "error") VALUES (?, 0, 0, ?, ?) ` +
          `ON CONFLICT ("target") DO UPDATE SET "attempts" = 0, "next_at" = 0, "failing_since" = COALESCE("failing_since", excluded."failing_since"), "error" = excluded."error"`,
        target,
        now,
        `retry: ${a.retry}`.slice(0, 500),
      );
      return ended;
    }
    if ("redirect" in a) {
      // Not an attempt: the holder is tried as soon as its pair is.
      cmdMove(sql, row, { target: a.redirect.holder, bid: a.redirect.bid, notHeld: null, attempts: row.attempts, nextAt: row.nextAt });
      continue;
    }
    if ("notHeld" in a) {
      // The command's own attempt, as a `retry` is: going back and forth is paced by the command's backoff, not per hop.
      const attempts = row.attempts + 1;
      cmdMove(sql, row, { target: null, bid: null, notHeld: a.notHeld, attempts, nextAt: now + host.backoff(attempts) });
      continue;
    }
    // A result: the row goes and its onComplete is scheduled, in this one transaction (§5.4: recorded once).
    sql.exec(`DELETE FROM "_ember_auth_commands" WHERE "seq" = ?`, row.seq);
    ended++;
    const args = a.ok ? { id: a.id, ok: true, ...(a.result === undefined ? {} : { result: a.result }) } : { id: a.id, ok: false, error: { code: a.error.code, message: a.error.message } };
    if (row.onComplete) host.onComplete(row.onComplete, args);
    else if (!a.ok) host.failed(row, a.error);
  }
  // Every command sent answered (no retry): the pair is healthy again.
  sql.exec(`DELETE FROM "_ember_auth_cmd_pairs" WHERE "target" = ?`, target);
  return ended;
}

/** §4.3: the wait after a failed call or a `retry`: 1 s, doubling, capped at 5 minutes. */
export const cmdBackoff = (attempts: number, base = AUTH_COMMANDS_BACKOFF_BASE_MS, max = AUTH_COMMANDS_BACKOFF_MAX_MS): number => Math.min(base * 2 ** Math.max(0, attempts - 1), max);

/** §6.1: the log line of a command that failed and has no `onComplete`. */
export const cmdFailedLine = (row: CmdRow, e: { code: string; message: string }): string =>
  `ember: AuthCommandFailed: ${e.code}: ${e.message} (command ${row.id}, authCommands.${row.model}.${row.op}, no onComplete)`;

/** What sends a pair's rows (the shard's, or a test's). */
export interface CmdSendHost extends CmdRecordHost {
  batch?: number;
  /** Default `AUTH_COMMANDS_TIMEOUT_MS`. `Infinity`: no timer (a test with fake ones). */
  timeoutMs?: number;
  /** `applyCommands(source, rows)` of Auth shard `target`. What it throws is why the call failed. */
  apply(target: number, rows: AuthCommandSend[]): Promise<unknown>;
}

/**
 * §4.3: one pair's call. Its first rows go to the Auth shard as one `applyCommands(source, rows)`; the answer is recorded in
 * one transaction (`cmdRecord`). A call that throws, times out or answers what the rows cannot be matched with is a failed
 * call: nothing is recorded, the pair backs off, and the same rows go again (the Auth shard answers the ones it applied from
 * `seen`, §5). An answer that comes after the timeout is dropped.
 */
export async function cmdSendPair(sql: Sql & Pick<SqlDriver, "transaction">, target: number, host: CmdSendHost): Promise<void> {
  const rows = cmdBatch(sql, target, host.batch ?? AUTH_COMMANDS_BATCH);
  if (!rows.length) return;
  const timeoutMs = host.timeoutMs ?? AUTH_COMMANDS_TIMEOUT_MS;
  let answers: unknown;
  let failure: string | null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const call = host.apply(target, rows.map(cmdSend));
    // The call may still answer after the timeout: dropped, never unhandled.
    call.catch(() => {});
    const late = new Promise<never>((_, reject) => {
      if (timeoutMs !== Infinity) timer = setTimeout(() => reject(new Error(`applyCommands: no answer within ${timeoutMs} ms`)), timeoutMs);
    });
    answers = await Promise.race([call, late]);
    failure = cmdCheckAnswer(rows, answers, host.shards);
  } catch (e) {
    failure = e instanceof Error ? e.message : String(e);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (failure !== null) {
    const why = failure;
    sql.transaction(() => cmdCallFailed(sql, target, why, Date.now(), host.backoff));
    return;
  }
  sql.transaction(() => cmdRecord(sql, target, rows, answers as AuthCommandAnswer[], Date.now(), host));
}

/** A failed call (an error, a timeout, an answer refused): the pair backs off; its head is failing since the first. */
export function cmdCallFailed(sql: Sql, target: number, error: string, now: number, backoff: (attempts: number) => number): number {
  const prev = sql.exec(`SELECT "attempts" FROM "_ember_auth_cmd_pairs" WHERE "target" = ?`, target).rows[0];
  const attempts = Number(prev?.attempts ?? 0) + 1;
  sql.exec(
    `INSERT INTO "_ember_auth_cmd_pairs" ("target", "attempts", "next_at", "failing_since", "error") VALUES (?, ?, ?, ?, ?) ` +
      `ON CONFLICT ("target") DO UPDATE SET "attempts" = excluded."attempts", "next_at" = excluded."next_at", "failing_since" = COALESCE("failing_since", excluded."failing_since"), "error" = excluded."error"`,
    target,
    attempts,
    now + backoff(attempts),
    now,
    error.slice(0, 500),
  );
  return attempts;
}

/**
 * `stuckAuthCommands` (§4.3): each pair whose head has failed for `stuckMs` or more; `CMD_KEYS_PAIR` as the target of
 * the commands whose directory shard cannot be computed.
 */
export function cmdStuck(sql: Sql, now: number, stuckMs = AUTH_COMMANDS_STUCK_MS): Array<{ target: number; since: number; head: string; error: string | null }> {
  const heads = new Map(cmdPairs(sql).map((p) => [p.target, p.head] as const));
  const waiting = sql.exec(`SELECT "id" FROM "_ember_auth_commands" WHERE "target" IS NULL ORDER BY "seq" LIMIT 1`).rows[0];
  if (waiting) heads.set(CMD_KEYS_PAIR, String(waiting.id));
  const out: Array<{ target: number; since: number; head: string; error: string | null }> = [];
  for (const r of sql.exec(`SELECT "target", "failing_since", "error" FROM "_ember_auth_cmd_pairs" WHERE "failing_since" IS NOT NULL AND "failing_since" <= ? ORDER BY "target"`, now - stuckMs).rows) {
    const head = heads.get(Number(r.target));
    // A pair with no command left is not stuck (its row goes with its next healthy call).
    if (head === undefined) continue;
    out.push({ target: Number(r.target), since: Number(r.failing_since), head, error: r.error === null || r.error === undefined ? null : String(r.error) });
  }
  return out;
}

/** Commands waiting, for the status page. */
export function cmdPending(sql: Sql): number {
  return Number(sql.exec(`SELECT COUNT(*) AS n FROM "_ember_auth_commands"`).rows[0]?.n ?? 0);
}
