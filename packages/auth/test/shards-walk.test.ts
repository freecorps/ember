/**
 * #217 c4a: §3.2's walk at N = 4 in workerd (docs/design/auth-sharding.md §3.2, §18 c4a row, D-80 on #250). Every row
 * of `AUTH_ROUTES` that `AUTH_SHARDS`' config serves (core, organization with teams, two-factor, magic link, email OTP, API keys;
 * the other plugins' rows answer Better Auth's 404 here and are walked by `test/node/shard-route-walk.test.ts`) goes
 * through the Worker with a signed-in user homed on shard 1, an organization of theirs, and every key the rows read.
 * Each row's request is built from its endpoint's own schema (`auth.api`'s body or query, review A-4 on #381): valid for
 * Better Auth 1.7.28, so it reaches the handler, never a validation 400 or 415. Per row, the walk asserts the shard its
 * route keys name was reached (by counter, review A2 on #376), and the answer pinned in `STATUS`. A row a later slice
 * completes is in `LATER` with that slice: it reaches the same shard, is refused cleanly (`AuthNotRoutable` naming the
 * slice), and commits nothing. When a slice lands, its rows leave `LATER`.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { AUTH_ROUTES, type AuthRoute } from "../src/routing.ts";
import { routeRequest, type RouteHost } from "../src/shards/route.ts";
import { importPlaceKey } from "../src/routing.ts";
import { uncountedAuthStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { Client, ORIGIN, rnd } from "./helpers.ts";
import type { RouteTrace } from "../src/shards/flag.ts";
import { SHARDS_PLACE_KEY, SHARDS_ROUTES, SHARDS_RPCS } from "./worker.ts";
import { TRACE } from "./shards-walk-trace.ts";

const N = 4;
const bindings = env as unknown as Record<string, unknown>;
const raw = (k: number) => uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS", "auth", { shard: k });
const sql = (k: number, q: string, ...p: unknown[]) => runInDurableObject(raw(k), (_i, st) => st.storage.sql.exec(q, ...p).toArray());

/**
 * Rows a later slice completes at N > 1, with that slice: the walk asserts their clean refusal. Remove a row when its
 * slice lands (the walk then asserts it is served).
 */
const LATER: Record<string, "c5b" | "c6"> = {
  // §9: the whole tier's user list; the Worker refuses it.
  "member /admin/list-users": "c6",
};

/** The organization tier's models (§6): a served row reads them on the organization's shard, or its home's copies. */
const ORG_MODELS = new Set(["organization", "member", "invitation", "team", "teamMember", "organizationRole"]);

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
let org: { id: string; slug: string; memberId: string; teamId: string; spareTeamId: string };
/** A second user, homed on shard 2 (email verified), invited to `org` (homed on shard 1). */
let other: { email: string; token: string; id: string };
let invitation: { status: number; text: string; id?: string };

/** A fresh directory key of `kind` whose directory shard is `d` (so each row's trace names fixed shards). */
async function keyAt(kind: string, d: number, make: () => string): Promise<string> {
  const key = await importPlaceKey(SHARDS_PLACE_KEY);
  // A quarter of the draws land on d: 512 of them all missing it is (3/4)^512, never a flake.
  for (let i = 0; i < 512; i++) {
    const v = make();
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${kind}:${v}`)));
    if ((((mac[0]! << 8) | mac[1]!) % 4096) % N === d) return v;
  }
  throw new Error(`shards-walk: no ${kind} among 512 on directory shard ${d}`);
}
const emailAt = (d: number) => keyAt("email", d, () => `${rnd()}@walk.test`);

/** A zod v4 schema, as Better Auth 1.7.28's endpoints carry them (`options.body`, `options.query`). */
type Zod = { _zod: { optin?: string; def: { type: string; [k: string]: unknown } } };
/** A path parameter's value: the reset token in its own shape (24 alphanumerics, review A-8), a provider id. */
const PARAMS: Record<string, string> = { token: "WalkToken0123456789abcde", id: "google", providerId: "walk-provider" };

/**
 * A value `z` accepts: the fixture's by field name when it has one (the row's keys), else a placeholder of the field's
 * type. An optional field is sent only when the fixture names it (an endpoint's options stay at their defaults).
 */
function example(z: Zod, key: string, fx: Record<string, unknown>): unknown {
  const d = z._zod.def;
  if (key in fx && d.type !== "object") return fx[key];
  switch (d.type) {
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "readonly":
    case "catch":
    case "nonoptional":
      return example(d.innerType as Zod, key, fx);
    case "pipe":
      return example(d.in as Zod, key, fx);
    case "object": {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(d.shape as Record<string, Zod>)) {
        if (v._zod.optin === "optional" && !(k in fx)) continue;
        out[k] = example(v, k, fx);
      }
      return out;
    }
    case "string": {
      const checks = ((d.checks ?? []) as Zod[]).map((c) => c._zod.def as { check?: string; format?: string; minimum?: number; maximum?: number });
      const format = (d.format as string | undefined) ?? checks.find((c) => c.check === "string_format")?.format;
      if (format === "email") return `walk-${key.toLowerCase()}@walk.test`;
      if (format === "url") return `${ORIGIN}/walk`;
      const min = checks.find((c) => c.check === "min_length")?.minimum ?? 0;
      const max = checks.find((c) => c.check === "max_length")?.maximum ?? 64;
      return `walk-${key}`.padEnd(min, "x").slice(0, max);
    }
    case "number":
      return 1;
    case "boolean":
      return false;
    case "date":
      return new Date().toISOString();
    case "enum":
      return Object.values(d.entries as Record<string, unknown>)[0];
    case "literal":
      return (d.values as unknown[])[0];
    case "array":
      return [example(d.element as Zod, key, fx)];
    case "record":
      return {};
    case "union":
      return example((d.options as Zod[])[0]!, key, fx);
    case "intersection":
      return { ...(example(d.left as Zod, key, fx) as object), ...(example(d.right as Zod, key, fx) as object) };
    default:
      return `walk-${key}`;
  }
}

/** One endpoint of the shard's own Better Auth instance (`auth.api`): its path, method, and schemas. */
type Endpoint = { path?: string; options?: { method?: string | string[]; body?: Zod; query?: Zod } };

/** A row's request, valid for its endpoint: POST with the body its schema reads, or GET with its query. */
function rowRequest(ep: Endpoint, path: string, token: string, fx: Record<string, unknown>, edit?: (b: Record<string, unknown>) => void): Request {
  const m = ep.options?.method ?? "POST";
  // GET when the endpoint takes it (Better Auth's client calls `/get-session` so; its POST needs `deferSessionRefresh`).
  const method = Array.isArray(m) ? (m.includes("GET") ? "GET" : m[0]!) : m === "*" ? "POST" : m;
  const body = ep.options?.body ? (example(ep.options.body, "body", fx) as Record<string, unknown>) : {};
  const query = ep.options?.query ? (example(ep.options.query, "query", fx) as Record<string, unknown>) : {};
  edit?.(method === "GET" ? query : body);
  const qs = Object.keys(query).length ? `?${new URLSearchParams(Object.entries(query).map(([k, v]) => [k, typeof v === "string" ? v : JSON.stringify(v)]))}` : "";
  return new Request(`${ORIGIN}/api/auth${path}${qs}`, {
    method,
    headers: { "x-auth": "shards", origin: ORIGIN, authorization: `Bearer ${token}`, ...(method === "GET" ? {} : { "content-type": "application/json" }) },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
    // Better Auth's own redirects (a POST callback's 302 to its GET) are answers, never followed here.
    redirect: "manual",
  });
}

/** Per row, a change to the schema's request that Better Auth's client makes too. */
const EDIT: Record<string, (b: Record<string, unknown>) => void> = {
  // Better Auth's client sends no email here: a client call may not name one ("User email cannot be passed …").
  "/organization/list-user-invitations": (b) => void delete b.email,
  // A client may not name the key's owner (`SERVER_ONLY_PROPERTY`): the session's user is.
  "/api-key/create": (b) => void delete b.userId,
  // A team of its own, so the rows after it still find the walk's team.
  "/organization/remove-team": (b) => void (b.teamId = org.spareTeamId),
};

beforeAll(async () => {
  const c = new Client();
  // A user whose email's directory shard is 1: signed up there, homed there.
  const email = await emailAt(1);
  const up = await c.req("/api/auth/sign-up/email", { headers: { "x-auth": "shards" }, body: { email, password: "password-123456", name: "W" } });
  expect(up.status).toBe(200);
  user = { email, token: up.json.token, id: up.json.user.id };
  const o = await c.req("/api/auth/organization/create", { headers: { "x-auth": "shards", authorization: `Bearer ${user.token}` }, body: { name: "Walk", slug: await keyAt("slug", 3, () => `walk-${rnd()}`) } });
  expect(o.status).toBe(200);
  const [m] = (await sql(1, `SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`, o.json.id, user.id)) as Array<{ id: string }>;
  const team = async (name: string) => {
    const t = await c.req("/api/auth/organization/create-team", { headers: { "x-auth": "shards", authorization: `Bearer ${user.token}` }, body: { name, organizationId: o.json.id } });
    expect(t.status, t.text).toBe(200);
    return t.json.id as string;
  };
  org = { id: o.json.id, slug: o.json.slug, memberId: m!.id, teamId: await team("walk-team"), spareTeamId: await team("walk-spare") };
  const otherEmail = await emailAt(2);
  const up2 = await new Client().req("/api/auth/sign-up/email", { headers: { "x-auth": "shards" }, body: { email: otherEmail, password: "password-123456", name: "O" } });
  expect(up2.status).toBe(200);
  other = { email: otherEmail, token: up2.json.token, id: up2.json.user.id };
  // Its email verified: Better Auth 1.7.28 lists a user's invitations only for a verified session email.
  await sql(2, `UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`, other.id);
  const inv = await c.req("/api/auth/organization/invite-member", { headers: { "x-auth": "shards", authorization: `Bearer ${user.token}` }, body: { email: other.email, role: "admin", organizationId: org.id } });
  invitation = { status: inv.status, text: inv.text, id: inv.json?.id };
});

describe("§3.2's walk at N = 4", () => {
  it("every row, with a body valid for 1.7.28, reaches its keys' shard and answers its pinned status; a later slice's row is refused cleanly", async () => {
    const host: RouteHost = {
      n: N,
      project: "acme",
      apiKeyHeader: "x-api-key",
      placeKey: () => importPlaceKey(SHARDS_PLACE_KEY),
      secret: () => String(bindings.EMBER_AUTH_SECRET),
      stub: () => ({ handle: async () => new Response(), credentialHash: async () => null, ownsVerification: async () => false }),
    };
    // The endpoints of the config the shards serve, from shard 1's own instance (the tests share its isolate).
    const api = await runInDurableObject(raw(1), (i) => (i as unknown as { auth: { api: Record<string, Endpoint> } }).auth.api);
    const endpoints = new Map(Object.values(api).flatMap((e) => (e?.path ? [[e.path, e] as const] : [])));
    const outcomes: Record<string, string> = {};
    /** The organization rows walked, each with its pinned trace. */
    const traced: string[] = [];
    const fetchWorker = (await import("./helpers.ts")).worker;
    /** One row as `who`, asserted against `LATER` and `STATUS`. */
    async function walk(route: string, rule: AuthRoute, who: "member" | "invitee" | "accepted" | "target", token: string, fx: Record<string, unknown>) {
      // A plugin this config does not have answers Better Auth's 404; a route the Worker refuses is walked anyway.
      const ep = endpoints.get(route) ?? (rule.pending ? { options: { method: "GET" } } : undefined);
      if (!ep) return;
      const path = route.replace(/:([A-Za-z]+)/g, (_m, p: string) => PARAMS[p] ?? `walk-${p}`);
      const row = `${who} ${route}`;
      const later = LATER[row];
      const req = () => rowRequest(ep, path, token, fx, EDIT[route]);
      const routed = await routeRequest(host, req(), route.includes(":") ? path : route, bindings);
      const expected = routed.shard;
      const before = later ? await snapshot() : "";
      SHARDS_RPCS.length = 0;
      const traces: Array<[number, RouteTrace]> = [];
      SHARDS_ROUTES.on = (k, t) => void traces.push([k, t]);
      // The hook stays until the body is read (Mira r4902676950): a clause run while the answer streams is traced.
      let text: string;
      let res: Response;
      try {
        res = await fetchWorker.fetch(req());
        text = await res.text();
      } finally {
        delete SHARDS_ROUTES.on;
      }
      const handled = SHARDS_RPCS.filter(([, m]) => m === "handle").map(([k]) => k);
      // Each clause as `<shard>:<model>.<op>><target>`: O is the organization's shard (1), H the invitee's home (2; the
      // member is homed on O), a digit any other shard.
      const at = (k: number) => (k === 1 ? "O" : k === 2 ? "H" : String(k));
      const trace = traces.map(([k, t]) => `${at(k)}:${t.model}.${t.op}>${Array.isArray(t.to) ? t.to.map(at).join(",") : t.to}`);
      // §6.9 as a test (review A m-3): an organization row's clauses exactly, each where the table says; before the
      // `LATER` return, so a row refused there is pinned too (Mira r4902676961).
      if (route.startsWith("/organization/")) {
        traced.push(row);
        expect.soft(trace, row).toEqual(TRACE[row]);
      }
      let code: string | undefined;
      try {
        code = (JSON.parse(text) as { code?: string }).code;
      } catch {
        /* not JSON: an HTML page or a redirect */
      }
      outcomes[row] = `${res.status}${code ? ` ${code}` : ""} ${text.slice(0, 120)}`;
      // Soft: one run reports every row that fails, not only the first.
      // Valid for 1.7.28: the handler ran (no schema 400, no media type 415), and nothing was misrouted.
      expect.soft(code, `${row}: ${text}`).not.toBe("VALIDATION_ERROR");
      expect.soft(res.status, `${row}: ${text}`).not.toBe(415);
      expect.soft(code, `${row}: ${text}`).not.toBe("AuthMisrouted");
      if (later) {
        expect.soft(res.status, row).toBe(500);
        expect.soft(code, row).toBe("AuthNotRoutable");
        expect.soft(text, row).toContain(`#217 ${later}`);
        expect.soft(await snapshot(), `${row} committed nothing`).toBe(before);
        // A Worker-side refusal reaches no shard; one a shard makes reached the row's.
        if (rule.pending) expect.soft(handled, row).toEqual([]);
        else expect.soft(handled[0], row).toBe(expected);
        return;
      }
      expect.soft(code, `${row}: ${text}`).not.toBe("AuthNotRoutable");
      expect.soft(res.status, `${row}: ${text}`).toBe(STATUS[row]);
      // Every served row: nothing refused, and the organization tier read only on O, the caller's home, its copies,
      // the directory, or every shard (the invitations by email, §4.4).
      expect.soft(trace.filter((l) => l.endsWith(">refused")), row).toEqual([]);
      const astray = traces.filter(([, t]) => ORG_MODELS.has(t.model) && Array.isArray(t.to) && t.to.some((k) => !(who === "member" ? [1] : [1, 2]).includes(k)));
      expect.soft(astray, `${row}: ${trace.join(" ")}`).toEqual([]);
      // The Worker answers `/jwks` itself, from every shard's keys (`getJwks`, §15 row 10): no shard serves it.
      if (route === "/jwks") expect.soft(handled, row).toEqual([]);
      // The shard the route keys name served it; a redirect rule's first shard is the key's directory shard, and the
      // one re-send at most goes to the key's home.
      // A member homed off O with O active, without the cookie: its home checks the session and redirects once to O.
      else if (!rule.redirect) expect.soft(handled, row).toEqual(who === "accepted" && routed.activeOrg && expected !== 1 ? [expected, 1] : [expected]);
      else {
        expect.soft(handled[0], row).toBe(expected);
        expect.soft(handled.length, row).toBeLessThanOrEqual(2);
      }
    }

    // The member: every row, as the organization's owner, homed with it on shard 1.
    const mine = { organizationId: org.id, organizationSlug: org.slug, slug: org.slug, email: user.email, userId: user.id, name: "W", role: "owner", memberId: org.memberId, memberIdOrEmail: org.memberId, teamId: org.teamId, invitationId: invitation.id!, id: invitation.id!, password: "password-123456", currentPassword: "password-123456", newPassword: "password-123456", provider: "google", callbackURL: "/" };
    for (const [route, rule] of Object.entries(AUTH_ROUTES)) {
      // Sign-outs and deletions would end the walk's session, organization or invitation: walked by their own tests.
      if (/sign-out|delete-user|\/organization\/(delete|leave|cancel-invitation)$|revoke-sessions|revoke-other-sessions/.test(route)) continue;
      await walk(route, rule, "member", user.token, mine);
    }
    // The invitee: the organization's rows as a user homed on shard 2, invited to it (§6: what c5a and c5b complete),
    // walked before it accepts (accept-invitation last, below).
    expect(invitation.status, invitation.text).toBe(200);
    const theirs = { organizationId: org.id, teamId: org.teamId, invitationId: invitation.id!, id: invitation.id!, email: other.email, userId: other.id, role: "member", name: "I", slug: await keyAt("slug", 0, () => `walk-${rnd()}`) };
    for (const [route, rule] of Object.entries(AUTH_ROUTES)) {
      if (!route.startsWith("/organization/")) continue;
      if (/\/(delete|leave|reject-invitation|cancel-invitation|remove-member|remove-team|remove-team-member|delete-role|accept-invitation)$/.test(route)) continue;
      await walk(route, rule, "invitee", other.token, theirs);
    }
    // #217 c5a1 (§6.2): the accept is served on the organization's shard, which registers with the invitee's home first.
    await walk("/organization/accept-invitation", AUTH_ROUTES["/organization/accept-invitation"]!, "invitee", other.token, theirs);
    // The invitation accepted on the organization's shard (1), the member row there, its user copied (§6.3), and the
    // invitee's home (2) lists shard 1 among its references.
    expect(await sql(1, `SELECT "status" FROM "invitation" WHERE "id" = ?`, invitation.id)).toEqual([{ status: "accepted" }]);
    for (const k of [0, 1, 2, 3]) expect(await sql(k, `SELECT 1 AS m FROM "member" WHERE "userId" = ? AND "organizationId" = ?`, other.id, org.id), `member on ${k}`).toEqual(k === 1 ? [{ m: 1 }] : []);
    expect(await sql(1, `SELECT "home" FROM "_ember_auth_member_users" WHERE "id" = ?`, other.id)).toEqual([{ home: 2 }]);
    expect(await sql(2, `SELECT "shard", "live" FROM "_ember_auth_refs" WHERE "userId" = ?`, other.id)).toContainEqual({ shard: 1, live: 1 });
    // Then a member homed off O: its user row read on O from the copy (§6.3, §6.9's "copy").
    for (const route of ["/organization/get-full-organization", "/organization/list-members"]) await walk(route, AUTH_ROUTES[route]!, "accepted", other.token, theirs);
    // Re-check B m-2 on #401: the rows "c5b3 as built" departs on, as that member (an admin, O active since the accept,
    // a member of the walk's team): the caller's member row joined to its user on H, the target's too, and
    // set-active-team on O with its session write on H. The demotion last.
    // The owner signs in again: the member walk's session rows ended the first token.
    const owner = await new Client().req("/api/auth/sign-in/email", { headers: { "x-auth": "shards" }, body: { email: user.email, password: "password-123456" } });
    expect(owner.status, owner.text).toBe(200);
    const add = await new Client().req("/api/auth/organization/add-team-member", { headers: { "x-auth": "shards", authorization: `Bearer ${owner.json.token}` }, body: { teamId: org.teamId, userId: other.id, organizationId: org.id } });
    expect(add.status, add.text).toBe(200);
    const [own] = (await sql(1, `SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`, org.id, other.id)) as Array<{ id: string }>;
    const accepted = { ...theirs, email: `walk-invited-${rnd()}@walk.test`, memberId: own!.id, name: "I-team" };
    for (const route of ["has-permission", "get-active-member", "get-active-member-role", "invite-member", "create-team", "list-teams", "set-active-team", "update-member-role"]) await walk(`/organization/${route}`, AUTH_ROUTES[`/organization/${route}`]!, "accepted", other.token, accepted);
    // #403: the owner (homed on O) on that member as its target: the target's user read from O's copy. The removal last.
    const target = { ...mine, userId: other.id, memberId: own!.id, memberIdOrEmail: own!.id, role: "member" };
    for (const route of ["get-active-member-role", "update-member-role", "remove-member"]) await walk(`/organization/${route}`, AUTH_ROUTES[`/organization/${route}`]!, "target", owner.json.token as string, target);
    // Every pinned row was walked, and no row went unpinned; every organization row's trace was pinned and walked.
    expect(Object.keys(outcomes).filter((r) => !LATER[r]).sort()).toEqual(Object.keys(STATUS).sort());
    expect(traced.sort()).toEqual(Object.keys(TRACE).sort());
  });
});

/**
 * Each served row's answer to its valid request (Better Auth 1.7.28): the handler's own status. A 4xx here is the
 * handler refusing the walk's made-up token, code or id, past validation.
 */
const STATUS: Record<string, number> = {
  "member /get-session": 200,
  "member /token": 200,
  "member /list-sessions": 200,
  "member /revoke-session": 200,
  "member /update-user": 400,
  "member /change-password": 200,
  "member /verify-password": 200,
  "member /update-session": 400,
  "member /list-accounts": 200,
  "member /unlink-account": 400,
  "member /link-social": 200,
  "member /get-access-token": 400,
  "member /refresh-token": 400,
  "member /account-info": 400,
  "member /change-email": 400,
  "member /sign-up/email": 422,
  "member /sign-in/email": 200,
  "member /request-password-reset": 200,
  "member /send-verification-email": 200,
  "member /reset-password": 400,
  "member /reset-password/:token": 302,
  "member /verify-email": 302,
  "member /sign-in/social": 200,
  "member /callback/:id": 302,
  "member /jwks": 200,
  "member /ok": 200,
  "member /error": 200,
  "member /email-otp/send-verification-otp": 200,
  "member /email-otp/check-verification-otp": 400,
  "member /email-otp/verify-email": 400,
  "member /sign-in/email-otp": 400,
  "member /email-otp/request-password-reset": 200,
  "member /email-otp/reset-password": 400,
  "member /forget-password/email-otp": 200,
  "member /email-otp/request-email-change": 400,
  "member /email-otp/change-email": 400,
  "member /sign-in/magic-link": 200,
  "member /magic-link/verify": 302,
  "member /organization/create": 400,
  "member /organization/check-slug": 400,
  "member /organization/get-full-organization": 200,
  "member /organization/get-organization": 200,
  "member /organization/update": 200,
  "member /organization/set-active": 200,
  "member /organization/get-active-member": 200,
  "member /organization/get-active-member-role": 200,
  "member /organization/has-permission": 200,
  "member /organization/list-members": 200,
  "member /organization/remove-member": 400,
  "member /organization/update-member-role": 200,
  "member /organization/invite-member": 400,
  "member /organization/list-invitations": 200,
  "member /organization/get-invitation": 403,
  "member /organization/accept-invitation": 403,
  "member /organization/reject-invitation": 403,
  "member /organization/list": 200,
  "member /organization/list-user-invitations": 403,
  // The team rows (review B-6 on #381), in the table's order: the member owns the organization and its teams.
  "member /organization/create-team": 200,
  "member /organization/update-team": 200,
  "member /organization/remove-team": 200,
  "member /organization/list-teams": 200,
  "member /organization/list-team-members": 400,
  "member /organization/add-team-member": 200,
  "member /organization/remove-team-member": 200,
  "member /organization/set-active-team": 403,
  "member /organization/list-user-teams": 200,
  "member /two-factor/enable": 400,
  "member /two-factor/disable": 200,
  "member /two-factor/get-totp-uri": 401,
  "member /two-factor/generate-backup-codes": 401,
  "member /two-factor/send-otp": 400,
  "member /two-factor/verify-otp": 401,
  "member /two-factor/verify-totp": 401,
  "member /two-factor/verify-backup-code": 401,
  "member /api-key/create": 400,
  "member /api-key/get": 401,
  "member /api-key/update": 401,
  "member /api-key/delete": 401,
  "member /api-key/list": 401,
  "member /expo-authorization-proxy": 400,
  "invitee /organization/create": 200,
  "invitee /organization/check-slug": 400,
  "invitee /organization/get-full-organization": 403,
  "invitee /organization/get-organization": 403,
  "invitee /organization/update": 400,
  "invitee /organization/set-active": 403,
  "invitee /organization/get-active-member": 400,
  "invitee /organization/get-active-member-role": 403,
  "invitee /organization/has-permission": 401,
  "invitee /organization/list-members": 403,
  "invitee /organization/update-member-role": 400,
  "invitee /organization/invite-member": 400,
  "invitee /organization/list-invitations": 403,
  "invitee /organization/get-invitation": 200,
  "invitee /organization/accept-invitation": 200,
  "invitee /organization/list": 200,
  // #217 c5b3 (§4.4): every shard's invitations to the session's email, gathered on its home.
  "invitee /organization/list-user-invitations": 200,
  "accepted /organization/get-full-organization": 200,
  "accepted /organization/list-members": 200,
  "accepted /organization/has-permission": 200,
  "accepted /organization/get-active-member": 200,
  "accepted /organization/get-active-member-role": 200,
  "accepted /organization/invite-member": 200,
  "accepted /organization/create-team": 200,
  "accepted /organization/list-teams": 200,
  "accepted /organization/set-active-team": 200,
  "accepted /organization/update-member-role": 200,
  "target /organization/get-active-member-role": 200,
  "target /organization/update-member-role": 200,
  "target /organization/remove-member": 200,
  "invitee /organization/create-team": 403,
  "invitee /organization/update-team": 403,
  "invitee /organization/list-teams": 403,
  "invitee /organization/list-team-members": 400,
  "invitee /organization/add-team-member": 400,
  "invitee /organization/set-active-team": 400,
  "invitee /organization/list-user-teams": 403,
};
