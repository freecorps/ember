// The bucketed catalog's losses as the runtime serves them (#218 slice 5a′, docs/design/catalog.md §4.4, §6.2, §15
// rows 27 and 36), under the test flag (the `catalog` project): `POST /shards/losses { record | ack }` mirrored into
// the directory root (the registry's numbers merged by number and cause; the root's own allocation only without
// `EMBER_REGISTRY`; the root's compare-and-set ack without it), `GET /shards` answering 503 `directory_lossy` while a
// loss is unacknowledged unless `lossy=ok`, which marks the page, `GET /shards/migration`'s `losses`, and a `global`
// environment reaching none of it (no layout secret: the root is never asked; a root without a layout refuses every
// loss). The build that ships is test/directory-shipped.test.ts.
import { createExecutionContext, env, runInDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bucketOf, defineSchema, defineShard, DIR_PROTOCOL, v, type DirLayoutRecord } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { dirTest, type DirLossesArgs, type DirRoot } from "../src/directory.ts";
import { createEmberWorker } from "../src/index.ts";
import type { Shard } from "../src/shard.ts";
import { appWithoutScreens } from "./components-app.ts";
import { alarmUntil } from "./helpers.ts";
import { config } from "./worker.ts";

const N = 32;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "inc-losses" };
const SECRET = `buckets:${N}:${REC.incarnation}`;
const L = { p: DIR_PROTOCOL, n: N, incarnation: REC.incarnation };

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const root = () => byName("_dir:root");
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`http://ember${path}`, { ...init, headers: { authorization: "Bearer admin-secret" } });
const losses = (body: unknown) => call("/api/_ember/shards/losses", { method: "POST", body: JSON.stringify(body) });
const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as Record<string, unknown> & { error?: { code: string } } });
const migration = async () => (await (await call("/api/_ember/shards/migration")).json()) as { losses: unknown; layout: string };

const FLIP = { cause: `flip:${REC.incarnation}`, kind: "legacy", scope: "all" };

// The base test app has no shard kind, so its kind-by-kind listing reads no page: an app with one (`org`) exercises the
// per-kind page's own refusal (review A on #365, M2). Its Worker serves only the admin endpoint here; the DOs keep the
// base config (restored after the file, as catalog-replica-targets.test.ts does).
const { crons: _noCrons, triggers: _noTriggers, ...base } = config;
let kindsWorker: ReturnType<typeof createEmberWorker> | null = null;
const viaKinds = async (path: string) => {
  kindsWorker ??= createEmberWorker({ ...base, app: appWithoutScreens, schema: defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {} }), functions: {} });
  const ctx = createExecutionContext();
  const res = await kindsWorker.fetch(new Request(`http://ember${path}`, { headers: { authorization: "Bearer admin-secret" } }), env as never, ctx);
  await waitOnExecutionContext(ctx);
  return res;
};
afterAll(() => {
  if (kindsWorker) setEmberConfig(config);
});

describe("a global environment (no layout adopted)", () => {
  it("records no loss, and its listing never asks the root", async () => {
    // No layout secret: GET /shards reads global:main's legacy table; the root is never created (Y1).
    expect((await call("/api/_ember/shards?kinds=all&lossy=ok")).status).toBe(200);
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "none" });
    // A loss sent to it: refused before anything is written (the root stays "none").
    expect(await json(await losses({ record: { loss: 1, ...FLIP } }))).toMatchObject({ status: 409, body: { error: { code: "not_adopted" } } });
    expect(await json(await losses({ ack: { loss: 1 } }))).toMatchObject({ status: 409, body: { error: { code: "not_adopted" } } });
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "none" });
    expect((await migration()).losses).toBeNull();
    // `lossy` takes only `ok`.
    expect((await call("/api/_ember/shards?kinds=all&lossy=yes")).status).toBe(400);
  });
});

describe("a bucketed environment", () => {
  const shard = `org:loss-${crypto.randomUUID().slice(0, 8)}`;
  beforeAll(async () => {
    expect(await root().adopt({ record: REC })).toMatchObject({ ok: true });
    dirTest.layout = SECRET;
    const b = bucketOf(shard, N);
    expect(await byName(`_dir:${b}`).dirImport({ ...L, b, rows: [{ shard, registeredAt: 7 }] })).toMatchObject({ ok: true });
  });
  afterAll(() => {
    delete dirTest.layout;
  });

  it("lists normally without a loss, and holds no loss table", async () => {
    expect(await json(await call("/api/_ember/shards?kinds=all"))).toEqual({ status: 200, body: { ok: true, shards: [{ shard, kind: "org", key: shard.slice(4), registeredAt: 7 }], next: null } });
    expect((await migration()).losses).toBeNull();
    const tables = await runInDurableObject(root(), (_i: Shard, s) => s.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = '_ember_dir_losses'").toArray());
    expect(tables).toEqual([]);
  });

  it("refuses malformed records and acks", async () => {
    for (const body of [
      { record: { loss: 1, ...FLIP, kind: "bump" } },
      { record: { loss: 1, ...FLIP, gen: 2 } },
      { record: { loss: 1, cause: "bump:2", kind: "bump", scope: "all" } },
      { record: { loss: 1, cause: "bump:2", kind: "bump", scope: "3,1", gen: 2 } },
      { record: { loss: 1, cause: "bump:2", kind: "bump", scope: `${N}`, gen: 2 } },
      { record: { loss: 0, ...FLIP } },
      { record: { loss: 1, cause: "restore:x", kind: "legacy", scope: "all" } },
      { ack: { loss: 0 } },
      { ack: { loss: 1, fast: "yes" } },
      { record: { loss: 1, ...FLIP }, ack: { loss: 1 } },
      [],
    ]) {
      expect(await json(await losses(body)), JSON.stringify(body)).toMatchObject({ status: 400, body: { error: { code: "bad_request" } } });
    }
    expect((await call("/api/_ember/shards/losses")).status).toBe(405);
  });

  it("with EMBER_REGISTRY bound, never allocates a loss number itself (F8)", async () => {
    expect(await json(await losses({ record: FLIP }))).toMatchObject({ status: 409, body: { error: { code: "registry_allocates" } } });
    expect((await migration()).losses).toBeNull();
  });

  it("a registry loss makes the listing lossy: 503 directory_lossy unless lossy=ok, which marks the page", async () => {
    expect(await json(await losses({ record: { loss: 1, ...FLIP, at: 1_000 } }))).toEqual({ status: 200, body: { ok: true, loss: 1, since: 1, acked: 0 } });
    // Re-sent (a crashed CLI's retry): the same answer, nothing allocated twice.
    expect(await json(await losses({ record: { loss: 1, ...FLIP, at: 1_000 } }))).toEqual({ status: 200, body: { ok: true, loss: 1, since: 1, acked: 0 } });
    // Both modes: `kinds=all`, and kind by kind (this app's schema has no app kind: the root is still asked once).
    for (const path of ["/api/_ember/shards?kinds=all", "/api/_ember/shards"]) {
      expect(await json(await call(path)), path).toMatchObject({ status: 503, body: { ok: false, error: { code: "directory_lossy" } } });
    }
    expect(await json(await call("/api/_ember/shards?kinds=all&lossy=ok"))).toEqual({ status: 200, body: { ok: true, shards: [{ shard, kind: "org", key: shard.slice(4), registeredAt: 7 }], next: null, lossy: true } });
    expect(await json(await call("/api/_ember/shards?lossy=ok"))).toEqual({ status: 200, body: { ok: true, shards: [], next: null, lossy: true } });
    // An app with a shard kind: the page of kind `org` is lossy, so 503 without `lossy=ok`, and the page marked with it.
    for (const path of ["/api/_ember/shards", "/api/_ember/shards?kind=org", "/api/_ember/shards?limit=1"]) {
      expect(await json(await viaKinds(path)), path).toMatchObject({ status: 503, body: { ok: false, error: { code: "directory_lossy" } } });
    }
    const page = { ok: true, shards: [{ shard, kind: "org", key: shard.slice(4), registeredAt: 7 }], next: null, lossy: true };
    expect(await json(await viaKinds("/api/_ember/shards?lossy=ok"))).toEqual({ status: 200, body: page });
    expect(await json(await viaKinds("/api/_ember/shards?kind=org&lossy=ok"))).toEqual({ status: 200, body: page });
    expect((await migration()).losses).toEqual({ since: 1, acked: 0, rows: [{ loss: 1, cause: FLIP.cause, kind: "legacy", scope: "all", gen: null, at: 1_000, deployedAt: null, ackFast: false }] });
  });

  it("refuses a second allocator's numbers (one number per cause, one cause per number)", async () => {
    expect(await json(await losses({ record: { loss: 2, ...FLIP } }))).toMatchObject({ status: 409, body: { error: { code: "loss_conflict" } } });
    expect(await json(await losses({ record: { loss: 1, cause: "bump:1", kind: "bump", scope: "all", gen: 1 } }))).toMatchObject({ status: 409, body: { error: { code: "loss_conflict" } } });
    expect(((await migration()).losses as { since: number }).since).toBe(1);
  });

  it("ctx.shards' occupancy read carries no loss facts; only the admin reader asks for them", async () => {
    expect(await root().dirOccupancy({ p: DIR_PROTOCOL, record: REC, ns: "shards" })).not.toHaveProperty("lossy");
    expect(await root().dirOccupancy({ p: DIR_PROTOCOL, record: REC, ns: "shards", losses: true })).toMatchObject({ ok: true, lossy: true });
  });

  it("the registry's ack (re-sent with its stored ack_fast) clears it; counters never move back", async () => {
    expect(await json(await losses({ ack: { loss: 1, fast: false } }))).toEqual({ status: 200, body: { ok: true, since: 1, acked: 1 } });
    expect(await json(await call("/api/_ember/shards?kinds=all"))).toMatchObject({ status: 200, body: { ok: true, next: null } });
    expect((await json(await call("/api/_ember/shards?kinds=all&lossy=ok"))).body).not.toHaveProperty("lossy");
    // (A shard that has not booted since may still have no row, so who asks about one name is told that there was a loss, #1156.)
    const occ = await root().dirOccupancy({ p: DIR_PROTOCOL, record: REC, ns: "shards", losses: true });
    expect([occ, "lossy" in occ]).toMatchObject([{ ok: true, lost: true }, false]);
    // A newer registry loss, then its ack re-sent before its record reached the root: merged by maximum (no row needed).
    expect(await json(await losses({ ack: { loss: 3, fast: true } }))).toEqual({ status: 200, body: { ok: true, since: 3, acked: 3 } });
    // An older ack re-sent later changes nothing.
    expect(await json(await losses({ ack: { loss: 1 } }))).toEqual({ status: 200, body: { ok: true, since: 3, acked: 3 } });
    expect(await json(await losses({ record: { loss: 2, cause: "bump:1", kind: "bump", scope: "0,5", gen: 1, at: 2_000, deployedAt: 2_500 } }))).toEqual({ status: 200, body: { ok: true, loss: 2, since: 3, acked: 3 } });
    // Loss 3's record arriving after its fast ack: the stored flag lands on the row (BB5, Mira on #365).
    expect(await json(await losses({ record: { loss: 3, cause: "root-reset:r1", kind: "bump", scope: "all", gen: 1, at: 3_000 } }))).toEqual({ status: 200, body: { ok: true, loss: 3, since: 3, acked: 3 } });
    // `rebuilt` (slice 6a′): the bump's occupancy rebuild runs from the root's alarm, driven here (review A m4); it may
    // also have run on its own already, so the alarm runs until it reports the rebuild done (one invocation covers
    // buckets 0 and 5), and the value is then exactly true.
    const rebuilt = async () => ((await migration()).losses as { rows: Array<{ loss: number; rebuilt?: boolean }> }).rows.find((r) => r.loss === 2)?.rebuilt;
    await alarmUntil(root(), async () => (await rebuilt()) === true, 5);
    expect((await migration()).losses).toEqual({
      since: 3,
      acked: 3,
      rows: [
        { loss: 3, cause: "root-reset:r1", kind: "bump", scope: "all", gen: 1, at: 3_000, deployedAt: null, ackFast: true },
        { loss: 2, cause: "bump:1", kind: "bump", scope: "0,5", gen: 1, at: 2_000, deployedAt: 2_500, ackFast: false, rebuilt: true },
        { loss: 1, cause: FLIP.cause, kind: "legacy", scope: "all", gen: null, at: 1_000, deployedAt: null, ackFast: false },
      ],
    });
    // The stored flag lands on its row when the ack and the row meet: loss 4 recorded, acked fast.
    expect(await json(await losses({ record: { loss: 4, cause: "root-reset:r2", kind: "bump", scope: "all", gen: 1 } }))).toMatchObject({ status: 200, body: { loss: 4, since: 4, acked: 3 } });
    expect((await json(await call("/api/_ember/shards?kinds=all"))).status).toBe(503);
    expect(await json(await losses({ ack: { loss: 4, fast: true } }))).toEqual({ status: 200, body: { ok: true, since: 4, acked: 4 } });
    expect(((await migration()).losses as { rows: Array<{ loss: number; ackFast: boolean }> }).rows[0]).toMatchObject({ loss: 4, ackFast: true });
  });
});

describe("a root without EMBER_REGISTRY (an embedded runtime): the root is the allocator", () => {
  // A root of its own (its own name's DO), driven directly: the Worker's env binds a registry.
  const stub = () => byName("_dir:root");
  const run = <T>(f: (d: DirRoot) => T) => runInDurableObject(stub(), (i: Shard) => f((i as unknown as { dir: DirRoot }).dir));
  const rec = (cause: string): DirLossesArgs => ({ record: { cause, kind: "bump", scope: "all", gen: 0 } });

  it("allocates above both counters, once per cause, and acks only by compare-and-set", async () => {
    const start = await run((d) => d.losses({ ack: { loss: 1 } }, true));
    expect(start).toMatchObject({ ok: true });
    const base = (start as { since: number }).since;
    const first = await run((d) => d.losses(rec("root-reset:a1"), false));
    expect(first).toEqual({ ok: true, loss: base + 1, since: base + 1, acked: base });
    expect(await run((d) => d.losses(rec("root-reset:a1"), false))).toEqual({ ok: true, loss: base + 1, since: base + 1, acked: base });
    expect(await run((d) => d.losses(rec("root-reset-evidence:a1"), false))).toEqual({ ok: true, loss: base + 2, since: base + 2, acked: base });
    // An ack of the older loss races the newer one: refused, naming it.
    expect(await run((d) => d.losses({ ack: { loss: base + 1 } }, false))).toMatchObject({ ok: false, reason: "loss_newer", message: `loss ${base + 2} exists; acknowledge that one` });
    expect(await run((d) => d.losses({ ack: { loss: base + 3 } }, false))).toMatchObject({ ok: false, reason: "loss_newer" });
    expect(await run((d) => d.losses({ ack: { loss: base + 2 } }, false))).toEqual({ ok: true, since: base + 2, acked: base + 2 });
    // Idempotent once acknowledged.
    expect(await run((d) => d.losses({ ack: { loss: base + 2 } }, false))).toEqual({ ok: true, since: base + 2, acked: base + 2 });
  });
});
