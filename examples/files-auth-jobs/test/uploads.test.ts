// The whole pipeline on workerd: Better Auth sign-up (Auth Durable Object) → a JWT → `ctx.auth` in functions →
// an upload through the files endpoints (R2 binding, proxy mode as in `ember dev`) → a scheduled job that reads the
// file and writes its metadata → the live query that shows the result. Plus the due index that takes up a stuck upload
// (a job-tied lease, retries, parking, the operator's retry) and the daily cron.
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { EmberError, unsafeRef, type EmberClient } from "@freecorps/ember-client";
import { selfFetch, testClient, watch } from "@freecorps/ember-example-testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../ember/_generated/api";
import { STUCK_AFTER_MS } from "../ember/schema";
import { createAuth } from "../web/src/auth";
import { clock } from "./worker";

const URL_BASE = "http://localhost:8787"; // EMBER_AUTH_URL: the issuer the JWTs are pinned to
const SHARD = "global:main";
const shard = () => env.SHARD.get(env.SHARD.idFromName(SHARD));

let n = 0;
/** A signed-in user: the same auth code the web app runs (web/src/auth.ts) and an `EmberClient` that sends its JWTs. */
async function signUp(name: string) {
  const memory = new Map<string, string>();
  const storage = { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v), removeItem: (k: string) => void memory.delete(k) };
  const auth = createAuth({ baseUrl: URL_BASE, storage, fetch: selfFetch, origin: URL_BASE });
  const email = `${name}-${Date.now()}-${n++}@example.test`.toLowerCase(); // Better Auth normalizes emails
  await auth.signUp({ email, password: "correct horse battery staple", name });
  const client = testClient({ auth: () => auth.fetchToken(), defaultShard: SHARD });
  return { auth, client, user: { email } };
}

const upload = (client: EmberClient, data: string | Uint8Array<ArrayBuffer>, name: string, type: string) =>
  client.files.upload(new Blob([data], { type }), { mutation: api.files.generateUploadUrl, fetch: selfFetch }).then((f) => client.mutation(api.files.save, { storageId: f.storageId as never, name }));

/** The job runs from the shard's alarm; nudge it so the test does not wait for the timer. */
async function until<T>(get: () => Promise<T>, ok: (v: T) => boolean) {
  for (let i = 0; i < 100; i++) {
    const v = await get();
    if (ok(v)) return v;
    await runDurableObjectAlarm(shard());
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("timed out");
}

describe("sign-in and ctx.auth", () => {
  it("signed out, functions see no identity and refuse to upload", async () => {
    const client = testClient({ defaultShard: SHARD });
    expect(await client.query(api.users.me, {})).toBeNull();
    expect(await client.query(api.files.list, {})).toEqual([]);
    await expect(client.mutation(api.files.generateUploadUrl, { contentType: "text/plain", size: 1 })).rejects.toThrow(/Sign in first/);
    client.close();
  });

  it("after sign-up the JWT identifies the user; signing out ends it", async () => {
    const { auth, client, user } = await signUp("Ana");
    expect(await client.query(api.users.me, {})).toMatchObject({ name: "Ana", email: user.email });
    await auth.signOut();
    client.setAuth(() => auth.fetchToken()); // what web/src/ember.ts does on sign-out: re-authenticate the socket
    await expect.poll(() => client.query(api.users.me, {})).toBeNull();
    client.close();
  });
});

describe("upload → scheduled job → reactive result", () => {
  it("processes text and images, fails corrupt files, and keeps each user's uploads private", async () => {
    const ana = await signUp("Ana");
    const bob = await signUp("Bob");
    const list = watch(ana.client, api.files.list, {});
    await expect.poll(() => list.last()?.status).toBe("success");

    const notes = await upload(ana.client, "first line\nsecond line has more words\n", "notes.txt", "text/plain");
    // The document exists at once, still "processing"; the job finishes it and the live query pushes the change.
    expect(list.seen.some((s) => s.value?.[0]?.status === "processing")).toBe(true);
    const done = await until(() => ana.client.query(api.files.list, {}), (rows) => rows[0]?.status === "ready");
    expect(done[0]).toMatchObject({
      _id: notes,
      name: "notes.txt",
      status: "ready",
      meta: { kind: "text", lines: 2, words: 7, preview: "first line\nsecond line has more words" },
    });
    expect(done[0]!.meta!.sha256).toMatch(/^[0-9a-f]{64}$/);
    await expect.poll(() => list.last()?.value?.[0]?.status).toBe("ready");

    // The download URL works (a signed URL on the Worker here; a presigned R2 URL on a deployment with R2 credentials).
    const body = await selfFetch(ana.client.files.url(done[0]!.url!));
    expect(await body.text()).toBe("first line\nsecond line has more words\n");

    const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="), (c) => c.charCodeAt(0));
    await upload(ana.client, png, "dot.png", "image/png");
    await upload(ana.client, "not a png at all, definitely more than 24 bytes", "broken.png", "image/png");
    const all = await until(() => ana.client.query(api.files.list, {}), (rows) => rows.length === 3 && rows.every((r) => r.status !== "processing"));
    const byName = Object.fromEntries(all.map((r) => [r.name, r]));
    expect(byName["dot.png"]).toMatchObject({ status: "ready", meta: { kind: "image", width: 1, height: 1 } });
    expect(byName["broken.png"]).toMatchObject({ status: "failed", error: "Not a valid PNG file" });
    expect(byName["broken.png"]!.meta).toBeUndefined();

    // Privacy: Bob sees nothing of Ana's, and cannot delete her upload.
    expect(await bob.client.query(api.files.list, {})).toEqual([]);
    await expect(bob.client.mutation(api.files.remove, { id: notes })).rejects.toThrow(/No such upload/);
    await ana.client.mutation(api.files.remove, { id: notes });
    await expect.poll(() => list.last()?.value?.length).toBe(2);

    list.stop();
    ana.client.close();
    bob.client.close();
  });

  it("refuses big files, files that were never uploaded, and tickets for strangers", async () => {
    const ana = await signUp("Ana");
    await expect(ana.client.mutation(api.files.generateUploadUrl, { contentType: "text/plain", size: 6 * 1024 * 1024 })).rejects.toThrow(/limited to 5 MiB/);
    const ticket = await ana.client.mutation(api.files.generateUploadUrl, { contentType: "text/plain", size: 3 });
    await expect(ana.client.mutation(api.files.save, { storageId: ticket.storageId as never, name: "never.txt" })).rejects.toThrow(/was not uploaded/);
    const stranger = testClient({ defaultShard: SHARD });
    await expect(stranger.mutation(api.files.save, { storageId: ticket.storageId as never, name: "x" })).rejects.toBeInstanceOf(EmberError);
    stranger.close();
    ana.client.close();
  });
});

describe("multipart round trips", () => {
  it("a small multipart upload: the create call answers the first part URLs, so the client skips `parts`", async () => {
    const ana = await signUp("Ana");
    const trips: string[] = [];
    let created: { asked: boolean; partUrls?: unknown } | undefined;
    const counting = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { op?: string; partNumbers?: unknown }) : null;
      trips.push(body?.op ?? `${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
      const res = await selfFetch(input, init);
      if (body?.op === "create") created = { asked: body.partNumbers !== undefined, ...((await res.clone().json()) as { partUrls?: unknown }) };
      return res;
    }) as typeof fetch;
    const data = "a multipart upload of one part\n";
    const file = await ana.client.files.upload(new Blob([data], { type: "text/plain" }), { mutation: api.files.generateUploadUrl, fetch: counting, multipartThreshold: 1 });
    expect(file).toMatchObject({ state: "ready", size: data.length });
    // A client that asks (`partNumbers` in create, #135) gets `partUrls` and saves the `parts` round trip: 3 storage
    // round trips after the ticket instead of 4. An older client still asks `parts` and gets the old answer.
    if (created?.asked) {
      expect(created.partUrls).toEqual([{ partNumber: 1, url: expect.stringContaining("/api/storage/part?") }]);
      expect(trips).toEqual(["create", "PUT /api/storage/part", "complete"]);
    } else {
      expect(created?.partUrls).toBeUndefined();
      expect(trips).toEqual(["create", "parts", "PUT /api/storage/part", "complete"]);
    }
    ana.client.close();
  });
});

/** Empties the table and restarts the shard: `_creationTime` never goes below a table's newest document, nor backwards in one engine. */
async function startOver(client: EmberClient) {
  await client.mutation(unsafeRef<"mutation">("testing:clearUploads"), {});
  await evictDurableObject(shard());
}

describe("the due index", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clock.skew = 0;
  });
  type Rows = Array<{ _id: string; _creationTime: number; status: string; meta?: unknown; error?: string }>;
  const listed = async (client: EmberClient): Promise<Rows> => await client.query(api.files.list, {});
  const statusOf = async (client: EmberClient, id: string) => (await listed(client)).find((u) => u._id === id)?.status;
  /** `uploads.by_status` in the shard's own counters. */
  const due = async () => (await shard().inspect()).due.find((d) => d.table === "uploads")!;
  /** The processing jobs of an upload, oldest first (finished ones are kept). */
  const jobsOf = (id: string) =>
    runInDurableObject(shard(), (_i, state) => state.storage.sql.exec<{ state: string; attempts: number; scheduled_at: number }>("SELECT state, attempts, scheduled_at FROM _jobs WHERE fn = 'files:process' AND args LIKE ? ORDER BY id", `%${id}%`).toArray());
  const admin = async <T,>(path: string, body?: unknown) => {
    const res = await SELF.fetch(`http://x/api/_ember/${path}`, { method: body ? "POST" : "GET", headers: { authorization: "Bearer admin-secret", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect(res.status).toBe(200);
    return ((await res.json()) as { value: T }).value;
  };
  /** An upload as a lost job leaves it: the bytes in R2, the row `processing` and created `age` ms ago, no job. */
  const stuck = async (client: EmberClient, text: string, age?: number) => (await allStuck(client, text, ["stuck.txt"], age))[0]!;
  /** Several of them, of one commit. */
  async function allStuck(client: EmberClient, text: string, names: string[], age = STUCK_AFTER_MS + 60_000) {
    const { storageId } = await client.files.upload(new Blob([text], { type: "text/plain" }), { mutation: api.files.generateUploadUrl, fetch: selfFetch });
    clock.skew = -age;
    const ids = await client.mutation(unsafeRef<"mutation">("testing:insertStuck"), { storageId, names });
    clock.skew = 0;
    return ids as string[];
  }
  /** Every R2 binding of this isolate, the shard's included. */
  const r2 = Object.getPrototypeOf(env.EMBER_FILES) as R2Bucket;
  // The shard's alarm is the platform's: these tests wait for what it does and never run it themselves.
  const poll = { timeout: 15_000, interval: 20 };

  it("takes up an upload stuck in `processing`, once", async () => {
    const ana = await signUp("Ana");
    await startOver(ana.client);
    const id = await stuck(ana.client, "rescued by its due index");
    await expect.poll(() => statusOf(ana.client, id), poll).toBe("ready");
    expect((await listed(ana.client))[0]).toMatchObject({ _id: id, meta: { kind: "text", lines: 1, words: 5 } });
    expect(await jobsOf(id)).toMatchObject([{ state: "success" }]);
    await expect.poll(due, poll).toMatchObject({ next: null, delivered: 1, leased: 0, retrying: 0, parked: 0 });
    ana.client.close();
  });

  it("gives each of several stuck at once a job and a lease of its own", async () => {
    const ana = await signUp("Ana");
    await startOver(ana.client);
    const ids = await allStuck(ana.client, "one of three", ["a.txt", "b.txt", "c.txt"]);
    await expect.poll(async () => (await listed(ana.client)).map((u) => u.status), poll).toEqual(["ready", "ready", "ready"]);
    for (const id of ids) expect(await jobsOf(id)).toMatchObject([{ state: "success" }]);
    await expect.poll(due, poll).toMatchObject({ next: null, delivered: 3, leased: 0, retrying: 0, leftDue: 0 });
    ana.client.close();
  });

  it("leaves alone an upload whose own job finished in time", async () => {
    const ana = await signUp("Ana");
    await startOver(ana.client);
    const { storageId } = await ana.client.files.upload(new Blob(["in time"], { type: "text/plain" }), { mutation: api.files.generateUploadUrl, fetch: selfFetch });
    // Both are due 2 s from now. The first has its job; the second lost it.
    clock.skew = -(STUCK_AFTER_MS - 2_000);
    const saved = (await ana.client.mutation(api.files.save, { storageId: storageId as never, name: "saved.txt" })) as string;
    await expect.poll(() => statusOf(ana.client, saved), poll).toBe("ready");
    const lost = await stuck(ana.client, "lost", STUCK_AFTER_MS - 2_000);
    await expect.poll(() => statusOf(ana.client, lost), poll).toBe("ready");
    // Its job started when the upload was 5 minutes old, not before.
    const { _creationTime } = (await listed(ana.client)).find((u) => u._id === lost)!;
    expect((await jobsOf(lost))[0]!.scheduled_at).toBeGreaterThanOrEqual(_creationTime + STUCK_AFTER_MS);
    expect([await jobsOf(saved), await jobsOf(lost)]).toMatchObject([[{ state: "success" }], [{ state: "success" }]]);
    await expect.poll(due, poll).toMatchObject({ next: null, delivered: 1, leased: 0 });
    ana.client.close();
  });

  it("does not deliver it again while its job runs", async () => {
    const ana = await signUp("Ana");
    await startOver(ana.client);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const get = r2.get;
    vi.spyOn(r2, "get").mockImplementation(async function (this: R2Bucket, ...a: Parameters<typeof get>) {
      await held;
      return get.apply(this, a);
    } as typeof get);
    const id = await stuck(ana.client, "slow");
    await expect.poll(due, poll).toMatchObject({ leased: 1, next: null });
    await new Promise((r) => setTimeout(r, 500)); // Far past the retry's backoff (20 to 100 ms here).
    expect(await due()).toMatchObject({ leased: 1, delivered: 1 });
    release();
    await expect.poll(() => statusOf(ana.client, id), poll).toBe("ready");
    expect(await jobsOf(id)).toHaveLength(1);
    await expect.poll(due, poll).toMatchObject({ leased: 0, delivered: 1 });
    ana.client.close();
  });

  it("a shard that dies in the middle of the job runs the same job again, under the same lease", async () => {
    const ana = await signUp("Ana");
    await startOver(ana.client);
    const get = vi.spyOn(r2, "get").mockImplementationOnce((() => new Promise(() => {})) as never); // The first read never answers.
    const id = await stuck(ana.client, "survives");
    await expect.poll(() => get.mock.calls.length, poll).toBe(1);
    expect(await due()).toMatchObject({ leased: 1, delivered: 1 });
    await runInDurableObject(shard(), (_i, state) => state.abort("killed by the test")).catch(() => {});
    // The new object (its counters start with it) finds the lease and the job, and delivers nothing.
    await expect.poll(() => due().catch(() => null), poll).toMatchObject({ leased: 1, delivered: 0, next: null });
    expect(await jobsOf(id)).toMatchObject([{ state: "running" }]);
    // A job cut off in the middle is given back after a while (the runtime's `RUNNING_RECOVERY_MS`): that time, now.
    await runInDurableObject(shard(), async (_i, state) => {
      state.storage.sql.exec("UPDATE _jobs SET run_at = ? WHERE state = 'running'", Date.now());
      await state.storage.setAlarm(Date.now());
    });
    await expect.poll(() => statusOf(ana.client, id), poll).toBe("ready");
    await expect.poll(due, poll).toMatchObject({ leased: 0, delivered: 0, next: null });
    expect(await jobsOf(id)).toMatchObject([{ state: "success" }]);
    ana.client.close();
  });

  it("a job that gives up gives the row back; the last attempt parks it, and `due/retry` brings it back", async () => {
    const ana = await signUp("Ana");
    await startOver(ana.client);
    const outage = vi.spyOn(r2, "get").mockRejectedValue(new Error("R2 is down"));
    const id = await stuck(ana.client, "after the outage");
    await expect.poll(due, poll).toMatchObject({ parked: 1, leased: 0, retrying: 0, next: null });
    // Three deliveries (the scheduler's `maxAttempts` in test/worker.ts), each a job that gave up after its own three.
    expect(await jobsOf(id)).toMatchObject([1, 2, 3].map(() => ({ state: "failed", attempts: 3 })));
    expect(await statusOf(ana.client, id)).toBe("processing"); // Not `failed`: nothing is wrong with the file.
    const parked = await admin<{ rows: unknown[] }>(`due/parked?shard=${SHARD}&table=uploads&index=by_status`);
    expect(parked.rows).toMatchObject([{ id, attempts: 3, lastError: "left due after its lease" }]);

    // R2 comes back. A parked row waits for the operator.
    outage.mockRestore();
    await new Promise((r) => setTimeout(r, 500));
    expect(await jobsOf(id)).toHaveLength(3);
    expect(await admin("due/retry", { shard: SHARD, table: "uploads", index: "by_status", ids: [id] })).toEqual({ retried: 1 });
    await expect.poll(() => statusOf(ana.client, id), poll).toBe("ready");
    await expect.poll(due, poll).toMatchObject({ parked: 0, leased: 0, next: null });
    ana.client.close();
  });
});

describe("the cron", () => {
  it("counts the uploads of the whole app once a day", async () => {
    const ana = await signUp("Ana");
    await startOver(ana.client);
    await upload(ana.client, "counted", "counted.txt", "text/plain");
    await until(() => ana.client.query(api.files.list, {}), (rows) => rows[0]?.status === "ready");
    // A tick of the System Durable Object at midnight UTC dispatches `count-uploads` to the shard.
    const system = env.SYSTEM.get(env.SYSTEM.idFromName("system"));
    const tick = await system.tick(Math.floor(Date.now() / 86_400_000) * 86_400_000);
    expect(tick.dispatched.map((d: { name: string }) => d.name)).toContain("count-uploads");
    const totals = () => runInDurableObject(shard(), (_i, state) => state.storage.sql.exec("SELECT * FROM _jobs WHERE fn = 'files:countUploads' AND state = 'success'").toArray().length);
    await until(totals, (n) => n === 1);
    expect(await ana.client.query(unsafeRef<"query">("testing:totals"), {})).toMatchObject([{ day: new Date().toISOString().slice(0, 10), processing: 0, ready: 1, failed: 0 }]);
    ana.client.close();
  });
});
