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
import { AUTH_ROUTES, type AuthRoute } from "../src/routing.ts";
import { routeRequest, type RouteHost } from "../src/shards/route.ts";
import { importPlaceKey } from "../src/routing.ts";
import { uncountedAuthStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { Client, ORIGIN, rnd } from "./helpers.ts";
import { SHARDS_PLACE_KEY, SHARDS_RPCS } from "./worker.ts";

const N = 4;
const bindings = env as unknown as Record<string, unknown>;
const raw = (k: number) => uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS", "auth", { shard: k });
const sql = (k: number, q: string, ...p: unknown[]) => runInDurableObject(raw(k), (_i, st) => st.storage.sql.exec(q, ...p).toArray());

/**
 * Rows a later slice completes at N > 1, with that slice: the walk asserts their clean refusal. Remove a row when its
 * slice lands (the walk then asserts it is served).
 */
const LATER: Record<string, "c5a" | "c5b" | "c6"> = {
  // §9: the whole tier's user list; the Worker refuses it.
  "member /admin/list-users": "c6",
  // §6.2: a member row on O for a user homed on another shard needs that home's refAdd; O refuses it first.
  "invitee /organization/accept-invitation": "c5a",
};

/** The organization tier's rows, whole: a status changed in place changes no count (D-82). */
const ORG_ROWS = ["member", "invitation", "teamMember"];

/** Every table's row count on every shard, and the organization tier's rows themselves (the walk's "nothing committed"). */
async function snapshot(): Promise<string> {
  const per = await Promise.all(
    [0, 1, 2, 3].map((k) =>
      runInDurableObject(raw(k), (_i, st) => {
        const tables = st.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_ember_auth_queue%'`).toArray();
        const counts = tables.map((t) => `${k}:${String(t.name)}=${String(st.storage.sql.exec(`SELECT COUNT(*) AS n FROM "${String(t.name)}"`).one().n)}`).join(",");
        const rows = tables
          .filter((t) => ORG_ROWS.includes(String(t.name)))
          .map((t) => `${k}:${String(t.name)}:${JSON.stringify(st.storage.sql.exec(`SELECT * FROM "${String(t.name)}" ORDER BY "id"`).toArray())}`)
          .join(",");
        return `${counts};${rows}`;
      }),
    ),
  );
  return per.join("|");
}

let user: { email: string; token: string; id: string };
let org: { id: string; slug: string };
/** A second user, homed on shard 2, invited to `org` (homed on shard 1). */
let other: { email: string; token: string; id: string };
let invitation: { status: number; text: string; id?: string };

async function emailAt(d: number): Promise<string> {
  const key = await importPlaceKey(SHARDS_PLACE_KEY);
  for (;;) {
    const email = `${rnd()}@walk.test`;
    const v = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`email:${email}`)));
    if ((((v[0]! << 8) | v[1]!) % 4096) % N === d) return email;
  }
}

/** A row's request: POST with a JSON body, or GET with the same fields as the query (an endpoint POST answers 404). */
function rowRequest(path: string, method: "POST" | "GET", token: string, body: Record<string, string>): Request {
  const qs = method === "GET" ? `?${new URLSearchParams(body)}` : "";
  return new Request(`${ORIGIN}/api/auth${path}${qs}`, {
    method,
    headers: { "x-auth": "shards", origin: ORIGIN, authorization: `Bearer ${token}`, ...(method === "POST" ? { "content-type": "application/json" } : {}) },
    ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
    // Better Auth's own redirects (a POST callback's 302 to its GET) are answers, never followed here.
    redirect: "manual",
  });
}

beforeAll(async () => {
  const c = new Client();
  // A user whose email's directory shard is 1: signed up there, homed there.
  const email = await emailAt(1);
  const up = await c.req("/api/auth/sign-up/email", { headers: { "x-auth": "shards" }, body: { email, password: "password-123456", name: "W" } });
  expect(up.status).toBe(200);
  user = { email, token: up.json.token, id: up.json.user.id };
  const o = await c.req("/api/auth/organization/create", { headers: { "x-auth": "shards", authorization: `Bearer ${user.token}` }, body: { name: "Walk", slug: `walk-${rnd()}` } });
  expect(o.status).toBe(200);
  org = { id: o.json.id, slug: o.json.slug };
  const otherEmail = await emailAt(2);
  const up2 = await new Client().req("/api/auth/sign-up/email", { headers: { "x-auth": "shards" }, body: { email: otherEmail, password: "password-123456", name: "O" } });
  expect(up2.status).toBe(200);
  other = { email: otherEmail, token: up2.json.token, id: up2.json.user.id };
  const inv = await c.req("/api/auth/organization/invite-member", { headers: { "x-auth": "shards", authorization: `Bearer ${user.token}` }, body: { email: other.email, role: "member", organizationId: org.id } });
  invitation = { status: inv.status, text: inv.text, id: inv.json?.id };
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
    const fetchWorker = (await import("./helpers.ts")).worker;
    /** One row as `who`: POST, or GET when POST answers 404; asserted against `LATER`. */
    async function walk(route: string, rule: AuthRoute, who: "member" | "invitee", token: string, body: Record<string, string>) {
      const path = route.replace(/:([A-Za-z]+)/g, (_m, p: string) => `walk-${p}`);
      const later = LATER[`${who} ${route}`];
      let res: Response | undefined;
      let text = "";
      let expected = -1;
      let handled: number[] = [];
      let before = "";
      for (const method of ["POST", "GET"] as const) {
        expected = (await routeRequest(host, rowRequest(path, method, token, body), route.includes(":") ? path : route, bindings)).shard;
        before = later ? await snapshot() : "";
        SHARDS_RPCS.length = 0;
        res = await fetchWorker.fetch(rowRequest(path, method, token, body));
        handled = SHARDS_RPCS.filter(([, m]) => m === "handle").map(([k]) => k);
        text = await res.text();
        if (res.status !== 404) break;
      }
      const code = res!.status >= 500 ? (JSON.parse(text || "{}") as { code?: string }).code : undefined;
      outcomes[`${who} ${route}`] = `${res!.status}${code ? ` ${code}: ${text.slice(0, 160)}` : ""}`;
      if (res!.status === 404) return; // A plugin this config does not have.
      // Soft: one run reports every row that fails, not only the first.
      expect.soft(code, `${who} ${route}: ${text}`).not.toBe("AuthMisrouted");
      if (later) {
        expect.soft(res!.status, route).toBe(500);
        expect.soft(code, route).toBe("AuthNotRoutable");
        expect.soft(text, route).toContain(`#217 ${later}`);
        expect.soft(await snapshot(), `${route} committed nothing`).toBe(before);
        // A Worker-side refusal reaches no shard; one a shard makes reached the row's.
        if (rule.pending) expect.soft(handled, route).toEqual([]);
        else expect.soft(handled[0], route).toBe(expected);
        return;
      }
      expect.soft(code, `${who} ${route}: ${text}`).not.toBe("AuthNotRoutable");
      // Served: Better Auth's own answer (a 4xx for the walk's made-up tokens and ids), never a server error.
      expect.soft(res!.status, `${who} ${route}: ${text}`).toBeLessThan(500);
      // The Worker answers `/jwks` itself, from every shard's keys (`getJwks`, §15 row 10): no shard serves it.
      if (route === "/jwks") expect.soft(handled, `${who} ${route}`).toEqual([]);
      // The first shard reached is the one the route keys name (a redirect may follow, to the key's home).
      else if (!rule.redirect) expect.soft(handled, `${who} ${route}`).toEqual([expected]);
      else expect.soft(handled[0], `${who} ${route}`).toBe(expected);
    }

    // The member: every row, as the organization's owner, homed with it on shard 1.
    for (const [route, rule] of Object.entries(AUTH_ROUTES)) {
      // Sign-outs and deletions would end the walk's session or organization: walked by their own tests.
      if (/sign-out|delete-user|\/organization\/(delete|leave)$|revoke-sessions|revoke-other-sessions/.test(route)) continue;
      await walk(route, rule, "member", user.token, { organizationId: org.id, organizationSlug: org.slug, slug: org.slug, email: user.email, userId: user.id, name: "W", token: `walk-${rnd()}` });
    }
    // The invitee: the organization's rows as a user homed on shard 2, invited to it (§6: what c5a and c5b complete).
    expect(invitation.status, invitation.text).toBe(200);
    for (const [route, rule] of Object.entries(AUTH_ROUTES)) {
      if (!route.startsWith("/organization/")) continue;
      if (/\/(delete|leave|reject-invitation|cancel-invitation|remove-member|remove-team|remove-team-member|delete-role)$/.test(route)) continue;
      await walk(route, rule, "invitee", other.token, { organizationId: org.id, invitationId: invitation.id!, id: invitation.id!, email: other.email, userId: other.id, role: "member", name: "I", slug: `walk-${rnd()}` });
    }
    // c5a's row, by name (D-82): the invitation is still pending on the organization's shard, and no shard holds a
    // member or team member row for the invitee. With the reference dropped, the same accept commits: c3b's
    // test/rerun.test.ts, "accept-invitation to a team … for a user homed on the other".
    expect(await sql(1, `SELECT "status" FROM "invitation" WHERE "id" = ?`, invitation.id)).toEqual([{ status: "pending" }]);
    // (The invitee's own organization, from the walk's `invitee /organization/create`, has its member row on shard 2.)
    for (const k of [0, 1, 2, 3]) expect(await sql(k, `SELECT 1 FROM "member" WHERE "userId" = ? AND "organizationId" = ?`, other.id, org.id), `member on ${k}`).toEqual([]);
    // The walk ran the config's rows, not only 404s.
    expect(Object.values(outcomes).filter((o) => !o.startsWith("404")).length).toBeGreaterThanOrEqual(90);
  });
});
