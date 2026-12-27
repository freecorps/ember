// `ember migrate convex` and the app's env vars (#245): convex.config.ts's `defineApp({ env })` moves into
// ember.config.ts, `import { env } from "./_generated/server"` is kept, and the vars queries or mutations read are
// listed in `publicEnv` with a review finding each. End to end: the migrated folder's codegen types and checks `env`.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { codegen } from "../src/codegen/index.ts";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { cleanup, sampleProject, TMP } from "./helpers.ts";

let seq = 0;
function write(dir: string, files: Record<string, string>) {
  rmSync(dir, { recursive: true, force: true });
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
}
function snippet(files: Record<string, string>): MigrateResult {
  const dir = join(TMP, `migrate-env-${process.pid}-${seq++}`, "convex");
  write(dir, files);
  try {
    return migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}

const CONFIG = `import { defineApp } from "convex/server";
import { v } from "convex/values";

const app = defineApp({
  env: {
    STRIPE_KEY: v.string(),
    APP_URL: v.string(),
    MODE: v.optional(v.union(v.literal("test"), v.literal("live"))),
  },
});

export default app;
`;
/** What every generated config has: a transaction may do what it may on Convex. */
const LIMITS = snippet({ "a.ts": "export const a = 1;\n" }).outputs["ember.config.ts"]!.match(/^ {2}\/\/ What one query[^]*? {2}limits: .*\n/m)![0];
const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({ notes: defineTable({ body: v.string() }) });
`;
const BILLING = `import { action, env } from "./_generated/server";
const client = { key: env.STRIPE_KEY };
export const charge = action({ args: {}, handler: async () => client.key.length + env.APP_URL.length });
`;
const SETTINGS = `import { query, mutation, env } from "./_generated/server";
export const url = query({ args: {}, handler: async () => env.APP_URL });
export const mode = query({ args: {}, handler: async () => env["MODE"] ?? null });
export const stamp = mutation({ args: {}, handler: async (ctx) => { await ctx.db.insert("notes", { body: env.APP_URL + String(env.NODE_ENV) }); } });
`;
const HTTP = `import { httpRouter } from "convex/server";
import { httpAction, env } from "./_generated/server";
const http = httpRouter();
http.route({ path: "/about", method: "GET", handler: httpAction(async () => new Response(env.APP_URL)) });
export default http;
`;

describe("an app that stores files: `storage` in ember.config.ts", () => {
  const LINE = 'storage: { fileIds: "unique", unreferenced: "keep", deleteInUse: "allow" },';
  const DIRECT = 'import { action } from "./_generated/server";\nexport const keep = action({ args: {}, handler: async (ctx) => ctx.storage.store(new Blob(["x"])) });\n';
  const ids = (files: Record<string, string>) => {
    const r = snippet({ "schema.ts": SCHEMA, ...files });
    return { config: r.outputs["ember.config.ts"], r, items: r.findings.filter((f) => /^file-/.test(f.code)).map((f) => `${f.file} ${f.severity} ${f.code}`).sort() };
  };

  it("with no convex.config.ts, in each way that a call may be hidden", () => {
    const ways = {
      direct: DIRECT,
      destructured: 'import { action } from "./_generated/server";\nexport const keep = action({ args: {}, handler: async ({ storage }) => storage.store(new Blob(["x"])) });\n',
      any: 'export const keep = async (anything: any) => anything["storage"]["store"](new Blob(["x"]));\n',
      upload: 'import { mutation } from "./_generated/server";\nexport const ticket = mutation({ args: {}, handler: async (ctx) => ctx.storage.generateUploadUrl() });\n',
      field: 'import { v } from "convex/values";\nexport const file = v.id("_storage");\n',
    };
    for (const [way, text] of Object.entries(ways)) {
      const { config, r, items } = ids({ "receipts.ts": text });
      expect(config, way).toContain(`export default defineApp({\n${LIMITS}  // Files as in Convex.`);
      expect(config, way).toContain(`\n  ${LINE}\n});\n`);
      expect(items, way).toEqual(["ember.config.ts info file-delete", "ember.config.ts info file-gc", "ember.config.ts info file-ids"]);
      expect(r.files.find((f) => f.file === "ember.config.ts"), way).toMatchObject({ status: "generated", changes: { limits: 1, storage: 1 } });
    }
    expect(ids({ "receipts.ts": BILLING.replace("env.APP_URL.length", "1") }).config).not.toContain("storage");
  });

  it("beside what convex.config.ts gives, and alone where its env is for a person", () => {
    const own = ids({ "receipts.ts": DIRECT, "convex.config.ts": CONFIG }).config!;
    expect(own.indexOf("env: {")).toBeGreaterThan(0);
    expect(own).toContain(`\n  ${LINE}\n});\n`);
    const parts = ids({ "receipts.ts": DIRECT, "convex.config.ts": 'import { defineApp } from "convex/server";\nimport workpool from "@convex-dev/workpool/convex.config";\nconst app = defineApp();\napp.use(workpool, { name: "pool" });\nexport default app;\n' }).config!;
    expect(parts).toContain(`\n  ${LINE}\n}).use(workpool, { name: "pool" });\n`);
    const unread = ids({ "receipts.ts": DIRECT, "convex.config.ts": 'import { defineApp } from "convex/server";\nimport { v } from "convex/values";\nconst env = { KEY: v.string() };\nexport default defineApp({ env });\n' });
    expect(unread.config).toContain(LINE);
    expect(unread.r.findings.map((f) => f.code)).toContain("convex-config");
  });

  const config = (storage: string) => `import { defineApp } from "@freecorps/ember-server";\nexport default defineApp({${storage}});\n`;
  it("an ember.config.ts that is there is the app's: an item for each rule that it does not say", () => {
    expect(ids({ "receipts.ts": DIRECT, "ember.config.ts": config("") })).toMatchObject({ config: undefined, items: ["ember.config.ts manual file-delete", "ember.config.ts manual file-gc", "ember.config.ts manual file-ids"] });
    expect(ids({ "receipts.ts": DIRECT, "ember.config.ts": config(' storage: { fileIds: "shared" } ') })).toMatchObject({ config: undefined, items: ["ember.config.ts manual file-delete", "ember.config.ts manual file-gc"] });
    expect(ids({ "receipts.ts": DIRECT, "ember.config.ts": config(' storage: { unreferenced: "collect" } ') }).items).toEqual(["ember.config.ts manual file-delete", "ember.config.ts manual file-ids"]);
    expect(ids({ "receipts.ts": DIRECT, "ember.config.ts": config(' storage: { fileIds: "shared", unreferenced: "collect", deleteInUse: "refuse" } ') }).items).toEqual([]);
    // Said in a comment is not said.
    expect(ids({ "receipts.ts": DIRECT, "ember.config.ts": config(' /* unreferenced files go */ storage: { fileIds: "unique" } ') }).items).toEqual(["ember.config.ts manual file-delete", "ember.config.ts manual file-gc"]);
    expect(ids({ "ember.config.ts": config("") }).items).toEqual([]);
    const own = (text: string) => ids({ "receipts.ts": DIRECT, "ember.config.ts": `import { defineApp } from "@freecorps/ember-server";\n${text}\n` }).items;
    // The word elsewhere says nothing, and what cannot be read is not taken as said.
    for (const text of [
      "// TODO: storage: { fileIds } ?\nexport default defineApp({});",
      'const fileIds = "unique";\nexport default defineApp({ limits: { rowsRead: 5 } });',
      'export default defineApp({ compat: { storage: { fileIds: "unique" } } } as never);',
      "const options = {};\nexport default defineApp(options);",
      "export default defineApp({ storage: {} });",
    ]) expect(own(text), text).toEqual(["ember.config.ts manual file-delete", "ember.config.ts manual file-gc", "ember.config.ts manual file-ids"]);
    for (const text of [
      'const fileIds = "unique";\nexport default defineApp({ storage: { fileIds, unreferenced: "keep", deleteInUse: "allow" } });',
      'const app = defineApp({ "storage": { "fileIds": "shared", "unreferenced": "collect", "deleteInUse": "refuse" } }).use(pool);\nexport default app;',
    ]) expect(own(text), text).toEqual([]);
  });

  it("only a module outside of the folder stores them", () => {
    const root = join(TMP, `migrate-env-${process.pid}-${seq++}`);
    const lib = 'import type { ActionCtx } from "../convex/_generated/server";\nexport const keep = (ctx: ActionCtx, text: string) => ctx.storage.store(new Blob([text]));\n';
    const PLAIN = "export const keep = (ctx: { storage: { store(b: Blob): Promise<string> } }) => ctx.storage.store(new Blob([]));\n";
    const uses = 'import { action } from "./_generated/server";\nimport { keep } from "../lib/receipts";\nexport const run = action({ args: {}, handler: async (ctx) => void (await keep(ctx, "x")) });\n';
    try {
      for (const text of [lib, PLAIN]) {
        write(root, { "convex/schema.ts": SCHEMA, "convex/run.ts": uses, "lib/receipts.ts": text });
        const r = migrateConvex({ src: join(root, "convex"), dryRun: true });
        expect(r.outputs["ember.config.ts"], text).toContain(LINE);
        // One of the app's own names the file.
        write(root, { "convex/schema.ts": SCHEMA, "convex/run.ts": uses, "convex/ember.config.ts": config(""), "lib/receipts.ts": text });
        const own = migrateConvex({ src: join(root, "convex"), dryRun: true });
        expect(own.findings.find((f) => f.code === "file-ids")!.message, text).toContain("(../lib/receipts.ts)");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("a second run leaves an ember.config.ts of the output folder that was edited", () => {
    const root = join(TMP, `migrate-env-${process.pid}-${seq++}`);
    const [src, out] = [join(root, "convex"), join(root, "ember")];
    const file = join(out, "ember.config.ts");
    const again = () => {
      const r = migrateConvex({ src, out, force: true });
      return { items: r.findings.filter((f) => f.file === "ember.config.ts").map((f) => `${f.severity} ${f.code}`), status: r.files.find((f) => f.file === "ember.config.ts")!.status, text: readFileSync(file, "utf8") };
    };
    try {
      write(root, { "convex/schema.ts": SCHEMA, "convex/receipts.ts": DIRECT, "convex/convex.config.ts": CONFIG });
      const first = again();
      expect(first).toMatchObject({ status: "generated", items: ["info limits", "info file-ids", "info file-gc", "info file-delete"] });
      expect(again()).toEqual(first);
      const edited = first.text.replace(/limits: .*/, "limits: { rowsWritten: 100 },");
      writeFileSync(file, edited);
      expect(again()).toEqual({ status: "skipped", items: ["review ember-config"], text: edited });
      const without = edited.replace(LINE, "");
      writeFileSync(file, without);
      expect(again()).toEqual({ status: "skipped", items: ["review ember-config", "manual file-gc", "manual file-ids", "manual file-delete"], text: without });
      const bare = without.replace(/ *limits: .*\n/, "");
      writeFileSync(file, bare);
      expect(again().items).toEqual(["review ember-config", "review limits", "manual file-gc", "manual file-ids", "manual file-delete"]);
      rmSync(file);
      expect(again()).toEqual(first);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("convex.config.ts's defineApp({ env })", () => {
  it("moves to ember.config.ts; queries' and mutations' vars go to publicEnv, each read flagged for review", () => {
    const r = snippet({ "convex.config.ts": CONFIG, "schema.ts": SCHEMA, "billing.ts": BILLING, "settings.ts": SETTINGS, "http.ts": HTTP });
    const config = r.outputs["ember.config.ts"]!;
    expect(config).toContain('import { defineApp, v } from "@freecorps/ember-server";');
    expect(config).toContain("STRIPE_KEY: v.string(),");
    expect(config).toContain('MODE: v.optional(v.union(v.literal("test"), v.literal("live"))),');
    // Read in queries/mutations: APP_URL and MODE (NODE_ENV is not declared: flagged, not listed).
    expect(config).toContain('publicEnv: ["APP_URL", "MODE"],');
    expect(r.files.find((f) => f.file === "ember.config.ts")).toMatchObject({ status: "generated", changes: { "env vars": 3, publicEnv: 2 } });
    expect(r.files.find((f) => f.file === "convex.config.ts")).toMatchObject({ status: "skipped", note: "defineApp({ env }) moved to ember.config.ts" });
    // No component: nothing left for a person in convex.config.ts.
    expect(r.findings.filter((f) => f.file === "convex.config.ts").map((f) => [f.severity, f.code])).toEqual([["info", "app-env"]]);
    const reads = r.findings.filter((f) => f.code === "env-in-query").map((f) => `${f.file}:${f.line} ${f.message.split(":")[0]}`);
    expect(reads).toEqual([
      "settings.ts:2 a query reads env.APP_URL",
      "settings.ts:3 a query reads env.MODE",
      "settings.ts:4 a mutation reads env.APP_URL",
      "settings.ts:4 a mutation reads env.NODE_ENV, which defineApp({ env }) does not declare",
    ]);
    // The imports of env are kept as they are (Ember's _generated/server exports it).
    expect(r.outputs["billing.ts"] ?? BILLING).toContain('import { action, env } from "./_generated/server";');
    expect(r.outputs["settings.ts"]).toContain('import { query, mutation, env } from "./_generated/server";');
  });

  it("a var that a helper reads for a query or a mutation is listed too, with what reads it; one that only an action's helper reads is not", () => {
    const rules = `import { env } from "./_generated/server";
let told = false;
export function isClosed() { if (env.MODE !== "test") return false; if (!told) { told = true; console.warn(\`closed: \${env.APP_URL}\`); } return true; }
export const isOpen = (): boolean => (env.MODE === undefined ? !isClosed() : isLate(1));
const isLate = (n: number): boolean => (n > 2 ? isOpen() : n > env.PORT.length);
export const key = () => env.STRIPE_KEY;
`;
    const notes = `import { action, mutation } from "./_generated/server";
import { isOpen, key } from "./rules";
export const add = mutation({ args: {}, handler: async (ctx) => { if (isOpen()) await ctx.db.insert("notes", { body: "a" }); } });
export const pay = action({ args: {}, handler: async () => key().length });
`;
    const r = snippet({ "convex.config.ts": CONFIG, "schema.ts": SCHEMA, "rules.ts": rules, "notes.ts": notes });
    expect(r.outputs["ember.config.ts"]).toContain('publicEnv: ["APP_URL", "MODE"],');
    expect(r.findings.filter((f) => f.code === "env-in-query").map((f) => `${f.file}:${f.line} ${f.message.split(":")[0]}`)).toEqual([
      "rules.ts:3 a mutation reads env.MODE through `isClosed`",
      "rules.ts:3 a mutation reads env.APP_URL through `isClosed`",
      "rules.ts:4 a mutation reads env.MODE through `isOpen`",
      "rules.ts:5 a mutation reads env.PORT through `isLate`, which defineApp({ env }) does not declare",
    ]);
    expect(r.findings.filter((f) => f.severity === "manual")).toEqual([]);
  });

  it("a var that is declared as always set, where the code goes on without it, has an item, once; one that is only used has none", () => {
    const item = (uses: string, config = CONFIG) => snippet({ "convex.config.ts": config, "schema.ts": SCHEMA, "uses.ts": `import { action, env } from "./_generated/server";\n${uses}\n` }).findings.filter((f) => f.code === "env-optional");
    for (const use of [
      "export const a = () => env.APP_URL?.trim();",
      'export const a = () => env.APP_URL ?? "";',
      'export const a = () => env["APP_URL"] || "x";',
      "export const a = () => !env.APP_URL;",
      "export const a = () => { if (env.APP_URL) return 1; return 2; };",
      "export const a = () => (env.APP_URL ? 1 : 2);",
      "export const a = () => env.APP_URL && 1;",
      "export const a = () => (env as any).APP_URL === undefined;",
      "export const a = () => null != env.APP_URL!;",
      'export const a = () => typeof env.APP_URL === "string";',
      "export const a = () => Boolean(env.APP_URL);",
      "const url = env.APP_URL;\nexport const a = () => { if (!url) throw new Error(); };",
      "const { APP_URL: url } = env;\nexport const a = () => url?.length;",
      'const { APP_URL = "x" } = env;\nexport const a = () => APP_URL;',
      "export const a = () => { if (!env.STRIPE_KEY.length || !env.APP_URL) return 1; };",
    ]) expect(item(use).map((f) => [f.severity, f.message.split(" ")[0]]), use).toEqual([["review", "env.APP_URL"]]);
    for (const use of [
      "export const a = () => env.APP_URL.trim();",
      "export const a = () => !env.APP_URL.length;",
      'export const a = () => env.APP_URL === "x" || env.STRIPE_KEY > "a";',
      "export const a = () => process.env.APP_URL ?? 1;",
      "export const a = () => env.MODE ?? 1;",
      "export const a = (env: any) => env.APP_URL ?? 1;",
      "const url = env.APP_URL;\nexport const a = () => url.length;",
      "export const a = () => (env.MODE ?? env.APP_URL).length;",
    ]) expect(item(use), use).toEqual([]);
    const [one, ...more] = item("export const a = () => env.APP_URL ?? 1;\nexport const b = () => env.APP_URL?.length;");
    expect([one!.line, one!.message, more]).toEqual([2, expect.stringContaining("(also uses.ts:3)"), []]);
    expect(item("export const a = () => env.APP_URL ?? 1;", CONFIG.replace("APP_URL: v.string()", "APP_URL: v.optional(v.string())"))).toEqual([]);
  });

  it("a query's var that is taken out of env by its name is listed in publicEnv too", () => {
    const r = snippet({ "convex.config.ts": CONFIG, "schema.ts": SCHEMA, "q.ts": 'import { env, query } from "./_generated/server";\nexport const url = query({ args: {}, handler: async () => { const { APP_URL } = env; return APP_URL; } });\n' });
    expect(r.outputs["ember.config.ts"]).toContain('publicEnv: ["APP_URL"],');
  });

  it("a Convex platform var (CONVEX_SITE_URL, in Convex's generated Env) is a manual item wherever it is read, never listed", () => {
    const site = `import { query, action, env } from "./_generated/server";
export const siteUrl = query({ args: {}, handler: async () => env.CONVEX_SITE_URL });
export const cloud = action({ args: {}, handler: async () => env.CONVEX_CLOUD_URL });
`;
    const r = snippet({ "convex.config.ts": CONFIG, "schema.ts": SCHEMA, "site.ts": site });
    expect(r.outputs["ember.config.ts"]).not.toContain("publicEnv");
    expect(r.findings.filter((f) => f.file === "site.ts").map((f) => [f.line, f.severity, f.code])).toEqual([
      [2, "manual", "convex-platform-env"],
      [3, "manual", "convex-platform-env"],
    ]);
    expect(r.findings.find((f) => f.line === 2 && f.file === "site.ts")!.message).toMatch(/env\.CONVEX_SITE_URL is set by Convex .* listed in publicEnv since a query reads it/);
    // Without a convex.config.ts env block too (Convex's Env always has them).
    expect(snippet({ "schema.ts": SCHEMA, "site.ts": site }).findings.filter((f) => f.code === "convex-platform-env")).toHaveLength(2);
  });

  it("with a component that Ember has not (app.use) the file stays a manual item; a foreign helper in env is flagged", () => {
    const withUse = CONFIG.replace("export default app;", 'import retrier from "@convex-dev/action-retrier/convex.config";\napp.use(retrier);\nexport default app;').replace("APP_URL: v.string(),", "APP_URL: urlValidator,");
    const r = snippet({ "convex.config.ts": `const urlValidator = null as any;\n${withUse}`, "schema.ts": SCHEMA });
    expect(r.outputs["ember.config.ts"]).toContain("APP_URL: urlValidator,");
    expect(r.findings.filter((f) => f.file === "convex.config.ts").map((f) => [f.severity, f.code])).toEqual(
      expect.arrayContaining([
        ["manual", "convex-config"],
        ["info", "app-env"],
        ["review", "app-env-helper"],
      ]),
    );
    expect(r.findings.find((f) => f.code === "convex-config")!.message).toMatch(/its env moved there/);
  });

  it("without env only the limits; next to an ember.config.ts of the app's own, nothing is generated", () => {
    const none = snippet({ "convex.config.ts": 'import { defineApp } from "convex/server";\nexport default defineApp();\n', "schema.ts": SCHEMA });
    expect(none.outputs["ember.config.ts"]).toContain(`\nexport default defineApp({\n${LIMITS}});\n`);
    expect(none.findings.filter((f) => f.file === "convex.config.ts").map((f) => f.code)).toEqual(["convex-config"]);
    const taken = snippet({ "convex.config.ts": CONFIG, "ember.config.ts": "export default 1;\n", "schema.ts": SCHEMA });
    expect(taken.outputs["ember.config.ts"]).toBeUndefined();
    expect(taken.findings.filter((f) => f.file === "convex.config.ts").map((f) => f.code)).toEqual(["convex-config"]);
  });

  it("an env the codemod cannot read (a variable, a shorthand, a spread, a computed key) is a manual item, never dropped (Prunae, #471)", () => {
    const head = 'import { defineApp } from "convex/server";\nimport { v } from "convex/values";\nconst env = { STRIPE_KEY: v.string() };\nconst base = { env };\n';
    const forms = [
      "defineApp({ env })",
      "defineApp({ env: env })",
      "defineApp({ ...base })",
      'defineApp({ env: { ...env, APP_URL: v.string() } })',
      'defineApp({ env: { ["A" + "B"]: v.string() } })',
      "defineApp(base)",
    ];
    for (const call of forms) {
      const r = snippet({ "convex.config.ts": `${head}export default ${call};\n`, "schema.ts": SCHEMA });
      expect(r.outputs["ember.config.ts"], call).toContain(`\nexport default defineApp({\n${LIMITS}});\n`);
      const manual = r.findings.filter((f) => f.file === "convex.config.ts" && f.severity === "manual");
      expect(manual.map((f) => f.code), call).toEqual(["convex-config"]);
      expect(manual[0]!.message, call).toMatch(/env is not an inline object literal .* by hand/);
    }
  });

  it("end to end: the migrated folder's codegen exports a typed, checked env from _generated/server", async () => {
    const p = sampleProject("migrate-env-e2e");
    const src = join(p.root, "convex");
    try {
      const receipts = 'import { action } from "./_generated/server";\nexport const keep = action({ args: {}, handler: async (ctx) => ctx.storage.store(new Blob(["x"])) });\n';
      write(src, { "convex.config.ts": CONFIG, "schema.ts": SCHEMA, "billing.ts": BILLING, "settings.ts": SETTINGS, "http.ts": HTTP, "receipts.ts": receipts });
      rmSync(p.dir, { recursive: true, force: true });
      const r = migrateConvex({ src, out: p.dir });
      expect(existsSync(join(p.dir, "ember.config.ts"))).toBe(true);
      expect(r.manual).toBe(0);
      const gen = await codegen(p);
      expect(gen.manifest.env).toEqual([
        { name: "STRIPE_KEY", optional: false },
        { name: "APP_URL", optional: false, public: true },
        { name: "MODE", optional: true, public: true },
      ]);
      const server = readFileSync(join(p.generatedDir, "server.js"), "utf8");
      expect(server).toContain('export const env = moduleEnv({"env":{"STRIPE_KEY":{"shape":{"kind":"string"},"optional":false}');
      expect(server).toContain('"publicEnv":["APP_URL","MODE"]');
      expect(readFileSync(join(p.generatedDir, "server.d.ts"), "utf8")).toContain("export declare const env: Readonly<Env & Record<string, unknown>>;");
    } finally {
      cleanup(p);
    }
  });
});

describe("codegen evaluates the code with the shell's environment", () => {
  it("a conditional cron on process.env (Convex style) follows the environment of the codegen that ember deploy runs", async () => {
    const p = sampleProject("cron-env");
    try {
      writeFileSync(join(p.dir, "digest.ts"), 'import { internalMutation } from "./_generated/server";\nexport const run = internalMutation({ args: {}, handler: () => null });\n');
      writeFileSync(
        join(p.dir, "crons.ts"),
        'import { cronJobs } from "@freecorps/ember-server";\nimport { internal } from "./_generated/api";\nconst crons = cronJobs({ shard: "global:main" });\nif (process.env.EMBER_TEST_DIGEST === "1") crons.daily("digest", { hour: 7 }, internal.digest.run);\nexport default crons;\n',
      );
      delete process.env.EMBER_TEST_DIGEST;
      expect((await codegen(p)).manifest.crons).toEqual([]);
      process.env.EMBER_TEST_DIGEST = "1";
      expect((await codegen(p)).manifest.crons).toEqual([{ name: "digest", schedule: "0 7 * * *", shard: "global:main", fn: "digest:run" }]);
    } finally {
      delete process.env.EMBER_TEST_DIGEST;
      cleanup(p);
    }
  });

  it("module scope reading a var this machine does not have evaluates: an unset var reads as \"\" (an optional one as undefined)", async () => {
    const p = sampleProject("env-placeholder");
    try {
      writeFileSync(
        join(p.dir, "ember.config.ts"),
        'import { defineApp, v } from "@freecorps/ember-server";\nexport default defineApp({ env: { PARITY_SECRET: v.string(), PARITY_MODE: v.optional(v.literal("x")) } });\n',
      );
      writeFileSync(
        join(p.dir, "client.ts"),
        'import { action, env } from "./_generated/server";\nexport const seen = JSON.stringify({ secret: env.PARITY_SECRET.toUpperCase(), mode: env.PARITY_MODE ?? null });\nexport const ping = action({ args: {}, handler: async () => seen });\n',
      );
      // Twice: the second run evaluates with the declaration the first one printed into server.js.
      for (let i = 0; i < 2; i++) expect((await codegen(p)).manifest.functions.map((f) => f.name)).toContain("client:ping");
    } finally {
      cleanup(p);
    }
  });
});
