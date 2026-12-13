// The Worker of auth-shards-rows.ts: auth-shards-worker.ts's Ember Auth (email and password, Better Auth's limiter at
// its deployed defaults) on N Auth shards (`__AUTH_SHARDS__`), each Auth DO counting the rows its SQL statements wrote
// (workerd's `cursor.rowsWritten`, what Cloudflare bills: index entries and trigger writes included). `__AUTH_REFRESH__`:
// `ember.refresh.mode` ("do" or "worker": the feed's triggers write rows too).
// `GET /__rows`: per shard, the rows written since the last `/__rows?reset`, and its queue to the other shards.
import { withTestShards } from "../../../packages/auth/src/shards/flag.ts";
import { defineAuth } from "../../../packages/auth/src/define.ts";
import { emberAuth } from "../../../packages/auth/src/worker.ts";
import { authStub } from "../../../packages/auth/src/stub.ts";

declare const __AUTH_SHARDS__: number;
declare const __AUTH_REFRESH__: "do" | "worker";
const N = __AUTH_SHARDS__;
const auth = emberAuth(
  defineAuth({ emailAndPassword: { enabled: true }, advanced: { ipAddress: { ipAddressHeaders: ["x-bench-ip"] } }, ember: { refresh: { mode: __AUTH_REFRESH__ } } }),
  withTestShards({ project: "bench", binding: "AUTH" }, N > 1 ? { shards: N, placeKey: "5a".repeat(32) } : { shards: 1 }),
);

/** Every cursor this object's statements opened: their `rowsWritten` is final once read (the adapter reads them all). */
const cursors = new WeakMap<object, Array<{ rowsWritten: number }>>();
export class Auth extends auth.Auth {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    const sql = ctx.storage.sql;
    const open: Array<{ rowsWritten: number }> = [];
    const exec = sql.exec.bind(sql);
    Object.defineProperty(sql, "exec", { value: (q: string, ...p: unknown[]) => { const c = exec(q, ...(p as never[])); open.push(c); return c; } });
    cursors.set(sql, open);
    super(ctx, env as never);
  }
  async benchRows(reset: boolean): Promise<{ written: number; queue: number }> {
    const sql = this.ctx.storage.sql;
    const open = cursors.get(sql)!;
    const written = open.reduce((t, c) => t + c.rowsWritten, 0);
    const q = sql.exec(`SELECT COUNT(*) AS n FROM sqlite_master WHERE name = '_ember_auth_queue'`).one().n ? Number(sql.exec(`SELECT COUNT(*) AS n FROM "_ember_auth_queue"`).one().n) : 0;
    if (reset) open.length = 0;
    return { written, queue: q };
  }
}
export default {
  async fetch(request: Request, env: Record<string, unknown>): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/__rows") {
      const reset = url.searchParams.has("reset");
      const shards = await Promise.all(Array.from({ length: N }, (_, k) => authStub<{ benchRows(r: boolean): Promise<{ written: number; queue: number }> }>(env, "AUTH", "auth", N > 1 ? { shard: k } : {}).benchRows(reset)));
      return Response.json(shards);
    }
    return (await auth.fetch(request)) ?? new Response("not found", { status: 404 });
  },
};
