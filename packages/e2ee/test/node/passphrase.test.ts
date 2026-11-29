/**
 * The passphrase path with REAL scrypt at the production floor (64 MiB: N = 2^16, r = 8), Node only:
 * - `workerScryptRunner` + `serveScryptWorker` in a real `worker_threads` Worker (the module bundled by esbuild, as an
 *   app's bundler would): same key as inline, progress reported, and the main thread keeps ticking meanwhile;
 * - the Worker re-checks the floor itself (a message with cheap parameters gets a bare failure);
 * - a vault passphrase slot sealed and opened for real; a wrong passphrase costs the same and fails the same.
 */
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { MessageChannel } from "node:worker_threads";
import * as esbuild from "esbuild";
import { afterAll, describe, expect, it } from "vitest";
import { deriveScryptKey, newScryptParams } from "../../src/crypto/index.ts";
import { derivePassphraseKey, inlineScryptRunner, newUserMasterKey, openVaultSlot, sealPassphraseSlot, workerScryptRunner, type ScryptWorkerLike } from "../../src/custody/index.ts";
import { serveScryptWorker } from "../../src/custody/worker.ts";
import { errorOf } from "../custody-helpers.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const FLOOR = { N: 2 ** 16, r: 8, p: 1 };
const PASS = "a real passphrase, NFKC ﬁne";

async function workerScript(): Promise<string> {
  const r = await esbuild.build({
    stdin: {
      contents: `import { serveScryptWorker } from "@freecorps/ember-e2ee/custody/worker";
        const { parentPort } = require("node:worker_threads");
        serveScryptWorker({ postMessage: (m, t) => parentPort.postMessage(m, t), addEventListener: (_t, l) => parentPort.on("message", (data) => l({ data })) });`,
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    conditions: ["@freecorps/ember-source"],
    logLevel: "silent",
  });
  return r.outputFiles[0]!.text;
}

const workers: Worker[] = [];
afterAll(async () => {
  for (const w of workers) await w.terminate();
});

const asWorkerLike = (w: Worker): ScryptWorkerLike => ({
  postMessage: (m, t) => w.postMessage(m, t),
  addEventListener: (type, l) => void w.on(type === "message" ? "message" : "error", (data: unknown) => l({ data })),
  terminate: () => void w.terminate(),
});

describe("passphrase scrypt (real, at the floor)", () => {
  it("in a real Worker: the same key as inline, progress reported, the main thread not blocked", async () => {
    const code = await workerScript();
    const runner = workerScryptRunner(() => {
      const w = new Worker(code, { eval: true });
      workers.push(w);
      return asWorkerLike(w);
    });
    const params = newScryptParams(FLOOR);
    const progress: number[] = [];
    let ticks = 0;
    let maxGap = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const t = performance.now();
      maxGap = Math.max(maxGap, t - last);
      last = t;
      ticks++;
    }, 5);
    const t0 = performance.now();
    const key = await derivePassphraseKey(PASS, params, { runner, onProgress: (f) => void progress.push(f) });
    const ms = performance.now() - t0;
    clearInterval(timer);
    expect(key).toEqual(await deriveScryptKey(PASS, params));
    expect(progress.length).toBeGreaterThan(2);
    expect(progress.at(-1)).toBe(1);
    // The derivation took a while, and the main thread ran timers all along (no gap near the derivation's length).
    expect(ms).toBeGreaterThan(50);
    expect(ticks).toBeGreaterThan(3);
    expect(maxGap).toBeLessThan(Math.max(100, ms / 2));
    runner.close();
  });

  it("the Worker checks the floor itself and answers a bare failure; a Worker that dies fails what was pending", async () => {
    const { port1, port2 } = new MessageChannel();
    serveScryptWorker({ postMessage: (m, t) => port2.postMessage(m, t as never), addEventListener: (_t, l) => void port2.on("message", (data: unknown) => l({ data })) });
    const reply = new Promise<unknown>((res) => port1.once("message", res));
    port1.postMessage({ t: "ember-e2ee:scrypt", id: 7, pw: new TextEncoder().encode(PASS).buffer, salt: new Uint8Array(16).buffer, N: 1024, r: 8, p: 1, dkLen: 32 });
    expect(await reply).toEqual({ t: "ember-e2ee:scrypt", id: 7, error: true });
    port1.close();
    // A Worker that errors: the pending derivation fails with the fixed error (nothing of the Worker's).
    let onError: ((e: { data?: unknown }) => void) | undefined;
    const dead = workerScryptRunner(() => ({ postMessage: () => setTimeout(() => onError?.({ data: new Error(`boom ${PASS}`) }), 1), addEventListener: (t, l) => void (t === "error" ? (onError = l) : 0) }));
    const e = await errorOf(derivePassphraseKey(PASS, newScryptParams(FLOOR), { runner: dead }));
    expect(e).toMatchObject({ code: "E2eeCryptoFailed", data: { stage: "kdf" } });
    expect(JSON.stringify(e)).not.toContain("boom");
    // A runner returning the wrong size is refused too.
    expect(await errorOf(derivePassphraseKey(PASS, newScryptParams(FLOOR), { runner: async () => new Uint8Array(16) }))).toMatchObject({ code: "E2eeCryptoFailed" });
  });

  it("a vault passphrase slot with real scrypt: opens; a wrong passphrase costs as much and fails the same", async () => {
    const umk = newUserMasterKey();
    const row = await sealPassphraseSlot({ userId: "ana", umk, passphrase: PASS, now: 1, scrypt: FLOOR, runner: inlineScryptRunner });
    let t = performance.now();
    expect(await openVaultSlot({ userId: "ana", row, unlock: { passphrase: PASS } })).toEqual(umk);
    const ok = performance.now() - t;
    t = performance.now();
    const e = await errorOf(openVaultSlot({ userId: "ana", row, unlock: { passphrase: "a real passphrase, NFKC fine?" } }));
    const bad = performance.now() - t;
    expect(e).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "vault" } });
    // Same order of cost (one derivation each), not a fast reject.
    expect(bad).toBeGreaterThan(ok / 3);
  });
});
