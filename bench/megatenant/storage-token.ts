// Physical prototype for the root-only storage fixture (#225). Bind a token in the same INSERT as the
// native id. A trigger would charge an extra UPDATE. Keep the value writable because a child
// can inherit a token unrelated to its own id.
import type { NodeSqliteDriver } from "@freecorps/ember-server/testing";
import { groupToken } from "../../packages/server/src/groups.ts";
import { TABLE } from "./storage-shape.ts";

const index = TABLE + "__by_token";
const prefix = `INSERT INTO "${TABLE}" ("_id", `;

/** Only during the load. Both control layouts also pass through the adapter in the three-way run. */
export function bindRootTokens(driver: NodeSqliteDriver, indexed: boolean) {
  if (indexed) driver.db.exec(`
    ALTER TABLE "${TABLE}" ADD COLUMN "_token" INTEGER NOT NULL CHECK ("_token" BETWEEN 0 AND 65535);
    CREATE INDEX "${index}" ON "${TABLE}" ("_token");
  `);
  const exec = driver.exec;
  let original: string | undefined;
  let withToken = "";
  driver.exec = (sql, ...params) => {
    if (indexed && sql.startsWith(prefix)) {
      if (sql !== original) {
        if (original || !sql.includes(") VALUES (?, ")) throw new Error("Unexpected token fixture INSERT");
        original = sql;
        withToken = sql.replace(prefix, prefix + '"_token", ').replace(") VALUES (?, ", ") VALUES (?, ?, ");
      }
      const id = params[0];
      if (typeof id !== "string") throw new Error("Expected a native id in the first binding");
      params.splice(1, 0, groupToken(id));
      return exec(withToken, ...params);
    }
    return exec(sql, ...params);
  };
  return () => { driver.exec = exec; };
}

/** Require the named index and visit every row through it, including repeated tokens. */
export function verifyRootTokens({ db }: NodeSqliteDriver, expected: number) {
  const columns = db.prepare(`PRAGMA index_info("${index}")`).all();
  if (columns.length !== 1 || columns[0]!.name !== "_token") throw new Error("Missing root token index");
  let count = 0;
  for (const row of db.prepare(`SELECT "_id", "_token" FROM "${TABLE}" INDEXED BY "${index}"`).iterate()) {
    if (typeof row._id !== "string" || row._token !== groupToken(row._id)) throw new Error("Incorrect stored root token");
    count++;
  }
  if (count !== expected) throw new Error(`Expected ${expected} indexed roots, found ${count}`);
  return count;
}
