// `ember deploy` with `.e2ee()` tables (docs/design/e2ee.md §7.1, PR 7): before uploading, every shard of the
// registry catalog plans the schema against its documents (`POST /api/_ember/preflight`, with the flags), and an
// `.e2ee()` refusal stops the deploy with the count per shard: `E2eeDowngradeError` for "required" -> "optional"
// over encrypted documents unless --allow-e2ee-downgrade, `E2eeMigrationError` for the other guards unless
// --allow-e2ee-migration. With a flag the deploy goes ahead and sends `EMBER_E2EE_ALLOW` bound to its schema version.
// The shards' answers here are fakes; test/workerd of @freecorps/ember-e2ee asks a real Shard DO.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { E2EE_PLANNER_VERSION } from "@freecorps/ember-server";
import { loadProject } from "../src/config.ts";
import { deploy, e2eeDeployGuard, E2eeCoverageError, E2eeDowngradeError, E2eeMigrationError, type DeployOptions } from "../src/deploy/index.ts";
import { D1Registry } from "../src/registry.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `deploy-e2ee-${process.pid}`);
mkdirSync(root, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const S1 = "1".repeat(64);
const S2 = "2".repeat(64);
const CODE = "export default {}";
const e2eeTable = { indexes: [], idPrefix: "messages", document: { kind: "object", fields: {} }, e2ee: { mode: "optional", scope: "org", fields: ["body"], wkms: ["scope-aes-gcm"] } };
const prebuilt = (schemaVersion: string, e2ee = true): NonNullable<DeployOptions["prebuilt"]> => ({
  build: { code: CODE, entry: "e", outFile: "index.js", bytes: CODE.length, sha256: "f".repeat(64), auth: null },
  hasCrons: false,
  schemaVersion,
  schema: { version: schemaVersion, tables: e2ee ? { messages: e2eeTable } : { notes: { indexes: [] } } } as never,
});

type Kind = "downgrade" | "field" | "encrypt" | "remove" | "bodies";
/** `version`: the Worker version the capabilities call reports (default `v0`, the fake account's active one; null: none). */
/**
 * #203: `planner` (the `e2eePlannerVersion` it reports; null: none, an older runtime), `directory` (global:main's own
 * catalog, `GET /api/_ember/shards`; `directoryDown`: it fails), `noArm` (a preflight that never records the token).
 * `archive`: it refuses for old rows in R2, for which `--allow-e2ee-migration` relaxes nothing.
 */
type Caps = { e2ee?: boolean; down?: boolean; disabled?: boolean; failShard?: string; version?: string | null; planner?: number | null; directory?: string[]; directoryDown?: boolean; noArm?: boolean; archive?: boolean };
/**
 * The Worker's admin API: `org:acme` refuses with `kind` unless the flag that relaxes it was sent. `caps`: what the
 * capabilities endpoint says (`e2ee`: the deployed schema has `.e2ee()`; `down`: it answers 503).
 */
function runtime(kind: Kind | null, caps: Caps = {}) {
  const asked: Array<{ shard: string; e2eeAllow?: { migration?: boolean; downgrade?: boolean }; pin?: string | null; arm?: string }> = [];
  const seen = { capabilities: 0 };
  const handle = async (url: URL, init?: RequestInit): Promise<Response> => {
    const json = (v: unknown) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json" } });
    if (url.pathname === "/api/_ember/capabilities") seen.capabilities++;
    if (caps.disabled) return new Response(JSON.stringify({ ok: false, error: { code: "admin_disabled", message: "no token" } }), { status: 403 });
    if (url.pathname === "/api/_ember/capabilities")
      return caps.down
        ? new Response("unavailable", { status: 503 })
        : json({ ok: true, level: 19, features: ["preflight", "shards", "preflight/arm"], ...(caps.e2ee !== undefined ? { e2ee: caps.e2ee } : {}), ...(caps.version === null ? {} : { version: caps.version ?? "v0" }), ...(caps.planner === null ? {} : { e2eePlannerVersion: caps.planner ?? E2EE_PLANNER_VERSION }) });
    if (url.pathname === "/api/_ember/shards") {
      if (caps.directoryDown) return new Response("global:main unavailable", { status: 500 });
      // Two pages: one shard each, to walk the cursor.
      const all = (caps.directory ?? []).map((shard) => ({ shard, kind: shard.split(":")[0], key: shard.split(":")[1], registeredAt: 1 }));
      const at = Number(url.searchParams.get("cursor") ?? "0");
      return json({ ok: true, shards: all.slice(at, at + 1), next: at + 1 < all.length ? String(at + 1) : null });
    }
    if (url.pathname !== "/api/_ember/preflight") return new Response("not found", { status: 404 });
    const body = JSON.parse(String(init?.body)) as { shard: string; schema: { version: string }; e2eeAllow?: { migration?: boolean; downgrade?: boolean }; arm?: string };
    asked.push({ shard: body.shard, ...(body.e2eeAllow ? { e2eeAllow: body.e2eeAllow } : {}), pin: new Headers(init?.headers).get("cloudflare-workers-version-overrides"), ...(body.arm ? { arm: body.arm } : {}) });
    if (body.shard === caps.failShard) return new Response("shard unavailable", { status: 500 });
    const relaxed = kind === "downgrade" ? body.e2eeAllow?.downgrade : kind === "field" && !caps.archive ? body.e2eeAllow?.migration : false;
    const reason =
      kind === "downgrade"
        ? 'E2eeDowngradeError: .e2ee({ mode }) goes "required" -> "optional" but 3 encrypted document(s) exist'
        : kind === "field"
          ? "encrypted field body is removed from the schema but 3 encrypted document(s) hold it sealed in _e2ee"
          : kind === "remove"
            ? "the table has no .e2ee() but 3 encrypted document(s) are stored in it"
            : kind === "bodies"
              ? "field body is no longer an encrypted v.blob() field but 3 encrypted document(s) have a sealed body in it"
              : "field _e2ee becomes required but 5 document(s) do not have it";
    const refused = kind !== null && body.shard === "org:acme" && !relaxed;
    const steps = kind && body.shard === "org:acme" ? [refused ? { op: "refuse", table: "messages", field: "_e2ee", e2ee: kind, ...(caps.archive ? { archive: true } : {}), reason } : { op: "noop", table: "messages", field: "_e2ee", e2ee: kind, reason: `allowed: ${reason}` }] : [];
    return json({
      ok: true,
      value: {
        shard: body.shard,
        schemaVersion: S1,
        refused: null,
        runtime: null,
        deployedVersion: S1,
        result: { status: refused ? "refused" : "ok", fromVersion: S1, toVersion: body.schema.version, changed: true, steps, staged: [], conversions: [] },
        ...(body.arm ? { armed: !refused && !caps.noArm } : {}),
      },
    });
  };
  return { asked, handle, caps, seen };
}

let n = 0;
function setup(kind: Kind | null, caps: Caps = {}, prod: Record<string, unknown> = {}) {
  const cf = fakeAccount();
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "chat", account: "acc", compatibilityDate: "2026-10-01", environments: { prod } }, null, 2));
  const project = loadProject(dir);
  const rt = runtime(kind, caps);
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname.endsWith(".workers.dev")) return rt.handle(url, init);
    return cf.fetchImpl(input, init);
  }) as typeof fetch;
  const lines: string[] = [];
  const registry = () => D1Registry.open(cf.client, "r");
  const go = async (schema: string, extra: Partial<DeployOptions> = {}, e2ee = true) => {
    lines.length = 0;
    return deploy(project, { env: "prod", token: "t", fetch: fetchImpl, prebuilt: prebuilt(schema, e2ee), registry: await registry(), log: (l) => lines.push(l), sleep: async () => {}, ...extra });
  };
  const uploads = (from: number) => cf.calls.slice(from).filter((c) => c.method !== "GET" && c.path.startsWith("/workers/scripts/"));
  const catalog = async (...shards: string[]) => {
    const reg = await registry();
    // Reported by the deployed Worker, so after its instance was reserved (`instance_at`, #218 4b3): a row reported
    // before it belongs to a previous Worker and is hidden.
    for (const s of shards) await reg.exec("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES (?, ?, ?, ?, ?, ?)", "chat", "prod", s, s.split(":")[0], s.split(":")[1], Date.now());
  };
  const allowVar = (from: number) =>
    uploads(from)
      .flatMap((c) => (c.metadata?.bindings ?? []) as Array<{ type: string; name: string; text?: string }>)
      .find((b) => b.name === "EMBER_E2EE_ALLOW");
  const seen = () => cf.secretsOf("ember-chat-prod").has("EMBER_E2EE_SEEN");
  return { cf, lines, go, uploads, rt, catalog, allowVar, seen };
}

describe("ember deploy: the .e2ee() guard", () => {
  it("refuses a downgrade without --allow-e2ee-downgrade (per-shard count, nothing uploaded); the flag deploys with EMBER_E2EE_ALLOW", async () => {
    const t = setup("downgrade");
    await t.go(S1, { adminToken: "tok" }); // first deploy: no Worker, no shard to ask
    expect(t.rt.asked).toEqual([]);
    await t.catalog("org:acme", "org:beta");

    const before = t.cf.calls.length;
    const err = await t.go(S2, { adminToken: "tok" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(E2eeDowngradeError);
    const e = err as E2eeDowngradeError;
    expect(e.refusals).toEqual([{ shard: "org:acme", table: "messages", field: "_e2ee", e2ee: "downgrade", reason: expect.stringContaining("3 encrypted document(s)") }]);
    expect(e.message).toContain("e2ee: the schema would be refused by 1 shard(s)");
    expect(e.message).toContain("org:acme  messages._e2ee: E2eeDowngradeError");
    expect(e.message).toContain("nothing was uploaded. To deploy it anyway: ember deploy --env prod --allow-e2ee-downgrade");
    expect(t.uploads(before)).toEqual([]);
    // Every catalog shard was asked (global:main too), without flags.
    expect(t.rt.asked.map((a) => a.shard).sort()).toEqual(["global:main", "org:acme", "org:beta"]);
    expect(t.rt.asked.every((a) => a.e2eeAllow === undefined)).toBe(true);

    // --allow-e2ee-migration is not the flag for a downgrade.
    expect(await t.go(S2, { adminToken: "tok", allowE2eeMigration: true }).catch((x: unknown) => x)).toBeInstanceOf(E2eeDowngradeError);

    t.rt.asked.length = 0;
    const from = t.cf.calls.length;
    const r = await t.go(S2, { adminToken: "tok", allowE2eeDowngrade: true });
    expect(r.e2ee).toMatchObject({ shards: 3, refusals: [], unchecked: [] });
    expect(t.rt.asked.every((a) => a.e2eeAllow?.downgrade === true)).toBe(true);
    // Bound to the schema version and to the shards the guard checked: each recorded this deploy's arm token.
    const allow = t.allowVar(from)!;
    expect(allow).toMatchObject({ type: "plain_text", name: "EMBER_E2EE_ALLOW" });
    const token = allow.text!.split(":")[2]!;
    expect(allow.text).toBe(`${S2}:downgrade:${token}`);
    expect(token).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(t.rt.asked.every((a) => a.arm === token)).toBe(true);
    expect(t.lines).toContain("  e2ee: 3 shard(s) accept the .e2ee() changes (--allow-e2ee-downgrade)");
  });

  it("old rows in R2 stop a deploy too, and no data migration is advised for them", async () => {
    for (const [kind, flag] of [["field", false], ["remove", false], ["downgrade", true]] as const) {
      const t = setup(kind, { archive: true });
      await t.go(S1, { adminToken: "tok" });
      await t.catalog("org:acme");
      const from = t.cf.calls.length;
      for (const allowE2eeMigration of [false, true]) {
        const e = (await t.go(S2, { adminToken: "tok", allowE2eeMigration }).catch((x: unknown) => x)) as E2eeMigrationError;
        expect(e).toBeInstanceOf(flag ? E2eeDowngradeError : E2eeMigrationError);
        expect(e.refusals).toMatchObject([{ shard: "org:acme", e2ee: kind, archive: true }]);
        expect(e.message).toContain("ember cold restore");
        expect(e.message).not.toContain("--allow-e2ee-migration");
        expect(e.message.includes("To deploy it anyway: ember deploy --env prod --allow-e2ee-downgrade")).toBe(flag);
      }
      expect(t.uploads(from)).toEqual([]);
    }
  });

  it("a shard that cannot be asked: the deploy goes on, with a loud coverage warning (it fails closed when it wakes)", async () => {
    const t = setup(null, { failShard: "org:beta" });
    await t.go(S1, { adminToken: "tok" });
    await t.catalog("org:acme", "org:beta");
    const from = t.cf.calls.length;
    const r = await t.go(S2, { adminToken: "tok" });
    expect(r.e2ee?.unchecked.map((u) => u.shard)).toEqual(["org:beta"]);
    expect(t.uploads(from).length).toBeGreaterThan(0);
    expect(t.lines.some((l) => l.startsWith("  warning: e2ee deploy guard: org:beta not checked"))).toBe(true);
    expect(t.lines).toContainEqual(expect.stringMatching(/^ {2}WARNING: e2ee deploy guard checked 2 of 3 shard\(s\); 1 not checked \(above\)\. Deploying anyway \(no --allow-e2ee-\* flag, so no allowance is sent\): .*MigrationRefused.*ember deploy --preflight --env prod/));
    expect(t.lines).toContain("  e2ee: 2 shard(s) accept the .e2ee() changes");
  });

  it("CodeRabbit advisory (a): a relaxing flag needs every shard checked (the allowance applies to every shard on the version)", async () => {
    const t = setup("downgrade", { failShard: "org:beta" });
    await t.go(S1, { adminToken: "tok" });
    await t.catalog("org:acme", "org:beta");
    for (const flags of [{ allowE2eeDowngrade: true }, { allowE2eeMigration: true }, { allowE2eeDowngrade: true, allowE2eeMigration: true }] as Partial<DeployOptions>[]) {
      const before = t.cf.calls.length;
      const err = await t.go(S2, { adminToken: "tok", ...flags }).catch((e: unknown) => e);
      if (flags.allowE2eeMigration && !flags.allowE2eeDowngrade) {
        // The downgrade on org:acme is still refused first (the wrong flag), before coverage is judged.
        expect(err).toBeInstanceOf(E2eeDowngradeError);
        continue;
      }
      expect(err).toBeInstanceOf(E2eeCoverageError);
      const e = err as E2eeCoverageError;
      expect(e.unchecked.map((u) => u.shard)).toEqual(["org:beta"]);
      expect(e.message).toContain("needs the deploy guard to check every shard, and 1 could not be:");
      expect(e.message).toContain("  org:beta: ");
      expect(e.message).toContain("nothing was uploaded");
      expect(t.uploads(before)).toEqual([]);
      expect(t.allowVar(before)).toBeUndefined();
    }
    // A flag that relaxes nothing on the checked shards still needs them all (an unchecked one could hold the change).
    const u = setup(null, { failShard: "org:beta" });
    await u.go(S1, { adminToken: "tok" });
    await u.catalog("org:acme", "org:beta");
    await expect(u.go(S2, { adminToken: "tok", allowE2eeMigration: true })).rejects.toBeInstanceOf(E2eeCoverageError);
    // Every shard answers: the flag deploys with its allowance.
    delete t.rt.caps.failShard;
    const from = t.cf.calls.length;
    await t.go(S2, { adminToken: "tok", allowE2eeDowngrade: true });
    expect(t.allowVar(from)?.text).toMatch(new RegExp(`^${S2}:downgrade:[A-Za-z0-9_-]{22}$`));
  });

  it("CodeRabbit advisory (a): a relaxing flag with no shard checkable (no token, runtime down) stops before upload", async () => {
    const t = setup("downgrade");
    await t.go(S1, { adminToken: "tok" });
    await t.catalog("org:acme");
    const before = t.cf.calls.length;
    const noToken = await t.go(S2, { allowE2eeDowngrade: true }).catch((e: unknown) => e);
    expect(noToken).toBeInstanceOf(E2eeCoverageError);
    expect((noToken as E2eeCoverageError).unchecked).toEqual([{ shard: "*", error: "no EMBER_ADMIN_TOKEN" }]);
    expect((noToken as Error).message).toContain("--allow-e2ee-downgrade needs the deploy guard to check every shard, and none could be checked:");
    t.rt.caps.down = true;
    const down = await t.go(S2, { adminToken: "tok", allowE2eeDowngrade: true }).catch((e: unknown) => e);
    expect(down).toBeInstanceOf(E2eeCoverageError);
    expect((down as E2eeCoverageError).unchecked[0]).toMatchObject({ shard: "*", error: expect.stringContaining("HTTP 503") });
    expect(t.uploads(before)).toEqual([]);
    // Without the flag the same outage is a warning (no allowance is sent; each shard refuses on its own when it wakes).
    const from = t.cf.calls.length;
    await t.go(S2, { adminToken: "tok" });
    expect(t.uploads(from).length).toBeGreaterThan(0);
    expect(t.allowVar(from)).toBeUndefined();
  });

  it("another .e2ee() refusal is E2eeMigrationError, relaxed by --allow-e2ee-migration", async () => {
    const t = setup("field");
    await t.go(S1, { adminToken: "tok" });
    await t.catalog("org:acme");
    const err = await t.go(S2, { adminToken: "tok" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(E2eeMigrationError);
    expect((err as Error).message).toContain("--allow-e2ee-migration, then ember e2ee migrate --direction reshape-fields");
    expect((err as Error).message).toContain("To deploy it anyway: ember deploy --env prod --allow-e2ee-migration");
    const from = t.cf.calls.length;
    await t.go(S2, { adminToken: "tok", allowE2eeMigration: true });
    expect(t.allowVar(from)?.text).toMatch(new RegExp(`^${S2}:migration:[A-Za-z0-9_-]{22}$`));
  });

  it("documents still in clear for a required table: refused, no flag can deploy it (migrate --direction encrypt first)", async () => {
    const t = setup("encrypt");
    await t.go(S1, { adminToken: "tok" });
    await t.catalog("org:acme");
    for (const extra of [{}, { allowE2eeMigration: true }, { allowE2eeDowngrade: true }] as Partial<DeployOptions>[]) {
      const err = await t.go(S2, { adminToken: "tok", ...extra }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(E2eeMigrationError);
      expect((err as Error).message).toContain("ember e2ee migrate --direction encrypt until 0 documents are in clear");
      expect((err as Error).message).not.toContain("To deploy it anyway");
    }
  });

  it("a field with sealed bodies that leaves .e2ee() is refused whatever the flags, and the message says what to run first", async () => {
    const t = setup("bodies");
    await t.go(S1, { adminToken: "tok" });
    await t.catalog("org:acme");
    for (const extra of [{}, { allowE2eeMigration: true }, { allowE2eeDowngrade: true }, { allowE2eeMigration: true, allowE2eeDowngrade: true }] as Partial<DeployOptions>[]) {
      const before = t.cf.calls.length;
      const err = await t.go(S2, { adminToken: "tok", ...extra }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(E2eeMigrationError);
      expect((err as Error).message).toContain("ember e2ee migrate --direction decrypt");
      expect((err as Error).message).not.toContain("To deploy it anyway");
      expect(t.uploads(before)).toEqual([]);
    }
  });

  it("apps without .e2ee() never ask the shards; no admin token only warns (the shards still refuse at boot)", async () => {
    const t = setup("downgrade");
    await t.go(S1, { adminToken: "tok" }, false);
    await t.catalog("org:acme");
    const from = t.cf.calls.length;
    await t.go(S2, { adminToken: "tok" }, false);
    expect(t.rt.asked).toEqual([]);
    // ... nor the runtime's capabilities, nor the account's workers.dev subdomain: no call at all for the guard. The one
    // capabilities read is the recreation check's (#218 4b3), pinned to the deployed version, as on every deploy of an
    // environment whose registry holds an instance.
    expect(t.rt.seen.capabilities).toBe(1);
    const calls = t.cf.calls.slice(from);
    const firstUpload = calls.findIndex((c) => c.method === "PUT" && c.path.startsWith("/workers/scripts/"));
    expect(firstUpload).toBeGreaterThanOrEqual(0);
    expect(calls.slice(0, firstUpload).some((c) => c.path.startsWith("/workers/subdomain"))).toBe(false);
    // No flag: no allowance sent (a later deploy never inherits one: each upload sends its vars).
    expect(t.uploads(from).length).toBeGreaterThan(0);
    expect(t.allowVar(from)).toBeUndefined();
    await t.go(S2, {});
    expect(t.lines.some((l) => l.includes("e2ee deploy guard not checked (no EMBER_ADMIN_TOKEN)"))).toBe(true);
    expect(t.rt.asked).toEqual([]);
  });

  it("a schema that drops .e2ee() is checked when the DEPLOYED one has it: `remove` stops the deploy before upload", async () => {
    const t = setup("remove", { e2ee: true });
    await t.go(S1, { adminToken: "tok" });
    await t.catalog("org:acme");
    const before = t.cf.calls.length;
    for (const extra of [{}, { allowE2eeMigration: true, allowE2eeDowngrade: true }] as Partial<DeployOptions>[]) {
      const err = await t.go(S2, { adminToken: "tok", ...extra }, false).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(E2eeMigrationError);
      expect((err as Error).message).toContain("ember e2ee migrate --direction decrypt until 0 documents are encrypted");
      expect((err as Error).message).not.toContain("To deploy it anyway");
    }
    expect(t.uploads(before)).toEqual([]);
    expect(t.rt.asked.map((a) => a.shard).sort()).toContain("org:acme");
  });

  it("EMBER_E2EE_SEEN: a secret set once .e2ee() was used, kept (and guarding) after .e2ee() left the schema", async () => {
    const t = setup(null, { e2ee: true });
    await t.go(S1, { adminToken: "tok" });
    expect(t.seen()).toBe(true);
    // A schema without `.e2ee()`, with the capabilities endpoint down or no admin token: the marker stays (a secret
    // the upload keeps), and the guard still runs (it warns, as for an `.e2ee()` schema).
    for (const extra of [{ adminToken: "tok" }, {}] as Partial<DeployOptions>[]) {
      t.rt.caps.down = true;
      await t.go(S2, extra, false);
      expect(t.seen()).toBe(true);
      expect(t.lines.some((l) => l.includes("e2ee deploy guard not checked"))).toBe(true);
    }
    // An app that never used it: no marker, no warning.
    const u = setup(null);
    await u.go(S1, { adminToken: "tok" }, false);
    await u.go(S2, { adminToken: "tok" }, false);
    expect(u.seen()).toBe(false);
    expect(u.lines.some((l) => l.includes("e2ee"))).toBe(false);
    await expect(setup(null, {}, { vars: { EMBER_E2EE_SEEN: "1" } }).go(S1, {})).rejects.toThrow(/EMBER_E2EE_SEEN is set by ember deploy/);
  });

  it("an unavailable capabilities endpoint is a warning (the shards still refuse at boot), not a failed deploy", async () => {
    const t = setup("downgrade", { down: true });
    await t.go(S1, { adminToken: "tok" });
    await t.catalog("org:acme");
    const from = t.cf.calls.length;
    const r = await t.go(S2, { adminToken: "tok" });
    expect(r.e2ee).toMatchObject({ shards: 0, refusals: [] });
    expect(t.lines.some((l) => l.includes("e2ee deploy guard not checked (GET /api/_ember/capabilities answered HTTP 503)"))).toBe(true);
    expect(t.lines.some((l) => l.includes("shard(s) accept"))).toBe(false);
    expect(t.uploads(from).length).toBeGreaterThan(0);
    // Without `.e2ee()` anywhere, the same outage says nothing.
    const u = setup(null, { down: true });
    await u.go(S1, { adminToken: "tok" }, false);
    await u.go(S2, { adminToken: "tok" }, false);
    expect(u.lines.some((l) => l.includes("e2ee"))).toBe(false);
  });

  it("a runtime that never answers the capabilities call is a warning after the timeout, never a hang", async () => {
    const hang = (async (_u: unknown, init?: RequestInit) =>
      new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
    const r = await e2eeDeployGuard({ url: "https://app.example.workers.dev", adminToken: "tok", schema: { version: S2 }, fetch: hang, timeoutMs: 30, log: () => {} });
    expect(r).toMatchObject({ shards: 0, refusals: [], unchecked: [{ shard: "*", error: expect.stringContaining("did not answer within 30 ms") }] });
  });

  it("a Worker without EMBER_ADMIN_TOKEN yet: the deploy that installs it is never blocked by the guard", async () => {
    for (const e2ee of [false, true]) {
      const t = setup("downgrade", { disabled: true });
      await t.go(S1, {}, e2ee);
      const from = t.cf.calls.length;
      await t.go(S2, { adminToken: "new" }, e2ee);
      expect(t.uploads(from).length).toBeGreaterThan(0);
      // Only an `.e2ee()` schema warns (nothing could be asked); an app without it says nothing.
      expect(t.lines.some((l) => l.includes("no EMBER_ADMIN_TOKEN yet"))).toBe(e2ee);
    }
  });

  it("EMBER_WORKERS_PLAN (#351, 4b2-1): written from directory.paidPlan on every deploy, absent otherwise, refused in ember.json vars", async () => {
    const planVar = (t: ReturnType<typeof setup>) =>
      t
        .uploads(0)
        .flatMap((c) => (c.metadata?.bindings ?? []) as Array<{ type: string; name: string; text?: string }>)
        .filter((b) => b.name === "EMBER_WORKERS_PLAN");
    const paid = setup(null, {}, { directory: { paidPlan: true } });
    await paid.go(S1, { adminToken: "tok" }, false);
    expect(planVar(paid)).toEqual([{ type: "plain_text", name: "EMBER_WORKERS_PLAN", text: "paid" }]);
    const free = setup(null);
    await free.go(S1, { adminToken: "tok" }, false);
    expect(free.uploads(0).length).toBeGreaterThan(0);
    expect(planVar(free)).toEqual([]);
    const own = setup(null, {}, { vars: { EMBER_WORKERS_PLAN: "paid" } });
    await expect(own.go(S1, { adminToken: "tok" }, false)).rejects.toThrow(/EMBER_WORKERS_PLAN is set by ember deploy/);
  });

  it("EMBER_E2EE_ALLOW is the deploy's own: an ember.json var by that name is refused", async () => {
    const t = setup(null, {}, { vars: { EMBER_E2EE_ALLOW: `${S2}:downgrade` } });
    await expect(t.go(S2, { adminToken: "tok" })).rejects.toThrow(/EMBER_E2EE_ALLOW is set by ember deploy/);
  });
});

describe("round 7: an allowance only after a complete guard, bound to the Worker being deployed", () => {
  const FLAGS = [{ allowE2eeDowngrade: true }, { allowE2eeMigration: true }] as Partial<DeployOptions>[];

  it("CodeRabbit r4734185124: `registry: false` (no shard catalog) with a relaxing flag stops before upload", async () => {
    const t = setup("downgrade");
    await t.go(S1, { adminToken: "tok" });
    await t.catalog("org:acme", "org:beta");
    for (const flags of FLAGS) {
      t.rt.asked.length = 0;
      const before = t.cf.calls.length;
      const err = await t.go(S2, { adminToken: "tok", registry: false, ...flags }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(E2eeCoverageError);
      expect((err as E2eeCoverageError).unchecked).toEqual([{ shard: "+", error: expect.stringContaining("no shard catalog for this environment") }]);
      expect((err as Error).message).toContain("needs the deploy guard to check every shard, and only global:main could be:");
      expect((err as Error).message).toContain("every shard but global:main: no shard catalog");
      expect(t.rt.asked.map((a) => a.shard)).toEqual(["global:main"]);
      expect(t.uploads(before)).toEqual([]);
      expect(t.allowVar(before)).toBeUndefined();
    }
    // Without a flag the same deploy only checks global:main and goes on (no allowance; the shards refuse at boot).
    const from = t.cf.calls.length;
    const r = await t.go(S2, { adminToken: "tok", registry: false });
    expect(r.e2ee).toMatchObject({ shards: 1, unchecked: [], complete: false });
    expect(t.lines).toContain("  no registry catalog for this target: checking global:main only (pass --env, or --shard kind:key)");
    expect(t.uploads(from).length).toBeGreaterThan(0);
    expect(t.allowVar(from)).toBeUndefined();
  });

  it("the guard itself: `complete` only with a catalog, no `--shard` filter and every shard answering", async () => {
    const rt = runtime(null);
    const f = (async (u: string | URL | Request, init?: RequestInit) => rt.handle(new URL(String(u)), init)) as typeof fetch;
    const base = { url: "https://app.example.workers.dev", adminToken: "tok", schema: { version: S2 }, fetch: f, log: () => {} };
    expect((await e2eeDeployGuard(base)).complete).toBe(false);
    expect((await e2eeDeployGuard({ ...base, catalog: async () => ["org:a"] })).complete).toBe(true);
    expect((await e2eeDeployGuard({ ...base, catalog: async () => ["org:a"], shards: ["org:a"] })).complete).toBe(false);
    rt.caps.failShard = "org:a";
    expect((await e2eeDeployGuard({ ...base, catalog: async () => ["org:a"] })).complete).toBe(false);
  });

  it("advisory (a): a schema-less prebuilt input with a relaxing flag uploads no allowance (the guard cannot plan it)", async () => {
    const t = setup("downgrade");
    await t.go(S1, { adminToken: "tok" });
    await t.catalog("org:acme");
    const { schema: _drop, ...bare } = prebuilt(S2);
    for (const flags of FLAGS) {
      const before = t.cf.calls.length;
      const err = await t.go(S2, { adminToken: "tok", prebuilt: bare, ...flags }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(E2eeCoverageError);
      expect((err as E2eeCoverageError).unchecked).toEqual([{ shard: "*", error: "the prebuilt input has no schema manifest, so the shards cannot plan it" }]);
      expect(t.uploads(before)).toEqual([]);
      expect(t.allowVar(before)).toBeUndefined();
    }
    // Without a flag: deployed as before, with no allowance.
    const from = t.cf.calls.length;
    await t.go(S2, { adminToken: "tok", prebuilt: bare });
    expect(t.uploads(from).length).toBeGreaterThan(0);
    expect(t.allowVar(from)).toBeUndefined();
  });

  it("advisory (a): a first deploy (no Worker, no shard to ask) with a relaxing flag uploads nothing", async () => {
    const t = setup("downgrade");
    for (const flags of FLAGS) {
      const err = await t.go(S1, { adminToken: "tok", ...flags }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(E2eeCoverageError);
      expect((err as Error).message).toContain("ember-chat-prod is not deployed yet");
      expect(t.uploads(0)).toEqual([]);
    }
    await t.go(S1, { adminToken: "tok" });
    expect(t.uploads(0).length).toBeGreaterThan(0);
  });

  it("advisory (b): with a flag the answers must come from this Worker: another one behind --url, or no version, stops before upload", async () => {
    for (const version of ["v9", null]) {
      const t = setup("downgrade", { version });
      await t.go(S1, { adminToken: "tok" });
      await t.catalog("org:acme");
      t.rt.asked.length = 0;
      const before = t.cf.calls.length;
      const err = await t.go(S2, { adminToken: "tok", allowE2eeDowngrade: true, e2eeGuardUrl: "https://staging.example.workers.dev" }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(E2eeCoverageError);
      const why = (err as E2eeCoverageError).unchecked[0]!;
      expect(why.shard).toBe("*");
      expect(why.error).toContain("https://staging.example.workers.dev did not answer as ember-chat-prod");
      expect(why.error).toContain(version ? "version v9 is not one of its active versions" : "no Worker version reported");
      // No shard was asked with the flag: nothing it said could reach the allowance.
      expect(t.rt.asked).toEqual([]);
      expect(t.uploads(before)).toEqual([]);
      expect(t.allowVar(before)).toBeUndefined();
      // Without a flag the guard is not bound (advisory: no allowance is sent either way).
      const from = t.cf.calls.length;
      await t.go(S2, { adminToken: "tok", e2eeGuardUrl: "https://staging.example.workers.dev" }).catch(() => undefined);
      expect(t.allowVar(from)).toBeUndefined();
    }
  });

  it("advisory (b): the Worker's own version answers, and every shard is asked pinned to it", async () => {
    const t = setup("downgrade");
    await t.go(S1, { adminToken: "tok" });
    await t.catalog("org:acme");
    t.rt.asked.length = 0;
    const from = t.cf.calls.length;
    const r = await t.go(S2, { adminToken: "tok", allowE2eeDowngrade: true, e2eeGuardUrl: "https://custom.example.workers.dev" });
    expect(r.e2ee).toMatchObject({ complete: true, unchecked: [] });
    expect(t.rt.asked.map((a) => [a.shard, a.pin]).sort()).toEqual([
      ["global:main", 'ember-chat-prod="v0"'],
      ["org:acme", 'ember-chat-prod="v0"'],
    ]);
    expect(t.allowVar(from)?.text).toMatch(new RegExp(`^${S2}:downgrade:[A-Za-z0-9_-]{22}$`));
  });
});


describe("#203: the deploy guard's shard set, the allowance bound to it, and the planner it trusts", () => {
  it("global:main's own catalog is unioned with the registry's: a shard only there is asked and armed", async () => {
    const t = setup("downgrade", { directory: ["org:acme", "org:gamma"] });
    await t.go(S1, { adminToken: "tok" });
    await t.catalog("org:acme", "org:beta");
    t.rt.asked.length = 0;
    const from = t.cf.calls.length;
    const r = await t.go(S2, { adminToken: "tok", allowE2eeDowngrade: true });
    expect(t.rt.asked.map((a) => a.shard).sort()).toEqual(["global:main", "org:acme", "org:beta", "org:gamma"]);
    expect(r.e2ee).toMatchObject({ shards: 4, unchecked: [] });
    const token = t.allowVar(from)!.text!.split(":")[2];
    expect(t.rt.asked.every((a) => a.arm === token)).toBe(true);
  });

  it("with a relaxing flag, a catalog global:main cannot serve fails closed (nothing uploaded); without one, a warning", async () => {
    const t = setup("downgrade", { directoryDown: true });
    await t.go(S1, { adminToken: "tok" });
    await t.catalog("org:acme");
    const before = t.cf.calls.length;
    const err = (await t.go(S2, { adminToken: "tok", allowE2eeDowngrade: true }).catch((e: unknown) => e)) as E2eeCoverageError;
    expect(err).toBeInstanceOf(E2eeCoverageError);
    expect(err.unchecked).toEqual([{ shard: "*", error: expect.stringContaining("global:main's shard catalog could not be read") }]);
    expect(t.uploads(before)).toEqual([]);
    const plain = setup(null, { directoryDown: true });
    await plain.go(S1, { adminToken: "tok" });
    await plain.go(S2, { adminToken: "tok" });
    expect(plain.lines.some((l) => l.includes("global:main's shard catalog could not be read") && l.includes("only the registry's shards are asked"))).toBe(true);
  });

  it("the guard itself: an unread global:main catalog (a warning without a flag) never reports `complete`", async () => {
    const rt = runtime(null, { directoryDown: true });
    const f = (async (u: string | URL | Request, init?: RequestInit) => rt.handle(new URL(String(u)), init)) as typeof fetch;
    const lines: string[] = [];
    const base = { url: "https://app.example.workers.dev", adminToken: "tok", schema: { version: S2 }, fetch: f, log: (l: string) => lines.push(l), catalog: async () => ["org:a"] };
    const r = await e2eeDeployGuard({ ...base, directory: true });
    expect(r.unchecked).toEqual([]);
    expect(r.complete).toBe(false);
    expect(lines.some((l) => l.includes("global:main's shard catalog could not be read"))).toBe(true);
    rt.caps.directoryDown = false;
    expect((await e2eeDeployGuard({ ...base, directory: true })).complete).toBe(true);
  });

  it("a runtime whose E2EE planner is not this CLI's: with a flag nothing is trusted (E2eeCoverageError), without one a warning", async () => {
    for (const planner of [null, E2EE_PLANNER_VERSION - 1, E2EE_PLANNER_VERSION + 1]) {
      const t = setup("downgrade", { planner });
      await t.go(S1, { adminToken: "tok" });
      await t.catalog("org:acme");
      t.rt.asked.length = 0;
      const before = t.cf.calls.length;
      const err = (await t.go(S2, { adminToken: "tok", allowE2eeDowngrade: true }).catch((e: unknown) => e)) as E2eeCoverageError;
      expect(err).toBeInstanceOf(E2eeCoverageError);
      expect(err.unchecked[0]!.error).toContain(planner === null ? "older (it reports no e2eePlannerVersion)" : `version ${planner}`);
      expect(t.rt.asked).toEqual([]);
      expect(t.uploads(before)).toEqual([]);
    }
    const t = setup(null, { planner: null });
    await t.go(S1, { adminToken: "tok" });
    await t.go(S2, { adminToken: "tok" });
    expect(t.lines.some((l) => l.startsWith("  warning: e2ee deploy guard: the deployed runtime's E2EE planner is older"))).toBe(true);
  });

  it("a shard that plans ok but does not record the arm token (an older runtime) is unchecked: the flag stops", async () => {
    const t = setup("downgrade", { noArm: true });
    await t.go(S1, { adminToken: "tok" });
    await t.catalog("org:acme");
    const err = (await t.go(S2, { adminToken: "tok", allowE2eeDowngrade: true }).catch((e: unknown) => e)) as E2eeCoverageError;
    expect(err).toBeInstanceOf(E2eeCoverageError);
    expect(err.unchecked.map((u) => u.shard).sort()).toEqual(["global:main", "org:acme"]);
    expect(err.unchecked[0]!.error).toContain("did not record the deploy's arm token");
  });
});
