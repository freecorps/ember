// Dashboard contract (docs/design/contracts.md "Dashboard"): roles, write protection (Origin, CSRF, content type),
// the audit log, typed confirmations on protected environments, and runtime capability detection.
import { beforeEach, describe, expect, it } from "vitest";
import { isAdminEmail } from "../src/auth.ts";
import { clearCapabilities, CSRF_HEADER, handleApi, ROUTES, sqlForAudit, summarizeArgs, type DashboardEnv } from "../src/worker.ts";
import { MAX_ARGS_TEXT } from "../src/audit.ts";
import { pass, type Target } from "../src/projects.ts";
import { seeded } from "./helpers.ts";

const ORIGIN = "https://dash.example";
const BOOKMARK = "00000000-00000008-00005119-0123456789abcdef";

interface Call {
  method: string;
  url: string;
  body: unknown;
}

/** A component's dashboard spec as the runtime lists it (`GET /api/_ember/dashboards`). */
const POOL_SPEC = {
  key: "pool",
  component: "workpool",
  label: "Pool",
  icon: "queue",
  scope: "shard",
  tabs: [],
  functions: {
    "@pool/lib:list": { type: "query", args: { kind: "object", fields: {} } },
    "@pool/lib:cancel": { type: "mutation", args: { kind: "object", fields: { id: { shape: { kind: "string" }, optional: false } } } },
    "@pool/lib:cancelAll": { type: "mutation", args: { kind: "object", fields: {} }, destructive: true },
  },
};

/** A project Worker behind a service binding: answers like @freecorps/ember-runtime's admin API. */
function fakeProject(o: { features?: string[] | null; fail?: boolean; specsDown?: boolean; capsDown?: boolean } = {}) {
  const calls: Call[] = [];
  const svc = {
    fetch: async (r: Request | string) => {
      const req = r as Request;
      const path = new URL(req.url).pathname;
      const body = req.method === "POST" ? (req.headers.get("content-type") === "application/octet-stream" ? await req.text() : await req.json()) : null;
      calls.push({ method: req.method, url: req.url, body });
      if (req.headers.get("authorization") !== "Bearer proj-admin") return Response.json({ ok: false, error: { code: "unauthenticated", message: "invalid admin token" } }, { status: 401 });
      if (path === "/api/_ember/capabilities") {
        if (o.capsDown) return Response.json({ ok: false, error: { code: "internal", message: "boom" } }, { status: 500 });
        if (o.features === null) return Response.json({ ok: false, error: { code: "not_found", message: "not found" } }, { status: 404 });
        return Response.json({ ok: true, level: 3, features: o.features ?? ["capabilities", "status", "bookmark", "bookmarks", "restore", "inspect", "data", "crons", "schema", "data/list", "data/insert", "data/patch", "data/replace", "data/delete", "functions", "run", "reactivity", "reactivity/profile", "jobs/run", "jobs/cancel", "crons/run", "files/content", "files/upload", "files/delete", "env/reveal", "keys/rotate", "env", "auth/users", "auth/sessions", "auth/revoke", "dashboards", "dashboards/query", "dashboards/run", "sql", "replicas", "replicas/resync", "replicas/lag", "files/orphans", "files/orphans/delete", "files/stuck", "files/stuck/delete", "due", "due/parked", "due/retry", "blobs", "blobs/body"], auth: false, files: false, system: true });
      }
      // The specs are read before a dashboard write is audited: they answer even when the project's writes fail.
      if (path === "/api/_ember/dashboards") {
        if (o.specsDown) throw new Error("connection reset");
        return Response.json({ ok: true, dashboards: [POOL_SPEC] });
      }
      if (o.fail) return Response.json({ ok: false, error: { code: "restore_failed", message: "boom" } }, { status: 500 });
      if (path === "/api/_ember/bookmark") return Response.json({ ok: true, shard: (body as { shard: string }).shard, bookmark: { id: 1, at: 1, bookmark: BOOKMARK, reason: "manual" } });
      if (path === "/api/_ember/env/reveal") return Response.json({ ok: true, name: "SMTP_PASSWORD", value: "s3cr3t-value" });
      if (path === "/api/_ember/keys/rotate") return Response.json({ ok: true, kids: ["k2"] });
      if (path === "/api/_ember/auth/revoke") return Response.json({ ok: true, value: { revoked: 1, sockets: 2, shards: (body as { shards: string[] }).shards.length } });
      if (path === "/api/_ember/files/upload") return Response.json({ ok: true, value: { id: "_storage_new", size: 10 } });
      if (path === "/api/_ember/files/delete" || path === "/api/_ember/jobs/cancel" || path === "/api/_ember/jobs/run" || path === "/api/_ember/crons/run") return Response.json({ ok: true, value: "job_2" });
      if (path === "/api/_ember/replicas/resync") return Response.json({ ok: true, value: { [(body as { source?: string }).source ?? "auth"]: { ok: true, targets: 1 } } });
      if (path === "/api/_ember/replicas") return Response.json({ ok: true, tables: [], sources: { auth: { enabled: true, journal: 0, convert: null, targets: [], next: null, outbox: { seq: 4, depth: 0, parked: 0, oldestAt: null }, maxAttempts: 10 } } });
      if (path === "/api/_ember/files/orphans") return Response.json({ ok: true, value: { scanned: 1, foreign: 0, young: 0, orphans: [], deleted: 0, skipped: [], graceMs: 0, cursor: null, done: true } });
      if (path === "/api/_ember/files/orphans/delete") return Response.json({ ok: true, value: { deleted: [], refused: [], skipped: [], graceMs: 0 } });
      if (path === "/api/_ember/files/stuck") return Response.json({ ok: true, value: { rows: [], cursor: null, done: true, totals: { count: 0, bytes: 0, referenced: 0 }, graceMs: 0 } });
      if (path === "/api/_ember/files/stuck/delete") return Response.json({ ok: true, value: { queued: [], refused: [], graceMs: 0 } });
      if (path === "/api/_ember/due") return Response.json({ ok: true, value: [] });
      if (path === "/api/_ember/due/parked") return Response.json({ ok: true, value: { rows: [], cursor: null } });
      if (path === "/api/_ember/due/retry") return Response.json({ ok: true, value: { retried: 1 } });
      if (path === "/api/_ember/sql") return Response.json({ ok: true, value: { columns: ["n"], rows: [[1]], rowsRead: 1, rowsWritten: 0, truncated: false, ms: 1, explain: false } });
      if (path === "/api/_ember/data/list") return Response.json({ ok: true, value: { page: [], isDone: true, continueCursor: "" } });
      if (path === "/api/_ember/dashboards/run") return Response.json({ ok: true, value: 1, ms: 1, type: "mutation", shard: (body as { shard: string }).shard });
      if (path === "/api/_ember/dashboards/query") return Response.json({ ok: true, value: [{ _id: "w1" }], ms: 1, type: "query", shard: new URL(req.url).searchParams.get("shard") });
      if (path === "/api/_ember/run") return Response.json({ ok: true, value: { who: (body as { as?: { subject: string } }).as?.subject ?? null }, ms: 1, type: "query" });
      if (path.startsWith("/api/_ember/data/")) return Response.json({ ok: true, value: path.endsWith("/delete") ? { deleted: 1 } : "messages_1" });
      if (path === "/api/_ember/restore") return Response.json({ ok: true, shard: (body as { shard: string }).shard, restoredTo: BOOKMARK, undo: BOOKMARK, version: 3, epoch: "e", schemaVersion: "abc" });
      if (path === "/api/_ember/inspect") return Response.json({ ok: false, error: { code: "not_found", message: "not found" } }, { status: 404 });
      return Response.json({ ok: false, error: { code: "not_found", message: "not found" } }, { status: 404 });
    },
  };
  return { svc, calls };
}

function setup(o: { features?: string[] | null; fail?: boolean; specsDown?: boolean; capsDown?: boolean; env?: Partial<DashboardEnv> } = {}) {
  const { db, binding } = seeded();
  const project = fakeProject(o);
  const env: DashboardEnv = {
    DASHBOARD_TOKEN: "dash-secret",
    DASHBOARD_READ_TOKEN: "read-secret",
    REGISTRY: binding,
    EMBER_ADMIN_TOKEN: "proj-admin",
    EMBER_SERVICES: JSON.stringify({ "ember-chat-prod": "EMBER_SVC_0", "ember-chat-dev": "EMBER_SVC_1" }),
    EMBER_SVC_0: project.svc,
    EMBER_SVC_1: project.svc,
    ...o.env,
  };
  const call = (method: string, path: string, init: { headers?: Record<string, string>; body?: unknown } = {}) => {
    // The binary route (file upload) takes its parameters in the query and raw bytes as the body.
    const binary = BINARY.has(path.split("?")[0]!) && init.body && typeof init.body === "object";
    const url = new URL(`${ORIGIN}${path}${binary ? `?${new URLSearchParams(init.body as Record<string, string>)}` : ""}`);
    const body = binary ? "file bytes" : init.body === undefined ? undefined : typeof init.body === "string" ? init.body : JSON.stringify(init.body);
    const req = new Request(url, { method, headers: init.headers ?? {}, ...(body !== undefined ? { body } : {}) });
    return handleApi(req, env, url);
  };
  const me = async (token = "dash-secret") => (await (await call("GET", "/api/me", { headers: { authorization: `Bearer ${token}` } })).json()) as { csrf: string; role: string; actor: string };
  /** A write the way the SPA sends it. */
  const post = async (path: string, body: unknown, o2: { token?: string; headers?: Record<string, string> } = {}) => {
    const token = o2.token ?? "dash-secret";
    const { csrf } = await me(token);
    return call("POST", path, {
      headers: { authorization: `Bearer ${token}`, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": typeOf(path), [CSRF_HEADER]: csrf, ...o2.headers },
      body,
    });
  };
  const audit = () => db.prepare("SELECT * FROM audit_log ORDER BY id").all() as Array<Record<string, unknown>>;
  return { db, env, project, call, me, post, audit };
}

beforeEach(() => clearCapabilities());

const writes = ROUTES.filter((r) => r.method !== "GET");
const BINARY = new Set(writes.filter((r) => "binary" in r && r.binary).map((r) => r.path));
const typeOf = (path: string) => (BINARY.has(path.split("?")[0]!) ? "application/octet-stream" : "application/json");
/** A valid body per write route (on the dev environment: no typed confirmation). */
const bodies: Record<string, Record<string, unknown>> = {
  "/api/bookmark": { project: "chat", env: "dev", shard: "org:acme", label: "before-import" },
  "/api/restore": { project: "chat", env: "dev", shard: "org:acme", bookmark: BOOKMARK },
  "/api/doc/insert": { project: "chat", env: "dev", shard: "org:acme", table: "messages", doc: { body: "secret plans", author: "ana" } },
  "/api/doc/patch": { project: "chat", env: "dev", shard: "org:acme", table: "messages", id: "messages_1", fields: { body: "secret plans" } },
  "/api/doc/replace": { project: "chat", env: "dev", shard: "org:acme", table: "messages", id: "messages_1", doc: { body: "secret plans", author: "ana" } },
  "/api/doc/delete": { project: "chat", env: "dev", shard: "org:acme", table: "messages", ids: ["messages_1"] },
  "/api/fn/run": { project: "chat", env: "dev", shard: "org:acme", fn: "messages:list", args: { channel: "secret plans", password: "hunter2" } },
  "/api/files/upload": { project: "chat", env: "dev", shard: "org:acme", contentType: "image/png" },
  "/api/files/delete": { project: "chat", env: "dev", shard: "org:acme", id: "_storage_01ABC" },
  "/api/jobs/cancel": { project: "chat", env: "dev", shard: "org:acme", id: "job_1" },
  "/api/jobs/run": { project: "chat", env: "dev", shard: "org:acme", fn: "jobs:record", args: { label: "secret plans" } },
  "/api/crons/run": { project: "chat", env: "dev", name: "cleanup" },
  "/api/due/retry": { project: "chat", env: "dev", shard: "org:acme", table: "sessions", index: "by_expiresAt", ids: ["sessions_1"] },
  "/api/env/reveal": { project: "chat", env: "dev", name: "SMTP_PASSWORD" },
  "/api/keys/rotate": { project: "chat", env: "dev" },
  "/api/users/revoke": { project: "chat", env: "dev", userId: "user_1", sessionId: "sess_1" },
  "/api/dash/run": { project: "chat", env: "dev", shard: "org:acme", dashboard: "pool", fn: "@pool/lib:cancel", args: { id: "secret plans" } },
  "/api/sql": { project: "chat", env: "dev", shard: "org:acme", sql: "SELECT count(*) FROM messages WHERE channel = ?", params: ["secret plans"] },
  "/api/replicas/resync": { project: "chat", env: "dev", shard: "org:acme", source: "auth" },
  "/api/files/orphans/delete": { project: "chat", env: "dev", keys: ["f/b3JnOmFjbWU/" + "ab".repeat(32)] },
  "/api/files/stuck/delete": { project: "chat", env: "dev", shard: "org:acme", ids: ["_storage_01ABC"] },
};

describe("roles", () => {
  it("dashboard token → admin, read token → read", async () => {
    const t = setup();
    expect(await t.me()).toMatchObject({ role: "admin", actor: "token" });
    expect(await t.me("read-secret")).toMatchObject({ role: "read", actor: "read-token" });
    expect((await t.call("GET", "/api/me", { headers: { authorization: "Bearer nope" } })).status).toBe(401);
  });

  it("Access emails are admins only when DASHBOARD_ADMINS lists them", () => {
    expect(isAdminEmail(undefined, "ana@x.com")).toBe(false);
    expect(isAdminEmail("ana@x.com, bob@y.com", "Ana@X.com")).toBe(true);
    expect(isAdminEmail("@x.com", "eve@x.com")).toBe(true);
    expect(isAdminEmail("@x.com", "eve@evilx.com")).toBe(false);
    expect(isAdminEmail("@x.com", "eve@x.com.evil")).toBe(false);
    expect(isAdminEmail("*", "anyone@z.io")).toBe(true);
    expect(isAdminEmail("ana@x.com", undefined)).toBe(false);
  });

  it("every write route is admin-only, CSRF-checked and audited (the table is the contract)", () => {
    expect(writes.length).toBeGreaterThan(0);
    for (const r of writes) {
      expect(r.role).toBe("admin");
      expect(bodies[r.path], `test body for ${r.path}`).toBeDefined();
    }
    for (const r of ROUTES.filter((x) => x.method === "GET")) expect(r.role).toBe("read");
  });

  // Review of PR 8 (N7): the runtime's `import/batch` writes raw values past `e2eeGuard` (`_e2ee`, `_bi_*`, encrypted
  // fields in clear): only the CLI's admin token reaches it, never a dashboard role.
  it("no route reaches the runtime's import endpoints", () => {
    for (const r of ROUTES) {
      expect(r.path).not.toMatch(/import/);
      expect((r as { feature?: string }).feature ?? "").not.toMatch(/^import/);
    }
  });
});

describe.each(writes.map((r) => [r.path, r] as const))("write %s", (path) => {
  const body = () => bodies[path]!;

  it("read role cannot write; the refusal is audited", async () => {
    const t = setup();
    const res = await t.post(path, body(), { token: "read-secret" });
    expect(res.status).toBe(403);
    expect((await res.json()) as unknown).toMatchObject({ error: { code: "forbidden" } });
    expect(t.project.calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(t.audit()).toMatchObject([{ actor: "read-token", role: "read", outcome: "denied", status: 403, error: "forbidden", project: "chat", env: "dev" }]);
  });

  it("refuses writes without the SPA's Origin, fetch metadata, content type and CSRF token", async () => {
    const t = setup();
    const { csrf } = await t.me();
    const good = { authorization: "Bearer dash-secret", origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": typeOf(path), [CSRF_HEADER]: csrf };
    const without = (k: string) => Object.fromEntries(Object.entries(good).filter(([h]) => h !== k));
    const cases: Array<[Record<string, string>, number, string]> = [
      [without("origin"), 403, "bad_origin"],
      [{ ...good, origin: "https://evil.example" }, 403, "bad_origin"],
      [{ ...good, origin: "null" }, 403, "bad_origin"],
      [{ ...good, "sec-fetch-site": "cross-site" }, 403, "bad_origin"],
      [{ ...good, "sec-fetch-site": "same-site" }, 403, "bad_origin"],
      [{ ...good, "content-type": "text/plain" }, 415, "bad_content_type"],
      [{ ...good, "content-type": BINARY.has(path) ? "application/json" : "application/octet-stream" }, 415, "bad_content_type"],
      [{ ...good, "content-type": "application/x-www-form-urlencoded" }, 415, "bad_content_type"],
      [without(CSRF_HEADER), 403, "bad_csrf"],
      [{ ...good, [CSRF_HEADER]: `${csrf[0] === "A" ? "B" : "A"}${csrf.slice(1)}` }, 403, "bad_csrf"],
    ];
    for (const [headers, status, code] of cases) {
      const res = await t.call("POST", path, { headers, body: body() });
      expect([res.status, ((await res.json()) as { error: { code: string } }).error.code], JSON.stringify(headers)).toEqual([status, code]);
    }
    // Another identity's token does not pass either.
    const readCsrf = (await t.me("read-secret")).csrf;
    expect(readCsrf).not.toBe(csrf);
    expect((await t.call("POST", path, { headers: { ...good, [CSRF_HEADER]: readCsrf }, body: body() })).status).toBe(403);
    expect(t.project.calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(t.audit().every((r) => r.outcome === "denied")).toBe(true);
    expect(t.audit()).toHaveLength(cases.length + 1);
    // DASHBOARD_ORIGIN replaces the request's own origin.
    const t2 = setup({ env: { DASHBOARD_ORIGIN: "https://dash.acme.com" } });
    expect((await t2.post(path, body())).status).toBe(403);
    expect((await t2.post(path, body(), { headers: { origin: "https://dash.acme.com" } })).status).toBe(200);
  });

  it("runs as admin and audits who, where, what and the outcome", async () => {
    const t = setup();
    const res = await t.post(path, body());
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ember-audit-id")).toBe("1");
    const posts = t.project.calls.filter((c) => c.method === "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toMatch(/^https:\/\/ember-chat-dev\.internal\/api\/_ember\//);
    const [row] = t.audit();
    expect(row).toMatchObject({ actor: "token", via: "token", role: "admin", project: "chat", env: "dev", shard: (body().shard as string | undefined) ?? null, outcome: "ok", status: 200, error: null });
    expect(typeof row!.target).toBe("string");
    // Document and argument values are user data: the log keeps names only; secrets never.
    expect(String(row!.args)).not.toContain("secret plans");
    expect(String(row!.args)).not.toContain("hunter2");
    expect(typeof row!.at).toBe("number");
    expect(row!.finished_at).toBeGreaterThanOrEqual(row!.at as number);
    expect(JSON.parse(String(row!.args))).toBeTypeOf("object");
    // The log is readable by any signed-in role.
    const list = (await (await t.call("GET", "/api/audit?project=chat&env=dev", { headers: { authorization: "Bearer read-secret" } })).json()) as { entries: unknown[] };
    expect(list.entries).toHaveLength(1);
  });

  it("a failing project call is audited as an error", async () => {
    const t = setup({ fail: true });
    const res = await t.post(path, body());
    expect(res.status).toBe(500);
    expect(t.audit()).toMatchObject([{ outcome: "error", status: 500, error: "restore_failed: boom" }]);
  });

  it("nothing reaches the project when the audit log cannot be written", async () => {
    const t = setup();
    const { csrf } = await t.me();
    t.db.exec("DROP TABLE audit_log; CREATE TABLE audit_log (id INTEGER PRIMARY KEY, only_this TEXT)");
    const res = await t.call("POST", path, {
      headers: { authorization: "Bearer dash-secret", origin: ORIGIN, "content-type": typeOf(path), [CSRF_HEADER]: csrf },
      body: body(),
    });
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("audit_unavailable");
    expect(t.project.calls.filter((c) => c.method === "POST")).toEqual([]);
  });

  it("an older runtime without the endpoint answers runtime_outdated, before anything is audited", async () => {
    const t = setup({ features: ["capabilities", "status"] });
    const res = await t.post(path, body());
    expect(res.status).toBe(501);
    expect((await res.json()) as unknown).toMatchObject({ error: { code: "runtime_outdated" } });
    expect(t.project.calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(t.audit()).toEqual([]);
  });
});

describe("typed confirmation on protected environments", () => {
  it("restore on prod needs the shard name typed; dev does not", async () => {
    const t = setup();
    const prod = { project: "chat", env: "prod", shard: "org:acme", bookmark: BOOKMARK };
    const none = await t.post("/api/restore", prod);
    expect(none.status).toBe(428);
    expect((await none.json()) as unknown).toMatchObject({ error: { code: "confirmation_required", data: { expected: "org:acme" } } });
    expect((await t.post("/api/restore", { ...prod, confirm: "org:acm" })).status).toBe(428);
    expect(t.project.calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(t.audit()).toEqual([]);
    expect((await t.post("/api/restore", { ...prod, confirm: "org:acme" })).status).toBe(200);
    expect((await t.post("/api/restore", { ...prod, env: "dev" })).status).toBe(200);
    // Non-destructive writes never ask.
    expect((await t.post("/api/bookmark", { project: "chat", env: "prod", shard: "org:acme" })).status).toBe(200);
    expect(t.audit().map((r) => [r.action, r.env, r.outcome])).toEqual([
      ["shard.restore", "prod", "ok"],
      ["shard.restore", "dev", "ok"],
      ["bookmark.create", "prod", "ok"],
    ]);
  });

  it("DASHBOARD_PROTECTED_ENVS picks the environments", async () => {
    const t = setup({ env: { DASHBOARD_PROTECTED_ENVS: "dev" } });
    expect((await t.post("/api/restore", { project: "chat", env: "dev", shard: "org:acme", bookmark: BOOKMARK })).status).toBe(428);
    expect((await t.post("/api/restore", { project: "chat", env: "prod", shard: "org:acme", bookmark: BOOKMARK })).status).toBe(200);
    expect(await t.me()).toMatchObject({ protectedEnvs: ["dev"] });
  });
});

describe("document writes", () => {
  it("delete on a protected env needs the table name typed; internal tables are refused before the project", async () => {
    const t = setup();
    const prod = { project: "chat", env: "prod", shard: "org:acme", table: "messages", ids: ["messages_1"] };
    const r = await t.post("/api/doc/delete", prod);
    expect([r.status, ((await r.json()) as { error: { data: { expected: string } } }).error.data.expected]).toEqual([428, "messages"]);
    expect((await t.post("/api/doc/delete", { ...prod, confirm: "messages" })).status).toBe(200);
    // Edits are not destructive: no confirmation on prod.
    expect((await t.post("/api/doc/patch", { ...prod, ids: undefined, id: "messages_1", fields: { body: "x" } })).status).toBe(200);
    for (const table of ["_jobs", "rl$buckets", ""]) expect((await t.post("/api/doc/insert", { ...prod, table, doc: {} })).status).toBe(400);
    expect((await t.post("/api/doc/delete", { ...prod, ids: [] })).status).toBe(400);
    expect((await t.post("/api/doc/patch", { ...prod, id: "messages_1", fields: [1] })).status).toBe(400);
    const posts = t.project.calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => [new URL(c.url).pathname, c.body])).toEqual([
      ["/api/_ember/data/delete", { shard: "org:acme", table: "messages", ids: ["messages_1"] }],
      ["/api/_ember/data/patch", { shard: "org:acme", table: "messages", id: "messages_1", fields: { body: "x" } }],
    ]);
    expect(t.audit().map((a) => [a.action, a.target, a.args])).toEqual([
      ["doc.delete", "messages_1", JSON.stringify({ table: "messages", ids: ["messages_1"] })],
      ["doc.patch", "messages_1", JSON.stringify({ table: "messages", id: "messages_1", fields: ["body"] })],
    ]);
  });
});

describe("function runner", () => {
  it("acting as a user is its own audit action; the identity goes to the project, never a token", async () => {
    const t = setup();
    const r = await t.post("/api/fn/run", { project: "chat", env: "prod", shard: "org:acme", fn: "auth:whoami", args: {}, as: { subject: "user_ana", claims: { role: "member" } } });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { value: { who: string } }).value.who).toBe("user_ana");
    const post = t.project.calls.find((c) => c.method === "POST")!;
    expect(post.body).toEqual({ shard: "org:acme", fn: "auth:whoami", args: {}, as: { subject: "user_ana", claims: { role: "member" } } });
    expect(t.audit()).toMatchObject([{ action: "function.run_as", target: "auth:whoami", outcome: "ok" }]);
    expect(JSON.parse(String(t.audit()[0]!.args))).toEqual({ fn: "auth:whoami", fields: [], as: "user_ana" });
    // A refused attempt to act as someone is recorded as function.run_as too.
    const denied = await t.post("/api/fn/run", { project: "chat", env: "prod", shard: "org:acme", fn: "auth:whoami", as: { subject: "user_bo" } }, { token: "read-secret" });
    expect(denied.status).toBe(403);
    expect(t.audit().pop()).toMatchObject({ action: "function.run_as", outcome: "denied", actor: "read-token" });
    // Plain runs are function.run; bad input never reaches the project.
    await t.post("/api/fn/run", { project: "chat", env: "prod", shard: "org:acme", fn: "messages:list" });
    expect(t.audit().map((a) => a.action)).toEqual(["function.run_as", "function.run_as", "function.run"]);
    for (const bad of [{ fn: "_ember:dataInsert" }, { fn: "a b" }, { fn: "x:y", args: [1] }, { fn: "x:y", as: { subject: "" } }, { fn: "x:y", as: { subject: "u", claims: [1] } }]) {
      expect((await t.post("/api/fn/run", { project: "chat", env: "prod", shard: "org:acme", ...bad })).status).toBe(400);
    }
    expect(t.project.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });
});

describe("declarative screens", () => {
  const h = { headers: { authorization: "Bearer read-secret" } };
  it("the read role reads specs and runs the queries they name; params are checked before the project", async () => {
    const t = setup();
    const specs = await t.call("GET", "/api/dash/specs?project=chat&env=prod", h);
    expect(((await specs.json()) as { dashboards: unknown[] }).dashboards).toEqual([POOL_SPEC]);
    const q = await t.call("GET", `/api/dash/query?project=chat&env=prod&shard=org:acme&dashboard=pool&fn=${encodeURIComponent("@pool/lib:list")}&args=${encodeURIComponent('{"status":"pending"}')}`, h);
    expect(q.status).toBe(200);
    expect((await q.json()) as unknown).toMatchObject({ ok: true, value: [{ _id: "w1" }] });
    const sent = new URL(t.project.calls.at(-1)!.url);
    expect([sent.pathname, Object.fromEntries(sent.searchParams)]).toEqual(["/api/_ember/dashboards/query", { dashboard: "pool", fn: "@pool/lib:list", args: '{"status":"pending"}', shard: "org:acme" }]);
    const before = t.project.calls.length;
    for (const bad of ["dashboard=pool&fn=a%20b", "dashboard=..&fn=x:y", "dashboard=pool&fn=x:y&shard=nocolon", `dashboard=pool&fn=x:y&args=${"x".repeat(9000)}`]) {
      expect((await t.call("GET", `/api/dash/query?project=chat&env=prod&${bad}`, h)).status, bad).toBeGreaterThanOrEqual(400);
    }
    expect(t.project.calls.slice(before).every((c) => new URL(c.url).pathname === "/api/_ember/capabilities")).toBe(true);
    // Reads are never audited (nor create the dashboard's tables).
    expect(t.db.prepare("SELECT name FROM sqlite_master WHERE name = 'audit_log'").all()).toEqual([]);
  });

  it("a destructive action on prod needs the function's name typed; a plain one does not", async () => {
    const t = setup();
    const prod = { project: "chat", env: "prod", shard: "org:acme", dashboard: "pool" };
    const none = await t.post("/api/dash/run", { ...prod, fn: "@pool/lib:cancelAll" });
    expect(none.status).toBe(428);
    expect((await none.json()) as unknown).toMatchObject({ error: { code: "confirmation_required", data: { expected: "cancelAll" } } });
    expect(t.project.calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(t.audit()).toEqual([]);
    expect((await t.post("/api/dash/run", { ...prod, fn: "@pool/lib:cancelAll", confirm: "cancelAll" })).status).toBe(200);
    expect((await t.post("/api/dash/run", { ...prod, fn: "@pool/lib:cancel", args: { id: "w1" } })).status).toBe(200);
    expect((await t.post("/api/dash/run", { ...prod, env: "dev", fn: "@pool/lib:cancelAll" })).status).toBe(200);
    expect(t.project.calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([
      // The project is told what the confirmation was for: it refuses a destructive function sent as a plain one.
      { shard: "org:acme", dashboard: "pool", fn: "@pool/lib:cancelAll", args: {}, destructive: true },
      { shard: "org:acme", dashboard: "pool", fn: "@pool/lib:cancel", args: { id: "w1" }, destructive: false },
      { shard: "org:acme", dashboard: "pool", fn: "@pool/lib:cancelAll", args: {}, destructive: true },
    ]);
    expect(t.audit().map((a) => [a.action, a.target, a.env, a.outcome, a.args])).toEqual([
      ["dashboard.run", "@pool/lib:cancelAll", "prod", "ok", JSON.stringify({ dashboard: "pool", fn: "@pool/lib:cancelAll", fields: [] })],
      ["dashboard.run", "@pool/lib:cancel", "prod", "ok", JSON.stringify({ dashboard: "pool", fn: "@pool/lib:cancel", fields: ["id"] })],
      ["dashboard.run", "@pool/lib:cancelAll", "dev", "ok", JSON.stringify({ dashboard: "pool", fn: "@pool/lib:cancelAll", fields: [] })],
    ]);
  });

  it("functions outside the spec, queries and unknown dashboards are refused before the project runs anything", async () => {
    const t = setup();
    const base = { project: "chat", env: "dev", shard: "org:acme", dashboard: "pool" };
    for (const [body, status, code] of [
      [{ ...base, fn: "@pool/lib:run" }, 403, "not_in_dashboard"],
      [{ ...base, fn: "@pool/lib:list" }, 403, "not_in_dashboard"],
      [{ ...base, dashboard: "other", fn: "@pool/lib:cancel" }, 404, "unknown_dashboard"],
      [{ ...base, dashboard: 3, fn: "@pool/lib:cancel" }, 400, "bad_request"],
      [{ ...base, fn: "@pool/lib:cancel", args: [1] }, 400, "bad_request"],
    ] as const) {
      const res = await t.post("/api/dash/run", body);
      expect([res.status, ((await res.json()) as { error: { code: string } }).error.code], JSON.stringify(body)).toEqual([status, code]);
    }
    expect(t.project.calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(t.audit()).toEqual([]);
  });

  it("a project that fails while its spec is read: 502 project_unreachable, nothing audited or run", async () => {
    const t = setup({ specsDown: true });
    const res = await t.post("/api/dash/run", { project: "chat", env: "prod", shard: "org:acme", dashboard: "pool", fn: "@pool/lib:cancelAll", confirm: "cancelAll" });
    expect([res.status, ((await res.json()) as { error: { code: string; message: string } }).error]).toEqual([502, { code: "project_unreachable", message: "connection reset" }]);
    expect(t.project.calls.filter((c) => c.method === "POST")).toEqual([]);
    expect(t.audit()).toEqual([]);
  });
});

describe("SQL Explorer", () => {
  const base = { project: "chat", env: "prod", shard: "org:acme" };
  it("admin only, never a typed confirmation (read-only), audited as sql.run with the text and the parameter count", async () => {
    const t = setup();
    const r = await t.post("/api/sql", { ...base, sql: "SELECT * FROM messages WHERE author = ? LIMIT 5", params: ["ana@x.test"], explain: true, limit: 50 });
    expect(r.status).toBe(200);
    expect((await r.json()) as unknown).toMatchObject({ ok: true, value: { columns: ["n"], rowsWritten: 0 } });
    expect(t.project.calls.filter((c) => c.method === "POST").map((c) => [new URL(c.url).pathname, c.body])).toEqual([
      ["/api/_ember/sql", { shard: "org:acme", sql: "SELECT * FROM messages WHERE author = ? LIMIT 5", params: ["ana@x.test"], explain: true, limit: 50 }],
    ]);
    const [row] = t.audit();
    expect(row).toMatchObject({ action: "sql.run", env: "prod", shard: "org:acme", target: "org:acme", outcome: "ok" });
    expect(JSON.parse(String(row!.args))).toEqual({ sql: "SELECT * FROM messages WHERE author = ? LIMIT 5", params: 1, explain: true, limit: 50 });
    // Parameter values are user data: never in the log.
    expect(String(row!.args)).not.toContain("ana@x.test");
    // The read role is refused (and the refusal logged), before the project.
    const denied = await t.post("/api/sql", { ...base, sql: "SELECT 1" }, { token: "read-secret" });
    expect(denied.status).toBe(403);
    expect(t.audit().at(-1)).toMatchObject({ action: "sql.run", outcome: "denied", actor: "read-token" });
    expect(t.project.calls.filter((c) => c.method === "POST")).toHaveLength(1);
  });

  it("the log keeps the first 2 KiB of a long query (and its length); bad bodies never reach the project", async () => {
    const t = setup();
    const sql = `SELECT ${Array.from({ length: 900 }, (_, i) => `c${i}`).join(", ")} FROM messages`;
    expect(sql.length).toBeGreaterThan(2048);
    expect((await t.post("/api/sql", { ...base, sql })).status).toBe(200);
    const args = JSON.parse(String(t.audit()[0]!.args)) as { sql: string; chars: number };
    expect(args.sql).toBe(`${sql.slice(0, 2048)}…`);
    expect(args.chars).toBe(sql.length);
    for (const bad of [{ sql: "" }, { sql: 5 }, { sql: "SELECT 1", limit: 0 }, { sql: "SELECT 1", limit: 5001 }, { sql: "SELECT 1", explain: "y" }, { sql: "SELECT ?", params: [{ a: 1 }] }, { sql: "SELECT ?", params: "x" }, { sql: "SELECT 1", shard: "no colon" }]) {
      expect((await t.post("/api/sql", { ...base, ...bad })).status, JSON.stringify(bad)).toBe(400);
    }
    // Longer than the runtime takes: refused here (413), not forwarded.
    expect((await t.post("/api/sql", { ...base, sql: `SELECT '${"x".repeat(100_000)}'` })).status).toBe(413);
    expect(t.project.calls.filter((c) => c.method === "POST")).toHaveLength(1);
    // Nor audited: the log has the one query that ran.
    expect(t.audit().map((r) => [r.action, r.outcome])).toEqual([["sql.run", "ok"]]);
  });

  it("a text that JSON escapes (quotes, control characters) is cut so the logged args stay whole JSON", async () => {
    const t = setup();
    const sql = `SELECT '${'"\\\u0001'.repeat(1500)}'`;
    expect((await t.post("/api/sql", { ...base, sql })).status).toBe(200);
    const stored = String(t.audit()[0]!.args);
    expect(stored.length).toBeLessThanOrEqual(MAX_ARGS_TEXT);
    const args = JSON.parse(stored) as { sql: string; chars: number };
    expect(args.chars).toBe(sql.length);
    expect(args.sql.endsWith("…")).toBe(true);
    expect(sql.startsWith(args.sql.slice(0, -1))).toBe(true);
    // A short one is kept whole, without `chars`.
    expect(sqlForAudit("SELECT 1")).toBe("SELECT 1");
    // A surrogate pair at the cut is not split.
    expect(sqlForAudit(`SELECT 'x${"😀".repeat(1500)}'`)).toMatch(/^SELECT 'x(😀)+…$/u);
  });

  it("a runtime before level 16 (no `sql` feature): runtime_outdated for the SQL page and for rows with bounds, id or search", async () => {
    // ADMIN_FEATURES of @freecorps/ember-runtime at level 15 (RUM is the last one; `sql` came at 16).
    const level15 = [
      "capabilities",
      "status",
      "data",
      "crons",
      "inspect",
      "bookmarks",
      "bookmark",
      "restore",
      "keys/rotate",
      "env/reveal",
      "schema",
      "data/list",
      "data/insert",
      "data/patch",
      "data/replace",
      "data/delete",
      "functions",
      "run",
      "reactivity",
      "reactivity/profile",
      "jobs/run",
      "jobs/cancel",
      "crons/run",
      "files/content",
      "files/upload",
      "files/delete",
      "env",
      "auth/users",
      "auth/sessions",
      "auth/revoke",
      "auth/revoke-sockets",
      "import/begin",
      "import/batch",
      "import/blob",
      "import/files",
      "import/finish",
      "import/hash",
      "import/meta",
      "import/export",
      "replicas",
      "replicas/resync",
      "preflight",
      "files/orphans",
      "dashboards",
      "dashboards/query",
      "dashboards/run",
      "run/read-only",
      "env-check",
      "rum",
    ];
    const t = setup({ features: level15 });
    const res = await t.post("/api/sql", { ...base, sql: "SELECT 1" });
    expect(res.status).toBe(501);
    expect((await res.json()) as unknown).toMatchObject({ error: { code: "runtime_outdated", data: { feature: "sql" } } });
    expect(t.audit()).toEqual([]);
    const h = { headers: { authorization: "Bearer read-secret" } };
    const rows = (qs: string) => t.call("GET", `/api/rows?project=chat&env=prod&shard=org:acme&table=messages${qs}`, h);
    expect((await rows("")).status).toBe(200);
    for (const qs of ["&id=messages_1", "&index=by_b&gt=1", "&lte=5", "&index=search_body&search=hi"]) expect((await rows(qs)).status, qs).toBe(501);
    // A level 16 runtime gets them forwarded as given (capabilities are cached per Worker for a minute: forget them).
    clearCapabilities();
    const t2 = setup();
    const ok = await t2.call("GET", `/api/rows?project=chat&env=prod&shard=org:acme&table=messages&index=by_b&eq=${encodeURIComponent("[1]")}&gte=2&lt=9&search=x&id=messages_1`, h);
    expect(ok.status).toBe(200);
    const sent = new URL(t2.project.calls.at(-1)!.url);
    expect(Object.fromEntries(sent.searchParams)).toEqual({ shard: "org:acme", table: "messages", index: "by_b", eq: "[1]", gte: "2", lt: "9", search: "x", id: "messages_1" });
    expect((await t2.call("GET", "/api/rows?project=chat&env=prod&shard=org:acme&table=messages&id=a%20b", h)).status).toBe(400);
    // Capabilities that could not be read: a plain page goes on, filters are not sent to a runtime that may ignore them.
    clearCapabilities();
    const t3 = setup({ capsDown: true });
    expect((await t3.call("GET", "/api/rows?project=chat&env=prod&shard=org:acme&table=messages", h)).status).toBe(200);
    const blind = await t3.call("GET", "/api/rows?project=chat&env=prod&shard=org:acme&table=messages&id=messages_1", h);
    expect(blind.status).toBe(500);
    expect(t3.project.calls.filter((c) => new URL(c.url).pathname === "/api/_ember/data/list")).toHaveLength(1);
  });
});

describe("settings and users", () => {
  it("a revealed secret reaches the caller but never the audit log", async () => {
    const t = setup();
    const r = await t.post("/api/env/reveal", { project: "chat", env: "prod", name: "SMTP_PASSWORD" });
    expect(((await r.json()) as { value: string }).value).toBe("s3cr3t-value");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(JSON.stringify(t.audit())).not.toContain("s3cr3t-value");
    expect(t.audit()).toMatchObject([{ action: "env.reveal", target: "SMTP_PASSWORD", outcome: "ok" }]);
    expect((await t.post("/api/env/reveal", { project: "chat", env: "prod", name: "BAD NAME" })).status).toBe(400);
  });

  it("key rotation on prod needs <project>/<env> typed", async () => {
    const t = setup();
    const r = await t.post("/api/keys/rotate", { project: "chat", env: "prod" });
    expect([r.status, ((await r.json()) as { error: { data: { expected: string } } }).error.data.expected]).toEqual([428, "chat/prod"]);
    expect((await t.post("/api/keys/rotate", { project: "chat", env: "prod", confirm: "chat/prod" })).status).toBe(200);
  });

  it("revoke sends the catalog's shards so live sockets are cut too; all sessions is its own audit action", async () => {
    const t = setup();
    await t.post("/api/users/revoke", { project: "chat", env: "prod", userId: "user_1" });
    const post = t.project.calls.find((c) => c.method === "POST")!;
    expect(post.body).toEqual({ userId: "user_1", shards: ["org:acme"] });
    await t.post("/api/users/revoke", { project: "chat", env: "prod", userId: "user_1", sessionId: "sess_9" });
    expect(t.audit().map((a) => [a.action, a.target])).toEqual([
      ["user.sign_out_all", "user_1"],
      ["session.revoke", "sess_9"],
    ]);
    // A malformed sessionId never widens to "every session".
    for (const sessionId of [5, true, {}, "", "a b"]) expect((await t.post("/api/users/revoke", { project: "chat", env: "prod", userId: "user_1", sessionId })).status).toBe(400);
    expect(t.project.calls.filter((c) => c.method === "POST")).toHaveLength(2);
  });

  it("the catalog's sentinel rows (catalog §7.3) are never shards: not listed, not counted, not sent as revoke targets (review A on #390, A-M1)", async () => {
    const t = setup();
    const SENTINEL = "_ember catalog moved, upgrade the ember CLI";
    for (const k of ["org", "team"]) t.db.prepare("INSERT INTO shards VALUES ('chat', 'prod', ?, ?, ?, NULL, 0, NULL, 0)").run(`${k}:${SENTINEL}`, k, SENTINEL);
    const h = { headers: { authorization: "Bearer dash-secret" } };
    const read = async (path: string) => (await (await t.call("GET", path, h)).json()) as Record<string, unknown>;
    expect(((await read("/api/shards?project=chat&env=prod")).shards as Array<{ shard: string }>).map((r) => r.shard)).toEqual(["org:acme"]);
    expect(((await read("/api/shards?project=chat&env=prod&q=catalog")).shards as unknown[]).length).toBe(0);
    const envs = ((await read("/api/projects")).projects as Array<{ envs: Array<{ env: string; shards: number }> }>)[0]!.envs;
    expect(envs.find((e) => e.env === "prod")?.shards).toBe(1);
    await t.post("/api/users/revoke", { project: "chat", env: "prod", userId: "user_1" });
    expect(t.project.calls.find((c) => c.method === "POST")!.body).toEqual({ userId: "user_1", shards: ["org:acme"] });
  });
});

describe("input validation", () => {
  it("bad bodies are refused before the project is called", async () => {
    const t = setup();
    for (const [path, body, code] of [
      ["/api/restore", { project: "chat", env: "dev", shard: "org:acme", bookmark: "x" }, "bad_bookmark"],
      ["/api/restore", { project: "chat", env: "dev", shard: "no colon", bookmark: BOOKMARK }, "bad_shard"],
      ["/api/bookmark", { project: "Chat", env: "dev", shard: "org:acme" }, "bad_request"],
      ["/api/bookmark", { project: "chat", env: "dev", shard: "org:acme", label: "a b" }, "bad_request"],
      ["/api/bookmark", "[1]", "bad_request"],
      ["/api/bookmark", "not json", "bad_request"],
    ] as const) {
      const res = await t.post(path, body);
      expect([res.status, ((await res.json()) as { error: { code: string } }).error.code], JSON.stringify(body)).toEqual([400, code]);
    }
    expect((await t.post("/api/bookmark", { project: "chat", env: "nope", shard: "org:acme" })).status).toBe(404);
    expect(t.project.calls.filter((c) => c.method === "POST")).toEqual([]);
  });
});

describe("audit args", () => {
  it("summaries drop secrets and bound sizes", () => {
    const s = summarizeArgs({ name: "API_KEY", value: "hunter2", password: "p", nested: { accessToken: "t", ok: 1 }, long: "x".repeat(500), list: Array.from({ length: 20 }, (_, i) => i) }) as Record<string, unknown>;
    expect(s.value).toBe("[redacted]");
    expect(s.password).toBe("[redacted]");
    expect((s.nested as Record<string, unknown>).accessToken).toBe("[redacted]");
    expect((s.nested as Record<string, unknown>).ok).toBe(1);
    expect(String(s.long)).toMatch(/… \(500 chars\)$/);
    expect((s.list as unknown[]).length).toBe(11);
    expect(JSON.stringify(s)).not.toMatch(/hunter2/);
  });
});

describe("runtime compatibility", () => {
  it("a runtime from before capabilities is level 1; an unknown admin path becomes runtime_outdated", async () => {
    const t = setup({ features: null });
    const h = { headers: { authorization: "Bearer read-secret" } };
    const caps = (await (await t.call("GET", "/api/capabilities?project=chat&env=prod", h)).json()) as { level: number; features: string[] };
    expect(caps.level).toBe(1);
    expect(caps.features).toContain("inspect");
    // inspect is in the legacy list, but this runtime 404s it: the generic 404 is translated.
    const res = await t.call("GET", "/api/inspect?project=chat&env=prod&shard=org:acme", h);
    expect(res.status).toBe(501);
    expect((await res.json()) as unknown).toMatchObject({ error: { code: "runtime_outdated", data: { feature: "inspect" } } });
  });

  it("/api/capabilities passes the project's refusal through (not a generic 502)", async () => {
    const t = setup({ env: { EMBER_ADMIN_TOKEN: "" } });
    const res = await t.call("GET", "/api/capabilities?project=chat&env=prod", { headers: { authorization: "Bearer read-secret" } });
    expect([res.status, ((await res.json()) as { error: { code: string } }).error.code]).toEqual([412, "no_admin_token"]);
    const t2 = setup({ env: { EMBER_ADMIN_TOKEN: "wrong" } });
    const res2 = await t2.call("GET", "/api/capabilities?project=chat&env=prod", { headers: { authorization: "Bearer read-secret" } });
    expect([res2.status, ((await res2.json()) as { error: { code: string } }).error.code]).toEqual([401, "unauthenticated"]);
  });

  it("a feature the runtime lists as missing is refused without calling it", async () => {
    const t = setup({ features: ["capabilities", "status"] });
    const res = await t.call("GET", "/api/bookmarks?project=chat&env=prod&shard=org:acme", { headers: { authorization: "Bearer read-secret" } });
    expect(res.status).toBe(501);
    expect(t.project.calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/_ember/capabilities"]);
  });
});

describe("per-project admin tokens", () => {
  it("the token `ember deploy` stores per Worker wins over the shared one; EMBER_ADMIN_TOKENS wins over both", async () => {
    const { adminTokenFor, adminTokenKey } = await import("../src/projects.ts");
    expect(adminTokenKey("ember-chat-prod")).toBe("EMBER_ADMIN_TOKEN__EMBER_CHAT_PROD");
    const env = { EMBER_ADMIN_TOKEN: "shared", [adminTokenKey("ember-chat-prod")]: "own" };
    expect(adminTokenFor(env, "ember-chat-prod")).toBe("own");
    expect(adminTokenFor(env, "ember-other-prod")).toBe("shared");
    expect(adminTokenFor({ ...env, EMBER_ADMIN_TOKENS: JSON.stringify({ "ember-chat-prod": "mapped" }) }, "ember-chat-prod")).toBe("mapped");
    // Reaches the project with it.
    const t = setup({ env: { EMBER_ADMIN_TOKEN: "wrong", [adminTokenKey("ember-chat-prod")]: "proj-admin" } });
    expect((await t.call("GET", "/api/capabilities?project=chat&env=prod", { headers: { authorization: "Bearer read-secret" } })).status).toBe(200);
  });
});

describe("catalog search", () => {
  it("?q= filters shards by name, with LIKE wildcards escaped", async () => {
    const t = setup();
    t.db.exec("INSERT INTO shards VALUES ('chat', 'prod', 'org:beta_1', 'org', 'beta_1', 'abc', 1, 1, 1), ('chat', 'prod', 'org:betaX1', 'org', 'betaX1', 'abc', 1, 1, 1)");
    const h = { headers: { authorization: "Bearer read-secret" } };
    const names = async (q: string) => ((await (await t.call("GET", `/api/shards?project=chat&env=prod&q=${encodeURIComponent(q)}`, h)).json()) as { shards: Array<{ shard: string }> }).shards.map((s) => s.shard).sort();
    expect(await names("beta")).toEqual(["org:betaX1", "org:beta_1"]);
    expect(await names("a_1")).toEqual(["org:beta_1"]);
    expect(await names("%")).toEqual([]);
  });

  it("a shard with the name searched comes first, whatever its size: the answer has the 500 largest", async () => {
    const t = setup();
    t.db.exec("INSERT INTO shards VALUES ('chat', 'prod', 'org:7', 'org', '7', 'abc', 1, 1, 1)");
    for (let i = 71_000; i < 71_600; i++) t.db.exec(`INSERT INTO shards VALUES ('chat', 'prod', 'org:${i}', 'org', '${i}', 'abc', ${i}, 1, 1)`);
    const res = await t.call("GET", "/api/shards?project=chat&env=prod&q=org:7", { headers: { authorization: "Bearer read-secret" } });
    const names = ((await res.json()) as { shards: Array<{ shard: string }> }).shards.map((s) => s.shard);
    expect([names.length, ...names.slice(0, 3)]).toEqual([500, "org:7", "org:71599", "org:71598"]);
  });
});

describe("relaying a project's answer", () => {
  it("a 404 is always declared JSON: an HTML body that names json in its content type is never served as HTML", async () => {
    const target: Target = { project: "chat", env: "prod", worker: "chat-prod", url: null };
    const html = new Response("<script>alert(1)</script>", { status: 404, headers: { "content-type": "text/html; x=json" } });
    const res = await pass(html, target, "dashboards");
    expect([res.status, res.headers.get("content-type"), res.headers.get("x-content-type-options")]).toEqual([404, "application/json", "nosniff"]);
  });
});

describe("local dev mode (`ember dev --dashboard`, DASHBOARD_DEV)", () => {
  const me = (url: string, env: DashboardEnv) => handleApi(new Request(url), env, new URL(url));
  const devEnv = (extra: Partial<DashboardEnv> = {}): DashboardEnv => ({ DASHBOARD_DEV: "1", REGISTRY: seeded().binding, ...extra });

  it("no login on a loopback host: the local admin", async () => {
    for (const host of ["http://127.0.0.1:8788", "http://localhost:8788", "http://[::1]:8788", "http://127.1.2.3"]) {
      const r = await me(`${host}/api/me`, devEnv());
      expect([host, r.status]).toEqual([host, 200]);
      expect(await r.json()).toMatchObject({ via: "dev", actor: "local-dev", role: "admin" });
    }
  });

  it("any other host is refused (a DNS-rebound page), and so is any other value", async () => {
    for (const host of ["http://evil.example", "http://127.0.0.1.evil.example", "https://dash.example", "http://10.0.0.2:8788"]) expect((await me(`${host}/api/me`, devEnv())).status).toBe(403);
    expect(await (await me("http://evil.example/api/me", devEnv())).json()).toMatchObject({ error: { code: "dev_loopback_only" } });
    expect((await me("http://127.0.0.1/api/me", devEnv({ DASHBOARD_DEV: "true" }))).status).toBe(403);
    // Unset (every deployed dashboard): the usual login.
    expect((await me("http://127.0.0.1/api/me", { REGISTRY: seeded().binding, DASHBOARD_TOKEN: "t" })).status).toBe(401);
  });

  it("never on Cloudflare (inside workerd), even on a loopback host", async () => {
    const nav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Cloudflare-Workers" }, configurable: true });
    try {
      const r = await me("http://127.0.0.1/api/me", devEnv({ DASHBOARD_TOKEN: "t" }));
      expect(r.status).toBe(403);
      expect(await r.json()).toMatchObject({ error: { code: "dashboard_locked" } });
    } finally {
      if (nav) Object.defineProperty(globalThis, "navigator", nav);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });

  it("writes still need the Origin, the content type and the CSRF token", async () => {
    const env = devEnv();
    const o = "http://127.0.0.1:8788";
    const csrf = ((await (await me(`${o}/api/me`, env)).json()) as { csrf: string }).csrf;
    const post = (headers: Record<string, string>) => {
      const url = `${o}/api/bookmark`;
      return handleApi(new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ project: "chat", env: "dev", shard: "global:main" }) }), env, new URL(url));
    };
    expect((await post({ origin: o })).status).toBe(403);
    expect((await post({ origin: "http://localhost:9999", [CSRF_HEADER]: csrf })).status).toBe(403);
  });
});

describe("replication and storage cleanup (admin API level 18)", () => {
  const h = { headers: { authorization: "Bearer read-secret" } };
  /**
   * Features of a runtime at level 17 (before the Replication screen and storage cleanup): `replicas` and
   * `replicas/resync` are level 10, the orphan listing `files/orphans` level 12, `dashboards/embed` level 17.
   */
  const level17 = ["capabilities", "status", "data", "replicas", "replicas/resync", "files/orphans", "files/delete", "sql", "dashboards", "dashboards/embed"];

  it("the read role sees replication and the orphan listing; the listing never asks the project to delete", async () => {
    const t = setup();
    const rep = await t.call("GET", "/api/replicas?project=chat&env=prod&source=auth&shard=org:acme", h);
    expect(rep.status).toBe(200);
    expect((await rep.json()) as unknown).toMatchObject({ sources: { auth: { outbox: { seq: 4 }, maxAttempts: 10 } } });
    expect(new URL(t.project.calls.at(-1)!.url).search).toBe("?source=auth&shard=org%3Aacme");
    const orphans = await t.call("GET", "/api/files/orphans?project=chat&env=prod&cursor=c1&limit=200&graceMs=0", h);
    expect(orphans.status).toBe(200);
    expect(t.project.calls.at(-1)).toMatchObject({ method: "POST", body: { cursor: "c1", limit: 200, graceMs: 0, delete: false } });
    // `delete` given by the caller is not forwarded (the read route only lists).
    await t.call("GET", "/api/files/orphans?project=chat&env=prod&delete=true", h);
    expect(t.project.calls.at(-1)!.body).toEqual({ delete: false });
    for (const qs of ["&limit=abc", "&graceMs=-1", "&cursor="]) expect((await t.call("GET", `/api/files/orphans?project=chat&env=prod${qs}`, h)).status, qs).toBe(400);
    const stuck = await t.call("GET", "/api/files/stuck?project=chat&env=prod&shard=org:acme&graceMs=0", h);
    expect(stuck.status).toBe(200);
    expect(new URL(t.project.calls.at(-1)!.url).searchParams.get("graceMs")).toBe("0");
    // Reads: nothing was audited (the log's table is created by the first write).
    expect(t.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'audit_log'").get()).toEqual({ n: 0 });
  });

  it("deleting orphans and stuck rows is destructive: the typed confirmation on prod, the keys in the audit log", async () => {
    const t = setup();
    const key = `f/b3JnOmFjbWU/${"cd".repeat(32)}`;
    const need = await t.post("/api/files/orphans/delete", { project: "chat", env: "prod", keys: [key, key] });
    expect(need.status).toBe(428);
    expect((await need.json()) as unknown).toMatchObject({ error: { data: { expected: "orphans" } } });
    const ok = await t.post("/api/files/orphans/delete", { project: "chat", env: "prod", keys: [key, key], graceMs: 0, confirm: "orphans" });
    expect(ok.status).toBe(200);
    expect(t.project.calls.at(-1)!.body).toEqual({ keys: [key], graceMs: 0 });
    const stuck = await t.post("/api/files/stuck/delete", { project: "chat", env: "prod", shard: "org:acme", ids: ["_storage_1", "_storage_2"], confirm: "org:acme" });
    expect(stuck.status).toBe(200);
    expect(t.project.calls.at(-1)!.body).toEqual({ shard: "org:acme", ids: ["_storage_1", "_storage_2"] });
    const rows = t.audit().filter((r) => r.outcome === "ok");
    expect(rows.map((r) => [r.action, r.target])).toEqual([["file.orphans_delete", key], ["file.stuck_delete", "2 files"]]);
    expect(JSON.parse(String(rows[0]!.args))).toEqual({ count: 1, keys: [key], graceMs: 0 });
    // Bad bodies never reach the project.
    const before = t.project.calls.length;
    for (const keys of [[], ["a b"], Array.from({ length: 101 }, (_, i) => `k${i}`)]) expect((await t.post("/api/files/orphans/delete", { project: "chat", env: "dev", keys })).status).toBe(400);
    expect((await t.post("/api/files/stuck/delete", { project: "chat", env: "dev", shard: "org:acme", ids: ["../x"] })).status).toBe(400);
    expect((await t.post("/api/replicas/resync", { project: "chat", env: "dev", shard: "org:acme", source: "a b" })).status).toBe(400);
    expect(t.project.calls.slice(before).filter((c) => c.method === "POST")).toEqual([]);
  });

  it("stuck ids are `_files` ids as the runtime makes them: `_storage_<ULID>`, or a Convex id kept by `ember import`", async () => {
    const t = setup();
    const ids = ["_storage_01JDZ8Q6Y2K3M4N5P6Q7R8S9TV", "jd7c6x5mbkxd2w6k3f0b0n9q9h6y2r1a"];
    const res = await t.post("/api/files/stuck/delete", { project: "chat", env: "dev", shard: "org:acme", ids, confirm: "org:acme" });
    expect(res.status).toBe(200);
    expect(t.project.calls.at(-1)!.body).toEqual({ shard: "org:acme", ids });
  });

  it("a resync is audited as replica.resync with its source, and asks for no typed confirmation", async () => {
    const t = setup();
    const res = await t.post("/api/replicas/resync", { project: "chat", env: "prod", shard: "org:acme", source: "global:main" });
    expect(res.status).toBe(200);
    expect(t.project.calls.at(-1)!.body).toEqual({ shard: "org:acme", source: "global:main" });
    expect(t.audit()).toMatchObject([{ action: "replica.resync", target: "org:acme", shard: "org:acme", outcome: "ok" }]);
    expect(JSON.parse(String(t.audit()[0]!.args))).toEqual({ source: "global:main" });
  });

  it("due indexes: the scope, table and index are forwarded; a retry is audited as due.retry, by ids or for every parked row", async () => {
    const t = setup();
    expect((await t.call("GET", "/api/due?project=chat&env=prod&shard=org:acme&table=x", h)).status).toBe(200);
    expect(new URL(t.project.calls.at(-1)!.url).search).toBe("?shard=org%3Aacme");
    expect((await t.call("GET", "/api/due/parked?project=chat&env=prod&shard=org:acme&table=rl$buckets&index=by_at&cursor=a_1&limit=50", h)).status).toBe(200);
    expect(Object.fromEntries(new URL(t.project.calls.at(-1)!.url).searchParams)).toEqual({ shard: "org:acme", table: "rl$buckets", index: "by_at", cursor: "a_1", limit: "50" });

    const at = { project: "chat", env: "prod", shard: "org:acme", table: "sessions", index: "by_expiresAt" };
    expect((await t.post("/api/due/retry", { ...at, ids: ["sessions_1", "sessions_1"] })).status).toBe(200);
    expect(t.project.calls.at(-1)).toMatchObject({ method: "POST", body: { shard: "org:acme", table: "sessions", index: "by_expiresAt", ids: ["sessions_1"] } });
    expect((await t.post("/api/due/retry", at)).status).toBe(200);
    expect(t.project.calls.at(-1)!.body).toEqual({ shard: "org:acme", table: "sessions", index: "by_expiresAt" });
    expect(t.audit().map((a) => [a.action, a.target, a.shard, a.outcome, JSON.parse(String(a.args))])).toEqual([
      ["due.retry", "sessions.by_expiresAt sessions_1", "org:acme", "ok", { table: "sessions", index: "by_expiresAt", count: 1, ids: ["sessions_1"] }],
      ["due.retry", "sessions.by_expiresAt", "org:acme", "ok", { table: "sessions", index: "by_expiresAt", all: true }],
    ]);
    // A component's rows have its table's name in their ids; any id the runtime takes goes through.
    for (const id of ["box$items_01MADH0000000000000000000", "a b", "x".repeat(200)]) {
      expect([id, (await t.post("/api/due/retry", { ...at, table: "box$items", index: "by_at", ids: [id] })).status]).toEqual([id, 200]);
      expect(t.project.calls.at(-1)!.body).toEqual({ shard: "org:acme", table: "box$items", index: "by_at", ids: [id] });
    }
    // Malformed ids never reach the project, where leaving them out means every parked row.
    const sent = t.project.calls.length;
    for (const ids of [[], null, "sessions_1", [""], ["x".repeat(201)], [1], Array.from({ length: 501 }, (_, i) => `s_${i}`)]) expect([ids, (await t.post("/api/due/retry", { ...at, ids })).status]).toEqual([ids, 400]);
    for (const bad of [{ table: "" }, { index: "a b" }, { table: "x;y" }]) expect((await t.post("/api/due/retry", { ...at, ...bad })).status).toBe(400);
    expect(t.project.calls).toHaveLength(sent);
  });

  it("a runtime before level 40: runtime_outdated for the due indexes, nothing audited", async () => {
    const t = setup({ features: level17 });
    for (const q of ["/api/due?project=chat&env=prod&shard=org:acme", "/api/due/parked?project=chat&env=prod&shard=org:acme&table=a&index=b"]) {
      const res = await t.call("GET", q, h);
      expect(res.status).toBe(501);
      expect((await res.json()) as unknown).toMatchObject({ error: { code: "runtime_outdated" } });
    }
    expect((await t.post("/api/due/retry", { project: "chat", env: "dev", shard: "org:acme", table: "a", index: "b" })).status).toBe(501);
    expect(t.audit()).toEqual([]);
  });

  it("a runtime before level 18: runtime_outdated for the orphan delete and stuck rows, the rest still answers", async () => {
    const t = setup({ features: level17 });
    expect((await t.call("GET", "/api/replicas?project=chat&env=prod", h)).status).toBe(200);
    expect((await t.call("GET", "/api/files/orphans?project=chat&env=prod", h)).status).toBe(200);
    const stuck = await t.call("GET", "/api/files/stuck?project=chat&env=prod&shard=org:acme", h);
    expect(stuck.status).toBe(501);
    expect((await stuck.json()) as unknown).toMatchObject({ error: { code: "runtime_outdated", data: { feature: "files/stuck" } } });
    for (const [path, body] of [["/api/files/orphans/delete", { project: "chat", env: "dev", keys: ["k"] }], ["/api/files/stuck/delete", { project: "chat", env: "dev", shard: "org:acme", ids: ["_storage_1"] }]] as const) {
      const res = await t.post(path, body);
      expect([path, res.status]).toEqual([path, 501]);
    }
    expect(t.audit()).toEqual([]);
  });
});
