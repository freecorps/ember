// A disk that goes away in the middle of what a store writes.
import type { SqlDriver } from "@freecorps/ember-server";
import type { OfflineStore } from "../src/index.ts";

/** From the `at`-th write on, the disk is gone: whatever is not committed by then is lost. `sql`: the statement that found it gone first. */
export type Break = { at: number; sql?: string };

export function cutDriver<D extends SqlDriver>(driver: D, cut: Break): D {
  const exec = driver.exec.bind(driver);
  driver.exec = ((sql: string, ...params: never[]) => {
    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql) && --cut.at < 0) {
      cut.sql ??= sql;
      throw new Error("the disk is gone");
    }
    return exec(sql, ...params);
  }) as D["exec"];
  return driver;
}

export function cutIndexedDb(s: OfflineStore, cut: Break) {
  const be = (s as unknown as { backend: unknown }).backend as { db: IDBDatabase | null; open(): Promise<unknown> };
  const open = be.open.bind(be);
  be.open = async () => {
    const out = await open();
    const db = be.db!;
    const transaction = db.transaction.bind(db);
    db.transaction = ((names: string[], mode?: IDBTransactionMode) => {
      const tx = transaction(names, mode);
      const objectStore = tx.objectStore.bind(tx);
      tx.objectStore = (name) => {
        const store = objectStore(name);
        return new Proxy(store, {
          get: (_, k) => {
            const v = (store as unknown as Record<PropertyKey, unknown>)[k];
            if (typeof v !== "function") return v;
            return (...a: unknown[]) => {
              if ((k !== "put" && k !== "add" && k !== "delete") || --cut.at >= 0) return v.apply(store, a);
              if (cut.at === -1) tx.abort();
              return {};
            };
          },
        });
      };
      return tx;
    }) as IDBDatabase["transaction"];
    return out;
  };
}
