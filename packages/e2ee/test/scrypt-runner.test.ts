/**
 * `derivePassphraseKey` and `workerScryptRunner` around runners that misbehave (PR 4 review): a runner that detaches
 * the passphrase (a transfer) and still answers, one that throws this package's own error, one that answers garbage,
 * and a Worker that errors after it was closed and replaced. No real scrypt here (test/node/passphrase.test.ts runs it).
 */
import { describe, expect, it } from "vitest";
import { derivePassphraseKey, workerScryptRunner, type ScryptRunner, type ScryptWorkerLike } from "../src/custody/index.ts";
import { newScryptParams } from "../src/crypto/scrypt.ts";
import { invalidInput } from "../src/errors.ts";
import { errorOf } from "./custody-helpers.ts";

const params = () => newScryptParams();

describe("scrypt runners", () => {
  it("a runner that detaches the passphrase (transfer) and answers: the key comes back, the cleanup does not throw", async () => {
    const runner: ScryptRunner = async (job) => {
      const buf = job.passphrase.buffer as ArrayBuffer;
      structuredClone(buf, { transfer: [buf] }); // what postMessage(…, [buf]) does to the sender's copy
      expect(job.passphrase.byteLength).toBe(0);
      return new Uint8Array(32).fill(7);
    };
    expect(await derivePassphraseKey("a long enough passphrase", params(), { runner })).toEqual(new Uint8Array(32).fill(7));
  });

  it("whatever a runner throws or answers, it is E2eeCryptoFailed { stage: kdf } (even one of this package's own errors)", async () => {
    const own: ScryptRunner = async () => {
      throw invalidInput("vault", "type");
    };
    const garbage = (async () => "not bytes") as unknown as ScryptRunner;
    const short: ScryptRunner = async () => new Uint8Array(8);
    for (const runner of [own, garbage, short]) expect(await errorOf(derivePassphraseKey("a long enough passphrase", params(), { runner }))).toMatchObject({ code: "E2eeCryptoFailed", data: { stage: "kdf" } });
  });

  it("workerScryptRunner: an error from a Worker that was closed and replaced does not fail the new one's jobs", async () => {
    type Port = ScryptWorkerLike & { listeners: Map<string, ((ev: { data?: unknown }) => void)[]>; posted: { id: number }[]; emit(type: string, ev: { data?: unknown }): void };
    const ports: Port[] = [];
    const create = (): Port => {
      const listeners = new Map<string, ((ev: { data?: unknown }) => void)[]>();
      const p: Port = {
        listeners,
        posted: [],
        postMessage: (m) => void p.posted.push(m as { id: number }),
        addEventListener: (type, l) => void listeners.set(type, [...(listeners.get(type) ?? []), l]),
        emit: (type, ev) => listeners.get(type)?.forEach((l) => l(ev)),
      };
      ports.push(p);
      return p;
    };
    const runner = workerScryptRunner(create);
    const first = derivePassphraseKey("a long enough passphrase", params(), { runner });
    runner.close(); // the first Worker's job fails, the Worker is dropped (this port has no terminate())
    expect(await errorOf(first)).toMatchObject({ code: "E2eeCryptoFailed", data: { stage: "kdf" } });
    const second = derivePassphraseKey("a long enough passphrase", params(), { runner });
    expect(ports).toHaveLength(2);
    // The stale Worker errors late: ignored.
    ports[0]!.emit("error", {});
    const key = new Uint8Array(32).fill(3);
    ports[1]!.emit("message", { data: { t: "ember-e2ee:scrypt", id: ports[1]!.posted[0]!.id, key: key.buffer } });
    expect(await second).toEqual(new Uint8Array(32).fill(3));
    // The current Worker's error still fails what it holds.
    const third = derivePassphraseKey("a long enough passphrase", params(), { runner });
    ports[1]!.emit("error", {});
    expect(await errorOf(third)).toMatchObject({ code: "E2eeCryptoFailed", data: { stage: "kdf" } });
  });
});
