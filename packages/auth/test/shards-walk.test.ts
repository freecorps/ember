/**
 * #217 c4a: §3.2's walk at N = 4 in workerd (docs/design/auth-sharding.md §3.2, §18 c4a row, D-80 on #250). Every row
 * of `AUTH_ROUTES` that `AUTH_SHARDS`' config serves (core, organization with teams, two-factor, magic link, email OTP,
 * API keys; the other plugins' rows answer Better Auth's 404 here and are walked by `test/node/shard-route-walk.test.ts`)
 * goes through the Worker with a signed-in user homed on shard 1, an organization of theirs, and every key the rows
 * read. Each request reaches the shard its route keys name (by counter, review A2 on #376), and none is refused as
 * misrouted. A row a later slice completes is in `LATER` with that slice: it reaches the same shard, is refused cleanly
 * (`AuthNotRoutable` naming the slice), and commits nothing. When a slice lands, its rows leave `LATER`.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { AUTH_ROUTES } from "../src/routing.ts";
import { routeRequest, type RouteHost } from "../src/shards/route.ts";
import { importPlaceKey } from "../src/routing.ts";
import { uncountedAuthStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { Client, ORIGIN, rnd } from "./helpers.ts";
import { SHARDS_PLACE_KEY, SHARDS_RPCS } from "./worker.ts";

const N = 4;
const bindings = env as unknown as Record<string, unknown>;
const raw = (k: number) => uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS", "auth", { shard: k });

/**
 * Rows a later slice completes at N > 1, with that slice: the walk asserts their clean refusal. Remove a row when its
 * slice lands (the walk then asserts it is served).
 */
const LATER: Record<string, "c5a" | "c5b" | "c6"> = {
  "/admin/list-users": "c6",
};

/** Every table's row count on every shard (the walk's "nothing committed"). */
async function snapshot(): Promise<string> {
  const per = await Promise.all(
    [0, 1, 2, 3].map((k) =>
      runInDurableObject(raw(k), (_i, st) => {
        const tables = st.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_ember_auth_queue%'`).toArray();
        return tables.map((t) => `${k}:${String(t.name)}=${String(st.storage.sql.exec(`SELECT COUNT(*) AS n FROM "${String(t.name)}"`).one().n)}`).join(",");
      }),
    ),
  );
  return per.join("|");
}

let user: { email: string; token: string; id: string };
let org: { id: string; slug: string };

beforeAll(async () => {
  const c = new Client();
  // A user whose email's directory shard is 1: signed up there, homed there.
  const key = await importPlaceKey(SHARDS_PLACE_KEY);
  let email = "";
  for (;;) {
    email = `${rnd()}@walk.test`;
    const v = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`email:${email}`)));
    if ((((v[0]! << 8) | v[1]!) % 4096) % N === 1) break;
  }
  const up = await c.req("/api/auth/sign-up/email", { headers: { "x-auth": "shards" }, body: { email, password: "password-123456", name: "W" } });
  expect(up.status).toBe(200);
  user = { email, token: up.json.token, id: up.json.user.id };
  const o = await c.req("/api/auth/organization/create", { headers: { "x-auth": "shards", authorization: `Bearer ${user.token}` }, body: { name: "Walk", slug: `walk-${rnd()}` } });
  expect(o.status).toBe(200);
  org = { id: o.json.id, slug: o.json.slug };
});

describe("§3.2's walk at N = 4", () => {
  it("every served row reaches its keys' shard, is never misrouted, and a later slice's row is refused cleanly", async () => {
    const host: RouteHost = {
      n: N,
      project: "acme",
      apiKeyHeader: "x-api-key",
      placeKey: () => importPlaceKey(SHARDS_PLACE_KEY),
      secret: () => String(bindings.EMBER_AUTH_SECRET),
      stub: () => ({ handle: async () => new Response(), credentialHash: async () => null, ownsVerification: async () => false }),
    };
    const outcomes: Record<string, string> = {};
    for (const [route, rule] of Object.entries(AUTH_ROUTES)) {
      // Sign-outs and deletions would end the walk's session or organization: walked by their own tests.
      if (/sign-out|delete-user|\/organization\/(delete|leave)$|revoke-sessions|revoke-other-sessions/.test(route)) continue;
      const path = route.replace(/:([A-Za-z]+)/g, (_m, p: string) => `walk-${p}`);
      const body = { organizationId: org.id, organizationSlug: org.slug, slug: org.slug, email: user.email, userId: user.id, name: "W", token: `walk-${rnd()}` };
      const request = () =>
        new Request(`${ORIGIN}/api/auth${path}`, {
          method: "POST",
          headers: { "x-auth": "shards", origin: ORIGIN, "content-type": "application/json", authorization: `Bearer ${user.token}` },
          body: JSON.stringify(body),
        });
      const expected = (await routeRequest(host, request(), route.includes(":") ? path : route, bindings)).shard;
      const later = LATER[route];
      const before = later ? await snapshot() : "";
      SHARDS_RPCS.length = 0;
      const res = await (await import("./helpers.ts")).worker.fetch(request());
      const text = await res.text();
      const handled = SHARDS_RPCS.filter(([, m]) => m === "handle").map(([k]) => k);
      const code = res.status >= 500 ? (JSON.parse(text || "{}") as { code?: string }).code : undefined;
      outcomes[route] = `${res.status}${code ? ` ${code}` : ""}`;
      if (res.status === 404) continue; // A plugin this config does not have.
      expect(code, `${route}: ${text}`).not.toBe("AuthMisrouted");
      if (later) {
        expect(res.status, route).toBe(500);
        expect(code, route).toBe("AuthNotRoutable");
        expect(text, route).toContain(`#217 ${later}`);
        expect(await snapshot(), `${route} committed nothing`).toBe(before);
        // A Worker-side refusal reaches no shard; one a shard makes reached the row's.
        if (rule.pending) expect(handled, route).toEqual([]);
        else expect(handled[0], route).toBe(expected);
        continue;
      }
      expect(code, `${route}: ${text}`).not.toBe("AuthNotRoutable");
      // The first shard reached is the one the route keys name (a redirect may follow, to the key's home).
      if (!rule.redirect) expect(handled, route).toEqual([expected]);
      else expect(handled[0], route).toBe(expected);
    }
    // The walk ran the config's rows, not only 404s.
    expect(Object.values(outcomes).filter((o) => !o.startsWith("404")).length).toBeGreaterThan(60);
  });
});
