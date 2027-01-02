// Initial single-v1 owner only. The caller checks the guard at boot and accepts
// requests only from the admitted directory. No public RPC or implicit creation.
import { advanceOwner, creationJournal, EmberError, prepareRootStorage, pristineRangeStorage,
  type CreationAck, type CreationJournal, type InitialOwner, type RangeBinding, type RangeRoute } from "@freecorps/ember-server";
import { rangeMutationPlan } from "./range-placement.ts";
import { inspectRangeOutcomes, stageRangeOutcomes } from "./range-outcomes.ts";
import { rangeMetaDdl } from "./range-journal.ts";
import { rangeOwnerName } from "./ranges.ts";
import type { DoSqlDriver } from "./sql-driver.ts";

function binding({ plan, id, schema, shard, state, copy }: InitialOwner, placement: string):
  InitialOwner & RangeBinding & { placement: string } {
  return { plan, shard, id, schema, copy, state, generation: 1, owner: 1, epoch: 1, lo: 0, hi: 65536, placement };
}

function existing(db: DoSqlDriver) {
  const ddl = db.exec("SELECT sql FROM sqlite_master WHERE name = '_ember_rt_meta'").rows[0]?.sql;
  if (ddl !== rangeMetaDdl) throw new Error("Missing initial owner metadata");
  const raw = db.exec("SELECT v FROM _ember_rt_meta WHERE k = 'range:binding'").rows[0]?.v;
  if (typeof raw !== "string") throw new Error("Missing initial owner binding");
  const record = JSON.parse(raw) as InitialOwner & { placement: string };
  if (typeof record?.placement !== "string" || !/^[0-9a-f]{64}$/.test(record.placement) ||
      JSON.stringify(binding(record, record.placement)) !== raw)
    throw new Error("Unexpected initial owner binding");
  return record;
}

/** Snapshot the same single-v1 publication independently on each peer. */
export function bindPublication(publication: CreationJournal, schema: string) {
  const pin = creationJournal(publication);
  if (pin.phase !== "published" || pin.schema !== schema)
    throw new Error("Expected a published range for this schema");
  return {
    pin, stamp: JSON.stringify(pin),
    scope(request: { shard: string; generation: number }) {
      if (request.shard !== pin.shard || request.generation !== 1) throw new Error("Wrong published range scope");
    },
    route(route: RangeRoute) {
      if (route.shard !== pin.shard || route.generation !== 1 || route.version !== 1 ||
          route.owner !== 1 || route.epoch !== 1 || route.lo !== 0 || route.hi !== 65536)
        throw new Error("Expected the initial range route");
    },
  };
}

/** Inside the admitted turn. An object name and epoch alone would also
 * match a different creation or a replacement at the same physical name. */
export function checkPublishedOwner(db: DoSqlDriver, pin: CreationJournal, placement: string | null) {
  const local = existing(db);
  if (pin.phase !== "published" || local.state !== "serving" || local.plan !== pin.plan ||
      local.shard !== pin.shard || local.schema !== pin.schema || local.id !== pin.id || local.copy !== pin.copy)
    throw new Error("Wrong published range owner");
  if (placement !== null && local.placement !== placement) throw new Error("Wrong published mutation placement");
}

/** Repeated stage returns the original copy even after activation. Only a matching
 * activation changes admission. A lost owner cannot be activated by an old reply. */
export function initialOwnerTurn(db: DoSqlDriver, name: string | undefined, app: Parameters<typeof rangeMutationPlan>[0],
  request: CreationJournal, fresh: () => string = () => crypto.randomUUID()): CreationAck {
  if (db.readOnly) throw new EmberError(db.readOnly.code, db.readOnly.message, db.readOnly.data);
  const j = creationJournal(request);
  const { plan, shard, id } = j;
  if (name !== rangeOwnerName({ shard, generation: 1, owner: 1 }) || j.schema !== app.schema.manifest.version)
    throw new Error("Wrong initial owner or schema");
  const { placement, config: { schema } } = rangeMutationPlan(app);
  return db.transaction(() => {
    const before = pristineRangeStorage(db) ? null : existing(db);
    if (before && before.placement !== placement) throw new Error("Conflicting initial owner placement");
    const next = advanceOwner(before, j, fresh);
    if (!next) throw new Error("Conflicting initial owner request");
    prepareRootStorage(db, schema, shard, before ? "open" : "create");
    if (!before) {
      stageRangeOutcomes(db, Date.now());
      db.exec(rangeMetaDdl);
      db.exec("INSERT INTO _ember_rt_meta VALUES ('range:binding', ?)", JSON.stringify(binding(next, placement)));
    } else {
      inspectRangeOutcomes(db, Date.now());
      if (before !== next)
        db.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'range:binding'", JSON.stringify(binding(next, placement)));
    }
    return { ok: true, plan, shard, schema: j.schema, id, kind: j.phase === "stage" ? "staged" : "activated", copy: next.copy };
  });
}
