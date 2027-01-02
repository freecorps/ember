/**
 * The reservation protocol on one Auth shard (docs/design/auth-sharding.md §5.2, §4.2–§4.3, #217 c2): the request's
 * reservations before Better Auth's transaction, the co-located path and the grant check in the adapter's writes,
 * fence-and-cancel at the end of the request, D's RPCs, and the alarm that drains the per-pair queues, runs D's check
 * and the daily audit. Installed only on Auth shards (the `testShards` flag with N > 1).
 *
 * No cross-shard call runs inside a transaction (D-c4): a reserve is sent before Better Auth runs, the adapter's
 * writes only read the grant the request already holds, and the confirm, cancel and release travel in the queues.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { tryGetCurrentAuthEndpointContext } from "@better-auth/core/context";
import type { BetterAuthOptions } from "better-auth";
import { APIError } from "better-auth/api";
import type { SqlLike, TableSpec } from "../ddl.ts";
import { notRoutable, place, type PlaceKey } from "../routing.ts";
import {
  activeElsewhere, answerQuery, bind, boundTo, colocate, dirAnswer, dirApply, dirDue, dirEntry, dirNextCheck, dirReserve, directoryPruneDue, dirSample, dispute, fence,
  keyOf, keySpecsOf, ownerOf, pruneDirectory, recordGrant, TOMBSTONE_MS, type QueryAnswer, type ReserveAnswer, type ReserveMsg,
} from "./directory.ts";
import { drainQueues, enqueue, nextQueueDue, QUEUE_TABLE, queuedTargets, receive, stuckQueues, type QueuedMsg, type QueueMsg } from "./queues.ts";
import { applySsoSet, createSsoIndex, SSO_SET, type SsoIndexSeed } from "./sso-domains.ts";

/** D-c14, §15 row 7: HTTP 503 with `Retry-After: 1`. */
export const AUTH_BUSY = "AUTH_BUSY";
/**
 * Combined per-request AsyncLocalStorage frame for the router (#250): holds the active router's `RequestState`
 * alongside its `onBusy` sink so `inRequest` enters one ALS scope instead of two, while preserving nested cross-shard
 * calls in Node tests via `prev`.
 */
export interface RequestFrame<S = unknown> {
  owner: symbol;
  state: S;
  onBusy?: ((e: APIError) => void) | undefined;
  prev?: RequestFrame | undefined;
}
export const requestFrame = new AsyncLocalStorage<RequestFrame>();
/** AUTH_BUSY, recorded in the request it is built in (`requestFrame`), so a library that swallows it still fails the request. */
export const authBusy = (message: string): APIError => {
  const e = new APIError("SERVICE_UNAVAILABLE", { code: AUTH_BUSY, message }, { "Retry-After": "1" });
  requestFrame.getStore()?.onBusy?.(e);
  return e;
};

/**
 * #235 (auth-commands.md §6.2): a key a command would set is another row's, for good: D's entry for it is active. Never an
 * `APIError`, so a hook's own conflicting write stays that hook's failure, as at N = 1. A pending entry is AUTH_BUSY.
 */
export class KeyTaken extends Error {
  constructor(
    readonly kind: string,
    key: string,
    /** Refused here, by this shard's own entry (it is D), without the retries a reserve sent to D gets (`KEY_RETRY_MS`). */
    readonly untried = false,
  ) {
    super(`the ${kind} ${key} is another row's`);
  }
}

/** The RPCs one Auth shard serves to the others (§12: counted per operation like every Auth RPC). */
export interface DirectoryRpc {
  reserve(m: ReserveMsg): Promise<ReserveAnswer>;
  queryKey(m: { kind: string; key: string; r: string }): Promise<QueryAnswer>;
  deliver(m: { source: number; batch: QueuedMsg[] }): Promise<number>;
}

/** What the Auth DO (or a test harness) gives the directory. */
export interface DirectoryHost {
  /** Test seam: a seeded bug of the SSO domain index (`sso-domains.ts`). */
  ssoSeeded?: SsoIndexSeed | undefined;
  n: number;
  self: number;
  placeKey(): Promise<PlaceKey>;
  sql: SqlLike;
  /**
   * A transaction over synchronous SQL (`transactionSync` in the DO). A harness may answer a promise: it then holds the
   * shard's other transactions off meanwhile, as the DO's input gate does.
   */
  tx<R>(fn: () => R): R | Promise<R>;
  now(): number;
  stub(shard: number): DirectoryRpc;
  specs: readonly TableSpec[];
  /** Asks for the alarm at `at` (or earlier, if one is set earlier). */
  arm(at: number): Promise<void>;
  /**
   * The re-run (#217 c3b, §4.2): inside a transaction, a key written without the request's grant is recorded as a need
   * (the router's `needReservation`) and the answer is the signal to throw; null outside a transaction. Absent: refused.
   */
  need?(kind: string, key: string, owner: string): Error | null;
  /** Whether a transaction of this shard is open in this context: no reserve or query is sent inside one (D-c4). */
  inTransaction?(): boolean;
  /**
   * The other kinds the shard's queues carry (#217 c5a1: `refs.ts`'s `userDeleted` and `refDel`), applied in the
   * delivery's transaction; false for a kind it does not know either (the pair then waits, c2-19).
   */
  apply?(msg: QueueMsg): boolean;
  /**
   * Their retention, in the alarm's transaction with the directory's; whether it has work now (absent: it is asked to
   * prune at every alarm); and when it next has (null: none).
   */
  prune?(now: number): void;
  pruneDue?(now: number): boolean;
  nextPrune?(): number | null;
  /**
   * The pairs to send at once when a request ends, each with the last row to see acknowledged, given the queue's
   * sequence ranges its own statements appended (#217 c5b1: the membership mirror's changes, `mirror.ts`), after its
   * writes committed and the alarm is armed for them.
   */
  flushTargets?(own: ReadonlyArray<readonly [number, number]>): Map<number, number>;
  /** Tests only (the `testShards` flag's `deadline`): a promise that ends a flush instead of its budget. */
  flushDeadline?(): Promise<unknown> | undefined;
  /** Tests only (the same flag): a promise that ends a reserve's wait for its directory shard instead of its 2 s. */
  reserveDeadline?(): Promise<unknown> | undefined;
  /** Tests only: the reserve's retry waits (§5.2 step 5), real `setTimeout` sleeps by default. */
  sleep?(ms: number): Promise<void>;
  /** Test seam (#404): `userDeleted` left out of the flush (`flush-skip-deleted`), or of a served write's (`flush-served-k`). */
  flushSeeded?: "flush-skip-deleted" | "flush-served-k" | undefined;
}

/** §4.2: a remote call has a 2 s deadline. §5.2 step 5: two retries with a new id, after 200 and 800 ms. */
const DEADLINE_MS = 2000;
/** §5.2 step 5: the waits before a refused reserve is sent again, while D asks the key's holder. */
export const KEY_RETRY_MS: readonly number[] = [200, 800];
const AUDIT_EVERY_MS = 86_400_000;
const AUDIT_SAMPLE = 16;
const AUDIT_META = "dir_audit_at";
/** Reserves in flight per request: an import of many rows does not queue them all at its directory shards at once. */
const RESERVE_CONCURRENCY = 16;
/**
 * D's check (§5.2 step 7) per alarm: pages of due entries, oldest first; the homes asked in parallel (at most this
 * many at once), each home's entries one at a time until one fails, and a failed home skipped for the rest of the
 * round. Every due entry of a reachable home is asked within a bounded number of rounds, whatever the down shards
 * hold: the fairness both models assume for D's check (review A-3).
 */
const CHECK_PAGE = 32;
const CHECK_PAGES = 8;
const CHECK_HOMES = 8;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** `p`, or a rejection after `ms` (or when a test's deadline, a promise, settles). */
export function within<T>(p: Promise<T>, ms: number | Promise<unknown>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = () => new Error(typeof ms === "number" ? `no answer within ${ms} ms` : "no answer before the test's deadline");
  const t = typeof ms === "number" ? new Promise<never>((_, reject) => (timer = setTimeout(() => reject(late()), ms))) : ms.then(() => Promise.reject(late()), () => Promise.reject(late()));
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}
/** A request id: 128 random bits, drawn in memory outside any transaction, never reused (§5.1). */
export const newRequestId = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
const kk = (kind: string, key: string) => `${kind}\u0000${key}`;

const CONFLICTS: Record<string, readonly [APIError["status"], string, string]> = {
  email: ["UNPROCESSABLE_ENTITY", "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL", "User already exists. Use another email."],
  username: ["UNPROCESSABLE_ENTITY", "USERNAME_IS_ALREADY_TAKEN", "Username is already taken. Please try another."],
  phone: ["BAD_REQUEST", "PHONE_NUMBER_EXIST", "Phone number already exists"],
  slug: ["BAD_REQUEST", "ORGANIZATION_ALREADY_EXISTS", "Organization already exists"],
  account: ["UNPROCESSABLE_ENTITY", "ACCOUNT_ALREADY_LINKED_TO_DIFFERENT_USER", "Account already linked to a different user"],
};

/**
 * The keys a route names in its body, reserved before Better Auth runs (§4.2 "pre-reservation"): normalized as Better
 * Auth stores them. Only routes whose rows the executing shard commits: a key pre-reserved here and written by another
 * shard would conflict with this shard's own pending entry (§4.2, RB3-3). Sign-up, the admin's create-user and
 * organization create since c2; with the re-run (#217 c3b) a username set by `/update-user`, on the session's own home.
 * Not the keys of flows that may only read them: a pre-reserved key's lookups are answered by this shard (#217 c3a-3),
 * so `/phone-number/verify` would miss a user homed elsewhere that it should sign in, and a `/change-email` that only
 * sends a link would miss the email's holder. Any other key a request writes is reserved by the re-run, from its need.
 */
export function bodyKeys(route: string, body: unknown, usernameNormalization?: false | ((u: string) => string)): Array<{ kind: string; key: string }> {
  if (typeof body !== "object" || body === null) return [];
  const b = body as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  const out: Array<{ kind: string; key: string }> = [];
  if (route === "/sign-up/email" || route === "/admin/create-user") {
    const email = str(b.email);
    if (email) out.push({ kind: "email", key: email.toLowerCase() });
  }
  const username = route === "/sign-up/email" || route === "/update-user" ? str(b.username) : undefined;
  if (username) out.push({ kind: "username", key: usernameNormalization === false ? username : usernameNormalization ? usernameNormalization(username) : username.toLowerCase() });
  const slug = route === "/organization/create" ? str(b.slug) : undefined;
  if (slug) out.push({ kind: "slug", key: slug });
  return out;
}

interface Scope {
  /** Every request id sent to D, granted or not: the end of the request fences and cancels the unused ones. */
  sent: Map<string, { kind: string; key: string; dir: number }> | null;
  /** The outcome per key: a grant (with its id), a conflict, a stale answer, or no answer. */
  got: Map<string, { answer: ReserveAnswer | "unavailable"; r?: string }> | null;
  /** Co-located conflicts with another home's active entry: disputed once the request's transaction is over. */
  disputes: Array<[string, string]> | null;
  /** The keys a reserve was started for (a key listed twice is reserved once). */
  pending: Set<string> | null;
  /** The queue's sequence before the request's first write that could enqueue; null while no such write ran. */
  queued: number | null;
  /**
   * Whether its end flushes the mirror's pairs (#217 c5b1): a request's own scope all of them; one a write served for
   * shard k opens, the pair to k only, within half the deadline (k is up, and a third home's 2 s would spend k's); an
   * Auth command's (#235) the users it deleted, within what `deletes` answers then (ms).
   */
  flush: boolean | number | { deletes: () => number };
  /** The queue's sequence ranges `(after, upTo]` its own statements appended (`own`): what its flush sends. */
  own: Array<[number, number]> | null;
  /** #235: an Auth command's scope: a conflict is a result only when the key's entry is active (`KeyTaken`). */
  command: boolean;
}

export type Directory = ReturnType<typeof createDirectory>;

export function createDirectory(h: DirectoryHost) {
  const { sql, self } = h;
  const keys = keySpecsOf(h.specs);
  /** #217 c5b4 (D-99): the SSO domain index, written with its provider rows here (`prepareWrite`). */
  const sso = createSsoIndex({ sql, n: h.n, self, specs: h.specs, now: h.now, seeded: h.ssoSeeded });
  /** The columns of `table` that hold a directory key, its owner or the provider's domain (cached per table). */
  const keyColCache = new Map<string, ReadonlySet<string>>();
  const keyColumns = (table: string): ReadonlySet<string> => {
    let cols = keyColCache.get(table);
    if (!cols) {
      cols = new Set([...keys.filter((k) => k.table === table).flatMap((k) => [...k.columns, ...(k.owner ? [k.owner] : [])]), ...(sso && table === sso.table ? [sso.domain] : [])]);
      keyColCache.set(table, cols);
    }
    return cols;
  };
  /**
   * Physical tables whose SQLite triggers directly or transitively write `QUEUE_TABLE`, computed once from
   * `sqlite_master` after boot (#250). Plain `INSERT`/`UPDATE` statements (no `ON CONFLICT` or `OR <conflict>`) on
   * tables with no matching trigger cannot fire a commit trigger that inserts into `QUEUE_TABLE`; `DELETE` statements
   * are always tracked in case of `ON DELETE CASCADE`.
   */
  let triggerTables: { insert: Set<string>; update: Set<string> } | null = null;
  function queueTriggers(): { insert: Set<string>; update: Set<string> } {
    if (triggerTables) return triggerTables;
    const insert = new Set<string>();
    const update = new Set<string>();
    const queueLower = QUEUE_TABLE.toLowerCase();
    const reaches = new Set<string>([queueLower]);
    // Strip SQL comments and single-quoted string literals before scanning write keywords so `INSERT/**/INTO` parses
    // cleanly and string literals do not produce false write keywords.
    const stripSql = (s: string) => s.replace(/\/\*[\s\S]*?\*\/|--[^\n]*|'(?:''|[^'])*'/g, " ");
    // Extract a target table name with optional schema qualifier (`main."t"`, `[t]`, `` `t` ``, `"t"`, `t`).
    const identPart = `(?:"((?:[^"]|"")+)"|\\[([^\\]]+)\\]|\`((?:[^\`]|\`\`)+)\`|([A-Za-z_]\\w*))`;
    const schemaPrefix = `(?:(?:${identPart})\\s*\\.\\s*)?`;
    const targetAfterRe = new RegExp(`^\\s*${schemaPrefix}${identPart}`);
    const extractTarget = (rest: string): string | null => {
      const m = targetAfterRe.exec(rest);
      if (!m) return null;
      // Groups 1..4 are optional schema; groups 5..8 are the table identifier.
      const raw = m[5] !== undefined ? m[5].replaceAll('""', '"') : m[6] !== undefined ? m[6] : m[7] !== undefined ? m[7].replaceAll("``", "`") : m[8];
      return raw ? raw.toLowerCase() : null;
    };
    const writeHeadRe = /\b(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\b/gi;
    const anyWriteKwRe = /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/gi;
    const parsed: Array<{ tbl: string; ins: boolean; upd: boolean; targets: Set<string> }> = [];
    const rows = sql.exec(`SELECT "tbl_name", "sql" FROM sqlite_master WHERE "type" = 'trigger'`).toArray();
    for (const r of rows) {
      const tbl = String(r.tbl_name).toLowerCase();
      const raw = String(r.sql ?? "");
      const clean = stripSql(raw);
      const begin = clean.search(/\bBEGIN\b/i);
      const head = begin >= 0 ? clean.slice(0, begin) : clean;
      const body = begin >= 0 ? clean.slice(begin) : clean;
      const isIns = /\bINSERT\b/i.test(head);
      const isUpd = /\bUPDATE\b/i.test(head);
      const isDel = /\bDELETE\b/i.test(head);
      const targets = new Set<string>();
      if (raw.toLowerCase().includes(queueLower)) targets.add(queueLower);
      // Remove `OR REPLACE` and `ON CONFLICT ... DO UPDATE` clauses (modifiers of an INSERT, not standalone targets),
      // then fail safe if any remaining write keyword cannot have its target table extracted.
      const bodyScan = body.replace(/\bOR\s+REPLACE\b|\bDO\s+UPDATE\b/gi, " ");
      let kw: RegExpExecArray | null;
      anyWriteKwRe.lastIndex = 0;
      while ((kw = anyWriteKwRe.exec(bodyScan)) !== null) {
        writeHeadRe.lastIndex = kw.index;
        const headMatch = writeHeadRe.exec(bodyScan);
        const target = headMatch && headMatch.index === kw.index ? extractTarget(bodyScan.slice(writeHeadRe.lastIndex)) : null;
        if (target === null) {
          targets.add(queueLower);
          break;
        }
        targets.add(target);
        anyWriteKwRe.lastIndex = writeHeadRe.lastIndex;
      }
      parsed.push({ tbl, ins: isIns || (!isUpd && !isDel), upd: isUpd || (!isIns && !isDel), targets });
    }
    // Transitive closure: if a trigger on X writes table Y and any trigger on Y can reach `QUEUE_TABLE`, X can too.
    let changed = true;
    while (changed) {
      changed = false;
      for (const t of parsed) {
        let hits = false;
        for (const target of t.targets) {
          if (reaches.has(target)) {
            hits = true;
            break;
          }
        }
        if (!hits) continue;
        if (!reaches.has(t.tbl)) {
          reaches.add(t.tbl);
          changed = true;
        }
        if (t.ins && !insert.has(t.tbl)) {
          insert.add(t.tbl);
          changed = true;
        }
        if (t.upd && !update.has(t.tbl)) {
          update.add(t.tbl);
          changed = true;
        }
      }
    }
    return (triggerTables = { insert, update });
  }
  const scope = new AsyncLocalStorage<Scope>();
  const user = h.specs.find((t) => t.key === "user");
  const col = (field: string) => user?.columns.find((c) => c.field === field)?.name;
  const anonCol = col("isAnonymous");
  const dirOf = async (kind: string, key: string) => (await place(await h.placeKey(), `${kind}:${key}`)) % h.n;
  /** §4.2: no RPC starts while a transaction of this shard is open (D-c4); one that does is a bug, refused. */
  const noTx = (what: string) => {
    if (h.inTransaction?.()) throw notRoutable(`${what} started inside a transaction on Auth shard ${self}: no cross-shard call runs inside one (D-c4, §4.2)`);
  };

  const conflict = (kind: string, key: string): APIError => {
    // D-102: a SIWE sign-in that lost its address's race (the address, or the placeholder email made of it) answers the
    // address's conflict, whatever key met it first.
    const endpoint = tryGetCurrentAuthEndpointContext() as { path?: string; context?: { options?: BetterAuthOptions } } | undefined;
    const path = endpoint?.path;
    if (kind === "email" && path === "/siwe/verify" && /^0x[0-9a-f]{40}@/i.test(key)) kind = "wallet";
    const [status, code, message] = CONFLICTS[kind] ?? ["UNPROCESSABLE_ENTITY", "KEY_ALREADY_EXISTS", `This ${kind} is already taken`];
    // Sign-up turns a 403 into its generic duplicate answer (`sign-up.mjs`), which hides that the email exists. Whether
    // it hides it is read where and when sign-up reads it: a plugin's `init` may have changed it (#497).
    const email = endpoint?.context?.options?.emailAndPassword;
    const hidden = !!email?.requireEmailVerification || email?.autoSignIn === false;
    return new APIError(kind === "email" && hidden ? "FORBIDDEN" : status, { code, message });
  };

  /** The refusal of a key D (or this shard) says another row has: the request's conflict, or a command's by its state. */
  const taken = (s: Scope | undefined, kind: string, key: string, a: ReserveAnswer): Error =>
    !s?.command ? conflict(kind, key) : a === "active" ? new KeyTaken(kind, key) : authBusy(`the ${kind} is being taken or released (${a})`);

  /** Re-sends the same reserve (same id, same `sentAt`) until it is answered or the deadline passes. */
  async function send(dir: number, m: ReserveMsg): Promise<ReserveAnswer | "unavailable"> {
    noTx(`a reserve of a ${m.kind} to Auth shard ${dir}`);
    const gate = h.reserveDeadline?.();
    let over = false;
    void gate?.then(() => (over = true), () => (over = true));
    const end = gate ? Infinity : h.now() + DEADLINE_MS;
    for (;;) {
      try {
        return await within(h.stub(dir).reserve(m), gate ?? Math.max(1, end - h.now()));
      } catch {
        if (over || h.now() >= end) return "unavailable";
        await (h.sleep ?? sleep)(50);
      }
    }
  }

  /** §5.2 steps 2 and 5 for one key: up to three request ids, each re-sent until answered. */
  async function reserveKey(s: Scope, kind: string, key: string, owner: string | null, dir: number): Promise<void> {
    const k = kk(kind, key);
    let last: ReserveAnswer | "unavailable" = "unavailable";
    try {
      for (let attempt = 0; attempt <= KEY_RETRY_MS.length; attempt++) {
        if (attempt) await (h.sleep ?? sleep)(KEY_RETRY_MS[attempt - 1]!);
        const r = newRequestId();
        (s.sent ??= new Map()).set(r, { kind, key, dir });
        last = await send(dir, { kind, key, home: self, r, owner, sentAt: h.now(), ...(s.command ? { state: true } : {}) });
        if (last === "grant") {
          if (await h.tx(() => recordGrant(sql, r, kind, key, h.now()))) return void (s.got ??= new Map()).set(k, { answer: "grant", r });
          last = "stale"; // fenced meanwhile (D's check asked about it): a new id
        } else if (last === "unavailable") break;
      }
      (s.got ??= new Map()).set(k, { answer: last });
    } catch (e) {
      // A throw (the grant's transaction failed) decides nothing: a write of the key is refused AUTH_BUSY, and an id
      // D may have granted is in `s.sent`, so the request's end fences and cancels it.
      (s.got ??= new Map()).set(k, { answer: "unavailable" });
      throw e;
    } finally {
      s.pending?.delete(k);
    }
  }

  /** The queue's AUTOINCREMENT sequence: it only grows, so an unchanged value means nothing was queued meanwhile. */
  const queueSeq = (): number => Number(sql.exec(`SELECT "seq" FROM sqlite_sequence WHERE "name" = ?`, QUEUE_TABLE).toArray()[0]?.seq ?? 0);

  /** §5.2 step 4: every request id no commit used is fenced and cancelled at D; co-located conflicts are disputed. */
  async function end(s: Scope): Promise<void> {
    // A request that reserved nothing, disputed nothing and queued nothing (most of them: `/get-session`, `/token`)
    // ends here: no transaction, no alarm read. A delete or a key change queues its release in the commit trigger.
    if (!s.sent?.size && !s.disputes?.length && (s.queued === null || queueSeq() === s.queued)) return;
    const now = h.now();
    if (s.sent?.size || s.disputes?.length) {
      await h.tx(() => {
        if (s.sent) for (const [r, { kind, key, dir }] of s.sent) if (fence(sql, r, kind, key, now)) enqueue(sql, dir, { t: "cancel", kind, key, home: self, r }, now);
        if (s.disputes) for (const [kind, key] of s.disputes) dispute(sql, kind, key);
      });
    }
    const due = [nextQueueDue(sql), dirNextCheck(sql, now), h.nextPrune?.() ?? null].filter((x): x is number => x !== null);
    if (due.length) await h.arm(Math.min(...due));
    // §6.4's send before the answer: outside any transaction, each pair bounded by the deadline; a pair that fails
    // backs off and stays armed (the alarm sends it), and the request still answers.
    if (s.flush === false || !s.own?.length) return;
    if (typeof s.flush === "object") {
      const ms = Math.min(s.flush.deletes(), DEADLINE_MS);
      return ms > 0 ? flush(queuedTargets(sql, s.own, ["userDeleted"]), ms) : undefined;
    }
    const t = h.flushTargets?.(s.own) ?? new Map<number, number>();
    // D-99: a provider's index rows reach every shard before the write that changed them answers, as the mirror's do.
    const add = (m: Map<number, number>, kinds: string[]) => {
      for (const [k, last] of queuedTargets(sql, s.own!, kinds)) m.set(k, Math.max(m.get(k) ?? 0, last));
      return m;
    };
    add(t, [SSO_SET]);
    // #404 (D-100): a user's delete reaches every shard holding a row naming it before it answers, a write served for
    // shard k too (the anonymous plugin's delete from the sign-in's shard): no member check there passes it after.
    const gone = h.flushSeeded === "flush-skip-deleted" ? [] : ["userDeleted"];
    if (s.flush === true) return flush(add(t, gone), DEADLINE_MS);
    await flush(add(new Map([...t].filter(([k]) => k === s.flush)), h.flushSeeded === "flush-served-k" ? [] : gone), DEADLINE_MS / 2);
  }

  /**
   * §6.4's send before the answer: each pair, in batches, until its row `last` is acknowledged, a send fails (the pair
   * backs off, the alarm sends it) or the deadline passes, all pairs at once; whatever happens, the request answers.
   */
  async function flush(targets: Map<number, number>, budget: number): Promise<void> {
    // A test's deadline (`flushDeadline`), or the budget.
    const gate = h.flushDeadline?.();
    let over = false;
    void gate?.then(() => (over = true), () => (over = true));
    const until = gate ? Infinity : Date.now() + budget;
    const head = (t: number) => Number(sql.exec(`SELECT MIN("seq") AS "s" FROM "${QUEUE_TABLE}" WHERE "target" = ?`, t).toArray()[0]?.s ?? Infinity);
    await Promise.all(
      [...targets].map(async ([t, last]) => {
        for (let sent = -1, at = head(t); at <= last && at !== sent && !over && Date.now() < until; sent = at, at = head(t)) {
          await drain([t], gate ?? until - Date.now()).catch((e) => console.warn(`ember: auth flush from shard ${self} failed: ${e instanceof Error ? e.message : String(e)}`));
        }
      }),
    );
  }

  /** The queues' delivery pass (the alarm's, or a request's flush of `targets` within `deadline`: ms, or a test's gate). */
  const drain = (targets?: readonly number[], deadline: number | Promise<unknown> = DEADLINE_MS) =>
    drainQueues({ sql, tx: (fn) => h.tx(fn), now: h.now, send: (t, batch) => within(h.stub(t).deliver({ source: self, batch }), deadline), ...(targets ? { targets } : {}) });

  /** The holder's answer (local when this shard is the holder). */
  const ask = (home: number, m: { kind: string; key: string; r: string }): Promise<QueryAnswer> => {
    if (home === self) return Promise.resolve(h.tx(() => answerQuery(sql, keys, m, h.now())));
    noTx(`a query of a ${m.kind} to Auth shard ${home}`);
    return within(h.stub(home).queryKey(m), DEADLINE_MS);
  };

  /**
   * Runs one write statement of the adapter's: the queue rows its triggers append are the running request's own, for
   * its flush (#217 c5b1). Synchronous, so no other request's row falls in the range. A transaction (`stmt === "TX"`)
   * that rolls back (a re-run's) drops the ranges recorded since it began: another request may reuse their numbers.
   * Statements on tables whose SQLite triggers do not reference `QUEUE_TABLE` skip `queueSeq()` (#250).
   */
  function own<R>(fn: () => R, stmt?: string): R {
    const s = scope.getStore();
    if (!s) return fn();
    if (stmt === "TX") {
      if (s.flush === false) return fn();
      const n = s.own?.length ?? 0;
      try {
        const r = fn();
        return r instanceof Promise ? (r.catch((e: unknown) => (s.own && (s.own.length = n), Promise.reject(e))) as R) : r;
      } catch (e) {
        if (s.own) s.own.length = n;
        throw e;
      }
    }
    if (stmt !== undefined && !/\b(?:ON\s+CONFLICT|OR\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK))\b/i.test(stmt)) {
      const ins = /^\s*INSERT\s+INTO\s+"((?:[^"]|"")+)"/i.exec(stmt);
      if (ins) {
        if (!queueTriggers().insert.has(ins[1]!.replaceAll('""', '"').toLowerCase())) return fn();
      } else {
        const upd = /^\s*UPDATE\s+"((?:[^"]|"")+)"/i.exec(stmt);
        if (upd && !queueTriggers().update.has(upd[1]!.replaceAll('""', '"').toLowerCase())) return fn();
      }
    }
    const before = queueSeq();
    if (s.queued === null) s.queued = before;
    if (s.flush === false) return fn();
    const n = s.own?.length ?? 0;
    let r: R;
    try {
      r = fn();
    } finally {
      const after = queueSeq();
      if (after > before) (s.own ??= []).push([before, after]);
    }
    return r instanceof Promise ? (r.catch((e: unknown) => (s.own && (s.own.length = n), Promise.reject(e))) as R) : r;
  }

  return {
    keys,
    sso,
    /**
     * Runs `fn` (one request) in a reservation scope: the remote keys of `wanted` are reserved first, outside any
     * transaction; when `fn` ends, by an answer or a throw, every grant no commit used is fenced and cancelled, and
     * (`flush`: true in a request's own scope, the HTTP request or the API call; shard k's index for a write served for
     * k, that pair only) the membership mirror's pairs it queued to are sent. Any other scope (an import) never flushes.
     * `command` (#235): `fn` applies one Auth command, whose conflicts read the entry's state (`taken`).
     */
    async inRequest<R>(wanted: ReadonlyArray<{ kind: string; key: string; owner?: string | null }>, fn: () => Promise<R>, flush: Scope["flush"] = false, command = false): Promise<R> {
      const s: Scope = { sent: null, got: null, disputes: null, pending: null, queued: null, flush, own: null, command };
      try {
        // A few workers over the list: each reserve's deadline starts when it is sent, not when the request began. Every
        // worker is done before the request runs or ends: a failed one does not leave the others recording grants
        // after `end` fenced the request's ids.
        if (wanted.length > 0) {
          let i = 0;
          const settled = await Promise.allSettled(
            Array.from({ length: Math.min(RESERVE_CONCURRENCY, wanted.length) }, async () => {
              for (let w = wanted[i++]; w; w = wanted[i++]) {
                const dir = await dirOf(w.kind, w.key);
                const k = kk(w.kind, w.key);
                if (dir === self || s.got?.has(k) || s.pending?.has(k)) continue;
                (s.pending ??= new Set()).add(k);
                await reserveKey(s, w.kind, w.key, w.owner ?? null, dir);
              }
            }),
          );
          const failed = settled.find((r): r is PromiseRejectedResult => r.status === "rejected");
          if (failed) throw failed.reason;
        }
        return await scope.run(s, fn);
      } finally {
        if (s.sent?.size || s.disputes?.length || s.queued !== null) await end(s);
      }
    },
    /**
     * Runs `fn` (one write, outside any transaction) with `wanted` reserved by this shard, the one that commits the row
     * (§4.2, RB3-3; #217 c3a): in the running request's scope, the keys it has not reserved yet (its end fences what no
     * commit used, as for the body's keys); with no request scope (a write another shard routed here), in a scope of its
     * own (`inRequest`; `flushTo`: a write served for that shard, its pair flushed).
     */
    async withKeys<R>(wanted: ReadonlyArray<{ kind: string; key: string; owner?: string | null }>, fn: () => Promise<R>, flushTo?: number): Promise<R> {
      const s = scope.getStore();
      if (!s) return this.inRequest(wanted, fn, flushTo ?? false);
      for (const w of wanted) {
        const k = kk(w.kind, w.key);
        if (s.got?.has(k) || s.pending?.has(k)) continue;
        const dir = await dirOf(w.kind, w.key);
        if (dir === self) continue;
        (s.pending ??= new Set()).add(k);
        await reserveKey(s, w.kind, w.key, w.owner ?? null, dir);
      }
      return fn();
    },
    /**
     * Whether the running request finished reserving this key (§4.2's pre-reservation, any outcome): the write's binding
     * step decides it from that outcome (a grant binds, a conflict refuses as a duplicate, anything else AUTH_BUSY), so
     * the router answers the request's lookup of it from this shard (#217 c3a). A reserve still in flight is not one.
     */
    /**
     * Runs `fn` in the running request's reservation scope, or in one of its own (#217 c3b): the grants a transaction's
     * needs reserve must outlive each need, up to the run that commits (a rollback for a re-run is not an abort, RB4).
     */
    own,
    scoped<R>(fn: () => Promise<R>): Promise<R> {
      return scope.getStore() ? fn() : this.inRequest([], fn);
    },
    reserved(kind: string, key: string): boolean {
      return scope.getStore()?.got?.has(kk(kind, key)) ?? false;
    },
    keyColumns,
    /**
     * The adapter's check before it writes `row` (physical columns, its id included) to `table`; `prev` is the row an
     * update changes, as read before the transaction. Null when the write sets no key. Otherwise the answer runs,
     * synchronously and in the same transaction as the write, the binding of each key the write sets: co-located, with
     * its entry (§5.2 step 1); remote, under the request's own grant, with the confirm (step 3). A key without either is
     * refused. For an update it takes the row as the transaction reads it: when the columns this check used changed
     * meanwhile, the write is refused with AUTH_BUSY (the commit triggers would refuse a binding of another key anyway).
     *
     * An anonymous user's email (D-75) is a key like any other. Its address is drawn inside Better Auth's
     * `/sign-in/anonymous`, so no pre-reservation can name it: the anonymous plugin's create, which runs outside any
     * transaction (`o.inTransaction` false), reserves it here, before the write, as the request's pre-reservation would.
     */
    async prepareWrite(
      table: string,
      row: Record<string, unknown>,
      prev?: Record<string, unknown>,
      o?: { inTransaction?: boolean },
    ): Promise<((current?: Record<string, unknown> | null) => void) | null> {
      const steps: Array<() => void> = [];
      let enqueues = false;
      for (const spec of keys) {
        if (spec.table !== table) continue;
        const key = keyOf(spec, row);
        const owner = ownerOf(spec, row);
        // An unchanged key and owner (a wallet's `userId` moved is a change, #411 MIN-1).
        if (key === null || (prev && keyOf(spec, prev) === key && (!spec.owner || ownerOf(spec, prev) === owner))) continue;
        if (owner === null) throw notRoutable(`a ${spec.kind} written without its ${spec.owner ?? "row id"}`);
        // A key its owner holds here already, through another row (#406: a wallet's next chain): nothing to bind.
        if (spec.owner && boundTo(sql, spec.kind, key, owner)) continue;
        const dir = await dirOf(spec.kind, key);
        const s = scope.getStore();
        if (dir === self) {
          steps.push(() => {
            const r = newRequestId();
            if (!colocate(sql, self, spec.kind, key, owner, r, h.now())) {
              const elsewhere = activeElsewhere(sql, self, spec.kind, key);
              if (elsewhere && s) (s.disputes ??= []).push([spec.kind, key]);
              // Disputed, the holder is asked once this command's try is over: it tries again, as a reserve does.
              if (elsewhere && s?.command) throw new KeyTaken(spec.kind, key, true);
              throw taken(s, spec.kind, key, dirEntry(sql, spec.kind, key)?.active ? "active" : "pending");
            }
            if (!bind(sql, { self, kind: spec.kind, key, owner, bid: r, dir, now: h.now() })) throw taken(s, spec.kind, key, "active");
          });
          continue;
        }
        const k = kk(spec.kind, key);
        const anonymousCreate = !prev && !o?.inTransaction && table === user?.name && !!anonCol && (row[anonCol] === true || row[anonCol] === 1);
        if (s && anonymousCreate && spec.kind === "email" && !s.got?.has(k) && !s.pending?.has(k)) {
          (s.pending ??= new Set()).add(k);
          await reserveKey(s, spec.kind, key, owner, dir);
        }
        const g = s?.got?.get(k);
        if (!g) {
          // Inside a transaction: the reservation is a need, satisfied outside it before the re-run (§4.2, #217 c3b).
          const rerun = s && o?.inTransaction ? h.need?.(spec.kind, key, owner) : null;
          throw rerun ?? notRoutable(`a ${spec.kind} set on Auth shard ${self} needs its reservation at shard ${dir} before the transaction`);
        }
        if (g.answer === "conflict" || g.answer === "active" || g.answer === "pending") throw taken(s, spec.kind, key, g.answer);
        if (g.answer !== "grant") throw authBusy(`the ${spec.kind} could not be reserved (${g.answer})`);
        enqueues = true;
        steps.push(() => {
          if (!bind(sql, { self, kind: spec.kind, key, owner, bid: g.r!, dir, now: h.now() })) throw taken(s, spec.kind, key, "active");
        });
      }
      // D-99: a provider's domain, posted to the SSO domain index in the same transaction (no reservation: not unique).
      const post = sso && table === sso.table ? await sso.step(table, row, prev) : null;
      if (post) {
        steps.push(post);
        enqueues = true;
      }
      if (!steps.length) return null;
      const used = prev ? [...keyColumns(table)] : null;
      return (current) => {
        if (prev) {
          if (!current) return; // the row is gone: the update writes nothing, and nothing is bound
          if (used!.some((c) => String(current[c] ?? null) !== String(prev[c] ?? null))) throw authBusy(`the ${table} row changed while its keys were checked`);
        }
        // Under `own`: the queue rows a step appends (remote `confirm` or SSO domain index sets) are the request's, for its flush.
        if (enqueues) own(() => steps.forEach((f) => f()));
        else steps.forEach((f) => f());
      };
    },
    /** D's answer to a reserve (§5.2 step 2.2), one atomic step. */
    async reserve(m: ReserveMsg): Promise<ReserveAnswer> {
      if ((await dirOf(m.kind, m.key)) !== self) throw notRoutable(`reserve of a ${m.kind} whose directory shard is not ${self}`);
      const a = await h.tx(() => dirReserve(sql, m, h.now()));
      // A grant's pending entry is checked after its timeout (a crashed home cancels nothing), a dispute at once.
      const at = a === "stale" ? null : dirNextCheck(sql, h.now());
      if (at !== null) await h.arm(at);
      return a;
    },
    /** Whether this shard is `key`'s directory shard. */
    isDirOf: async (kind: string, key: string): Promise<boolean> => (await dirOf(kind, key)) === self,
    /** The holder's answer to D's query (§5.2 step 7), one atomic step. */
    async queryKey(m: { kind: string; key: string; r: string }): Promise<QueryAnswer> {
      const { answer, at } = await h.tx(() => {
        const at = h.now();
        return { answer: answerQuery(sql, keys, m, at), at };
      });
      // A free answer can leave a fence even on an otherwise idle home.
      // Only a local check has the enclosing alarm to schedule its cleanup.
      if (!answer.held) await h.arm(at + TOMBSTONE_MS);
      return answer;
    },
    /**
     * A delivery from `source`'s queue for this shard (deduplicated by its sequence numbers). What its apply queued (a
     * `refDel` answering a `userRow`, #217 c5a2) or keeps for a while (a row kept with a registration in flight) is
     * armed once its transaction committed: no request scope ends here to do it.
     */
    deliver: async (m: { source: number; batch: QueuedMsg[] }): Promise<number> => {
      const queued = queueSeq();
      let applied = false;
      const mark = await receive(sql, (fn) => h.tx(fn), m.source, m.batch, (msg) => {
        if (!dirApply(sql, msg, h.now()) && !applySsoSet(sql, msg) && !h.apply?.(msg)) throw new Error(`auth: unknown queue message ${JSON.stringify(msg.t)}`);
        applied = true;
      });
      // A due time is created only by an insert (`enqueue`: the sequence moves) and moved only by the drain (which
      // re-arms with its answer); a row rewritten in place (the delete's strip, #217 c5a2) keeps its row's due time,
      // already armed. Arming every applied delivery with `nextQueueDue` instead would also arm the rows this shard's
      // own alarm is sending at that moment: an alarm due now with nothing left to send (Mira r4898984252).
      const due = [queueSeq() !== queued ? nextQueueDue(sql) : null, applied ? (h.nextPrune?.() ?? null) : null].filter((x): x is number => x !== null);
      if (due.length) await h.arm(Math.min(...due));
      return mark;
    },
    /** The alarm: the queues, D's check (§5.2 step 7), the daily audit (§5.3), the retention; re-armed for what is left. */
    async alarm(): Promise<void> {
      let next = await drain();
      const down = new Set<number>();
      const asked = new Set<string>();
      for (let page = 0; page < CHECK_PAGES; page++) {
        const due = (await h.tx(() => dirDue(sql, h.now(), CHECK_PAGE, [...down]))).filter((e) => !asked.has(`${e.kind}\0${e.key}\0${e.req}`));
        if (!due.length) break;
        const byHome = new Map<number, typeof due>();
        for (const e of due) byHome.set(e.home, [...(byHome.get(e.home) ?? []), e]);
        const homes = [...byHome.values()];
        let i = 0;
        await Promise.all(
          Array.from({ length: Math.min(CHECK_HOMES, homes.length) }, async () => {
            for (let es = homes[i++]; es; es = homes[i++]) {
              for (const e of es) {
                asked.add(`${e.kind}\0${e.key}\0${e.req}`);
                try {
                  const a = await ask(e.home, { kind: e.kind, key: e.key, r: e.req });
                  await h.tx(() => dirAnswer(sql, e, a, h.now()));
                } catch (err) {
                  down.add(e.home);
                  console.warn(`ember: auth directory: shard ${e.home} did not answer the check of a ${e.kind} entry: ${err instanceof Error ? err.message : String(err)}`);
                  break;
                }
              }
            }
          }),
        );
      }
      const failed = down.size > 0; // read before the audit: its own failures do not hurry the next round
      const now = h.now();
      const last = Number(sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = ?`, AUDIT_META).toArray()[0]?.value ?? 0);
      const auditDue = now - last >= AUDIT_EVERY_MS;
      if (auditDue) {
        sql.exec(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES (?, ?)`, AUDIT_META, String(now)); // one statement: no transaction
        for (const e of dirSample(sql, AUDIT_SAMPLE)) {
          if (down.has(e.home)) continue; // already unreachable this round
          try {
            const a = await ask(e.home, { kind: e.kind, key: e.key, r: e.req });
            if (a.held ? a.owner !== e.owner : !a.releasing) console.error(`ember: auth AuthDirectoryMismatch: the active ${e.kind} entry names shard ${e.home}, owner ${e.owner}; its holder answered ${a.held ? `held by ${a.owner}` : "free"}`);
          } catch {
            // an unreachable holder is the check's business, not a mismatch
            down.add(e.home);
          }
        }
      }
      if (directoryPruneDue(sql, now) || (h.pruneDue?.(now) ?? h.prune !== undefined)) {
        await h.tx(() => {
          pruneDirectory(sql, now);
          h.prune?.(now);
        });
      }
      for (const st of stuckQueues(sql, now)) console.warn(`ember: auth stuckQueues: the queue from shard ${self} to shard ${st.target} has failed since ${new Date(st.since).toISOString()} (${st.attempts} attempts): ${st.error}`);
      next = [next, nextQueueDue(sql), dirNextCheck(sql, now), h.nextPrune?.() ?? null, auditDue ? now + AUDIT_EVERY_MS : last + AUDIT_EVERY_MS]
        .filter((x): x is number => x !== null)
        .reduce((a, b) => Math.min(a, b));
      const oldest = sql.exec(`SELECT MIN("at") AS at FROM (SELECT "at" FROM "_ember_auth_dir_seen" UNION ALL SELECT "at" FROM "_ember_auth_req_grants")`).toArray()[0]?.at;
      if (oldest !== null && oldest !== undefined) next = Math.min(next, Number(oldest) + TOMBSTONE_MS);
      await h.arm(failed ? Math.max(next, now + 5000) : next);
    },
  };
}
