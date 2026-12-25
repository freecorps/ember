/**
 * Encrypted `v.blob()` bodies in the data migrations (docs/design/blob-fields.md §10.8), on a real Worker, Shard Durable Object
 * and R2, over the calls that `ember e2ee migrate` makes (`POST /api/_ember/run`, tagged JSON): bodies near the 2 MiB of a row,
 * batches full at the 8 MiB that one mutation writes, a batch that fails after it wrote its documents, and a connection
 * with the 1 MiB of the app's API.
 */
import { runInDurableObject, SELF } from "cloudflare:test";
import { encodeJson } from "@freecorps/ember-values";
import { describe, expect, it } from "vitest";
import { bodyDescriptor, openSealedBody } from "../../src/body-core.ts";
import { openEnvelope } from "../../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../../src/envelope.ts";
import { deriveScopeKeys } from "../../src/keys.ts";
import { runClientMigration, type ClientMigrationOptions, type E2eeMigrationTransport } from "../../src/migrations.ts";
import { signer } from "../chains.ts";
import { ana, BASE, clearNotes, keyring, poll, ref, run, secret, serverOrg, setup, SHARD, shardStub, sql, status, transport } from "./world.ts";
import { manifest } from "./worker.ts";

type Page = { _id: string; title?: string; body: { id: string; size: number }; _e2ee?: E2eeEnvelope };
const MiB = 1 << 20;
/** Four are a full batch (8 000 000 of 8 388 608 bytes); after the next four, 1.3 MiB are left, and the last one is larger. */
const SIZES = [2, 2, 2, 2, 2, 2, 2, 1, 2].map((n) => n * 1_000_000);
const content = (i: number, size: number) => Uint8Array.from({ length: size }, (_, k) => (k * 31 + i + (k >> 8)) & 255);
/** (Comparing megabytes with `toEqual` takes seconds.) */
const hash = async (b: Uint8Array) => `${b.length} ${[...new Uint8Array(await crypto.subtle.digest("SHA-256", b as never))].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
const pages = async () => ((await run("pages:all", {})) as Page[]).sort((a, b) => (a._id < b._id ? -1 : 1));
const usage = async () => {
  const r = await SELF.fetch(`${BASE}/api/_ember/blobs?shard=${SHARD}`, { headers: { authorization: "Bearer admin-secret" } });
  const { bodies, goneBodies } = ((await r.json()) as { tables: { bodies: number; goneBodies: number }[] }).tables[0]!;
  return { bodies, goneBodies };
};
async function migrate(direction: ClientMigrationOptions["direction"], extra: Partial<ClientMigrationOptions> = {}) {
  const org = await serverOrg();
  return runClientMigration({ transport, module: "mig", manifest, table: "pages", direction, shard: SHARD, keyring: keyring(), org, refreshOrg: serverOrg, minHead: { chainGen: org.state.chainGen, seq: org.state.seq }, legacy: { signer: signer(ana.master), kt: false }, ...extra });
}
/** Each page opened as a member does: its title, and the hash of its body. */
async function opened() {
  const out: unknown[] = [];
  for (const p of await pages()) {
    const bytes = (await run("mig:readBody", { id: p.body.id })) as Uint8Array;
    if (!p._e2ee) {
      out.push([p.title, await hash(bytes)]);
      continue;
    }
    const keys = deriveScopeKeys(secret, "x25519", ref);
    const wkm = p._e2ee.wkm;
    const { fields } = await openEnvelope({ doc: { shard: SHARD, table: "pages", docId: p._id }, envelope: p._e2ee, key: (wkm === "scope-aes-gcm" ? { wkm, scopeKey: keys.scopeKey } : { wkm, secretKey: keys.secretKey }) as never, expect: { scope: "org:acme", wkm } });
    out.push([fields.title, await hash((await openSealedBody(bytes, bodyDescriptor(fields.body)!)) as Uint8Array)]);
  }
  return out;
}
/** The transport, with the size of each `apply` and its documents. */
const counted = () => {
  const sent: [items: number, bytes: number][] = [];
  const t: E2eeMigrationTransport = {
    ...transport,
    mutation: (fn, args) => {
      const items = args.items as unknown[] | undefined;
      if (fn === "mig:apply" && items?.length) sent.push([items.length, encodeJson({ fn, args, shard: SHARD, as: { subject: "ana" } }).length]);
      return transport.mutation(fn, args);
    },
  };
  return { t, sent };
};

describe("bodies near 2 MiB, batches full at 8 MiB", () => {
  it("encrypt on the operator's machine, a batch that fails after its writes, then decrypt, then encrypt in the Worker", async () => {
    await setup();
    const want: unknown[] = [];
    for (const [i, size] of SIZES.entries()) {
      const body = content(i, size);
      await run("pages:insert", { doc: { title: `t${i}`, body } });
      want.push([`t${i}`, await hash(body)]);
    }
    expect(await usage()).toEqual({ bodies: 9, goneBodies: 0 });

    // The second batch fails at its checkpoint, when its four documents and their bodies are written.
    const [{ name: jobs }] = (await sql<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '%migration_jobs'")) as [{ name: string }];
    const { t, sent } = counted();
    let batches = 0;
    const fails: E2eeMigrationTransport = {
      ...t,
      mutation: async (fn, args) => {
        if (fn === "mig:apply" && ++batches === 2) await sql(`CREATE TRIGGER boom BEFORE UPDATE ON "${jobs}" BEGIN SELECT RAISE(ABORT, 'boom'); END`);
        return t.mutation(fn, args);
      },
    };
    await expect(migrate("encrypt", { transport: fails })).rejects.toThrow(/boom|mig:apply/);
    await sql("DROP TRIGGER boom");
    // Nothing of it is left: four sealed pages, and the bodies of the first batch are the only ones replaced.
    expect((await pages()).map((p) => !!p._e2ee)).toEqual([true, true, true, true, false, false, false, false, false]);
    expect(await usage()).toEqual({ bodies: 9, goneBodies: 4 });
    expect(await opened()).toEqual(want);
    // Run again: it goes on, and every body is replaced once.
    expect(await migrate("encrypt", { transport: t })).toMatchObject({ state: "done", changed: 9, conflicts: 0, bodiesReplaced: 9 });
    expect(await usage()).toEqual({ bodies: 9, goneBodies: 9 });
    expect(await opened()).toEqual(want);
    expect(sent.map(([n]) => n)).toEqual([4, 4, 4, 1]);
    // (8 MiB of bodies in base64: far past the 1 MiB of the app's API, below the 16 MiB at which the runner cuts.)
    const max = Math.max(...sent.map(([, bytes]) => bytes));
    expect([max > 10 * MiB, max < 12 * MiB]).toEqual([true, true]);

    await clearNotes();
    expect(await migrate("decrypt")).toMatchObject({ state: "done", changed: 9, bodiesReplaced: 9 });
    expect(await opened()).toEqual(want);
    expect((await pages()).every((p) => !p._e2ee)).toBe(true);

    await run("mig:start", { table: "pages", direction: "encrypt", restart: true });
    await poll(async () => (await status("encrypt", "pages")).state !== "running");
    expect(await status("encrypt", "pages")).toMatchObject({ side: "server", state: "done", changed: 9, bodiesReplaced: 18 }); // (with the nine of the first `encrypt`)
    expect((await pages()).every((p) => p._e2ee?.wkm === "hpke-x25519")).toBe(true);
    expect(await opened()).toEqual(want);
    expect(await usage()).toEqual({ bodies: 9, goneBodies: 27 });
  });

  it("over the app's API (1 MiB): the document that is too large for it is named, with the command that takes it", async () => {
    await setup();
    const big = (await run("pages:insert", { doc: { title: "big", body: content(9, 900_000) } })) as string;
    const codes: unknown[] = [];
    const app: E2eeMigrationTransport = {
      ...transport,
      mutation: async (fn, args) => {
        if (fn !== "mig:apply" || !(args.items as unknown[]).length) return transport.mutation(fn, args);
        const r = await SELF.fetch(`${BASE}/api/mutation`, { method: "POST", headers: { "content-type": "application/json" }, body: encodeJson({ fn, args, shard: SHARD }) });
        const { error } = (await r.json()) as { error: { code: string; message: string } };
        codes.push([r.status, error.code]);
        throw Object.assign(new Error(error.message), error);
      },
    };
    await expect(migrate("encrypt", { transport: app, restart: true })).rejects.toMatchObject({ code: "E2eeMigrationFailed", data: { reason: "batch" } });
    expect(codes).toEqual([[413, "too_large"]]);
    expect((await status("encrypt", "pages")).lastError).toMatch(new RegExp(`document ${big} is \\d+ bytes to send, and this connection takes 1 MiB.*ember e2ee migrate`));
    expect(await migrate("encrypt")).toMatchObject({ state: "done" });
  });

  it("R2 takes no bodies: the migration stops at half of what may wait, the app still writes, and it goes on by itself", async () => {
    await setup();
    type Inside = { env: Record<string, unknown>; engine: { storageOpts: { blobBacklogBytes?: number } } };
    const inside = <T>(f: (i: Inside) => T) => runInDurableObject(shardStub(), (i) => f(i as unknown as Inside)) as Promise<T>;
    const waiting = async () => Number((await sql<{ n: number }>(`SELECT count(*) AS n FROM "_ember_blobs_new"`))[0]!.n);
    for (let i = 0; i < 8; i++) await run("pages:insert", { doc: { title: `w${i}`, body: content(i, 1_000_000) } });
    await poll(async () => (await waiting()) === 0);
    const real = await inside((i) => i.env);
    await inside((i) => {
      i.env = { ...real, EMBER_FILES: { get: (k: string) => (real.EMBER_FILES as R2Bucket).get(k), put: () => Promise.reject(new Error("R2 failed (test)")) } };
      i.engine.storageOpts.blobBacklogBytes = 13_000_000;
    });
    const seen: unknown[] = [];
    const done = await migrate("encrypt", {
      batchSize: 4,
      onBatch: async (s) => {
        if (!s.waits) return;
        seen.push([s.state, s.pass, s.lastError === `waiting: ${s.waits}`]);
        // The app's own body goes in, and then R2 is back.
        const id = await run("pages:insert", { doc: { title: "the app's", body: content(50, 1_000_000) } }).catch((e: Error) => e.message);
        seen.push(typeof id === "string" && id.startsWith("pages_"), [4, 6].includes((await waiting()) - 1));
        await inside((i) => void (i.env = real));
      },
    });
    // (4 or 6 MB of 6.5, by how the pages before cut the batches, and the app's one.)
    expect(seen).toEqual([["running", 1, true], true, true]);
    expect(done).toMatchObject({ state: "done", changed: 9, conflicts: 0 });
    expect(done.lastError).toBeUndefined();
    await inside((i) => void delete i.engine.storageOpts.blobBacklogBytes);
  });
});
