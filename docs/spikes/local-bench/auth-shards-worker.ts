// The Worker of auth-shards.ts: Ember Auth with email and password and Better Auth's limiter at its deployed defaults
// (#285), on N Auth shards under the internal `testShards` flag (`__AUTH_SHARDS__`, set by the bundler; 1 = no shard).
// `GET /whoami?sensitive`: the `sensitive` check (`verifyRequest`, a session lookup on the token's shard).
import { withTestShards } from "../../../packages/auth/src/shards/flag.ts";
import { defineAuth } from "../../../packages/auth/src/define.ts";
import { emberAuth } from "../../../packages/auth/src/worker.ts";

declare const __AUTH_SHARDS__: number;
const N = __AUTH_SHARDS__;
const auth = emberAuth(
  // The client's address from `x-bench-ip` (Miniflare's HTTP entry sets `cf-connecting-ip` to the loopback itself).
  defineAuth({ emailAndPassword: { enabled: true }, advanced: { ipAddress: { ipAddressHeaders: ["x-bench-ip"] } } }),
  withTestShards({ project: "bench", binding: "AUTH" }, N > 1 ? { shards: N, placeKey: "5a".repeat(32) } : { shards: 1 }),
);
export class Auth extends auth.Auth {}
export default {
  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/whoami") {
      const id = await auth.verifyRequest(request, { sensitive: true });
      return Response.json(id, { status: id ? 200 : 401 });
    }
    return (await auth.fetch(request)) ?? new Response("not found", { status: 404 });
  },
};
