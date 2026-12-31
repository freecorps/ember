// `ember e2ee migrate|status|pause|resume|cancel` (packages/cli/src/e2ee.ts, PR 7 of @freecorps/ember-e2ee): the
// module lookup in the manifest, the side (server-side `encrypt` of an hpke table; everything else here with the key
// file), the admin calls (tagged JSON: bytes survive), --wait, status exit codes, the typed confirmation and the key
// file checks. The shard is a fake admin runner here; packages/e2ee/test/workerd-migrations drives the same runner
// through a real Worker's admin API.
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { afterAll, describe, expect, it, vi } from "vitest";
import { loadProject } from "../src/config.ts";
import { checkKeyFileMode, e2eeControl, e2eeExitCode, e2eeMigrate, e2eeModule, e2eeSide, e2eeStatus, oldBodyDates, readKeyFile, type E2eeJob, type E2eeModules } from "../src/e2ee.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `e2ee-cli-${process.pid}`);
mkdirSync(root, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const FNS = ["start", "status", "list", "pause", "resume", "cancel", "step", "commit", "batch", "apply", "applyOne", "appendLegacy", "legacyProofs", "orgLinks", "userLinks", "userKtProof", "ktProof", "keyboxes", "scopeKey", "readFile", "writeFile"];
const manifest = {
  schema: {
    tables: {
      notes: { idPrefix: "notes", document: { kind: "object", fields: { title: { optional: false, shape: { kind: "string" } } } }, indexes: [], e2ee: { mode: "optional", scope: "org", fields: ["title"], wkms: ["scope-aes-gcm", "hpke-x25519"] } },
      vault: { idPrefix: "vault", document: { kind: "object", fields: { secret: { optional: false, shape: { kind: "string" } } } }, indexes: [], e2ee: { mode: "required", scope: "org", fields: ["secret"], wkms: ["scope-aes-gcm"] } },
      diary: { idPrefix: "diary", document: { kind: "object", fields: { owner: { optional: false, shape: { kind: "string" } }, text: { optional: true, shape: { kind: "string" } } } }, indexes: [], e2ee: { mode: "optional", scope: "user", fields: ["text"], wkms: ["scope-aes-gcm"], blindIndexes: { t: { field: "text", normalize: "exact" } } } },
    },
  },
  functions: FNS.map((n) => ({ name: `e2eeMigrate:${n}`, type: "mutation", visibility: "internal" })),
};

let n = 0;
function project(m: object = manifest) {
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "app", compatibilityDate: "2026-10-01", environments: { prod: {} } }));
  const p = loadProject(dir);
  mkdirSync(p.generatedDir, { recursive: true });
  writeFileSync(join(p.generatedDir, "manifest.json"), JSON.stringify(m));
  return p;
}

/** A fake admin function runner: one job per (shard, name), the server side progressing on each status read. */
function runner() {
  const calls: Array<{ fn: string; args: Record<string, unknown>; shard: string; as?: string }> = [];
  const jobs = new Map<string, E2eeJob>();
  const fetchImpl = (async (_input: string, init?: RequestInit) => {
    const body = decodeJson(String(init?.body)) as { fn: string; args: Record<string, unknown>; shard: string; as?: { subject: string } };
    calls.push({ fn: body.fn, args: body.args, shard: body.shard, ...(body.as ? { as: body.as.subject } : {}) });
    const key = `${body.shard}/${body.args.table}:${body.args.direction}`;
    const ok = (value: unknown) => new Response(encodeJson({ ok: true, value }), { status: 200 });
    const name = body.fn.split(":")[1];
    const j = jobs.get(key);
    switch (name) {
      case "start": {
        const job: E2eeJob = { name: `${body.args.table}:${body.args.direction}`, direction: body.args.direction as never, table: String(body.args.table), side: (body.args.side ?? "client") as never, state: "running", run: 1, cursor: null, batchSize: Number(body.args.batchSize ?? 50), processed: 0, changed: 0, conflicts: 0, batches: 0 };
        jobs.set(key, job);
        return ok(job);
      }
      case "status":
        if (j && j.state === "running") {
          j.processed += 50;
          j.changed += 50;
          j.batches++;
          if (j.processed >= 100) j.state = "done";
        }
        return ok(j ?? null);
      case "ktProof":
        return ok({ sth: "bundle" });
      case "userKtProof":
        return ok({ sth: `user-bundle@${body.shard}` });
      case "list":
        return ok([...jobs].filter(([k]) => k.startsWith(`${body.shard}/`)).map(([, v]) => v));
      case "pause":
        if (j?.state !== "running") return ok(false);
        j.state = "paused";
        return ok(true);
      case "resume":
        if (j?.state !== "paused") return ok(null);
        j.state = "running";
        j.run++;
        return ok(j);
      case "cancel":
        if (!j) return ok(false);
        j.state = "canceled";
        return ok(true);
      default:
        return new Response(encodeJson({ ok: false, error: { code: "FunctionNotFound", message: body.fn } }), { status: 404 });
    }
  }) as unknown as typeof fetch;
  return { calls, jobs, fetch: fetchImpl };
}

describe("ember e2ee", () => {
  it("finds the E2eeMigrations module; the server side is encrypt into hpke-* without a key file", () => {
    expect(e2eeModule(manifest as never)).toBe("e2eeMigrate");
    expect(() => e2eeModule({ ...manifest, functions: [] } as never)).toThrow(/No E2eeMigrations module/);
    expect(() => e2eeModule(manifest as never, "other")).toThrow(/does not export E2eeMigrations.functions/);
    expect(e2eeSide({ wkms: ["scope-aes-gcm", "hpke-x25519"] }, "encrypt")).toBe("server");
    expect(e2eeSide({ wkms: ["scope-aes-gcm", "hpke-x25519"] }, "encrypt", "keys.json")).toBe("client");
    expect(e2eeSide({ wkms: ["scope-aes-gcm"] }, "encrypt")).toBe("client");
    expect(e2eeSide({ wkms: ["hpke-x25519"] }, "decrypt")).toBe("client");
  });

  it("migrate --direction encrypt (server side) starts on every shard, --wait polls until done; status / pause / resume / cancel", async () => {
    const p = project();
    const r = runner();
    const lines: string[] = [];
    const o = { url: "http://127.0.0.1:8787", adminToken: "tok", project: p, fetch: r.fetch, log: (l: string) => lines.push(l), all: true, catalog: async () => ["org:a", "org:b"] };
    const outs = await e2eeMigrate({ ...o, table: "notes", direction: "encrypt", batchSize: 50, wait: true, pollMs: 1 });
    expect(outs.map((x) => [x.shard, x.job?.state, x.job?.side])).toEqual([["org:a", "done", "server"], ["org:b", "done", "server"]]);
    expect(e2eeExitCode(outs, "wait")).toBe(0);
    expect(r.calls.filter((c) => c.fn === "e2eeMigrate:start").map((c) => [c.shard, c.args])).toEqual([
      ["org:a", { table: "notes", direction: "encrypt", batchSize: 50, side: "server" }],
      ["org:b", { table: "notes", direction: "encrypt", batchSize: 50, side: "server" }],
    ]);
    expect(lines[0]).toBe("encrypt notes on the server (zero-access: the scope's public key), 2 shard(s)");
    const st = await e2eeStatus({ ...o, table: "notes", direction: "encrypt" });
    expect(e2eeExitCode(st, "status")).toBe(0);

    await e2eeMigrate({ ...o, all: false, shard: "org:c", table: "notes", direction: "encrypt" });
    expect(await e2eeControl({ ...o, all: false, shard: "org:c", table: "notes", direction: "encrypt" }, "pause")).toEqual([{ shard: "org:c", ok: true }]);
    expect(r.jobs.get("org:c/notes:encrypt")!.state).toBe("paused");
    expect(e2eeExitCode(await e2eeStatus({ ...o, all: false, shard: "org:c", table: "notes", direction: "encrypt" }), "status")).toBe(1);
    expect(await e2eeControl({ ...o, all: false, shard: "org:c", table: "notes", direction: "encrypt" }, "resume")).toEqual([{ shard: "org:c", ok: true }]);
    expect(r.jobs.get("org:c/notes:encrypt")!).toMatchObject({ state: "running", run: 2 });
    expect(await e2eeControl({ ...o, all: false, shard: "org:c", table: "notes", direction: "encrypt" }, "cancel")).toEqual([{ shard: "org:c", ok: true }]);
  });

  describe("the old bodies of v.blob() fields: a job that is done says until when they stay", () => {
    const DAY = 24 * 3_600_000;
    const T = Date.parse("2026-12-25T10:00:00.000Z");
    const usage = (x: object = {}, t: object = {}) => ({ ok: true, tables: [{ table: "other", goneBodies: 1, goneAt: T + 9 * DAY, goneHere: true }, { table: "pages", goneBodies: 5000, goneAt: T, goneHere: true, ...t }], atLeast: false, graceMs: 31 * DAY, restoredAt: null, ...x });
    const days = (b: object) => {
      const d = oldBodyDates("pages", T, b as never);
      return [d.deletedFrom, d.restorableUntil, d.urlsUntil].map((x) => (Date.parse(x!) - T) / DAY);
    };

    it("the dates: the grace, a restore after it, bodies in R2 only, later edits, a shard too large to be read whole", () => {
      expect(days(usage())).toEqual([31, 61, 7]);
      // A shorter grace. What is in R2 only left the shard's history 30 days after its copy, not after its deletion.
      expect(days(usage({ graceMs: 2 * DAY }))).toEqual([2, 32, 7]);
      expect(days(usage({ graceMs: 2 * DAY }, { goneHere: false }))).toEqual([2, 30, 7]);
      expect(days(usage({}, { goneHere: false }))).toEqual([31, 31, 7]);
      // A restore of the shard, before the job's end and after it.
      expect(days(usage({ restoredAt: T - DAY }))).toEqual([31, 61, 7]);
      expect(days(usage({ restoredAt: T + 5 * DAY }))).toEqual([36, 66, 7]);
      // Edits after the job replace bodies of their own; the job's last one may have gone some time before its end.
      expect(days(usage({}, { goneAt: T + 20 * DAY }))).toEqual([31, 61, 7]);
      expect(days(usage({}, { goneAt: T - 3 * DAY }))).toEqual([28, 58, 4]);
      // Not every row read: the job's end, and as if a small one were there. The same when the bodies are gone by now.
      expect(days(usage({ atLeast: true }, { goneAt: T - 3 * DAY, goneHere: false }))).toEqual([31, 61, 7]);
      expect(days(usage({ atLeast: true, tables: [] }))).toEqual([31, 61, 7]);
      expect(days(usage({ tables: [] }))).toEqual([31, 31, 7]);
    });

    const job = (x: Partial<E2eeJob>): E2eeJob => ({ name: "pages:encrypt", direction: "encrypt", table: "pages", side: "server", state: "done", run: 1, cursor: null, batchSize: 50, processed: 9, changed: 9, conflicts: 0, batches: 1, finishedAt: T, ...x });
    /** `status` / `list` over these jobs, and what the shard answers for the dates. */
    async function status(jobs: E2eeJob[], answer: () => Response | Promise<Response>, json = false) {
      const [lines, asked]: [string[], string[]] = [[], []];
      const fetch = (async (url: string, init?: RequestInit) => {
        if (init?.method === "POST") return new Response(encodeJson({ ok: true, value: jobs }), { status: 200 });
        asked.push(`${new URL(url).pathname}${new URL(url).search} ${(init?.headers as Record<string, string>).authorization}`);
        return answer();
      }) as unknown as typeof globalThis.fetch;
      const outs = await e2eeStatus({ url: "http://127.0.0.1:8787", adminToken: "tok", project: project(), fetch, log: (l) => lines.push(l), shard: "org:a", json });
      return { outs, lines, asked };
    }

    it("`status` says them below the job, for one that is done and replaced bodies only", async () => {
      const { lines, asked, outs } = await status([job({ bodiesReplaced: 1204, bodiesHeld: 3 })], () => Response.json(usage()));
      expect(asked).toEqual(["/api/_ember/blobs?shard=org%3Aa Bearer tok"]);
      expect(lines.slice(1)).toEqual([
        "      1,204 clear bodies are no longer used. They are deleted from 2027-01-26 on, and can come back in a point-in-time restore until 2027-02-25.",
        "      Later if this shard is restored before then.",
        "      A URL signed before now works until it ends, 2027-01-02 at the latest.",
        "      3 more were still in another document when they were replaced: they stay until that one is migrated as well, or deleted.",
      ]);
      expect(outs[0]!.oldBodies).toEqual({ replaced: 1204, held: 3, deletedFrom: "2027-01-25T10:00:00.000Z", restorableUntil: "2027-02-24T10:00:00.000Z", urlsUntil: "2027-01-01T10:00:00.000Z" });
      expect(e2eeExitCode(outs, "status")).toBe(0);

      const others = await status([job({}), job({ state: "running", bodiesReplaced: 5 }), job({ state: "failed", bodiesReplaced: 5 })], () => Response.json(usage()));
      expect([others.asked, others.lines.length]).toEqual([[], 3]);
      const rekey = await status([job({ direction: "rekey", bodiesReplaced: 2 })], () => Response.json(usage()));
      expect(rekey.lines[1]).toMatch(/^ +2 old bodies are no longer used\. /);
      // The number is also that of the jobs before it: what is deleted by now is not said to be there.
      const later = async (t: object, x: object = {}) => (await status([job({ bodiesReplaced: 9 })], () => Response.json(usage(x, t)))).outs[0]!.oldBodies!.replaced;
      expect([await later({ goneBodies: 4 }), await later({ goneBodies: 0, goneAt: null }), await later({ goneBodies: 4 }, { atLeast: true })]).toEqual([4, 0, 9]);
      expect((await status([job({ bodiesReplaced: 9 })], () => Response.json(usage({ tables: [] })))).lines).toHaveLength(1);
      // Of a job that runs, `lastError` is a note.
      expect((await status([job({ state: "running", lastError: "waiting: x" })], () => Response.json(usage()))).lines[0]).toMatch(/  note: waiting: x$/);
    });

    it("`status` says the files that a job replaced, and those whose bytes stay", async () => {
      const says = async (x: Partial<E2eeJob>) => (await status([job(x)], () => Response.json(usage()))).lines.slice(1).map((l) => l.trim());
      expect(await says({ filesReplaced: 1204 })).toEqual(["1,204 clear files were replaced, and their bytes are deleted from the storage."]);
      expect(await says({ state: "running", filesReplaced: 2, direction: "rekey" })).toEqual(["2 old files were replaced: the job is done once their bytes are deleted from the storage."]);
      expect(await says({ filesReplaced: 9, filesHeld: 3, heldFiles: ["f1", "f2"] })).toEqual([
        "9 clear files were replaced.",
        "3 of the clear files are still in the storage, as another file, or another document, has the same bytes: they stay until that one is deleted, or migrated as well (f1, f2, ...).",
      ]);
      expect(await says({ filesReplaced: 0 })).toEqual([]);
    });

    it("a shard that does not say them: \"not known\", never \"done\" alone; --json has the dates, or null and why", async () => {
      const no = { deletedFrom: null, restorableUntil: null, urlsUntil: null };
      const old = usage();
      for (const [answer, why] of [
        [() => Response.json({ ok: false, error: { code: "not_found", message: "unknown admin endpoint" } }, { status: 404 }), "unknown admin endpoint"],
        [() => new Response("<html>", { status: 502 }), "HTTP 502"],
        [() => Promise.reject(new Error("fetch failed")), "fetch failed"],
        // (The admin token goes to no other address.)
        [() => new Response(null, { status: 302, headers: { location: "https://other.test/x" } }), "HTTP 302: a redirect to https://other.test, not an answer of the deployment. No redirect is followed with a credential: use the address that answers"],
        [() => Response.json({ ...old, graceMs: undefined }), "the deployed runtime does not say them: deploy again"],
      ] as const) {
        const { lines, outs } = await status([job({ bodiesReplaced: 2 })], answer);
        expect(lines[1]).toBe(`      2 clear bodies are no longer used, but they may not be gone yet: it is not known until when they stay (${why}).`);
        expect(outs[0]).toMatchObject({ job: { state: "done" }, oldBodies: { replaced: 2, held: 0, ...no, unknown: why } });
      }
      const { lines } = await status([job({ bodiesReplaced: 2 })], () => Response.json(usage()), true);
      expect(JSON.parse(lines.join("\n"))[0].oldBodies).toEqual({ replaced: 2, held: 0, deletedFrom: "2027-01-25T10:00:00.000Z", restorableUntil: "2027-02-24T10:00:00.000Z", urlsUntil: "2027-01-01T10:00:00.000Z" });
    });

    it("the client side asks before anything runs that the app exports readBody", async () => {
      const blob = { optional: false, shape: { kind: "blob" } };
      const pages = { idPrefix: "pages", document: { kind: "object", fields: { title: { optional: false, shape: { kind: "string" } }, body: blob } }, indexes: [], e2ee: { mode: "required", scope: "org", fields: ["title", "body"], wkms: ["scope-aes-gcm"] } };
      const m = { ...manifest, schema: { tables: { ...manifest.schema.tables, pages } } };
      const r = runner();
      const o = { url: "http://127.0.0.1:8787", adminToken: "tok", fetch: r.fetch, log: () => {}, shard: "org:a", direction: "rekey" as const, keyFile: "keys.json" };
      await expect(e2eeMigrate({ ...o, table: "pages", project: project(m) })).rejects.toThrow("pages has an encrypted v.blob(), and e2eeMigrate does not export readBody");
      const has = { ...m, functions: [...m.functions, { name: "e2eeMigrate:readBody", type: "action", visibility: "internal" }] };
      await expect(e2eeMigrate({ ...o, table: "pages", project: project(has) })).rejects.toThrow(/--witness <url>, or --no-kt/);
      await expect(e2eeMigrate({ ...o, table: "notes", project: project(m) })).rejects.toThrow(/--witness <url>, or --no-kt/);
      expect(r.calls).toEqual([]);
    });
  });

  it("the client side needs a key file, a witness (or --no-kt) and the typed confirmation; it runs the e2ee runner here, as the key's admin", async () => {
    const p = project();
    const r = runner();
    const o = { url: "http://127.0.0.1:8787", adminToken: "tok", project: p, fetch: r.fetch, log: () => {}, shard: "org:a" };
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "decrypt" })).rejects.toThrow(/pass --key-file/);
    await expect(e2eeMigrate({ ...o, table: "vault", direction: "decrypt", keyFile: "x" })).rejects.toThrow(/mode: "required"/);
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile: "x" })).rejects.toThrow(/--witness <url>, or --no-kt/);
    const keyFile = join(root, `keys-${n}.json`);
    const b64 = (len: number, fill: number) => Buffer.from(new Uint8Array(len).fill(fill)).toString("base64url");
    const keys = { version: 1, orgId: "acme", chainGen: 1, userId: "ana", scopes: [{ scope: "org:acme", epoch: 1, kem: "x25519", secret: b64(32, 7) }], signer: { suite: "classic", secretKey: b64(32, 9) } };
    // Readable by others: refused (it holds every scope secret and the signing key).
    writeFileSync(keyFile, JSON.stringify({ ...keys, pin: { the: "pin" } }), { mode: 0o644 });
    chmodSync(keyFile, 0o644);
    expect(() => readKeyFile(keyFile)).toThrow(/readable by other users \(mode 0644\).*chmod 600/);
    expect(() => checkKeyFileMode(keyFile, "win32")).not.toThrow();
    chmodSync(keyFile, 0o600);
    expect(readKeyFile(keyFile)).toMatchObject({ orgId: "acme", userId: "ana" });
    writeFileSync(`${keyFile}.bad`, JSON.stringify({ version: 1, orgId: "acme", chainGen: 1, userId: "ana", scopes: [{ scope: "org:acme", epoch: 1, kem: "rot13", secret: "x" }], signer: { suite: "classic", secretKey: "x" } }), { mode: 0o600 });
    expect(() => readKeyFile(`${keyFile}.bad`)).toThrow(/scopes must be/);
    // No pin and no witness: the chain would be the server's word (TOFU): refused before anything runs.
    const unpinned = join(root, `keys-${n}-nopin.json`);
    writeFileSync(unpinned, JSON.stringify(keys), { mode: 0o600 });
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile: unpinned, noKt: true, yes: true })).rejects.toThrow(/needs a trust anchor: a pin/);
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile: unpinned, noKt: true, witness: "https://w.example" })).rejects.toThrow(/not both/);
    // A "user" table: the document field naming its user is required (never the operator's own identity).
    await expect(e2eeMigrate({ ...o, table: "diary", direction: "rekey", keyFile, noKt: true, yes: true })).rejects.toThrow(/--user-field <field>/);
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile, noKt: true, as: "bob" })).rejects.toThrow(/the key file's signer is ana's/);
    // Not confirmed: nothing runs.
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile, noKt: true, minHead: "1:1", confirm: async () => "nope" })).rejects.toThrow(/not confirmed/);

    const seen: Array<Record<string, unknown>> = [];
    const added: unknown[] = [];
    const held: Uint8Array[] = [];
    let cleared = 0;
    const fake: E2eeModules = {
      E2eeKeyring: class {
        addScope(ref: unknown, secret: Uint8Array, kem: string) {
          added.push({ ref, secret: [...secret.slice(0, 2)], kem });
          held.push(secret);
        }
        clear() {
          cleared++;
        }
      },
      collectSigchainPages: async (_chain, fetchPage) => {
        await fetchPage(1).catch(() => null);
        return { links: [] };
      },
      verifyOrgSigchain: () => ({ state: { orgId: "acme" } }),
      pinFromJSON: (x) => x,
      runClientMigration: async (opts) => {
        seen.push(opts);
        // The transport goes to the app's module, acting as the key's admin, on this shard.
        await (opts.transport as { query(fn: string, a: unknown): Promise<unknown> }).query("e2eeMigrate:status", { table: "notes", direction: "rekey" }).catch(() => null);
        return { name: "notes:rekey", direction: "rekey", table: "notes", side: "client", state: "done", run: 1, cursor: "c", batchSize: 50, processed: 3, changed: 3, conflicts: 0, batches: 1 };
      },
    };
    const outs = await e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile, noKt: true, minHead: "1:1", yes: true, e2ee: fake, clientConcurrency: 2, delayMs: 10 });
    expect(outs).toEqual([{ shard: "org:a", job: expect.objectContaining({ state: "done", changed: 3 }) }]);
    expect(added).toEqual([{ ref: { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 1 }, secret: [7, 7], kem: "x25519" }]);
    expect(seen[0]).toMatchObject({ module: "e2eeMigrate", table: "notes", direction: "rekey", concurrency: 2, delayMs: 10, grants: { grantor: { userId: "ana" } }, legacy: { kt: false } });
    expect(r.calls.find((c) => c.fn === "e2eeMigrate:orgLinks")).toMatchObject({ shard: "org:a", as: "ana", args: { fromSeq: 1 } });
    expect(r.calls.find((c) => c.fn === "e2eeMigrate:status")).toMatchObject({ as: "ana" });
    // The shard the transport reaches is what the AAD binds; the pin is the key file's.
    expect(seen[0]).toMatchObject({ shard: "org:a" });
    // The signing key, the decoded scope secrets and the keyring are cleared once the run is over.
    expect([...((seen[0]!.legacy as { signer: { secretKey: Uint8Array } }).signer.secretKey)].every((b) => b === 0)).toBe(true);
    expect(held.every((x) => x.every((b) => b === 0))).toBe(true);
    expect(cleared).toBe(1);

    // ... also when the run throws.
    const throwing = { ...fake, runClientMigration: async () => Promise.reject(new Error("boom")) };
    const outs2 = await e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile, noKt: true, minHead: "1:1", yes: true, e2ee: throwing });
    expect(outs2).toEqual([{ shard: "org:a", job: null, error: "boom" }]);
    expect(cleared).toBe(2);

    // --witness: the module must provide the witness; then the org and every refresh are KT-verified results.
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile: unpinned, witness: "https://w.example", minHead: "1:1", yes: true, e2ee: fake })).rejects.toThrow(/does not export httpWitness/);
    const ktCalls: unknown[] = [];
    const withKt: E2eeModules = {
      ...fake,
      httpWitness: (url) => ({ url }),
      verifyOrgWithKt: async (_links, opts, kt) => (ktCalls.push({ opts, kt }), { state: { orgId: "acme", legacyImports: [{ seq: 3 }] }, ktStatus: "verified" }),
      // The served chain is consulted only for the imports beyond the witnessed head (more only ever means "legacy").
      verifyOrgSigchain: () => ({ state: { orgId: "acme", legacyImports: [{ seq: 3 }, { seq: 9 }] }, firstContact: true }),
    };
    seen.length = 0;
    await e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile: unpinned, witness: "https://w.example", minHead: "1:1", yes: true, e2ee: withKt });
    expect(seen[0]!.org).toMatchObject({ ktStatus: "verified", state: { legacyImports: [{ seq: 3 }, { seq: 9 }] } });
    expect(await (seen[0]!.refreshOrg as () => Promise<unknown>)()).toMatchObject({ ktStatus: "verified" });
    expect((seen[0]!.legacy as { verifyKt?: unknown }).verifyKt).toBe(seen[0]!.refreshOrg);
    // Strict: an unreachable witness fails the run (never `unverified-offline` on a head the server picked).
    expect(ktCalls[0]).toMatchObject({ opts: { orgId: "acme" }, kt: { logId: "org:acme", witness: { url: "https://w.example" }, verificationMode: "strict" } });

    // --all-documents reaches the runner (`all`); --all keeps selecting shards. --policy-module and a confirmed
    // policy change go through too, the latter into the verifier's options.
    seen.length = 0;
    const verOpts: unknown[] = [];
    const changed: E2eeModules = { ...fake, verifyOrgSigchain: (_l, opts) => (verOpts.push(opts), { state: { orgId: "acme" }, status: "policyChanged", policyChange: { chainGen: 1, seq: 7, hash: new Uint8Array(32).fill(1) } }) };
    const logged: string[] = [];
    const hash = Buffer.from(new Uint8Array(32).fill(1)).toString("base64url");
    await e2eeMigrate({ ...o, log: (l: string) => logged.push(l), table: "notes", direction: "rekey", keyFile, noKt: true, minHead: "1:1", yes: true, e2ee: changed, allDocuments: true, policyModule: "docs", acceptPolicyChange: `1:7:${hash}` });
    expect(seen[0]).toMatchObject({ all: true, policyModule: "docs" });
    expect(verOpts[0]).toMatchObject({ acceptPolicyChange: { chainGen: 1, seq: 7 } });
    expect(logged.some((l) => l.includes(`--accept-policy-change 1:7:${hash}`))).toBe(true);
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "decrypt", keyFile, noKt: true, minHead: "1:1", yes: true, e2ee: fake, allDocuments: true })).rejects.toThrow(/--all-documents is for --direction rekey/);
    // Checked before the server / client split: a server-side encrypt is never started with it.
    const starts = r.calls.filter((c) => c.fn === "e2eeMigrate:start").length;
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "encrypt", allDocuments: true })).rejects.toThrow(/--all-documents is for --direction rekey/);
    expect(r.calls.filter((c) => c.fn === "e2eeMigrate:start").length).toBe(starts);

    // A device-signed grant's grantor: without a witness there is no hook (the runner stops on such a grant, or drops
    // it when opted in): the server's copy of the user chain alone could stop before a `revoke_device`.
    seen.length = 0;
    await e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile, noKt: true, minHead: "1:1", yes: true, e2ee: fake });
    expect((seen[0]!.grants as { grantorChain?: unknown }).grantorChain).toBeUndefined();
    // With the witness: the chain from the directory (`userLinks`), verified with Key Transparency against the
    // directory's log (`userKtProof`, in global:main for a replicated directory), strict; uncovered links stop it.
    const userCalls: unknown[] = [];
    let pending = 0;
    const withUsers: E2eeModules = {
      ...withKt,
      verifyOrgWithKt: async () => ({ state: { orgId: "acme" }, ktStatus: "verified", pendingLinks: 0 }),
      collectSigchainPages: async (chain, fetchPage) => (chain === "user" ? (await fetchPage(1).catch(() => null), { links: ["l1"] }) : { links: [] }),
      verifyUserWithKt: async (links, opts, kt) => (userCalls.push({ links, opts, kt }), { state: { userId: opts.userId }, pendingLinks: pending, ktStatus: "verified" }),
    };
    seen.length = 0;
    await e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile: unpinned, witness: "https://w.example", minHead: "1:1", yes: true, e2ee: withUsers });
    const chainOf = (seen[0]!.grants as { grantorChain?: (u: string) => Promise<unknown> }).grantorChain!;
    expect(await chainOf("bob")).toEqual({ userId: "bob" });
    expect(userCalls[0]).toMatchObject({ links: ["l1"], opts: { userId: "bob", verificationMode: "strict" }, kt: { bundle: { sth: "user-bundle@global:main" }, logId: "users", witness: { url: "https://w.example" }, verificationMode: "strict" } });
    expect(r.calls.find((c) => c.fn === "e2eeMigrate:userLinks")).toMatchObject({ shard: "org:a", args: { userId: "bob", fromSeq: 1 }, as: "ana" });
    pending = 1;
    await expect(chainOf("bob")).rejects.toThrow(/does not cover yet/);
    // A sharded directory (the app declares e2ee_dir): bob's chain and its log are read in e2ee_dir:bob.
    const ps = project({ ...manifest, schema: { ...manifest.schema, shards: { e2ee_dir: { key: { kind: "string" } } } } });
    seen.length = 0;
    pending = 0;
    await e2eeMigrate({ ...o, project: ps, table: "notes", direction: "rekey", keyFile: unpinned, witness: "https://w.example", minHead: "1:1", yes: true, e2ee: withUsers });
    await (seen[0]!.grants as { grantorChain: (u: string) => Promise<unknown> }).grantorChain("bob");
    expect(r.calls.filter((c) => c.fn === "e2eeMigrate:userLinks").at(-1)).toMatchObject({ shard: "e2ee_dir:bob" });
    expect(userCalls.at(-1)).toMatchObject({ kt: { bundle: { sth: "user-bundle@e2ee_dir:bob" }, logId: "users:bob" } });

    // rekey / upgrade-pq / decrypt need --min-head in every mode: a server can serve exactly the pinned prefix, and
    // stop mapping links into its KT log at that point too (the witness then covers everything served: R1).
    for (const direction of ["rekey", "upgrade-pq", "decrypt"] as const) await expect(e2eeMigrate({ ...o, table: "notes", direction, keyFile, noKt: true, yes: true, e2ee: fake })).rejects.toThrow(/--min-head <chainGen>:<seq>/);
    for (const direction of ["rekey", "upgrade-pq", "decrypt"] as const) await expect(e2eeMigrate({ ...o, table: "notes", direction, keyFile: unpinned, witness: "https://w.example", yes: true, e2ee: withKt })).rejects.toThrow(/--min-head <chainGen>:<seq>.*also with --witness/);
    for (const minHead of ["1", "0:3", "1:x", "1:2:3"]) await expect(e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile, noKt: true, minHead, yes: true, e2ee: fake })).rejects.toThrow(/--min-head must be/);
    seen.length = 0;
    const warned: string[] = [];
    await e2eeMigrate({ ...o, log: (l: string) => warned.push(l), table: "notes", direction: "rekey", keyFile, noKt: true, minHead: "1:42", yes: true, e2ee: fake, allDocuments: true, revoke: ["g1", "user:cy"], dropUnreachableGrants: "notes" });
    expect(seen[0]).toMatchObject({ minHead: { chainGen: 1, seq: 42 }, all: true, grants: { revoke: ["g1", "user:cy"], dropUnreachable: true } });
    // Comma-separated operands are split; one that names no selector (`--revoke=,`) never reads as "no revocation".
    seen.length = 0;
    await e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile, noKt: true, minHead: "1:42", yes: true, e2ee: fake, allDocuments: true, revoke: ["g1, user:cy", "g2"] });
    expect(seen[0]).toMatchObject({ grants: { revoke: ["g1", "user:cy", "g2"] } });
    for (const revoke of [[","], [""], [" "], ["g1,"], ["g1", ","]]) await expect(e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile, noKt: true, minHead: "1:42", yes: true, e2ee: fake, allDocuments: true, revoke })).rejects.toThrow(/--revoke takes a grant id or a target/);
    // A revocation acts on every document: without --all-documents a current-epoch document would keep the grant.
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile, noKt: true, minHead: "1:42", yes: true, e2ee: fake, revoke: ["g1"] })).rejects.toThrow(/--revoke needs --direction rekey --all-documents/);
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "upgrade-pq", keyFile, noKt: true, minHead: "1:42", yes: true, e2ee: fake, revoke: ["g1"] })).rejects.toThrow(/--revoke needs --direction rekey --all-documents/);
    // #203 (N3): one grant dropped by gid, on any client re-seal, without --all-documents.
    seen.length = 0;
    await e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile, noKt: true, minHead: "1:42", yes: true, e2ee: fake, dropGrant: ["g7, g8"] });
    expect(seen[0]).toMatchObject({ grants: { drop: ["g7", "g8"] } });
    expect((seen[0]!.grants as { revoke?: unknown }).revoke).toBeUndefined();
    for (const dropGrant of [[","], [""], ["g1,"]]) await expect(e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile, noKt: true, minHead: "1:42", yes: true, e2ee: fake, dropGrant })).rejects.toThrow(/--drop-grant takes grant ids/);
    for (const direction of ["encrypt", "decrypt"] as const) await expect(e2eeMigrate({ ...o, table: "notes", direction, keyFile, noKt: true, minHead: "1:42", yes: true, e2ee: fake, dropGrant: ["g1"] })).rejects.toThrow(/--drop-grant is for a client-side re-seal/);
    // Without --witness no device grant can be checked: dropping them all is said out loud.
    expect(warned.some((l) => /^warning: --drop-unreachable-grants without --witness drops EVERY grant a device signed/.test(l))).toBe(true);
    // Dropping grants takes the table name as its typed confirmation.
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile, noKt: true, minHead: "1:42", yes: true, e2ee: fake, dropUnreachableGrants: "yes" })).rejects.toThrow(/takes the table name/);
    // A run that stops on a grant: the job's reason (its gid and document) is in the error.
    r.jobs.set("org:a/notes:rekey", { name: "notes:rekey", direction: "rekey", table: "notes", side: "client", state: "failed", run: 2, cursor: null, batchSize: 50, processed: 0, changed: 0, conflicts: 0, batches: 1, lastError: "E2eeMigrationFailed: recipient: grant g9 of document notes_1" });
    const outs3 = await e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile, noKt: true, minHead: "1:42", yes: true, e2ee: throwing });
    expect(outs3[0]!.error).toBe("boom (E2eeMigrationFailed: recipient: grant g9 of document notes_1)");
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "rekey", keyFile, noKt: true, minHead: "1:1", yes: true, e2ee: fake, acceptPolicyChange: "nope" })).rejects.toThrow(/--accept-policy-change must be/);

    // A "user" table with --user-field: the scope from the document; its blind indexes are recomputed.
    seen.length = 0;
    await e2eeMigrate({ ...o, table: "diary", direction: "rekey", keyFile, noKt: true, minHead: "1:1", yes: true, e2ee: fake, userField: "owner" });
    expect((seen[0]!.userScope as (d: object) => string)({ owner: "u_1" })).toBe("user:u_1");
    expect(seen[0]!.blindIndexes).toEqual({ t: { field: "text", normalize: "exact" } });
  });

  it("--purge-audit (#203): once encrypt is done, the audit log of each shard, then the R2 archives once", async () => {
    const withPurge = { ...manifest, functions: [...manifest.functions, { name: "e2eeMigrate:purgeAudit", type: "action", visibility: "internal" }] };
    const p = project(withPurge);
    const r = runner();
    const purges: Array<{ shard: string; args: Record<string, unknown> }> = [];
    /** What global:main's own shard catalog (`GET /api/_ember/shards`) lists; null: it answers HTTP 500. */
    let runtimeCatalog: string[] | null = ["org:a", "org:b"];
    /** Whether the runtime has `shards-kinds-all` (#218 slice 3: the catalog read across every kind). */
    let kindsAll = false;
    /** A lossy bucketed catalog (#218 slice 5a′, a runtime with `shards-losses`): 503 `directory_lossy` unless `lossy=ok`. */
    let lossyCatalog = false;
    const listed: string[] = [];
    let marks = false;
    const fetchImpl = (async (input: string, init?: RequestInit) => {
      if (String(input).includes("/api/_ember/capabilities")) return new Response(JSON.stringify({ ok: true, level: kindsAll ? 23 : 22, features: [...(kindsAll ? ["shards", "shards-kinds-all"] : ["shards"]), ...(lossyCatalog ? ["shards-losses"] : [])] }), { status: 200 });
      if (String(input).includes("/api/_ember/shards")) {
        listed.push(String(input));
        if (lossyCatalog && !String(input).includes("lossy=ok")) return new Response(JSON.stringify({ ok: false, error: { code: "directory_lossy", message: "lossy" } }), { status: 503 });
        if (lossyCatalog) return new Response(JSON.stringify({ ok: true, shards: (runtimeCatalog ?? []).map((shard) => ({ shard })), next: null, lossy: true }), { status: 200 });
        return runtimeCatalog ? new Response(JSON.stringify({ ok: true, shards: runtimeCatalog.map((shard) => ({ shard })), next: null }), { status: 200 }) : new Response(JSON.stringify({ ok: false, error: { message: "down" } }), { status: 500 });
      }
      const body = decodeJson(String(init?.body)) as { fn: string; args: Record<string, unknown>; shard: string };
      if (body.fn !== "e2eeMigrate:purgeAudit") return r.fetch(input, init);
      purges.push({ shard: body.shard, args: body.args });
      // Two pages each: a cursor, then done.
      const first = body.args.cursor === null;
      return new Response(encodeJson({ ok: true, value: { done: !first, cursor: first ? "c1" : null, processed: 2, rows: 3, ...(body.args.archives ? { unreconciled: 1, ...(marks && first ? { marked: true } : {}) } : {}) } }), { status: 200 });
    }) as unknown as typeof fetch;
    const lines: string[] = [];
    const o = { url: "http://127.0.0.1:8787", adminToken: "tok", project: p, fetch: fetchImpl, log: (l: string) => lines.push(l), all: true, catalog: async () => ["org:a", "org:b"] };
    // The server side needs --wait (the purge runs once the job is done); only encrypt; only with the app's purgeAudit.
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "encrypt", purgeAudit: "redact" })).rejects.toThrow(/needs --wait/);
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "rekey", purgeAudit: "redact" })).rejects.toThrow(/--purge-audit is for --direction encrypt/);
    await expect(e2eeMigrate({ ...o, table: "notes", direction: "encrypt", wait: true, purgeAudit: "nope" as never })).rejects.toThrow(/redact or delete/);
    await expect(e2eeMigrate({ ...o, project: project(), table: "notes", direction: "encrypt", wait: true, purgeAudit: "redact" })).rejects.toThrow(/exports no purgeAudit/);
    expect(purges).toEqual([]);
    const outs = await e2eeMigrate({ ...o, table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "redact" });
    expect(outs.map((x) => [x.shard, x.job?.state, x.error])).toEqual([["org:a", "done", undefined], ["org:b", "done", undefined]]);
    expect(purges.map((x) => [x.shard, x.args.archives ?? false, x.args.cursor])).toEqual([
      ["org:a", false, null],
      ["org:a", false, "c1"],
      ["org:b", false, null],
      ["org:b", false, "c1"],
      ["org:a", true, null],
      ["org:a", true, "c1"],
    ]);
    expect(purges.every((x) => x.args.table === "notes" && x.args.mode === "redact")).toBe(true);
    expect(lines).toContain("  org:a: audit log: 4 row(s) of notes redacted where they held plaintext");
    expect(lines).toContain("  audit archives (R2): 6 row(s) of notes redacted");
    // Archives scrubbed whose batch rows the scrub could not find are said out loud (#207).
    expect(lines).toContain("warning: 2 archive(s) from before this release name no shard and their batch is in none of the audit cron's shards (config.shardKinds): scrubbed, but their dashboard rows keep the old count");

    // A shard whose job vanished (status: null, no error) is left alone, not failed; a shard whose job is not done fails,
    // and any failed shard prevents scrubbing the shared R2 archive prefix (so plaintext on that shard is not archived after).
    const r2 = runner();
    const purged: Array<{ shard: string; archives: boolean }> = [];
    const vanishing = (async (input: string, init?: RequestInit) => {
      const body = decodeJson(String(init?.body)) as { fn: string; args: Record<string, unknown>; shard: string };
      if (body.fn === "e2eeMigrate:purgeAudit") {
        purged.push({ shard: body.shard, archives: Boolean(body.args.archives) });
        return new Response(encodeJson({ ok: true, value: { done: true, cursor: null, processed: 0, rows: 0 } }), { status: 200 });
      }
      if (body.fn === "e2eeMigrate:status" && body.shard === "org:b") return new Response(encodeJson({ ok: true, value: null }), { status: 200 });
      if (body.fn === "e2eeMigrate:status" && body.shard === "org:c") return new Response(encodeJson({ ok: true, value: { ...r2.jobs.get("org:c/notes:encrypt")!, state: "paused" } }), { status: 200 });
      return r2.fetch(input, init);
    }) as unknown as typeof fetch;
    lines.length = 0;
    const outs2 = await e2eeMigrate({ ...o, fetch: vanishing, catalog: async () => ["org:a", "org:b", "org:c"], table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "redact" });
    expect(outs2.map((x) => [x.shard, x.job?.state ?? null, x.error])).toEqual([
      ["org:a", "done", undefined],
      ["org:b", null, undefined],
      ["org:c", "paused", "audit not purged: the job is paused (run again once it is done)"],
    ]);
    expect(lines).toContain("  org:b: no job, audit log left alone");
    expect(lines).toContain("  audit archives (R2): skipped because one or more shards failed (re-run once every shard succeeds)");
    expect(purged).toEqual([{ shard: "org:a", archives: false }]);

    // If a shard's audit purge fails, R2 archive scrubbing is skipped as well (and JSON output stays valid JSON).
    const r3 = runner();
    const purged3: Array<{ shard: string; archives: boolean }> = [];
    const failingPurge = (async (input: string, init?: RequestInit) => {
      const body = decodeJson(String(init?.body)) as { fn: string; args: Record<string, unknown>; shard: string };
      if (body.fn === "e2eeMigrate:purgeAudit") {
        purged3.push({ shard: body.shard, archives: Boolean(body.args.archives) });
        if (body.shard === "org:b") return new Response(encodeJson({ ok: false, error: { code: "Internal", message: "shard b purge broke" } }), { status: 500 });
        return new Response(encodeJson({ ok: true, value: { done: true, cursor: null, processed: 1, rows: 0 } }), { status: 200 });
      }
      return r3.fetch(input, init);
    }) as unknown as typeof fetch;
    lines.length = 0;
    const outs3 = await e2eeMigrate({ ...o, json: true, fetch: failingPurge, catalog: async () => ["org:a", "org:b"], table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "redact" });
    expect(outs3.map((x) => [x.shard, x.job?.state, x.error])).toEqual([
      ["org:a", "done", undefined],
      ["org:b", "done", "audit purge: shard b purge broke"],
    ]);
    expect(purged3).toEqual([
      { shard: "org:a", archives: false },
      { shard: "org:b", archives: false },
    ]);
    expect(JSON.parse(lines[0]!)).toEqual(outs3);

    // #207: the archives hold every shard's history: a --shard run (or --all --kind) purges its shard only, never the
    // archives by table name (another shard's archived rows were neither checked nor purged).
    purges.length = 0;
    lines.length = 0;
    const one = await e2eeMigrate({ ...o, all: false, shard: "org:a", table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "delete" });
    expect(one.map((x) => [x.shard, x.error])).toEqual([["org:a", undefined]]);
    expect(purges.map((x) => [x.shard, x.args.archives ?? false])).toEqual([
      ["org:a", false],
      ["org:a", false],
    ]);
    expect(lines.some((l) => l.startsWith("  audit archives (R2): not scrubbed: they hold every shard's history; run with --all (no --kind)"))).toBe(true);
    purges.length = 0;
    await e2eeMigrate({ ...o, kind: "org", table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "delete" });
    expect(purges.some((x) => x.args.archives)).toBe(false);

    // #207: global:main's own catalog names a shard the registry missed (never checked nor purged): no archive scrub.
    // Nor when that catalog cannot be read (fail closed).
    for (const [cat, why] of [
      [["org:a", "org:b", "org:z"], "global:main's shard catalog lists 1 shard(s) the registry did not (org:z): run again once the registry lists them"],
      [null, "global:main's shard catalog could not be read"],
    ] as const) {
      runtimeCatalog = cat ? [...cat] : null;
      purges.length = 0;
      lines.length = 0;
      const outs5 = await e2eeMigrate({ ...o, table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "delete" });
      expect(purges.filter((x) => !x.args.archives)).toHaveLength(4);
      expect(purges.some((x) => x.args.archives)).toBe(false);
      expect(lines.some((l) => l.startsWith(`  audit archives (R2): not scrubbed: ${why}`))).toBe(true);
      // An install-wide purge that could not finish says so in its outcomes (`--json` included): a non-zero exit.
      expect(outs5[0]!.error).toMatch(new RegExp(`^audit archives \\(R2\\) not scrubbed: ${why.slice(0, 30).replace(/[()]/g, "\\$&")}`));
      expect(outs5.slice(1).every((x) => !x.error)).toBe(true);
      expect(e2eeExitCode(outs5, "migrate")).toBe(1);
      lines.length = 0;
      const json = await e2eeMigrate({ ...o, json: true, table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "delete" });
      expect(JSON.parse(lines[0]!)[0].error).toMatch(/^audit archives \(R2\) not scrubbed: /);
      expect(e2eeExitCode(json, "migrate")).toBe(1);
    }
    // A --shard run skips the archives by design: not an error.
    expect(one[0]!.error).toBeUndefined();
    runtimeCatalog = ["org:a", "org:b"];
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.some((u) => u.includes("kinds=all"))).toBe(false);
    // A runtime with `shards-kinds-all` is read across kinds (#218 slice 3b): a shard of a kind dropped from the schema
    // that the registry never listed also keeps the archives from being scrubbed.
    kindsAll = true;
    runtimeCatalog = ["dropped:x", "org:a", "org:b"];
    listed.length = 0;
    lines.length = 0;
    await e2eeMigrate({ ...o, table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "delete" });
    expect(listed.length).toBeGreaterThan(0);
    expect(listed.every((u) => u.includes("kinds=all"))).toBe(true);
    expect(lines.some((l) => l.startsWith("  audit archives (R2): not scrubbed: global:main's shard catalog lists 1 shard(s) the registry did not (dropped:x)"))).toBe(true);
    kindsAll = false;
    runtimeCatalog = ["org:a", "org:b"];
    listed.length = 0;

    // #218 slice 5a′ (catalog §4.4 layer 1): on a bucketed catalog, any loss (acknowledged too), a quarantined name or
    // an unchecked one refuses the archive scrub (--accept-directory-loss overrides); a global environment never.
    const loss = { loss: 1, cause: "flip:i1", kind: "legacy" as const, scope: "all", gen: null, at: 1, deployedAt: null, ackFast: false };
    const none = { since: 0, acked: 0, rows: [] };
    for (const [facts, why, catalog] of [
      [{ layout: "buckets", losses: { since: 1, acked: 1, rows: [loss] }, quarantined: 0 }, "the directory recorded loss(es) 1 (flip:i1): shards may be missing from the list, acknowledged or not", null],
      [{ layout: "buckets", losses: none, quarantined: 2 }, "2 name(s) are quarantined in the registry", null],
      [{ layout: "buckets", losses: none, quarantined: 0 }, "1 listed shard name(s) are unchecked", ["org:a", "org:�"]],
      // Slice 6b′: a pending root-reset loss, and the occupancy cross-check finding a pair or not running (V1).
      [{ layout: "buckets", losses: { ...none, pending: ["root-reset:r1"] }, quarantined: 0 }, "a root-reset loss is pending (root-reset:r1)", null],
      [{ layout: "buckets", losses: none, quarantined: 0, occupancy: { missing: ["org@3"], errors: [] } }, "the occupancy cross-check found 1 group(s) the directory root did not list (org@3)", null],
      [{ layout: "buckets", losses: none, quarantined: 0, occupancy: { error: "this runtime does not serve shards-occupancy-cross-check (admin API level 32)" } }, "the occupancy cross-check did not run (this runtime does not serve", null],
      [null, "the shard directory's losses could not be read (root down)", null],
    ] as const) {
      runtimeCatalog = catalog ? [...catalog] : ["org:a", "org:b"];
      const directoryFacts = async () => {
        if (!facts) throw new Error("root down");
        return JSON.parse(JSON.stringify(facts)) as { layout: "buckets"; losses: { since: number; acked: number; rows: Array<typeof loss>; pending?: string[] }; quarantined: number; occupancy?: { missing: string[]; errors: string[] } | { error: string } };
      };
      purges.length = 0;
      lines.length = 0;
      const refused = await e2eeMigrate({ ...o, directoryFacts, table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "delete" });
      expect(purges.some((x) => x.args.archives)).toBe(false);
      expect(lines.some((l) => l.startsWith(`  audit archives (R2): not scrubbed: ${why}`))).toBe(true);
      expect(e2eeExitCode(refused, "migrate")).toBe(1);
      if (!facts) continue;
      // --accept-directory-loss: scrubbed, the refusal said out loud (an unchecked name is still one the registry missed).
      purges.length = 0;
      lines.length = 0;
      await e2eeMigrate({ ...o, directoryFacts, acceptDirectoryLoss: true, ...(catalog ? { catalog: async () => [...catalog] } : {}), table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "delete" });
      expect(lines.some((l) => l.startsWith(`  warning: --accept-directory-loss: ${why}`))).toBe(true);
      expect(purges.some((x) => x.args.archives)).toBe(true);
    }
    // An unacknowledged loss: the catalog read fails closed, naming ack-loss; under --accept-directory-loss alone it is
    // read with lossy=ok and the run warns loudly (catalog 5a-10, review A on #365 m7).
    runtimeCatalog = ["org:a", "org:b"];
    lossyCatalog = true;
    const unacked = async () => ({ layout: "buckets" as const, losses: { since: 1, acked: 0, rows: [loss] }, quarantined: 0 });
    purges.length = 0;
    lines.length = 0;
    expect(e2eeExitCode(await e2eeMigrate({ ...o, directoryFacts: unacked, table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "delete" }), "migrate")).toBe(1);
    expect(purges.some((x) => x.args.archives)).toBe(false);
    expect(lines.some((l) => l.startsWith("  audit archives (R2): not scrubbed: the bucketed shard catalog has an unacknowledged loss, so its list may miss shards: acknowledge it once recovered (`ember shards directory status`, then `ember shards directory ack-loss <L>`), or pass --accept-directory-loss"))).toBe(true);
    expect(listed.some((u) => u.includes("lossy=ok"))).toBe(false);
    lines.length = 0;
    await e2eeMigrate({ ...o, directoryFacts: unacked, acceptDirectoryLoss: true, table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "delete" });
    expect(listed.some((u) => u.includes("lossy=ok"))).toBe(true);
    expect(lines).toContain("  WARNING: --accept-directory-loss: the shard catalog has an UNACKNOWLEDGED loss; the list was read with lossy=ok and may miss shards, which keep the table's plaintext in their own audit log");
    expect(purges.some((x) => x.args.archives)).toBe(true);
    // Only the scrub says whether the app's audit log marks the table, so that a missed shard's archiver holds back (#261).
    const unmarked = "warning: --accept-directory-loss: the app's @freecorps/ember-audit is of a release that marks no table: a shard missing from the list still writes the table's plaintext to R2. Deploy this release, then run this again";
    expect(lines).toContain(unmarked);
    marks = true;
    lines.length = 0;
    await e2eeMigrate({ ...o, directoryFacts: unacked, acceptDirectoryLoss: true, table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "delete" });
    expect(lines).not.toContain(unmarked);
    expect(lines).toContain("  a shard missing from the list keeps the rows of notes that hold plaintext in its own audit log, out of R2, until it is purged too");
    lossyCatalog = false;

    runtimeCatalog = ["org:a", "org:b"];
    purges.length = 0;
    await e2eeMigrate({ ...o, directoryFacts: async () => ({ layout: "global", losses: { since: 1, acked: 0, rows: [loss] }, quarantined: 3 }), table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "delete" });
    expect(purges.some((x) => x.args.archives)).toBe(true);

    // A page that is not done without a cursor is an error on its shard, never read as the end of the purge.
    const r4 = runner();
    const noCursor = (async (input: string, init?: RequestInit) => {
      const body = decodeJson(String(init?.body)) as { fn: string; args: Record<string, unknown>; shard: string };
      if (body.fn === "e2eeMigrate:purgeAudit") return new Response(encodeJson({ ok: true, value: { done: false, cursor: null, processed: 1 } }), { status: 200 });
      return r4.fetch(input, init);
    }) as unknown as typeof fetch;
    const outs4 = await e2eeMigrate({ ...o, fetch: noCursor, catalog: async () => ["org:a"], table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "redact" });
    expect(outs4[0]!.error).toBe("audit purge: the purge of notes is not done but returned no cursor: run again");
    // Nor a cursor that never moves (#207): a few tries, then an error naming it.
    let stuckCalls = 0;
    const r5 = runner();
    const stuckFetch = (async (input: string, init?: RequestInit) => {
      if ((decodeJson(String(init?.body)) as { fn: string }).fn !== "e2eeMigrate:purgeAudit") return r5.fetch(input, init);
      stuckCalls++;
      return new Response(encodeJson({ ok: true, value: { done: false, cursor: "c1", processed: 0 } }), { status: 200 });
    }) as unknown as typeof fetch;
    const outs6 = await e2eeMigrate({ ...o, fetch: stuckFetch, catalog: async () => ["org:a"], table: "notes", direction: "encrypt", wait: true, pollMs: 1, purgeAudit: "redact" });
    expect(outs6[0]!.error).toBe('audit purge: the purge of notes did not advance past "c1" (another purge holds it?): run again');
    expect(stuckCalls).toBe(7);
  });

  it("an empty --key-file is refused, never read as \"no key file\" (which would start the server-side encrypt)", async () => {
    const r = runner();
    const o = { url: "http://127.0.0.1:8787", adminToken: "tok", project: project(), fetch: r.fetch, log: () => {}, shard: "org:a" };
    for (const keyFile of ["", "  "]) await expect(e2eeMigrate({ ...o, table: "notes", direction: "encrypt", keyFile })).rejects.toThrow(/--key-file needs a path/);
    expect(r.calls.filter((c) => c.fn === "e2eeMigrate:start")).toEqual([]);
  });

  it("--wait-timeout bounds a status request in flight: a stalled shard stops the wait, the server job keeps running", async () => {
    // Controlled timers (setTimeout and Date only: I/O and setImmediate stay real), so the machine's load never decides
    // whether the status request starts before the deadline: the request is let start, then the clock reaches it.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const r = runner();
      const WAIT = 10_000;
      let aborted = 0;
      let inFlight = 0;
      const stalled = (async (input: string, init?: RequestInit) => {
        const body = decodeJson(String(init?.body)) as { fn: string };
        if (!body.fn.endsWith(":status")) return r.fetch(input, init);
        inFlight++;
        // Never answers; the signal is its only way out.
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => (aborted++, reject(new Error("aborted")))));
      }) as unknown as typeof fetch;
      // The deadline is the only way out of a request that never settles: let the first status request start (the
      // poll sleep is 1 ms of fake time), check it is in flight and not aborted, then move the clock to the deadline.
      const reach = async (run: Promise<unknown>) => {
        const before = aborted;
        const settled = run.then(
          () => null,
          (e: unknown) => e as Error,
        );
        for (let i = 0; i < 1000 && !inFlight; i++) {
          await new Promise((res) => setImmediate(res));
          await vi.advanceTimersByTimeAsync(1);
        }
        expect(inFlight).toBe(1);
        expect(aborted).toBe(before);
        await vi.advanceTimersByTimeAsync(WAIT);
        return settled;
      };
      const o = { url: "http://127.0.0.1:8787", adminToken: "tok", project: project(), fetch: stalled, log: () => {}, shard: "org:a" };
      const e1 = await reach(e2eeMigrate({ ...o, table: "notes", direction: "encrypt", wait: true, waitTimeoutMs: WAIT, pollMs: 1 }));
      expect(e1?.message).toMatch(/1 shard\(s\) still running after the wait timeout/);
      expect(aborted).toBe(1);
      // Nothing paused or canceled the job.
      expect(r.jobs.get("org:a/notes:encrypt")!.state).toBe("running");
      // A fetch that ignores the signal is raced: the wait still ends on the deadline.
      inFlight = 0;
      const deaf = (async (input: string, init?: RequestInit) => {
        if (!(decodeJson(String(init?.body)) as { fn: string }).fn.endsWith(":status")) return r.fetch(input, init);
        inFlight++;
        return new Promise<Response>(() => {});
      }) as unknown as typeof fetch;
      const e2 = await reach(e2eeMigrate({ ...o, fetch: deaf, table: "notes", direction: "encrypt", wait: true, waitTimeoutMs: WAIT, pollMs: 1 }));
      expect(e2?.message).toMatch(/still running after the wait timeout/);
    } finally {
      vi.useRealTimers();
    }
  });

  it("--json of pause / resume / cancel prints what the command returns", async () => {
    const p = project();
    const r = runner();
    const lines: string[] = [];
    const o = { url: "http://127.0.0.1:8787", adminToken: "tok", project: p, fetch: r.fetch, log: (l: string) => lines.push(l), shard: "org:a", json: true };
    await e2eeMigrate({ ...o, table: "notes", direction: "encrypt" });
    lines.length = 0;
    const outs = await e2eeControl({ ...o, table: "notes", direction: "encrypt" }, "pause");
    expect(JSON.parse(lines[0]!)).toEqual(outs);
  });
});
