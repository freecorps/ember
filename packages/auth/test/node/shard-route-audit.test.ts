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
import { apiKey } from "@better-auth/api-key";
import { sso } from "@better-auth/sso";
import { stripe } from "@better-auth/stripe";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { admin, emailOTP, magicLink, organization, phoneNumber, username } from "better-auth/plugins";
import Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { AUTH_ROUTES, authRouteMatch, type AuthRoute } from "../../src/routing.ts";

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

/**
 * The fields an endpoint reads, from its source: `ctx.body.x`, `ctx.query.x`, `ctx.params.x` (or destructured), the keys of the
 * schemas it declares (inline, or a `const` its options name), plus its path's `:params`.
 */
function fieldsOf(text: string, at: number, path: string): Set<string> {
  const next = text.slice(at + 1).search(/create\w*Endpoint(\.serverOnly)?\(\s*["']\//);
  const chunk = text.slice(at, next === -1 ? undefined : at + 1 + next);
  const out = new Set([...path.matchAll(/:(\w+)/g)].map((m) => m[1]!));
  for (const m of chunk.matchAll(/ctx\.(?:body|query|params)\??\.(\w+)/g)) out.add(m[1]!);
  for (const m of chunk.matchAll(/\{([^{}]*)\}\s*=\s*ctx\.(?:body|query|params)\b/g)) for (const f of m[1]!.split(",")) out.add(f.trim().replace(/^\.\.\./, "").split(":")[0]!.trim());
  // A named schema: its `const`, up to the next top-level declaration.
  const schemas = [chunk, ...[...chunk.matchAll(/\b(?:body|query):\s*(\w+)/g)].map((m) => new RegExp(`\\nconst ${m[1]} = ([\\s\\S]*?)\\n(?:const|function|var|let|//) `).exec(text)?.[1] ?? "")];
  for (const t of schemas) for (const m of t.matchAll(/\b(\w+):\s*z\./g)) out.add(m[1]!);
  return out;
}

/** Every HTTP endpoint path of the installed packages, with where it is defined and the fields it reads. */
function endpoints(): Array<{ path: string; where: string; fields: Set<string> }> {
  const names = ["better-auth", ...Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((n) => n.startsWith("@better-auth/") && n !== "@better-auth/core" && n !== "@better-auth/utils" && n !== "@better-auth/test-utils")];
  const out = new Map<string, { path: string; where: string; fields: Set<string> }>();
  for (const name of names) {
    const dist = distOf(name);
    for (const file of sources(dist)) {
      const text = readFileSync(file, "utf8");
      const rel = relative(dist, file).split(sep).join("/");
      for (const [path, at] of Object.entries(DEFAULT_PATHS)) {
        if (name === "better-auth" && rel === at && text.includes(`?? "${path}"`)) out.set(`${path} ${name} ${rel}`, { path, where: `${name} ${rel}`, fields: new Set() });
      }
      // `createAuthEndpoint("/path"`, and a plugin's own factory of one (`createSiweNonceEndpoint("/siwe/nonce")`).
      for (const m of text.matchAll(/create\w*Endpoint(\.serverOnly)?\(\s*(?:"(\/[^"]*)"|'(\/[^']*)')/g)) {
        if (m[1]) continue;
        const path = (m[2] ?? m[3])!;
        const where = `${name} ${rel}`;
        out.set(`${path} ${where}`, { path, where, fields: fieldsOf(text, m.index!, path) });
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

  /** The fields a rule routes by (§3.1): its ids and its directory keys' fields. */
  const keyFields = (rule: AuthRoute): string[] =>
    rule.by.flatMap((by) => {
      switch (by) {
        case "id":
          return [...(rule.ids ?? [])];
        case "email":
          return ["email"];
        case "username":
          return [rule.field ?? "username"];
        case "phone":
          return [rule.field ?? "phoneNumber"];
        case "slug":
          return [rule.field ?? "slug"];
        case "sso":
          return [rule.field ?? "providerId"];
        default:
          return [];
      }
    });

  it("every field a rule routes by is one its endpoint reads in 1.7.28 (a wrong name fails here, Mira r4860754273)", () => {
    const wrong: string[] = [];
    for (const [route, rule] of Object.entries(AUTH_ROUTES)) {
      const read = new Set(all.filter((e) => e.path === route).flatMap((e) => [...e.fields]));
      for (const f of keyFields(rule)) if (!read.has(f)) wrong.push(`${route}: ${f}`);
    }
    expect(wrong).toEqual([]);
    // The scan reads schemas: accept-invitation's body, get-invitation's query.
    const fields = (p: string) => new Set(all.filter((e) => e.path === p).flatMap((e) => [...e.fields]));
    expect(fields("/organization/accept-invitation").has("invitationId")).toBe(true);
    expect(fields("/organization/get-invitation").has("id")).toBe(true);
    expect(fields("/organization/accept-invitation").has("organizationId")).toBe(false);
  });

  /**
   * Where each endpoint reads a field, from its own schemas at runtime (Better Auth's `auth.api`, every keyed plugin
   * installed): its path's params, its query schema's keys, its body schema's keys, and its methods.
   */
  type Zod = { _zod: { def: { type: string; [k: string]: unknown } } };
  const keysOf = (z: Zod | undefined): string[] => {
    if (!z?._zod) return [];
    const d = z._zod.def;
    switch (d.type) {
      case "object":
        return Object.keys((d.shape as Record<string, unknown>) ?? {});
      case "intersection":
        return [...keysOf(d.left as Zod), ...keysOf(d.right as Zod)];
      case "union":
        return ((d.options as Zod[]) ?? []).flatMap(keysOf);
      case "pipe":
        return keysOf(d.in as Zod);
      default:
        return d.innerType ? keysOf(d.innerType as Zod) : [];
    }
  };
  const located = () => {
    const auth = betterAuth({
      database: memoryAdapter({}),
      secret: "audit-secret-audit-secret-audit-secret",
      emailAndPassword: { enabled: true },
      plugins: [
        organization({ teams: { enabled: true }, dynamicAccessControl: { enabled: true } }),
        admin(),
        emailOTP({ async sendVerificationOTP() {} }),
        magicLink({ async sendMagicLink() {} }),
        username(),
        phoneNumber({ async sendOTP() {} }),
        apiKey(),
        sso({ domainVerification: { enabled: true } }),
        stripe({ stripeClient: new Stripe("sk_test_ember_fake"), stripeWebhookSecret: "whsec_fake", subscription: { enabled: true, plans: [] } }),
      ],
    });
    type Ep = { path?: string; options?: { method?: string | string[]; body?: Zod; query?: Zod } };
    return new Map(Object.values(auth.api as unknown as Record<string, Ep>).flatMap((e) => (e?.path ? [[e.path, e] as const] : [])));
  };

  it("every field a rule routes by is read where the Worker reads it: the path, a GET's query, another method's body (review B-1, B-3)", () => {
    const eps = located();
    const wrong: string[] = [];
    let checked = 0;
    for (const [route, rule] of Object.entries(AUTH_ROUTES)) {
      const fields = keyFields(rule).filter((f) => !route.includes(`:${f}`));
      if (fields.length === 0) continue;
      const ep = eps.get(route);
      if (!ep) {
        wrong.push(`${route}: no endpoint in the audit's config (add its plugin)`);
        continue;
      }
      const m = ep.options?.method ?? "POST";
      for (const method of Array.isArray(m) ? m : [m]) {
        const get = method === "GET" || method === "HEAD";
        const there = new Set(keysOf(get ? ep.options?.query : ep.options?.body));
        for (const f of fields) {
          checked++;
          if (!there.has(f)) wrong.push(`${route} ${method}: ${f} not in its ${get ? "query" : "body"}`);
        }
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(80);
  });

  it("a seeded key read from the wrong place is caught", () => {
    const eps = located();
    const ep = eps.get("/sign-in/email")!;
    // `/sign-in/email` is a POST whose email is in its body: a rule reading a GET's query would not find it there.
    expect(keysOf(ep.options?.body)).toContain("email");
    expect(keysOf(ep.options?.query)).not.toContain("email");
    // `/admin/revoke-user-session` reads `sessionToken`, never `userId` (B-3's row).
    const revoke = eps.get("/admin/revoke-user-session")!;
    expect(keysOf(revoke.options?.body)).toEqual(["sessionToken"]);
  });

  it("every row of the table is an endpoint of the installed packages (no stale row)", () => {
    const paths = new Set(all.map((e) => e.path));
    const stale = Object.keys(AUTH_ROUTES).filter((r) => !paths.has(r));
    expect(stale).toEqual([]);
  });
});
