/**
 * Passphrases (docs/design/e2ee.md §6.1.3): scrypt with the floor of §3.1 (`128·N·r ≥ 64 MiB`, `dkLen ≥ 32`) that no
 * caller, stored parameter or runner can lower. The derivation goes through a pluggable `ScryptRunner` so it never
 * stalls a UI thread:
 * - `inlineScryptRunner` (default): `@noble/hashes`' async scrypt, which yields to the event loop (React Native, Node,
 *   a Worker of the app's own);
 * - `workerScryptRunner(() => new Worker(…))` on the Web: the work runs in a dedicated Worker whose script calls
 *   `serveScryptWorker(self)` (`@freecorps/ember-e2ee/custody/worker`). The passphrase bytes are transferred (the
 *   main thread's copy is detached), the Worker checks the parameters against the same floor again, zeroizes what it
 *   held, and answers with the key or a bare failure (never a message from inside).
 *
 * Whatever the runner, `derivePassphraseKey` checks the parameters BEFORE calling it (a runner never sees parameters
 * below the floor), checks what it returns (a `dkLen`-byte array), and replaces any error it throws by
 * `E2eeCryptoFailed { stage: "kdf" }`: a runner's error is never surfaced (it could quote the passphrase).
 */
import { utf8, zeroize, type Bytes } from "../crypto/bytes.ts";
import { deriveScryptKey, validateScryptParams, type ScryptLimitOverrides, type ScryptParams, type ScryptProgress } from "../crypto/scrypt.ts";
import { cryptoFailed, invalidInput } from "../errors.ts";

/** One derivation: the passphrase as NFKC-normalized UTF-8 (the runner may zeroize or detach it). */
export type ScryptJob = { passphrase: Uint8Array; params: ScryptParams; limits?: ScryptLimitOverrides; onProgress?: ScryptProgress };
/** Runs scrypt somewhere (this thread, a Worker, a native module) and returns the `params.dkLen`-byte key. */
export type ScryptRunner = (job: ScryptJob) => Promise<Uint8Array>;

/** scrypt on this thread, yielding to the event loop (noble's async scrypt). */
export const inlineScryptRunner: ScryptRunner = (job) =>
  deriveScryptKey(job.passphrase, job.params, { ...(job.limits ? { limits: job.limits } : {}), ...(job.onProgress ? { onProgress: job.onProgress } : {}) });

/** The bytes a passphrase is derived from: NFKC, then UTF-8 (the same text typed on two systems gives one key). */
export function passphraseBytes(passphrase: string): Bytes {
  if (typeof passphrase !== "string") throw invalidInput("passphrase", "type");
  return utf8(passphrase.normalize("NFKC"));
}

/**
 * The key a passphrase derives under `params`, through `runner` (default inline). Parameters below the floor (or
 * above the ceiling in force) are refused before the runner runs.
 */
export async function derivePassphraseKey(passphrase: string, params: ScryptParams, o: { runner?: ScryptRunner; limits?: ScryptLimitOverrides; onProgress?: ScryptProgress } = {}): Promise<Bytes> {
  validateScryptParams(params, o.limits);
  const runner = o.runner ?? inlineScryptRunner;
  if (typeof runner !== "function") throw invalidInput("worker", "type");
  const pw = passphraseBytes(passphrase);
  const job: ScryptJob = { passphrase: pw, params, ...(o.limits ? { limits: o.limits } : {}), ...(o.onProgress ? { onProgress: o.onProgress } : {}) };
  let out: unknown;
  try {
    // Whatever a runner throws (even one of this package's own errors) is the documented KDF failure.
    try {
      out = await runner(job);
    } catch {
      throw cryptoFailed("kdf");
    }
    if (!(out instanceof Uint8Array) || out.length !== params.dkLen) throw cryptoFailed("kdf");
    return new Uint8Array(out);
  } finally {
    // A runner may have detached the passphrase (a transfer): `zeroize` skips an empty / detached buffer.
    zeroize(pw, out instanceof Uint8Array ? out : undefined);
  }
}

// ------------------------------------------------------------------------------------------------- Worker

const MSG = "ember-e2ee:scrypt";

/** What a `Worker` (or any port) needs to be for `workerScryptRunner`. */
export interface ScryptWorkerLike {
  postMessage(message: unknown, transfer: ArrayBuffer[]): void;
  addEventListener(type: "message" | "error", listener: (event: { data?: unknown }) => void): void;
  terminate?(): void;
}
/** What the Worker's global scope (`self`) needs to be for `serveScryptWorker`. */
export interface ScryptWorkerScope {
  postMessage(message: unknown, transfer?: ArrayBuffer[]): void;
  addEventListener(type: "message", listener: (event: { data?: unknown }) => void): void;
}

type Request = { t: typeof MSG; id: number; pw: ArrayBuffer; salt: ArrayBuffer; N: number; r: number; p: number; dkLen: number; maxMemory?: number; maxP?: number };
type Reply = { t: typeof MSG; id: number; key?: ArrayBuffer; progress?: number; error?: true };

const isReply = (x: unknown): x is Reply => typeof x === "object" && x !== null && (x as Reply).t === MSG && typeof (x as Reply).id === "number";

/**
 * A runner that sends each derivation to a dedicated Worker (`create` is called once, lazily; `close()` terminates
 * it). A Worker that errors fails every pending derivation (`E2eeCryptoFailed { stage: "kdf" }` through
 * `derivePassphraseKey`) and is replaced on the next one.
 */
export function workerScryptRunner(create: () => ScryptWorkerLike): ScryptRunner & { close(): void } {
  let worker: ScryptWorkerLike | null = null;
  let nextId = 1;
  const pending = new Map<number, { resolve: (k: Uint8Array) => void; reject: () => void; onProgress: ScryptProgress | undefined }>();
  const failAll = () => {
    for (const p of pending.values()) p.reject();
    pending.clear();
    try {
      worker?.terminate?.();
    } catch {
      // nothing to do
    }
    worker = null;
  };
  const get = (): ScryptWorkerLike => {
    if (worker) return worker;
    const w = create();
    w.addEventListener("message", (ev) => {
      const m = ev.data;
      if (!isReply(m)) return;
      const p = pending.get(m.id);
      if (!p) return;
      if (typeof m.progress === "number") {
        try {
          // A progress callback's error (sync or async) never reaches the Worker's answer, nor goes unhandled.
          Promise.resolve(p.onProgress?.(m.progress)).catch(() => undefined);
        } catch {
          // ignored, as above
        }
        return;
      }
      pending.delete(m.id);
      if (m.key instanceof ArrayBuffer) p.resolve(new Uint8Array(m.key));
      else p.reject();
    });
    // Only the CURRENT Worker's error fails the pending jobs: one that was closed and replaced is ignored.
    w.addEventListener("error", () => {
      if (worker === w) failAll();
    });
    worker = w;
    return w;
  };
  const run: ScryptRunner = (job) =>
    new Promise<Uint8Array>((resolve, reject) => {
      const id = nextId++;
      const w = get();
      pending.set(id, { resolve, reject: () => reject(cryptoFailed("kdf")), onProgress: job.onProgress });
      // A transferable copy: the job's own bytes are zeroized by `derivePassphraseKey`, the copy is detached here.
      const pwCopy = new Uint8Array(job.passphrase);
      const pw = pwCopy.buffer;
      const salt = new Uint8Array(job.params.salt).buffer;
      const req: Request = { t: MSG, id, pw, salt, N: job.params.N, r: job.params.r, p: job.params.p, dkLen: job.params.dkLen, ...(job.limits?.maxMemory !== undefined ? { maxMemory: job.limits.maxMemory } : {}), ...(job.limits?.maxP !== undefined ? { maxP: job.limits.maxP } : {}) };
      try {
        w.postMessage(req, [pw]);
      } catch {
        // Not transferred: the copy is still ours to wipe.
        zeroize(pwCopy);
        pending.delete(id);
        reject(cryptoFailed("kdf"));
      }
    });
  return Object.assign(run, { close: failAll });
}

/**
 * The Worker side: `serveScryptWorker(self)` in the Worker's script. It derives with the same floor and ceiling
 * (`validateScryptParams`), reports progress, zeroizes the passphrase, and answers a failure with `{ error: true }`
 * only.
 */
export function serveScryptWorker(scope: ScryptWorkerScope): void {
  scope.addEventListener("message", (ev) => {
    const m = ev.data as Partial<Request> | undefined;
    if (typeof m !== "object" || m === null || m.t !== MSG || typeof m.id !== "number") return;
    const id = m.id;
    void (async () => {
      const pw = m.pw instanceof ArrayBuffer ? new Uint8Array(m.pw) : undefined;
      let key: Bytes | undefined;
      try {
        if (!pw || !(m.salt instanceof ArrayBuffer)) throw cryptoFailed("kdf");
        const params: ScryptParams = { kdf: "scrypt", N: m.N as number, r: m.r as number, p: m.p as number, dkLen: m.dkLen as number, salt: new Uint8Array(m.salt) };
        const limits: ScryptLimitOverrides = { ...(m.maxMemory !== undefined ? { maxMemory: m.maxMemory } : {}), ...(m.maxP !== undefined ? { maxP: m.maxP } : {}) };
        let last = 0;
        key = await deriveScryptKey(pw, params, {
          limits,
          onProgress: (f) => {
            if (f - last < 0.05 && f < 1) return;
            last = f;
            scope.postMessage({ t: MSG, id, progress: f } satisfies Reply);
          },
        });
        const out = new Uint8Array(key).buffer;
        scope.postMessage({ t: MSG, id, key: out } satisfies Reply, [out]);
      } catch {
        scope.postMessage({ t: MSG, id, error: true } satisfies Reply);
      } finally {
        zeroize(pw, key);
      }
    })();
  });
}
