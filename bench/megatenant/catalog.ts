// Local SQLite capacity experiment for #225. All layouts beyond ordinary exist only here.
import { DatabaseSync } from "node:sqlite";
import { seededRandom, ulid } from "../../packages/server/src/ids.ts";

export const layouts = ["ordinary", "text", "compact"] as const;
export const mixedLayouts = ["ordinary", "inline", "separate"] as const;
export type Layout = typeof layouts[number] | typeof mixedLayouts[number];
export type Share = 0 | 10 | 100;

// The unit test checks these three statements against #218's BUCKET_DDL.
export const baseline = [
  `CREATE TABLE IF NOT EXISTS _ember_dir_shards (kind TEXT NOT NULL, key TEXT NOT NULL, registered_at INTEGER NOT NULL,
    gen INTEGER NOT NULL DEFAULT 0, origin TEXT NOT NULL, malformed INTEGER NOT NULL DEFAULT 0, schema_id INTEGER,
    db_size INTEGER, last_write INTEGER, reported_at INTEGER, report_epoch INTEGER, report_seq INTEGER,
    PRIMARY KEY (kind, key)) WITHOUT ROWID`,
  "CREATE INDEX IF NOT EXISTS _ember_dir_shards_size ON _ember_dir_shards (db_size DESC, kind, key)",
  "CREATE TABLE IF NOT EXISTS _ember_dir_schemas (id INTEGER PRIMARY KEY, version TEXT NOT NULL UNIQUE)",
];

const version = (i: number) => i.toString(16).padStart(64, "0");
const versions = 32;
const start = 1_800_000_000_000;

// One byte for single-v1, 16 for the UUID and 32 for the immutable initial schema.
// A mutable report may use a different dictionary entry or lose the original one.
export function addIdentities(db: DatabaseSync, layout: "inline" | "separate") {
  const columns = "(kind TEXT, key TEXT, identity BLOB NOT NULL, PRIMARY KEY(kind, key)) WITHOUT ROWID";
  db.exec("CREATE TABLE reservations " + columns);
  if (layout === "inline") db.exec("ALTER TABLE _ember_dir_shards ADD COLUMN identity BLOB");
  else db.exec("CREATE TABLE claims " + columns);
}

export function populate(db: DatabaseSync, layout: Layout, rows: number, seed: number, share: Share = 100) {
  if (!Number.isSafeInteger(rows) || rows <= 0) throw new RangeError("Expected a positive catalog population");
  for (const sql of baseline) db.exec(sql);
  const packed = layout === "inline" || layout === "separate";
  if (packed) addIdentities(db, layout);
  else if (layout !== "ordinary") {
    if (share !== 100) throw new RangeError("The dictionary and text prototypes require all split names");
    const columns = layout === "text" ? ["creation TEXT", "initial_version TEXT", "plan TEXT"]
      : ["creation BLOB", "initial_version INTEGER", "plan INTEGER"];
    for (const column of columns) db.exec("ALTER TABLE _ember_dir_shards ADD COLUMN " + column);
    db.exec(`CREATE TABLE reservations (kind TEXT, key TEXT, ${columns.join(", ")}, PRIMARY KEY(kind, key)) WITHOUT ROWID`);
  }
  const schema = db.prepare("INSERT INTO _ember_dir_schemas (version) VALUES (?)");
  for (let i = 1; i <= versions; i++) schema.run(version(i));
  const extra = layout === "inline" ? ", ?" : layout === "text" || layout === "compact" ? ", ?, ?, ?" : "";
  const register = db.prepare(`INSERT INTO _ember_dir_shards VALUES (?, ?, ?, 0, 'shard', 0, ?, ?, ?, ?, 1, 2${extra})`);
  const claim = layout === "separate" ? db.prepare("INSERT INTO claims VALUES ('org', ?, ?)") : null;
  const reserve = layout === "ordinary" ? null : db.prepare(packed ? "INSERT INTO reservations VALUES ('org', ?, ?)"
    : "INSERT INTO reservations VALUES ('org', ?, ?, ?, ?)");
  const random = seededRandom(seed);
  const names = Array.from({ length: rows }, (_, i) => {
    const bytes = Buffer.from(Array.from({ length: 16 }, () => Math.floor(random() * 256)));
    bytes[6] = 0x40 | (bytes[6]! & 15);
    bytes[8] = 0x80 | (bytes[8]! & 63);
    const uuid = bytes.toString("hex").replace(/^(........)(....)(....)(....)(............)$/, "$1-$2-$3-$4-$5");
    const at = start + i;
    const kind = (i % 10) * 10 < share ? "org" : "usr";
    return { kind, key: ulid(at, random), at, uuid, bytes, initial: 1 + i % versions, current: 1 + (i + 1) % versions,
      size: 4096 * (1 + Math.floor(random() * 250_000)) };
  });
  const order = [...names];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  db.exec("BEGIN");
  for (const { kind, key, at, uuid, bytes, initial, current, size } of order) {
    const report = [kind, key, at, current, size, at + 1, at + 2];
    if (packed) {
      const identity = kind === "org" ? Buffer.concat([Buffer.from([1]), bytes, Buffer.from(version(initial), "hex")]) : null;
      if (layout === "inline") register.run(...report, identity);
      else register.run(...report);
      if (identity) {
        claim?.run(key, identity);
        reserve!.run(key, identity);
      }
    } else {
      const fields = layout === "ordinary" ? [] : layout === "text" ? [uuid, version(initial), "single-v1"] : [bytes, initial, 1];
      register.run(...report, ...fields);
      reserve?.run(key, ...fields);
    }
  }
  db.exec("COMMIT");
  return names;
}

export function verify(db: DatabaseSync, layout: Layout, names: ReturnType<typeof populate>) {
  // Reconstruct creation identity independently from each copy. The report's
  // mutable schema version always differs from the immutable initial version.
  const scan = (table: string) => {
    const registration = table === "_ember_dir_shards";
    const expected = registration ? names : names.filter(name => name.kind === "org");
    // Generated keys have strictly increasing timestamps across both kinds.
    const read = db.prepare(`SELECT * FROM ${table} ORDER BY key`);
    const versions = new Map(db.prepare("SELECT id, version FROM _ember_dir_schemas").all().map(r => [r.id, r.version]));
    let n = 0;
    for (const row of read.iterate()) {
      const want = expected[n++];
      if (!want || row.kind !== want.kind || row.key !== want.key) throw new Error("Unexpected catalog name in " + table);
      if (registration && (row.registered_at !== want.at || row.gen !== 0 || row.origin !== "shard" || row.malformed !== 0 ||
          versions.get(row.schema_id!) !== version(want.current) || row.db_size !== want.size || row.last_write !== want.at + 1 ||
          row.reported_at !== want.at + 2 || row.report_epoch !== 1 || row.report_seq !== 2)) throw new Error("Invalid registration");
      if (layout === "ordinary" || (layout === "separate" && registration)) continue;
      if (layout === "inline" || layout === "separate") {
        if (want.kind === "usr") {
          if (row.identity !== null) throw new Error("Ordinary name has a creation key");
        } else if (!(row.identity instanceof Uint8Array) ||
            Buffer.from(row.identity).toString("hex") !== "01" + want.uuid.replaceAll("-", "") + version(want.initial))
          throw new Error("Invalid creation key in " + table);
        continue;
      }
      const valid = layout === "text"
        ? row.creation === want.uuid && row.initial_version === version(want.initial) && row.plan === "single-v1"
        : row.creation instanceof Uint8Array && Buffer.from(row.creation).toString("hex") === want.uuid.replaceAll("-", "") &&
          versions.get(row.initial_version!) === version(want.initial) && row.plan === 1;
      if (!valid) throw new Error("Invalid creation key in " + table);
    }
    if (n !== expected.length) throw new Error("Missing names in " + table);
    return n;
  };
  const verified = scan("_ember_dir_shards");
  const paired = layout === "ordinary" ? 0 : scan("reservations");
  if (layout === "separate") scan("claims");
  return { verified, paired };
}

export function measureCatalog(layout: Layout, rows: number, seed: number, share: Share = 100) {
  const db = new DatabaseSync(":memory:");
  try {
    const names = populate(db, layout, rows, seed, share);
    const checked = verify(db, layout, names);
    const trees = Object.fromEntries(db.prepare("SELECT name, sum(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY name")
      .all().map(r => [String(r.name), Number(r.bytes)] as const));
    const pageSize = Number(db.prepare("PRAGMA page_size").get()!.page_size);
    const bytes = Number(db.prepare("PRAGMA page_count").get()!.page_count) * pageSize;
    if (!trees._ember_dir_shards || !trees._ember_dir_shards_size || (layout !== "ordinary" && !trees.reservations) ||
        (layout === "separate" && !trees.claims) ||
        Object.values(trees).reduce((sum, n) => sum + n, 0) !== bytes) throw new Error("Incomplete catalog page accounting");
    return { layout, seed, rows, ...checked, pageSize, trees, bytes, bytesPerName: bytes / rows };
  } finally {
    db.close();
  }
}
