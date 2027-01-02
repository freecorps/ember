// #225. Local SQL prototype for an independently initialized rollout record.
// No command, registry migration or production issuer uses these statements.
import { expect, it } from "vitest";
import { advanceCatalogIssue, catalogIssueTarget, type CatalogIssue, type CatalogScope } from "@freecorps/ember-server";
import { confirmRecreation, forgetEnvironment, instanceHash, reserveInstance } from "../src/directory-instance.ts";
import { allocateLoss } from "../src/directory-losses.ts";
import { DirectoryLock, type RegistryExec } from "../src/directory-registry.ts";
import { D1Registry } from "../src/registry.ts";
import { fakeAccount } from "./fake-account.ts";

const project = "notes", env = "test", worker = "ember-notes-test", incarnation = "first";
const schema = "a".repeat(64), kind = "org", bucket = 3;
const storage = "00000000-0000-4000-8000-000000000001";
const replacement = "00000000-0000-4000-8000-000000000002";
const key = [project, env, kind, bucket];

// Use the same predicate for the decision, the committed read and the receipt.
// The registry can contain a loss row before its counter moves (#218).
const eligible = `project = ? AND env = ? AND kind = ? AND bucket = ? AND environment = ? AND
  EXISTS (SELECT 1 FROM environments e
    WHERE e.project = range_issue.project AND e.env = range_issue.env AND e.dir_op = ?
      AND e.worker = ? AND e.instance_id = ? AND e.shard_ns_id = ? AND e.root_do_id = ?
      AND e.version_id = range_issue.version AND e.schema_version = ?
      AND e.dir_layout = 'buckets' AND e.dir_buckets = 32 AND e.dir_incarnation = ?
      AND e.dir_gen = 0 AND e.dir_gen_map IS NULL AND e.dir_migrate IS NULL
      AND e.dir_loss_since = 0 AND e.dir_loss_acked = 0
      AND NOT EXISTS (SELECT 1 FROM dir_losses l WHERE l.project = e.project AND l.env = e.env
        AND l.incarnation = e.dir_incarnation))`;

const identity = (id: string) => JSON.stringify([project, env, instanceHash(id), "namespace", "root"]);

function proposal(instance: string, storage: string) {
  const environment = identity(instance);
  const deployment = { environment, layout: "buckets", n: 32, incarnation, bucket, kind, schema } as const;
  const open: CatalogIssue = { deployment, phase: "open", target: null };
  const scope: CatalogScope = { ...deployment, storage };
  const proof = { inventory: scope, writersExcluded: true };
  const pin = advanceCatalogIssue(open, proof, { kind: "prepared", scope })!;
  const receipt = advanceCatalogIssue(pin, proof, { kind: "enabled", scope })!;
  return { environment, scope, proof, open, pin, receipt };
}

async function fixture() {
  const cf = fakeAccount();
  const registry = await D1Registry.open(cf.client);
  const exec: RegistryExec = registry.exec.bind(registry);
  await registry.claim({ project, env, worker, fingerprint: "test" });
  const instance = await reserveInstance(exec, project, env, { fresh: false });
  async function configure() {
    await exec(`UPDATE environments SET dir_layout = 'buckets', dir_buckets = 32, dir_incarnation = ?,
      root_do_id = 'root', shard_ns_id = 'namespace', version_id = 'v1', schema_version = ?
      WHERE project = ? AND env = ?`, incarnation, schema, project, env);
  }
  await configure();
  const lock = await DirectoryLock.acquire(exec, project, env, "range-test");
  const original = proposal(instance, storage);
  const { environment, open } = original;
  await exec(`CREATE TABLE range_issue (project TEXT NOT NULL, env TEXT NOT NULL, kind TEXT NOT NULL,
    bucket INTEGER NOT NULL, environment TEXT NOT NULL, version TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY (project, env, kind, bucket)) STRICT`);
  await exec("INSERT INTO range_issue VALUES (?, ?, ?, ?, ?, 'v1', ?)", ...key, environment, JSON.stringify(open));

  const args = (holder: string, id: string) => [...key, identity(id), holder, worker, id, "namespace", "root", schema, incarnation];
  async function read(holder = lock.holder, id = instance): Promise<CatalogIssue | null> {
    const [row] = await exec("SELECT record FROM range_issue WHERE " + eligible, ...args(holder, id));
    return row ? JSON.parse(String(row.record)) : null;
  }
  // The contender may be suspended between computing its decision and this CAS.
  async function write(before: CatalogIssue, after: CatalogIssue, holder = lock.holder, id = instance) {
    const rows = await exec("UPDATE range_issue SET record = ? WHERE record = ? AND " + eligible + " RETURNING 1 AS won",
      JSON.stringify(after), JSON.stringify(before), ...args(holder, id));
    return rows.length === 1;
  }
  return { exec, instance, configure, lock, ...original, read, write };
}

it("commits one competing decision in either order and recovers a lost decision and receipt", async () => {
  for (const reverse of [false, true]) {
    const original = await fixture();
    const { read, write, instance } = original;
    const rival = proposal(instance, replacement);
    const winner = reverse ? rival : original, loser = reverse ? original : rival;
    const { scope: inventory, proof } = winner;
    const a = (await read())!, b = (await read())!;
    expect(a).toEqual(winner.open);
    expect(b).toEqual(loser.open);
    expect(catalogIssueTarget(winner.pin, proof)).toEqual(inventory);
    expect(catalogIssueTarget(loser.pin, loser.proof)).toEqual(loser.scope);
    expect(catalogIssueTarget(a, proof)).toBeNull();
    await write(a, winner.pin); // response lost
    expect(await write(b, loser.pin)).toBe(false);
    expect(await write(a, winner.pin)).toBe(false);
    const saved = await read();
    expect(saved).toEqual(winner.pin);
    expect(catalogIssueTarget(saved, proof)).toEqual(inventory);
    expect(catalogIssueTarget(saved, loser.proof)).toBeNull();
    const ack = { kind: "enabled", scope: inventory } as const;
    const confirmed = advanceCatalogIssue(saved, proof, ack)!;
    await write(saved!, confirmed); // response lost
    expect(await write(saved!, confirmed)).toBe(false);
    const done = await read();
    expect(done).toEqual(confirmed);
    expect(advanceCatalogIssue(done, proof, ack)).toBe(done);
    expect(catalogIssueTarget(done, proof)).toBeNull();
  }
});

it("refuses an old holder and lets the new one resume the saved pin", async () => {
  const { exec, read, write, open, pin, receipt } = await fixture();
  expect(await write(open, pin)).toBe(true);
  const next = await DirectoryLock.acquire(exec, project, env, "range-test", { rerun: true });
  expect(await read()).toBeNull();
  expect(await write(pin, receipt)).toBe(false);
  expect(await read(next.holder)).toEqual(pin);
  expect(await write(pin, receipt, next.holder)).toBe(true);
});

it.each([
  "root_do_id = 'other'", "shard_ns_id = 'other'", "worker = 'other'", "version_id = 'v2'",
  "schema_version = 'other'", "dir_buckets = 16", "dir_incarnation = 'other'", "dir_layout = NULL",
  "dir_gen = 1", "dir_gen_map = '{}'", "dir_migrate = '{}'",
  "dir_loss_since = 1", "dir_loss_acked = 1", "dir_loss_since = 1, dir_loss_acked = 1",
])("blocks decision, send and confirmation if %s", async change => {
  const { exec, read, write, open, pin, receipt } = await fixture();
  await exec("UPDATE environments SET " + change);
  expect(await read()).toBeNull();
  expect(await write(open, pin)).toBe(false);
  await exec("UPDATE range_issue SET record = ?", JSON.stringify(pin));
  expect(await read()).toBeNull();
  expect(await write(pin, receipt)).toBe(false);
});

it("blocks a fresh loss before the counter update and ignores an unrelated incarnation", async () => {
  const { exec, read, write, open, pin, receipt } = await fixture();
  const lose = (inc: string) => allocateLoss(async (sql, ...params) => {
    if (sql.startsWith("UPDATE environments SET dir_loss_since")) throw new Error("lost counter update");
    return exec(sql, ...params);
  }, { project, env, incarnation: inc, cause: "flip:" + inc, kind: "legacy", scope: "all", gen: null, holder: null });
  await expect(lose("another")).rejects.toThrow("lost counter update");
  expect(await write(open, pin)).toBe(true);
  await expect(lose(incarnation)).rejects.toThrow("lost counter update");
  expect(await exec("SELECT dir_loss_since FROM environments")).toEqual([{ dir_loss_since: 0 }]);
  expect(await read()).toBeNull();
  expect(await write(pin, receipt)).toBe(false);
});

it("rejects both callers after recreation even with the exact stored comparison bytes", async () => {
  const { exec, read, write, instance, configure, open, pin, receipt } = await fixture();
  expect(await write(open, pin)).toBe(true);
  const fresh = await confirmRecreation(exec, project, env, instance, {});
  expect(fresh).not.toBe(instance);
  await configure(); // same layout, root, namespace, deployment and lock
  const current = proposal(fresh, storage);
  expect(catalogIssueTarget(current.pin, current.proof)).toEqual(current.scope);
  expect(catalogIssueTarget(pin, current.proof)).toBeNull();
  expect(advanceCatalogIssue(pin, current.proof, { kind: "enabled", scope: current.scope })).toBeNull();

  // The old caller matches the stored identity but fails the live instance check.
  // The current caller matches the live instance but fails the stored identity check.
  // Both SQL probes must compare the exact prior bytes or the CAS could fail on bytes alone.
  const record = JSON.stringify(pin);
  expect(await exec("SELECT record FROM range_issue")).toEqual([{ record }]);
  expect(await read()).toBeNull();
  expect(await write(pin, receipt)).toBe(false);
  expect(await read(undefined, fresh)).toBeNull();
  expect(await write(pin, current.receipt, undefined, fresh)).toBe(false);
  expect(await exec("SELECT record FROM range_issue")).toEqual([{ record }]);
});

it("does not create a missing slot on retry", async () => {
  const other = await fixture();
  await other.exec("DELETE FROM range_issue");
  expect(await other.read()).toBeNull();
  expect(await other.write(other.open, other.pin)).toBe(false);
});

it("leaves an inert historical record when the environment is destroyed", async () => {
  const { exec, lock, read, write, open, pin, receipt } = await fixture();
  expect(await write(open, pin)).toBe(true);
  expect(await lock.release()).toBe(true);
  await forgetEnvironment(exec, project, env);
  const next = await DirectoryLock.acquire(exec, project, env, "range-test");
  expect(await read(next.holder)).toBeNull();
  expect(await write(pin, receipt, next.holder)).toBe(false);
  expect(await exec("SELECT record FROM range_issue")).toEqual([{ record: JSON.stringify(pin) }]);
});
