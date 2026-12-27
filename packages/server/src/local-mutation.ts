// Mutations run on the client (PLAN §10 "Deferred", Brigade RFC 0016 gap G5). The same `mutation(...)`
// handler the server registers runs over a writable overlay of a local replica, so a client gets an optimistic
// result without a hand-written update per query: the overlay's documents are what local queries then read.
//
// - `overlayReader(base, schema)` is a `LocalReader` with writes on top: `put`/`remove` per document; `scan` merges
//   the overlay into the base's index ranges with the server's key encoding, so `QueryImpl` sees one consistent set.
// - `runLocalMutation` runs a handler over an overlay: `ctx.db` reads see its own writes; `insert`/`patch`/`replace`/
//   `delete`/`increment` validate like the engine (system fields, the table's document shape); `ctx.scheduler`
//   records jobs without running them (the server runs its own); `ctx.random` is seeded. `ctx.storage`,
//   `ctx.runQuery` and `ctx.runMutation` throw `OfflineUnsupported`. Ids of inserted documents are local: the
//   server makes its own, and its confirmed result replaces the optimistic one.
// - Triggers (`ember/triggers.ts`) do not run here: what they write reaches the client with the server's result.

import { compareBytes, encodeKey, validate, withDefaults, type ObjectShape } from "@freecorps/ember-values";
import type { SchemaManifest } from "./schema.ts";
import { writeShapeOf } from "./variants.ts";
import { indexKey, readSetFields, readSetSparse } from "./ddl.ts";
import { EmberError } from "./errors.ts";
import { answerOf, handOver } from "./hand-over.ts";
import { authApi, failApi, isRegisteredFunction, type AnyRegisteredFunction } from "./functions.ts";
import type { ForeignIds } from "./foreignIds.ts";
import { idOfTable, isTableFirst } from "./table-first.ts";
import { idMicros, isMaxIdAge, makeId, seededRandom, suppliedIdOutOfWindow } from "./ids.ts";
import { checkE2eeDoc, e2eeArgsPlan, e2eeArgsShape, E2EE_FIELD, e2eeFunctionProblem, e2eePlan, isE2eeSystemField, isEncryptedDoc, type E2eeWritePlan } from "./e2ee.ts";
import { bodyAt, checkBodies, keptBodies } from "./e2ee-bodies.ts";
import { blobPlan, mapBlobs, noteBodies, shapeHasBlobs, type KnownBodies } from "./blobs.ts";
import { shapeHasFiles } from "./files.ts";
import { decodeRow, tableLayout } from "./layout.ts";
import { localIds, OFFLINE_UNSUPPORTED, type LocalReader, type LocalRowChange, type LocalSchema } from "./local.ts";
import { QueryImpl, type QueryEnv, type ScannedRow, type TableRuntime } from "./query.ts";
import type { Doc, Identity, ReadSet } from "./types.ts";
import { DEFAULT_LIMITS } from "./limits.ts";
import { localAuthCommands } from "./auth-commands.ts";
import { syncRun } from "./sync-value.ts";
import { localTxn } from "./txn.ts";

const unsupported = (what: string) => new EmberError(OFFLINE_UNSUPPORTED, `${what} is not available in mutations run on the client`);

/** A `LocalReader` with document writes on top (`null` = deleted here). */
export interface OverlayReader extends LocalReader {
  put(table: string, doc: Doc): void;
  remove(table: string, id: string): void;
  /** The documents this overlay changed, as `{ table, id, before, after }`, in write order (one per document). */
  changes(): LocalRowChange[];
}

export function overlayReader(base: LocalReader, schema: LocalSchema): OverlayReader & { savepoint<T>(op: () => T): T } {
  const m = schema.manifest;
  // table → id → doc (null: deleted)
  const writes = new Map<string, Map<string, Doc | null>>();
  const before = new Map<string, { table: string; id: string; before: Doc | null }>();
  // While a savepoint is open: what each write replaced (`own` absent: undefined), undone when it throws.
  let journal: Array<{ table: string; id: string; prev: Doc | null | undefined; remembered: boolean }> | null = null;
  const journaled = (table: string, id: string) => {
    if (journal) journal.push({ table, id, prev: writes.get(table)?.get(id), remembered: before.has(`${table}\u0000${id}`) });
  };
  const own = (table: string) => {
    let t = writes.get(table);
    if (!t) writes.set(table, (t = new Map()));
    return t;
  };
  const get = (table: string, id: string): Doc | null => {
    const w = writes.get(table);
    if (w?.has(id)) return w.get(id) ?? null;
    return base.get(table, id);
  };
  const remember = (table: string, id: string) => {
    const k = `${table}\u0000${id}`;
    if (!before.has(k)) before.set(k, { table, id, before: get(table, id) });
  };
  return {
    get,
    put(table, doc) {
      journaled(table, doc._id as string);
      remember(table, doc._id as string);
      own(table).set(doc._id as string, doc);
    },
    remove(table, id) {
      journaled(table, id);
      remember(table, id);
      own(table).set(id, null);
    },
    savepoint<T>(op: () => T): T {
      const outer = journal;
      const mine: NonNullable<typeof journal> = (journal = []);
      try {
        return op();
      } catch (e) {
        for (let i = mine.length - 1; i >= 0; i--) {
          const { table, id, prev, remembered } = mine[i]!;
          if (prev === undefined) writes.get(table)?.delete(id);
          else own(table).set(id, prev);
          if (!remembered) before.delete(`${table}\u0000${id}`);
        }
        mine.length = 0;
        throw e;
      } finally {
        // A nested savepoint's writes belong to the outer one too (undone if it throws later).
        journal = outer;
        if (outer) outer.push(...mine);
      }
    },
    changes() {
      return [...before.values()].map((b) => ({ table: b.table, id: b.id, before: b.before, after: get(b.table, b.id) }));
    },
    scan(table, index, lo, hi, asc, limit) {
      const w = writes.get(table);
      if (!w?.size) return base.scan(table, index, lo, hi, asc, limit);
      const fields = readSetFields(m, table, index);
      if (!fields) throw new EmberError("ValidationError", `Unknown index ${table}.${index}`);
      // The base's rows of this range, minus those the overlay rewrote; then the overlay's own, keyed the same way.
      const rows: ScannedRow[] = base.scan(table, index, lo, hi, asc, limit + w.size).filter((r) => !w.has(r.doc._id as string));
      const sparse = readSetSparse(m, table, index);
      for (const doc of w.values()) {
        if (!doc) continue;
        // A sparse index: a document missing one of its fields is not in it.
        const key = indexKey(doc, fields, sparse);
        if (key && compareBytes(key, lo) >= 0 && compareBytes(key, hi) < 0) rows.push({ key, doc });
      }
      // Key order (ties by id, as the index's own order would place equal keys), then the direction asked.
      rows.sort((x, y) => compareBytes(x.key, y.key) || (String(x.doc._id) < String(y.doc._id) ? -1 : String(x.doc._id) > String(y.doc._id) ? 1 : 0));
      if (!asc) rows.reverse();
      return rows.slice(0, limit);
    },
    ...(base.pluginQuery ? { pluginQuery: base.pluginQuery.bind(base) } : {}),
  };
}

/** The id of a body that an optimistic mutation wrote, until the server has it. What follows comes from the seed, as a row's id: the same at each replay. */
const PENDING_BLOB = "pending:";

export type LocalMutationOptions = {
  schema: LocalSchema;
  /** The overlay the mutation writes into (`overlayReader(replica, schema)`). */
  reader: OverlayReader;
  identity?: Identity | null;
  now?: number;
  /** `ctx.random` (default: seeded from `seed`). */
  random?: () => number;
  /** Seed of the default `ctx.random` (the same seed replays the same values). */
  seed?: number;
  /** The `_creationTime` of the last document inserted before this run: its own inserts come after it, as the engine's do. */
  lastCreationTime?: number;
  /** Documents read per run (default: the function's `limits.documentsRead`, else 16 384, like the server). */
  rowsRead?: number;
  /** The shard's table-number map of imported foreign ids (see `LocalQueryOptions.foreignIds`). */
  foreignIds?: ForeignIds;
  /** `insert(table, doc, { id })`: the oldest id accepted, in ms behind `now` (the engine's `maxIdAgeMs`; default `MAX_ID_AGE_MS`). */
  maxIdAgeMs?: number;
};

/** A locally runnable mutation: a public `mutation(...)` definition. */
export function assertLocalMutation(name: string, fn: unknown): asserts fn is AnyRegisteredFunction {
  if (!isRegisteredFunction(fn) || fn.type !== "mutation") throw new EmberError("InvalidFunction", `${name}: only mutation() definitions can run on the client`);
  if ((fn as AnyRegisteredFunction).visibility !== "public") throw new EmberError("InvalidFunction", `${name}: internal mutations cannot run on the client`);
}

/**
 * Runs a registered mutation handler over an overlay of a replica. Synchronous; throws like `engine.runMutation`
 * (a throw leaves the overlay as it was: writes go to a private layer first). Returns the handler's value and the
 * documents it changed (and `lastCreationTime`, for the next run's option).
 */
export function runLocalMutation(fn: AnyRegisteredFunction, args: unknown, o: LocalMutationOptions): { value: unknown; changes: LocalRowChange[]; jobs: Array<{ id: string; fn: string; args: unknown; runAt: number }>; lastCreationTime: number } {
  assertLocalMutation("(local)", fn);
  if (o.maxIdAgeMs !== undefined && !isMaxIdAge(o.maxIdAgeMs)) throw new Error("runLocalMutation: maxIdAgeMs is a finite number of ms >= 0");
  const m = o.schema.manifest;
  const { tableOfId, acceptId, mayBeOf } = localIds(m, o.foreignIds, (t, id) => o.reader.get(t, id));
  // `mutation({ e2ee })`: the same args check as the engine (e2ee.ts).
  const argsShape = fn.e2ee ? localE2eeArgs(fn, o.schema.manifest, args) : fn.args;
  // (A copy: a pending mutation runs again over each new state, with the arguments that are also to be sent.)
  const a = withDefaults(argsShape, handOver(args ?? {}));
  const ra = validate(argsShape, a, { tableOfId, acceptId });
  if (!ra.ok) throw new EmberError("ValidationError", `Invalid arguments: ${ra.path}: ${ra.message}`, { path: ra.path, issues: [{ path: ra.path, message: ra.message }] });
  const now = o.now ?? Date.now();
  const random = o.random ?? seededRandom(o.seed ?? Math.floor(now));
  // Writes go to a private layer over the caller's overlay; only a handler that returns commits them.
  const layer = overlayReader(o.reader, o.schema);
  // A replica counts documents (it has no SQLite rows to bill): the function's own `limits.documentsRead`, else the
  // default (the project's `defineApp({ limits })` is not known on the client).
  const limit = o.rowsRead ?? fn.limits?.documentsRead ?? DEFAULT_LIMITS.documentsRead;
  let read = 0;
  const count = (n: number) => {
    read += n;
    if (read > limit) throw new EmberError("TooManyDocumentsRead", `Too many documents read in one transaction (limit ${limit})`);
  };
  const runtimes = new Map<string, TableRuntime>();
  /** `.e2ee()` tables' write checks (e2ee.ts), as the engine runs them. */
  const plans = new Map<string, E2eeWritePlan>();
  const table = (name: string): TableRuntime => {
    let t = runtimes.get(name);
    if (!t) {
      const tm = m.tables[name];
      if (!tm) throw new EmberError("ValidationError", `Unknown table ${JSON.stringify(name)}`);
      const layout = tableLayout(name, tm);
      t = { name, manifest: tm, layout, decode: (row) => decodeRow(layout, row) };
      runtimes.set(name, t);
      if (tm.e2ee) plans.set(name, e2eePlan(name, tm.document, tm.e2ee, shapeHasFiles(tm.document)));
    }
    return t;
  };
  /** The table's plan when it has a `v.blob()` among its encrypted fields, whose rules a write then follows as on the server (e2ee-bodies.ts). */
  const sealedBodies = (name: string): E2eeWritePlan | undefined => {
    const plan = (table(name), plans.get(name));
    return plan?.bodies.size ? plan : undefined;
  };
  const known: KnownBodies = new Map();
  /** `checkBodies`, for every `.e2ee()` table. */
  const checkNames = (name: string, id: string | undefined, before: Doc | undefined, given: Record<string, unknown>, after: Record<string, unknown>): void => {
    const plan = (table(name), plans.get(name));
    if (plan) checkBodies(plan, id, before, given, after, known);
  };
  /** `doc`, its sealed bodies noted: a write may keep or copy those of the documents this call has read. */
  const saw = (name: string, doc: Doc): Doc => {
    const plan = sealedBodies(name);
    if (plan) noteBodies(known, blobPlan([plan.document])!, doc, (path) => bodyAt(doc, path, plan.bodies));
    return doc;
  };
  const readSet: ReadSet = [];
  const getById = (id: string): Doc | null => {
    if (typeof id !== "string") throw new EmberError("ValidationError", "db.get() needs an id string");
    const t = tableOfId(id);
    if (!t) return null;
    const doc = layer.get(t, id);
    count(doc ? 1 : 0);
    if (doc) saw(t, doc);
    // (The handler's own: this one is the overlay's, whose changes the queries then read.)
    return handOver(doc) as Doc | null;
  };
  const env: QueryEnv = {
    scan: (t, index, lo, hi, asc, n) => {
      const rows = layer.scan(t.name, index, lo, hi, asc, n);
      count(rows.length);
      // (Named: `key` is a getter of the class of a SQL row, which a spread leaves out.)
      return rows.map((r) => ({ key: r.key, doc: handOver(saw(t.name, r.doc)) as Doc }));
    },
    pluginQuery: (kind, t, spec, arg) => {
      if (!layer.pluginQuery) throw unsupported(`${kind.kind} index ${t.name}.${spec.name}`);
      const out = layer.pluginQuery(t.name, kind, spec, arg);
      count(out.docs.length);
      return { ...out, docs: out.docs.map((d) => handOver(saw(t.name, d as Doc)) as (typeof out.docs)[number]) };
    },
    table,
    readSet,
    isStaged: () => false,
    kinds: o.schema.indexKinds,
    getById,
  };
  /** `patching`: a patch (where `_e2ee: undefined` would remove the envelope: refused, decrypting is a replace). */
  const checkFields = (value: unknown, current?: Doc, name?: string, patching = false): Record<string, unknown> => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new EmberError("ValidationError", "Expected a document object");
    const out: Record<string, unknown> = {};
    const plan = name === undefined ? undefined : (table(name), plans.get(name));
    for (const [k, x] of Object.entries(value)) {
      if (k.startsWith("_")) {
        if (current && (k === "_id" || k === "_creationTime") && x === current[k]) continue;
        if (!plan || !isE2eeSystemField(plan, k)) {
          if (x === undefined) continue;
          throw new EmberError("ValidationError", `System field ${k} cannot be written`);
        }
        if (current && k === E2EE_FIELD && x === undefined && isEncryptedDoc(current) && patching) {
          throw new EmberError("ValidationError", `e2ee: a patch cannot remove _e2ee from ${name} documents (use replace with the whole document in clear)`, { path: E2EE_FIELD });
        }
      }
      out[k] = x;
    }
    return out;
  };
  /** `fields` with a pending reference in place of the content of a `v.blob()`: the body is in the call that waits, and the server names it. */
  const withPendingBlobs = (name: string, fields: Record<string, unknown>): Record<string, unknown> => {
    const t = table(name).manifest;
    if (!shapeHasBlobs(t.document)) return fields;
    return mapBlobs(blobPlan(t.variants ?? [t.document])!, fields, (x) => {
      if (typeof x !== "string" && !(x instanceof Uint8Array) && !(x instanceof ArrayBuffer)) return x;
      return { id: `${PENDING_BLOB}${makeId("blob", now, random)}`, size: typeof x === "string" ? new TextEncoder().encode(x).byteLength : x.byteLength };
    }) as Record<string, unknown>;
  };
  const checkDoc = (name: string, fields: Record<string, unknown>) => {
    const plan = (table(name), plans.get(name));
    if (plan) {
      const bad = checkE2eeDoc(plan, fields, m.schemaValidation ? { tableOfId, acceptId, blobs: "reference" } : null);
      if (bad) throw new EmberError("ValidationError", bad.message, { path: bad.path });
      return;
    }
    if (!m.schemaValidation) return;
    const r = validate(writeShapeOf(table(name).manifest), fields, { tableOfId, acceptId, blobs: "reference" });
    if (!r.ok) throw new EmberError("ValidationError", `Document for ${name} is invalid: ${r.path}: ${r.message}`, { path: r.path });
  };
  const normalize = (name: string, id: string, ct: number, fields: Record<string, unknown>): Doc => {
    const doc: Record<string, unknown> = { _id: id, _creationTime: ct };
    // (Copies: the handler may change its objects after it wrote them.)
    for (const f of table(name).layout.fieldOrder) if (fields[f] !== undefined) doc[f] = handOver(fields[f]);
    return doc as Doc;
  };
  const current = (id: string): { table: string; doc: Doc } => {
    const t = typeof id === "string" ? tableOfId(id) : undefined;
    const doc = t ? layer.get(t, id) : null;
    if (!t || !doc) throw new EmberError("NotFound", `Document ${id} not found`);
    return { table: t, doc: saw(t, doc) };
  };
  let lastCreationTime = o.lastCreationTime ?? 0;
  const named = (args: IArguments, most: 2 | 3) => isTableFirst(args, most, (t) => Object.hasOwn(m.tables, t));
  const idIn = (op: string, args: IArguments, most: 2 | 3) => idOfTable(op, args, most, table, mayBeOf);
  const patch = (id: string, value: unknown): void => {
    const cur = current(id);
    const { _id, _creationTime, ...old } = cur.doc;
    const fields: Record<string, unknown> = { ...old };
    const given = checkFields(value, cur.doc, cur.table, true);
    const sealed = sealedBodies(cur.table);
    if (sealed) keptBodies(sealed, given, cur.doc);
    for (const [k, x] of Object.entries(withPendingBlobs(cur.table, given))) {
      if (x === undefined) delete fields[k];
      else fields[k] = x;
    }
    checkDoc(cur.table, fields);
    checkNames(cur.table, id, cur.doc, given, fields);
    layer.put(cur.table, normalize(cur.table, _id as string, _creationTime as number, fields));
  };
  const replace = (id: string, value: unknown): void => {
    const cur = current(id);
    const given = checkFields(value, cur.doc, cur.table);
    const sealed = sealedBodies(cur.table);
    const kept = sealed && keptBodies(sealed, given, cur.doc);
    const fields = { ...Object.fromEntries(Object.entries(withPendingBlobs(cur.table, given)).filter(([, x]) => x !== undefined)), ...kept };
    checkDoc(cur.table, fields);
    checkNames(cur.table, id, cur.doc, given, fields);
    layer.put(cur.table, normalize(cur.table, cur.doc._id as string, cur.doc._creationTime as number, fields));
  };
  const remove = (id: string): void => layer.remove(current(id).table, id);
  const db = {
    // Each takes the table first too, as the engine's: `get(table, id)`, `patch(table, id, value)`.
    get(id: string): Doc | null {
      return getById(named(arguments, 2) ? idIn("get", arguments, 2) : id);
    },
    query: (name: string) => QueryImpl.of(env, table(name)),
    normalizeId: (name: string, id: string) => (Object.hasOwn(m.tables, name) && typeof id === "string" && mayBeOf(id, name) ? id : null),
    aggregate: () => {
      throw unsupported("ctx.db.aggregate");
    },
    sql: () => {
      throw unsupported("ctx.db.sql");
    },
    insert: (name: string, value: unknown, options?: { id?: string }): string => {
      const fieldsOf = (x: unknown) => {
        const given = checkFields(x, undefined, name);
        const sealed = sealedBodies(name);
        if (sealed) keptBodies(sealed, given, undefined);
        const f = withPendingBlobs(name, given);
        checkDoc(name, f);
        checkNames(name, undefined, undefined, given, f);
        return f;
      };
      if (options?.id !== undefined) {
        // `{ id }`: the caller's id, checked as the engine does (its table, a µs timestamp inside the engine's window,
        // not taken here). The window is checked now, the server's when the mutation reaches it (a later replay, another
        // clock), so the server may still refuse an id accepted here. The µs slot: compact storage keeps one row per
        // µs (`_rowid`), classic does not, and the client does not know which one the shard uses, so the conservative
        // rule: another document of the table in the same µs is `DocumentExists` here, whatever the server's storage
        // (supplied ids of a table need distinct µs to be portable anyway).
        const id = options.id;
        const micros = typeof id === "string" && tableOfId(id) === name ? idMicros(id) : undefined;
        if (micros === undefined) throw new EmberError("ValidationError", `insert(): ${JSON.stringify(id)} is not an id of ${name}`);
        const window = suppliedIdOutOfWindow(micros, now, o.maxIdAgeMs);
        if (window) throw new EmberError("ValidationError", `insert(): ${id} ${window}`);
        // Every document whose `_creationTime` rounds to this µs (the engine's `_rowid`): a half-µs window each side.
        const slotLo = encodeKey([(micros - 0.5) / 1000]);
        const slotHi = encodeKey([(micros + 0.5) / 1000]);
        const free = () => {
          if (layer.get(name, id)) throw new EmberError("DocumentExists", `insert(): ${id} already exists in ${name}`);
          if (layer.scan(name, "by_creation_time", slotLo, slotHi, true, 1).length) throw new EmberError("DocumentExists", `insert(): another document of ${name} holds the µs of ${id} (compact storage keeps one per µs)`);
        };
        free();
        if (typeof value !== "function") {
          layer.put(name, normalize(name, id, micros / 1000, fieldsOf(value)));
          return id;
        }
        // The callback in the same savepoint as the generated-id one; it may have written the id itself: re-checked.
        const queued = [...jobs];
        try {
          return layer.savepoint(() => {
            const doc = normalize(name, id, micros / 1000, fieldsOf((value as (id: string) => unknown)(id)));
            free();
            layer.put(name, doc);
            return id;
          });
        } catch (e) {
          jobs.splice(0, jobs.length, ...queued);
          throw e;
        }
      }
      if (typeof value !== "function") {
        const fields = fieldsOf(value);
        const ct = (lastCreationTime = Math.max(now, lastCreationTime + 0.001));
        const id = makeId(table(name).manifest.idPrefix, ct, random);
        layer.put(name, normalize(name, id, ct, fields));
        return id;
      }
      // `insert(table, (id) => doc)`: built from its id, as on the server; what the callback writes or schedules is
      // undone with the insert when either throws.
      const queued = [...jobs];
      const ct = (lastCreationTime = Math.max(now, lastCreationTime + 0.001));
      const id = makeId(table(name).manifest.idPrefix, ct, random);
      try {
        return layer.savepoint(() => {
          layer.put(name, normalize(name, id, ct, fieldsOf((value as (id: string) => unknown)(id))));
          return id;
        });
      } catch (e) {
        jobs.splice(0, jobs.length, ...queued);
        throw e;
      }
    },
    patch(id: string, value: unknown): void {
      if (named(arguments, 3)) patch(idIn("patch", arguments, 3), arguments[2]);
      else patch(id, value);
    },
    replace(id: string, value: unknown): void {
      if (named(arguments, 3)) replace(idIn("replace", arguments, 3), arguments[2]);
      else replace(id, value);
    },
    delete(id: string): void {
      remove(named(arguments, 2) ? idIn("delete", arguments, 2) : id);
    },
    increment: (id: string, field: string, delta: number | bigint): number | bigint => {
      if (typeof field !== "string" || !field || field.startsWith("_") || field.includes(".")) {
        throw new EmberError("ValidationError", "increment() needs a top-level, non-system field name");
      }
      if (typeof delta === "number" ? !Number.isFinite(delta) : typeof delta !== "bigint") {
        throw new EmberError("ValidationError", "increment() needs a finite number or a bigint delta");
      }
      const x = current(id).doc[field];
      let next: number | bigint;
      if (typeof delta === "bigint") {
        if (x !== undefined && typeof x !== "bigint") throw new EmberError("ValidationError", `increment(): ${field} is not an int64`);
        next = ((x as bigint | undefined) ?? 0n) + delta;
      } else {
        if (x !== undefined && typeof x !== "number") throw new EmberError("ValidationError", `increment(): ${field} is not a number`);
        next = ((x as number | undefined) ?? 0) + delta;
      }
      patch(id, { [field]: next });
      return next;
    },
  };
  const jobs: Array<{ id: string; fn: string; args: unknown; runAt: number }> = [];
  const nameOf = (ref: unknown): string => (typeof ref === "string" ? ref : String((ref as { _name?: unknown })?._name ?? (ref as { name?: unknown })?.name ?? "(function)"));
  const finite = (t: number) => {
    if (typeof t !== "number" || !Number.isFinite(t)) throw new EmberError("ValidationError", "Scheduled time must be a finite number");
    return t;
  };
  // Like the engine: a delay under 0 is now, the time must be finite, cancel drops a job of this mutation.
  const scheduler = {
    runAfter: (delayMs: number, ref: unknown, jobArgs?: unknown) => {
      const id = makeId("job", now, random);
      jobs.push({ id, fn: nameOf(ref), args: handOver(jobArgs ?? {}), runAt: now + Math.max(0, finite(delayMs)) });
      return id;
    },
    runAt: (at: number | Date, ref: unknown, jobArgs?: unknown) => {
      const id = makeId("job", now, random);
      jobs.push({ id, fn: nameOf(ref), args: handOver(jobArgs ?? {}), runAt: finite(typeof at === "number" ? at : at.getTime()) });
      return id;
    },
    cancel: (id: string) => {
      const i = jobs.findIndex((j) => j.id === id);
      if (i >= 0) jobs.splice(i, 1);
    },
    // A replica has no job table: job state is the server's.
    get: () => {
      throw unsupported("ctx.scheduler.get");
    },
    list: () => {
      throw unsupported("ctx.scheduler.list");
    },
  };
  const storage = new Proxy(
    {},
    {
      get: () => () => {
        throw unsupported("ctx.storage");
      },
    },
  );
  const blobs = {
    url: () => {
      throw unsupported("ctx.blobs");
    },
  };
  // The secret is not on the client.
  const tokens = {
    mint: () => {
      throw unsupported("ctx.tokens.mint");
    },
  };
  const identity = o.identity ?? null;
  const call = (what: string) => () => {
    throw unsupported(what);
  };
  // The server's transaction budget: a replica has none.
  const meta = { getTransactionMetrics: call("ctx.meta.getTransactionMetrics") };
  // `ctx.authCommands` (#235, docs/design/auth-commands.md §2): a local run records nothing; the server's run writes the command.
  const ctx = { db, auth: authApi(identity, undefined, call("ctx.auth.user")), fail: failApi(fn), now, random, scheduler, storage, blobs, tokens, runQuery: call("ctx.runQuery"), runMutation: call("ctx.runMutation"), meta, authCommands: localAuthCommands(), txn: localTxn() };
  const value = answerOf(syncRun("mutation", "(local)", () => fn.handler(ctx, a)));
  if (value && typeof (value as PromiseLike<unknown>).then === "function") {
    Promise.resolve(value).catch(() => {});
    throw new EmberError("AsyncHandler", "mutation handlers must be synchronous");
  }
  // The handler returned: its writes join the caller's overlay.
  const changes = layer.changes();
  for (const c of changes) {
    if (c.after) o.reader.put(c.table, c.after);
    else o.reader.remove(c.table, c.id);
  }
  return { value, changes, jobs, lastCreationTime };
}


/** The args shape of a local call of an `e2ee: { table }` mutation (the engine's `e2eeArgsShape`). */
function localE2eeArgs(fn: AnyRegisteredFunction, m: SchemaManifest, args: unknown): ObjectShape {
  const t = m.tables[fn.e2ee!.table];
  if (!t?.e2ee) throw new EmberError("InvalidFunction", `(local): e2ee.table ${fn.e2ee!.table} is not a table declared with .e2ee()`);
  const problem = e2eeFunctionProblem(fn.args, t.e2ee, fn.e2ee!.middlewareArgs, fn.e2ee!.id);
  if (problem) throw new EmberError("InvalidFunction", `(local): e2ee: ${problem}`);
  return e2eeArgsShape("(local)", e2eeArgsPlan(fn.args, e2eePlan(fn.e2ee!.table, t.document, t.e2ee, shapeHasFiles(t.document))), args);
}
