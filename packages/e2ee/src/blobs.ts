/**
 * `@freecorps/ember-e2ee/blobs`: the bodies (`v.blob()`) among the encrypted fields of an `.e2ee()` table
 * (docs/design/blob-fields.md §10).
 *
 *   const blobs = e2eeBlobs();
 *   const e2ee = e2eeClient({ manifest: e2eeManifest, blobs });
 *   await client.mutation(api.pages.update, { id, title, body: "<p>…</p>" }); // sealed here, with a key of its own
 *   await client.mutation(api.pages.update, { id, title, body: page.body }); // the body stays, nothing of it is sent
 *   await client.mutation(api.pages.update, { id, title, body: null }); // removes it (an optional or nullable field)
 *   const html = await openBody(await client.query(api.pages.bodyUrl, { id }), page.body);
 *
 * ## What is where
 * Each body is sealed on its own (`EMBERF2`, files.ts) under a random key. The sealed bytes are stored as any other body
 * and the row has the reference `{ id, size }` in clear. The key is in the body's *descriptor*, inside the document's
 * envelope: who opens the document opens its bodies, and the server never does. The envelope names the bodies it belongs to
 * (`_e2ee.bodies`: by field, the random id in the body's header), so the shard refuses an envelope that would land beside
 * another body (`E2eeBodyConflict`: somebody else replaced it meanwhile. Read the document again and repeat with the body it
 * has now).
 *
 * ## What `doc.body` is
 * - From the server: `E2eeBody`, the reference with its descriptor (`size` is the plaintext's). It has the key: it never goes
 *   in the clear arguments of any call (the call fails, nothing is sent), nor to the offline store.
 * - In an optimistic update, for new content: `E2eePendingBody`, without a key. It may be passed back in a later edit, whose
 *   seal waits for the first one's. A lock forgets it.
 *
 * ## A restored call that was refused with `E2eeBodyConflict`
 * With `e2eeOfflineStorage` and `e2eeRestoredMutations` (offline.ts), it is kept on disk, marked, and never sent again: sent as
 * it is it would put an older title over newer ones once the body it names is back. `onRefused(record, error, opened)` gets what
 * the app passed, once in each session, until `blobs.discardRefused(record.mid)`. Without an `onRefused`, `onResult` gets the refusal, in
 * the session of the refusal only.
 */
import { EmberError, type PendingMutationRecord, type PendingStorage } from "@freecorps/ember-client";
import { sealedBodyId } from "@freecorps/ember-server";
import { bytesToBase64 } from "@freecorps/ember-values";
import type { E2eeClient } from "./client-plugin.ts";
import { copy, isAllZero, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { randomBytes, type CryptoProvider } from "./crypto/provider.ts";
import type { E2eeEnvelope, E2eeWkm } from "./envelope.ts";
import { invalidEnvelope, invalidInput, isOwnErrorCode } from "./errors.ts";
import { openFileBytes, sealedFileSize, sealFileBytes, type E2eeFileRef } from "./files.ts";

/** Under what a body was sealed. It stays when only the envelope is sealed again (`rekey` goes by it). */
export type E2eeBodySealed = { readonly chainGen: number; readonly scope: string; readonly epoch: number; readonly wkm: E2eeWkm };

/** What opens one body, as the envelope holds it in the place of the field's value. */
export type E2eeBodyDescriptor = {
  readonly v: 1;
  readonly key: Uint8Array;
  readonly fid: Uint8Array;
  readonly chunk: number;
  /** Bytes of plaintext. */
  readonly size: number;
  /** SHA-256 (lowercase hex) of the sealed bytes. */
  readonly sha256: string;
  /** The content was a string. */
  readonly text: boolean;
  readonly sealed: E2eeBodySealed;
};

/** What a decrypted document holds in a covered `v.blob()` field: for `openBody`, and to keep the body in a later edit. */
export type E2eeBody = Omit<E2eeBodyDescriptor, "v"> & {
  readonly id: string;
  /**
   * The envelope names another body than the one it opens (an import with a wrong name): it reads, but an edit cannot keep it
   * (refused before it is sent). A write with the content repairs the document.
   */
  readonly resend?: true;
};

/** New content in an optimistic update: not sent yet, without its key. */
export type E2eePendingBody = { readonly pending: string; readonly size: number; readonly text: boolean };

/** What a refused call was made of, for `onRefused`: the app's arguments, and the fields whose body it kept (not in `args`). */
export type E2eeRefusedCall = { args: Record<string, unknown>; keptBodies: string[] };
export type E2eeOnRefused = (record: PendingMutationRecord, error: unknown, opened?: E2eeRefusedCall) => unknown;

/** `E2eeClientTable.bodies`. */
type Bodies = Readonly<Record<string, "required" | "optional" | "nullable">>;
type Obj = Record<string, unknown>;
/** A body to seal in: its descriptor and, not sent yet, its sealed bytes. */
type Part = { d: E2eeBodyDescriptor; bytes?: Uint8Array };
/** `e2eeOrg`: the org whose keys sealed the call (absent: stored by a version without it, or sealed by the app). */
type Marked = PendingMutationRecord & { e2eeRefused?: { message: string; data?: unknown }; e2eeOrg?: string };
/** Where a refused call is kept, and who is told of it. */
export type E2eeKeptCalls = { inner: PendingStorage; onRefused: E2eeOnRefused | undefined };

/** What `take` made of a call's bodies. */
export type E2eeTakenBodies = {
  /** The arguments without them. */
  rest: Obj;
  /** The arguments for the optimistic update. */
  shown: Obj;
  /** For the envelope's fields, for its `bodies`, and for the wire beside it. */
  ready: Promise<{ fields: Obj; ids: Record<string, string> | undefined; wire: Obj }>;
};

const isObj = (x: unknown): x is Obj => typeof x === "object" && x !== null && !(x instanceof Uint8Array);
const own = <T>(o: Readonly<Record<string, T>> | undefined, k: string): T | undefined => (o && Object.hasOwn(o, k) ? o[k] : undefined);
const isBytes = (x: unknown, n: number): x is Uint8Array => x instanceof Uint8Array && x.length === n;

/** A body's id as the envelope names it: base64url. */
const idOf = (b: Uint8Array): string => bytesToBase64(b).replace(/\+/g, "-").replace(/\//g, "_").slice(0, 22);

/** Sealed bytes that were not sent yet, by the descriptor `carry` found them with. */
const UNSENT = new WeakMap<object, Uint8Array>();

/** The descriptor in `x` (`v` may be missing: `E2eeBody`), or undefined. A key that a lock has zeroized is none. Its bytes are those of `x`. */
function descriptor(x: unknown): E2eeBodyDescriptor | undefined {
  if (!isObj(x)) return undefined;
  const { key, fid, chunk, size, sha256, text, sealed: s } = x as Partial<E2eeBodyDescriptor>;
  if ((x.v !== undefined && x.v !== 1) || !isBytes(key, 32) || !isBytes(fid, 16) || isAllZero(key) || typeof sha256 !== "string" || typeof text !== "boolean" || !isObj(s)) return undefined;
  try {
    sealedFileSize(size!, chunk);
  } catch {
    return undefined;
  }
  const { chainGen, scope, epoch, wkm } = s;
  return { v: 1, key, fid, chunk: chunk!, size: size!, sha256, text, sealed: { chainGen, scope, epoch, wkm } };
}
const copyOf = (d: E2eeBodyDescriptor): E2eeBodyDescriptor => ({ ...d, key: copy(d.key), fid: copy(d.fid) });

/** Refuses a file's or body's key in clear, at any depth. */
function noKeys(x: unknown): void {
  if (Array.isArray(x)) x.forEach(noKeys);
  else if (isObj(x)) {
    if (x.key !== undefined && x.fid !== undefined) throw invalidInput("key", "mismatch");
    Object.values(x).forEach(noKeys);
  }
}

/** Handles remembered: one for each body written since the last unlock, the oldest forgotten first. */
const MAX_PENDING = 10_000;

/** `e2eeClient({ blobs })`. What is not documented here is for the plugin and `/offline`. */
export class E2eeBlobs {
  private readonly pending = new Map<string, Promise<{ d: E2eeBodyDescriptor }>>();
  /** The refused calls of this session: where each is stored. */
  private readonly refused = new Map<string, PendingStorage>();

  /** Deletes a refused call that was kept (see the module comment). The app has what it wanted of it. */
  async discardRefused(mid: string): Promise<void> {
    await this.refused.get(mid)?.remove(mid);
  }

  // ------------------------------------------------------------------------------------------ the plugin's part

  /** @internal `args`, or a throw when a key is in them. */
  outgoing = (args: Obj): Obj => {
    noKeys(args);
    return args;
  };

  /** @internal The value of each body in a document just opened (`doc`, changed in place; `x`: the document as it came). */
  merge(doc: Obj, x: Obj, fields: Obj, named: Record<string, string> | undefined, bodies: Bodies): void {
    for (const k of Object.keys(bodies)) {
      const ref = x[k];
      const inside = own(fields, k);
      if ((inside === undefined || inside === null) && ref === undefined) continue;
      const d = descriptor(inside);
      // A reference without a descriptor, a descriptor without its reference (never shown as "no body"), or another shape.
      if (!d || !isBodyRef(ref) || ref.size !== sealedFileSize(d.size, d.chunk)) throw invalidEnvelope("shape");
      const { v: _v, ...rest } = d;
      const body: E2eeBody = { id: ref.id, ...rest, ...(own(named, k) === idOf(d.fid) ? {} : { resend: true }) };
      doc[k] = Object.freeze(body);
    }
  }

  /**
   * @internal Takes the bodies out of a call's arguments, synchronously: new content is copied and starts to be sealed (`as`: under
   * what), a body that stays gives its descriptor. Throws for anything else in the field.
   */
  take(args: Obj, sealed: readonly string[], bodies: Bodies, as: E2eeBodySealed, provider?: CryptoProvider): E2eeTakenBodies {
    const rest = { ...args };
    const shown = { ...args };
    const fields: Obj = {};
    const wire: Obj = {};
    const parts: [string, Promise<Part>][] = [];
    for (const [k, kind] of Object.entries(bodies)) {
      const x = args[k];
      if (!sealed.includes(k) || x === undefined) continue;
      delete rest[k];
      if (x === null) {
        if (kind === "required") throw invalidInput("fields", "type");
        wire[k] = null;
        if (kind === "nullable") fields[k] = null;
        continue;
      }
      let part: Promise<Part>;
      let fresh: { size: number; text: boolean } | undefined;
      const known = isObj(x) && typeof x.pending === "string" ? this.pending.get(x.pending) : undefined;
      if (typeof x === "string" || x instanceof Uint8Array) {
        const plain = typeof x === "string" ? utf8(x) : copy(x);
        fresh = { size: plain.length, text: typeof x === "string" };
        part = seal(plain, fresh.text, as, provider);
      } else if (known) {
        // Its bytes go with the call that brought them.
        part = known;
      } else {
        const given = (x as Partial<E2eeBody>).resend ? undefined : descriptor(x);
        if (!given) throw invalidInput("file", "mismatch");
        // Its own copy: `x` is the app's, and its bytes are zeroized with the document it came from.
        const d = copyOf(given);
        const bytes = UNSENT.get(x as object);
        if (bytes) fresh = d;
        part = Promise.resolve(bytes ? { d, bytes } : { d });
      }
      if (fresh) {
        const pending = idOf(randomBytes(16));
        // (Not the sealed bytes: they are the call's, and a handle is remembered until a lock.)
        const key = part.then(({ d }) => ({ d }));
        key.catch(() => {});
        this.pending.set(pending, key);
        if (this.pending.size > MAX_PENDING) this.pending.delete(this.pending.keys().next().value!);
        shown[k] = { pending, size: fresh.size, text: fresh.text } satisfies E2eePendingBody;
      }
      parts.push([k, part]);
    }
    const ready = Promise.all(parts.map(async ([k, p]) => [k, await p] as const)).then((done) => {
      const ids: Record<string, string> = {};
      for (const [k, { d, bytes }] of done) {
        fields[k] = d;
        ids[k] = idOf(d.fid);
        if (bytes) wire[k] = bytes;
      }
      // (No body, no `bodies`: such an envelope is the one that clients from before it take.)
      return { fields, ids: done.length ? ids : undefined, wire };
    });
    // (Handled: the call that waits for it rejects.)
    ready.catch(() => {});
    return { rest, shown, ready };
  }

  /** @internal Whether a sealed call has nothing of its encrypted `fields` in clear: beside `_e2ee`, only the sealed body that it names, or `null`. */
  isSealed(args: Obj, fields: readonly string[], bodies: Bodies | undefined): boolean {
    const named = (args._e2ee as E2eeEnvelope).bodies;
    return fields.every((k) => {
      const x = args[k];
      return x === undefined || (own(bodies, k) !== undefined && (x === null ? own(named, k) === undefined : sealedBodyId(x) !== undefined && sealedBodyId(x) === own(named, k)));
    });
  }

  /** @internal The sealed bytes of a call that is opened to be sealed again go with the descriptors (`fields`: the opened ones). */
  carry(args: Obj, fields: Obj, bodies: Bodies): void {
    for (const k of Object.keys(bodies)) {
      const [x, d] = [args[k], own(fields, k)];
      if (x instanceof Uint8Array && isObj(d)) UNSENT.set(d, x);
    }
  }

  /** @internal Whether `x` is the reference beside an envelope: exactly `{ id, size }`. */
  isRef = isBodyRef;

  /** @internal `record` with the org it was sealed for, when that is known. */
  ofOrg(e2ee: E2eeClient, record: PendingMutationRecord): PendingMutationRecord {
    const org = e2ee.orgOf(record.args);
    return org === undefined ? record : ({ ...record, e2eeOrg: org } as Marked);
  }

  /** @internal A lock: the handles go. */
  lock(): void {
    this.pending.clear();
  }

  // ------------------------------------------------------------------------------------------ the refused calls (`/offline`)

  /**
   * @internal A restored call that was refused (`e`): marked on disk under its own mid, then told to the app. Whether it is
   * stored. Undefined for any other error than `E2eeBodyConflict`.
   */
  keep(e2ee: E2eeClient, at: E2eeKeptCalls, record: PendingMutationRecord, e: unknown): Promise<boolean> | undefined {
    const { code, message, data } = (e ?? {}) as EmberError;
    if (code !== "E2eeBodyConflict") return undefined;
    const stored = Promise.resolve()
      .then(() => at.inner.put({ ...record, e2eeRefused: { message, data } } as Marked))
      .then(
        () => true,
        () => false,
      );
    void stored.then(() => this.report(e2ee, at, record, e));
    return stored;
  }

  /** @internal The mids of the refused calls among the stored ones: the app is told of each, once in a session. */
  kept(e2ee: E2eeClient, at: E2eeKeptCalls, records: readonly PendingMutationRecord[]): Set<string> {
    const marked = records.filter((r) => (r as Marked).e2eeRefused);
    for (const r of marked) {
      const { message, data } = (r as Marked).e2eeRefused!;
      void this.report(e2ee, at, r, new EmberError("E2eeBodyConflict", message, data));
    }
    return new Set(marked.map((r) => r.mid));
  }

  /**
   * Gives a refused call to the app when the user that made it has unlocked the org that it was made for: opened, or, when that
   * org's keys do not open it (its scope is gone, or its chain was reset), without `opened` and with the reason. Of a record that
   * does not say its org, that reason would be a guess (it may be another org's): each org unlocked is tried, and the app is told
   * once one opens it.
   */
  private async report(e2ee: E2eeClient, at: E2eeKeptCalls, record: PendingMutationRecord, refusal: unknown): Promise<void> {
    const { mid, identity, e2eeOrg } = record as Marked;
    if (this.refused.has(mid)) return;
    this.refused.set(mid, at.inner);
    let error = refusal;
    let opened: E2eeRefusedCall | undefined;
    let tried: number | undefined;
    // (Whose it is is not known: never opened.)
    while (identity) {
      await ready(e2ee, identity.subject, e2eeOrg, tried);
      const gen = e2ee.generation;
      let why: unknown;
      try {
        opened = await open(e2ee, record);
      } catch (e) {
        why = e;
      }
      // Locked before it was open: again, once this user is back.
      if (gen !== e2ee.generation || isOwnErrorCode(why, "E2eeLocked")) opened = undefined;
      else if (why && e2eeOrg === undefined) tried = gen;
      else {
        error = why ?? error;
        break;
      }
    }
    try {
      await at.onRefused?.(record, error, opened);
    } catch {
      // Kept: told again in the next session.
    }
  }
}

export const e2eeBlobs = (): E2eeBlobs => new E2eeBlobs();

/** Exactly `{ id, size }`: the reference beside an envelope. */
const isBodyRef = (x: unknown): x is { id: string; size: number } => isObj(x) && Object.keys(x).length === 2 && typeof x.id === "string" && typeof x.size === "number";

async function seal(plain: Bytes, text: boolean, as: E2eeBodySealed, provider: CryptoProvider | undefined): Promise<Part> {
  try {
    const { sealed, sha256, file } = await sealFileBytes(plain, provider ? { provider } : {});
    return { d: { v: 1, key: file.key, fid: file.fid, chunk: file.chunk, size: file.size, sha256, text, sealed: { ...as } }, bytes: sealed };
  } finally {
    zeroize(plain);
  }
}

/** Until `subject` has unlocked `org` (undefined: any org, in another unlock than `tried`). */
const ready = (e2ee: E2eeClient, subject: string, org: string | undefined, tried: number | undefined): Promise<void> =>
  new Promise((resolve) => {
    const off = e2ee.subscribe(check);
    check();
    function check() {
      const s = e2ee.getState();
      if (s.locked || s.userId !== subject || (org === undefined ? e2ee.generation === tried : s.orgId !== org)) return;
      // (`off` is not set yet in the first check.)
      queueMicrotask(() => off());
      resolve();
    }
  });

async function open(e2ee: E2eeClient, r: PendingMutationRecord): Promise<E2eeRefusedCall> {
  const { plain: args } = (await e2ee.unseal(r, r.args))!;
  const bodies = e2ee.manifest.tables[e2ee.manifest.functions[r.fn]!.table]!.bodies ?? {};
  const keptBodies: string[] = [];
  for (const k of Object.keys(bodies)) {
    const d = args[k];
    if (!isObj(d)) continue;
    const bytes = UNSENT.get(d);
    if (bytes) args[k] = await openBody(bytes, d);
    else {
      delete args[k];
      keptBodies.push(k);
    }
  }
  return { args, keptBodies };
}

export type OpenBodyOptions = { fetch?: typeof fetch; signal?: AbortSignal; provider?: CryptoProvider };

/**
 * The content of a body: a string when one was written, else bytes. `source`: its sealed bytes, or the URL to them
 * (`ctx.blobs.url`, from a query that takes the document's id). `body`: the document's field (`doc.body`), which has the key;
 * a value without one (a document in clear, a pending body) is refused before anything is fetched. The whole body is read and
 * checked: anything else than what was sealed is `E2eeDecryptFailed { stage: "file" }`.
 */
export async function openBody(source: Uint8Array | string | URL, body: unknown, o: OpenBodyOptions = {}): Promise<string | Uint8Array> {
  const given = descriptor(body);
  if (!given) throw invalidInput("file", "format");
  // (A lock while it is fetched zeroizes the document's.)
  const d = copyOf(given);
  try {
    let sealed: Uint8Array;
    if (source instanceof Uint8Array) sealed = source;
    else {
      const res = await (o.fetch ?? fetch)(source, o.signal ? { signal: o.signal } : {});
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw invalidInput("url", "mismatch");
      }
      sealed = new Uint8Array(await res.arrayBuffer());
    }
    const file: E2eeFileRef = { v: 1, id: "body", key: d.key, fid: d.fid, chunk: d.chunk, size: d.size, sha256: d.sha256 };
    const plain = await openFileBytes(sealed, file, o.provider ? { provider: o.provider } : {});
    return d.text ? new TextDecoder("utf-8", { ignoreBOM: true }).decode(plain) : plain;
  } finally {
    zeroize(d.key);
  }
}
