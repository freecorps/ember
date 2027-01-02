// #225. Only the runtime's range engine may opt into this path. No public schema switch yet.
import { decodeJson, encodeJson, encodeOrSay } from "@freecorps/ember-values";
import { notEncodable } from "./answer.ts";
import { EmberError, errorInfo } from "./errors.ts";
import type { PrivateSqlCtx } from "./functions.ts";
import { refuseRange } from "./range-refusal.ts";
import type { PointAccess } from "./range-access.ts";
import type { SqlReader } from "./sqlQuery.ts";

export const RANGE_ENGINE = Symbol("range engine");

type Operation = "ctx.db.sql" | "ctx.sql.exec" | "ctx.sql.transaction";

/** One refusal per top-level call, outside all savepoints. A handler can catch or change
 * its exception, so retain only the operation and make a fresh error at the boundary. */
export class RangeSql {
  private failed?: Operation;
  constructor(readonly access?: PointAccess) {}

  private refuse(op: Operation, boundary = false): never {
    this.failed ??= op;
    const operation = this.failed;
    const error = new EmberError("SplitSql", `${operation} is unavailable on a split shard`, { operation });
    if (boundary) refuseRange(error, { code: "SplitSql", operation });
    throw error;
  }

  check(): void {
    if (this.failed) this.refuse(this.failed, true);
    this.access?.check();
  }

  /** Detach the answer before it leaves the call. A getter can attempt SQL and catch
   * the refusal during encoding. It must run while rejection can still roll back writes. */
  answer(name: string, value: unknown): unknown {
    this.check();
    if (value === null || typeof value !== "object") return value;
    try {
      try {
        return structuredClone(value);
      } catch {
        // As in answerCopy, support encodable values that cannot be cloned (e.g. a Proxy).
        this.check();
        return decodeJson(encodeOrSay(encodeJson, value));
      }
    } catch (e) {
      throw notEncodable(name, errorInfo(e).message);
    } finally {
      this.check();
    }
  }

  readonly reader: SqlReader = Object.freeze(Object.assign(() => this.refuse("ctx.db.sql"), {
    id: () => this.refuse("ctx.db.sql"),
  }));

  readonly privateSql: PrivateSqlCtx = Object.freeze({
    exec: () => this.refuse("ctx.sql.exec"),
    transaction: () => this.refuse("ctx.sql.transaction"),
  });
}
