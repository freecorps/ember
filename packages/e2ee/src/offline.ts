/**
 * `@freecorps/ember-e2ee/offline` (docs/design/e2ee.md §8.2 item 4, §2.2.3, PR 6): offline storage with E2EE.
 *
 *   const storage = e2eeOfflineStorage(coordinateTabs({ name, open: () => indexedDbStorage({ name, schema, queries }) }), { e2ee, search: [{ indexer, fn: "messages:list" }] });
 *   const client = new EmberClient({ url, storage, plugins: [e2ee.plugin],
 *     onRestoredMutationResult: e2eeRestoredMutations({ e2ee, client: () => client }) });
 *
 * ## Zero plaintext at rest (Web, by default)
 * The client already hands the storage only WIRE values (envelopes; the plugin decodes in RAM: PR 5) and sealed
 * mutation args. This wrapper makes that an enforced boundary: a value or a pending mutation that carries a decrypted
 * document (one the plugin handed out with `e2eeMeta(doc).encrypted`), or an encrypted field in clear of a
 * `"required"` table, is REFUSED before the inner storage sees it (`E2eeInvalidInput { offline }`): IndexedDB / OPFS
 * hold ciphertext and the documents the server stores in clear, nothing else. The local search index is in RAM
 * (`search/`); its opt-in persistence is encrypted (`persistentEncryptedIndex`).
 *
 * ## Search
 * Every confirmed value (`snap`, `patch`, `rowdiff`, at its shard version) of a query listed in `search` goes to its
 * indexer (`trackUpdate`), still as the wire value: the indexer decrypts it under its own `unlockGeneration` checks.
 *
 * ## Mutations sealed offline and epoch rotation (requirement deferred by PR 5)
 * A mutation sealed (and queued) while offline, or restored from storage after a restart (only its ciphertext was
 * kept), may reach the server after its scope rotated (a member removed). Three layers:
 * 1. Restore: `persistPending.load()` revalidates every restored sealed mutation against the scope's CURRENT epoch
 *    when the client is unlocked by then (`waitForUnlockMs`, default 0: not waited for). Stale → sealed again
 *    (`E2eeClient.reseal`: opened with the old epoch's key, same fields and document id) and stored back under the
 *    SAME `mid` (the server's dedup still holds: if the old one had run, its answer stands; if not, the new one runs).
 *    Not sealable again (the old or the new key is missing: a removed member) → removed from the queue and handed
 *    to `onRefused(record, E2eePolicyRefused { epoch })`: never sent under the old epoch.
 * 2. Server: `E2ee.epochTriggers([...])` refuses, in the write's transaction, an envelope older than the scope's
 *    current epoch (`E2eeStaleEpoch { scope, epoch, current }`, 409; nothing written). This covers what the restore
 *    could not check (the client was locked at boot) and a mutation that passed its turn offline in this session.
 * 3. A restored mutation the server refused that way reaches `onRestoredMutationResult`: `e2eeRestoredMutations`
 *    seals it again and sends it as a NEW mutation (a refused one never ran, so a new `mid` cannot run it twice; its
 *    stored record links the parked copy, so a restart never runs both), or, not sealable again, drops it and calls
 *    `onRefused`. Another user's record (a shared device) is never resealed nor dropped by layer 1.
 *    A record of another of this user's orgs (`e2eeOrg`) waits, on disk, until that org is unlocked, in this session or a later
 *    one (#788). A mutation called in this session and refused that way
 *    rejects its own call with `E2eeStaleEpoch`: the app (which has the plaintext) calls again.
 * What a dropped mutation means for the app: the write did not happen; `onRefused` is the place to tell the user.
 *
 * ## A restored mutation whose µs slot was taken
 * A document id the plugin generated is kept with the pending record (`e2eeGenId`: the E2EE identity it was sealed
 * under, from `E2eeClient.generatedOrigin`). Restored after a restart and refused with `DocumentExists { slot: true }`
 * (the engine: ANOTHER document of the table holds that microsecond; this id was never written),
 * `e2eeRestoredMutations` seals the same fields again under a FRESH generated id (`E2eeClient.resealFreshId`: only as
 * that identity: with another of its user's orgs unlocked the call waits, `E2eePolicyRefused { identity }` for another user or
 * another generation of the org's chain; a sealed call stays sealed whatever the policy allows now)
 * and sends it through the same parked-copy machinery as a stale epoch (up to `MAX_RETRIES`). An exact id that exists
 * (`slot` absent) is NEVER retried: that mutation may have run (at most once, even past the server's dedup window),
 * and an app-given id is never replaced: both reach `onResult` as they are.
 * EXCEPT `E2eePolicyRefused { replay }`: the outcome is UNKNOWN (its replacement may have run before a crash). Never
 * resend it blindly: reconcile first (read the document `record.args.id`, or the mutation's effect).
 *
 * ## React Native
 * `sqlcipherOpen(openDatabaseSync, key)` opens every expo-sqlite database with SQLCipher (`PRAGMA key`, checked with
 * `cipher_version`: a build without SQLCipher is refused, never used in clear). Pass it to `expoSqliteStorage({
 * openDatabaseSync })` and use one of its databases for the local index (`expoSqliteSql`); keep the key in the
 * SecureStore (`@freecorps/ember-react-native`), never in AsyncStorage.
 */
import type { LocalQueryRequest, LocalQueryResult, PendingMutationRecord, PendingStorage, QueryUpdate, StorageAdapter, SyncSpec } from "@freecorps/ember-client";
import { unsafeRef } from "@freecorps/ember-values";
import { e2eeMeta, type E2eeClient, type E2eeIdOrigin, type E2eeVerifiedOrg } from "./client-plugin.ts";
import type { E2eeKeptCalls, E2eeOnRefused, E2eeRefusedCall } from "./blobs.ts";
import { hex } from "./crypto/bytes.ts";
import type { E2eeClientTable } from "@freecorps/ember-server";
import { isE2eeEnvelope } from "./envelope.ts";
import { assertBytes, invalidInput, isOwnErrorCode, policyRefused } from "./errors.ts";
import type { SearchIndexer } from "./search/indexer.ts";

export type E2eeOfflineOptions = {
  e2ee: E2eeClient;
  /** Indexers fed with every confirmed value of their queries (`complete`: the query returns the scope's every document). */
  search?: readonly { indexer: SearchIndexer; fn: string | readonly string[]; complete?: boolean }[];
  /** How long `persistPending.load()` waits for an unlock when it restores sealed mutations (ms, default 0). */
  waitForUnlockMs?: number;
  /**
   * A restored mutation dropped: sealed under a superseded epoch and not sealable again (the write did not happen). With
   * `blobs`, also one that was refused with `E2eeBodyConflict` in an earlier session: kept, `opened` what it was made of, until
   * `blobs.discardRefused(record.mid)`. (Of the two `onRefused`, `e2eeRestoredMutations`' own is told of those, if it has one.)
   */
  onRefused?: E2eeOnRefused;
  /** An indexer that failed on an update (default: ignored; the next update or a backfill indexes it again). */
  onSearchError?: (error: unknown) => void;
};

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !(x instanceof Uint8Array);

/** The encrypted fields of the manifest's "required" tables, by id prefix (once per manifest). */
const required = new WeakMap<object, Map<string, E2eeClientTable>>();
function requiredByPrefix(e2ee: E2eeClient): Map<string, E2eeClientTable> {
  let m = required.get(e2ee.manifest);
  if (!m) {
    m = new Map();
    for (const t of Object.values(e2ee.manifest.tables)) if (t.mode === "required") m.set(t.prefix, t);
    required.set(e2ee.manifest, m);
  }
  return m;
}

const isBytesLike = (x: unknown): boolean => x instanceof Uint8Array || (isObj(x) && typeof x.$bytes === "string");
/** An `E2eeFileRef` (`/files`) or a body's descriptor (`/blobs`) in clear: `key` opens the file or body that `fid` names. */
const hasFileKey = (x: Record<string, unknown>): boolean => isBytesLike(x.key) && isBytesLike(x.fid);

/**
 * Throws `E2eeInvalidInput { offline }` when `value` holds plaintext the storage must never see: a document the
 * plugin decrypted (`e2eeMeta(doc).encrypted`), an object whose `_id` names a `"required"` table of the manifest
 * that carries one of its encrypted fields in clear, or the key of an encrypted file or body (`E2eeFileRef`, `E2eeBody`)
 * anywhere, under any field name: inside a sealed document it is ciphertext, so one in clear was copied out of
 * a decrypted one.
 */
export function assertNoPlaintext(e2ee: E2eeClient, value: unknown, depth = 0): void {
  if (depth > 1024) throw invalidInput("offline", "range");
  if (Array.isArray(value)) {
    for (const v of value) assertNoPlaintext(e2ee, v, depth + 1);
    return;
  }
  if (!isObj(value)) return;
  if (e2eeMeta(value)?.encrypted === true || hasFileKey(value)) throw invalidInput("offline", "mismatch");
  const id = value._id;
  if (typeof id === "string") {
    const at = id.lastIndexOf("_");
    const t = at > 0 ? requiredByPrefix(e2ee).get(id.slice(0, at)) : undefined;
    // (Beside an envelope, the reference `{ id, size }` to a sealed body and nothing else: anything more there could be its content.)
    const ref = (f: string) => !!t?.bodies && f in t.bodies && isE2eeEnvelope(value._e2ee) && e2ee.blobs?.isRef(value[f]);
    if (t?.fields.some((f) => value[f] !== undefined && !ref(f))) throw invalidInput("offline", "mismatch");
  }
  for (const [k, v] of Object.entries(value)) if (k !== "_e2ee") assertNoPlaintext(e2ee, v, depth + 1);
}

/** A pending mutation the storage may keep: sealed args (or args in clear the plugin let go in clear). */
function assertSealedRecord(e2ee: E2eeClient, r: PendingMutationRecord): void {
  const f = e2ee.manifest.functions[r.fn];
  const t = f && e2ee.manifest.tables[f.table];
  if (t?.mode === "required" && !isE2eeEnvelope(r.args?._e2ee)) throw invalidInput("offline", "mismatch");
  if (f && t && isE2eeEnvelope(r.args?._e2ee) && !e2ee.sealedOnly(r.args, f.fields, t)) throw invalidInput("offline", "mismatch");
  assertNoPlaintext(e2ee, r.args);
}

/** Until the session is one of which `ok` holds, or `ms` have passed. */
const nextSession = (e2ee: E2eeClient, ok: () => boolean, ms?: number, also?: Set<() => void>): Promise<void> =>
  new Promise((resolve) => {
    if (ok()) return resolve();
    const check = () => void (ok() && done());
    const off = e2ee.subscribe(check);
    also?.add(check);
    const t = ms === undefined ? undefined : setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      also?.delete(check);
      off();
      resolve();
    }
  });

const sealed = (e2ee: E2eeClient) => (r: PendingMutationRecord) => !!e2ee.manifest.functions[r.fn] && isE2eeEnvelope(r.args?._e2ee);

/**
 * Revalidates restored sealed mutations against the scopes' current epochs (see the module comment, layer 1):
 * the records to hand to the client, in order.
 */
async function revalidate(e2ee: E2eeClient, inner: PendingStorage, records: PendingMutationRecord[], o: E2eeOfflineOptions): Promise<PendingMutationRecord[]> {
  if (e2ee.locked) return records;
  const out: PendingMutationRecord[] = [];
  /** The documents of the calls left as they are: a later one is not sealed again here either, so the handler orders them. */
  const left = new Set<unknown>();
  /** The documents of which another tab took a call (`callOf`): while that one is on disk the later ones are that tab's too, which sends them in order. */
  const taken = new Map<unknown, string>();
  for (const [i, r] of records.entries()) {
    const doc = docOf(e2ee, r) ?? r.mid;
    // (Not readable: as if it were still there. What nobody sends now, the next start does.)
    const call = taken.get(doc);
    if (call !== undefined && (await (async () => (await inner.load()).some((x) => callOf(x) === call))().catch(() => true))) continue;
    // Another user's record (a shared device): left as it is, on disk and in the list (the client sends it only as
    // its owner, and its owner's keys are not these): never resealed, never dropped here. Read for EACH record: the
    // session may change during the awaits of the one before (a lock and another user's unlock).
    const theirs = !!r.identity && r.identity.subject !== e2ee.getState().userId;
    // Nor a record of another of this user's orgs: it waits for that one (`e2eeRestoredMutations`, once it is refused).
    const { e2eeOrg: org, e2eePassed } = r as LinkedRecord;
    const st = sealed(e2ee)(r) && !theirs && !e2eePassed && !left.has(doc) && (org === undefined || org === e2ee.getState().orgId) ? e2ee.sealedEpoch(r.fn, r.args) : undefined;
    // A later call of its document goes as it is, and may have run already (its answer lost): sealed again, this one would be written over
    // it. As it is, the server refuses it, and `e2eeRestoredMutations` knows by then how the later one ended. (Not a create: `isCreate`.)
    const fresh = (x: PendingMutationRecord) => {
      const at = docOf(e2ee, x) === doc && sealed(e2ee)(x) && samePerson(x, r) && e2ee.sealedEpoch(x.fn, x.args);
      return at && at.epoch >= at.current!;
    };
    if (!st || st.current === undefined || st.epoch >= st.current || (!isCreate(r) && records.slice(i + 1).some(fresh))) {
      out.push(r);
      continue;
    }
    let next: PendingMutationRecord;
    try {
      next = { ...r, args: await e2ee.reseal({ fn: r.fn, shard: r.shard }, r.args) };
    } catch (e) {
      // Locked meanwhile, or perhaps another org's: kept as it is (the server's guard refuses it if it is still stale).
      if (isOwnErrorCode(e, "E2eeLocked") || (await elsewhere(e2ee, r))) {
        left.add(doc);
        out.push(r);
        continue;
      }
      await removeQuietly(inner, r.mid);
      o.onRefused?.(r, isOwnErrorCode(e, "E2eeKeyMissing") ? policyRefused("epoch") : e);
      continue;
    }
    try {
      // Stored back under the same mid BEFORE it is handed out: what the client sends is what a restart restores.
      const stored = await alone(r.mid, async () => {
        // Another tab finished it meanwhile, has it in flight, sealed it again, or let a later one go first: it is that tab's.
        const on = await onDisk(inner, r, [r.mid]);
        if (!on || on.e2eePassed) return false;
        await inner.put(next);
        return true;
      });
      if (stored) out.push(next);
      else taken.set(doc, callOf(r));
    } catch {
      // Not stored: the record on disk is still the old one, so the old one goes (the server's guard refuses it if it
      // is still stale, and `e2eeRestoredMutations` seals it again). Never lost, never sent unstored. The later ones wait for it.
      left.add(doc);
      out.push(r);
    }
  }
  return out;
}

/**
 * `f` for the parked copy `mid`, by one tab at a time (Web Locks), and one after another here: a copy that is marked while it is removed would come back.
 * Where there are no locks (React Native has one process; an old browser, an insecure page) two tabs may both be between their read and their write.
 */
async function alone<T>(mid: string, f: () => Promise<T>): Promise<T> {
  type Locks = { request(name: string, f: () => Promise<unknown>): Promise<unknown> };
  const locks = (globalThis as { navigator?: { locks?: Locks } }).navigator?.locks;
  const mine = (turns.get(mid) ?? Promise.resolve()).then(async () => {
    let ran: Promise<T> | undefined;
    // (A refused request, e.g. of a page being unloaded: as without locks.)
    await locks?.request(`ember-e2ee:${mid}`, () => (ran = f())).catch(() => {});
    return ran ?? f();
  });
  const over = mine.catch(() => {}).then(() => void (turns.get(mid) === over && turns.delete(mid)));
  turns.set(mid, over);
  return mine;
}
const turns = new Map<string, Promise<void>>();

/** `storage.remove(mid)`: false after a synchronous throw or a rejection (a cleanup never hides what follows it). */
const removeQuietly = (storage: PendingStorage, mid: string): Promise<boolean> =>
  // (Not removed: the record stays on disk, and the next start handles it again.)
  (async () => storage.remove(mid))().then(
    () => true,
    () => false,
  );

/**
 * The link a replacement's STORED record carries (`e2eeRestoredMutations`, step 3): the parked copy it replaces
 * (`of`) and how many times this logical mutation was refused as stale (`n`). Kept in the record itself (every
 * `PendingStorage` stores the whole record), so a restart that finds both drops the parked copy.
 */
type Link = { of: string; n: number };
/**
 * `e2eeSending`: on a parked copy, a replacement of it may be in flight (set, durably, before each send).
 * `e2eeGenId`: the record's document id was GENERATED by the plugin, under this E2EE identity (`generatedOrigin`):
 * a restored record refused for its µs slot (`DocumentExists { slot: true }`) may take a fresh one.
 * `e2eeOrg`: the org whose keys sealed the call: only a session of that org seals it again.
 * `e2eeHeld`: on a parked copy, nothing was sealed from it yet (its org was not unlocked, or an earlier call of its document
 * still waits): refused again at the next start, it is still the same refusal.
 * `e2eePassed`: a later call of its document went first (it ran, or this one's org is not known and the unlocked one did not open it):
 * it goes to the app once it opens, and is never written over the later one.
 * `e2eeBefore`: on a call stored again, which took it to the end of the storage: the calls of its document made after it (`callOf`; the
 * nearest 64). It keeps its place before them (`inOrder`).
 */
type LinkedRecord = PendingMutationRecord & { e2eeRetry?: Link; e2eeSending?: true; e2eeGenId?: E2eeIdOrigin; e2eeOrg?: string; e2eeHeld?: true; e2eePassed?: true; e2eeBefore?: string[] };
/** The document of a call, when it names one; `docKey`: else the call itself. */
const docOf = (e2ee: E2eeClient, r: { fn: string; args?: Record<string, unknown> }): unknown => r.args?.[e2ee.manifest.functions[r.fn]?.id ?? ""];
const docKey = (e2ee: E2eeClient, r: PendingMutationRecord): unknown => docOf(e2ee, r) ?? r.mid;
/** Whether two calls may be of the same user. */
const samePerson = (a: PendingMutationRecord, b: PendingMutationRecord): boolean => !a.identity || !b.identity || a.identity.subject === b.identity.subject;
/** Which sealing of a call this is. */
const kcOf = (r: PendingMutationRecord): string => String((r.args._e2ee as { kc?: unknown } | undefined)?.kc);
/**
 * What the disk has of `r` now, under the first of `mids` that is there: another tab may have finished it (undefined), have it in
 * flight (`sending`: this tab has) or have sealed it again (null).
 */
const onDisk = async (inner: PendingStorage, r: PendingMutationRecord, mids: string[], sending?: boolean, all?: LinkedRecord[]): Promise<LinkedRecord | null | undefined> => {
  all ??= await inner.load();
  const copy = mids.map((mid) => all.find((x) => x.mid === mid)).find(Boolean) as LinkedRecord | undefined;
  return copy && ((copy.e2eeSending && !sending) || kcOf(copy) !== kcOf(r)) ? null : copy;
};
/** The mid a call was queued under, whatever it is parked or sent again as. */
const callOf = (r: PendingMutationRecord): string => String(linkOf(r)?.of ?? r.mid).replace(RETRY, "");
/** `records` in the order in which their calls were made. */
const inOrder = (records: readonly LinkedRecord[]): LinkedRecord[] => {
  const out: LinkedRecord[] = [];
  for (const r of records) {
    const i = out.findIndex((x) => r.e2eeBefore?.includes(callOf(x)));
    out.splice(i < 0 ? out.length : i, 0, r);
  }
  return out;
};
/** `r` with its org. Stored by a version without `e2eeOrg`: from its generated id or an `org:` scope, else not known. */
const withOrg = (r: LinkedRecord, sealedFor?: string): LinkedRecord => {
  const org = sealedFor ?? r.e2eeOrg ?? genIdOf(r)?.orgId ?? /^org:(.+)/.exec(String((r.args?._e2ee as { scope?: unknown } | undefined)?.scope))?.[1];
  return org ? { ...r, e2eeOrg: org } : r;
};
/** Whether `r` may be of another org than the one that is unlocked: its org is not known, and this one's keys do not open it. */
async function elsewhere(e2ee: E2eeClient, r: LinkedRecord): Promise<boolean> {
  if (r.e2eeOrg !== undefined) return false;
  try {
    await e2ee.unseal(r, r.args);
    return false;
  } catch (e) {
    return isOwnErrorCode(e, "E2eeKeyMissing") || isOwnErrorCode(e, "E2eeDecryptFailed") || isOwnErrorCode(e, "E2eeLocked");
  }
}
const genIdOf = (r: PendingMutationRecord): E2eeIdOrigin | undefined => {
  const g = (r as LinkedRecord).e2eeGenId;
  return isObj(g) && typeof g.userId === "string" && typeof g.orgId === "string" && Number.isSafeInteger(g.chainGen) ? g : undefined;
};
/**
 * It makes its document, under an id of the plugin's. It is written whatever ran after it: an insert goes over nothing (`DocumentExists`).
 * (Of a function that inserts. One that writes over a document that is there may not leave its id to the plugin: contracts.md.)
 */
const isCreate = (r: PendingMutationRecord): boolean => !!genIdOf(r);
const linkOf = (r: PendingMutationRecord): Link | undefined => {
  const l = (r as LinkedRecord).e2eeRetry;
  return isObj(l) && typeof l.of === "string" && Number.isSafeInteger(l.n) && l.n >= 1 ? l : undefined;
};

/** A parked copy's mid: `<the refused mid>.e2ee<n>` (`e2eeRestoredMutations`, step 1). */
const RETRY = /\.e2ee(\d+)$/;
/** Its `n` (0: not a parked copy's mid). */
const triesOf = (mid: string): number => Number(RETRY.exec(mid)?.[1] ?? 0);

/**
 * Records a restart must not run (step 3 of `e2eeRestoredMutations`): a parked copy whose replacement was stored,
 * an older replacement of the same parked copy (the server refused it as stale before the newer one was sealed), and
 * a refused record next to its own parked copy (`<mid>.e2ee<n>`, the same args: a crash after the copy was stored,
 * before the refused one was removed): of one logical mutation only the copy parked last is kept, else each would be
 * sealed and sent on its own (two documents under two fresh ids).
 */
function superseded(records: readonly PendingMutationRecord[]): Set<string> {
  const out = new Set<string>();
  /** Of the records of one `key` (a queued call's mid, or the parked copy they replace), the one with the highest `n` stays. */
  const newest = new Map<string, { mid: string; n: number }>();
  const compare = (key: string, mid: string, n: number) => {
    const cur = newest.get(key);
    if (cur) out.add(n > cur.n ? cur.mid : mid);
    if (!cur || n > cur.n) newest.set(key, { mid, n });
  };
  for (const r of records) {
    const mid = String(r.mid);
    compare(mid.replace(RETRY, ""), mid, triesOf(mid));
    const l = linkOf(r);
    if (!l) continue;
    out.add(l.of);
    compare(` ${l.of}`, mid, l.n);
  }
  return out;
}

/** A replacement `e2eeRestoredMutations` sent, as the wrapper sees the client store it (by its envelope). */
type Replacement = {
  link: Link;
  /** The parked copy's place, and that it makes its document. */
  place: Pick<LinkedRecord, "e2eeBefore" | "e2eeGenId">;
  /** The client's mid for it, once the client stored (or tried to store) it: it went out after that. */
  mid?: string;
  /** Its store settled (true: on disk, linked). */
  onPut(ok: boolean): void;
  /** The handler decided about the parked copy: the client's removal of this record waits for it. */
  settled: Promise<void>;
};

/**
 * What `e2eeRestoredMutations` shares with the storage wrapper it is given: removals of refused records held until
 * their durable copy is stored, and the replacements it sends (their store linked, their removal held). A replacement
 * is found by its envelope, or, sent in clear (a fresh id for a call of an "optional" table queued in clear), by its
 * document id (`byDocId`): it has no envelope, and the client may seal it on its way out under one the handler never saw.
 */
type Coordination = E2eeKeptCalls & {
  /** `reader`. */
  read(): Promise<LinkedRecord[]>;
  /** Every call this tab's client was given or made, by `callOf`, in order. */
  calls: Map<string, Call>;
  /** The waits of `e2eeRestoredMutations`, checked again when a call has ended. */
  waiting: Set<() => void>;
  holds: Map<string, Promise<boolean>>; replacing: WeakMap<object, Replacement>; byDocId: Map<string, Replacement>; byMid: Map<string, Replacement> };

/** The key of `args`' document id for `byDocId` (undefined: the function names no id, or the args hold none). */
const docIdKey = (e2ee: E2eeClient, r: { fn: string; shard: string; args?: Record<string, unknown> }): string | undefined => {
  const id = docOf(e2ee, r);
  return typeof id === "string" ? JSON.stringify([r.shard, r.fn, id]) : undefined;
};
/**
 * One of them. `open`: the client has it to send, and its envelope replaces every encrypted field of the document. `over`: why no earlier
 * call of its document is sent any more (it ran, or may have; or the app discarded it). `parked`: refused as stale, stored again by then.
 */
type Call = { doc: unknown; r: PendingMutationRecord; open: boolean; over?: unknown; parked?: Promise<unknown> | undefined };
const wake = (w: Set<() => void>) => w.forEach((check) => check());

/** The calls of `r`'s document that were made before it are not to be written over it: marked on disk (`e2eePassed`), whichever tab has them. */
async function passEarlier(e2ee: E2eeClient, co: Coordination, r: PendingMutationRecord): Promise<void> {
  // (Nothing was made before the document.)
  if (isCreate(r)) return;
  const [doc, call] = [docKey(e2ee, r), callOf(r)];
  // The mids they are kept under: their own, when the storage did not take the copy.
  const kept = await Promise.all([...co.calls.values()].map((c) => c.doc === doc && c.parked));
  // (Of a call that another tab has removed by now, the order is the one it was loaded in.)
  const known = [...co.calls.keys()];
  for (const x of await co.read()) {
    if (callOf(x) === call) return;
    if (x.e2eePassed || docKey(e2ee, x) !== doc || isCreate(x) || !(RETRY.test(x.mid) || kept.includes(x.mid)) || !samePerson(x, r)) continue;
    if (known.indexOf(callOf(x)) > known.indexOf(call)) continue;
    // (Once for all who share the read.)
    if (!marks.has(x))
      marks.set(x, alone(x.mid, async () => {
        const on = await onDisk(co.inner, x, [x.mid]);
        if (on && !on.e2eePassed) await co.inner.put({ ...on, e2eePassed: true } as LinkedRecord);
      }));
    await marks.get(x);
  }
}
const marks = new WeakMap<LinkedRecord, Promise<void>>();
/**
 * The records on disk, in order, as they are after the call. Whoever asks before a read has begun shares it, and the next one begins when it has
 * ended: 200 calls that are answered together read the queue a few times, not 200.
 */
const reader = (inner: PendingStorage): (() => Promise<LinkedRecord[]>) => {
  let last: Promise<unknown> = Promise.resolve();
  let next: Promise<LinkedRecord[]> | undefined;
  return () => {
    next ??= last.then(async () => ((next = undefined), inOrder(await inner.load())));
    last = next.catch(() => {});
    return next;
  };
};
/** Nothing of `doc` waits any more: its calls are forgotten. */
const forget = (co: Coordination, doc: unknown) => {
  const all = [...co.calls].filter(([, c]) => c.doc === doc);
  if (!all.some(([, c]) => c.open || c.parked)) for (const [k] of all) co.calls.delete(k);
};
const COORDINATION = new WeakMap<PendingStorage, Coordination>();

/** `value` without plaintext (`assertNoPlaintext`), as a boolean. */
const clean = (e2ee: E2eeClient, value: unknown): boolean => {
  try {
    assertNoPlaintext(e2ee, value);
    return true;
  } catch {
    return false;
  }
};

/** The offline `StorageAdapter` `inner` with the E2EE boundary, search feed and epoch revalidation (module comment). */
export function e2eeOfflineStorage<S extends StorageAdapter>(inner: S, o: E2eeOfflineOptions): StorageAdapter {
  const e2ee = o.e2ee;
  if (!e2ee || !inner) throw invalidInput("offline", "type");
  const feeds = (o.search ?? []).map((s) => ({ ...s, fns: new Set(typeof s.fn === "string" ? [s.fn] : s.fn) }));
  const pending = inner.persistPending;
  const co: Coordination = { inner: pending, read: reader(pending), onRefused: o.onRefused, calls: new Map(), waiting: new Set(), holds: new Map(), replacing: new WeakMap(), byDocId: new Map(), byMid: new Map() };
  /** The next `load()` is a client's at its start. Any other one (the app's, to show the queue) says nothing of what this client sends. */
  let starts = true;
  /** The client does not send this one any more. Whether it had it to send. */
  const ended = async (mid: string): Promise<boolean | undefined> => {
    const c = [...co.calls.values()].find((x) => x.r.mid === mid);
    // It ran, or nobody knows: the earlier ones are marked before this one leaves the disk. (Not marked: it stays, and is not acknowledged.)
    const sent = c?.open;
    if (c && sent)
      try {
        if (!e2ee.refused.has(c.r.args._e2ee as object)) {
          c.over ??= policyRefused("superseded");
          await passEarlier(e2ee, co, c.r);
        }
      } finally {
        c.open = false;
        wake(co.waiting);
      }
    if (c) forget(co, c.doc);
    return sent;
  };
  const persistPending: PendingStorage = {
    // (Only read: what `load` does to a stale one would leave the client with an envelope that is not the disk's.)
    ...(pending.has && {
      has: async (mids: readonly string[]) => {
        const there = await pending.has!(mids);
        // Another tab settled them.
        for (const mid of mids) if (!there.includes(mid)) await ended(mid).catch(() => {});
        return there;
      },
    }),
    getClientId: () => ((starts = true), pending.getClientId()),
    setClientId: (id) => pending.setClientId(id),
    load: async () => {
      const mine = starts;
      starts = false;
      // The boundary holds on the way back too: a record with plaintext (written before this wrapper, or by a build
      // without it) is removed from the disk and never handed out.
      let on = await pending.load();
      if (on.some(sealed(e2ee)) && o.waitForUnlockMs) {
        // Read again after the wait: another tab may have finished one meanwhile (sent as a new mutation).
        await nextSession(e2ee, () => !e2ee.locked, o.waitForUnlockMs);
        on = await pending.load();
      }
      const loaded = inOrder(on).map((r) => withOrg(r));
      // (Before the calls made in this session, if there are some by now. Open until it is known which are handed out.)
      const made = new Map(co.calls);
      if (mine) {
        co.calls = new Map(loaded.map((r) => [callOf(r), { doc: docKey(e2ee, r), r, open: true }]));
        for (const [k, c] of made) co.calls.set(k, c);
      }
      const gone = superseded(loaded);
      // Refused in an earlier session and kept for the app: never sent again, whatever else is on disk.
      const refused = e2ee.blobs?.kept(e2ee, co, loaded);
      const kept: PendingMutationRecord[] = [];
      for (const r of loaded) {
        if (refused?.has(r.mid)) continue;
        if (gone.has(r.mid) || refused?.has(linkOf(r)?.of ?? "")) {
          // Replaced by a record stored after it (a crash before its removal): never run as a second execution.
          await removeQuietly(pending, r.mid);
          continue;
        }
        try {
          // Marked in flight, its replacement not on disk: the client sends before its store lands, so that one may
          // have run. Dropped and reported, never a second execution.
          if ((r as LinkedRecord).e2eeSending === true) throw policyRefused("replay");
          assertSealedRecord(e2ee, r);
        } catch (e) {
          await removeQuietly(pending, r.mid);
          o.onRefused?.(r, e);
          continue;
        }
        kept.push(r);
      }
      const out = await revalidate(e2ee, pending, kept, o);
      if (mine)
        for (const r of loaded) {
          const k = callOf(r);
          const c = co.calls.get(k);
          if (!c || made.has(k)) continue;
          c.r = out.find((x) => callOf(x) === k) ?? r;
          c.open = out.includes(c.r) && sealed(e2ee)(c.r);
        }
      return out;
    },
    put: (given) => {
      // Refused synchronously, before the inner storage sees anything.
      assertSealedRecord(e2ee, given);
      // Whose generated id this is (kept with the record: a restart has only the wire args).
      const origin = e2ee.generatedOrigin(given.args);
      const r = withOrg(origin ? ({ ...given, e2eeGenId: origin } as LinkedRecord) : given, e2ee.orgOf(given.args));
      const env = r.args?._e2ee;
      const idKey = docIdKey(e2ee, r);
      const rep = co.replacing.get(env as object) ?? co.byDocId.get(idKey!);
      if (!rep) {
        const c = co.calls.get(r.mid);
        if (c) c.r = r;
        // Made in this session.
        else if (!RETRY.test(r.mid)) co.calls.set(r.mid, { doc: docKey(e2ee, r), r, open: sealed(e2ee)(r) });
        return pending.put(r);
      }
      // A replacement: stored with its link to the parked copy, its removal held until the handler decided.
      rep.mid = r.mid;
      co.byMid.set(r.mid, rep);
      return (async () => pending.put({ ...r, e2eeRetry: rep.link, ...rep.place } as LinkedRecord))().then(
        () => rep.onPut(true),
        (e: unknown) => {
          rep.onPut(false);
          throw e;
        },
      );
    },
    remove: async (mid) => {
      // A refused restored record: removed only once its durable copy is stored (`e2eeRestoredMutations`).
      const k = String(mid);
      const sent = await ended(mid);
      const h = co.holds.get(k);
      if (h) {
        co.holds.delete(k);
        if (!(await h)) return;
      }
      // A replacement: removed once the parked copy is gone (accepted) or kept (refused as stale, sent again).
      const rep = co.byMid.get(k);
      if (rep) {
        co.byMid.delete(k);
        await rep.settled;
      }
      // (A parked copy that the client sent as it is: a later call may be marking it.)
      return sent && RETRY.test(k) ? alone(k, async () => pending.remove(mid)) : pending.remove(mid);
    },
  };
  COORDINATION.set(persistPending, co);
  // Local results: what the inner store holds must be ciphertext too (plaintext there: no local value, never shown).
  const local = (r: LocalQueryResult | undefined): LocalQueryResult | undefined => (r && clean(e2ee, r.value) ? r : undefined);
  const adapter: StorageAdapter = {
    load: () => ((starts = true), inner.load()),
    persistPending,
    applyPatch(update: QueryUpdate) {
      assertNoPlaintext(e2ee, update.value);
      const r = inner.applyPatch(update);
      for (const f of feeds) {
        if (!f.fns.has(update.fn)) continue;
        f.indexer.trackUpdate(update, f.complete ? { complete: true } : {}).catch((e: unknown) => o.onSearchError?.(e));
      }
      return r;
    },
    runQueryLocally: (req: LocalQueryRequest) => {
      const r = inner.runQueryLocally(req);
      return r && typeof (r as Promise<unknown>).then === "function" ? (r as Promise<LocalQueryResult | undefined>).then(local) : local(r as LocalQueryResult | undefined);
    },
  };
  if (inner.sync) Object.defineProperty(adapter, "sync", { get: (): readonly SyncSpec[] | undefined => inner.sync, enumerable: true });
  if (inner.watchQueryLocally) adapter.watchQueryLocally = (req: LocalQueryRequest, cb: (r: LocalQueryResult | undefined) => void, onError?: (e: Error) => void) => inner.watchQueryLocally!(req, (r) => cb(local(r)), onError);
  if (inner.setIdentity) adapter.setIdentity = (id) => inner.setIdentity!(id);
  if (inner.flush) adapter.flush = () => inner.flush!();
  if (inner.close) adapter.close = () => inner.close!();
  return adapter;
}

/** The part of `EmberClient` `e2eeRestoredMutations` uses. */
export interface MutatingClient {
  mutation(ref: never, args: never, opts?: never): Promise<unknown>;
}

/** How many times one logical mutation is sealed and sent again after `E2eeStaleEpoch` before it is given up (`onRefused`). */
const MAX_RETRIES = 3;

/**
 * `EmberClientOptions.onRestoredMutationResult` for E2EE (layer 3 of the module comment): a restored mutation the
 * server refused with `E2eeStaleEpoch` is
 * 1. PARKED at once: stored again as a new pending record (`<mid>.e2ee<n>`, its sealed args as they were), and the client's removal of the refused record held until that copy is stored (with the
 *    `storage` the client uses, `e2eeOfflineStorage`). A restart before the next step restores the copy (and the
 *    refusal comes back here): never lost while it waits for an unlock that lives only in memory;
 *    With several tabs on one storage each may hold the call: every step on the copy reads the disk again first, by one
 *    tab at a time (Web Locks), and a tab that finds it gone, in flight from another tab, or sealed again by one, does and says
 *    nothing more. So the `PendingStorage`'s `load()` must give every record, whenever it is called;
 * 2. once its org is unlocked (`e2eeOrg`; a record that does not say it, and that the unlocked org's keys do not open, waits for
 *    another; a start in which nothing was sealed does not count as a retry): refused (`onRefused`, `E2eePolicyRefused { identity }`, nothing sent) when the unlocked user is not
 *    the one that queued it (`record.identity.subject`; checked again right before it is sent); the org verified
 *    again (`verifyOrg`) when the server's `current` epoch is newer than the one the client holds (still older after
 *    that, or no `verifyOrg`: `onRefused` with the server's error, not sealed again under the same stale epoch);
 * 3. sealed again (`reseal`) and sent as a NEW mutation (a refused one never ran); its result to `onResult`. The
 *    client stores that replacement with a link to the parked copy (`{ of, n }`, through the wrapper), and the
 *    parked copy stays on disk until the server answered the replacement: accepted (or any answer but a stale
 *    refusal) → the parked copy removed BEFORE the client's removal of the replacement goes; refused again as stale
 *    → sealed and sent again (the parked copy still the durable one), up to `MAX_RETRIES` refusals of the same
 *    logical mutation (`n`, carried across restarts by the link and the `.e2ee<n>` suffix); rejected by the client
 *    before it was stored or sent (closed, args refused) → the parked copy kept for the next start. A restart that
 *    finds both drops the parked copy (the link): the replacement is resent under its own mid (the server's dedup),
 *    never the parked copy as a second execution. A replacement whose store failed drops the parked copy at once
 *    (at most once, as a client mutation whose store failed).
 * Not sealable again (`E2eeKeyMissing`: a removed member) → `onRefused(record, E2eePolicyRefused { epoch })`. A
 * restored record with a GENERATED id (`e2eeGenId`) refused with `DocumentExists { slot: true }` goes the same way,
 * sealed under a fresh id (`resealFreshId`) instead of a new epoch (see the module comment); that fresh id refused
 * with `E2eeStaleEpoch` takes step 2's verification before a fresh id is sealed again. Every other result
 * goes to `onResult`. A record without `identity` (a storage that does not keep it) is not compared.
 * The calls of one document go in the order they were made, one at a time, and none goes after a later one that ran: each waits for the
 * later ones that the client is sending (`Coordination.calls`), and is refused with `superseded` when one of them was not refused by the
 * server (`e2eePassed`, on disk before the later record goes), or with its `discarded` error (#793).
 * Without the wrapper (`storage` a plain `PendingStorage`) nothing links or holds, and no later call is waited for: the parked copy goes
 * once the replacement settled.
 */
export function e2eeRestoredMutations(o: {
  e2ee: E2eeClient;
  client: () => MutatingClient;
  /** The storage the client was given (`e2eeOfflineStorage(...)`), or its `persistPending`: where a refused record is parked. */
  storage: Pick<StorageAdapter, "persistPending"> | PendingStorage;
  /** The app's verification of the org (`E2eeClient.verifyOrg`'s callback), run when the server's epoch is newer. */
  verifyOrg?: () => Promise<E2eeVerifiedOrg>;
  onRefused?: E2eeOnRefused;
  onResult?: (record: PendingMutationRecord, result: { ok: true; value: unknown } | { ok: false; error: unknown }) => void;
}): (record: PendingMutationRecord, result: { ok: true; value: unknown } | { ok: false; error: unknown }) => void {
  const pending: PendingStorage | undefined = (o.storage as Pick<StorageAdapter, "persistPending">)?.persistPending ?? (o.storage as PendingStorage | undefined);
  if (!o.e2ee || typeof o.client !== "function" || typeof pending?.put !== "function") throw invalidInput("offline", "type");
  const co = COORDINATION.get(pending);
  const e2ee = o.e2ee;
  const isSealed = sealed(e2ee);
  if (co) co.onRefused = o.onRefused ?? co.onRefused;
  const stale = (e: unknown) => (e as { code?: unknown } | null)?.code === "E2eeStaleEpoch";
  const keep = (e: unknown, r: PendingMutationRecord) => {
    const stored = co && e2ee.blobs?.keep(e2ee, co, r, e);
    // Somebody hears of it.
    if (stored && !co.onRefused) o.onResult?.(r, { ok: false, error: e });
    return stored;
  };
  /**
   * The last call sealed again for each document: the next one waits for it, so two edits arrive in the order they were made.
   * `free`: it is over, or its org is not known and this session does not open it (another one may), and so is every one before it.
   */
  const last = new Map<unknown, { free(): boolean }>();
  const waiting = co?.waiting ?? new Set<() => void>();
  /**
   * Refused for its µs SLOT only (`DocumentExists { slot: true }`: another document holds that microsecond; this id
   * was never written) on an id the plugin generated (`e2eeGenId`) and that the error names. An exact id that exists
   * (`slot` absent) is never retried: the mutation may have run (at most once, even past the dedup window).
   */
  const slotTaken = (e: unknown, r: PendingMutationRecord): boolean => {
    const x = e as { code?: unknown; data?: { slot?: unknown; id?: unknown } } | null;
    if (x?.code !== "DocumentExists" || x.data?.slot !== true || !genIdOf(r)) return false;
    const id = docOf(e2ee, r);
    return typeof id === "string" && (x.data.id === undefined || x.data.id === id);
  };
  return (record, result) => {
    const err0 = result.ok ? undefined : result.error;
    const call = co?.calls.get(callOf(record));
    if (call && !result.ok) {
      const { code, outcome } = (err0 ?? {}) as { code?: unknown; outcome?: unknown };
      // Discarded: nor is anything made before it sent. Not known whether it ran: as if it had. The client closed: nobody knows yet. Else
      // nothing was written.
      if (code === "discarded") call.over = err0;
      else if (outcome !== "unknown" && code !== "closed") call.open = false;
      wake(waiting);
    }
    const slot = slotTaken(err0, record);
    const forApp = keep(err0, record);
    // (Stored under the same mid: the client's removal must not go through. Not stored, it goes: never sent again.)
    if (forApp) return void co!.holds.set(String(record.mid), forApp.then((ok) => !ok));
    if (!stale(err0) && !slot) return void o.onResult?.(record, result);
    // ---- synchronous (the client removes the refused record right after this returns): park it, hold the removal.
    const link = linkOf(record);
    // Refusals of this logical mutation so far (this one included): the link's count, or the parked copy's suffix.
    const { e2eeRetry: _l, e2eeSending: _s, e2eeHeld: held, ...rest } = record as LinkedRecord;
    const tries = Math.max(link?.n ?? 0, triesOf(link?.of ?? String(record.mid))) + (held ? 0 : 1) || 1;
    if (tries > MAX_RETRIES) return void o.onRefused?.(record, err0);
    const parked = `${callOf(record)}.e2ee${tries}`;
    /** Another tab answers for this call: it finished it (nothing of it is on disk), has it in flight, or sealed it again. Nothing more here. */
    let taken = false;
    /** Nothing of this call is left to send. */
    let over = false;
    /** The parked copy as this tab wrote it: in flight, held, or neither. With the wrapper only (it reads the marks). */
    let marked: "e2eeSending" | "e2eeHeld" | undefined;
    const doc = docKey(e2ee, record);
    /** The disk has a later call that this tab's client does not: another tab made it, and it may run at any moment. */
    let others = false;
    /** The disk again (under `alone`): what this tab has in memory may be long done. */
    const look = async (...mids: string[]) => {
      if (!co) return;
      const all = inOrder(await co.inner.load());
      const copy = await onDisk(co.inner, record, mids, marked === "e2eeSending", all);
      over ||= copy === undefined;
      if (!copy) return void (taken = true);
      if (copy.e2eePassed) rest.e2eePassed = true;
      const later = all.slice(all.indexOf(copy) + 1).filter((x) => docKey(e2ee, x) === doc);
      delete rest.e2eeBefore;
      if (later.length) rest.e2eeBefore = later.map(callOf).slice(0, 64);
      others = !isCreate(record) && later.some((x) => isSealed(x) && samePerson(x, record) && !linkOf(x) && !RETRY.test(x.mid) && !co.calls.has(x.mid));
    };
    const write = async (mid: string, on?: typeof marked) => pending.put({ ...rest, mid, ...(on && { [on]: true }) });
    /** The parked copy cannot be read: left to the next start. */
    const leave = () => void (taken = true);
    const put = alone(parked, async () => {
      await look(parked, record.mid);
      if (!taken) await write(parked, co && "e2eeHeld");
      marked = "e2eeHeld";
      return parked;
    }).catch(
      // Not stored (or the disk not read): with the wrapper the refused record stays on disk instead (its removal is not let through).
      () => (co ? record.mid : null),
    );
    // (Another tab's: it removes it itself, once it is done.)
    co?.holds.set(String(record.mid), put.then((kept) => !taken && kept !== record.mid));
    /** The session in which a call of an org that is not known did not open: another one is waited for. */
    let tried: number | undefined;
    const before = last.get(doc);
    const free = () => before?.free() ?? true;
    last.set(doc, { free: () => (over || tried === e2ee.generation) && free() });
    if (call) call.parked = put;
    /** The calls of its document that were made after it and that the client sends itself. */
    const later = () => {
      const all = call && !isCreate(record) ? [...co!.calls.values()] : [];
      return all.slice(all.indexOf(call!) + 1).filter((c) => c.doc === doc && samePerson(c.r, record));
    };
    /** Why it is not sent any more, whatever its org: a later one went first. */
    const why = () => later().find((c) => c.over)?.over ?? (rest.e2eePassed && policyRefused("superseded"));
    void (async () => {
      const kept = await put;
      let dropped = kept === null;
      const drop = async (): Promise<boolean> => {
        if (dropped) return true;
        dropped = true;
        return (dropped = await removeQuietly(pending, kept!));
      };
      const mark = async (on?: typeof marked): Promise<void> => {
        const sending = on === "e2eeSending";
        // (In flight again: looked at again, a tab that started meanwhile may have taken the copy.)
        if (!co || dropped || (marked === on && !sending)) return;
        await alone(kept!, async () => {
          await look(kept!).catch(leave);
          if (sending && others) rest.e2eePassed = true;
          if (taken || marked === on) return;
          // (Not to be sent: that is what is stored, and a failure to store it changes nothing here.)
          if (sending && rest.e2eePassed) return write(kept!, marked).catch(() => {});
          try {
            await write(kept!, on);
            marked = on;
          } catch {
            // Sent without the mark only once the copy is gone (at most once, as a client mutation whose store failed).
            if (sending && !(await drop())) leave();
          }
        });
      };
      const refuse = async (e: unknown, opened?: E2eeRefusedCall) => {
        await alone(kept!, async () => {
          if (!dropped) await look(kept!).catch(leave);
          if (!taken) await drop();
        });
        if (!taken) o.onRefused?.(record, e, opened);
      };
      const origin = genIdOf(record);
      // (A fresh id is generated only as who generated the first one.)
      const owner = record.identity?.subject ?? (slot ? origin!.userId : undefined);
      const mine = () => owner === undefined || owner === e2ee.getState().userId;
      let err = err0;
      let n = tries;
      const org = rest.e2eeOrg;
      let sealed = false;
      const waits = async (): Promise<boolean> => {
        const gen = e2ee.generation;
        if (slot || !co || !(await elsewhere(e2ee, record))) return false;
        tried = gen;
        wake(waiting);
        return true;
      };
      // (Another user's session is not waited out: `mine`.)
      const here = () => !e2ee.locked && (!mine() || (free() && !later().some((c) => c.open) && (org === undefined ? e2ee.generation !== tried : e2ee.getState().orgId === org)));
      while (!taken) {
        // Refused while locked (the boot's usual case) or with another org unlocked: sealed again once its org is. Not in flight meanwhile.
        if (!here()) {
          await mark(sealed ? undefined : "e2eeHeld");
          await nextSession(e2ee, here, undefined, waiting);
        }
        if (!mine()) return refuse(policyRefused("identity"));
        let args: Record<string, unknown>;
        let chainGen: number | null;
        try {
          const passed = why();
          if (passed) {
            const opened = e2ee.blobs ? await e2ee.blobs.open(e2ee, record) : { args: (await e2ee.unseal(record, record.args))!.plain, keptBodies: [] };
            return refuse(passed, opened);
          }
          // The server knows a newer epoch (of the scope, or of the one its fresh id was sealed under: it rotated meanwhile): the org
          // verified again first, else this seals under the same stale epoch.
          const said = (err as { data?: { scope?: unknown; current?: unknown } } | null)?.data;
          const scope = slot ? said?.scope : e2ee.sealedEpoch(record.fn, record.args)?.scope;
          // (`current` missing: not behind.)
          const behind = () => stale(err) && typeof scope === "string" && (e2ee.scopeEpoch(scope) ?? 0) < (said?.current as number);
          if (behind()) {
            if (o.verifyOrg) await e2ee.verifyOrg(o.verifyOrg);
            if (behind()) {
              if (await waits()) continue;
              return refuse(err);
            }
          }
          chainGen = e2ee.getState().chainGen;
          const call = { fn: record.fn, shard: record.shard };
          // Its µs slot is taken: the same fields under a fresh generated id, as the identity that queued it only.
          args = await (slot ? e2ee.resealFreshId(call, record.args, origin!) : e2ee.reseal(call, record.args));
          sealed = true;
        } catch (e) {
          // Locked meanwhile: wait for the next unlock.
          if (isOwnErrorCode(e, "E2eeLocked") || (await waits())) continue;
          return refuse(isOwnErrorCode(e, "E2eeKeyMissing") ? policyRefused("epoch") : e);
        }
        // Marked in flight BEFORE it can be sent (the client sends before its store of the replacement lands): a
        // restart that finds the mark without the replacement never runs the copy too.
        if (co && before) await passEarlier(e2ee, co, record).catch(leave);
        if (!taken) await mark("e2eeSending");
        // ---- synchronous: whoever is unlocked now is who it is sent as. The mark awaited the storage: a re-unlock is
        // fine; another user or org, or the org's chain reset, is as if it had come before the call was sealed. Not another tab's.
        const no = () => taken || !!why() || !mine() || !here() || chainGen !== e2ee.getState().chainGen;
        if (no()) continue;
        // Asked again when its turn comes, right before the client stores and sends it: an edit that was still being sealed goes first.
        let again = false;
        // Sealed, or in clear (a fresh id for a call of an "optional" table queued in clear): no envelope to key it by.
        const env = isObj(args._e2ee) ? args._e2ee : undefined;
        if (env)
          e2ee.gates.set(env, () => {
            if ((again = no())) throw policyRefused("superseded");
          });
        const idKey = env ? undefined : docIdKey(e2ee, { fn: record.fn, shard: record.shard, args });
        /** Where the parked copy is: under its own mid, or the refused record's when the storage did not take it. */
        const at = kept ?? parked;
        let decide!: () => void;
        const rep: Replacement = {
          link: { of: at, n },
          place: { ...(rest.e2eeBefore && { e2eeBefore: rest.e2eeBefore }), ...(origin && { e2eeGenId: origin }) },
          // Its store failed: the parked copy goes now (at most once: what the client did not store, a restart must not run).
          onPut: (ok) => void (ok || alone(at, drop)),
          settled: new Promise<void>((r) => (decide = r)),
        };
        if (env) co?.replacing.set(env, rep);
        if (idKey !== undefined) co?.byDocId.set(idKey, rep);
        let out: { ok: true; value: unknown } | { ok: false; error: unknown };
        try {
          out = { ok: true, value: await o.client().mutation(unsafeRef<"mutation">(record.fn) as never, args as never, { shard: record.shard } as never) };
        } catch (e) {
          out = { ok: false, error: e };
        }
        if (env) co?.replacing.delete(env);
        if (co?.byDocId.get(idKey!) === rep) co.byDocId.delete(idKey!);
        // Nothing was stored or sent.
        if (again) {
          decide();
          continue;
        }
        // Refused as stale again, or its fresh id's slot taken again or refused as stale (it never ran): its removal
        // goes, the parked copy stays, sealed and sent again (an exact id that exists is an answer, never retried).
        if (!out.ok && (stale(out.error) || (slot && slotTaken(out.error, { ...record, args })))) {
          decide();
          if (++n > MAX_RETRIES) return refuse(out.error);
          err = out.error;
          continue;
        }
        // Its body was replaced meanwhile: the parked copy becomes the one that is kept for the app.
        const refused = out.ok ? undefined : keep(out.error, { ...rest, mid: at });
        if (refused) {
          await refused;
          return decide();
        }
        if (co && rep.mid === undefined) {
          // Rejected by the client before it was stored or sent: the parked copy stays (not in flight) for the next start.
          decide();
          await mark();
          return void o.onResult?.(record, out);
        }
        // Answered (or dropped after it was stored): the parked copy goes first, then the client's removal of this one.
        await alone(at, drop);
        decide();
        return void o.onResult?.(record, out);
      }
    })().finally(() => {
      over ||= !taken;
      if (call) {
        call.parked = undefined;
        forget(co!, doc);
      }
      wake(waiting);
    });
  };
}

// ------------------------------------------------------------------------------------------------ React Native

/** The part of an expo-sqlite database `sqlcipherOpen` uses. */
export interface SqlcipherDatabase {
  execSync(sql: string): void;
  getAllSync(sql: string, params: never[]): unknown[];
  closeSync?(): void;
}

/**
 * expo-sqlite's `openDatabaseSync` with SQLCipher (expo-sqlite's config plugin `useSQLCipher: true`): every database
 * keyed with `key` (32 bytes; copied) before any other statement, then checked: no `cipher_version` (a build without
 * SQLCipher) or a wrong key (the file does not read) closes it and throws `E2eeInvalidInput { offline }`. Never a
 * database in clear.
 */
export function sqlcipherOpen<D extends SqlcipherDatabase>(openDatabaseSync: (name: string) => D, key: Uint8Array): (name: string) => D {
  assertBytes(key, 32, "key");
  const k = new Uint8Array(key);
  return (name: string) => {
    const db = openDatabaseSync(name);
    try {
      db.execSync(`PRAGMA key = "x'${hex(k)}'"`);
      const v = db.getAllSync("PRAGMA cipher_version", []) as Record<string, unknown>[];
      if (!v.length || !Object.values(v[0] ?? {}).some((x) => typeof x === "string" && x.length > 0)) throw invalidInput("offline", "suite");
      // A wrong key fails here ("file is not a database").
      db.getAllSync("SELECT count(*) FROM sqlite_master", []);
      return db;
    } catch (e) {
      try {
        db.closeSync?.();
      } catch {
        // ignore
      }
      throw isOwnErrorCode(e, "E2eeInvalidInput") ? e : invalidInput("offline", "mismatch");
    }
  };
}
