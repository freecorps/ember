// Files (PLAN §7) end to end in workerd with a Miniflare R2 bucket: proxy-mode uploads (single and multipart),
// confirmation by endpoint and by R2 event (queue), presigned/proxy downloads after the app's permission check,
// refcounts and alarm GC, action helpers (store/get/thumbnail with a mock Images binding).
import { createExecutionContext, env, evictDurableObject, runInDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PART_SIZE, defineApp, type FileIds, fileKey, FileStore, proxySigner, s3Signer, type SqlRow, STORED_FILE_POLICY, tmpKey, type UploadTicket } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { actionStorage, confirmUpload, type FileRpc, deleteOrphans, handleR2Event, handleStorageRequest } from "../src/files.ts";
import { fileSignerFromEnv, s3Multipart, type R2EventMessage, type Shard } from "../src/index.ts";
import type { ServerMessage } from "../src/protocol.ts";
import { runAlarm } from "./alarms.ts";
import { schemaRefused } from "./app.ts";
import { api, connect, hello, is, shardStub, sleep, SOON } from "./helpers.ts";
import worker, { config, probes } from "./worker.ts";

/**
 * How long a file that no document names stays. A second, as worker.ts has it, passes on a slow machine in the middle of a test that is
 * about something else, whose file is then rightly gone: only the tests of the grace have it (`shortGrace`).
 */
const grace = (ms: number) => void (config.files!.gcGraceMs = ms);
const SHORT_GRACE = config.files!.gcGraceMs!;
beforeEach(() => grace(600_000));
const shortGrace = () => grace(SHORT_GRACE);

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha = async (data: Uint8Array) => hex(await crypto.subtle.digest("SHA-256", data));

async function mutate(shard: string, fn: string, args: unknown) {
  const r = await api("mutation", { fn, args, shard });
  if (!r.body.ok) throw Object.assign(new Error(r.body.error.message), { code: r.body.error.code });
  return r.body.value;
}
async function query(shard: string, fn: string, args: unknown) {
  const r = await api("query", { fn, args, shard });
  if (!r.body.ok) throw Object.assign(new Error(r.body.error.message), { code: r.body.error.code });
  return r.body.value;
}
const post = (path: string, body: unknown) => SELF.fetch(`http://ember${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const abs = (u: string) => (u.startsWith("http") ? u : `http://ember${u}`);

async function uploadSingle(shard: string, data: Uint8Array, opts: { sha?: boolean; contentType?: string } = {}) {
  const ticket = (await mutate(shard, "files:generate", {
    contentType: opts.contentType ?? "text/plain",
    size: data.length,
    ...(opts.sha === false ? {} : { sha256: await sha(data) }),
  })) as UploadTicket;
  const put = await SELF.fetch(abs(ticket.url!), { method: "PUT", headers: ticket.headers ?? {}, body: data });
  return { ticket, put };
}
const confirm = (shard: string, t: UploadTicket) => post("/api/storage/confirm", { shard, storageId: t.storageId, token: t.token });

describe("files: single upload (proxy mode), confirm, download", () => {
  it("uploads to the content-addressed key, confirms, and serves it after the app's check", async () => {
    const shard = "org:files1";
    const data = enc.encode("hello ember files");
    const { ticket, put } = await uploadSingle(shard, data);
    expect(ticket.url).toMatch(/^\/api\/storage\/put\?/);
    expect(put.status).toBe(200);
    expect(put.headers.get("access-control-allow-origin")).toBe("*");

    // Not ready until confirmed.
    expect(await query(shard, "files:meta", { id: ticket.storageId })).toMatchObject({ state: "pending" });
    const c = await confirm(shard, ticket);
    expect(c.status).toBe(200);
    const file = ((await c.json()) as any).file;
    expect(file).toMatchObject({ storageId: ticket.storageId, state: "ready", size: data.length, sha256: await sha(data), contentType: "text/plain" });
    expect(await env.EMBER_FILES.head(fileKey(shard, await sha(data)))).not.toBeNull();
    // Confirm is idempotent.
    expect((await confirm(shard, ticket)).status).toBe(200);

    const id = await mutate(shard, "files:add", { title: "cat", file: ticket.storageId });
    const url = (await query(shard, "files:url", { id })) as string;
    expect(url).toMatch(/^\/api\/storage\/get\?/);
    const got = await SELF.fetch(abs(url));
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("text/plain");
    expect(await got.text()).toBe("hello ember files");
    const ranged = await SELF.fetch(abs(url), { headers: { range: "bytes=0-4" } });
    expect(ranged.status).toBe(206);
    expect(await ranged.text()).toBe("hello");

    // Tampered or expired signatures are refused.
    expect((await SELF.fetch(abs(url.replace(/sig=[0-9a-f]{4}/, "sig=0000")))).status).toBe(403);
    const u = new URL(abs(url));
    u.searchParams.set("k", fileKey(shard, "0".repeat(64)));
    expect((await SELF.fetch(u)).status).toBe(403);

    // The permission check is the app's query.
    const secret = await mutate(shard, "files:add", { title: "secret cat", file: ticket.storageId });
    expect(await query(shard, "files:url", { id: secret })).toBeNull();

    // Same content again: an upload like any other, and one object.
    const again = await uploadSingle(shard, data);
    expect(again.put.status).toBe(200);
    expect(await (await confirm(shard, again.ticket)).json()).toMatchObject({ file: { storageId: again.ticket.storageId, state: "ready", size: data.length, sha256: await sha(data) } });
    expect(await env.EMBER_FILES.head(tmpKey(shard, again.ticket.storageId))).toBeNull();
    expect((await env.EMBER_FILES.list({ prefix: fileKey(shard, "") })).objects).toHaveLength(1);
  });

  it("rejects wrong tokens, wrong sizes, wrong content, and confirm before upload", async () => {
    const shard = "org:files2";
    const data = enc.encode("0123456789");
    const t = (await mutate(shard, "files:generate", { size: 10, sha256: await sha(data) })) as UploadTicket;
    expect((await confirm(shard, t)).status).toBe(409); // not uploaded yet
    const bad = abs(t.url!).replace(/token=[0-9a-f]+/, "token=" + "0".repeat(48));
    expect((await SELF.fetch(bad, { method: "PUT", body: data })).status).toBe(404);
    expect((await SELF.fetch(abs(t.url!), { method: "PUT", body: enc.encode("short") })).status).toBe(400);
    const wrong = await SELF.fetch(abs(t.url!), { method: "PUT", body: enc.encode("9876543210") }); // R2 checks the sha256
    expect(wrong.status).toBe(400);
    expect(((await wrong.json()) as any).error.code).toBe("upload_rejected");
    expect((await post("/api/storage/confirm", { shard, storageId: t.storageId, token: "nope" })).status).toBe(404);
  });

  it("without sha256: uploads to t/, then confirm hashes, copies to f/<sha> and deletes the temp object", async () => {
    const shard = "org:files3";
    const data = enc.encode("no hash known up front");
    const { ticket, put } = await uploadSingle(shard, data, { sha: false });
    expect(put.status).toBe(200);
    const temp = tmpKey(shard, ticket.storageId);
    expect(await env.EMBER_FILES.head(temp)).not.toBeNull();
    const file = ((await (await confirm(shard, ticket)).json()) as any).file;
    expect(file.sha256).toBe(await sha(data));
    expect(await env.EMBER_FILES.head(temp)).toBeNull();
    const obj = await env.EMBER_FILES.get(fileKey(shard, file.sha256));
    expect(await obj!.text()).toBe("no hash known up front");
    expect(obj!.httpMetadata?.contentType).toBe("text/plain");
  });
});

describe("files: several files of one object", () => {
  const PNG = "image/png";
  /** An object-create event of R2 for `key`. */
  const event = async (key: string) => {
    const ctx = createExecutionContext();
    const retried: string[] = [];
    const body: R2EventMessage = { account: "a", bucket: "b", action: "PutObject", object: { key } };
    await worker.queue({ queue: "ember-test-files", messages: [{ id: "1", timestamp: new Date(), attempts: 1, body, ack() {}, retry: () => retried.push("1") }], ackAll() {}, retryAll() {} } as never, env as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(retried).toEqual([]);
  };
  const storage = (shard: string) => actionStorage(env as never, shard, () => shardStub(shard) as unknown as FileRpc);

  it.each(["confirm", "event"])("an upload that is refused leaves the object that other files use (%s)", async (how) => {
    const shard = `org:shared-${how}`;
    const data = enc.encode(`one content, ${how}`);
    const key = fileKey(shard, await sha(data));
    const other = (await mutate(shard, "files:generate", { sha256: await sha(data), size: data.length + 1 })) as UploadTicket;
    // What its PUT to R2 leaves (the proxy's refuses that size).
    await env.EMBER_FILES.put(key, data, { sha256: await sha(data) });
    const id = await storage(shard).store(data, { contentType: PNG });
    await mutate(shard, "files:add", { title: "kept", file: id });
    if (how === "event") await event(key);
    else expect(await (await confirm(shard, other)).json()).toMatchObject({ error: { code: "size_mismatch" } });
    // Its row goes with the shard's GC, the object does not.
    await runAlarm(shardStub(shard));
    await expect.poll(() => query(shard, "files:meta", { id: other.storageId })).toBeNull();
    expect(new Uint8Array(await (await storage(shard).get(id))!.arrayBuffer())).toEqual(data);
  });

  it("unreferenced keep: a stored file stays past the grace period, until it is deleted", async () => {
    shortGrace();
    const shard = "org:kept";
    const stub = shardStub(shard);
    try {
      setEmberConfig({ ...config, app: defineApp({ storage: { unreferenced: "keep" } }) } as never);
      const [kept, deleted] = [await storage(shard).store(enc.encode("a logo")), await storage(shard).store(enc.encode("an old logo"))];
      const upload = await uploadSingle(shard, enc.encode("uploaded"));
      expect((await confirm(shard, upload.ticket)).status).toBe(200);
      const doc = await mutate(shard, "files:add", { title: "named", file: upload.ticket.storageId });
      await mutate(shard, "files:remove", { id: doc });
      await sleep(1050);
      await runAlarm(stub);
      await expect.poll(async () => (await stub.inspect()).files, SOON).toMatchObject({ total: 3, ready: 3 });
      // Nothing is left to wait for.
      await expect.poll(() => runInDurableObject(stub, (_i: Shard, state) => state.storage.sql.exec(`SELECT count(*) AS n FROM "_files" WHERE "zero_since" IS NOT NULL`).one().n), SOON).toBe(0);
      await mutate(shard, "files:deleteFile", { id: deleted });
      await runAlarm(stub);
      await expect.poll(() => query(shard, "files:meta", { id: deleted }), SOON).toBeNull();
      expect((await stub.inspect()).stats.filesCollected).toBe(1);
      for (const [id, text] of [[kept, "a logo"], [upload.ticket.storageId, "uploaded"]] as const) {
        expect(new TextDecoder().decode(await (await storage(shard).get(id))!.arrayBuffer())).toBe(text);
      }
    } finally {
      setEmberConfig(config);
      await evictDurableObject(stub);
    }
  });

  it("unreferenced keep: a file stored with `collect` goes when no document names it, through an action and through a ticket", async () => {
    shortGrace();
    const shard = "org:owned";
    const stub = shardStub(shard);
    try {
      setEmberConfig({ ...config, app: defineApp({ storage: { unreferenced: "keep", fileIds: "unique", knownUploads: "skip" } }) } as never);
      const kept = await storage(shard).store(enc.encode("the app's"));
      const own = await storage(shard).store(enc.encode("a component's"), { collect: "unused" });
      const ticket = await storage(shard).generateUploadUrl({ sha256: await sha(enc.encode("a component's")), collect: "abandoned" });
      expect(ticket.exists).toBe(true);
      await sleep(1050);
      await runAlarm(stub);
      await expect.poll(async () => (await stub.inspect()).files, SOON).toMatchObject({ total: 1, ready: 1 });
      expect(await env.EMBER_FILES.head(fileKey(shard, await sha(enc.encode("a component's"))))).toBeNull();
      expect(new TextDecoder().decode(await (await storage(shard).get(kept))!.arrayBuffer())).toBe("the app's");
      expect(await storage(shard).get(own)).toBeNull();
    } finally {
      setEmberConfig(config);
      await evictDurableObject(stub);
    }
  });

  const allow = defineApp({ storage: { unreferenced: "keep", fileIds: "unique", deleteInUse: "allow" } });

  it("deleteInUse allow: a subscription that a hibernation left waiting hears of a delete by an action", async () => {
    const shard = "org:in-use-asleep";
    const stub = shardStub(shard);
    try {
      setEmberConfig({ ...config, app: allow } as never);
      const id = await storage(shard).store(enc.encode("shown to a sleeper"));
      const doc = await mutate(shard, "files:add", { title: "cat", file: id });
      const c = await connect(shard);
      await hello(c);
      c.send({ t: "sub", qid: 1, fn: "files:url", args: { id: doc } });
      c.send({ t: "sub", qid: 2, fn: "files:meta", args: { id } });
      expect(((await c.waitFor(is("snap", (m) => m.qid === 1))) as { value?: unknown }).value).toMatch(/^\/api\/storage\/get\?/);
      await c.waitFor(is("snap", (m) => m.qid === 2));
      await evictDurableObject(stub);
      const patches = () => c.frames.filter((m) => m.t === "patch").map((m) => JSON.stringify(m));
      await storage(shard).delete(id);
      await expect.poll(() => patches().join("")).toMatch(/"qid":1.*"qid":2|"qid":2.*"qid":1/);
      // What it holds now is what a query says, and the next commit has nothing to add.
      const n = patches().length;
      await mutate(shard, "files:add", { title: "another", file: await storage(shard).store(enc.encode("another")) });
      expect([await query(shard, "files:url", { id: doc }), await query(shard, "files:meta", { id })]).toEqual([null, null]);
      expect(patches().slice(n).join("")).not.toMatch(/"qid":[12]/);
      c.close();
    } finally {
      setEmberConfig(config);
      await evictDurableObject(stub);
    }
  });

  it("deleteInUse allow: what a nested query read of a file is asked again after a delete, with nobody subscribed", async () => {
    const shard = "org:in-use-unwatched";
    try {
      setEmberConfig({ ...config, app: allow } as never);
      const id = await storage(shard).store(enc.encode("read by nobody"));
      await mutate(shard, "files:add", { title: "cat", file: id });
      const c = await connect(shard);
      await hello(c);
      c.send({ t: "sub", qid: 1, fn: "files:nestedMeta", args: { id, who: "a" } });
      expect(await c.waitFor(is("snap", (m) => m.qid === 1))).toMatchObject({ value: { state: "ready" } });
      c.send({ t: "unsub", qid: 1 });
      await expect.poll(async () => (await shardStub(shard).inspect()).queries).toBe(0);
      // No document changes, so the shard's version is the same, for which the nested answer was kept.
      await storage(shard).delete(id);
      c.send({ t: "sub", qid: 2, fn: "files:nestedMeta", args: { id, who: "b" } });
      expect(await c.waitFor(is("snap", (m) => m.qid === 2))).toMatchObject({ value: null });
      c.close();
    } finally {
      setEmberConfig(config);
    }
  });

  it("deleteInUse allow: a file that a document names goes at once for everyone, those who wait on a subscription included", async () => {
    const shard = "org:in-use";
    const stub = shardStub(shard);
    try {
      setEmberConfig({ ...config, app: allow } as never);
      const data = enc.encode("shown to somebody");
      const [id, other, third, fourth] = [await storage(shard).store(data), await storage(shard).store(data), await storage(shard).store(enc.encode("third")), await storage(shard).store(enc.encode("fourth"))];
      const doc = await mutate(shard, "files:add", { title: "cat", file: id });
      await mutate(shard, "files:add", { title: "dog", file: other });
      await mutate(shard, "files:add", { title: "eel", file: third });
      const seen = await mutate(shard, "files:add", { title: "fox", file: fourth });
      const away = await connect(shard);
      await hello(away, "client-away");
      away.send({ t: "sub", qid: 1, fn: "files:url", args: { id: seen } });
      const had = await away.waitFor<{ t: "snap"; qid: number; version: number; value: unknown } & ServerMessage>(is("snap", (m) => m.qid === 1));
      expect(had.value).toMatch(/^\/api\/storage\/get\?/);
      away.close();
      const c = await connect(shard);
      const { epoch } = await hello(c);
      c.send({ t: "sub", qid: 1, fn: "files:url", args: { id: doc } });
      c.send({ t: "sub", qid: 2, fn: "files:meta", args: { id: other } });
      c.send({ t: "sub", qid: 3, fn: "files:nestedMeta", args: { id: third, who: "a" } });
      expect(((await c.waitFor(is("snap", (m) => m.qid === 1))) as { value?: unknown }).value).toMatch(/^\/api\/storage\/get\?/);
      await c.waitFor(is("snap", (m) => m.qid === 2));
      await c.waitFor(is("snap", (m) => m.qid === 3));

      // No document changes: the shard's version stays, and who reads the file hears of it.
      await mutate(shard, "files:deleteFile", { id });
      const patch = JSON.stringify(await c.waitFor((m) => m.t === "patch" && JSON.stringify(m).includes(`"qid":1`)));
      expect(patch).toContain("null");
      expect(patch).not.toContain(`"qid":2`);
      // Nobody else finds it, before its turn of the collector too.
      expect([await storage(shard).get(id), await storage(shard).open(id), await storage(shard).getMetadata(id), await storage(shard).getUrl(id)]).toEqual([null, null, null, null]);
      await expect(mutate(shard, "files:deleteFile", { id })).rejects.toMatchObject({ code: "FileNotFound" });
      await expect(storage(shard).delete(id)).rejects.toMatchObject({ code: "FileNotFound" });
      // A client that comes back with the value from before is not told that it still holds.
      await mutate(shard, "files:deleteFile", { id: fourth });
      const again = await connect(shard);
      await hello(again, "client-away");
      again.send({ t: "sub", qid: 1, fn: "files:url", args: { id: seen }, resume: { version: had.version, epoch } } as never);
      expect(await again.waitFor(is("snap", (m) => m.qid === 1))).toMatchObject({ value: null });

      // From an action; what a nested query had read of the file is asked again, though nobody subscribes to it now.
      c.send({ t: "unsub", qid: 3 });
      await storage(shard).delete(third);
      again.send({ t: "sub", qid: 5, fn: "files:nestedMeta", args: { id: third, who: "b" } });
      expect(await again.waitFor(is("snap", (m) => m.qid === 5))).toMatchObject({ value: null });

      // The object stays for the other file of these bytes, and goes with it.
      await runAlarm(stub);
      const key = fileKey(shard, await sha(data));
      await expect.poll(async () => (await stub.inspect()).files).toMatchObject({ total: 1, ready: 1 });
      expect(new Uint8Array(await (await storage(shard).get(other))!.arrayBuffer())).toEqual(data);
      await storage(shard).delete(other);
      await runAlarm(stub);
      await expect.poll(() => env.EMBER_FILES.head(key)).toBeNull();
      // The app says "refuse" again: the value from before is no better for it.
      setEmberConfig(config);
      await evictDurableObject(stub);
      const later = await connect(shard);
      expect((await hello(later, "client-away")).epoch).toBe(epoch);
      later.send({ t: "sub", qid: 1, fn: "files:url", args: { id: seen }, resume: { version: had.version, epoch } } as never);
      expect(await later.waitFor(is("snap", (m) => m.qid === 1))).toMatchObject({ value: null });
      later.close();
      setEmberConfig({ ...config, app: allow } as never);
      await evictDurableObject(stub);
      // Its documents are as any other, and the operator's delete never takes a file from one.
      await mutate(shard, "files:remove", { id: doc });
      expect((await mutate(shard, "files:add", { title: "again", file: id })) as string).toBeTruthy();
      const named = await storage(shard).store(enc.encode("named"));
      await mutate(shard, "files:add", { title: "x", file: named });
      await expect(storage(shard).delete(named, { inUse: "refuse" })).rejects.toMatchObject({ code: "FileInUse" });
      c.close();
      again.close();
    } finally {
      setEmberConfig(config);
      await evictDurableObject(stub);
    }
  });

  it("a store waits for the delete of an earlier file of the same bytes, but not for ever", async () => {
    const shard = "org:busy";
    const data = enc.encode("deleted and stored again");
    const key = fileKey(shard, await sha(data));
    const real = shardStub(shard) as unknown as FileRpc;
    await env.EMBER_FILES.put(key, data, { sha256: await sha(data) });
    // A delete that is under way: the shard's row for it, then the object, then the row goes.
    const claim = async () => ((await real.fileOrphans(shard, [key], true)) as { value: Array<{ id: string }> }).value.map((o) => o.id);
    const claimed = await claim();
    let tries = 0;
    const counted = new Proxy(real, {
      get: (_t, p) => async (...args: never[]) => {
        if (p === "fileRegister" && ++tries === 3) {
          await env.EMBER_FILES.delete(key);
          await real.fileOrphansDone(shard, claimed);
        }
        return (real as unknown as Record<PropertyKey, (...a: never[]) => unknown>)[p]!(...args);
      },
    });
    const id = await actionStorage(env as never, shard, () => counted).store(data);
    expect(tries).toBe(3);
    expect(new Uint8Array(await (await storage(shard).get(id))!.arrayBuffer())).toEqual(data);
    // One that does not end: the error of the shard, after six tries.
    const other = enc.encode("never done");
    const stuck = fileKey(shard, await sha(other));
    await env.EMBER_FILES.put(stuck, other);
    await real.fileOrphans(shard, [stuck], true);
    tries = 10;
    await expect(actionStorage(env as never, shard, () => counted).store(other)).rejects.toMatchObject({ code: "StorageError", message: expect.stringMatching(/being garbage collected/) });
    expect(tries).toBe(16);
    // Any other error is no reason to try again.
    tries = 0;
    const refused = new Proxy(real, { get: () => async () => (tries++, { ok: false, code: "StorageError", message: "another one" }) });
    await expect(actionStorage(env as never, shard, () => refused).store(enc.encode("refused"))).rejects.toMatchObject({ message: "another one" });
    // (The second is the sweep of the object that it wrote.)
    expect(tries).toBe(2);
  });

  it("stored(): more files of one content than a transaction may read, whatever became of the others", async () => {
    const shard = "org:copies";
    const stub = shardStub(shard);
    const sha256 = "e".repeat(64);
    // (The app's functions have run in the shard: its tables are there.)
    const stored = () => mutate(shard, "files:storedOf", { sha: sha256 });
    expect(await stored()).toBeNull();
    const fill = (first: string, rest: string) =>
      runInDurableObject(stub, (_i: Shard, state) => {
        const sql = state.storage.sql;
        sql.exec(`DELETE FROM "_files" WHERE "sha256" = ?`, sha256);
        const row = (n: string, what: string) => `SELECT 'copy' || ${n}, '${sha256}', 1, 'k' || ${n}, 't', 1, 1, ${what}`;
        const into = `INSERT INTO "_files" ("id", "sha256", "size", "key", "token", "created_at", "updated_at", "state", "refcount", "zero_since")`;
        sql.exec(`${into} WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 70000) ${row("i", first)} FROM n`);
        sql.exec(`${into} ${row("0", rest)}`);
      });
    const [there, deleted, going, refused] = [`'ready', 1, NULL`, `'ready', 0, 0`, `'deleting', 0, 0`, `'failed', 1, NULL`];
    const after: unknown[] = [];
    for (const [first, last] of [[there, deleted], [deleted, there], [going, there], [refused, deleted]] as const) {
      await fill(first, last);
      after.push(await stored());
    }
    // (After the deleted ones: once they are gone.)
    expect(after).toEqual(["kept", "deleted", "deleted", "deleted"]);
    await runInDurableObject(stub, (_i: Shard, state) => void state.storage.sql.exec(`DELETE FROM "_files" WHERE "sha256" = ?`, sha256));
    await evictDurableObject(stub);
  });

  it("unreferenced keep: the same bytes are stored while the object of a marked file is being deleted: the new file has them, and no mark", async () => {
    shortGrace();
    const shard = "org:again";
    const stub = shardStub(shard);
    const data = enc.encode("a decrypt that was taken back, and the app's");
    const key = fileKey(shard, await sha(data));
    const real = stub as unknown as FileRpc;
    try {
      setEmberConfig({ ...config, app: defineApp({ storage: { unreferenced: "keep" } }) } as never);
      const marked = await storage(shard).store(data, { collect: "abandoned" });
      // The shard's turn, held before the bucket's delete.
      const due = await runInDurableObject(stub, (_i: Shard, state) => {
        const files = new FileStore((q, ...p) => state.storage.sql.exec(q, ...p).toArray() as SqlRow[], { shard: () => shard, unreferenced: "keep" });
        files.delete(marked, Date.now(), { only: "abandoned" });
        return files.gcBegin(Date.now());
      });
      expect(due).toEqual([{ id: marked, key, deleteObject: true }]);
      let tries = 0;
      const rpc = new Proxy(real, {
        get: (_t, p) => async (...args: never[]) => {
          if (p === "fileRegister" && ++tries === 2) {
            await env.EMBER_FILES.delete(key);
            await runInDurableObject(stub, (_i: Shard, state) => new FileStore((q, ...x) => state.storage.sql.exec(q, ...x).toArray() as SqlRow[], { shard: () => shard }).gcFinish([marked]));
          }
          return (real as unknown as Record<PropertyKey, (...a: never[]) => unknown>)[p]!(...args);
        },
      });
      const id = await actionStorage(env as never, shard, () => rpc).store(data);
      expect(tries).toBe(2);
      expect(id).not.toBe(marked);
      await sleep(1050);
      await runAlarm(stub);
      await expect.poll(async () => (await stub.inspect()).files).toMatchObject({ total: 1, ready: 1 });
      expect(new Uint8Array(await (await storage(shard).get(id))!.arrayBuffer())).toEqual(data);
      expect(await runInDurableObject(stub, (_i: Shard, state) => state.storage.sql.exec(`SELECT count(*) AS n FROM "_files_collect"`).one().n)).toBe(0);
    } finally {
      setEmberConfig(config);
      await evictDurableObject(stub);
    }
  });

  it.each(["shared", "unique"] as const)("fileIds %s: a store whose object is gone, and cannot be written again, leaves no file", async (fileIds) => {
    const shard = `org:lost-${fileIds}`;
    const stub = shardStub(shard);
    const real = stub as unknown as FileRpc;
    const data = enc.encode("gone while it waited");
    const sha256 = await sha(data);
    const key = fileKey(shard, sha256);
    try {
      setEmberConfig({ ...config, app: defineApp({ storage: { fileIds, unreferenced: "keep" } }) } as never);
      await env.EMBER_FILES.put(key, data, { sha256 });
      const claimed = ((await real.fileOrphans(shard, [key], true)) as { value: Array<{ id: string }> }).value.map((o) => o.id);
      let tries = 0;
      const rpc = new Proxy(real, {
        get: (_t, p) => async (...args: never[]) => {
          if (p === "fileRegister" && ++tries === 2) {
            await env.EMBER_FILES.delete(key);
            await real.fileOrphansDone(shard, claimed);
          }
          return (real as unknown as Record<PropertyKey, (...a: never[]) => unknown>)[p]!(...args);
        },
      });
      const bucket = new Proxy(env.EMBER_FILES, {
        get: (t, p) => (p === "put" ? () => Promise.reject(new Error("R2 is down")) : ((t as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>)[p]!).bind(t)),
      });
      await expect(actionStorage({ ...env, EMBER_FILES: bucket } as never, shard, () => rpc).store(data)).rejects.toThrow("R2 is down");
      expect(tries).toBe(2);
      await runAlarm(stub);
      await expect.poll(async () => (await stub.inspect()).files).toMatchObject({ total: 0 });
      // So the shard does not say that it has the bytes, and storing them again works.
      const ticket = (await mutate(shard, "files:generate", { sha256, size: data.length })) as UploadTicket;
      expect(ticket.exists).toBeUndefined();
      const id = await storage(shard).store(data);
      expect(new Uint8Array(await (await storage(shard).get(id))!.arrayBuffer())).toEqual(data);
    } finally {
      setEmberConfig(config);
      await evictDurableObject(stub);
    }
  });

  it("fileIds unique: each store is a file of its own, and the object goes with the last", async () => {
    const shard = "org:unique";
    const stub = shardStub(shard);
    const gone = async (id: string) => {
      await mutate(shard, "files:deleteFile", { id });
      await runAlarm(stub);
      await expect.poll(() => query(shard, "files:meta", { id })).toBeNull();
    };
    try {
      setEmberConfig({ ...config, app: defineApp({ storage: { fileIds: "unique", knownUploads: "skip" } }) } as never);
      const data = enc.encode("one logo of two companies");
      const key = fileKey(shard, await sha(data));
      const [a, b] = [await storage(shard).store(data, { contentType: PNG }), await storage(shard).store(data)];
      const ticket = (await mutate(shard, "files:generate", { sha256: await sha(data), size: data.length, contentType: "text/plain" })) as UploadTicket;
      expect(ticket).toMatchObject({ exists: true });
      const ids = [a, b, ticket.storageId];
      expect(new Set(ids).size).toBe(3);
      const read = (id: string) => storage(shard).get(id).then(async (f) => f && [f.contentType, new TextDecoder().decode(await f.arrayBuffer())]);
      const text = "one logo of two companies";
      expect(await Promise.all(ids.map(read))).toEqual([[PNG, text], ["application/octet-stream", text], ["text/plain", text]]);
      // Confirming a ticket of content that is there says so, and changes nothing.
      expect(await (await confirm(shard, ticket)).json()).toMatchObject({ file: { storageId: ticket.storageId, state: "ready" } });
      const doc = await mutate(shard, "files:add", { title: "named", file: b });
      await gone(a);
      await gone(ticket.storageId);
      expect(await read(b)).toEqual(["application/octet-stream", text]);
      // The sweep of objects without a row leaves it too.
      expect(await deleteOrphans(env.EMBER_FILES, shardStub(shard) as unknown as FileRpc, shard, [key])).toEqual([]);
      expect(await env.EMBER_FILES.head(key)).not.toBeNull();
      await mutate(shard, "files:remove", { id: doc });
      await gone(b);
      expect(await env.EMBER_FILES.head(key)).toBeNull();
    } finally {
      setEmberConfig(config);
      await evictDurableObject(stub);
    }
  });

  it("the object of a refused upload goes when no other file has it", async () => {
    const shard = "org:shared-alone";
    const data = enc.encode("nobody else's");
    const key = fileKey(shard, await sha(data));
    const t = (await mutate(shard, "files:generate", { sha256: await sha(data), size: data.length + 1 })) as UploadTicket;
    await env.EMBER_FILES.put(key, data);
    expect((await confirm(shard, t)).status).toBe(400);
    await runAlarm(shardStub(shard));
    await expect.poll(() => env.EMBER_FILES.head(key)).toBeNull();
  });

  it("what storing the same bytes once more reads does not grow with their copies", async () => {
    const shard = "org:many-copies";
    const id = await storage(shard).store(enc.encode("a default avatar"), { contentType: PNG });
    const sha256 = await sha(enc.encode("a default avatar"));
    const key = fileKey(shard, sha256);
    await runInDurableObject(shardStub(shard), (_i: Shard, state) => {
      const { sql } = state.storage;
      let rows = 0;
      /** The rows read by each thing that asks about one content, or one key. Nothing of it stays. */
      const reads = (fileIds: FileIds) => {
        const store = new FileStore((q, ...p) => {
          const cursor = sql.exec(q, ...p);
          const out = cursor.toArray();
          rows += cursor.rowsRead;
          return out as SqlRow[];
        }, { shard: () => shard, fileIds, signer: proxySigner({ secret: "s", baseUrl: "https://app.test" }) });
        const now = Date.now();
        const count = (fn: () => unknown) => {
          let n = 0;
          try {
            state.storage.transactionSync(() => {
              rows = 0;
              fn();
              n = rows;
              throw new Error("undo");
            });
          } catch (e) {
            if ((e as Error).message !== "undo") throw e;
          }
          return n;
        };
        const upload = count(() => store.generateUploadUrl({}, now));
        return {
          store: count(() => store.register({ sha256, size: 3, contentType: null, etag: null }, now)),
          ticket: count(() => store.generateUploadUrl({ sha256 }, now)),
          confirm: count(() => store.markReady(store.generateUploadUrl({}, now).storageId, { size: 3, etag: null, sha256, key }, now)) - upload,
          sweep: count(() => store.orphans([key], false, now)),
          event: count(() => store.pendingAt("t/none")),
        };
      };
      const few = [reads("unique"), reads("shared")];
      const max = (r: Record<string, number>) => Math.max(...Object.values(r));
      expect(Math.max(...few.map(max))).toBeLessThan(20);
      const columns = `"sha256", "size", "content_type", "refcount", "state", "key", "token", "created_at", "updated_at"`;
      sql.exec(`INSERT INTO "_files" ("id", ${columns}) WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5000) SELECT 'copy' || i, ${columns} FROM n, "_files" WHERE "id" = ?`, id).toArray();
      expect([reads("unique"), reads("shared")]).toEqual(few);
      // Deleted all at once, and not collected yet: "shared" looks for one that is alive, but not at all of them.
      sql.exec(`UPDATE "_files" SET "zero_since" = 0`).toArray();
      expect(max(reads("unique"))).toBeLessThan(20);
      expect(max(reads("shared"))).toBeLessThan(400);
      sql.exec(`DELETE FROM "_files" WHERE "id" LIKE 'copy%'`).toArray();
    });
  });

  it("a refused checksum leaves the object too, and the next store of the content writes the right bytes", async () => {
    const shard = "org:shared-foreign";
    const data = enc.encode("the right bytes");
    const foreign = enc.encode("other bytes, same");
    const key = fileKey(shard, await sha(data));
    const t = (await mutate(shard, "files:generate", { sha256: await sha(data) })) as UploadTicket;
    const id = await storage(shard).store(data, { contentType: PNG });
    await mutate(shard, "files:add", { title: "kept", file: id });
    // Nothing of Ember's writes this: somebody with the bucket's credentials.
    await env.EMBER_FILES.put(key, foreign, { sha256: await sha(foreign) });
    expect(await (await confirm(shard, t)).json()).toMatchObject({ error: { code: "checksum_mismatch" } });
    await runAlarm(shardStub(shard));
    await expect.poll(() => query(shard, "files:meta", { id: t.storageId })).toBeNull();
    expect(await env.EMBER_FILES.head(key)).not.toBeNull();
    const bytes = async () => new Uint8Array(await (await storage(shard).get(id))!.arrayBuffer());
    expect(await storage(shard).store(data)).toBe(id);
    expect(await bytes()).toEqual(data);
    // A confirmation of a `t/` upload finds it in the same way.
    await env.EMBER_FILES.put(key, foreign, { sha256: await sha(foreign) });
    const { ticket } = await uploadSingle(shard, data, { sha: false });
    expect((await confirm(shard, ticket)).status).toBe(200);
    expect(await bytes()).toEqual(data);
  });

  it.each([false, true])("an upload that failed while it was being confirmed is refused, and leaves no object (sha256 in the ticket: %s)", async (hashed) => {
    const shard = `org:aborted-${hashed}`;
    const data = enc.encode("aborted at the last moment");
    const { ticket } = await uploadSingle(shard, data, { sha: hashed });
    const real = shardStub(shard) as unknown as FileRpc;
    const racing = new Proxy(real, {
      get: (_t, p) => async (...args: never[]) => {
        if (p === "fileReady") await real.fileFail(shard, ticket.storageId);
        return (real as unknown as Record<PropertyKey, (...a: never[]) => unknown>)[p]!(...args);
      },
    });
    expect(await confirmUpload(env.EMBER_FILES, racing, shard, ticket.storageId, ticket.token)).toMatchObject({ ok: false, status: 409, code: "upload_failed" });
    await runAlarm(shardStub(shard));
    await expect.poll(() => query(shard, "files:meta", { id: ticket.storageId })).toBeNull();
    for (const key of [fileKey(shard, await sha(data)), tmpKey(shard, ticket.storageId)]) await expect.poll(() => env.EMBER_FILES.head(key)).toBeNull();
  });

  it("a type that the bucket has and a header or a ticket could not have is not taken", async () => {
    const shard = "org:types-odd";
    const types = [];
    for (const type of [`text/${"x".repeat(251)}`, `text/${"x".repeat(250)}`, "text/plain; name=\u4e2d", "text/plain"]) {
      const t = (await mutate(shard, "files:generate", {})) as UploadTicket;
      await env.EMBER_FILES.put(tmpKey(shard, t.storageId), enc.encode(type), { httpMetadata: { contentType: type } });
      expect((await confirm(shard, t)).status).toBe(200);
      types.push(((await query(shard, "files:meta", { id: t.storageId })) as { contentType: string | null }).contentType);
    }
    expect(types).toEqual([null, `text/${"x".repeat(250)}`, null, "text/plain"]);
  });

  it.each([false, true])("each has the type that it was sent with (sha256 in the ticket: %s)", async (hashed) => {
    const shard = `org:types-${hashed}`;
    const data = enc.encode("the same bytes, as two types");
    const send = async (type: string) => {
      const t = (await mutate(shard, "files:generate", hashed ? { sha256: await sha(data) } : {})) as UploadTicket;
      return { t, put: () => SELF.fetch(abs(t.url!), { method: "PUT", headers: { "content-type": type }, body: data }) };
    };
    const [a, b] = [await send(PNG), await send("text/plain")];
    for (const x of [a, b]) {
      expect((await x.put()).status).toBe(200);
      expect((await confirm(shard, x.t)).status).toBe(200);
    }
    const types = [];
    for (const { t } of [a, b]) {
      const row = (await query(shard, "files:meta", { id: t.storageId })) as { contentType: string };
      const url = (await shardStub(shard).fileUrl(shard, t.storageId, {}))!;
      types.push([row.contentType, (await storage(shard).get(t.storageId))!.contentType, (await SELF.fetch(abs(url))).headers.get("content-type")]);
    }
    expect(types).toEqual([PNG, "text/plain"].map((x) => [x, x, x]));
  });
});

describe("files: the headers a stored file is served with (proxy mode)", () => {
  const headersOf = async (r: Response) => {
    await r.arrayBuffer();
    const h = (k: string) => r.headers.get(k);
    return { status: r.status, type: h("content-type"), disposition: h("content-disposition"), policy: { "x-content-type-options": h("x-content-type-options"), "content-security-policy": h("content-security-policy") } };
  };
  const policy = { ...STORED_FILE_POLICY };

  it.each([
    ["a type in the ticket that may be shown", "image/png", "image/png", "image/png", null],
    ["HTML in the ticket", "text/html", "text/html", "text/html", "attachment"],
    ["SVG in the ticket", "image/svg+xml", "image/svg+xml", "image/svg+xml", "attachment"],
    ["none in the ticket, HTML in the upload's own header", undefined, "text/html; charset=utf-8", "text/html; charset=utf-8", "attachment"],
    ["none at all", undefined, undefined, "application/octet-stream", "attachment"],
    ["a script in the ticket", "text/javascript", "text/javascript", "application/octet-stream", "attachment"],
    ["two types in one", "image/png, text/html", "image/png, text/html", "application/octet-stream", "attachment"],
  ])("%s: 200, 206, 304 and HEAD", async (name, declared, sent, type, disposition) => {
    const shard = "org:headers";
    const data = enc.encode(`<script>1</script> ${name}`);
    const t = (await mutate(shard, "files:generate", { size: data.length, ...(declared ? { contentType: declared } : {}) })) as UploadTicket;
    expect((await SELF.fetch(abs(t.url!), { method: "PUT", headers: sent ? { "content-type": sent } : {}, body: data })).status).toBe(200);
    expect((await confirm(shard, t)).status).toBe(200);
    const url = abs((await query(shard, "files:url", { id: await mutate(shard, "files:add", { title: name, file: t.storageId }) })) as string);
    const full = await SELF.fetch(url);
    const etag = full.headers.get("etag")!;
    expect(await headersOf(full)).toEqual({ status: 200, type, disposition, policy });
    expect(await headersOf(await SELF.fetch(url, { headers: { range: "bytes=0-3" } }))).toEqual({ status: 206, type, disposition, policy });
    // A browser takes these for the copy it already has.
    expect(await headersOf(await SELF.fetch(url, { headers: { "if-none-match": etag } }))).toEqual({ status: 304, type, disposition, policy });
    expect(await headersOf(await SELF.fetch(url, { method: "HEAD" }))).toEqual({ status: 200, type, disposition, policy });
  });

  it("what the upload stored beside the type does not decide; a download name does; errors have the policy too", async () => {
    const key = fileKey("org:headers", "c".repeat(64));
    await env.EMBER_FILES.put(key, "<p>stored</p>", { httpMetadata: { contentType: "text/html", contentDisposition: "inline", cacheControl: "public, max-age=99", contentLanguage: "pt-BR" } });
    const signer = fileSignerFromEnv(env as never)!;
    const get = (o: { contentType?: string; download?: string }, change = (u: URL) => u) => SELF.fetch(change(new URL(abs(signer.getUrl(key, { ...o, now: Date.now(), expiresIn: 60 })))));
    const r = await get({});
    expect(r.headers.get("cache-control")).toBe("private, max-age=3600, immutable");
    // One that is good for days stays in the browser's cache for as long (#1040).
    const week = await SELF.fetch(abs(signer.getUrl(key, { now: Date.now(), expiresIn: 7 * 86_400 + 60 })));
    expect(week.headers.get("cache-control")).toBe(`private, max-age=${7 * 86_400}, immutable`);
    expect(r.headers.get("content-language")).toBe("pt-BR");
    expect(await headersOf(r)).toEqual({ status: 200, type: "text/html", disposition: "attachment", policy });
    // A type the app signs into the URL is under the same rule.
    expect(await headersOf(await get({ contentType: "application/xhtml+xml" }))).toEqual({ status: 200, type: "application/xhtml+xml", disposition: "attachment", policy });
    expect((await headersOf(await get({ contentType: "text/plain" }))).disposition).toBeNull();
    expect((await headersOf(await get({ contentType: "image/png", download: "a.png" }))).disposition).toBe(`attachment; filename="a.png"; filename*=UTF-8''a.png`);
    // A type with a line break that a row already has is an answer with the policy, not an error without it.
    expect(await headersOf(await get({ contentType: "text/plain;\r\ncharset=utf-8" }))).toEqual({ status: 200, type: "application/octet-stream", disposition: "attachment", policy });
    const set = (k: string, v: string) => (u: URL) => (u.searchParams.set(k, v), u);
    const expired = proxySigner({ secret: (env as unknown as { EMBER_STORAGE_SECRET: string }).EMBER_STORAGE_SECRET }).getUrl(key, { now: 0, expiresIn: 1 });
    const missing = signer.getUrl(fileKey("org:headers", "d".repeat(64)), { now: Date.now(), expiresIn: 60 });
    const answers = [await get({}, set("ct", "text/html")), await SELF.fetch(abs(expired)), await SELF.fetch(abs(missing)), await SELF.fetch(abs(missing), { method: "DELETE" }), await SELF.fetch("http://ember/api/storage/none")];
    expect(await Promise.all(answers.map(headersOf))).toEqual([403, 403, 404, 405, 404].map((status) => ({ status, type: "application/json", disposition: null, policy })));
  });
});

describe("files: multipart (proxy mode)", () => {
  it("create → part URLs → parts → complete confirms the file", async () => {
    const shard = "org:files4";
    const part = 5 * 1024 * 1024;
    const data = new Uint8Array(part * 2 + 1234);
    for (let i = 0; i < data.length; i += 4096) data[i] = (i / 4096) & 0xff;
    const t = (await mutate(shard, "files:generate", { size: data.length, multipart: true, contentType: "application/octet-stream" })) as UploadTicket;
    expect(t.multipart).toBeTruthy();
    const base = { shard, storageId: t.storageId, token: t.token };
    const created = (await (await post("/api/storage/multipart", { ...base, op: "create" })).json()) as any;
    expect(created.ok).toBe(true);
    const uploadId = created.uploadId as string;
    const urls = (await (await post("/api/storage/multipart", { ...base, op: "parts", uploadId, partNumbers: [1, 2, 3] })).json()) as any;
    const parts: Array<{ partNumber: number; etag: string }> = [];
    for (const { partNumber, url } of urls.parts) {
      const chunk = data.slice((partNumber - 1) * part, partNumber * part);
      const r = await SELF.fetch(abs(url), { method: "PUT", body: chunk });
      expect(r.status).toBe(200);
      parts.push({ partNumber, etag: r.headers.get("etag")! });
    }
    const done = (await (await post("/api/storage/multipart", { ...base, op: "complete", uploadId, parts })).json()) as any;
    if (!done.ok) console.error("multipart complete failed:", JSON.stringify(done));
    expect(done).toMatchObject({ ok: true, file: { state: "ready", size: data.length, sha256: await sha(data) } });
    const stored = await env.EMBER_FILES.get(fileKey(shard, done.file.sha256));
    expect(stored!.size).toBe(data.length);
    expect(await env.EMBER_FILES.head(tmpKey(shard, t.storageId))).toBeNull();
  });
});

describe("files: multipart create with the first part URLs", () => {
  const part = DEFAULT_PART_SIZE;
  async function ticket(shard: string, size: number) {
    const t = (await mutate(shard, "files:generate", { size, multipart: true, contentType: "application/octet-stream" })) as UploadTicket;
    return { t, base: { shard, storageId: t.storageId, token: t.token } };
  }
  const multipart = async (body: unknown) => {
    const r = await post("/api/storage/multipart", body);
    return { status: r.status, body: (await r.json()) as any };
  };

  it("answers partUrls for the part numbers asked (signed like `parts`), and they upload the file", async () => {
    const shard = "org:mpurls1";
    const data = new Uint8Array(part * 2 + 99);
    for (let i = 0; i < data.length; i += 4096) data[i] = (i / 4096) & 0xff;
    const { base } = await ticket(shard, data.length);
    // The client guessed 5 parts; the plan has 3: only those are signed.
    const created = await multipart({ ...base, op: "create", partNumbers: [1, 2, 3, 4, 5] });
    expect(created.status).toBe(200);
    expect(created.body).toMatchObject({ ok: true, partSize: part, parts: 3 });
    const { uploadId, partUrls } = created.body as { uploadId: string; partUrls: Array<{ partNumber: number; url: string }> };
    expect(partUrls.map((p) => p.partNumber)).toEqual([1, 2, 3]);
    const viaParts = await multipart({ ...base, op: "parts", uploadId, partNumbers: [1, 2, 3] });
    expect(partUrls).toEqual(viaParts.body.parts);
    const parts: Array<{ partNumber: number; etag: string }> = [];
    for (const { partNumber, url } of partUrls) {
      const r = await SELF.fetch(abs(url), { method: "PUT", body: data.slice((partNumber - 1) * part, partNumber * part) });
      expect(r.status).toBe(200);
      parts.push({ partNumber, etag: r.headers.get("etag")! });
    }
    const done = await multipart({ ...base, op: "complete", uploadId, parts });
    expect(done.body).toMatchObject({ ok: true, file: { state: "ready", size: data.length, sha256: await sha(data) } });
  });

  it("without the request (old clients), or with an empty list, the answer is the old one", async () => {
    const shard = "org:mpurls2";
    for (const extra of [{}, { partNumbers: [] }, { partNumbers: null }]) {
      const { base } = await ticket(shard, part + 1);
      const created = await multipart({ ...base, op: "create", ...extra });
      expect(created.status).toBe(200);
      expect(Object.keys(created.body).sort()).toEqual(["ok", "partSize", "parts", "uploadId"]);
    }
  });

  it("enforces the limits of `parts` before creating the upload, and refuses a wrong token or a finished upload", async () => {
    const shard = "org:mpurls3";
    const { base } = await ticket(shard, part + 1);
    const tooMany = Array.from({ length: 1001 }, (_, i) => i + 1);
    for (const partNumbers of [tooMany, [0], [10_001], [1.5], ["1"], "1", { 1: 1 }]) {
      const r = await multipart({ ...base, op: "create", partNumbers });
      expect(r.status).toBe(400);
      expect(r.body).toMatchObject({ ok: false, error: { code: "bad_request" } });
      expect(r.body.partUrls).toBeUndefined();
    }
    // Only numbers past the plan: nothing to sign, the old answer (no `partUrls`).
    const past = await multipart({ ...base, op: "create", partNumbers: [5, 6] });
    expect(past.status).toBe(200);
    expect(past.body.partUrls).toBeUndefined();
    // 1000 is the most `parts` signs: accepted (and cut to the plan).
    const max = await multipart({ ...base, op: "create", partNumbers: tooMany.slice(0, 1000) });
    expect(max.body.partUrls.map((p: { partNumber: number }) => p.partNumber)).toEqual([1, 2]);
    const wrong = await multipart({ ...base, token: "nope", op: "create", partNumbers: [1] });
    expect(wrong.status).toBe(404);
    expect(wrong.body.partUrls).toBeUndefined();
    const other = await ticket(shard, part + 1);
    const cross = await multipart({ ...base, storageId: other.t.storageId, op: "create", partNumbers: [1] });
    expect(cross.status).toBe(404);
    const single = (await mutate(shard, "files:generate", { size: 3, contentType: "text/plain" })) as UploadTicket;
    const notMultipart = await multipart({ shard, storageId: single.storageId, token: single.token, op: "create", partNumbers: [1] });
    expect(notMultipart.status).toBe(400);
    await multipart({ ...base, op: "abort", uploadId: max.body.uploadId });
    // An aborted upload has no target any more: refused, as unknown (its ticket already gone, 404) or as no longer
    // pending (409), depending on how far the abort's cleanup got.
    const failed = await multipart({ ...base, op: "create", partNumbers: [1] });
    expect([404, 409]).toContain(failed.status);
    expect(failed.body.ok).toBe(false);
    expect(failed.body.partUrls).toBeUndefined();
  });

  it("S3 mode: partUrls are presigned R2 URLs, the same `parts` signs, with the same expiry", async () => {
    const shard = "org:mpurls4";
    const { base } = await ticket(shard, part * 2);
    const creds = { EMBER_R2_ACCESS_KEY_ID: "AK", EMBER_R2_SECRET_ACCESS_KEY: "SK", EMBER_R2_ACCOUNT_ID: "acct", EMBER_R2_BUCKET: "ember-x-prod" };
    const deps = {
      env: { SHARD: env.SHARD, EMBER_FILES: env.EMBER_FILES, ...creds } as never,
      rpc: (s: string) => shardStub(s) as unknown as FileRpc,
      checkShard: (s: unknown) => (typeof s === "string" ? s : null), signedTickets: false,
    };
    const s3Calls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      s3Calls.push(`${init?.method} ${String(input)}`);
      return new Response("<InitiateMultipartUploadResult><UploadId>U-1</UploadId></InitiateMultipartUploadResult>");
    });
    try {
      const call = async (body: unknown) => {
        const url = new URL("http://ember/api/storage/multipart");
        const r = (await handleStorageRequest(new Request(url, { method: "POST", body: JSON.stringify(body) }), url, deps))!;
        return (await r.json()) as any;
      };
      const created = await call({ ...base, op: "create", partNumbers: [1, 2] });
      expect(created).toMatchObject({ ok: true, uploadId: "U-1", parts: 2 });
      expect(s3Calls).toHaveLength(1);
      expect(s3Calls[0]).toMatch(/^POST https:\/\/acct\.r2\.cloudflarestorage\.com\/ember-x-prod\/.+\?uploads$/);
      const signer = s3Signer({ accountId: "acct", bucket: "ember-x-prod", credentials: { accessKeyId: "AK", secretAccessKey: "SK" } });
      for (const { partNumber, url } of created.partUrls as Array<{ partNumber: number; url: string }>) {
        const u = new URL(url);
        expect(u.host).toBe("acct.r2.cloudflarestorage.com");
        expect(u.searchParams.get("partNumber")).toBe(String(partNumber));
        expect(u.searchParams.get("uploadId")).toBe("U-1");
        expect(u.searchParams.get("X-Amz-Expires")).toBe("3600");
        // Re-sign at the URL's own time: the signature is the one `parts` (the same signer) gives.
        const d = u.searchParams.get("X-Amz-Date")!;
        const now = Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +d.slice(9, 11), +d.slice(11, 13), +d.slice(13, 15));
        expect(url).toBe(signer.partUrl(tmpKey(shard, base.storageId), { uploadId: "U-1", partNumber, ...base, now, expiresIn: 3600 }));
      }
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("files: what a confirmation goes by", () => {
  const storage = (shard: string) => actionStorage(env as never, shard, () => shardStub(shard) as unknown as FileRpc);
  const rpc = (shard: string) => shardStub(shard) as unknown as FileRpc;
  const file = async (r: Response) => (await r.json()) as { file?: Record<string, unknown>; error?: { code: string } };
  /** The bucket, whose first `head` of `key` is followed by `then` before anybody hears of it; and the calls it got. */
  const looked = (key: string, then: () => Promise<unknown>) => {
    const calls: string[] = [];
    let once = true;
    const bucket = new Proxy(env.EMBER_FILES, {
      get(b, p) {
        const f = (b as unknown as Record<PropertyKey, unknown>)[p];
        if (typeof f !== "function") return f;
        return async (...a: unknown[]) => {
          calls.push(String(p));
          const out = await Reflect.apply(f, b, a);
          if (p === "head" && a[0] === key && once) (once = false), await then();
          return out;
        };
      },
    });
    return { bucket, calls };
  };
  const ticketOf = async (shard: string, data: Uint8Array, hashed = true) => (await mutate(shard, "files:generate", { size: data.length, ...(hashed ? { sha256: await sha(data) } : {}) })) as UploadTicket;
  const send = (t: UploadTicket, data: Uint8Array) => SELF.fetch(abs(t.url!), { method: "PUT", headers: t.headers ?? {}, body: data });
  const importBlob = async (e: typeof env, shard: string, data: Uint8Array) => {
    const ctx = createExecutionContext();
    const url = `http://ember/api/_ember/import/blob?shard=${shard}&sha256=${await sha(data)}`;
    const res = await worker.fetch!(new Request(url, { method: "PUT", body: data, headers: { authorization: "Bearer admin-secret", "content-length": String(data.length) } }) as never, e as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(200);
    return (await res.json()) as { value: { exists: boolean } };
  };
  /** Each way in which Ember itself writes the object of a content: `prepare`, and then the write over a bucket. */
  const writers: Record<string, (shard: string, data: Uint8Array) => Promise<(bucket: R2Bucket) => Promise<unknown>>> = Object.fromEntries([
    ...[true, false].map((hashed) => [`the confirmation of another upload${hashed ? "" : " without a hash"}`, async (shard: string, data: Uint8Array) => {
      const t = await ticketOf(shard, data, hashed);
      expect((await send(t, data)).status).toBe(200);
      return async (bucket: R2Bucket) => expect(await confirmUpload(bucket, rpc(shard), shard, t.storageId, t.token)).toMatchObject({ ok: true });
    }]),
    ["ctx.storage.store", async (shard: string, data: Uint8Array) => (bucket: R2Bucket) => actionStorage({ ...env, EMBER_FILES: bucket } as never, shard, () => rpc(shard)).store(data)],
    ["an import", async (shard: string, data: Uint8Array) => (bucket: R2Bucket) => importBlob({ ...env, EMBER_FILES: bucket } as never, shard, data)],
  ]);

  for (const [n, [name, prepare]] of Object.entries(writers).entries()) {
    it(`an upload that arrives while ${name} writes the same content is confirmed, also by its event alone`, async () => {
      // (`other`: something else lies at the key, which is written over.)
      for (const [i, other] of [false, true].entries()) {
        const shard = `org:sent-race-${n}-${i}`;
        const data = enc.encode(`one content, sent twice at a time (${n}, ${i})`);
        const key = fileKey(shard, await sha(data));
        const t = await ticketOf(shard, data);
        const write = await prepare(shard, data);
        if (other && name !== "an import") await env.EMBER_FILES.put(key, "other", { sha256: await sha(enc.encode("other")) });
        const out = await write(looked(key, async () => expect((await send(t, data)).status).toBe(200)).bucket);
        if (name === "an import") expect(out).toMatchObject({ value: { exists: true } });
        const ctx = createExecutionContext();
        const body: R2EventMessage = { account: "a", bucket: "b", action: "PutObject", object: { key } };
        await worker.queue({ queue: "ember-test-files", messages: [{ id: "1", timestamp: new Date(), attempts: 1, body, ack() {}, retry() {} }], ackAll() {}, retryAll() {} } as never, env as never, ctx);
        await waitOnExecutionContext(ctx);
        expect(await query(shard, "files:meta", { id: t.storageId })).toMatchObject({ state: "ready" });
        expect(await file(await confirm(shard, t))).toMatchObject({ file: { state: "ready" } });
        expect(new Uint8Array(await (await env.EMBER_FILES.get(key))!.arrayBuffer())).toEqual(data);
      }
    });

    it(`an upload that was not sent is not confirmed by ${name}; sent after it, it is`, async () => {
      const shard = `org:unsent-${n}`;
      const data = enc.encode(`the content of somebody else (${n})`);
      const t = await ticketOf(shard, data);
      await (await prepare(shard, data))(env.EMBER_FILES);
      expect(await file(await confirm(shard, t))).toMatchObject({ error: { code: "not_uploaded" } });
      // Bytes that are not that content are refused before they are written, and are no upload either.
      expect((await send(t, enc.encode("x".repeat(data.length)))).status).toBe(400);
      expect(await file(await confirm(shard, t))).toMatchObject({ error: { code: "not_uploaded" } });
      expect((await send(t, data)).status).toBe(200);
      expect(await file(await confirm(shard, t))).toMatchObject({ file: { state: "ready" } });
    });
  }

  it("content that the shard has is not read: the put to t/ checks the hash, and the confirmation takes two heads more", async () => {
    const shard = "org:known-cost";
    const data = enc.encode("known content");
    await storage(shard).store(data);
    const t = await ticketOf(shard, data);
    const tmp = tmpKey(shard, t.storageId);
    expect((await send(t, enc.encode("x".repeat(data.length)))).status).toBe(400);
    expect(await env.EMBER_FILES.head(tmp)).toBeNull();
    expect((await send(t, data)).status).toBe(200);
    const { bucket, calls } = looked(tmp, async () => undefined);
    const again = () => confirmUpload(bucket, rpc(shard), shard, t.storageId, t.token);
    expect(await again()).toMatchObject({ ok: true });
    expect(calls).toEqual(["head", "head", "head", "delete"]);
    // The event of the object in t/, after the client: no file waits at that key any more.
    calls.length = 0;
    const event = { action: "PutObject", object: { key: tmp, size: data.length } };
    expect(await handleR2Event(event as never, { env: { ...env, EMBER_FILES: bucket } as never, rpc, checkShard: String, signedTickets: false })).toEqual({ confirmed: [] });
    expect(calls).toEqual([]);
    // The client, once more.
    expect(await again()).toMatchObject({ ok: true });
    expect(calls).toEqual(["head", "head"]);
  });

  it("a store whose object others keep writing and deleting gives up, and leaves no file", async () => {
    const shard = "org:contended";
    const bucket = new Proxy(env.EMBER_FILES, { get: (_b, p) => (p === "head" || p === "put" ? async () => null : undefined) });
    await expect(actionStorage({ ...env, EMBER_FILES: bucket } as never, shard, () => rpc(shard)).store("x")).rejects.toThrow(/try again/);
    expect(await runInDurableObject(shardStub(shard), (_i: Shard, state) => state.storage.sql.exec(`SELECT count(*) AS n FROM "_files"`).one().n)).toBe(0);
  });

  it("a ticket is confirmed by what its client sent: not by what a file of the shard has, nor by what another stores afterwards", async () => {
    const shard = "org:sent";
    const data = enc.encode("the bytes that one member has");
    const at = fileKey(shard, await sha(data));
    // Before: the content is nowhere yet, and its ticket is for the content's own key.
    const early = (await mutate(shard, "files:generate", { sha256: await sha(data), size: data.length })) as UploadTicket;
    const id = await storage(shard).store(data);
    await mutate(shard, "files:add", { title: "theirs", file: id });
    const late = (await mutate(shard, "files:generate", { sha256: await sha(data), size: data.length })) as UploadTicket;
    expect(late.exists).toBeUndefined();
    for (const t of [early, late]) {
      expect(await file(await confirm(shard, t))).toMatchObject({ error: { code: "not_uploaded" } });
      expect(await query(shard, "files:meta", { id: t.storageId })).toMatchObject({ state: "pending" });
    }
    // Sent, both are files, of the one object.
    for (const t of [early, late]) {
      expect((await SELF.fetch(abs(t.url!), { method: "PUT", headers: t.headers ?? {}, body: data })).status).toBe(200);
      expect(await file(await confirm(shard, t))).toMatchObject({ file: { state: "ready", storageId: t.storageId } });
    }
    expect((await env.EMBER_FILES.list({ prefix: at })).objects).toHaveLength(1);
  });

  it("nor by an object that lay there before the ticket", async () => {
    const shard = "org:sent-before";
    const data = enc.encode("left in the bucket");
    const key = fileKey(shard, await sha(data));
    await env.EMBER_FILES.put(key, data, { sha256: await sha(data) });
    const t = (await mutate(shard, "files:generate", { sha256: await sha(data) })) as UploadTicket;
    // (The ticket is of an hour after it, as far as the shard's clock goes.)
    await runInDurableObject(shardStub(shard), (_i: Shard, state) => void state.storage.sql.exec(`UPDATE "_files" SET "created_at" = "created_at" + 3600000`));
    expect(await file(await confirm(shard, t))).toMatchObject({ error: { code: "not_uploaded" } });
  });

  it("the same content uploaded again brings back an object that is gone (a restore to before its collection)", async () => {
    const shard = "org:lost";
    const data = enc.encode("a photo that a restore brings back without its bytes");
    const key = fileKey(shard, await sha(data));
    const id = await storage(shard).store(data, { contentType: "image/png" });
    await mutate(shard, "files:add", { title: "photo", file: id });
    await env.EMBER_FILES.delete(key);
    const { ticket } = await uploadSingle(shard, data);
    expect((await confirm(shard, ticket)).status).toBe(200);
    expect(new Uint8Array(await (await storage(shard).get(id))!.arrayBuffer())).toEqual(data);
    // The confirmation of a ticket that says `exists` says when the object is not there.
    await env.EMBER_FILES.delete(key);
    expect(await file(await confirm(shard, ticket))).toMatchObject({ error: { code: "object_lost" } });
  });

  it("the size is that of the bytes that were hashed, and the declared one is held against it", async () => {
    const shard = "org:size";
    const large = new Uint8Array(100_000);
    /** An upload whose ten bytes are replaced once the confirmation has looked at them. */
    const replaced = async (size?: number) => {
      const t = (await mutate(shard, "files:generate", size === undefined ? {} : { size })) as UploadTicket;
      const tmp = tmpKey(shard, t.storageId);
      await env.EMBER_FILES.put(tmp, enc.encode("ten bytes!"));
      return confirmUpload(looked(tmp, () => env.EMBER_FILES.put(tmp, large)).bucket, rpc(shard), shard, t.storageId, t.token);
    };
    expect(await replaced(10)).toMatchObject({ ok: false, code: "size_mismatch" });
    expect(await env.EMBER_FILES.head(fileKey(shard, await sha(large)))).toBeNull();
    expect(await replaced()).toMatchObject({ ok: true, file: { size: 100_000, sha256: await sha(large) } });
  });
});

describe("files: R2 event notifications (queue)", () => {
  it("an event for a shard that cannot answer comes back later, and then confirms the upload", async () => {
    const shard = "org:files5-refused";
    const stub = shardStub(shard);
    const t = (await mutate(shard, "files:generate", {})) as UploadTicket;
    const key = tmpKey(shard, t.storageId);
    await env.EMBER_FILES.put(key, enc.encode("sent, and the client is gone"));
    // (A message is what the next schema cannot take.)
    await mutate(shard, "messages:send", { channel: "c", body: "b" });
    const deliver = async () => {
      const out: unknown[] = [];
      const ctx = createExecutionContext();
      const body: R2EventMessage = { account: "a", bucket: "b", action: "PutObject", object: { key } };
      await worker.queue({ queue: "ember-test-files", messages: [{ id: "1", timestamp: new Date(), attempts: 2, body, ack: () => out.push("ack"), retry: (o?: { delaySeconds?: number }) => out.push(o?.delaySeconds) }], ackAll() {}, retryAll() {} } as never, env as never, ctx);
      await waitOnExecutionContext(ctx);
      return out;
    };
    try {
      setEmberConfig({ ...config, schema: schemaRefused } as never);
      await evictDurableObject(stub);
      expect(await deliver()).toEqual([20]);
      setEmberConfig(config);
      await evictDurableObject(stub);
      expect(await deliver()).toEqual(["ack"]);
      expect(await query(shard, "files:meta", { id: t.storageId })).toMatchObject({ state: "ready" });
    } finally {
      setEmberConfig(config);
      await evictDurableObject(stub);
    }
  });

  it("an object-create event confirms the pending upload (presigned uploads never touch the Worker)", async () => {
    const shard = "org:files5";
    const data = enc.encode("uploaded straight to R2");
    const t = (await mutate(shard, "files:generate", { contentType: "text/plain" })) as UploadTicket;
    // What a presigned PUT does: the object appears in the bucket without going through the Worker.
    await env.EMBER_FILES.put(tmpKey(shard, t.storageId), data, { httpMetadata: { contentType: "text/plain" } });
    const acked: string[] = [];
    const retried: string[] = [];
    const msg = (body: R2EventMessage, id: string) => ({ id, timestamp: new Date(), attempts: 1, body, ack: () => acked.push(id), retry: () => retried.push(id) });
    const batch = {
      queue: "ember-test-files",
      messages: [
        msg({ account: "a", bucket: "b", action: "PutObject", object: { key: tmpKey(shard, t.storageId), size: data.length, eTag: "x" } }, "1"),
        msg({ account: "a", bucket: "b", action: "DeleteObject", object: { key: tmpKey(shard, t.storageId) } }, "2"),
        msg({ account: "a", bucket: "b", action: "PutObject", object: { key: "foreign/key" } }, "3"),
      ],
      ackAll() {},
      retryAll() {},
    };
    const ctx = createExecutionContext();
    await worker.queue(batch as never, env as never, ctx);
    await waitOnExecutionContext(ctx);
    expect(acked.sort()).toEqual(["1", "2", "3"]);
    expect(retried).toEqual([]);
    expect(await query(shard, "files:meta", { id: t.storageId })).toMatchObject({ state: "ready", sha256: await sha(data), size: data.length });
    // The explicit confirm after the event is a no-op.
    expect((await confirm(shard, t)).status).toBe(200);
  });
});

describe("files: refcount + GC", () => {
  it("deletes unreferenced files after the grace period (alarm), keeps referenced ones", async () => {
    shortGrace();
    const shard = "org:files6";
    const a = await uploadSingle(shard, enc.encode("keep me"));
    const b = await uploadSingle(shard, enc.encode("drop me"));
    // Reference both before confirming so a slow runner cannot fire the GC alarm between confirm and files:add.
    const keepId = await mutate(shard, "files:add", { title: "keep", file: a.ticket.storageId });
    const dropId = await mutate(shard, "files:add", { title: "drop", file: b.ticket.storageId });
    for (const x of [a, b]) expect((await confirm(shard, x.ticket)).status).toBe(200);
    // Explicit delete of a referenced file is refused.
    await expect(mutate(shard, "files:deleteFile", { id: b.ticket.storageId })).rejects.toMatchObject({ code: "FileInUse" });
    // Taken before the remove: never later than the moment the shard marks the file unreferenced.
    const unreferencedBy = Date.now();
    await mutate(shard, "files:remove", { id: dropId });
    // A never-referenced pending upload is kept while its ticket is still usable (URL TTL > grace period).
    const orphan = (await mutate(shard, "files:generate", { contentType: "text/plain" })) as UploadTicket;

    const stub = shardStub(shard);
    await runAlarm(stub);
    // Before the grace period (gcGraceMs 1000) nothing is collected. On a slow runner the grace may already be over by
    // the time this alarm ran: the file is then rightly gone, so only check while the grace is known not to be over.
    // Read first, then the clock: under 1000 ms after the read means it was still inside the grace when read.
    const early = await query(shard, "files:meta", { id: b.ticket.storageId });
    if (Date.now() - unreferencedBy < 1000) expect(early).toMatchObject({ state: "ready" });
    await sleep(1050);
    // An alarm is armed (the orphan's, at the latest). The grace's own alarm may be running right now, and a running one
    // reads as null until its turn arms the next: wait for that turn. An alarm that is lost still fails here.
    await expect.poll(() => runInDurableObject(stub, (_i: Shard, state) => state.storage.getAlarm()), { timeout: 5000, interval: 20 }).not.toBeNull();
    await runAlarm(stub);
    expect(await query(shard, "files:meta", { id: b.ticket.storageId })).toBeNull();
    expect(await query(shard, "files:meta", { id: orphan.storageId })).toMatchObject({ state: "pending" });
    expect(await env.EMBER_FILES.head(fileKey(shard, await sha(enc.encode("drop me"))))).toBeNull();
    expect(await env.EMBER_FILES.head(fileKey(shard, await sha(enc.encode("keep me"))))).not.toBeNull();
    expect(await query(shard, "files:url", { id: keepId })).toBeTruthy();
    const inspect = await stub.inspect();
    expect(inspect.files).toMatchObject({ total: 2, ready: 1, deleting: 0 });
    expect(inspect.stats.filesCollected).toBe(1);
  });

  it("a doc referencing a collected file is refused", async () => {
    const shard = "org:files7";
    const a = await uploadSingle(shard, enc.encode("short lived"));
    await confirm(shard, a.ticket);
    await mutate(shard, "files:deleteFile", { id: a.ticket.storageId });
    await runAlarm(shardStub(shard));
    await expect(mutate(shard, "files:add", { title: "late", file: a.ticket.storageId })).rejects.toMatchObject({ code: "FileNotFound" });
  });
});

/** `[offset, length]` and what `read` answers; the same list as in packages/testing/test/harness.test.ts. */
const PARTS: Array<[number[], string]> = [
  [[0, 11], "hello parts"], [[6, 5], "parts"], [[10, 1], "s"], [[3, 0], ""], [[11, 0], ""],
  [[6, 6], "ValidationError"], [[12, 0], "ValidationError"], [[-1, 2], "ValidationError"], [[0, -1], "ValidationError"], [[0.5, 1], "ValidationError"], [[0, 2 ** 53], "ValidationError"],
];

describe("files: actions", () => {
  it("ctx.storage.open: the parts asked for; a part outside the file, and a file deleted or replaced meanwhile, are errors", async () => {
    const shard = "org:files-open";
    const run = async (fn: string, args: unknown) => {
      const res = await SELF.fetch("http://ember/api/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: `files:${fn}`, args, shard }) });
      return ((await res.json()) as any).value;
    };
    const text = "hello parts";
    const id = await run("store", { text, contentType: "text/plain" });
    const reads = PARTS.map(([p]) => p);
    const about = { storageId: id, size: 11, sha256: await sha(enc.encode(text)), contentType: "text/plain" };
    expect(await run("parts", { id, reads })).toEqual({ about, got: PARTS.map(([, answer]) => answer) });
    expect(await run("parts", { id: "nope", reads })).toBeNull();

    // Another object under its key, which only something outside Ember writes: never a part of each.
    const bucket = env.EMBER_FILES;
    const key = (await bucket.list({ prefix: `f/` })).objects.map((o) => o.key).find((k) => k.endsWith(about.sha256))!;
    const storage = actionStorage(env as never, shard, () => shardStub(shard) as unknown as FileRpc);
    const f = (await storage.open(id))!;
    expect(new TextDecoder().decode(await f.read(0, 5))).toBe("hello");
    await bucket.put(key, "HELLO PARTS");
    await expect(f.read(6, 5)).rejects.toMatchObject({ code: "FileChanged" });
    await bucket.delete(key);
    await expect(f.read(6, 5)).rejects.toMatchObject({ code: "FileChanged" });
    expect(await f.read(6, 0)).toHaveLength(0);
    expect(await storage.open(id)).toBeNull();
  });

  it("ctx.storage.store/get/getUrl and ctx.images.thumbnail (mock Images binding)", async () => {
    const shard = "org:files8";
    const res = await SELF.fetch("http://ember/api/action", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ fn: "files:storeAndThumb", args: { text: "PNGDATA" }, shard }),
    });
    const out = ((await res.json()) as any).value;
    expect(out.id).toBe(out.again); // deduplicated by content
    expect(out.body).toBe("PNGDATA");
    expect([out.read, out.typeless]).toEqual([["PNGDATA", true, "image/png", 7, "DATA"], ""]);
    expect(out.info).toMatchObject({ width: 10, height: 20, format: "image/png" });
    expect(out.thumbMeta).toMatchObject({ state: "ready", contentType: "image/webp", size: enc.encode("thumb:64:image/webp:PNGDATA").length });
    expect(out.url).toMatch(/^\/api\/storage\/get\?/);
    expect(probes.images.at(-1)).toMatchObject({ transform: { width: 64 }, format: "image/webp", inputBytes: 7 });
    expect(await (await SELF.fetch(abs(out.url))).text()).toBe("PNGDATA");
  });
});

describe("files: signer selection", () => {
  it("S3 credentials switch to presigned R2 URLs; EMBER_FILES_MODE=proxy forces the Worker", () => {
    const base = { SHARD: env.SHARD, EMBER_FILES: env.EMBER_FILES };
    expect(fileSignerFromEnv({ ...base } as never)!.mode).toBe("proxy");
    const s3env = { ...base, EMBER_R2_ACCESS_KEY_ID: "AK", EMBER_R2_SECRET_ACCESS_KEY: "SK", EMBER_R2_ACCOUNT_ID: "acct", EMBER_R2_BUCKET: "ember-x-prod" };
    const s = fileSignerFromEnv(s3env as never)!;
    expect(s.mode).toBe("s3");
    const put = s.putUrl("f/x/y", { storageId: "s", token: "t", shard: "a:b", now: 1_700_000_000_000, expiresIn: 60, contentType: "text/plain" });
    expect(new URL(put.url).host).toBe("acct.r2.cloudflarestorage.com");
    expect(put.url).toBe(s3Signer({ accountId: "acct", bucket: "ember-x-prod", credentials: { accessKeyId: "AK", secretAccessKey: "SK" } }).putUrl("f/x/y", { storageId: "s", token: "t", shard: "a:b", now: 1_700_000_000_000, expiresIn: 60, contentType: "text/plain" }).url);
    expect(fileSignerFromEnv({ ...s3env, EMBER_FILES_MODE: "proxy" } as never)!.mode).toBe("proxy");
    expect(fileSignerFromEnv({ SHARD: env.SHARD } as never)).toBeNull();
  });
});

describe("files: S3 calls and a redirect (#749)", () => {
  it("a signed request goes to the bucket's address only: a redirect fails the upload and says so", async () => {
    const asked: Array<string | undefined> = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (_u: string, init?: RequestInit) => {
      asked.push(init?.redirect);
      return new Response("<UploadId>theirs</UploadId>", { status: 307, headers: { location: "https://elsewhere.test/b?sig=1" } });
    }) as typeof fetch;
    try {
      const c = { accountId: "acct", bucket: "b", credentials: { accessKeyId: "AK", secretAccessKey: "SK" } };
      const why = "failed (307): HTTP 307: a redirect to https://elsewhere.test, not an answer of the bucket's";
      await expect(s3Multipart.create(c, "k", null)).rejects.toThrow(`CreateMultipartUpload ${why}`);
      await expect(s3Multipart.complete(c, "k", "u", [])).rejects.toThrow(`CompleteMultipartUpload ${why}`);
      // Followed all the same: the 200 of another address completes nothing.
      globalThis.fetch = (async () => Object.defineProperty(new Response("<ETag>theirs</ETag>"), "redirected", { value: true })) as typeof fetch;
      await expect(s3Multipart.complete(c, "k", "u", [])).rejects.toThrow("CompleteMultipartUpload failed (0): a redirect, not an answer of the bucket's");
    } finally {
      globalThis.fetch = real;
    }
    expect(asked).toEqual(["manual", "manual"]);
  });
});

describe("files: objects no row references (orphan sweep)", () => {
  const adminPost = async (path: string, body: unknown) => {
    const res = await SELF.fetch(`http://ember/api/_ember/${path}`, { method: "POST", headers: { authorization: "Bearer admin-secret", "content-type": "application/json" }, ...(typeof body === "string" ? { body } : { body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as any };
  };
  /** Every page of `POST /api/_ember/files/orphans`, `limit` objects at a time. */
  const sweep = async (o: { graceMs?: number; delete?: boolean; limit?: number }) => {
    const pages: any[] = [];
    let cursor: string | null = null;
    do {
      const r = await adminPost("files/orphans", { ...o, ...(cursor ? { cursor } : {}) });
      expect(r.status).toBe(200);
      pages.push(r.body.value);
      cursor = r.body.value.cursor;
      expect(r.body.value.scanned).toBeLessThanOrEqual(o.limit ?? 500);
    } while (cursor);
    return { pages, orphans: pages.flatMap((p) => p.orphans.map((x: { key: string }) => x.key)) as string[], deleted: pages.reduce((n, p) => n + p.deleted, 0) as number };
  };
  const rpc = (shard: string) => shardStub(shard) as unknown as FileRpc;

  it("lists (dry run) and deletes only unreferenced Ember objects older than the grace period, page by page", async () => {
    const shard = "org:orphans";
    const bucket = env.EMBER_FILES;
    // Referenced: a ready file (row), and a pending upload's t/ object (row).
    const kept = await adminPost(`files/upload?shard=${shard}`, "kept bytes");
    expect(kept.status).toBe(200);
    // Referenced by a document: unreferenced, the shard's own GC (gcGraceMs 1000 here) could take it on a slow runner.
    await mutate(shard, "files:add", { title: "kept", file: kept.body.value.id });
    const keptKey = fileKey(shard, await sha(enc.encode("kept bytes")));
    const pending = (await mutate(shard, "files:generate", { contentType: "text/plain" })) as UploadTicket;
    await SELF.fetch(abs(pending.url!), { method: "PUT", headers: pending.headers ?? {}, body: "pending" });
    const pendingKey = tmpKey(shard, pending.storageId);
    expect(await bucket.head(pendingKey)).not.toBeNull();
    // Orphans: an f/ and a t/ object of this shard with no row.
    const orphanF = fileKey(shard, await sha(enc.encode("orphan bytes")));
    const orphanT = tmpKey(shard, "_storage_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    await bucket.put(orphanF, "orphan bytes");
    await bucket.put(orphanT, "orphan temp");
    // Never touched: foreign keys, and keys under the Ember prefixes that Ember does not write.
    const foreign = ["other/thing", `f/${btoa(shard).replace(/=+$/, "")}/not-a-sha`, "t/!!/x"];
    for (const k of foreign) await bucket.put(k, "x");
    const mine = (keys: string[]) => keys.filter((k) => [keptKey, pendingKey, orphanF, orphanT, ...foreign].includes(k)).sort();

    // The default grace (24 h): everything here is too young.
    const young = await sweep({ limit: 2 });
    expect(mine(young.orphans)).toEqual([]);
    expect(young.pages.reduce((n, p) => n + p.young, 0)).toBeGreaterThanOrEqual(4);
    // Dry run, no grace, two objects per page: the two orphans, nothing deleted.
    const dry = await sweep({ graceMs: 0, limit: 2 });
    expect(dry.pages.length).toBeGreaterThan(2);
    expect(mine(dry.orphans)).toEqual([orphanF, orphanT].sort());
    expect(dry.pages.reduce((n, p) => n + p.foreign, 0)).toBeGreaterThanOrEqual(foreign.length);
    expect(await bucket.head(orphanF)).not.toBeNull();
    // Delete: the orphans go, the rest stays, no tombstone is left behind.
    const del = await sweep({ graceMs: 0, delete: true, limit: 2 });
    expect(mine(del.orphans)).toEqual([orphanF, orphanT].sort());
    for (const k of [orphanF, orphanT]) expect(await bucket.head(k)).toBeNull();
    for (const k of [keptKey, pendingKey, ...foreign]) expect(await bucket.head(k)).not.toBeNull();
    expect((await shardStub(shard).inspect()).files).toMatchObject({ deleting: 0 });
    expect(mine((await sweep({ graceMs: 0 })).orphans)).toEqual([]);

    // Bad requests.
    expect((await adminPost("files/orphans", { limit: 5000 })).status).toBe(400);
    expect((await adminPost("files/orphans", { graceMs: -1 })).status).toBe(400);
    expect((await adminPost("files/orphans", { delete: "yes" })).status).toBe(400);
  });

  it("deletes the orphans an admin picked, checking each key again: referenced, young, gone and foreign keys stay", async () => {
    const shard = "org:orphan-pick";
    const bucket = env.EMBER_FILES;
    const kept = await adminPost(`files/upload?shard=${shard}`, "picked but referenced");
    await mutate(shard, "files:add", { title: "kept", file: kept.body.value.id });
    const keptKey = fileKey(shard, await sha(enc.encode("picked but referenced")));
    const orphan = fileKey(shard, await sha(enc.encode("a real orphan")));
    await bucket.put(orphan, "a real orphan");
    const gone = fileKey(shard, await sha(enc.encode("never stored")));
    const keys = [keptKey, orphan, gone, "other/thing"];
    // The default grace (24 h): everything is too young, nothing is deleted.
    const young = await adminPost("files/orphans/delete", { keys });
    expect(young.status).toBe(200);
    expect(young.body.value.deleted).toEqual([]);
    expect(Object.fromEntries(young.body.value.refused.map((r: { key: string; reason: string }) => [r.key, r.reason]))).toEqual({ [keptKey]: "young", [orphan]: "young", [gone]: "gone", "other/thing": "foreign" });
    // No grace: the orphan goes; the key a `_files` row has is never deleted (whatever the listing said).
    const r = await adminPost("files/orphans/delete", { keys, graceMs: 0 });
    expect(r.body.value.deleted).toEqual([{ key: orphan, shard, size: "a real orphan".length }]);
    expect(r.body.value.refused).toContainEqual({ key: keptKey, reason: "referenced" });
    expect(await bucket.head(orphan)).toBeNull();
    expect(await bucket.head(keptKey)).not.toBeNull();
    expect((await shardStub(shard).inspect()).files).toMatchObject({ deleting: 0 });
    // Bad requests.
    expect((await adminPost("files/orphans/delete", { keys: [] })).status).toBe(400);
    expect((await adminPost("files/orphans/delete", { keys: Array.from({ length: 101 }, (_, i) => `k${i}`) })).status).toBe(400);
    expect((await adminPost("files/orphans/delete", { keys: [1] })).status).toBe(400);
    expect((await adminPost("files/orphans/delete", { keys, graceMs: -1 })).status).toBe(400);
  });

  it("lists `_files` rows stuck short of ready and queues only the unreferenced ones for the GC", async () => {
    const shard = "org:stuck";
    const adminGet = async (path: string) => {
      const res = await SELF.fetch(`http://ember/api/_ember/${path}`, { headers: { authorization: "Bearer admin-secret" } });
      return { status: res.status, body: (await res.json()) as any };
    };
    // An abandoned upload (pending, never PUT) and one a document references that then failed.
    const abandoned = (await mutate(shard, "files:generate", { contentType: "text/plain", size: 7 })) as UploadTicket;
    const used = (await mutate(shard, "files:generate", { contentType: "text/plain" })) as UploadTicket;
    await mutate(shard, "files:add", { title: "uses a pending file", file: used.storageId });
    await rpc(shard).fileFail(shard, used.storageId);
    const fresh = (await mutate(shard, "files:generate", { contentType: "text/plain" })) as UploadTicket;
    // Created two hours ago (past the pending hold: the ticket's TTL), the GC clock (`zero_since`) left alone.
    await runInDurableObject(shardStub(shard), (_i, state) => {
      state.storage.sql.exec(`UPDATE _files SET created_at = created_at - 7200000 WHERE id IN (?, ?)`, abandoned.storageId, used.storageId);
    });
    const page = await adminGet(`files/stuck?shard=${shard}&graceMs=0`);
    expect(page.status).toBe(200);
    const byId = Object.fromEntries(page.body.value.rows.map((r: { id: string }) => [r.id, r]));
    expect(byId[abandoned.storageId]).toMatchObject({ state: "pending", refcount: 0, size: 7 });
    expect(byId[used.storageId]).toMatchObject({ state: "failed", refcount: 1 });
    // A pending upload younger than its ticket's hold is not stuck, whatever the grace.
    expect(byId[fresh.storageId]).toBeUndefined();
    expect(page.body.value.totals).toEqual({ count: 2, bytes: 7, referenced: 1 });
    expect(page.body.value.rows[0]).not.toHaveProperty("token");
    // The default grace (24 h): none of them.
    expect((await adminGet(`files/stuck?shard=${shard}`)).body.value.rows).toEqual([]);
    // Pages by id.
    const first = await adminGet(`files/stuck?shard=${shard}&graceMs=0&limit=1`);
    expect(first.body.value).toMatchObject({ done: false });
    const second = await adminGet(`files/stuck?shard=${shard}&graceMs=0&limit=1&cursor=${first.body.value.cursor}`);
    expect(second.body.value).toMatchObject({ done: true });
    expect(second.body.value.totals).toBeUndefined();

    const del = await adminPost("files/stuck/delete", { shard, ids: [abandoned.storageId, used.storageId, fresh.storageId, "_storage_nope"], graceMs: 0 });
    expect(del.status).toBe(200);
    expect(del.body.value.queued).toEqual([abandoned.storageId]);
    expect(Object.fromEntries(del.body.value.refused.map((r: { id: string; reason: string }) => [r.id, r.reason]))).toEqual({ [used.storageId]: "referenced", [fresh.storageId]: "young", _storage_nope: "not_found" });
    // The alarm may have gone off by itself, and then this runs none: wait for that turn. It reads as null until the turn, after its GC, arms
    // the next one (the fresh upload's).
    await runAlarm(shardStub(shard));
    await expect.poll(() => runInDurableObject(shardStub(shard), (_i: Shard, state) => state.storage.getAlarm()), SOON).not.toBeNull();
    expect(await rpc(shard).fileMeta(shard, abandoned.storageId)).toBeNull();
    expect(await rpc(shard).fileMeta(shard, used.storageId)).toMatchObject({ state: "failed", refcount: 1 });
    // Bad requests.
    expect((await adminGet("files/stuck?shard=bad")).status).toBe(400);
    expect((await adminGet(`files/stuck?shard=${shard}&limit=0`)).status).toBe(400);
    expect((await adminPost("files/stuck/delete", { shard, ids: [] })).status).toBe(400);
    expect((await adminPost("files/stuck", {})).status).toBe(405);
  });

  it("a claimed orphan (tombstone) refuses registering its key until the object is gone; a key with a row is never claimed", async () => {
    const shard = "org:orphan-claim";
    const bytes = enc.encode("claimed");
    const key = fileKey(shard, await sha(bytes));
    await env.EMBER_FILES.put(key, bytes);
    const info = { sha256: await sha(bytes), size: bytes.length, contentType: null, etag: null };
    // Another shard's key is not this shard's to judge.
    expect(await rpc(shard).fileOrphans(shard, [key, fileKey("org:else", await sha(bytes))], false)).toEqual({ ok: true, value: [{ key, id: null }] });
    const claim = await rpc(shard).fileOrphans(shard, [key], true);
    expect(claim.ok && claim.value[0]!.id).toBeTruthy();
    expect(await rpc(shard).fileRegister(shard, info)).toMatchObject({ ok: false, code: "StorageError" });
    // A second sweep does not claim it twice.
    expect(await rpc(shard).fileOrphans(shard, [key], true)).toEqual({ ok: true, value: [] });
    await env.EMBER_FILES.delete(key);
    expect(await rpc(shard).fileOrphansDone(shard, [claim.ok ? claim.value[0]!.id! : ""])).toEqual({ ok: true, value: null });
    const reg = await rpc(shard).fileRegister(shard, info);
    expect(reg.ok).toBe(true);
    expect(await rpc(shard).fileOrphans(shard, [key], true)).toEqual({ ok: true, value: [] });
  });

  it("a tombstone left behind (the sweep died after claiming) is finished by the shard's GC turn", async () => {
    const shard = "org:orphan-stale";
    const key = fileKey(shard, await sha(enc.encode("stale")));
    await env.EMBER_FILES.put(key, "stale");
    const claim = await rpc(shard).fileOrphans(shard, [key], true);
    expect(claim.ok).toBe(true);
    // Once the claim ran out (ORPHAN_CLAIM_MS) and a minute more (GC_RETRY_MS), the stale `deleting` row is retried: the
    // object and the row go.
    await runInDurableObject(shardStub(shard), (_i, state) => state.storage.sql.exec(`UPDATE _files SET updated_at = updated_at - 420000 WHERE key = ?`, key));
    await runAlarm(shardStub(shard));
    expect(await env.EMBER_FILES.head(key)).toBeNull();
    expect((await shardStub(shard).inspect()).files).toMatchObject({ total: 0 });
  });

  it("a store the shard refuses removes the object it wrote (a refused migration)", async () => {
    const shard = "mig:orphan-store";
    const stub = shardStub(shard);
    await mutate(shard, "messages:send", { channel: "o", body: "row" });
    const bytes = enc.encode(`refused store ${crypto.randomUUID()}`);
    const key = fileKey(shard, await sha(bytes));
    try {
      setEmberConfig({ ...config, schema: schemaRefused });
      await evictDurableObject(stub);
      const up = await adminPost(`files/upload?shard=${shard}`, new TextDecoder().decode(bytes));
      // (The status of this refusal through the admin endpoint is another matter: what counts here is the object.)
      expect(up.status).not.toBe(200);
      expect(up.body.error.code).toBe("MigrationRefused");
      expect(await env.EMBER_FILES.head(key)).toBeNull();
    } finally {
      setEmberConfig(config);
      await evictDurableObject(stub);
    }
  });

  it("an object deleted between the upload's HEAD and its row (GC or sweep) is written again once the row exists", async () => {
    const shard = "org:orphan-race";
    const real = env.EMBER_FILES;
    // The first HEAD of `racy` sees the object, which is then deleted: what a sweep (or GC turn) finishing in that gap does.
    const racing = (racy: string) => {
      let armed = true;
      return new Proxy(real, {
        get(t, p) {
          if (p === "head")
            return async (key: string) => {
              const h = await t.head(key);
              if (armed && key === racy && h) {
                armed = false;
                await t.delete(key);
              }
              return h;
            };
          const v = Reflect.get(t, p);
          return typeof v === "function" ? v.bind(t) : v;
        },
      }) as R2Bucket;
    };
    // ctx.storage.store: the content is already there (an orphan), so the upload would skip the PUT.
    const bytes = enc.encode("stored while swept");
    const key = fileKey(shard, await sha(bytes));
    await real.put(key, bytes);
    const storage = actionStorage({ ...env, EMBER_FILES: racing(key) } as never, shard, () => rpc(shard));
    const id = await storage.store(bytes);
    expect((await rpc(shard).fileMeta(shard, id))?.state).toBe("ready");
    expect(await (await real.get(key))?.text()).toBe("stored while swept");
    // An upload without sha256 (t/): confirm finds f/<sha> already there and would skip the copy.
    const data = enc.encode("confirmed while swept");
    const final = fileKey(shard, await sha(data));
    await real.put(final, data);
    const { ticket } = await uploadSingle(shard, data, { sha: false });
    const r = await confirmUpload(racing(final), rpc(shard), shard, ticket.storageId, ticket.token);
    expect(r.ok).toBe(true);
    expect(await (await real.get(final))?.text()).toBe("confirmed while swept");
    expect(await real.head(tmpKey(shard, ticket.storageId))).toBeNull();
  });

  it("a claim that came back late deletes nothing: the tombstone is left for the shard's GC", async () => {
    const shard = "org:orphan-late";
    const key = fileKey(shard, await sha(enc.encode("claimed too slowly")));
    await env.EMBER_FILES.put(key, "claimed too slowly");
    // The shard answered, but four minutes passed between asking and the answer (the claim lasts five).
    let t = 1_000_000;
    const real = rpc(shard);
    const slow = {
      fileOrphans: async (s: string, keys: string[], claim: boolean) => {
        const r = await real.fileOrphans(s, keys, claim);
        t += 4 * 60_000;
        return r;
      },
      fileOrphansDone: (s: string, ids: string[]) => real.fileOrphansDone(s, ids),
    };
    await expect(deleteOrphans(env.EMBER_FILES, slow, shard, [key], () => t)).rejects.toMatchObject({ code: "OrphanClaimLate" });
    expect(await env.EMBER_FILES.head(key)).not.toBeNull();
    // The claim was still the sweep's by the shard's clock: it is released, so the content is not held and a later
    // sweep takes the object.
    expect((await shardStub(shard).inspect()).files).toMatchObject({ deleting: 0 });
    expect(await deleteOrphans(env.EMBER_FILES, rpc(shard), shard, [key])).toEqual([key]);
    expect(await env.EMBER_FILES.head(key)).toBeNull();
  });

  it("a release that arrives after the claim ran out leaves the tombstone to the GC", async () => {
    const shard = "org:orphan-late-release";
    const key = fileKey(shard, await sha(enc.encode("released too late")));
    await env.EMBER_FILES.put(key, "released too late");
    const claim = await rpc(shard).fileOrphans(shard, [key], true);
    const ids = claim.ok ? claim.value.flatMap((o) => (o.id ? [o.id] : [])) : [];
    expect(ids).toHaveLength(1);
    // The claim ran out (a GC turn may hold the row now, mid-delete): the release drops nothing.
    await runInDurableObject(shardStub(shard), (_i, state) => state.storage.sql.exec(`UPDATE _files SET updated_at = updated_at - 420000 WHERE key = ?`, key));
    expect((await rpc(shard).fileOrphansDone(shard, ids)).ok).toBe(true);
    expect((await shardStub(shard).inspect()).files).toMatchObject({ deleting: 1 });
    await runAlarm(shardStub(shard));
    expect(await env.EMBER_FILES.head(key)).toBeNull();
    expect((await shardStub(shard).inspect()).files).toMatchObject({ total: 0 });
  });

  it("a release that throws after the delete still reports what was deleted", async () => {
    const shard = "org:orphan-done-throws";
    const key = fileKey(shard, await sha(enc.encode("deleted, release threw")));
    await env.EMBER_FILES.put(key, "deleted, release threw");
    const real = rpc(shard);
    const flaky = {
      fileOrphans: (s: string, keys: string[], claim: boolean) => real.fileOrphans(s, keys, claim),
      fileOrphansDone: async (): Promise<never> => {
        throw new Error("shard unreachable");
      },
    };
    expect(await deleteOrphans(env.EMBER_FILES, flaky, shard, [key])).toEqual([key]);
    expect(await env.EMBER_FILES.head(key)).toBeNull();
  });

  it("import/files names the objects that are gone instead of leaving ready rows without bytes", async () => {
    const shard = "org:orphan-import";
    const here = enc.encode("imported, still there");
    const gone = enc.encode("imported, swept before its row");
    const [shaHere, shaGone] = [await sha(here), await sha(gone)];
    expect((await adminPost("import/begin", { shard, tables: [] })).status).toBe(200);
    // What `import/blob` leaves: the object in the bucket. The second one was already there (an old orphan), so the
    // blob call wrote nothing, and a sweep deleted it before the rows arrived.
    await env.EMBER_FILES.put(fileKey(shard, shaHere), here);
    const rows = [
      { id: "kg2imported0000000000000000000001", sha256: shaHere, size: here.byteLength, contentType: null, createdAt: 1 },
      { id: "kg2imported0000000000000000000002", sha256: shaGone, size: gone.byteLength, contentType: null, createdAt: 1 },
    ];
    const first = await adminPost("import/files", { shard, rows });
    expect(first).toMatchObject({ status: 409, body: { ok: false, error: { code: "ImportBlobMissing", data: { sha256: [shaGone] } } } });
    // Nothing was written for a batch with a missing object.
    expect((await shardStub(shard).inspect()).files).toMatchObject({ total: 0 });
    // The blob goes up again and the same call passes; from then on the rows keep the objects from a sweep.
    await env.EMBER_FILES.put(fileKey(shard, shaGone), gone);
    expect(await adminPost("import/files", { shard, rows })).toMatchObject({ status: 200, body: { ok: true, value: { written: 2 } } });
    expect((await sweep({ graceMs: 0, delete: true })).orphans).not.toContain(fileKey(shard, shaGone));
    expect(await env.EMBER_FILES.head(fileKey(shard, shaGone))).not.toBeNull();
  });

  it("import/files writes no row for an object a sweep has claimed and not yet deleted", async () => {
    const shard = "org:orphan-import-claimed";
    const bytes = enc.encode("claimed by the sweep, imported meanwhile");
    const digest = await sha(bytes);
    const key = fileKey(shard, digest);
    expect((await adminPost("import/begin", { shard, tables: [] })).status).toBe(200);
    await env.EMBER_FILES.put(key, bytes);
    // The sweep is between its claim and its delete: the object is still there, so a HEAD alone would pass.
    const claim = await rpc(shard).fileOrphans(shard, [key], true);
    expect(claim.ok && claim.value).toMatchObject([{ key, id: expect.any(String) }]);
    const rows = [{ id: "kg2imported0000000000000000000003", sha256: digest, size: bytes.byteLength, contentType: null, createdAt: 1 }];
    expect(await adminPost("import/files", { shard, rows })).toMatchObject({ status: 503, body: { ok: false, error: { code: "StorageError" } } });
    expect((await shardStub(shard).inspect()).files).toMatchObject({ ready: 0, deleting: 1 });
    // The sweep finishes (object deleted, tombstone released): the rows go in, and the missing object is named.
    await env.EMBER_FILES.delete(key);
    await rpc(shard).fileOrphansDone(shard, claim.ok ? claim.value.flatMap((o) => (o.id ? [o.id] : [])) : []);
    expect(await adminPost("import/files", { shard, rows })).toMatchObject({ status: 409, body: { error: { code: "ImportBlobMissing", data: { sha256: [digest] } } } });
    await env.EMBER_FILES.put(key, bytes);
    expect((await adminPost("import/files", { shard, rows })).status).toBe(200);
  });

  it("a confirmation whose repair failed after the row was ready is finished by the next confirmation", async () => {
    const shard = "org:orphan-retry";
    const real = env.EMBER_FILES;
    const data = enc.encode("repaired on retry");
    const final = fileKey(shard, await sha(data));
    await real.put(final, data);
    const { ticket } = await uploadSingle(shard, data, { sha: false });
    const tmp = tmpKey(shard, ticket.storageId);
    // As in the race above (the final object goes after its first HEAD), and the PUT that would write it again fails.
    let armed = true;
    const failing = new Proxy(real, {
      get(t, p) {
        if (p === "head")
          return async (key: string) => {
            const h = await t.head(key);
            if (armed && key === final && h) {
              armed = false;
              await t.delete(key);
            }
            return h;
          };
        if (p === "put")
          return async (key: string, ...rest: unknown[]) => {
            if (key === final) throw new Error("R2 is having a moment");
            return (t.put as (...a: unknown[]) => unknown)(key, ...rest);
          };
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    }) as R2Bucket;
    await expect(confirmUpload(failing, rpc(shard), shard, ticket.storageId, ticket.token)).rejects.toThrow(/having a moment/);
    // The row is ready, its object is not there, and the upload is still in t/.
    expect((await rpc(shard).fileMeta(shard, ticket.storageId))?.state).toBe("ready");
    expect(await real.head(final)).toBeNull();
    expect(await real.head(tmp)).not.toBeNull();
    // The retry does not stop at "already ready": it writes the object from the upload, then drops the upload.
    expect((await confirmUpload(real, rpc(shard), shard, ticket.storageId, ticket.token)).ok).toBe(true);
    expect(await (await real.get(final))?.text()).toBe("repaired on retry");
    expect(await real.head(tmp)).toBeNull();
  });
});
