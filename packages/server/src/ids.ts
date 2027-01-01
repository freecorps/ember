// Document ids: `<prefix>_<ULID>` (e.g. `msg_01J9Z3...`). Sortable by creation, generable on the client for
// optimistic mutations, readable. The prefix maps to the table (unique per schema).

export const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** char code -> Crockford digit (the ULID alphabet: uppercase, no I L O U), -1 otherwise. */
const DIGIT = (() => {
  const t = new Int8Array(128).fill(-1);
  for (let i = 0; i < 32; i++) t[CROCKFORD.charCodeAt(i)] = i;
  return t;
})();

/** Separator of physical table names: `<component>$<table>`. Never valid in an app table name. */
export const TABLE_SEP = "$";

/** A ULID from a timestamp (ms) and a [0,1) random source (deterministic when `random` is seeded). */
export function ulid(time: number, random: () => number): string {
  let t = Math.max(0, Math.floor(time));
  let ts = "";
  for (let i = 0; i < 10; i++) {
    ts = CROCKFORD[t % 32]! + ts;
    t = Math.floor(t / 32);
  }
  let rnd = "";
  for (let i = 0; i < 16; i++) rnd += CROCKFORD[Math.floor(random() * 32) & 31]!;
  return ts + rnd;
}

/**
 * Whether `key` is how an integer id is written (Better Auth's `generateId: "serial"`): `5`, never `05`, `5.0`, ` 5` or
 * `0x5`, for which SQLite finds the same row, nor a number above 2^53, which a JavaScript number cannot tell apart.
 * @internal
 */
export const canonicalInteger = (key: string): boolean => Number.isSafeInteger(Number(key)) && String(Number(key)) === key;

export const makeId = (prefix: string, time: number, random: () => number): string => `${prefix}_${ulid(time, random)}`;

/**
 * How far ahead of the shard's clock an id passed to `ctx.db.insert(table, doc, { id })` may be (clock skew): its
 * timestamp becomes the document's `_creationTime`, and in compact storage its `_rowid`, which later inserts of the
 * table never go below.
 */
export const MAX_ID_SKEW_MS = 60_000;

/**
 * How far behind the shard's clock an id passed to `insert(table, doc, { id })` may be, by default (the engine's and
 * `runLocalMutation`'s `maxIdAgeMs`). With `{ id }` the caller picks the document's `_creationTime` (the id's
 * timestamp) inside [now - maxIdAgeMs, now + MAX_ID_SKEW_MS]: a past id is what an offline queue replays (the client
 * generated it, and the envelope bound it, when the user wrote), so the floor is generous: 30 days covers a device
 * offline for weeks, while a forged id cannot date a document to 1970 (`_creationTime: 0`) or years back to sort
 * before everything else in `by_creation_time` and in every index tiebreak.
 */
export const MAX_ID_AGE_MS = 30 * 24 * 60 * 60 * 1000;

/** A `maxIdAgeMs` option (engine, `runLocalMutation`): a finite number of ms >= 0. */
export const isMaxIdAge = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0;

/**
 * The window check of an `insert(table, doc, { id })` id (`micros`: its timestamp in µs, `idMicros`; `now` and the
 * bounds in ms). Returns why it is refused, or undefined.
 */
export function suppliedIdOutOfWindow(micros: number, now: number, maxAgeMs: number = MAX_ID_AGE_MS): string | undefined {
  const ms = micros / 1000;
  if (ms > now + MAX_ID_SKEW_MS) return `is from more than ${MAX_ID_SKEW_MS / 1000}s in the future`;
  if (ms < now - maxAgeMs) return `is older than ${Math.round(maxAgeMs / 1000)}s (maxIdAgeMs)`;
  return undefined;
}

/** Splits an id into prefix and ULID; undefined if malformed. */
export function parseId(id: unknown): { prefix: string; ulid: string } | undefined {
  if (typeof id !== "string") return undefined;
  const i = id.lastIndexOf("_");
  if (i <= 0) return undefined;
  const u = id.slice(i + 1);
  return ULID_RE.test(u) ? { prefix: id.slice(0, i), ulid: u } : undefined;
}

/**
 * The prefix of an id `parseId` accepts (`<prefix>_<26 ULID characters>`), else undefined: the same rule, read in
 * place (no RegExp, no object, one slice).
 */
export function idPrefix(id: unknown): string | undefined {
  if (typeof id !== "string") return undefined;
  const i = id.lastIndexOf("_");
  if (i <= 0 || id.length - i - 1 !== 26) return undefined;
  for (let k = i + 1; k < id.length; k++) {
    const c = id.charCodeAt(k);
    if (c >= 128 || DIGIT[c]! < 0) return undefined;
  }
  return id.slice(0, i);
}

/** Deterministic PRNG (sfc32) seeded from a 32-bit integer. */
export function seededRandom(seed: number): () => number {
  let a = 0x9e3779b9;
  let b = 0x243f6a88;
  let c = 0xb7e15162;
  let d = seed >>> 0;
  const next = () => {
    a >>>= 0;
    b >>>= 0;
    c >>>= 0;
    d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
  for (let i = 0; i < 12; i++) next();
  return next;
}

/**
 * Compact storage (ddl.ts): a document's `_rowid` is its `_creationTime` in microseconds, and its id carries it, so a
 * point read by id is a primary-key read with no `_id` index. The ULID's 48-bit time is the millisecond and the first
 * two random characters are the microsecond within it (0–999); the other 14 stay random (70 bits).
 */
export function makeIdMicros(prefix: string, micros: number, random: () => number): string {
  const ms = Math.floor(micros / 1000);
  const us = micros - ms * 1000;
  const u = ulid(ms, random);
  return `${prefix}_${u.slice(0, 10)}${CROCKFORD[us >> 5]!}${CROCKFORD[us & 31]!}${u.slice(12)}`;
}


/**
 * The `_rowid` a compact-storage id points at (see makeIdMicros); undefined when the id is malformed. Reads the
 * characters in place (what `parseId` accepts: a prefix, `_`, 26 ULID characters), with no RegExp nor slices.
 */
export function idMicros(id: string): number | undefined {
  if (typeof id !== "string") return undefined;
  const u = id.lastIndexOf("_") + 1;
  if (u <= 1 || id.length - u !== 26) return undefined;
  let ms = 0;
  let us = 0;
  for (let i = 0; i < 26; i++) {
    const c = id.charCodeAt(u + i);
    const d = c < 128 ? DIGIT[c]! : -1;
    if (d < 0) return undefined;
    if (i < 10) ms = ms * 32 + d;
    else if (i < 12) us = us * 32 + d;
  }
  const micros = ms * 1000 + us;
  return us < 1000 && Number.isSafeInteger(micros) ? micros : undefined;
}
