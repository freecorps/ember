/**
 * #217 c1 (docs/design/auth-sharding.md §2.2, B4): Better Auth calls the id generator as `fn({ model })` and Ember's
 * tagged generator reads the row's bucket from the scope the adapter sets around each create. An id drawn outside a
 * create gets no such scope, so every such call site is listed in §2.2's table with how it is handled. This scans the
 * installed Better Auth (core and the `@better-auth/*` plugins this package depends on) for `<ctx>.generateId({ ... })`
 * calls and fails on one the table does not list: a Better Auth bump that adds one must not pass silently.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const pkg = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"), "utf8")) as {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
};

/**
 * §2.2's table: `<package>/<file under dist>` and the model each call passes, with its handling. The definition in
 * `create-context.mjs` (`options.advanced.generateId({ model, size })`) is the generator itself, which Auth shards
 * refuse in favour of `advanced.database.generateId` (`options.ts` `withShardHooks`).
 */
const KNOWN: Record<string, string> = {
  "better-auth/context/create-context.mjs:?": "the context's generator itself (the deprecated advanced.generateId, refused on Auth shards)",
  "better-auth/db/internal-adapter.mjs:session": "only with secondaryStorage, which Ember refuses; the session create hook sets id and token anyway",
  "better-auth/api/routes/sign-up.mjs:user": "the synthetic user of a hidden duplicate, never stored",
  "better-auth/plugins/organization/adapter.mjs:invitation": "only without advanced.database.generateId, which Auth shards always set",
  "@better-auth/api-key/index.mjs:apikey": "only with secondary storage, refused with it",
};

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
    } else if (/\.m?js$/.test(e) && !/\.d\.m?ts$/.test(e)) out.push(p);
  }
  return out;
}

/** `x.generateId({ ... })` (a method call on a context; the adapter's own `generateId$1({ model })` is not one). */
const CALL = /\.generateId\(\s*\{([^}]*)\}/g;

function callSites(name: string, file: string, source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(CALL)) {
    const model = /model:\s*"([^"]+)"/.exec(m[1]!)?.[1] ?? "?";
    out.push(`${name}/${relative(distOf(name), file).split(sep).join("/")}:${model}`);
  }
  return out;
}

const packages = ["better-auth", ...Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((n) => n.startsWith("@better-auth/") && n !== "@better-auth/utils" && n !== "@better-auth/test-utils")];
const found = packages.flatMap((name) => sources(distOf(name)).flatMap((file) => callSites(name, file, readFileSync(file, "utf8"))));

describe("generateId calls outside the adapter (§2.2, B4)", () => {
  it("scans the installed Better Auth and its plugins", () => {
    expect(packages).toEqual(expect.arrayContaining(["better-auth", "@better-auth/api-key", "@better-auth/core"]));
    // The scan sees the call sites it is about: it would not pass by matching nothing.
    expect(found).toContain("better-auth/db/internal-adapter.mjs:session");
  });

  it("every call site is in §2.2's table, and every entry of the table is still a call site", () => {
    expect([...new Set(found)].sort()).toEqual(Object.keys(KNOWN).sort());
  });

  it("a new call site fails the check", () => {
    const fake = "const id = ctx.context.generateId({ model: \"passkey\" });";
    const sites = callSites("better-auth", join(distOf("better-auth"), "plugins", "fake.mjs"), fake);
    expect(sites).toEqual(["better-auth/plugins/fake.mjs:passkey"]);
    expect(sites.every((s) => s in KNOWN)).toBe(false);
  });
});
