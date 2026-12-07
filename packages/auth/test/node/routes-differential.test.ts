/**
 * `authRoutes` (`src/routes.ts`) against better-call's own router, request by request (#285, review round 2). The rate
 * limiter skips a request `authRoutes` calls unroutable, so the two must agree on every request: a request better-call
 * would serve but `authRoutes` skipped would escape the limiter. Every endpoint of `auth.api` for the repo's two test
 * configs (`test/auth.config.ts`; `test/plugins/auth.config.ts`, with every plugin the repo uses), as
 * `resolveAuthOptions` builds them (jwt, bearer and Ember's own endpoints added); each path with its params filled, and
 * variants around it (trailing slash, `//`, an extra segment, upper case, percent-escapes, `..`, outside the base
 * path); seven methods; three base paths (`/api/auth`, `/auth/`, `/`), each with and without `advanced.skipTrailingSlashes`. better-call gets stub
 * endpoints with the same `path` and `options` (`createRouter` reads nothing else to route), so a stub answering is a
 * request routed, a 404 is not. The base path both are given is what Better Auth gives its router
 * (`new URL(ctx.baseURL).pathname`).
 */
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createRouter } from "better-call";
import { describe, expect, it } from "vitest";
import { resolveAuthConfig } from "../../src/define.ts";
import { resolveAuthOptions } from "../../src/options.ts";
import { authRoutes, routerBasePath } from "../../src/routes.ts";
import appConfig from "../auth.config.ts";
import pluginsConfig from "../plugins/auth.config.ts";

const METHODS = ["GET", "HEAD", "POST", "OPTIONS", "PUT", "DELETE", "PATCH"] as const;
const BASE_PATHS = ["/api/auth", "/auth/", "/"] as const;
const ORIGIN = "https://app.test";

type Endpoint = { path?: unknown; options?: { method?: unknown } };

function instance(config: typeof appConfig | typeof pluginsConfig, basePath: string, skipTrailingSlashes: boolean) {
  const resolved = resolveAuthOptions(resolveAuthConfig(config, {}), { project: "p" });
  return betterAuth({
    ...resolved,
    basePath,
    advanced: { ...resolved.advanced, skipTrailingSlashes },
    database: memoryAdapter({}),
    secret: "x".repeat(40),
    baseURL: ORIGIN,
  });
}

/** An endpoint path with its params filled: `:name` → a value, `*`/`**` → one or two segments. */
const fill = (path: string) =>
  path
    .split("/")
    .map((segment) => (segment.startsWith(":") ? "v1" : segment === "**" ? "a/b" : segment === "*" ? "a" : segment))
    .join("/");

/** The paths (below the base path) each endpoint path is tried with. */
function variants(path: string): string[] {
  const filled = fill(path);
  const first = filled.split("/")[1] ?? "";
  return [
    filled,
    `${filled}/`,
    filled.replace("/", "//"),
    `${filled}//`,
    `${filled}/extra`,
    filled.toUpperCase(),
    filled.replace(/[a-z]/, (c) => `%${c.charCodeAt(0).toString(16)}`),
    filled.replaceAll("-", "%2D"),
    `/${filled.slice(1).replaceAll("/", "%2F")}`,
    `/x/..${filled}`,
    `/%2e%2e${filled}`,
    `${filled}/..`,
    `/${first}`,
    `/${first}/`,
  ];
}

/** Whole pathnames around the base path, whatever the endpoints. */
const AROUND_BASE = (base: string) => {
  const b = base.replace(/\/+$/, "");
  return ["", "/", "//", b, `${b}/`, `${b}//`, `${b}x/ok`, `${b}/ok/`, `/other${b}/ok`, `/other/ok`, `${b.toUpperCase()}/ok`, `${b}/%6Fk`, `${b}/../ok`, `/ok`];
};

describe("authRoutes agrees with better-call's router", () => {
  it("the package and better-call (the copy better-auth imports) resolve the same rou3", () => {
    const pkg = fileURLToPath(new URL("../../package.json", import.meta.url).href);
    const own = createRequire(pkg);
    const betterAuth = realpathSync(join(dirname(pkg), "node_modules", "better-auth"));
    const betterCall = realpathSync(createRequire(join(betterAuth, "package.json")).resolve("better-call"));
    // The devDependency this test imports is the copy better-auth's router runs.
    expect(realpathSync(own.resolve("better-call"))).toBe(betterCall);
    const rou3 = (from: string) => realpathSync(createRequire(from).resolve("rou3"));
    expect(rou3(pkg)).toBe(rou3(betterCall));
  });

  for (const [name, config] of [
    ["test/auth.config.ts", appConfig],
    ["test/plugins/auth.config.ts", pluginsConfig],
  ] as const) {
    for (const configured of BASE_PATHS) {
      for (const skipTrailingSlashes of [false, true]) {
        it(`${name}, basePath ${JSON.stringify(configured)}, skipTrailingSlashes ${skipTrailingSlashes}`, async () => {
          const auth = instance(config, configured, skipTrailingSlashes);
          const ctx = (await auth.$context) as { baseURL?: string; options: { basePath?: string } };
          const basePath = routerBasePath(ctx.baseURL, ctx.options.basePath);
          const endpoints = Object.entries(auth.api as Record<string, Endpoint>);
          const stubs = Object.fromEntries(
            endpoints.map(([key, e]) => [key, Object.assign(async () => new Response("routed"), { path: e.path, options: e.options })]),
          );
          const router = createRouter(stubs as never, { openapi: { disabled: true }, basePath, skipTrailingSlashes });
          const routable = authRoutes(auth.api as Record<string, unknown>);

          const base = basePath === "/" ? "" : basePath.replace(/\/+$/, "");
          const paths = new Set(AROUND_BASE(basePath));
          for (const [, e] of endpoints) if (typeof e.path === "string" && e.path) for (const v of variants(e.path)) paths.add(`${base}${v}`);

          const disagreements: string[] = [];
          let routed = 0;
          let requests = 0;
          for (const path of paths) {
            for (const method of METHODS) {
              const request = new Request(`${ORIGIN}${path}`, { method });
              const res = await router.handler(request.clone() as Request);
              const served = res.status !== 404;
              requests++;
              if (served) routed++;
              if (routable(request, basePath, skipTrailingSlashes) !== served) disagreements.push(`${method} ${path} (better-call ${res.status})`);
            }
          }
          expect(disagreements).toEqual([]);
          // The table is not trivially empty or full.
          expect(routed).toBeGreaterThan(endpoints.length / 2);
          expect(routed).toBeLessThan(requests / 2);
        });
      }
    }
  }
});

describe("routerBasePath: the base path Better Auth's router strips", () => {
  it("the configured base URL's path when there is one", () => {
    expect(routerBasePath("https://app.test/api/auth", "/ignored")).toBe("/api/auth");
    expect(routerBasePath("https://app.test/auth/", undefined)).toBe("/auth/");
    expect(routerBasePath("https://app.test", "/api/auth")).toBe("/");
  });

  it("without one, the configured basePath, and Better Auth's default for an empty or missing one (`||`, not `??`)", () => {
    expect(routerBasePath(undefined, "/custom")).toBe("/custom");
    expect(routerBasePath(undefined, "")).toBe("/api/auth");
    expect(routerBasePath(undefined, undefined)).toBe("/api/auth");
    expect(routerBasePath("", "")).toBe("/api/auth");
  });

  it("matches what Better Auth's handler routes with, for an empty basePath and no base URL", async () => {
    const resolved = resolveAuthOptions(resolveAuthConfig(appConfig, {}), { project: "p" });
    const auth = betterAuth({ ...resolved, basePath: "", database: memoryAdapter({}), secret: "x".repeat(40) });
    const ctx = (await auth.$context) as { baseURL?: string; options: { basePath?: string } };
    const basePath = routerBasePath(ctx.baseURL, ctx.options.basePath);
    expect(basePath).toBe("/api/auth");
    const ok = await auth.handler(new Request(`${ORIGIN}/api/auth/ok`));
    expect(ok.status).toBe(200);
    const routable = authRoutes(auth.api as Record<string, unknown>);
    expect(routable(new Request(`${ORIGIN}/api/auth/ok`), basePath, false)).toBe(true);
    expect(routable(new Request(`${ORIGIN}/ok`), basePath, false)).toBe(false);
  });
});

describe("authRoutes on a URL it cannot parse", () => {
  it("answers routable (limited): a skipped limiter must never be the outcome of a malformed request", () => {
    const routable = authRoutes({ ok: Object.assign(() => undefined, { path: "/ok", options: { method: "GET" } }) });
    const unparseable = { url: "not a url", method: "GET" } as unknown as Request;
    expect(routable(unparseable, "/api/auth", false)).toBe(true);
  });
});
