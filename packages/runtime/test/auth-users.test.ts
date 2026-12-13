// `GET /api/_ember/auth/users` at N Auth shards (#217 c6b, docs/design/auth-sharding.md §9): the endpoint passes the
// opaque cursor and `shard` to the hook as given, answers its page with `shards` and `missingShards`, and maps the
// hook's refusals: a cursor or shard it did not answer is 400, no answer (an empty page with a shard missing) 503. At
// N = 1 the numeric cursor reaches the hook as a number and the answer is the one Auth DO's, as before.
import { describe, expect, it } from "vitest";
import { handleAdminApi, type AdminDeps } from "../src/admin-api.ts";
import { config } from "./worker.ts";

async function get(query: string, users: (q: Record<string, unknown>) => Promise<unknown>) {
  const asked: Array<Record<string, unknown>> = [];
  const deps = {
    config: { ...config, auth: { verify: () => null, admin: { users: (_env: unknown, q: Record<string, unknown>) => (asked.push(q), users(q)), sessions: async () => [], revoke: async () => ({ revoked: 0 }) } } },
    env: {},
    json: (b: unknown, code = 200) => Response.json(b, { status: code }),
    error: (code: number, c: string, message: string) => Response.json({ ok: false, error: { code: c, message } }, { status: code }),
    validShard: () => true,
  } as unknown as AdminDeps;
  const url = new URL(`http://ember/api/_ember/auth/users${query}`);
  const res = (await handleAdminApi(new Request(url), url, deps))!;
  return { status: res.status, body: (await res.json()) as Record<string, unknown>, asked };
}
const coded = (code: string, message: string) => Object.assign(new Error(`${code}: ${message}`), { code });
const user = { id: "u1", email: "a@x.test", name: null, emailVerified: true, image: null, createdAt: 1, updatedAt: 1 };

describe("GET /api/_ember/auth/users at N Auth shards (#217 c6b)", () => {
  it("N = 1: the numeric cursor reaches the hook as a number, the answer as before", async () => {
    const r = await get("?cursor=50&limit=10", async () => ({ users: [user], total: 61, next: 51 }));
    expect(r.asked).toEqual([{ cursor: 50, limit: 10 }]);
    expect(r).toMatchObject({ status: 200, body: { ok: true, users: [user], total: 61, next: 51 } });
    expect(Object.keys(r.body)).toEqual(["ok", "users", "total", "next"]);
    expect((await get("", async () => ({ users: [], total: 0, next: null }))).asked).toEqual([{ cursor: 0, limit: 50 }]);
  });

  it("N > 1: the opaque cursor and `shard` pass as given; `shards` and `missingShards` come back, no total when partial", async () => {
    const page = { users: [user], next: "eyJ2IjoxfQ", shards: 4, missingShards: [{ shard: 2, error: "down" }] };
    const r = await get("?cursor=eyJ2IjoxfQ&shard=3&q=a%40", async () => page);
    expect(r.asked).toEqual([{ q: "a@", cursor: "eyJ2IjoxfQ", limit: 50, shard: 3 }]);
    expect(r).toEqual({ status: 200, body: { ok: true, ...page }, asked: r.asked });
  });

  it("a refused cursor or shard is 400; no answer (an empty page with a shard missing) 503; anything else 500", async () => {
    expect(await get("?cursor=x", async () => Promise.reject(coded("AuthBadCursor", "the cursor is not one this list answered")))).toMatchObject({
      status: 400,
      body: { ok: false, error: { code: "bad_request", message: "AuthBadCursor: the cursor is not one this list answered" } },
    });
    expect(await get("?q=nobody", async () => Promise.reject(coded("AuthRemoteUnavailable", "no user on the 3 Auth shard(s) that answered")))).toMatchObject({
      status: 503,
      body: { ok: false, error: { code: "auth_unavailable" } },
    });
    expect(await get("", async () => Promise.reject(new Error("boom")))).toMatchObject({ status: 500, body: { ok: false, error: { code: "AuthError", message: "boom" } } });
  });
});
