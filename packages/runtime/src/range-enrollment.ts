// First enrollment only (#225). All calls take local deployment data.
// The separate target of enableCatalog must come from a trusted, durable pin.
import { canEnableCatalog, sameDirLayout, validCatalogScope, type CatalogScope } from "@freecorps/ember-server";
import { GUARD_READ, isSavedHalfway } from "@freecorps/ember-server/turn-guard";
import type { DirBucket } from "./directory.ts";
import { DIR_MARKER } from "./directory-identity.ts";
import { checkCatalogTables, createCatalogTables } from "./range-catalog.ts";
import { isValidShardName } from "./shard-name.ts";

type Bucket = Pick<DirBucket, "db" | "b">;
type Deployment = Omit<CatalogScope, "storage">;
const marker = "range:storage";
const preparation = (kind: string) => "range:prepared:" + kind;
const enrollment = (kind: string) => "range:enrollment:" + kind;
const encode = (s: CatalogScope, enabled: boolean) => JSON.stringify([1, s.storage, s.kind, s.schema, enabled ? "enabled" : "pending"]);

function inspect({ db, b }: Bucket, deployment: Deployment, fresh?: () => string) {
  // The boot report is best effort. Require the adopted bucket's closed guard
  // and reread its history before the first write opens our own guard.
  if (db.savedHalfway || db.sql.exec(GUARD_READ).toArray()[0]?.open !== null || isSavedHalfway(db.sql))
    throw new Error("Invalid range bucket guard");
  if (deployment.bucket !== b || !isValidShardName(deployment.kind + ":a"))
    throw new Error("Invalid range bucket");
  const { layout, n, incarnation, environment, kind, schema } = deployment;
  const key = enrollment(kind), preparedKey = preparation(kind);
  const rows = db.sql.exec("SELECT k, v FROM _ember_rt_meta WHERE k IN ('rt_schema','dir_role','dir_layout','dir_state','root_do_id',?,?,?)",
    marker, preparedKey, key).toArray();
  const meta = new Map(rows.map(({ k, v }) => [k, v]));
  const record = meta.get("dir_layout"), root = meta.get("root_do_id");
  if (meta.get("rt_schema") !== DIR_MARKER || meta.get("dir_role") !== "bucket:" + b ||
      meta.has("dir_state") || typeof root !== "string" || !root ||
      typeof record !== "string" || !sameDirLayout(deployment, JSON.parse(record)))
    throw new Error("Expected an open adopted catalog bucket");

  const raw = meta.get(marker);
  let storage: string;
  if (raw === undefined) {
    if (!fresh || db.sql.exec("SELECT 1 FROM _ember_rt_meta WHERE k GLOB 'range:*' LIMIT 1").toArray().length)
      throw new Error("Missing range bucket identity");
    storage = fresh();
  } else {
    checkCatalogTables(db);
    storage = JSON.parse(String(raw)).storage;
  }
  const identity = JSON.stringify({ version: 1, environment, layout, n, incarnation, bucket: b, root, storage });
  const local = { environment, layout, n, incarnation, bucket: b, storage, kind, schema };
  if (!validCatalogScope(local) || (raw !== undefined && raw !== identity))
    throw new Error("Unexpected range bucket identity");
  // Keep the immutable preparation after activation. A delayed prepare must
  // never recreate one missing half and let an old enable succeed again.
  const entry = meta.get(key), prepared = meta.has(preparedKey);
  if (prepared !== meta.has(key)) throw new Error("Incomplete range enrollment");
  const enabled = entry === encode(local, true);
  const pending = encode(local, false);
  if (prepared && (meta.get(preparedKey) !== pending || (!enabled && entry !== pending)))
    throw new Error("Unexpected range enrollment");
  return { local, enabled, prepared, identity: raw === undefined ? identity : null };
}

/** An explicit preparation, never part of boot, lookup or recovery. A second
 * kind on this bucket uses the same storage UUID and needs its own pin. */
export function prepareCatalog(bucket: Bucket, deployment: Deployment, fresh: () => string = () => crypto.randomUUID()): CatalogScope {
  return bucket.db.transaction(() => {
    const { local, prepared, identity } = inspect(bucket, deployment, fresh);
    const insert = "INSERT INTO _ember_rt_meta (k, v) VALUES (?, ?)";
    if (identity) {
      createCatalogTables(bucket.db);
      bucket.db.sql.exec(insert, marker, identity);
    }
    if (!prepared) {
      bucket.db.sql.exec(insert, preparation(local.kind), encode(local, false));
      bucket.db.sql.exec(insert, enrollment(local.kind), encode(local, false));
    }
    return local;
  });
}

/** Recovery may observe an existing preparation, never create or repair it. */
export function readCatalogPreparation(bucket: Bucket, deployment: Deployment): CatalogScope | null {
  return bucket.db.transaction(() => {
    const { local, prepared } = inspect(bucket, deployment);
    return prepared ? local : null;
  });
}

export function enableCatalog(bucket: Bucket, deployment: Deployment, target: CatalogScope): boolean {
  return bucket.db.transaction(() => {
    const { local, prepared, enabled } = inspect(bucket, deployment);
    if (!canEnableCatalog(local, prepared ? local : null, target)) return false;
    if (!enabled) bucket.db.sql.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = ?", encode(local, true), enrollment(local.kind));
    return true;
  });
}

/** Call inside the guarded claim transaction, after occupancy and before writes.
 * Never cache the result or use a caller-supplied copy. */
export function catalogPermit(bucket: Bucket, deployment: Deployment): CatalogScope | null {
  const { local, enabled } = inspect(bucket, deployment);
  return enabled ? local : null;
}
