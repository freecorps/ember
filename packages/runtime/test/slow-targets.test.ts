/**
 * #597: one organization's shard that never answers, and how long the others wait for their changes; and at one Auth DO,
 * profile sync's app shard that never answers, whose turn comes first. By the platform's own alarms.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vitest";
import { Shard } from "../src/index.ts";
import { probes, type ReplicaBoxInstance } from "./worker.ts";

const HEALTHY = 10;
const CAP = 15_000;
afterEach(() => {
  probes.replicaHangs.clear();
  vi.restoreAllMocks();
});
const until = async (ok: () => boolean) => {
  const t0 = Date.now();
  while (!ok() && Date.now() - t0 < CAP) await new Promise((r) => setTimeout(r, 10));
  return Date.now() - t0;
};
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
  const got = (o: string) => probes.replicaDeliveries.filter((d) => d.target === `org:${o}`).length;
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
