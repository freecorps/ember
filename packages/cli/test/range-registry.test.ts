// #225. Only this local fixture creates the issuer table and initializes a slot.
import { expect, it } from "vitest";
import { advanceCatalogIssue, bucketOf, catalogIssueTarget, type CatalogIssue, type CatalogScope } from "@freecorps/ember-server";
import { confirmRecreation, forgetEnvironment, instanceHash, reserveInstance } from "../src/directory-instance.ts";
import { allocateLoss } from "../src/directory-losses.ts";
import { DirectoryLock, type RegistryExec } from "../src/directory-registry.ts";
import { inspectRangeEnrollment, rangeArgs, rangeDecision, rangeRead, rangeUpdate, resumeRangeEnrollment, type RangeRollout } from "../src/range-registry.ts";
import { D1Registry } from "../src/registry.ts";
import { localBucket } from "./range-bucket.ts";
import { fakeAccount } from "./fake-account.ts";

const project = "notes", env = "test", worker = "ember-notes-test", incarnation = "first";
const schema = "a".repeat(64), kind = "org", bucket = 3;
const storage = "00000000-0000-4000-8000-000000000001";
const replacement = "00000000-0000-4000-8000-000000000002";
const key = [project, env, kind, bucket];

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

  const rollout = (holder = lock.holder, id = instance): RangeRollout => ({
    project, env, worker, holder, instance: id, namespace: "namespace", root: "root", version: "v1",
    deployment: { layout: "buckets", n: 32, incarnation, bucket, kind, schema },
  });
  async function read(holder = lock.holder, id = instance): Promise<CatalogIssue | null> {
    const [row] = await exec(rangeRead, ...rangeArgs(rollout(holder, id)));
    return row ? JSON.parse(String(row.record)) : null;
  }
  // The contender may be suspended between computing its decision and this CAS.
  async function write(before: CatalogIssue, after: CatalogIssue, holder = lock.holder, id = instance) {
    const rows = await exec(rangeUpdate,
      JSON.stringify(after), JSON.stringify(before), ...rangeArgs(rollout(holder, id)));
    return rows.length === 1;
  }
  return { exec, instance, configure, lock, ...original, read, write, rollout };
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

it("applies verified replies, rereads the committed target and never rewrites a completed decision", async () => {
  const { exec, rollout, scope, proof, read, pin, receipt } = await fixture();
  const queries: string[] = [];
  const run: RegistryExec = (sql, ...p) => { queries.push(sql); return exec(sql, ...p); };
  const offer = { kind: "prepared", scope } as const;
  const ack = { kind: "enabled", scope } as const;
  const decision = { phase: "pinned", target: scope };
  expect(await rangeDecision(run, rollout(), proof)).toEqual({ phase: "open" });
  expect(await rangeDecision(run, rollout(), proof, ack)).toBeNull();
  const reordered = { ...proof, inventory: { storage, ...pin.deployment } };
  expect(await rangeDecision(run, rollout(), reordered, offer)).toEqual(decision);
  expect(queries.slice(-3)).toEqual([rangeRead, rangeUpdate, rangeRead]);
  expect(await read()).toEqual(pin);
  expect(await rangeDecision(run, rollout(), proof, offer)).toEqual(decision);
  expect(await rangeDecision(run, rollout(), proof, { ...ack, scope: { ...scope, kind: "team" } })).toBeNull();
  expect(await rangeDecision(run, rollout(), proof, ack)).toEqual({ phase: "confirmed" });
  expect(await read()).toEqual(receipt);
  for (const message of [undefined, offer, ack])
    expect(await rangeDecision(run, rollout(), proof, message)).toEqual({ phase: "confirmed" });
  expect(queries.filter(q => q === rangeUpdate)).toHaveLength(2);
});

it.each(["prepared", "enabled"] as const)("resumes after losing a committed %s response", async kind => {
  const { exec, rollout, proof, scope, write, open, pin, read, receipt } = await fixture();
  if (kind === "enabled") expect(await write(open, pin)).toBe(true);
  const message = { kind, scope };
  const lost: RegistryExec = async (sql, ...p) => {
    const rows = await exec(sql, ...p);
    if (sql === rangeUpdate) throw new Error("lost update reply");
    return rows;
  };
  await expect(rangeDecision(lost, rollout(), proof, message)).rejects.toThrow("lost update reply");
  expect(await read()).toEqual(kind === "enabled" ? receipt : pin);
  const onlyRead: RegistryExec = (sql, ...p) => {
    expect(sql).toBe(rangeRead);
    return exec(sql, ...p);
  };
  const expected = kind === "enabled" ? { phase: "confirmed" } : { phase: "pinned", target: scope };
  expect(await rangeDecision(onlyRead, rollout(), proof)).toEqual(expected);
  expect(await rangeDecision(onlyRead, rollout(), proof, message)).toEqual(expected);
});

it.each(["same", "other", "released", "unchanged"] as const)("checks the committed row after a race (%s)", async race => {
  const { exec, instance, rollout, proof, scope, write, open, pin, lock } = await fixture();
  const raceExec: RegistryExec = async (sql, ...p) => {
    if (sql !== rangeUpdate) return exec(sql, ...p);
    if (race === "unchanged") return [];
    if (race === "released") {
      const rows = await exec(sql, ...p);
      expect(await lock.release()).toBe(true);
      return rows;
    }
    const winner = race === "same" ? pin : proposal(instance, replacement).pin;
    expect(await write(open, winner)).toBe(true);
    return exec(sql, ...p);
  };
  const result = await rangeDecision(raceExec, rollout(), proof, { kind: "prepared", scope });
  expect(result).toEqual(race === "same" ? { phase: "pinned", target: scope } : null);
});

it("refuses missing, malformed or mismatched issuer records without repair", async () => {
  const { exec, rollout, scope, proof, pin, open } = await fixture();
  const attempt = () => rangeDecision(async (sql, ...p) => {
    expect(sql).toBe(rangeRead);
    return exec(sql, ...p);
  }, rollout(), proof, { kind: "prepared", scope });
  for (const raw of ["{", "null", JSON.stringify({ ...open, target: scope }), JSON.stringify({ ...pin, phase: "bad" }),
    JSON.stringify({ ...pin, target: { ...scope, storage: replacement } }), JSON.stringify({ ...pin, extra: true })]) {
    await exec("UPDATE range_issue SET record = ?", raw);
    expect(await attempt()).toBeNull();
  }
  await exec("DELETE FROM range_issue");
  expect(await attempt()).toBeNull();
});

it("requires the trusted deployment, inventory and exclusion of old writers", async () => {
  const { exec, rollout, scope, proof, open, read } = await fixture();
  const offer = { kind: "prepared", scope } as const;
  for (const invalid of [{ ...proof, inventory: null }, { ...proof, writersExcluded: false },
    { ...proof, inventory: { ...scope, kind: "team" } }, { ...proof, inventory: { ...scope, environment: "other" } }])
    expect(await rangeDecision(exec, rollout(), invalid, offer)).toBeNull();
  expect(await rangeDecision(exec, { ...rollout(), version: "v2" }, proof, offer)).toBeNull();
  expect(await read()).toEqual(open);
});

it("keeps the original proof and reply across the registry read", async () => {
  const { exec, rollout, scope, proof, read, pin } = await fixture();
  const at = { ...rollout(), deployment: { ...rollout().deployment } };
  const inventory = { ...proof.inventory };
  const offer = { kind: "prepared" as const, scope: { ...scope } };
  const change: RegistryExec = async (sql, ...p) => {
    const rows = await exec(sql, ...p);
    at.deployment.bucket++;
    inventory.storage = replacement;
    offer.scope.storage = replacement;
    return rows;
  };
  const decision = await rangeDecision(change, at, { inventory, writersExcluded: true }, offer);
  expect(decision).toEqual({ phase: "pinned", target: scope });
  expect(await read()).toEqual(pin);
});

it("resumes the committed enrollment after losing each reply from the registry and workerd", async () => {
  const { exec, rollout, scope, proof, read, open, pin, receipt } = await fixture();
  const bucket = await localBucket(scope);
  try {
    await bucket.setup();
    expect(await bucket.permit()).toBeNull();
    const calls: string[] = [];
    const drops = new Set(["prepared", "pinned", "enabled", "confirmed"]);
    function deliver(step: string) {
      calls.push(step);
      if (drops.delete(step)) throw new Error("lost " + step);
    }
    const registry: RegistryExec = async (sql, ...p) => {
      const rows = await exec(sql, ...p);
      if (sql === rangeUpdate) deliver((await read())!.phase);
      return rows;
    };
    const run = () => resumeRangeEnrollment(registry, rollout(), proof, {
      async prepared() {
        const reply = await bucket.prepared();
        deliver("prepared");
        return reply;
      },
      async enable(target) {
        expect(await read()).toEqual(pin);
        expect(target).toEqual(scope);
        const reply = await bucket.enable(target);
        deliver("enabled");
        return reply;
      },
    });
    await expect(run()).rejects.toThrow("lost prepared");
    expect(await read()).toEqual(open);
    await expect(run()).rejects.toThrow("lost pinned");
    expect(await read()).toEqual(pin);
    expect(await bucket.permit()).toBeNull();
    await expect(run()).rejects.toThrow("lost enabled");
    expect(await bucket.permit()).toEqual({ kind: "enabled", scope });
    expect(await read()).toEqual(pin);
    await expect(run()).rejects.toThrow("lost confirmed");
    expect(await read()).toEqual(receipt);
    expect(await run()).toBe(true);
    expect(calls).toEqual(["prepared", "prepared", "pinned", "enabled", "enabled", "confirmed"]);
    expect(await bucket.permit()).toEqual({ kind: "enabled", scope });
  } finally {
    await bucket.dispose();
  }
});

it("does not call a peer without a verified record or send after losing authority", async () => {
  const { exec, rollout, scope, proof, lock } = await fixture();
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected delivery"); };
  const io = { prepared: unexpected, enable: unexpected };
  expect(await resumeRangeEnrollment(exec, rollout(), { ...proof, inventory: null }, io)).toBe(false);
  expect(await resumeRangeEnrollment(exec, rollout("other"), proof, io)).toBe(false);
  expect(await resumeRangeEnrollment(exec, rollout(), proof, {
    async prepared() {
      expect(await lock.release()).toBe(true);
      return { kind: "prepared", scope };
    },
    enable: unexpected,
  })).toBe(false);
});

it("rejects stale replies and keeps the original rollout and independent inventory across delivery", async () => {
  const { exec, rollout, scope, proof, read, open, pin } = await fixture();
  const at = rollout(), inventory = { ...scope };
  const prepared = { kind: "prepared", scope } as const;
  const enabled = { kind: "enabled", scope } as const;
  const wrong = { ...scope, storage: replacement };
  for (const reply of [null, enabled, { ...prepared, scope: wrong }]) {
    expect(await resumeRangeEnrollment(exec, at, proof, {
      prepared: async () => reply, enable: async () => { throw new Error("Unexpected enable"); },
    })).toBe(false);
    expect(await read()).toEqual(open);
  }
  expect(await resumeRangeEnrollment(exec, at, { inventory, writersExcluded: true }, {
    async prepared() {
      at.holder = "other";
      at.deployment = { ...at.deployment, bucket: 4 };
      inventory.storage = replacement;
      return prepared;
    },
    async enable(target) {
      expect(target).toEqual(scope);
      return prepared;
    },
  })).toBe(false);
  expect(await read()).toEqual(pin);
  for (const reply of [null, { ...enabled, scope: wrong }]) {
    expect(await resumeRangeEnrollment(exec, rollout(), proof, {
      prepared: async () => { throw new Error("Unexpected preparation"); }, enable: async () => reply,
    })).toBe(false);
    expect(await read()).toEqual(pin);
  }
});

it("refuses replies from the wrong step even when a concurrent decision would accept them", async () => {
  const { exec, rollout, scope, proof, read, open, pin, receipt, write } = await fixture();
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected delivery"); };
  expect(await resumeRangeEnrollment(exec, rollout(), proof, {
    async prepared() {
      expect(await write(open, pin)).toBe(true);
      return { kind: "enabled", scope };
    },
    enable: unexpected,
  })).toBe(false);
  expect(await read()).toEqual(pin);
  expect(await resumeRangeEnrollment(exec, rollout(), proof, {
    prepared: unexpected,
    async enable() {
      expect(await write(pin, receipt)).toBe(true);
      return { kind: "prepared", scope };
    },
  })).toBe(false);
  expect(await read()).toEqual(receipt);
  expect(await resumeRangeEnrollment(exec, rollout(), proof, { prepared: unexpected, enable: unexpected })).toBe(true);
});

async function inventory(n = 32, kinds = ["org", "shop"], phase: "open" | "confirmed" = "confirmed") {
  const { exec, rollout, environment } = await fixture();
  const deployment = { layout: "buckets", n, incarnation, schema } as const;
  const storage = Array.from({ length: n }, (_, i) => "10000000-0000-4000-8000-" + String(i).padStart(12, "0"));
  const input = { ...rollout(), deployment, kinds, storage, writersExcluded: true };
  const pins = kinds.flatMap(kind => storage.map((id, bucket) =>
    ({ environment, layout: "buckets" as const, n, incarnation, bucket, kind, schema, storage: id })));
  const rows = pins.map(({ storage, ...deployment }) => ({
    kind: deployment.kind, bucket: deployment.bucket,
    record: JSON.stringify({ deployment, phase, target: phase === "open" ? null : { ...deployment, storage } }),
  }));
  await exec("UPDATE environments SET dir_buckets = ?", n);
  await exec("DELETE FROM range_issue");
  await exec(`INSERT INTO range_issue SELECT ?, ?, value ->> 'kind', value ->> 'bucket', ?, 'v1', value ->> 'record'
    FROM json_each(?)`, project, env, environment, JSON.stringify(rows));
  return { input, exec, pins };
}

it("checks the enrolled catalog with 32 local workerd buckets including 31 empty peers", async () => {
  const { input, exec, pins } = await inventory(32, ["org"], "open");
  const fleet = await localBucket(pins[0]!, pins);
  try {
    for (const scope of pins) {
      const { storage: _, environment: _env, ...deployment } = scope;
      const peer = fleet.at(scope.bucket);
      await peer.setup();
      expect(await resumeRangeEnrollment(exec, { ...input, deployment },
        { inventory: scope, writersExcluded: true }, peer)).toBe(true);
    }
    const publication = { plan: "single-v1", shard: "org:a", schema, id: storage, phase: "published", copy: replacement } as const;
    const b = bucketOf(publication.shard, 32);
    const inspect = (occupied: number[] = []) => inspectRangeEnrollment(exec, input,
      (scopes, root) => fleet.inspect(publication, scopes, root, occupied));
    await expect(inspect()).rejects.toThrow("Missing range catalog claim");
    await fleet.at(b).claim(publication);
    await expect(inspect()).rejects.toThrow("Missing range root occupancy");
    expect(await inspect([b])).toEqual({ split: 1, ordinary: 0, pages: 32 });
  } finally {
    await fleet.dispose();
  }
});

it("pins both kinds and the original authority across bounded read-only passes", async () => {
  const { input, exec, pins } = await inventory(256);
  const pages: number[] = [];
  const read: RegistryExec = async (sql, ...args) => {
    expect(sql.startsWith("SELECT ")).toBe(true);
    const rows = await exec(sql, ...args);
    if (rows.length > 1) pages.push(rows.length);
    input.kinds.pop();
    input.storage.fill(replacement);
    input.holder = "other";
    input.root = "replacement";
    return rows;
  };
  const result = await inspectRangeEnrollment(read, input, async (scopes, root) => {
    expect(root).toBe("root");
    expect(scopes).toEqual(pins);
    expect(Object.isFrozen(scopes) && scopes.every(Object.isFrozen)).toBe(true);
    return 42;
  });
  expect(result).toBe(42);
  expect(pages).toEqual(Array(8).fill(128));
});

it("refuses incomplete, omitted, duplicate and substituted kinds before calling the reader", async () => {
  const { input, exec } = await inventory();
  const fail = async (): Promise<never> => { throw new Error("Unexpected inspection"); };
  for (const change of [{ writersExcluded: false }, { storage: input.storage.slice(1) },
    { kinds: [] }, { kinds: ["org", "org"] }])
    await expect(inspectRangeEnrollment(exec, { ...input, ...change }, fail)).rejects.toThrow("Incomplete range enrollment evidence");
  await expect(inspectRangeEnrollment(exec, { ...input, kinds: ["org"] }, fail)).rejects.toThrow("Unexpected range enrollment size");
  await expect(inspectRangeEnrollment(exec, { ...input, kinds: ["org", "team"] }, fail)).rejects.toThrow("Missing range enrollment");
  await expect(inspectRangeEnrollment(exec, { ...input, storage: [...input.storage].reverse() }, fail)).rejects.toThrow("Wrong range enrollment receipt");
  await exec("UPDATE range_issue SET version = 'old' WHERE kind = 'shop'");
  await expect(inspectRangeEnrollment(exec, { ...input, kinds: ["org"] }, fail)).rejects.toThrow("Unexpected range enrollment size");
  await expect(inspectRangeEnrollment(exec, input, fail)).rejects.toThrow("Missing range enrollment");
});

it.each(["takeover", "loss", "missing", "unconfirmed", "changed"] as const)(
  "discards the inspection after %s during the catalog read", async change => {
    const { input, exec } = await inventory();
    let inspected = false;
    await expect(inspectRangeEnrollment(exec, input, async () => {
      inspected = true;
      if (change === "takeover") await DirectoryLock.acquire(exec, project, env, "range-test", { rerun: true });
      if (change === "loss") await allocateLoss(exec,
        { project, env, incarnation, cause: "flip:1", kind: "legacy", scope: "all", gen: null, holder: null });
      if (change === "missing") await exec("DELETE FROM range_issue WHERE kind = 'shop' AND bucket = 31");
      if (change === "unconfirmed") await exec("UPDATE range_issue SET record = replace(record, 'confirmed', 'pinned') WHERE bucket = 31");
      if (change === "changed") await exec("UPDATE range_issue SET record = record || ' ' WHERE kind = 'shop' AND bucket = 31");
      return "ok";
    })).rejects.toThrow(/range enrollment/);
    expect(inspected).toBe(true);
  });
