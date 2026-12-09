/**
 * #217 c4a (docs/design/auth-sharding.md §3.2, §18 c4a row): `AUTH_ROUTES` against Better Auth's endpoint list. Scans the
 * installed Better Auth (core and its plugins) and the `@better-auth/*` plugins this package depends on for HTTP
 * endpoints (`createAuthEndpoint("<path>"`, server-only ones skipped), and fails on one the table does not route, so a
 * Better Auth bump that adds an endpoint must not pass silently. The plugins D-c10 refuses at N > 1 (`defineAuth`
 * throws for them, c6) are listed with that reason, not routed.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AUTH_ROUTES, authRouteMatch } from "../../src/routing.ts";

const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"), "utf8")) as {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};

/** Refused at N > 1 in v1 (D-c10, §9's table): `defineAuth` throws for these plugins (c6). By package, or core file prefix. */
const UNSUPPORTED: Record<string, string> = {
  "@better-auth/oauth-provider": "authorization codes cannot carry a tag (D-c10)",
  "@better-auth/scim": "multi-user transactions (D-c10)",
  "better-auth plugins/device-authorization/": "rows shared by the device and the approving user (D-c10)",
  "better-auth plugins/oauth-proxy/": "unaudited at N > 1 (D-c10)",
  "better-auth plugins/oauth-popup/": "unaudited at N > 1 (D-c10)",
};

/** Endpoints whose path is an option with a default (`options?.jwks?.jwksPath ?? "/jwks"`): the default, by file. */
const DEFAULT_PATHS: Record<string, string> = { "/jwks": "plugins/jwt/index.mjs", "/reference": "plugins/open-api/index.mjs" };

function distOf(name: string): string {
  let dir = dirname(require.resolve(name));
  while (!dir.endsWith(`${sep}dist`) && dirname(dir) !== dir) dir = dirname(dir);
  if (!dir.endsWith(`${sep}dist`)) throw new Error(`no dist directory for ${name}`);
  return dir;
}

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) {
      if (e !== "client" && e !== "test-utils") out.push(...sources(p));
    } else if (/\.m?js$/.test(e) && !/\.d\.m?ts$/.test(e) && !/^client\b/.test(e)) out.push(p);
  }
  return out;
}

/** Every HTTP endpoint path of the installed packages, with where it is defined. */
function endpoints(): Array<{ path: string; where: string }> {
  const names = ["better-auth", ...Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((n) => n.startsWith("@better-auth/") && n !== "@better-auth/core" && n !== "@better-auth/utils" && n !== "@better-auth/test-utils")];
  const out = new Map<string, { path: string; where: string }>();
  for (const name of names) {
    const dist = distOf(name);
    for (const file of sources(dist)) {
      const text = readFileSync(file, "utf8");
      const rel = relative(dist, file).split(sep).join("/");
      for (const [path, at] of Object.entries(DEFAULT_PATHS)) {
        if (name === "better-auth" && rel === at && text.includes(`?? "${path}"`)) out.set(`${path} ${name} ${rel}`, { path, where: `${name} ${rel}` });
      }
      // `createAuthEndpoint("/path"`, and a plugin's own factory of one (`createSiweNonceEndpoint("/siwe/nonce")`).
      for (const m of text.matchAll(/create\w*Endpoint(\.serverOnly)?\(\s*(?:"(\/[^"]*)"|'(\/[^']*)')/g)) {
        if (m[1]) continue;
        const path = (m[2] ?? m[3])!;
        const where = `${name} ${rel}`;
        out.set(`${path} ${where}`, { path, where });
      }
    }
  }
  return [...out.values()];
}

describe("AUTH_ROUTES covers Better Auth's endpoints (§3.2)", () => {
  const all = endpoints();
  const unsupported = (where: string) => Object.keys(UNSUPPORTED).find((p) => where.startsWith(p));

  it("every HTTP endpoint of an audited plugin is routed", () => {
    const missing = all.filter((e) => !unsupported(e.where) && !authRouteMatch(e.path)).map((e) => `${e.path} (${e.where})`);
    expect(missing).toEqual([]);
    // The scan sees the plugins it must: the Expo proxy, SSO, passkey, stripe, SIWE, API keys.
    for (const p of ["/expo-authorization-proxy", "/sign-in/sso", "/passkey/verify-authentication", "/subscription/upgrade", "/siwe/verify", "/api-key/create"]) {
      expect(all.some((e) => e.path === p), p).toBe(true);
    }
    expect(all.length).toBeGreaterThan(200);
  });

  it("every unsupported entry still names endpoints (a stale entry is removed, never kept)", () => {
    for (const p of Object.keys(UNSUPPORTED)) expect(all.some((e) => e.where.startsWith(p)), p).toBe(true);
  });

  it("a seeded unrouted endpoint is caught", () => {
    const seeded = [...all, { path: "/brand-new/endpoint", where: "better-auth plugins/new/index.mjs" }];
    expect(seeded.filter((e) => !unsupported(e.where) && !authRouteMatch(e.path)).map((e) => e.path)).toEqual(["/brand-new/endpoint"]);
  });

  it("every row of the table is an endpoint of the installed packages (no stale row)", () => {
    const paths = new Set(all.map((e) => e.path));
    const stale = Object.keys(AUTH_ROUTES).filter((r) => !paths.has(r));
    expect(stale).toEqual([]);
  });
});
