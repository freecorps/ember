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
 * refuse; Ember draws through the adapter's `customIdGenerator` and the context's tagged `generateId` (`options.ts`).
 */
const KNOWN: Record<string, string> = {
  "better-auth/context/create-context.mjs:?": "the context's generator itself (the deprecated advanced.generateId, refused on Auth shards)",
  "better-auth/db/internal-adapter.mjs:session": "only with secondaryStorage, which Ember refuses; the session create hook sets id and token anyway",
  "better-auth/api/routes/sign-up.mjs:user": "the synthetic user of a hidden duplicate, never stored: tagged on this shard by the context's generator",
  "better-auth/plugins/organization/adapter.mjs:invitation": "drawn before the create, outside its scope: drawn again in the invitation's bucket (placement.ts)",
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

/** `x.generateId({ ... })` or `x.generateId?.({ ... })` (a method call on a context; the adapter's own `generateId$1({ model })` is not one). */
const CALL = /\.generateId(?:\?\.)?\(\s*\{([^}]*)\}/g;

function callSites(name: string, file: string, source: string): string[] {
  const out: string[] = [];
  for (const m of source.matchAll(CALL)) {
    const model = /model:\s*"([^"]+)"/.exec(m[1]!)?.[1] ?? "?";
    out.push(`${name}/${relative(distOf(name), file).split(sep).join("/")}:${model}`);
  }
  return out;
}

/**
 * Reads of the id options themselves (`advanced.database.generateId`, the deprecated `advanced.generateId`): Better
 * Auth branches on them, which is how setting one changed two of its behaviors (review A F2, F3: one verification row
 * per identifier, invitations by id without a verified email). On Auth shards Ember sets neither: the adapter's
 * `customIdGenerator` draws tagged ids (`adapter.ts` `placement`), so every such branch takes its N = 1 side. Each read
 * is listed, per file with its count, so a Better Auth bump that adds one is looked at.
 */
const READ = /advanced\??\.(?:database\??\.)?generateId|advancedOptions\.generateId/g;
const KNOWN_READS: Record<string, number> = {
  // The adapter factory's id field and transform: unset, so the factory takes Ember's `customIdGenerator`.
  "@better-auth/core/db/adapter/factory.mjs": 4,
  "@better-auth/core/db/adapter/get-id-field.mjs": 6,
  // `allowClientKeyRotation` refused only for `"serial"` ids.
  "@better-auth/oauth-provider/authorize-QdQa8Sf6.mjs": 2,
  // The context's generator (Ember's `ember-shards` plugin replaces `ctx.generateId`) and a memory-adapter warning.
  "better-auth/context/create-context.mjs": 4,
  // Column types for `"uuid"` and `"serial"` ids (Ember's DDL is its own, `ddl.ts`).
  "better-auth/db/get-migration.mjs": 2,
  // The deterministic verification id: one row per identifier (F2).
  "better-auth/db/verification.mjs": 1,
  // The invitation id drawn before the create (re-drawn in its bucket by `placement.ts`).
  "better-auth/plugins/organization/adapter.mjs": 1,
  // Opaque invitation ids, which decide whether acting on one needs a verified email (F3).
  "better-auth/plugins/organization/routes/crud-invites.mjs": 4,
};

function readSites(name: string, file: string, source: string): [string, number][] {
  const count = [...source.matchAll(READ)].length;
  return count ? [[`${name}/${relative(distOf(name), file).split(sep).join("/")}`, count]] : [];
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

  it("every read of the id options is known: on Auth shards neither is set, so each takes its N = 1 side (review A F8)", () => {
    const reads = Object.fromEntries(packages.flatMap((name) => sources(distOf(name)).flatMap((file) => readSites(name, file, readFileSync(file, "utf8")))));
    expect(reads).toEqual(KNOWN_READS);
  });
});
