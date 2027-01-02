// Real directory, enrollment, catalog admission and owner turns. Read the durable records from
// outside the bundle. No unflushed response can authorize the next step.
import { bucketOf, DIR_PROTOCOL, type CreationKey, type CatalogDecision, type CatalogReply, type CatalogIssue, type CatalogScope, type CreationAck, type CreationJournal, type LegacyProbe, type RangeMap, type SqlDriver } from "@freecorps/ember-server";
import { stableHash } from "../../../packages/server/src/hash.ts";
import { makeIdMicros } from "../../../packages/server/src/ids.ts";
import type { Invocation, RangeRuntime } from "./ranges.ts";
import { Disk } from "./storage.ts";
import type { World } from "./world.ts";

export const rangeNamespace = { idFromName: (key: string) => ({
  toString: () => "range:" + key, equals: (other: unknown) => String(other) === "range:" + key,
}) };
export function localObject(key: string, sql: Disk, actual?: string) {
  const id = { ...rangeNamespace.idFromName(key), ...(actual !== undefined && { name: actual }) };
  return { id, storage: { sql, transactionSync: sql.transactionSync.bind(sql) },
    waitUntil() { throw new Error("unexpected range background task"); } };
}

type OwnerSchema = typeof import("./range-storage.ts").publishedSchema;
type Deployment = Omit<CatalogScope, "storage">;
type Answer = { ok: boolean; reason?: string; code?: string };
type Layout = { p: number; b: number; n: number; incarnation: string };
export type InventoryPage = { root: string; held: boolean; scope: CatalogScope; after: string | null; rows: (CreationKey | { shard: string; plan: "ordinary" })[] };
type Bucket = { db: { sql: Pick<Disk, "exec">; transaction<T>(run: () => T): T }; b: number;
  rangeInventory(pin: CatalogScope, after: string | null): InventoryPage;
  claimRange(gen: number, request: CreationJournal, probe: LegacyProbe | null): Promise<CreationAck | { ok: false; reason: string }>;
  register(args: Layout & { shard: string }): Promise<Answer>;
  fence(args: Layout & { shard: string }): Promise<Answer>;
  import(args: Layout & { rows: { shard: string; registeredAt: number }[] }): Promise<Answer>;
  report(args: Layout & { shard: string; epoch: number; seq: number;
    report: { dbSize: number; lastWrite: number; schemaVersion: string } }): Answer & { applied?: boolean };
};
export interface JournalRuntime {
  resumeCatalogIssue: typeof import("@freecorps/ember-server").resumeCatalogIssue;
  readCatalogPreparation(bucket: Bucket, deployment: Deployment): CatalogScope | null;
  advanceCatalogIssue: typeof import("@freecorps/ember-server").advanceCatalogIssue;
  catalogIssueTarget: typeof import("@freecorps/ember-server").catalogIssueTarget;
  readPublishedRange(db: SqlDriver, name: string, pin: CreationJournal): RangeMap;
  provisionRange(db: SqlDriver, name: string, shard: string, pin: CatalogScope, io: {
    probe(name: string, scope: CatalogScope, j: CreationJournal): Promise<LegacyProbe | null>;
    claim(b: number, j: CreationJournal, proof: LegacyProbe): ReturnType<Bucket["claimRange"]>;
    owner(name: string, j: CreationJournal): Promise<CreationAck>;
  }, fresh: () => string): Promise<{ ok: true; map: RangeMap; publication: CreationJournal } | { ok: false }>;
  DirBucket: new (storage: { sql: Disk; transactionSync: Disk["transactionSync"] }, role: { kind: "bucket"; b: number },
    persisted: boolean, root: (request: { pairs: unknown[]; b: number; rootDoId?: string }) => Promise<unknown>, deployments: Deployment[]) => Bucket;
  prepareCatalog(bucket: Bucket, deployment: Deployment, fresh: () => string): CatalogScope;
  enableCatalog(bucket: Bucket, deployment: Deployment, target: CatalogScope): boolean;
  catalogPermit(bucket: Bucket, deployment: Deployment): CatalogScope | null;
  ownerApp: { schema: OwnerSchema; functions: unknown };
  changedApp: JournalRuntime["ownerApp"];
  catalogIdentity: typeof import("@freecorps/ember-server").catalogIdentity;
  readCatalogRecords: typeof import("@freecorps/ember-server").readCatalogRecords;
  ordinaryCatalogWrite: typeof import("@freecorps/ember-server").ordinaryCatalogWrite;
  catalogClaim: typeof import("@freecorps/ember-server").catalogClaim;
  probeLegacyShard(db: SqlDriver, name: string, scope: CatalogScope, request: CreationJournal): LegacyProbe | null;
  initialOwnerTurn(db: SqlDriver, name: string, app: JournalRuntime["ownerApp"], request: CreationJournal, fresh: () => string): CreationAck;
  beginCreation(db: SqlDriver, name: string, shard: string, schema: string, fresh: () => string): CreationJournal;
  acknowledgeCreation(db: SqlDriver, name: string, ack: CreationAck): CreationJournal;
}

const originalRoot = "00000000-0000-4000-8000-000000000009";
const otherRoot = "00000000-0000-4000-8000-000000000008";

// The host supplies the root answer. Reopen after storage loss so the bucket
// must recover from its rows without its in-memory occupancy promise.
function openBucket(rt: RangeRuntime, disk: Disk, deployment: Deployment, persisted: boolean, occupy: () => string): Bucket {
  const { layout, n, incarnation, bucket } = deployment;
  return new rt.DirBucket({ sql: disk, transactionSync: disk.transactionSync.bind(disk) },
    { kind: "bucket", b: bucket }, persisted, async ({ pairs, b, rootDoId }) => {
      if (pairs.length && (b !== bucket || rootDoId !== originalRoot || JSON.stringify(pairs) !== '[["shards","org"]]'))
        throw new Error("wrong occupancy request");
      return { ok: true, adopted: true, record: { layout, n, incarnation }, p: DIR_PROTOCOL,
        state: "open", dirDoId: pairs.length ? occupy() : otherRoot };
    }, [deployment]);
}

function adopted(rt: RangeRuntime, disk: Disk, deployment: Deployment): Bucket {
  const { layout, n, incarnation } = deployment;
  const object = openBucket(rt, disk, deployment, false, () => { throw new Error("unexpected occupancy call"); });
  const { db } = object;
  db.transaction(() => {
    db.sql.exec("INSERT INTO _ember_rt_meta VALUES ('dir_layout',?),('root_do_id',?)",
      JSON.stringify({ layout, n, incarnation }), originalRoot);
  });
  disk.flush();
  return object;
}

async function enroll(rt: RangeRuntime, disk: Disk, local: CatalogScope, world?: World) {
  const { storage, ...deployment } = local;
  const bucket = adopted(rt, disk, deployment);
  const read = () => bucket.db.transaction(() => rt.catalogPermit(bucket, deployment));
  rt.prepareCatalog(bucket, deployment, () => storage);
  disk.flush(); // Lose the first preparation reply.
  const prepared = rt.prepareCatalog(bucket, deployment, () => { throw new Error("redrew bucket identity"); });
  if (prepared.storage !== storage || disk.dirty) throw new Error("rewrote range preparation");
  if (read() !== null) throw new Error("pending permit used");
  const issuer = new Disk();
  try {
    // An independent slot and proof. Never derive the inventory from the reply.
    const proof = { inventory: local, writersExcluded: true };
    const offer = { kind: "prepared", scope: prepared } as const;
    const open: CatalogIssue = { deployment, phase: "open", target: null };
    issuer.exec("CREATE TABLE issue (record TEXT NOT NULL)");
    issuer.exec("INSERT INTO issue VALUES (?)", JSON.stringify(open));
    issuer.flush();
    const load = (): CatalogIssue => JSON.parse(String(issuer.exec("SELECT record FROM issue").one().record));
    const update = (reply: Parameters<RangeRuntime["advanceCatalogIssue"]>[2]) => issuer.transactionSync(() => {
      const before = load();
      const next = rt.advanceCatalogIssue(before, proof, reply);
      if (!next) throw new Error("issuer refused valid reply");
      if (next !== before) issuer.exec("UPDATE issue SET record = ?", JSON.stringify(next));
    });
    // The provision trace exercises delivery. The separate claim trace below
    // cuts each storage transaction before flush and checks the low-level rules.
    if (world) {
      const cut = ["prepared", "pinned", "enabled", "confirmed"][(world.seed / 16) % 4]!;
      const lost = new Error("lost " + cut);
      let dropped = false;
      function deliver(step: string) {
        if (!dropped && step === cut) {
          dropped = true;
          throw lost;
        }
      }
      async function decide(reply?: CatalogReply): Promise<CatalogDecision | null> {
        if (reply) {
          update(reply);
          issuer.flush();
          deliver(load().phase);
        }
        const slot = load();
        if (slot.phase !== "pinned") return { phase: slot.phase };
        const target = rt.catalogIssueTarget(slot, proof);
        return target && { phase: "pinned", target };
      }
      const run = () => rt.resumeCatalogIssue(decide, {
        async prepared() {
          if (load().phase !== "open") throw new Error("requested preparation after pin");
          const scope = rt.readCatalogPreparation(bucket, deployment);
          if (!scope || disk.dirty) throw new Error("missing or rewritten preparation");
          deliver("prepared");
          return { kind: "prepared", scope };
        },
        async enable(target) {
          if (issuer.dirty || load().phase !== "pinned") throw new Error("delivery before committed pin");
          const replay = read() !== null;
          if (!rt.enableCatalog(bucket, deployment, target) || disk.dirty === replay)
            throw new Error("wrong activation write count");
          disk.flush();
          const scope = read();
          if (!scope) throw new Error("missing durable activation");
          deliver("enabled");
          return { kind: "enabled", scope };
        },
      });
      try { await run(); } catch (error) { if (error !== lost) throw error; }
      if (!dropped || !await run() || load().phase !== "confirmed" || !await run() || issuer.dirty || disk.dirty)
        throw new Error("failed enrollment recovery");
      const pin = load().target;
      if (!pin || pin.storage !== storage || read()?.storage !== storage) throw new Error("wrong enrollment target");
      world.count("range enrollment lost " + cut);
      return { bucket, deployment, pin };
    }
    const blocked = { ...proof, writersExcluded: false };
    if (rt.advanceCatalogIssue(null, proof, offer) || rt.advanceCatalogIssue(open, blocked, offer))
      throw new Error("issuer pinned without authority");
    update(offer);
    issuer.lose();
    if (load().phase !== "open" || rt.catalogIssueTarget(load(), proof)) throw new Error("sent before durable pin");
    update(offer);
    issuer.flush(); // Lose the decision reply and load only the durable record.
    update(offer);
    const pin = rt.catalogIssueTarget(load(), proof);
    if (!pin || pin.storage !== storage || issuer.dirty) throw new Error("lost issuer decision");
    if (rt.catalogIssueTarget(load(), blocked)) throw new Error("issuer ignored returning writers");
    if (!rt.enableCatalog(bucket, deployment, pin)) throw new Error("refused first activation");
    disk.lose();
    if (read() !== null) throw new Error("unflushed enrollment survived");
    if (!rt.enableCatalog(bucket, deployment, pin)) throw new Error("could not replay activation");
    disk.flush();
    const retry = rt.catalogIssueTarget(load(), proof);
    if (!retry || !rt.enableCatalog(bucket, deployment, retry) || disk.dirty) throw new Error("rewrote active permit");
    const scope = read();
    if (!scope || disk.dirty) throw new Error("missing or rewritten active permit");
    const receipt = { kind: "enabled", scope } as const;
    if (rt.advanceCatalogIssue(load(), proof, { ...receipt, scope: { ...scope, kind: "team" } }))
      throw new Error("issuer accepted foreign receipt");
    update(receipt);
    issuer.lose();
    if (load().phase !== "pinned") throw new Error("unflushed receipt survived");
    update(receipt);
    issuer.flush();
    update(receipt);
    if (load().phase !== "confirmed" || rt.catalogIssueTarget(load(), proof) || issuer.dirty)
      throw new Error("issuer rewrote confirmed receipt");
    return { bucket, deployment, pin };
  } finally {
    issuer.close();
  }
}

// The first name already belongs to a split creator. A different name in
// this same bucket may instead be won by a delayed ordinary registration.
async function checkOrdinary(world: World, bucket: Bucket, disk: Disk, scope: CatalogScope, shard: string) {
  const { n, incarnation, bucket: b } = scope;
  const layout = { p: DIR_PROTOCOL, n, incarnation, b };
  const other = Array.from({ length: 1024 }, (_, i) => "org:ordinary" + i).find(name => bucketOf(name, n) === b);
  if (!other) throw new Error("missing ordinary fixture");
  const report = { epoch: 4, seq: 1, report: { schemaVersion: "v1", dbSize: 100, lastWrite: 1 } };
  const denied = (answer: Answer, op: string) => {
    if (answer.ok || answer.reason !== "range-identity" || disk.dirty) throw new Error("unsafe ordinary " + op);
  };
  denied(bucket.report({ ...layout, ...report, shard }), "report");
  denied(await bucket.register({ ...layout, shard }), "registration");
  denied(await bucket.fence({ ...layout, shard }), "fence");
  denied(await bucket.import({ ...layout, rows: [other, shard].map(shard => ({ shard, registeredAt: 1 })) }), "batch");
  denied(bucket.report({ ...layout, ...report, shard: other }), "report insert");
  const args = { ...layout, shard: other };
  // Counterfactual recheck. The same layout now belongs to another root.
  disk.exec("INSERT INTO _ember_rt_meta VALUES ('dir_state','closed')");
  if ((await bucket.fence(args)).code !== "DirectoryClosed") throw new Error("replacement root reopened bucket");
  disk.lose();
  const op = world.random("ordinary winner").pick(["register", "fence", "import"] as const);
  const first = () => op === "import" ? bucket.import({ ...layout, rows: [1, 2].map(registeredAt => ({ shard: other, registeredAt })) })
    : bucket[op](args);
  if (!(await first()).ok) throw new Error("ordinary first attempt refused");
  disk.lose();
  if (!(await first()).ok) throw new Error("ordinary retry refused");
  disk.flush();
  for (const table of ["_ember_range_claims", "_ember_range_reservations"]) {
    const row = disk.exec(`SELECT hex(identity) AS v FROM ${table} WHERE kind = 'org' AND key = ?`, other.slice(4)).toArray()[0];
    if (row?.v !== "00") throw new Error("missing ordinary marker");
  }
  if (bucket.report({ ...args, ...report }).applied !== true) throw new Error("ordinary report refused");
  disk.flush();
  if (bucket.report({ ...args, ...report }).applied !== false || disk.dirty) throw new Error("repeated ordinary report");
  disk.exec("DELETE FROM _ember_range_reservations WHERE kind = 'org' AND key = ?", other.slice(4));
  disk.flush();
  denied(bucket.report({ ...args, ...report, seq: 2 }), "report repair");
  denied(await bucket.register(args), "registration repair");
  world.count("range ordinary " + op);
}

export async function checkCreation(world: World, rt: RangeRuntime) {
  const disk = new Disk();
  let owner = new Disk();
  const name = rt.rangeDirectoryName("org:new");
  const driver = () => new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) });
  const random = world.random("range creation");
  const cut = random.int(4);
  const uuid = (i: number) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`;
  const key = { plan: "single-v1", shard: "org:new", schema: rt.ownerApp.schema.manifest.version, id: uuid(1) } as const;
  const copy = uuid(2);
  async function claim(request: CreationJournal): Promise<CreationAck> {
    const local = { layout: "buckets", n: 32, incarnation: "one", environment: "sim", bucket: bucketOf(key.shard, 32),
      storage: uuid(10), kind: "org", schema: key.schema } as const;
    const old = new Disk(), catalog = new Disk(), replacement = new Disk();
    try {
      const db = new rt.DoSqlDriver({ sql: old, transactionSync: old.transactionSync.bind(old) });
      const probe = rt.probeLegacyShard(db, key.shard, local, request);
      if (old.dirty || !probe) throw new Error("invalid pristine probe");
      const { deployment, pin } = await enroll(rt, catalog, local);
      let calls = 0;
      const reopen = (occupy: () => string) => {
        const current = openBucket(rt, catalog, deployment, true, () => { calls++; return occupy(); });
        catalog.flush();
        return current;
      };
      let bucket = reopen(() => otherRoot);
      const empty = bucket.db.transaction(() => {
        const evidence = { local, permit: rt.catalogPermit(bucket, deployment), probe, registration: null, reservation: null };
        if (rt.catalogClaim(request, evidence) !== "insert") throw new Error("first claim refused");
        return evidence;
      });
      const write = () => bucket.claimRange(2, request, probe);
      if ((await write()).ok || catalog.dirty) throw new Error("claim under another root");
      bucket = reopen(() => {
        catalog.exec("DELETE FROM _ember_rt_meta WHERE k GLOB 'range:*:org'");
        return originalRoot;
      });
      if ((await write()).ok) throw new Error("ignored permit loss during occupancy");
      catalog.lose();
      let lose = true;
      bucket = reopen(() => {
        if (lose) throw new Error("lost occupancy reply");
        return originalRoot;
      });
      try {
        await write();
        throw new Error("did not observe lost occupancy reply");
      } catch (error) {
        if ((error as Error).message !== "lost occupancy reply" || catalog.dirty) throw error;
      }
      lose = false;
      if (!(await write()).ok) throw new Error("first cold claim refused");
      catalog.lose();
      for (const table of ["_ember_dir_kinds", "_ember_dir_shards", "_ember_range_claims", "_ember_range_reservations", "_ember_dir_stats",
        "_ember_dir_origin_counts", "_ember_dir_gen_counts"])
        if (catalog.exec(`SELECT 1 FROM ${table}`).toArray().length) throw new Error("unflushed claim survived");
      bucket = reopen(() => originalRoot);
      if (!(await write()).ok) throw new Error("refused retry after loss");
      catalog.flush(); // Lose the reply. Check the physical bytes and accounting without the writer.
      const expected = "01" + key.id.replaceAll("-", "") + key.schema;
      const read = (table: string) => catalog.exec(`SELECT identity FROM ${table} WHERE kind = 'org' AND key = 'new'`).toArray()[0]?.identity;
      const a = read("_ember_range_claims"), b = read("_ember_range_reservations");
      if (!(a instanceof ArrayBuffer) || !(b instanceof ArrayBuffer) ||
          Buffer.from(a).toString("hex") !== expected || Buffer.from(b).toString("hex") !== expected)
        throw new Error("wrong stored catalog copies");
      if (catalog.exec("SELECT gen FROM _ember_dir_shards WHERE kind = 'org' AND key = 'new' AND origin = 'shard'").one().gen !== 2 ||
          catalog.exec("SELECT shards FROM _ember_dir_stats WHERE kind = 'org'").one().shards !== 1 ||
          catalog.exec("SELECT n FROM _ember_dir_origin_counts WHERE origin = 'shard'").one().n !== 1 ||
          catalog.exec("SELECT n FROM _ember_dir_gen_counts WHERE gen = 2").one().n !== 1 ||
          catalog.exec("SELECT v FROM _ember_rt_meta WHERE k = 'agg_dirty'").toArray()[0]?.v !== "1" ||
          !catalog.exec("SELECT v FROM _ember_rt_meta WHERE k = 'agg_due'").toArray().length)
        throw new Error("wrong catalog accounting");
      if (catalog.exec("SELECT grp FROM _ember_dir_kinds WHERE ns = 'shards'").toArray()[0]?.grp !== "org")
        throw new Error("claim lost group");
      bucket = reopen(() => originalRoot);
      const granted = await write();
      if (!granted.ok || granted.kind !== "claimed" || catalog.dirty) throw new Error("catalog retry wrote or refused");
      if (calls !== 5) throw new Error("unexpected occupancy call count");
      world.count("range cold claim");
      catalog.exec("DELETE FROM _ember_dir_kinds");
      if ((await write()).ok) throw new Error("grant without occupancy");
      catalog.lose();
      world.count("range held claim");
      const stored = rt.readCatalogRecords(key.shard, "present", a, b);
      if (!stored || rt.ordinaryCatalogWrite(stored) !== null) throw new Error("ordinary write over split name");
      if (rt.readCatalogRecords(key.shard, "absent", a, b) !== null) throw new Error("inferred missing registration");
      if (rt.readCatalogRecords(key.shard, "malformed", a, b) !== null) throw new Error("accepted malformed registration");
      const marker = rt.catalogIdentity("ordinary");
      const ordinary = rt.readCatalogRecords(key.shard, "present", marker, marker);
      const partial = rt.readCatalogRecords(key.shard, "present", marker, null);
      if (Buffer.from(marker).toString("hex") !== "00" || !ordinary || rt.ordinaryCatalogWrite(ordinary) !== "replay" ||
          (partial && rt.ordinaryCatalogWrite(partial) !== null)) throw new Error("wrong ordinary reservation");
      if (catalog.dirty) throw new Error("catalog read wrote to storage");
      world.count("range catalog identity");
      const pair = { ...empty, ...stored };
      if (rt.catalogClaim(request, pair) !== "replay") throw new Error("lost claim reply not replayable");
      if (rt.catalogClaim(request, { ...empty, local: { ...local, storage: uuid(11) } }) !== null)
        throw new Error("grant after bucket reset");
      if (rt.catalogClaim(request, { ...pair, registration: null }) !== null ||
          rt.catalogClaim(request, { ...pair, reservation: null }) !== null) throw new Error("repaired a missing catalog half");
      const rival = { ...request, id: uuid(12) };
      if (rt.catalogClaim(rival, { ...pair, probe: { ...probe, id: rival.id } }) !== null)
        throw new Error("two catalog grants");
      for (const damage of ["DELETE FROM _ember_dir_shards", "UPDATE _ember_dir_shards SET malformed = 1",
        "DELETE FROM _ember_range_claims", "DELETE FROM _ember_range_reservations",
        "UPDATE _ember_range_reservations SET identity = x'00'"]) {
        catalog.exec(damage);
        if ((await write()).ok) throw new Error("accepted damaged catalog storage");
        catalog.lose();
      }
      await checkOrdinary(world, bucket, catalog, local, key.shard);
      // Counterfactual old-name storage. A table alone must block creation.
      old.exec("CREATE TABLE legacy (v INTEGER)");
      old.flush();
      const occupied = rt.probeLegacyShard(db, key.shard, local, request);
      if (occupied !== null || old.dirty || rt.catalogClaim(request, { ...empty, probe: occupied }) !== null)
        throw new Error("ignored legacy storage");
      const next = adopted(rt, replacement, deployment);
      rt.prepareCatalog(next, deployment, () => uuid(11));
      replacement.flush();
      if (rt.enableCatalog(next, deployment, pin) || next.db.transaction(() => rt.catalogPermit(next, deployment)) ||
          replacement.dirty) throw new Error("repinned replacement bucket");
      // History that the cached boot report missed. Discard this fault
      // before the independent selective loss below.
      catalog.exec("INSERT INTO _ember_guard (one, open) VALUES (2, NULL)");
      try {
        bucket.db.transaction(() => rt.catalogPermit(bucket, deployment));
        throw new Error("ignored bucket guard history");
      } catch (error) {
        if ((error as Error).message !== "Invalid range bucket guard") throw error;
      }
      catalog.lose();
      catalog.exec("DELETE FROM _ember_rt_meta WHERE k = 'range:enrollment:org'");
      catalog.flush();
      let stopped = false;
      try { rt.prepareCatalog(bucket, deployment, () => uuid(13)); }
      catch (error) {
        if ((error as Error).message !== "Incomplete range enrollment") throw error;
        stopped = true;
      }
      if (!stopped || catalog.dirty) throw new Error("accepted incomplete enrollment");
      world.count("range issuer replay");
      world.count("range enrollment replay");
      world.count("range catalog replay");
      return granted;
    } finally {
      old.close();
      catalog.close();
      replacement.close();
    }
  }
  const stage = { ...key, ok: true, kind: "staged", copy } as const;
  const route = { shard: key.shard, generation: 1, version: 1, epoch: 1, owner: 1, lo: 0, hi: 65536, token: random.int(65536) };
  const home = rt.rangeOwnerName(route);
  const ownerDriver = () => new rt.DoSqlDriver({ sql: owner, transactionSync: owner.transactionSync.bind(owner) });
  const onOwner = (request: CreationJournal, draw?: string) =>
    rt.initialOwnerTurn(ownerDriver(), home, rt.ownerApp, request, () => {
      if (!draw) throw new Error("redrew initial owner copy");
      return draw;
    });
  const checkAdmission = (serving: boolean) => {
    let ran = false;
    const reply = rt.runOnRange(ownerDriver(), home, route, () => { ran = true; return true; });
    if (ran !== serving || reply.ok !== serving || owner.dirty) throw new Error("unexpected initial owner admission");
  };
  const begin = (id: string) => rt.beginCreation(driver(), name, key.shard, key.schema, () => id);
  const ack = (reply: CreationAck) => rt.acknowledgeCreation(driver(), name, reply);
  const rejected = (reply: CreationAck, message: string) => {
    try { ack(reply); } catch (e) {
      if ((e as Error).message === "Conflicting range creation acknowledgement" && !disk.dirty) return;
      throw e;
    }
    throw new Error(message);
  };
  function inspect(index: number) {
    const rows = disk.exec("SELECT k, v FROM _ember_rt_meta ORDER BY k").toArray();
    const j = JSON.parse(String(rows[0]?.v));
    world.note(`range creation cut=${cut} step=${index} ${JSON.stringify(rows)}`);
    if (rows[0]?.k !== "range:creation" || j.id !== key.id || j.shard !== key.shard || j.schema !== key.schema ||
        j.plan !== key.plan || j.phase !== ["claim", "stage", "activate", "published"][index] ||
        j.copy !== (index >= 2 ? copy : null) || rows.length !== (index === 3 ? 3 : 1))
      throw new Error("unexpected durable creation step");
    if (index === 3) {
      const m = rt.readRangeMap(driver(), name, key.shard);
      const e = m.entries[0]!;
      if (m.generation !== 1 || m.version !== 1 || m.entries.length !== 1 ||
          e.lo !== 0 || e.hi !== 65536 || e.owner !== 1 || e.epoch !== 1) throw new Error("wrong initial range");
    }
  }
  try {
    const steps = [() => begin(key.id)];
    const loseStage = world.seed % 32 === 0;
    let staged: CreationJournal | undefined, activation: CreationJournal | undefined;
    for (let i = 0; i < 4; i++) {
      if (i === 1) {
        const granted = await claim(begin(uuid(6)));
        steps.push(() => ack(granted));
      }
      if (i >= 2) {
        const request = begin(uuid(6));
        if (i === 2) staged = request;
        else activation = request;
        if ((i === 2) === loseStage) {
          onOwner(request, i === 2 ? uuid(7) : undefined);
          owner.lose();
          checkAdmission(false);
        }
        onOwner(request, i === 2 ? copy : undefined);
        owner.flush(); // Lose the reply. Only the replay reaches the directory.
        try {
          rt.initialOwnerTurn(ownerDriver(), home, rt.changedApp, request, () => uuid(8));
          throw new Error("rebound staged placement");
        } catch (e) {
          if ((e as Error).message !== "Conflicting initial owner placement" || owner.dirty) throw e;
        }
        const response = onOwner(request);
        if (response.kind === "claimed" || response.copy !== copy || owner.dirty) throw new Error("owner replay changed storage");
        checkAdmission(i === 3);
        steps.push(() => ack(response));
        world.note(`initial owner ${i} ${JSON.stringify(response)}`);
      }
      const step = steps[i]!;
      if (cut === i) {
        if (i === 0) begin(uuid(3));
        else step();
        disk.lose();
        if (i) inspect(i - 1);
        else if (disk.exec("SELECT name FROM sqlite_master WHERE name = '_ember_rt_meta'").toArray().length)
          throw new Error("lost journal survived");
      }
      step();
      disk.flush();
      inspect(i);
      if (i === 0) rejected(stage, "staged before catalog admission");
      if (i === 2) rejected({ ...stage, kind: "activated", copy: uuid(4) }, "activated another owner copy");
      const replay = i === 0 ? begin(uuid(5)) : random.pick(steps.slice(1, i + 1))();
      if (disk.dirty || replay.id !== key.id) throw new Error("creation replay changed the journal");
    }
    // Lose the published owner entirely. A delayed stage can create a new
    // inaccessible copy. The original activation must not let that copy serve.
    owner.close();
    owner = new Disk();
    onOwner(staged!, uuid(8));
    owner.flush();
    let refused = false;
    try { onOwner(activation!); } catch (e) {
      if ((e as Error).message !== "Conflicting initial owner request") throw e;
      refused = true;
    }
    if (!refused || owner.dirty) throw new Error("reactivated replacement storage");
    checkAdmission(false);
    world.count(loseStage ? "range lost stage" : "range lost activation");
    world.count("range creation cut " + cut);
    await checkProvision(world, rt, key.shard, uuid);
  } finally {
    owner.close();
    disk.close();
  }
}

// Drive the actual retry loop separately from the individual crash cuts above.
// The host loses a durable reply and substitutes a late stage for an activation.
// Only one bucket is populated. Empty peers must still be visited. Compare
// the result with the journal and the SQLite image, independently of routing.
async function checkCatalogInventory(world: World, rt: RangeRuntime, bucket: Bucket, disk: Disk,
  pin: CatalogScope, publication: CreationJournal, uuid: (i: number) => string) {
  const unused = (): never => { throw new Error("inventory invoked a handler"); };
  const { inspectCatalog } = rt.rpc(publication, { verifier: { verify: unused }, admit: unused }, () => world.now);
  const pins = Array.from({ length: pin.n }, (_, b) =>
    b === pin.bucket ? pin : { ...pin, bucket: b, storage: uuid(100 + b) });
  const seen = new Set<number>();
  const read = async (scope: CatalogScope, after: string | null): Promise<InventoryPage> => {
    if (after !== null) throw new Error("unexpected inventory continuation");
    seen.add(scope.bucket);
    return scope.bucket === pin.bucket ? bucket.rangeInventory(scope, after) : { scope, after, root: originalRoot, held: false, rows: [] };
  };
  const root = (buckets: number[], id = originalRoot) => ({
    id: originalRoot, read: async (kind: string) => ({ id, kind, record: pin, buckets }),
  });
  const authority = root([pin.bucket]);
  const stats = await inspectCatalog(pins, read, authority);
  if (stats.split !== 1 || stats.ordinary !== 0 || stats.pages !== pin.n || seen.size !== pin.n || disk.dirty)
    throw new Error("incomplete range catalog inspection");
  async function reject(check: () => Promise<unknown>, expected: string, failure: string) {
    try { await check(); } catch (e) {
      if ((e as Error).message === expected) return;
      throw e;
    }
    throw new Error(failure);
  }
  await reject(() => inspectCatalog(pins, async (scope, after) => ({ scope, after, root: originalRoot, held: false, rows: [] }), authority),
    "Missing range catalog claim", "inventory accepted missing tenant");
  await reject(() => inspectCatalog(pins, read, root([])),
    "Missing range root occupancy", "inventory accepted hidden hold");
  await reject(() => inspectCatalog(pins, read, root([pin.bucket], otherRoot)),
    "Wrong range inventory root", "inventory accepted replacement root");
  await reject(() => inspectCatalog(pins, async (scope, after) => ({
    ...await read(scope, after), root: scope.bucket === pin.bucket ? originalRoot : otherRoot,
  }), authority), "Wrong range inventory bucket evidence", "inventory accepted stale bucket root");
  for (const table of ["_ember_dir_shards", "_ember_range_claims", "_ember_range_reservations", "_ember_dir_kinds"]) {
    disk.exec("DELETE FROM " + table);
    await reject(() => inspectCatalog(pins, read, authority), table === "_ember_dir_kinds" ?
      "Missing range inventory hold" : "Incomplete range inventory records", "inventory accepted missing record");
    disk.lose();
  }
  const rival = rt.catalogIdentity({ ...publication, id: uuid(25) });
  disk.exec("UPDATE _ember_range_reservations SET identity = ?", rival);
  await reject(() => inspectCatalog(pins, read, authority), "Invalid range inventory records", "inventory accepted rival copy");
  disk.exec("UPDATE _ember_range_claims SET identity = ?", rival);
  await reject(() => inspectCatalog(pins, read, authority), "Unexpected range catalog claim", "inventory accepted rival claim");
  disk.lose();
  world.count("range catalog inventory");
}

async function checkProvision(world: World, rt: RangeRuntime, shard: string, uuid: (i: number) => string) {
  const dir = new Disk(), catalog = new Disk(), old = new Disk(), owner = new Disk();
  const driver = (d: Disk) => new rt.DoSqlDriver({ sql: d, transactionSync: d.transactionSync.bind(d) });
  const name = rt.rangeDirectoryName(shard);
  const home = rt.rangeOwnerName({ shard, generation: 1, owner: 1 });
  const phases = ["claim", "stage", "activate"];
  const cut = phases[(world.seed / 16) % 3]!;
  const lost = new Error("lost " + cut);
  try {
    const { deployment, pin } = await enroll(rt, catalog, { layout: "buckets", n: 32, incarnation: "one",
      environment: "sim", bucket: bucketOf(shard, 32), storage: uuid(21), kind: "org", schema: rt.ownerApp.schema.manifest.version }, world);
    const bucket = openBucket(rt, catalog, deployment, true, () => originalRoot);
    catalog.flush();
    let dropped = false, stale = false, sent = false, started = false;
    let staged: CreationAck | undefined;
    const calls: string[] = [];
    function check(j: CreationJournal) {
      dir.flush();
      const rows = dir.exec("SELECT k, v FROM _ember_rt_meta").toArray();
      if (rows.length !== 1 || rows[0]?.k !== "range:creation" || rows[0].v !== JSON.stringify(j) ||
          j.id !== uuid(22) || j.shard !== shard) throw new Error("wrong journal at send");
      world.note("provision " + cut + " " + j.phase);
    }
    function deliver(j: CreationJournal, ack: CreationAck) {
      if (!dropped && j.phase === cut) {
        dropped = true;
        throw lost;
      }
      if (j.phase === "activate" && !stale) {
        stale = true;
        return staged!;
      }
      return ack;
    }
    const run = () => rt.provisionRange(driver(dir), name, shard, pin, {
      async probe(target, scope, j) {
        check(j);
        if (target !== shard || sent) throw new Error("wrong old-name probe");
        sent = true;
        return rt.probeLegacyShard(driver(old), target, scope, j);
      },
      async claim(b, j, proof) {
        check(j);
        if (!sent || b !== pin.bucket) throw new Error("wrong catalog target");
        sent = false;
        calls.push(j.phase);
        const ack = await bucket.claimRange(2, j, proof);
        if (!ack.ok) throw new Error("provision refused");
        if (dropped && catalog.dirty) throw new Error("claim replay wrote after reply loss");
        catalog.flush();
        return deliver(j, ack);
      },
      async owner(target, j) {
        if (stale) throw new Error("accepted stale stage reply");
        check(j);
        if (target !== home) throw new Error("wrong first owner");
        calls.push(j.phase);
        const ack = rt.initialOwnerTurn(driver(owner), target, rt.ownerApp, j, () => uuid(23));
        if (dropped && j.phase === cut && owner.dirty) throw new Error("owner replay wrote after reply loss");
        owner.flush();
        if (j.phase === "stage") staged = ack;
        return deliver(j, ack);
      },
    }, () => {
      if (started) throw new Error("redrew provision identity");
      started = true;
      return uuid(22);
    });
    try { await run(); throw new Error("lost reply ignored"); }
    catch (e) { if (e !== lost) throw e; }
    // Lose only the reply. Discard volatile writes on both sides and inspect
    // the committed gap before a retry can hide it by finishing the work.
    dir.lose();
    catalog.lose();
    owner.lose();
    const row = dir.exec("SELECT k, v FROM _ember_rt_meta").one();
    const saved = JSON.parse(String(row.v));
    if (row.k !== "range:creation" || saved.phase !== cut || saved.copy !== (cut === "activate" ? uuid(23) : null))
      throw new Error("directory advanced on lost reply");
    if (catalog.exec("SELECT shards FROM _ember_dir_stats WHERE kind = 'org'").one().shards !== 1)
      throw new Error("missing committed claim after reply loss");
    if (cut !== "claim") {
      const binding = owner.exec("SELECT v FROM _ember_rt_meta WHERE k = 'range:binding'").one();
      const stored = JSON.parse(String(binding.v));
      if (stored.id !== uuid(22) || stored.copy !== uuid(23) || stored.state !== (cut === "activate" ? "serving" : "staging"))
        throw new Error("wrong committed owner after reply loss");
    }
    try { await run(); throw new Error("stale reply ignored"); }
    catch (e) { if ((e as Error).message !== "Unexpected range creation reply" || !stale) throw e; }
    dir.lose();
    const result = await rt.provisionRange(driver(dir), name, shard, pin, {
      probe: unexpected, claim: unexpected,
      async owner(target, j) {
        check(j);
        if (target !== home || j.phase !== "activate" || j.copy !== uuid(23)) throw new Error("wrong resumed activation");
        calls.push(j.phase);
        return rt.initialOwnerTurn(driver(owner), target, rt.ownerApp, j, unexpected);
      },
    }, unexpected);
    const expected = phases.flatMap(p => p === cut ? [p, p] : [p]).concat("activate");
    if (!result.ok || calls.join() !== expected.join() || old.dirty || owner.dirty || catalog.dirty)
      throw new Error("wrong provision replay");
    dir.flush();
    const again = await rt.provisionRange(driver(dir), name, shard, pin,
      { probe: unexpected, claim: unexpected, owner: unexpected }, unexpected);
    if (!again.ok || dir.dirty || JSON.stringify(again.map) !== JSON.stringify(rt.readRangeMap(driver(dir), name, shard)) ||
        JSON.stringify(again.map) !== JSON.stringify(result.map)) throw new Error("changed published map");
    world.count("range provision lost " + cut);

    // Pin the actual durable choice, then keep the route warm while changing
    // only the receiving copy. Neither the physical name nor the epoch changes.
    const publication = { plan: "single-v1", shard, schema: pin.schema, id: uuid(22), phase: "published", copy: uuid(23) } as const;
    const expectedPin = JSON.stringify(publication);
    if (JSON.stringify(result.publication) !== expectedPin || JSON.stringify(again.publication) !== expectedPin)
      throw new Error("wrong first publication");
    await checkCatalogInventory(world, rt, bucket, catalog, pin, publication, uuid);
    const other = { ...publication, copy: uuid(24) };
    try {
      rt.readPublishedRange(driver(dir), name, other);
      throw new Error("directory accepted different copy");
    } catch (e) {
      if ((e as Error).message !== "Unexpected range publication") throw e;
    }
    let loads = 0, sends = 0;
    const router = new rt.RangeRouter(async (target, logical) => {
      if (target !== name || logical !== shard) throw new Error("wrong first query directory");
      loads++;
      return rt.readPublishedRange(driver(dir), target, result.publication);
    }, () => world.now);
    const worker = rt.reader(result.publication), receiver = rt.reader(again.publication);
    const id = makeIdMicros("root", world.now * 1000, world.random("first root query").next);
    const subject = "reader:" + world.seed;
    const input = { shard, generation: 1, fn: "roots:get", time: world.now, args: JSON.stringify({ id }) };
    // A new call owns its input. Keep the mutable-input fault isolated to checkRootQuery.
    const query = (sender = worker) => sender.dispatch(router, { ...input }, { subject }, async (target, route, request) => {
      if (target !== home) throw new Error("wrong first query target");
      sends++;
      return receiver.receive(driver(owner), target, route, request, { subject });
    });
    for (let i = 0; i < 2; i++) {
      const reply = await query();
      if (!reply.ok || reply.value !== JSON.stringify({ n: null, time: world.now, subject }) || owner.dirty || dir.dirty)
        throw new Error("wrong first query answer");
    }
    try {
      await query(rt.reader(other));
      throw new Error("accepted different query publication");
    } catch (e) {
      if ((e as Error).message !== "Mismatched range query") throw e;
    }
    if (owner.dirty || dir.dirty) throw new Error("publication mismatch wrote data");
    const { retry, op, original } = await checkPublishedMutation(world, rt, router, owner, home, result.publication, again.publication, id);
    await checkRpc(world, rt, result.publication, driver(dir), driver(owner), name, home, op, original);
    await checkSharedRpc(world, rt, result.publication, driver(dir), driver(owner), op, uuid);
    await checkChild(world, rt, result.publication, dir, owner, name, home, id);
    const after = await query();
    if (!after.ok || after.value !== JSON.stringify({ n: 3, time: world.now, subject }) || owner.dirty || dir.dirty)
      throw new Error("wrong published root after replay");
    const preflight = (pin: CreationJournal, changed = false) => rt.rpc(pin, {
      verifier: { verify: unexpected }, admit: unexpected,
    }, () => world.now, changed).preflight;
    const target = { shard, generation: 1, owner: 1 };
    const inspectOwner = (changed = false) => preflight(publication, changed)(localObject(home, owner), rangeNamespace, target);
    const inspectDirectory = (pin: CreationJournal) => preflight(pin)(localObject(name, dir), rangeNamespace, shard);
    function mustStop(check: () => void, reason: string, symptom: string) {
      try { check(); } catch (e) {
        if ((e as Error).message === reason && !dir.dirty && !owner.dirty) return;
        throw e;
      }
      throw new Error(symptom);
    }
    inspectDirectory(publication);
    inspectOwner();
    if (owner.dirty || dir.dirty) throw new Error("deployment check wrote data");
    mustStop(() => inspectDirectory(other), "Unexpected range publication", "preflight missed different directory copy");
    mustStop(() => inspectOwner(true), "Wrong published mutation placement", "preflight missed placement change");
    const local = JSON.parse(String(owner.exec("SELECT v FROM _ember_rt_meta WHERE k = 'range:binding'").one().v));
    owner.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'range:binding'", JSON.stringify({ ...local, copy: other.copy }));
    owner.flush();
    try {
      await query();
      throw new Error("served replacement copy");
    } catch (e) {
      if ((e as Error).message !== "Wrong published range owner") throw e;
    }
    try {
      await retry();
      throw new Error("replayed replacement copy");
    } catch (e) {
      if ((e as Error).message !== "Wrong published range owner") throw e;
    }
    if (owner.dirty || dir.dirty || loads !== 1 || sends !== 5) throw new Error("wrong first query trace");
    mustStop(inspectOwner, "Wrong published range owner", "preflight missed owner replacement");
    // Restore the correct copy but remove only one generation of retained results.
    owner.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'range:binding'", JSON.stringify(local));
    const table = owner.exec("SELECT name FROM sqlite_master WHERE name GLOB '_ember_range_results_*' ORDER BY name LIMIT 1").one().name;
    if (typeof table !== "string" || !/^_ember_range_results_[0-9]+$/.test(table)) throw new Error("missing outcome table");
    owner.exec("DROP TABLE " + table);
    owner.flush();
    mustStop(inspectOwner, "Invalid outcome generations", "preflight missed lost outcome history");
    world.count("range preflight");
    world.count("range published mutation");
    world.count("range published query");
  } finally {
    for (const disk of [dir, catalog, old, owner]) disk.close();
  }
  function unexpected(): never { throw new Error("unexpected provision retry"); }
}

// The caller loses a committed response, then a later edit changes the row.
// Read the disk independently and require the first bytes after a token refresh.
async function checkPublishedMutation(world: World, rt: RangeRuntime, router: InstanceType<RangeRuntime["RangeRouter"]>,
  owner: Disk, home: string, from: CreationJournal, to: CreationJournal, id: string) {
  const worker = rt.writer(from), receiver = rt.writer(to);
  const subject = "writer:" + world.seed;
  // A and B have identical legacy spellings. Keep A on its original key.
  const split = world.seed % 32 !== 0;
  const original = split ? { subject, issuer: "sim" } : { subject };
  const legacy = split ? "sim|" + subject : subject;
  const alternate = split ? { subject: legacy } : { subject, issuer: "" };
  const op = { shard: from.shard, generation: 1, fn: "roots:bump", time: world.now, args: JSON.stringify({ id }),
    clientId: "tab", mid: "1", seed: world.seed };
  let sends = 0;
  const invoke = (input: typeof op, rev: number, verified = rev, sender = worker, principal = original, destination = receiver) =>
    sender.dispatch(router, input, { ...principal, claims: { rev } }, async (target, route, request) => {
      if (target !== home || (principal === original && request.op.identity !== legacy))
        throw new Error("wrong first mutation target");
      sends++;
      return destination.receive(new rt.DoSqlDriver({ sql: owner, transactionSync: owner.transactionSync.bind(owner) }),
        target, route, request, { ...principal, claims: { rev: verified } });
    });
  const count = () => owner.exec("SELECT n FROM roots WHERE _id = ?", id).one().n;
  const answer = (n: number) => JSON.stringify({ n, subject });
  const first = await invoke(op, 1);
  if (!first.ok || first.value !== answer(1) || !owner.dirty) throw new Error("wrong published insert");
  owner.flush();
  owner.lose();
  if (count() !== 1) throw new Error("lost published insert");
  const next = { ...op, mid: "2" };
  try {
    await invoke({ ...op, mid: "3", args: JSON.stringify({ id, fail: true }) }, 1);
    throw new Error("published abort returned");
  } catch (e) {
    if ((e as Error).message !== "abort published patch") throw e;
  }
  if (count() !== 1) throw new Error("published abort kept patch");
  const second = await invoke(next, 1);
  if (!second.ok || second.value !== answer(2)) throw new Error("wrong published patch");
  owner.flush();
  owner.lose();
  const retry = () => invoke(op, 2);
  const replay = await retry();
  if (!replay.ok || replay.value !== answer(1) || count() !== 2 || owner.dirty)
    throw new Error("wrong published replay");
  try {
    await invoke(op, 2, 1);
    throw new Error("accepted different mutation claims");
  } catch (e) {
    if ((e as Error).message !== "Mismatched published mutation") throw e;
  }
  const other = rt.writer({ ...from, id: "00000000-0000-4000-8000-000000000099" });
  try {
    await invoke(op, 2, 2, other);
    throw new Error("accepted different mutation publication");
  } catch (e) {
    if ((e as Error).message !== "Mismatched published mutation") throw e;
  }
  if (owner.dirty || sends !== 6) throw new Error("wrong published mutation trace");

  // Same row, client, mid, time and seed. The second principal must perform
  // its own increment. After a restart both must replay only their own result.
  sends = 0;
  const secondCaller = (rev: number) => invoke(op, rev, rev, worker, alternate);
  const expected = JSON.stringify({ n: 3, subject: alternate.subject });
  const third = await secondCaller(1);
  if (!third.ok || third.value !== expected || !owner.dirty || count() !== 3)
    throw new Error(split ? "merged issuer boundary" : "merged empty issuer");
  owner.flush();
  owner.lose();
  const a = await retry(), b = await secondCaller(2);
  if (!a.ok || a.value !== answer(1) || !b.ok || b.value !== expected || count() !== 3 || owner.dirty || sends !== 3)
    throw new Error("changed principal replay");
  // Both versions still select the same token for this particular request.
  // Only the declaration order of the two ids on items:edit changed.
  const changed = rt.writer(from, true);
  for (const both of [false, true]) {
    try {
      await invoke(op, 2, 2, changed, original, both ? rt.writer(to, true) : receiver);
      throw new Error(both ? "ignored durable placement" : "ignored peer placement");
    } catch (e) {
      const expected = both ? "Wrong published mutation placement" : "Mismatched published mutation";
      if ((e as Error).message !== expected || owner.dirty || count() !== 3) throw e;
    }
  }
  world.count("range placement drift");
  world.count(split ? "range principal separator" : "range principal empty issuer");
  return { retry, op, original };
}

// Replay the retained first increment through a new Worker. Distinguish the
// current row from the original answer. Expire only the receiving peer's clock.
async function checkRpc(world: World, rt: RangeRuntime, pin: CreationJournal, dir: SqlDriver, owner: SqlDriver,
  directory: string, home: string, op: Omit<Invocation, "identity">,
  original: { subject: string; issuer?: string }) {
  const exp = Math.floor(world.now / 1000) + 10;
  let clock = world.now, loads = 0, sends = 0;
  let revoked = "", refused = "", expireDuringAdmission = false;
  const auth = (side: "worker" | "owner") => ({
    verifier: {
      async verify(credential: string, opts?: { sensitive?: boolean }) {
        if (credential !== "live" || (opts?.sensitive && revoked === side)) return null;
        return { ...original, exp };
      },
    },
    async admit() {
      if (side === "owner" && expireDuringAdmission) clock = exp * 1000;
      return refused !== side;
    },
  });
  const remote = rt.rpc({ ...pin }, auth("owner"), () => clock);
  const maps = remote.object(dir, directory), data = remote.object(owner, home);
  let skew = false;
  const http = { request: new Request("https://app.test/api/mutation", { headers: { "cf-connecting-ip": "192.0.2.9" } }),
    env: {}, ctx: { waitUntil() { throw new Error("unexpected background work"); } } };
  let appCalls = 0, appRefuses = false, expireInApp = false, workerClock = world.now;
  const client = rt.rpc(pin, auth("worker"), () => workerClock, false, async (who, request) => {
    appCalls++;
    if (who?.subject !== original.subject || request.shard !== pin.shard || request.via !== "http" || request.ipKey !== "192.0.2.9")
      throw new Error("wrong app admission context");
    // Cross expiry here. The owner below probes equality independently.
    if (expireInApp) workerClock = exp * 1000 + 1;
    return !appRefuses;
  }).worker(target => ({
    publishedMap(expected) {
      if (target !== directory) throw new Error("wrong RPC directory");
      loads++;
      return maps.publishedMap(expected);
    },
    publishedCall(call) {
      if (target !== home) throw new Error("wrong RPC owner");
      sends++;
      return data.publishedCall(skew ? { ...call, codeVersion: "older" } : call);
    },
  }));
  try {
    await maps.publishedMap({ codeVersion: "sim-v1", publication: JSON.stringify({ ...pin, id: "00000000-0000-4000-8000-000000000099" }) });
    throw new Error("accepted foreign directory deployment");
  } catch (e) {
    if ((e as Error).message !== "Wrong range directory deployment") throw e;
  }
  const { shard, generation, time, args } = op;
  const current = await client.query({ shard, generation, time, args, fn: "roots:get" }, "live", http);
  if (!current.ok || current.value !== JSON.stringify({ n: 3, time, subject: original.subject }))
    throw new Error("wrong RPC query");
  const retry = () => client.mutation(op, "live", http);
  skew = true;
  try {
    await retry();
    throw new Error("replay across code versions");
  } catch (e) {
    if ((e as Error).message !== "Wrong range owner deployment") throw e;
  }
  skew = false;
  const reply = await retry();
  if (!reply.ok || reply.value !== JSON.stringify({ n: 1, subject: original.subject }))
    throw new Error("wrong RPC replay");
  async function denied(symptom: string, deliveries: number) {
    const before = sends;
    try {
      await retry();
      throw new Error(symptom);
    } catch (e) {
      if ((e as Error).message !== "Range call denied") throw e;
    }
    if (sends !== before + deliveries) throw new Error("wrong RPC refusal site");
  }
  appRefuses = true;
  try {
    await retry();
    throw new Error("replay despite app refusal");
  } catch (e) {
    if ((e as { code?: string }).code !== "shard_refused") throw e;
  }
  appRefuses = false;
  expireInApp = true;
  await denied("replay after expiry in app admission", 0);
  expireInApp = false;
  workerClock = world.now;
  if (Number(loads) !== 1 || Number(sends) !== 3 || appCalls !== 5) throw new Error("wrong app admission trace");
  world.count("range app admission");
  for (const side of ["worker", "owner"]) {
    const deliveries = side === "worker" ? 0 : 1;
    revoked = side;
    await denied("replay after revocation at " + side, deliveries);
    revoked = "";
    refused = side;
    await denied("replay despite refusal at " + side, deliveries);
    refused = "";
  }
  clock = exp * 1000;
  await denied("replay at credential expiry", 1);
  clock = world.now;
  expireDuringAdmission = true;
  await denied("replay after slow admission", 1);
  if (loads !== 1 || sends !== 7) throw new Error("wrong RPC trace");
  const { query, mutation } = client.metrics();
  if (query.calls !== 1 || query.loads !== loads || query.hits !== 0 || query.ownerCalls !== 1 ||
      mutation.calls !== 6 || mutation.loads !== 0 || mutation.joins !== 0 || mutation.hits !== 1 ||
      mutation.ownerCalls !== sends - 1 || mutation.refreshes !== 0 || mutation.refreshLoads !== 0)
    throw new Error("wrong private RPC counters");
  world.count("range private RPC");
}

// Reuse the populated tenant and create an empty peer with a synthetic
// catalog acknowledgement. An identical point has different answers.
async function checkSharedRpc(world: World, rt: RangeRuntime, first: CreationJournal, dir: SqlDriver, owner: SqlDriver,
  op: Omit<Invocation, "identity">, uuid: (i: number) => string) {
  const directory = new Disk(), data = new Disk();
  const driver = (d: Disk) => new rt.DoSqlDriver({ sql: d, transactionSync: d.transactionSync.bind(d) });
  const shard = "org:empty", name = rt.rangeDirectoryName(shard);
  const home = (shard: string) => rt.rangeOwnerName({ shard, generation: 1, owner: 1 });
  const now = () => world.now;
  // Use the opposite tenant as the credential. Only the verified claim selects the shard.
  const auth = { verifier: { async verify(subject: string) {
    const org = subject === "empty" ? "new" : subject === "new" ? "empty" : undefined;
    return { subject, exp: Math.floor(world.now / 1000) + 10, ...(org && { claims: { org } }) };
  } }, async admit() { return true; } };
  try {
    const d = driver(directory), o = driver(data);
    const claim = rt.beginCreation(d, name, shard, first.schema, () => uuid(31));
    let second = rt.acknowledgeCreation(d, name, { ...claim, ok: true, kind: "claimed" });
    directory.flush();
    for (const phase of ["stage", "activate"]) {
      if (second.phase !== phase) throw new Error("unexpected second tenant phase");
      const ack = rt.initialOwnerTurn(o, home(shard), rt.ownerApp, second, () => uuid(32));
      data.flush();
      second = rt.acknowledgeCreation(d, name, ack);
      directory.flush();
    }
    const pins = world.seed % 32 ? [second, first] : [first, second];
    try {
      rt.rpc([...pins, first], auth, now);
      throw new Error("accepted duplicate publication");
    } catch (e) {
      if ((e as Error).message !== "Duplicate range publication") throw e;
    }
    let refuseRead = false;
    const ownerAuth = { ...auth, async admit() { return !refuseRead; } };
    const a = rt.rpc(first, ownerAuth, now), b = rt.rpc(second, ownerAuth, now);
    const maps = new Map([
      [rt.rangeDirectoryName(first.shard), { pin: first, peer: a.object(dir, rt.rangeDirectoryName(first.shard)) }],
      [name, { pin: second, peer: b.object(d, name) }],
    ]);
    const owners = new Map([[home(first.shard), a.object(owner, home(first.shard))], [home(shard), b.object(o, home(shard))]]);
    let loads = 0, calls = 0;
    const writes: Invocation[] = [];
    let flushed = 0;
    const client = rt.rpc(pins, auth, now).worker(target => ({
      publishedMap(version) {
        const entry = maps.get(target);
        if (!entry || version.publication !== JSON.stringify(entry.pin)) throw new Error("crossed directory publications");
        loads++;
        return entry.peer.publishedMap(version);
      },
      async publishedCall(call) {
        const peer = owners.get(target);
        if (!peer || target !== home(call.route.shard)) throw new Error("wrong shared owner");
        calls++;
        if (call.kind === "query") return peer.publishedCall(call);
        writes.push(structuredClone(call.request.op));
        if (writes.length === 1) return { ok: false, code: "WrongRange" };
        const reply = await peer.publishedCall(call);
        if (reply.ok && reply.value !== null && data.dirty) {
          data.flush();
          if (++flushed === 3) throw new Error("lost committed HTTP mutation reply");
        }
        return reply;
      },
    }));
    const ask = async (pin: CreationJournal, subject: string) => {
      const reply = await client.query({ shard: pin.shard, generation: 1, time: op.time, args: op.args, fn: "roots:get" }, subject);
      const n = pin === first ? 3 : null;
      if (!reply.ok || reply.value !== JSON.stringify({ n, time: op.time, subject }))
        throw new Error("wrong shared point");
    };
    await Promise.all([ask(first, "ann"), ask(second, "ann"), ask(first, "bob")]);
    await ask(second, "bob");
    if (loads !== 2 || calls !== 4 || data.dirty || directory.dirty) throw new Error("wrong shared cache trace");
    const { query, mutation } = client.metrics();
    if (query.calls !== 4 || query.loads !== loads || query.joins !== 1 || query.hits !== 1 ||
        query.refreshes !== 0 || query.refreshLoads !== 0 || query.ownerCalls !== calls ||
        query.lastRanges !== 1 || mutation.calls !== 0 || mutation.ownerCalls !== 0)
      throw new Error("wrong shared cache counters");
    world.count("range shared Worker");

    const byClaim = { generation: 1, time: op.time, args: op.args, fn: "roots:byClaim" };
    const argument = { ...byClaim, fn: "roots:byArgument", args: JSON.stringify({ ...JSON.parse(op.args), tenant: "empty" }) };
    // The same credential names the populated tenant by claim, while the argument
    // selects the empty one. An explicit conflict must fail before either RPC.
    for (const [input, explicit] of [[byClaim, second.shard], [argument, first.shard]] as const) {
      try {
        await client.query({ ...input, shard: explicit }, "empty");
        throw new Error("overrode conflicting query shard");
      } catch (e) {
        if ((e as { code?: string }).code !== "WrongShard") throw e;
      }
    }
    try {
      await client.query({ ...byClaim, fn: "roots:get" }, "empty");
      throw new Error("guessed tenant for unbound query");
    } catch (e) {
      if ((e as Error).message !== "Missing range query shard") throw e;
    }
    if (loads !== 2 || calls !== 4) throw new Error("routed conflicting query shard");
    const answers = await Promise.allSettled([
      client.query(byClaim, "empty"), client.query(argument, "empty"), client.query(byClaim, "new"),
    ]);
    for (const [i, answer] of answers.entries()) {
      if (answer.status === "rejected") {
        if (answer.reason?.code === "WrongShard") throw new Error("derived query disagreed with verified binding");
        throw answer.reason;
      }
      if (!answer.value.ok || answer.value.value !== (i === 0 ? "3" : "null")) throw new Error("wrong derived query tenant");
    }
    const totals = client.metrics().query;
    if (totals.hits !== 4 || totals.calls !== 7 || totals.ownerCalls !== 7 || totals.loads !== 2 ||
        loads !== totals.loads || Number(calls) !== totals.ownerCalls || data.dirty || directory.dirty)
      throw new Error("wrong derived query traffic");
    world.count("range derived query");

    const post = (body: object, suffix = "") => client.fetch(new Request("https://app.test/api/query" + suffix, {
      method: "POST", headers: { authorization: "Bearer empty" }, body: JSON.stringify(body),
    }), {}, { waitUntil() { throw new Error("unexpected HTTP background work"); } });
    const request = { fn: byClaim.fn, args: JSON.parse(byClaim.args) };
    const conflict = await post({ ...request, shard: second.shard });
    if (conflict.status !== 400 || (await conflict.json()).error?.code !== "WrongShard")
      throw new Error("HTTP ignored conflicting tenant");
    const injected = await post({ ...request, generation: 1 });
    if (injected.status !== 400 || (await injected.json()).error?.code !== "bad_request")
      throw new Error("HTTP accepted caller generation");
    const invalid = await post({ ...request.args, tenant: { toString: null } }, "/roots%3AbyArgument?shard=org:empty");
    if (invalid.status !== 400 || (await invalid.json()).error?.code !== "bad_shard")
      throw new Error("HTTP coerced a routing argument");
    refuseRead = true;
    const denied = await post(request);
    refuseRead = false;
    if (denied.status !== 403 || (await denied.json()).error?.code !== "shard_refused")
      throw new Error("HTTP lost owner refusal");
    const full = await post(request), empty = await post(JSON.parse(argument.args), "/roots%3AbyArgument");
    const got = await full.json(), absent = await empty.json();
    if (full.status !== 200 || empty.status !== 200 || got.ok !== true || got.value !== 3 ||
        absent.ok !== true || absent.value !== null) throw new Error("wrong HTTP point answer");
    const bounded = await post({ ...request, fn: "roots:bounded" });
    const result = await bounded.json();
    if (bounded.status !== 400 || bounded.headers.has("retry-after") || result.ok !== false ||
        result.error?.kind !== "app" || result.error.code !== "WrongRange" || result.error.status !== 409 ||
        result.error.message !== "Out of bounds" || result.error.data?.$int64 !== "3")
      throw new Error("HTTP lost application error");
    for (const sql of [true, false]) {
      const response = await post({ fn: "roots:refused", args: { ...request.args, sql } });
      const { ok, error } = await response.json();
      if (response.status !== 400 || response.headers.has("retry-after") || ok !== false || error?.kind !== undefined ||
          error?.code !== (sql ? "SplitSql" : "RangeCoordinatorRequired") ||
          error.data?.operation !== (sql ? "ctx.db.sql" : "scan"))
        throw new Error("HTTP lost range refusal");
    }
    const after = client.metrics().query;
    if (after.hits !== 6 || after.calls !== 13 || after.ownerCalls !== 13 || after.loads !== 2 || after.refreshes !== 0 ||
        loads !== after.loads || Number(calls) !== after.ownerCalls || data.dirty || directory.dirty)
      throw new Error("wrong HTTP point traffic");
    world.count("range HTTP query");

    // The empty tenant has the same point id. A stale refusal precedes
    // execution. The last answer disappears after the owner's flush.
    const write = () => client.fetch(new Request("https://app.test/api/mutation", {
      method: "POST", headers: { authorization: "Bearer new" },
      body: JSON.stringify({ fn: "roots:post", args: request.args, shard }),
    }), {}, { waitUntil() { throw new Error("unexpected HTTP background work"); } });
    const firstWrite = await write();
    if (firstWrite.status !== 200 || (await firstWrite.json()).value !== 1 ||
        writes.length !== 2 || JSON.stringify(writes[0]) !== JSON.stringify(writes[1]))
      throw new Error("HTTP changed the invocation during refresh");
    const nextWrite = await write();
    if (nextWrite.status !== 200 || (await nextWrite.json()).value !== 2 || writes[2]?.mid === writes[0]!.mid)
      throw new Error("HTTP reused a previous POST");
    const lost = await write();
    const counted = client.metrics().mutation;
    if (flushed !== 3 || lost.status !== 503 || (await lost.json()).error?.code !== "unavailable" ||
        counted.calls !== 3 || counted.ownerCalls !== 4 || counted.refreshes !== 1 || counted.refreshLoads !== 1 ||
        counted.hits !== 1 || counted.loads !== 0 || Number(loads) !== 3 || Number(calls) !== 17 ||
        Number(writes.length) !== 4 || data.dirty || directory.dirty)
      throw new Error("HTTP mishandled a lost mutation reply");
    const saved = await client.query(byClaim, "new");
    if (!saved.ok || saved.value !== "3") throw new Error("wrong HTTP mutation count after lost reply");
    world.count("range HTTP mutation");
  } finally {
    directory.close();
    data.close();
  }
}

// Keep the child locator distinct from the parent's stored token. A fresh owner
// adapter on each delivery has to recover the original result from SQLite.
async function checkChild(world: World, rt: RangeRuntime, pin: CreationJournal, dir: Disk, owner: Disk,
  directory: string, home: string, root: string) {
  const assigned = stableHash(root) >>> 16;
  const locator = assigned ^ 1;
  const id = rt.rangeIds.makeRangeChild("item", world.now * 1000, world.random("published child").next, locator);
  const driver = (disk: Disk) => new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) });
  const auth = { verifier: { verify: async () => ({ subject: "member", exp: world.now / 1000 + 30 }) }, admit: async () => true };
  const peer = () => rt.rpc(pin, auth, () => world.now);
  let loads = 0, sends = 0;
  const client = peer().worker(target => ({
    publishedMap(expected) {
      if (target !== directory) throw new Error("wrong child directory");
      loads++;
      return peer().object(driver(dir), target).publishedMap(expected);
    },
    publishedCall(call) {
      if (target !== home || call.route.token !== locator) throw new Error("changed child locator");
      sends++;
      return peer().object(driver(owner), target).publishedCall(call);
    },
  }));
  const request = { shard: pin.shard, generation: 1, time: world.now };
  const read = () => client.query({ ...request, fn: "items:get", args: JSON.stringify({ id }) }, "live");
  const edit = (mid: string) => client.mutation({ ...request, fn: "items:edit", args: JSON.stringify({ id, root }),
    mid, clientId: "child", seed: world.seed }, "live");
  const expect = async (result: ReturnType<typeof edit>, value: string) => {
    const answer = await result;
    if (!answer.ok || answer.value !== value) throw new Error("wrong published child result");
  };
  await expect(read(), "null");
  await expect(edit("1"), "1");
  if (!owner.dirty) throw new Error("missing child write");
  owner.flush();
  owner.lose();
  const row = owner.exec("SELECT _token FROM items WHERE _id = ?", id).one();
  const f = owner.exec("SELECT assigned, deleted FROM _ember_range_forwards WHERE tbl = 'items' AND id = ?", id).one();
  if (row._token !== assigned || f.assigned !== assigned || f.deleted !== 0) throw new Error("wrong published child placement");
  await expect(edit("2"), "2");
  owner.flush();
  owner.lose();
  await expect(edit("1"), "1");
  await expect(read(), "2");
  if (owner.dirty) throw new Error("published child replay wrote");
  // Remove the forward temporarily. Replay must still work. A fresh call must
  // refuse the contradiction instead of reading or editing the misplaced row.
  owner.exec("DELETE FROM _ember_range_forwards WHERE tbl = 'items' AND id = ?", id);
  await expect(edit("1"), "1");
  for (const [kind, invoke] of [["query", read], ["mutation", () => edit("3")]] as const) {
    try {
      await invoke();
      throw new Error("ignored child proof on " + kind);
    } catch (e) {
      if ((e as Error).message !== "Inconsistent initial child placement") throw e;
    }
  }
  owner.lose();
  await expect(read(), "2");
  if (loads !== 1 || sends !== 9 || owner.dirty || dir.dirty) throw new Error("wrong published child trace");
  world.count("range published child");
}
