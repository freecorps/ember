/**
 * #597: one organization's shard that never answers, and how long the others wait for their changes; and at one Auth DO,
 * profile sync's app shard that never answers, whose turn comes first. By the platform's own alarms.
 * What depends on where a time falls between two others is in `slow-targets-clock.test.ts`.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { replicationTargets, Shard } from "../src/index.ts";
import { SOON, turns } from "./helpers.ts";
import { probes, type ReplicaBoxInstance } from "./worker.ts";

const HEALTHY = 10;
const CAP = 15_000;
afterEach(() => {
  probes.replicaHangs.clear();
  probes.replicaSlow.clear();
  probes.replicaHolds.clear();
  probes.replicaCut = 0;
  vi.restoreAllMocks();
});
const until = async (ok: () => boolean) => {
  const t0 = Date.now();
  while (!ok() && Date.now() - t0 < CAP) await new Promise((r) => setTimeout(r, 10));
  return Date.now() - t0;
};
/** The deliveries to an organization's shard, but for those that only tell it a number (#1011). */
const got = (o: string) => probes.replicaDeliveries.filter((d) => d.target === `org:${o}` && !("rows" in d.args && d.args.rows?.every((r) => r.id === ""))).length;
const setup = (sql: SqlStorage, orgs: string[]) => {
  sql.exec(`CREATE TABLE IF NOT EXISTS _ember_replica_journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, model TEXT NOT NULL, row_id NOT NULL, event TEXT NOT NULL, org, user_id, at INTEGER NOT NULL)`);
  sql.exec(`CREATE TABLE organization (id TEXT PRIMARY KEY, name TEXT)`);
  sql.exec(`CREATE TABLE member (id TEXT PRIMARY KEY, organizationId TEXT, role TEXT)`);
  for (const o of orgs) sql.exec(`INSERT INTO organization VALUES (?, ?)`, o, o);
};

it("an organization's shard hangs: the other organizations' changes", async () => {
  const box = env.REPLICA_BOX.get(env.REPLICA_BOX.idFromName(`slow-${crypto.randomUUID()}`)) as unknown as DurableObjectStub & ReplicaBoxInstance;
  const orgs = Array.from({ length: HEALTHY }, (_, i) => `ok${i}`);
  await runInDurableObject(box, (_b, s) => setup(s.storage.sql, [...orgs, "hangs"]));
  probes.replicaDeliveries.length = 0;
  await box.handle("hangs"); // the first turn: every organization's snapshot
  await until(() => [...orgs, "hangs"].every((o) => got(o) > 0));
  await new Promise((r) => setTimeout(r, 300));
  probes.replicaHangs.add("org:hangs");
  await box.handle("hangs");
  await new Promise((r) => setTimeout(r, 300));
  probes.replicaDeliveries.length = 0;
  const waits = await Promise.all(orgs.map(async (o) => (await box.handle(o), until(() => got(o) > 0))));
  expect(Math.max(...waits), `the others waited ${waits.join(", ")} ms (${CAP}: not served)`).toBeLessThan(3_000);
}, 60_000);

it("one Auth DO, profile sync's app shard hangs: an organization's change", async () => {
  const box = env.N1_LEFTOVER.get(env.N1_LEFTOVER.idFromName(`slow-${crypto.randomUUID()}`));
  const real = Shard.prototype.mutation;
  vi.spyOn(Shard.prototype, "mutation").mockImplementation(function (this: Shard, ...a: Parameters<Shard["mutation"]>) {
    return a[0] === "org:slow-profile" ? new Promise(() => {}) : real.apply(this, a);
  });
  await runInDurableObject(box, (_b, s) => setup(s.storage.sql, ["ok"]));
  probes.replicaDeliveries.length = 0;
  await box.change("create", { id: "u1", email: "u1@example.test", org: "slow-profile" });
  await new Promise((r) => setTimeout(r, 300));
  probes.replicaDeliveries.length = 0;
  await runInDurableObject(box, (_b, s) => {
    s.storage.sql.exec(`INSERT INTO _ember_replica_journal (model, row_id, event, org, at) VALUES ('organization', 'ok', 'upsert', 'ok', 0)`);
    return s.storage.setAlarm(Date.now());
  });
  const wait = await until(() => probes.replicaDeliveries.some((d) => d.target === "org:ok"));
  expect(wait, `it waited ${wait} ms (${CAP}: not served)`).toBeLessThan(3_000);
}, 60_000);

it("a target that takes 3 s is served, though its call is cut when the alarm returns; the others are not held by it", async () => {
  const box = env.REPLICA_BOX.get(env.REPLICA_BOX.idFromName(`slow-${crypto.randomUUID()}`)) as unknown as DurableObjectStub & ReplicaBoxInstance;
  await runInDurableObject(box, (_b, s) => setup(s.storage.sql, ["ok", "slow"]));
  probes.replicaDeliveries.length = 0;
  await box.handle("slow");
  await until(() => got("ok") > 0 && got("slow") > 0);
  await new Promise((r) => setTimeout(r, 300));
  probes.replicaDeliveries.length = probes.replicaCalls.length = 0;
  const calls = () => probes.replicaCalls.filter((t) => t === "org:slow").length;
  // Alone: the alarm stays open for it.
  probes.replicaSlow.set("org:slow", 3_000);
  await box.handle("slow");
  await until(() => got("slow") > 0);
  // By its first call.
  expect([got("slow"), calls(), probes.replicaCut]).toEqual([1, 1, 0]);
  // Not alone: a change of another organization ends that alarm, so its call is cut; once nothing else is due it is served.
  let answer = () => {};
  probes.replicaHolds.set("org:slow", new Promise((r) => (answer = r)));
  await box.handle("slow");
  await until(() => calls() === 2);
  await new Promise((r) => setTimeout(r, 1_500));
  const clock = turns();
  await box.handle("ok");
  await until(() => got("ok") > 0);
  clock.stop();
  // The slow one had not answered yet, and the other did not wait for it to be given up, 4 s after it was called.
  expect([got("ok"), got("slow")]).toEqual([1, 1]);
  expect(clock.n).toBeLessThan(20);
  probes.replicaHolds.clear();
  answer();
  await until(() => got("slow") > 1);
  expect([got("slow"), probes.replicaCut]).toEqual([2, 1]);
  await vi.waitFor(() => runInDurableObject(box, (_b, s) => expect(replicationTargets(s.storage.sql, { target: "org:slow" })[0]).toMatchObject({ pending: 0, attempts: 0, dead: 0 })), SOON);
}, 60_000);

it("profile sync: a turn takes one second of its rows, though each answers in time: an organization's change waits no longer", async () => {
  const box = env.N1_LEFTOVER.get(env.N1_LEFTOVER.idFromName(`slow-${crypto.randomUUID()}`));
  const real = Shard.prototype.mutation;
  let rows = 0;
  let before: number | undefined; // rows sent when the organization's change went
  const push = Array.prototype.push;
  vi.spyOn(probes.replicaDeliveries, "push").mockImplementation(function (this: typeof probes.replicaDeliveries, ...d) {
    if (d.some((x) => x.target === "org:ok")) before ??= rows;
    return push.apply(this, d);
  });
  vi.spyOn(Shard.prototype, "mutation").mockImplementation(async function (this: Shard, ...a: Parameters<Shard["mutation"]>) {
    if (a[0] !== "org:slow-rows") return real.apply(this, a);
    await new Promise((r) => setTimeout(r, 400));
    rows++;
    return real.apply(this, a);
  });
  await runInDurableObject(box, async (b, s) => {
    setup(s.storage.sql, ["ok"]);
    for (let i = 0; i < 12; i++) await b.change("create", { id: crypto.randomUUID(), org: "slow-rows" });
    probes.replicaDeliveries.length = 0;
    s.storage.sql.exec(`INSERT INTO _ember_replica_journal (model, row_id, event, org, at) VALUES ('organization', 'ok', 'upsert', 'ok', 0)`);
  });
  await until(() => before !== undefined);
  expect(before).toBeLessThanOrEqual(4);
}, 20_000);
