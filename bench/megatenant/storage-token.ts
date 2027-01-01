// Check the real engine from the outside, including the physical index and every token.
import type { NodeSqliteDriver } from "@freecorps/ember-server/testing";
import { groupToken } from "../../packages/server/src/groups.ts";
import { rootTokenIndex } from "../../packages/server/src/range-storage.ts";
import { TABLE } from "./storage-shape.ts";

const index = rootTokenIndex(TABLE);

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
