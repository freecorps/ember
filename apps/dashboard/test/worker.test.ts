import { beforeEach, describe, expect, it } from "vitest";
import { functionStatsSql, limitWarnings, parseFunctionStats, SINGLETON_FEATURE, singletonRpcsPer1k, singletonStat } from "../src/metrics-sql.ts";
import { limitWarnings as engineLimitWarnings } from "../../../packages/server/src/limits.ts";
import { clearCapabilities, createDashboard, handleApi, verifyAccessJwt, type DashboardEnv } from "../src/worker.ts";
import { registry, seeded } from "./helpers.ts";

const get = (path: string, env: DashboardEnv, headers: Record<string, string> = {}, fetchImpl?: typeof fetch) => {
  const url = new URL(`https://dash.example${path}`);
  return handleApi(new Request(url, { headers }), env, url, fetchImpl);
};
const auth = { authorization: "Bearer dash-secret" };

describe("dashboard auth", () => {
  it("locked without Access or a token; token fallback works", async () => {
    expect((await get("/api/me", {})).status).toBe(403);
    const env: DashboardEnv = { DASHBOARD_TOKEN: "dash-secret" };
    expect((await get("/api/me", env)).status).toBe(401);
    expect((await get("/api/me", env, { authorization: "Bearer nope" })).status).toBe(401);
    const ok = await get("/api/me", env, auth);
    expect(await ok.json()).toMatchObject({ ok: true, via: "token", who: null, actor: "token", role: "admin", metrics: false, csrf: null });
  });

  it("verifies Cloudflare Access JWTs (RS256, audience, expiry, team certs)", async () => {
    const kp = (await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const jwk = { ...(await crypto.subtle.exportKey("jwk", kp.publicKey)), kid: "k1" };
    const b64 = (x: string | Uint8Array) => Buffer.from(x).toString("base64url");
    const sign = async (payload: Record<string, unknown>) => {
      const h = b64(JSON.stringify({ alg: "RS256", kid: "k1" }));
      const p = b64(JSON.stringify(payload));
      const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", kp.privateKey, new TextEncoder().encode(`${h}.${p}`)));
      return `${h}.${p}.${b64(sig)}`;
    };
    let certFetches = 0;
    const fetchImpl = (async (u: string) => {
      expect(String(u)).toBe("https://team.cloudflareaccess.com/cdn-cgi/access/certs");
      certFetches++;
      return new Response(JSON.stringify({ keys: [jwk] }));
    }) as typeof fetch;
    const exp = Math.floor(Date.now() / 1000) + 600;
    const good = await sign({ aud: ["aud1"], exp, iss: "https://team.cloudflareaccess.com", email: "ana@example.com" });
    const o = { teamDomain: "team.cloudflareaccess.com", aud: "aud1", fetch: fetchImpl };
    expect(await verifyAccessJwt(good, o)).toEqual({ email: "ana@example.com" });
    expect(await verifyAccessJwt(await sign({ aud: "other", exp }), o)).toBeNull();
    expect(await verifyAccessJwt(await sign({ aud: "aud1", exp: 1 }), o)).toBeNull();
    expect(await verifyAccessJwt(tamperSignature(good), o)).toBeNull();
    const env: DashboardEnv = { ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "aud1" };
    const me = await get("/api/me", env, { "cf-access-jwt-assertion": good }, fetchImpl);
    expect(await me.json()).toMatchObject({ via: "access", who: "ana@example.com", role: "read" });
    expect((await get("/api/me", env, {}, fetchImpl)).status).toBe(401);
    expect(certFetches).toBe(1);
  });
});

beforeEach(() => clearCapabilities());

describe("dashboard API", () => {
  it("projects, deployments and the shard catalog from the registry", async () => {
    const env: DashboardEnv = { DASHBOARD_TOKEN: "dash-secret", REGISTRY: registry() };
    const p = (await (await get("/api/projects", env, auth)).json()) as any;
    expect(p.projects).toMatchObject([{ name: "chat", repo: "git@x:chat", envs: [{ env: "dev", worker: "ember-chat-dev", shards: 0 }, { env: "prod", worker: "ember-chat-prod", shards: 1, last_deploy: 5 }] }]);
    const d = (await (await get("/api/deployments?project=chat&env=prod", env, auth)).json()) as any;
    expect(d.deployments).toMatchObject([{ version_id: "v1", strategy: "create" }]);
    const s = (await (await get("/api/shards?project=chat&env=prod", env, auth)).json()) as any;
    expect(s.shards).toMatchObject([{ shard: "org:acme", db_size: 8192 }]);
    expect((await get("/api/shards?project=Bad&env=prod", env, auth)).status).toBe(400);
  });

  it("proxies admin endpoints through a service binding with the project's admin token", async () => {
    const seen: Array<{ url: string; auth: string | null }> = [];
    const svc = {
      fetch: async (r: Request | string) => {
        const req = r as Request;
        seen.push({ url: req.url, auth: req.headers.get("authorization") });
        return new Response(JSON.stringify({ ok: true, shards: [{ shard: "org:acme", ready: true }] }), { headers: { "content-type": "application/json" } });
      },
    };
    const env: DashboardEnv = {
      DASHBOARD_TOKEN: "dash-secret",
      REGISTRY: registry(),
      EMBER_ADMIN_TOKENS: JSON.stringify({ "ember-chat-prod": "proj-admin" }),
      EMBER_SERVICES: JSON.stringify({ "ember-chat-prod": "EMBER_SVC_0" }),
      EMBER_SVC_0: svc,
    };
    // The catalog alone wakes no shard: nothing reaches the project, and the deployed schema comes with it.
    const cat = (await (await get("/api/shards?project=chat&env=prod&q=acme", env, auth)).json()) as any;
    expect([cat.shards.map((r: any) => r.shard), cat.expected, cat.status, seen.length]).toEqual([["org:acme"], "abc", null, 0]);
    const s = (await (await get("/api/shards?project=chat&env=prod&status=1", env, auth)).json()) as any;
    expect(s.status.shards[0].ready).toBe(true);
    const data = await get("/api/data?project=chat&env=prod&shard=org:acme&table=messages&cursor=5&evil=1", env, auth);
    expect(data.status).toBe(200);
    expect(seen.map((x) => x.url)).toEqual([
      "https://ember-chat-prod.internal/api/_ember/status?shard=org%3Aacme&unlisted=1",
      "https://ember-chat-prod.internal/api/_ember/capabilities",
      "https://ember-chat-prod.internal/api/_ember/data?shard=org%3Aacme&table=messages&cursor=5",
    ]);
    expect(seen.every((x) => x.auth === "Bearer proj-admin")).toBe(true);
    // A page that was told to open a shard which the project's catalog does not list says so (#1156).
    seen.length = 0;
    await get("/api/crons?project=chat&env=prod", env, { ...auth, "x-ember-unlisted": "1" });
    await get("/api/data?project=chat&env=prod&shard=old:a", env, { ...auth, "x-ember-unlisted": "1" });
    expect(seen.map((x) => x.url.split("/_ember/")[1])).toEqual(["crons?unlisted=1", "data?shard=old%3Aa&unlisted=1"]);
    expect((await get("/api/crons?project=chat&env=nope", env, auth)).status).toBe(404);
  });

  it("falls back to the public URL, and explains a missing admin token", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (u: string) => {
      urls.push(String(u));
      return Response.json({ ok: true, crons: [] });
    }) as typeof fetch;
    const env: DashboardEnv = { DASHBOARD_TOKEN: "dash-secret", REGISTRY: registry() };
    expect((await get("/api/crons?project=chat&env=prod", env, auth, fetchImpl)).status).toBe(412);
    env.EMBER_ADMIN_TOKEN = "shared";
    expect((await get("/api/crons?project=chat&env=prod", env, auth, fetchImpl)).status).toBe(200);
    expect(urls).toEqual(["https://ember-chat-prod.acme.workers.dev/api/_ember/capabilities", "https://ember-chat-prod.acme.workers.dev/api/_ember/crons"]);
  });

  it("functions: Analytics Engine SQL with the stored API token", async () => {
    let body = "";
    const fetchImpl = (async (u: string, init: RequestInit) => {
      expect(String(u)).toBe("https://api.cloudflare.com/client/v4/accounts/acc/analytics_engine/sql");
      expect((init.headers as Record<string, string>).authorization).toBe("Bearer cf");
      expect(init.redirect).toBe("manual");
      body = String(init.body);
      return new Response(JSON.stringify({ data: [{ project: "chat", env: "prod", fn: "m:send", kind: "mutation", timing: "rpc", calls: 10, errors: 1, p50: 2, p95: 9, rows_read: 50, rows_written: 20, bytes_out: 400 }], rows: 1 }));
    }) as typeof fetch;
    const env: DashboardEnv = { DASHBOARD_TOKEN: "dash-secret", REGISTRY: registry() };
    expect((await get("/api/functions?project=chat&env=prod", env, auth, fetchImpl)).status).toBe(412);
    Object.assign(env, { CF_API_TOKEN: "cf", CF_ACCOUNT_ID: "acc", METRICS_DATASET: "ember_spike_metrics" });
    const r = (await (await get("/api/functions?project=chat&env=prod&hours=6", env, auth, fetchImpl)).json()) as any;
    expect(r.functions).toEqual([{ project: "chat", env: "prod", fn: "m:send", kind: "mutation", timing: "rpc", calls: 10, errors: 1, errorRate: 0.1, p50: 2, p95: 9, rowsRead: 50, rowsWritten: 20, avgRowsRead: 5, bytesOut: 400, documentsRead: 0, limitPeaks: { rowsRead: 0, documentsRead: 0, rowsWritten: 0 }, singletonRpcs: { global: 0, system: 0, auth: 0 } }]);
    expect(body).toContain("FROM ember_spike_metrics");
    expect(body).toContain("blob1 = 'chat' AND blob2 = 'prod' AND index1 = 'chat/prod'");
    expect(body).toContain("INTERVAL '6' HOUR");
    // Real AE (platform E2E): IF() branches must share a type (Double), 0 would be refused with 422.
    expect(body).toContain("_sample_interval * double5, 0.0)");
    expect(r.totals).toBeUndefined();
  });

  it("functions: a redirect is an error that shows nothing of its answer or of its address", async () => {
    const env: DashboardEnv = { DASHBOARD_TOKEN: "dash-secret", REGISTRY: registry(), CF_API_TOKEN: "cf", CF_ACCOUNT_ID: "acc", METRICS_DATASET: "ember_spike_metrics" };
    const res = await get("/api/functions?project=chat&env=prod", env, auth, (async () => new Response('<a href="https://elsewhere.test/p?token=SECRET">Moved</a>', { status: 307, headers: { location: "https://elsewhere.test/p?token=SECRET" } })) as typeof fetch);
    const text = await res.text();
    expect(text).toContain("Analytics Engine SQL → HTTP 307: a redirect to https://elsewhere.test, not an answer of the Cloudflare API");
    expect(text).not.toContain("SECRET");
    expect(res.ok).toBe(false);
  });

  it("functions with totals=1: the unranked totals by kind beside the 200 ranked rows (the Health screen's figures)", async () => {
    const { functionTotalsSql } = await import("../src/metrics-sql.ts");
    const sql = functionTotalsSql({ dataset: "ember_metrics", project: "chat", env: "prod", sinceHours: 24 });
    expect(sql).toContain("GROUP BY kind");
    expect(sql).not.toContain("LIMIT");
    expect(sql).toContain("blob5 != 'rum'");
    expect(sql).toContain("SUM(double10 * _sample_interval * double5) AS singleton_global");
    expect(() => functionTotalsSql({ dataset: "x; DROP" })).toThrow();
    const bodies: string[] = [];
    const fetchImpl = (async (_u: string, init: RequestInit) => {
      const b = String(init.body);
      bodies.push(b);
      // The totals query (GROUP BY kind alone) sees a function the ranked rows left out: its singleton RPCs count.
      return Response.json(
        /GROUP BY kind\s*$/.test(b)
          ? { data: [{ kind: "query", calls: 2000, errors: 3, singleton_global: 1, singleton_system: 0, singleton_auth: 2 }, { kind: "subscription", calls: 900, errors: 0, singleton_global: 0, singleton_system: 0, singleton_auth: 0 }] }
          : { data: [{ project: "chat", env: "prod", fn: "q:list", kind: "query", timing: "rpc", calls: 1990, errors: 3 }] },
      );
    }) as typeof fetch;
    const env: DashboardEnv = { DASHBOARD_TOKEN: "dash-secret", REGISTRY: registry(), CF_API_TOKEN: "cf", CF_ACCOUNT_ID: "acc" };
    const r = (await (await get("/api/functions?project=chat&env=prod&hours=6&totals=1", env, auth, fetchImpl)).json()) as any;
    expect(bodies).toHaveLength(2);
    expect(r.functions).toHaveLength(1);
    expect(r.totals).toEqual([
      { kind: "query", calls: 2000, errors: 3, singletonRpcs: { global: 1, system: 0, auth: 2 } },
      { kind: "subscription", calls: 900, errors: 0, singletonRpcs: { global: 0, system: 0, auth: 0 } },
    ]);
    // The Health stat over the totals: 3 RPCs over 2,000 operations (subscription runs excluded).
    expect(singletonStat({ features: [SINGLETON_FEATURE] }, r.totals).value).toBe("1.5");
  });

  it("per-function series and errors: bucketed by window, the function name checked", async () => {
    const { functionSeriesSql, functionErrorsSql, parseFunctionSeries,
  seriesPeaks, bucketMinutes } = await import("../src/metrics-sql.ts");
    const sql = functionSeriesSql({ dataset: "ember_metrics", project: "chat", env: "prod", fn: "messages:send", sinceHours: 24 });
    expect(sql).toContain("toStartOfInterval(timestamp, INTERVAL '15' MINUTE) AS t");
    expect(sql).toContain("blob4 = 'messages:send'");
    expect([1, 6, 24, 72, 168].map(bucketMinutes)).toEqual([1, 5, 15, 60, 240]);
    expect(() => functionSeriesSql({ dataset: "ember_metrics", project: "chat", env: "prod", fn: "x' OR 1=1 --", sinceHours: 1 })).toThrow();
    expect(functionErrorsSql({ dataset: "ember_metrics", project: "chat", env: "prod", fn: "a:b", sinceHours: 6 })).toContain("blob6 = 'error'");
    expect(parseFunctionSeries({ data: [{ t: "2026-11-14 10:15:00", calls: "3", errors: 1, p50: 2, p95: 9, rows_read: 4, rows_written: 1 }] })).toEqual([
      { t: Date.UTC(2026, 10, 14, 10, 15), calls: 3, errors: 1, p50: 2, p95: 9, rowsRead: 4, rowsWritten: 1, limitPeaks: { rowsRead: 0, documentsRead: 0, rowsWritten: 0 } },
    ]);
    // The function page's "near a limit" warning comes from its own series (no second query over every function).
    expect(sql).toContain("MAX(double9) AS peak_rows_written");
    const pts = parseFunctionSeries({ data: [{ t: 1, peak_rows_read: 0.4 }, { t: 2, peak_rows_read: 0.8, peak_docs_read: 0.1 }] });
    expect(seriesPeaks(pts)).toEqual({ rowsRead: 0.8, documentsRead: 0.1, rowsWritten: 0 });
  });

  it("byte limit peaks (#236): MAX of double16/17, present when above 0, warned at 70% with the text ember dev prints", async () => {
    const { functionSeriesSql, parseFunctionSeries, seriesPeaks } = await import("../src/metrics-sql.ts");
    const sql = functionStatsSql({ dataset: "ember_metrics" });
    expect(sql).toContain("MAX(double16) AS peak_bytes_read");
    expect(sql).toContain("MAX(double17) AS peak_bytes_written");
    expect(functionSeriesSql({ dataset: "ember_metrics", project: "chat", env: "prod", fn: "a:b", sinceHours: 1 })).toContain("MAX(double17) AS peak_bytes_written");
    const [row] = parseFunctionStats({ data: [{ fn: "q:import", calls: 1, peak_bytes_read: 0.8, peak_bytes_written: 0 }] });
    expect(row!.limitPeaks).toEqual({ rowsRead: 0, documentsRead: 0, rowsWritten: 0, bytesRead: 0.8 });
    expect(limitWarnings(row!.limitPeaks).map((w) => w.counter)).toEqual(["bytesRead"]);
    const pts = parseFunctionSeries({ data: [{ t: 1, peak_bytes_written: 0.5 }, { t: 2, peak_bytes_written: 0.9 }] });
    expect(seriesPeaks(pts)).toEqual({ rowsRead: 0, documentsRead: 0, rowsWritten: 0, bytesWritten: 0.9 });
    for (const x of [{ bytesRead: 0.7 }, { bytesWritten: 1, rowsRead: 0.75 }, { bytesRead: 0.69 }]) expect(limitWarnings(x)).toEqual(engineLimitWarnings(x));
  });

  it("limit peaks: MAX of double7..9 per function, warned at 70% with the text ember dev prints", () => {
    const sql = functionStatsSql({ dataset: "ember_metrics" });
    expect(sql).toContain("MAX(double8) AS peak_docs_read");
    const [row] = parseFunctionStats({ data: [{ fn: "q:list", calls: 2, peak_docs_read: 0.75, docs_read: 30 }] });
    expect(row).toMatchObject({ documentsRead: 30, limitPeaks: { rowsRead: 0, documentsRead: 0.75, rowsWritten: 0 } });
    expect(limitWarnings(row!.limitPeaks).map((w) => w.counter)).toEqual(["documentsRead"]);
    // A copy (this module has no dependencies): the same text as @freecorps/ember-server's.
    for (const x of [{ rowsRead: 0.7 }, { documentsRead: 0.95, rowsWritten: 1 }, { rowsWritten: 0.8 }, { documentsRead: 0.5 }]) expect(limitWarnings(x)).toEqual(engineLimitWarnings(x));
  });

  it("singleton RPCs (PLAN D16): sample-weighted SUM of double10..12 per function; per 1k operations, subscription runs left out", () => {
    const sql = functionStatsSql({ dataset: "ember_metrics" });
    // Weighted like every count here: a sampled point stands for 1/rate executions, and so do its singleton calls.
    expect(sql).toContain("SUM(double10 * _sample_interval * double5) AS singleton_global");
    expect(sql).toContain("SUM(double11 * _sample_interval * double5) AS singleton_system");
    expect(sql).toContain("SUM(double12 * _sample_interval * double5) AS singleton_auth");
    // A mixed window: HTTP queries and mutations (rpc), socket mutations (commit), an action (wall) and its calls, and
    // the subscription runs the commits caused (not operations: 1 mutation × many subscribers).
    const rows = parseFunctionStats({
      data: [
        { fn: "q:list", kind: "query", timing: "rpc", calls: 1500, singleton_global: 3 },
        { fn: "m:send", kind: "mutation", timing: "rpc", calls: 300, singleton_auth: 2 },
        { fn: "m:send", kind: "mutation", timing: "commit", calls: 200, singleton_system: 1 },
        { fn: "a:sync", kind: "action", timing: "wall", calls: 100, singleton_global: 1 },
        { fn: "q:list", kind: "subscription", timing: "none", calls: 40_000 },
      ],
    });
    expect(rows.map((r) => r.singletonRpcs)).toEqual([{ global: 3, system: 0, auth: 0 }, { global: 0, system: 0, auth: 2 }, { global: 0, system: 1, auth: 0 }, { global: 1, system: 0, auth: 0 }, { global: 0, system: 0, auth: 0 }]);
    // 7 calls over 2,100 operations, not over 42,100 points.
    expect(singletonRpcsPer1k(rows)).toEqual({ per1k: (7 * 1000) / 2100, operations: 2100, global: 4, system: 1, auth: 2 });
    // Points written before the counts existed read 0; no operations, no rate.
    expect(singletonRpcsPer1k([{ kind: "query", calls: 10 }])).toEqual({ per1k: 0, operations: 10, global: 0, system: 0, auth: 0 });
    expect(singletonRpcsPer1k([{ kind: "subscription", calls: 10 }])).toBeNull();
    expect(singletonRpcsPer1k([])).toBeNull();
  });

  it("the Health stat: \"not reported\" for a runtime that predates the counts, unknown until its capabilities are known", () => {
    const rows = [{ kind: "query", calls: 2000, singletonRpcs: { global: 2, system: 0, auth: 1 } }];
    expect(singletonStat({ features: ["capabilities", SINGLETON_FEATURE] }, rows)).toEqual({ value: "1.5", hint: "global:main 2 · System 0 · Auth 1 over 2,000 operations (subscription runs not counted; points written before the runtime was updated read 0)" });
    // An older runtime: its points have no doubles 10..12, which read 0: never shown as a healthy 0.
    expect(singletonStat({ features: ["capabilities", "status"] }, rows)).toEqual({ value: "not reported", hint: "this runtime predates singleton counting: update @freecorps/ember-runtime and redeploy" });
    expect(singletonStat(undefined, rows).value).toBe("—");
    expect(singletonStat({ features: [SINGLETON_FEATURE] }, null).value).toBe("—");
    expect(singletonStat({ features: [SINGLETON_FEATURE] }, []).value).toBe("—");
    // Rows without counters (a dashboard Worker older than this screen): missing, not a measured 0. A measured 0 stays 0.
    expect(singletonStat({ features: [SINGLETON_FEATURE] }, [{ kind: "query", calls: 10 }])).toEqual({ value: "not reported", hint: "this dashboard Worker predates singleton counting: redeploy the dashboard (ember dashboard deploy)" });
    expect(singletonStat({ features: [SINGLETON_FEATURE] }, [{ kind: "query", calls: 10, singletonRpcs: { global: 0, system: 0, auth: 0 } }]).value).toBe("0");
  });

  it("SQL builder refuses injection in names", () => {
    expect(() => functionStatsSql({ dataset: "x; DROP" })).toThrow();
    expect(() => functionStatsSql({ dataset: "ok", project: "a' OR 1" })).toThrow();
    expect(parseFunctionStats({})).toEqual([]);
  });

  it("serves the SPA with a strict CSP", async () => {
    const app = createDashboard({ html: "<html></html>", js: "console.log(1)", css: "body{}" });
    const html = await app.fetch(new Request("https://dash.example/p/x"), {});
    expect(html.headers.get("content-security-policy")).toContain("default-src 'none'; script-src 'self'; style-src 'self'");
    expect(html.headers.get("content-security-policy")).not.toContain("unsafe");
    expect(await html.text()).toBe("<html></html>");
    expect((await app.fetch(new Request("https://dash.example/app.js"), {})).headers.get("content-type")).toMatch(/javascript/);
    expect((await app.fetch(new Request("https://dash.example/api/projects", { method: "POST" }), {})).status).toBe(405);
    expect((await app.fetch(new Request("https://dash.example/api/projects", { method: "OPTIONS" }), {})).status).toBe(405);
  });
});

describe("cost totals (GET /api/cost)", () => {
  it("the environment's usage by kind and timing (no ranking limit) and the catalog's whole storage", async () => {
    const { usageTotalsSql } = await import("../src/metrics-sql.ts");
    const sql = usageTotalsSql({ dataset: "ember_metrics", project: "chat", env: "prod", sinceHours: 24 });
    expect(sql).toContain("GROUP BY kind, timing");
    expect(sql).not.toContain("LIMIT");
    expect(sql).toContain("blob5 != 'rum'");
    const seen: string[] = [];
    const fetchImpl = (async (_u: string, init?: RequestInit) => {
      seen.push(String(init?.body));
      return Response.json({ data: [{ kind: "mutation", timing: "rpc", calls: 5, rows_read: 1, rows_written: 2, bytes_out: 3 }] });
    }) as unknown as typeof fetch;
    const env: DashboardEnv = { DASHBOARD_TOKEN: "dash-secret", REGISTRY: registry(), CF_API_TOKEN: "cf", CF_ACCOUNT_ID: "acc" };
    const r = (await (await get("/api/cost?project=chat&env=prod&hours=24", env, auth, fetchImpl)).json()) as any;
    expect(r).toEqual({ ok: true, usage: [{ kind: "mutation", timing: "rpc", calls: 5, rowsRead: 1, rowsWritten: 2, bytesOut: 3 }], storage: { shards: 1, bytes: 8192 } });
    expect(seen[0]).toContain("GROUP BY kind, timing");
    // A sentinel row (catalog §7.3) is not a shard: the storage count is unchanged (review A on #390, A-M1).
    const reg = seeded();
    reg.db.prepare("INSERT INTO shards VALUES ('chat', 'prod', ?, 'org', ?, NULL, 0, NULL, 0)").run("org:_ember catalog moved, upgrade the ember CLI", "_ember catalog moved, upgrade the ember CLI");
    const withSentinel = (await (await get("/api/cost?project=chat&env=prod&hours=24", { ...env, REGISTRY: reg.binding }, auth, fetchImpl)).json()) as any;
    expect(withSentinel.storage).toEqual({ shards: 1, bytes: 8192 });
  });
});

/**
 * The JWT with its signature's first character replaced. A first character carries 6 bits that all decode, so the
 * signature's bytes always change; a tail replacement can leave them equal (padding bits), a 1-in-2^k false pass.
 */
function tamperSignature(jwt: string): string {
  const [h, p, sig] = jwt.split(".") as [string, string, string];
  return [h, p, (sig[0] === "A" ? "B" : "A") + sig.slice(1)].join(".");
}
