// A restored shard asks the sources of its copies (`cfg.replicas`: Better Auth's rows, `auth:*`) for their rows again. The copies
// are the bookmark's, and the source believes that the shard has all it sent. No PITR here, so a restore is simulated as in
// restore.test.ts. With real Auth objects, at N = 1 and 4: packages/auth/test/plugins/auth-restore.test.ts.
import { evictDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { readReplicaStatus } from "@freecorps/ember-server";
import { setEmberConfig, type EmberConfig } from "../src/config.ts";
import { handleRestoreRequest, type RestoreFinishInfo, type RestoreRpc } from "../src/restore.ts";
import { copies1, deploy, fillCopies, fresh, inside, mutate, v1 } from "./cut-turns.ts";
import { shardStub } from "./helpers.ts";
import { config } from "./worker.ts";

const until = <T>(f: () => T | Promise<T>) => expect.poll(f, { timeout: 10_000 });
const asked: Array<string | null> = [];
/** What the source does when it is asked. */
let answer: (target: string) => Promise<{ ok: true; targets: number } | { ok: false; error: string }>;
const source = { replicaResync: (t: string | null) => (asked.push(t), answer(t!)), replicaStatus: async () => null };
const withCopies: EmberConfig = { ...copies1, replicas: { ...copies1.replicas!, sources: { auth: () => source } } };

beforeEach(() => {
  asked.length = 0;
  answer = async () => ({ ok: true, targets: 1 });
  deploy(withCopies);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => void vi.restoreAllMocks());
afterAll(() => setEmberConfig(config));

const stateOf = (shard: string, of = "auth") => inside(shard, (_i, s) => readReplicaStatus((q, ...p) => s.storage.sql.exec(q, ...(p as string[])).toArray(), of).state);
const owed = (shard: string) => inside(shard, (_i, s) => s.storage.sql.exec("SELECT 1 AS x FROM _ember_rt_meta WHERE k = 'replica_copies_owed'").toArray().length > 0);
const copiesOf = (shard: string) => shardStub(shard).restoreCopies(shard);
/** The source's rows arrive. */
const arrive = (shard: string) => inside(shard, (i) => fillCopies(i, shard, "admin", 9));

/** A shard whose copies the source filled, restarted by a restore: `finish` is what the Worker, or the System object, calls. */
async function restored(name: string, copies = true) {
  const shard = fresh(name);
  expect(await inside(shard, (i) => mutate(i, shard, "t:add", { room: "a", n: 1 }))).toMatchObject({ ok: true });
  if (copies) await inside(shard, (i) => fillCopies(i, shard, "owner", 1));
  const [row] = await shardStub(shard).bookmarks(shard);
  await inside(shard, (_i, s) => void ((s.storage as unknown as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => "00000000-00000001-00000002-0123456789abcdef"));
  const p = await shardStub(shard).restorePrepare(shard, row!.bookmark, "copies");
  await inside(shard, (_i, s) => void s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'restore_pending'"));
  await evictDurableObject(shardStub(shard));
  const info: RestoreFinishInfo = { nonce: p.nonce, instance: p.instance, rows: p.rows, undo: p.undo, bookmark: row!.bookmark, label: "copies" };
  return { shard, finish: () => shardStub(shard).restoreFinish(shard, info) };
}

it("asks once, is not called complete before the rows come, and asks no more in later starts", async () => {
  const { shard, finish } = await restored("once");
  expect([asked, await stateOf(shard)]).toEqual([[], "ready"]);
  await finish();
  await until(() => asked).toEqual([shard]);
  // The `.replicated()` tables of global:main keep their mark, which says from where to catch up.
  expect([await stateOf(shard), await stateOf(shard, "global:main")]).toEqual(["pending", "ready"]);
  const waiting = copiesOf(shard);
  await arrive(shard);
  expect(await waiting).toBe("fresh");
  // The Worker and the System object may both finish it.
  await finish();
  await evictDurableObject(shardStub(shard));
  expect([await copiesOf(shard), await owed(shard), asked]).toEqual(["fresh", false, [shard]]);
});

it("stopped between the restore's end and the asking: the next start asks", async () => {
  const { shard, finish } = await restored("crash");
  await inside(shard, (i) => void ((i as unknown as { askForCopies: () => Promise<void> }).askForCopies = async () => {}));
  await finish();
  expect([asked, await owed(shard)]).toEqual([[], true]);
  await evictDurableObject(shardStub(shard));
  await shardStub(shard).status(shard);
  await until(() => asked).toEqual([shard]);
  await until(() => owed(shard)).toBe(false);
});

it("a source that is down holds nothing: the restore ends, says so, and the hour and the next start ask again", async () => {
  answer = () => Promise.reject(new Error("injected: down"));
  const { shard, finish } = await restored("down");
  await finish();
  expect(await copiesOf(shard)).toBe("waiting");
  expect(asked).toEqual([shard]);
  await inside(shard, async (i, s) => {
    s.storage.sql.exec("UPDATE _ember_rt_meta SET v = '1' WHERE k = 'next_maint'");
    await i.alarm();
  });
  expect([asked.length, await owed(shard)]).toEqual([2, true]);
  answer = async () => ({ ok: true, targets: 1 });
  await evictDurableObject(shardStub(shard));
  await shardStub(shard).status(shard);
  await until(() => owed(shard)).toBe(false);
  expect(asked).toHaveLength(3);
});

it("a source that never answers is given up after its time, and asked again", async () => {
  answer = () => new Promise(() => {});
  const { shard, finish } = await restored("silent");
  await finish();
  expect(await copiesOf(shard)).toBe("waiting");
  await expect.poll(() => vi.mocked(console.error).mock.calls.some((c) => /could not ask its replica sources/.test(String(c[0]))), { timeout: 30_000 }).toBe(true);
  answer = async () => ({ ok: true, targets: 1 });
  await inside(shard, async (i, s) => {
    s.storage.sql.exec("UPDATE _ember_rt_meta SET v = '1' WHERE k = 'next_maint'");
    await i.alarm();
  });
  expect([asked, await owed(shard)]).toEqual([[shard, shard], false]);
}, 60_000);

it("owed from before the bookmark and asked at the start: the restore's end asks again, whatever that one answers later", async () => {
  const { shard, finish } = await restored("earlier");
  await inside(shard, (_i, s) => void s.storage.sql.exec("INSERT INTO _ember_rt_meta (k, v) VALUES ('replica_copies_owed', '1')"));
  let [first, released] = [true, false];
  answer = async () => {
    if (first) {
      first = false;
      await until(() => released).toBe(true);
    }
    return { ok: true, targets: 1 };
  };
  await evictDurableObject(shardStub(shard));
  await shardStub(shard).status(shard);
  await until(() => asked).toEqual([shard]);
  await finish();
  released = true;
  await until(() => asked).toEqual([shard, shard]);
  await until(() => owed(shard)).toBe(false);
});

it("asks nobody in an app without such copies, or for a shard of another kind", async () => {
  deploy(v1);
  const none = await restored("none", false);
  await none.finish();
  expect([await copiesOf(none.shard), await owed(none.shard)]).toEqual([null, false]);
  const tables = copies1.replicas!.tables.map((t) => ({ ...t, shardKind: "org" }));
  deploy({ ...withCopies, schema: v1.schema, replicas: { tables, sources: { auth: () => source } } });
  const other = await restored("other", false);
  await other.finish();
  expect([await copiesOf(other.shard), await owed(other.shard), asked]).toEqual([null, false, []]);
});

it.each([
  ["fresh", async () => "fresh", { copies: "fresh" }],
  ["not come yet", async () => "waiting", { copies: "waiting" }],
  ["not known", async () => Promise.reject(new Error("injected: the object restarted")), { copies: "waiting" }],
  ["of a shard of an older version", async () => Promise.reject(new TypeError('The RPC receiver does not implement the method "restoreCopies".')), {}],
  ["of a shard that has none", async () => null, {}],
])("the endpoint's answer: copies %s", async (_what, restoreCopies, more) => {
  const [bookmark, undo] = ["00000001-00000001-00005119-0123456789abcdef", "00000001-00000002-00005119-0123456789abcdef"];
  const stub = {
    restorePrepare: async () => ({ nonce: "n", instance: "i", rows: [], undo }),
    restoreAbort: async () => {},
    restoreFinish: async () => ({ version: 1, epoch: "e", schemaVersion: null }),
    restoreCopies,
  };
  const url = new URL("http://ember/api/_ember/restore");
  const res = await handleRestoreRequest(new Request(url, { method: "POST", body: JSON.stringify({ shard: "org:a", bookmark }) }), url, () => stub as unknown as RestoreRpc, async () => null);
  expect([res!.status, await res!.json()]).toEqual([200, { ok: true, shard: "org:a", restoredTo: bookmark, undo, version: 1, epoch: "e", schemaVersion: null, ...more }]);
});
