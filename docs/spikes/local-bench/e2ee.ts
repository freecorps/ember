// Local end-to-end cost of E2EE (docs/design/e2ee.md §12.2 item 3): one Ember app built like `ember deploy`
// (minified), on Miniflare/workerd with on-disk-equivalent DO SQLite and local R2, driven by `EmberClient`s in this Bun
// process with the real E2EE client plugin. Three modes side by side, in the same run:
//   - plaintext:        a table without `.e2ee()` (the v0.10 path);
//   - e2ee classic:     `.e2ee({ mode: "required" })`, an org whose chain is Ed25519 / X25519;
//   - e2ee pq-hybrid:   the same table, an org whose chain is Ed25519 + ML-DSA-65 / X-Wing.
// Every e2ee org has its real sigchain, keyboxes and the epoch guard (`E2ee.epochTriggers`) on every write.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/e2ee.ts
//   ONLY=w,r,f,c,s,x,q,m  DUR_MS=8000  FANOUT=100,1000  SEARCH_DOCS=10000  MIG_DOCS=1000  (subsets / sizes)
//     w writes (put 1×1, spread 8×50)   r reads over the socket (recent(10), page(20): cache hit and decrypt)
//     f first result (a new client, over HTTP)
//     c fan-out                         s O(1) sharing of a 50 MiB file        x R2 files 10 / 50 MiB
//     q full search 10k docs            m batch migration 1k docs
//
// Results: ./evidence/e2ee.json (a run of a subset replaces only its sections; `meta.sections` says when each was
// measured), log appended to ./evidence/e2ee.txt. Server CPU is sampled with ps over the workerd
// processes; `rowsWritten` comes from the shard's own counters (`GET /api/_ember/inspect`, admin token). The dev laptop
// is modest: run it under the heavy lock, alone (AGENTS.md).
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join } from "node:path";
import { transform } from "esbuild";
// sqlite-wasm is a dependency of the e2ee package (not hoisted to the root): its Node build, by path.
import sqlite3InitModule from "../../../packages/e2ee/node_modules/@sqlite.org/sqlite-wasm/dist/node.mjs";
import { Miniflare } from "../../../packages/cli/node_modules/miniflare/dist/src/index.js";
import { loadProject } from "../../../packages/cli/src/config.ts";
import { init } from "../../../packages/cli/src/init.ts";
import { buildWorker } from "../../../packages/cli/src/build.ts";
import { miniflareOptions } from "../../../packages/cli/src/local.ts";
import { codegen } from "../../../packages/cli/src/codegen/index.ts";
import { EmberClient, decodeJson, encodeJson, type WebSocketConstructor, type WebSocketLike } from "../../../packages/client/src/index.ts";
import { ClientFiles } from "../../../packages/client/src/files.ts";
import { e2eeClient, type E2eeClient } from "../../../packages/e2ee/src/client-plugin.ts";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC, HPKE_PQ_HYBRID, type SignatureSuite } from "../../../packages/e2ee/src/crypto/index.ts";
import { fetchFileRange, openFileBytes, uploadEncryptedFile, type E2eeFileRef } from "../../../packages/e2ee/src/files.ts";
import { E2eeKeyring, kemForSuite, newScopeSecret, scopePublicKey, sealForMembers } from "../../../packages/e2ee/src/keys.ts";
import { runClientMigration, type E2eeMigrationTransport } from "../../../packages/e2ee/src/migrations.ts";
import { hybridSearch, inlineFts, oo1Sql, queryPages, searchIndexer } from "../../../packages/e2ee/src/search/index.ts";
import { linkRef, nextPosition, signLink, verifyOrgSigchain, type LinkSigner, type OrgEvent, type SignedLink, type VerifiedOrgChain } from "../../../packages/e2ee/src/sigchain.ts";

const REPO = join(import.meta.dir, "../../..");
// Under examples/e2ee: its node_modules resolve @freecorps/ember-e2ee and ember-workpool for the app's modules.
const ROOT = join(REPO, "examples/e2ee/.tmp/ember-e2ee-bench");
const EVIDENCE = join(import.meta.dir, "evidence");
const DUR = Number(process.env.DUR_MS ?? 8_000);
const ONLY = (process.env.ONLY ?? "w,r,f,c,s,x,q,m").split(",");
const FANOUT = (process.env.FANOUT ?? "100,1000").split(",").map(Number);
const SEARCH_DOCS = Number(process.env.SEARCH_DOCS ?? 10_000);
const MIG_DOCS = Number(process.env.MIG_DOCS ?? 1_000);
const ADMIN = "bench-admin";
const MiB = 1024 * 1024;
const tag = Date.now().toString(36);

const logLines: string[] = [];
const say = (...xs: unknown[]) => {
  const line = xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ").replace(/\/Users\/[^\s"']+/g, "<path>");
  logLines.push(line);
  console.log(line);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const pct = (xs: number[], p: number) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 100) / 100;
};
const summary = (xs: number[]) => ({ n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), p99: pct(xs, 99) });
const machine = () => ({ loadavg: loadavg().map((x) => +x.toFixed(1)), cpus: cpus().length });

// ------------------------------------------------------------------ the app

const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
import { e2eeFileRefValidator } from "@freecorps/ember-e2ee/files";
export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    orgInfo: defineTable({ orgId: v.string() }),
    items: defineTable({ n: v.number(), sentAt: v.number(), body: v.string() }).index("by_n", ["n"]),
    sealed: defineTable({ n: v.number(), sentAt: v.number(), body: v.string() }).e2ee({ mode: "required", scope: "org", fields: ["body"] }).index("by_n", ["n"]),
    files: defineTable({ name: v.string(), file: e2eeFileRefValidator }).e2ee({ mode: "required", scope: "org", fields: ["name", "file"] }),
    notes: defineTable({ i: v.number(), text: v.string() })
      .e2ee({ mode: "optional", scope: "org", fields: ["text"], wkms: ["scope-aes-gcm", "hpke-x25519", "hpke-x25519-mlkem768"] })
      .index("by_i", ["i"])
      .searchIndex("search_text", { searchField: "text" }),
  },
});
`;
const E2EE_MOD = `import { v } from "@freecorps/ember-server";
import { E2ee } from "@freecorps/ember-e2ee/component";
import { components, mutation, query } from "./_generated/server";
// The org of the shard: one row written at setup (what the Better Auth replica row is in a real app); every member owner.
export const e2ee = new E2ee(components.e2ee as never, { orgId: (ctx) => (ctx.db as any).query("orgInfo").first()?.orgId ?? null, role: () => "owner" });
export const setOrg = mutation({ args: { orgId: v.string() }, handler: (ctx, a) => void ctx.db.insert("orgInfo", a) });
export const appendOrgLink = mutation({ args: { link: v.any() }, handler: (ctx, a) => e2ee.appendOrgLink(ctx as never, a.link as never) });
export const publishKeyboxes = mutation({ args: { boxes: v.any() }, handler: (ctx, a) => e2ee.publishKeyboxes(ctx as never, a.boxes as never) });
export const share = mutation({ args: { docId: v.string(), grant: v.any() }, handler: (ctx, a) => e2ee.share(ctx as never, { table: "files", docId: a.docId, grant: a.grant as never }) });
`;
const BENCH = `import { v } from "@freecorps/ember-server";
import { e2eeFileRefValidator } from "@freecorps/ember-e2ee/files";
import { mutation, query } from "./_generated/server";
const row = { n: v.number(), sentAt: v.number(), body: v.string() };
export const putItem = mutation({ args: row, handler: (ctx, a) => ctx.db.insert("items", a) });
export const putSealed = mutation({ e2ee: { table: "sealed", id: "id" }, args: { id: v.id("sealed"), ...row }, handler: (ctx, { id, ...doc }) => ctx.db.insert("sealed", doc, { id }) });
const T = v.union(v.literal("items"), v.literal("sealed"));
export const latest = query({ args: { t: T }, handler: (ctx, { t }) => ctx.db.query(t).order("desc").first() });
export const recent = query({ args: { t: T, limit: v.optional(v.number()) }, handler: (ctx, { t, limit }) => ctx.db.query(t).withIndex("by_n").order("desc").take(limit ?? 10) });
export const page = query({
  args: { t: T, paginationOpts: v.object({ numItems: v.number(), cursor: v.union(v.string(), v.null()) }) },
  handler: (ctx, { t, paginationOpts }) => ctx.db.query(t).withIndex("by_n").order("desc").paginate(paginationOpts),
});
export const uploadUrl = mutation({ args: { contentType: v.string(), size: v.number(), sha256: v.optional(v.string()), multipart: v.optional(v.boolean()) }, handler: (ctx, a) => ctx.storage.generateUploadUrl(a) });
export const fileDoc = query({ args: { id: v.id("files") }, handler: (ctx, { id }) => ctx.db.get(id) });
export const filesCount = query({ args: {}, handler: (ctx) => ctx.db.query("files").collect().length });
export const fileUrl = query({ args: { id: v.file() }, handler: (ctx, { id }) => ctx.storage.getUrl(id) });
export const addFile = mutation({ e2ee: { table: "files", id: "id" }, args: { id: v.id("files"), name: v.string(), file: e2eeFileRefValidator }, handler: (ctx, { id, ...doc }) => ctx.db.insert("files", doc, { id }) });
export const addNote = mutation({ e2ee: { table: "notes", id: "id" }, args: { id: v.id("notes"), i: v.number(), text: v.string() }, handler: (ctx, { id, ...doc }) => ctx.db.insert("notes", doc, { id }) });
export const addPlainNotes = mutation({ args: { docs: v.array(v.object({ i: v.number(), text: v.string() })) }, handler: (ctx, { docs }) => docs.map((d) => ctx.db.insert("notes", d)) });
export const notePage = query({
  args: { paginationOpts: v.object({ numItems: v.number(), cursor: v.union(v.string(), v.null()) }) },
  handler: (ctx, { paginationOpts }) => ctx.db.query("notes").withIndex("by_i").order("desc").paginate(paginationOpts),
});
export const noteSearch = query({ args: { text: v.string(), limit: v.optional(v.number()) }, handler: (ctx, { text, limit }) => ctx.db.query("notes").withSearchIndex("search_text", (q) => q.search("text", text)).take(limit ?? 20) });
`;
const MIG = `import { E2eeMigrations } from "@freecorps/ember-e2ee/migrations";
import { Workpool } from "@freecorps/ember-workpool";
import { e2eeClientManifest } from "@freecorps/ember-server";
import { components } from "./_generated/server";
import { e2ee } from "./e2ee";
import schema from "./schema";
const m = new E2eeMigrations(components.e2ee as never, { e2ee, manifest: e2eeClientManifest(schema.manifest.tables as never, []), module: "mig", pool: new Workpool(components.pool as never, { maxParallelism: 1 }) as never });
export const { start, status, list, pause, resume, cancel, step, commit, batch, apply, applyOne, appendLegacy, legacyProofs, orgLinks, userLinks, userKtProof, ktProof, keyboxes, scopeKey, readFile, writeFile, deleteFile, readBody } = m.functions();
`;
const CONFIG = `import { defineApp } from "@freecorps/ember-server";
import { e2eeComponent } from "@freecorps/ember-e2ee/component";
import { workpool } from "@freecorps/ember-workpool";
export default defineApp().use(e2eeComponent).use(workpool, { name: "pool" });
`;
const TRIGGERS = `import { defineTriggers } from "@freecorps/ember-server";
import { e2ee } from "./e2ee";
import schema from "./schema";
export default defineTriggers(e2ee.epochTriggers(schema, {}) as never);
`;
// Signed-in sockets: the token "u:<subject>" is the identity (stands in for a verified JWT), as in lib.ts.
const AUTH = `const auth = { verify: (t) => (typeof t === "string" && t.startsWith("u:") ? { subject: t.slice(2), issuer: "bench" } : null) };`;

type Manifest = Parameters<typeof e2eeClient>[0]["manifest"];

async function startApp(): Promise<{ url: string; manifest: Manifest; stop(): Promise<void> }> {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
  init({ dir: ROOT, project: "e2eebench", auth: false });
  for (const f of ["messages.ts", "crons.ts"]) rmSync(join(ROOT, "ember", f), { force: true });
  const files: Record<string, string> = { "schema.ts": SCHEMA, "e2ee.ts": E2EE_MOD, "bench.ts": BENCH, "mig.ts": MIG, "ember.config.ts": CONFIG, "triggers.ts": TRIGGERS };
  for (const [f, src] of Object.entries(files)) writeFileSync(join(ROOT, "ember", f), src);
  writeFileSync(join(ROOT, "ember.json"), JSON.stringify({ project: "e2eebench", compatibilityDate: "2026-10-01", resources: { files: true }, environments: { dev: {} } }, null, 2));
  const project = loadProject(ROOT);
  const gen = await codegen(project);
  // Built unminified, the bench auth hook installed, then minified like the deploy bundle (as lib.ts does).
  const build = await buildWorker(project, { minify: false, loaded: gen.loaded });
  const patched = build.code.replace(/(const|var|let) auth = (undefined|void 0);/, AUTH);
  if (patched === build.code) throw new Error("could not install the bench auth hook");
  build.code = (await transform(patched, { minify: true, format: "esm", target: "es2022" })).code;
  const components = (gen.manifest.schema as { components?: never }).components;
  const mf = new Miniflare(miniflareOptions(project, build, { persist: false, vars: { EMBER_ADMIN_TOKEN: ADMIN }, ...(components ? { components } : {}) }) as never);
  const url = (await mf.ready).href.replace(/\/$/, "");
  const manifest = ((await import(join(ROOT, "ember/_generated/e2ee.js"))) as { e2eeManifest: Manifest }).e2eeManifest;
  return { url, manifest, stop: () => mf.dispose() };
}

// ------------------------------------------------------------------ server-side counters

function cpuSecondsOf(pids: number[]): number {
  if (!pids.length) return 0;
  const out = execFileSync("ps", ["-o", "time=", "-p", pids.join(",")], { encoding: "utf8" });
  return out.trim().split("\n").filter(Boolean).reduce((a, t) => a + t.trim().split(":").map(Number).reduce((acc, x) => acc * 60 + x, 0), 0);
}
const workerdPids = () => {
  try {
    return execFileSync("pgrep", ["-f", "workerd serve"], { encoding: "utf8" }).trim().split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
};
function cpuMeter() {
  const c0 = process.cpuUsage();
  const pids = workerdPids();
  const s0 = cpuSecondsOf(pids);
  const t0 = now();
  return () => {
    const c = process.cpuUsage(c0);
    const wall = now() - t0;
    const serverMs = (cpuSecondsOf(pids) - s0) * 1000;
    return { wallMs: Math.round(wall), clientCpuMs: Math.round((c.user + c.system) / 1000), serverCpuMs: Math.round(serverMs), clientCpuPct: Math.round(((c.user + c.system) / 1000 / wall) * 100), serverCpuPct: Math.round((serverMs / wall) * 100) };
  };
}

let BASE = "";
async function admin<T = unknown>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${BASE}${path}`, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, ...(body !== undefined ? { body: encodeJson(body) } : {}) });
  const out = decodeJson(await res.text()) as { ok: boolean; value?: T; shard?: T; error?: { code: string; message: string } };
  if (!out.ok) throw new Error(`${path}: ${out.error?.code}: ${out.error?.message}`);
  return (out.value ?? out.shard) as T;
}
const rowsWritten = async (shard: string) => (await admin<{ rows: { written: number } }>(`/api/_ember/inspect?shard=${encodeURIComponent(shard)}`)).rows.written;
const run = (fn: string, args: Record<string, unknown>, shard: string, as = "ana") => admin(`/api/_ember/run`, { fn, args, shard, as: { subject: as } });

// ------------------------------------------------------------------ clients

/** Bytes and frames each way; `queries`: one-shot `q` messages sent (a batch frame may carry several). */
type Wire = { inBytes: number; outBytes: number; inFrames: number; outFrames: number; queries: number };
function countingWebSocket(wire: Wire): WebSocketConstructor {
  return class implements WebSocketLike {
    private readonly ws: WebSocket;
    onopen: ((ev: unknown) => void) | null = null;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    onclose: ((ev: unknown) => void) | null = null;
    onerror: ((ev: unknown) => void) | null = null;
    constructor(url: string) {
      this.ws = new WebSocket(url);
      this.ws.onopen = (e) => this.onopen?.(e);
      this.ws.onclose = (e) => this.onclose?.(e);
      this.ws.onerror = (e) => this.onerror?.(e);
      this.ws.onmessage = (e) => {
        wire.inBytes += typeof e.data === "string" ? Buffer.byteLength(e.data) : (e.data as ArrayBuffer).byteLength;
        wire.inFrames++;
        this.onmessage?.({ data: e.data });
      };
    }
    get readyState() {
      return this.ws.readyState;
    }
    send(data: string) {
      wire.outBytes += Buffer.byteLength(data);
      wire.outFrames++;
      wire.queries += data.match(/"t":"q"/g)?.length ?? 0;
      this.ws.send(data);
    }
    close(code?: number, reason?: string) {
      this.ws.close(code, reason);
    }
  } as unknown as WebSocketConstructor;
}

type Mode = "plaintext" | "e2ee classic" | "e2ee pq-hybrid";
const MODES: Mode[] = ["plaintext", "e2ee classic", "e2ee pq-hybrid"];
const suiteOf = (m: Mode): SignatureSuite => (m === "e2ee pq-hybrid" ? "pq-hybrid" : "classic");
type Org = { mode: Mode; orgId: string; shard: string; org: VerifiedOrgChain | null; secret: Uint8Array | null; kem: "x25519" | "x-wing"; bob: { kem: "x25519" | "x-wing"; publicKey: Uint8Array; secretKey: Uint8Array }; anaMaster: { suite: SignatureSuite; secretKey: Uint8Array } };
let MANIFEST: Manifest;

/** An org shard of `mode`: plaintext shards get only their `orgInfo` row; e2ee ones the whole chain and keyboxes. */
async function setupOrg(mode: Mode, key: string): Promise<Org> {
  const orgId = `${mode.replace(/\W+/g, "-")}-${key}-${tag}`;
  const shard = `org:${orgId}`;
  await run("e2ee:setOrg", { orgId }, shard);
  const suite = suiteOf(mode);
  const kem = kemForSuite(suite);
  const hpke = kem === "x-wing" ? HPKE_PQ_HYBRID : HPKE_CLASSIC;
  const ana = { master: generateSigningKeyPair(suite), userKey: generateHpkeKeyPair(hpke) };
  const bob = { master: generateSigningKeyPair(suite), userKey: { kem, ...generateHpkeKeyPair(hpke) } };
  const anaMaster = { suite, secretKey: ana.master.secretKey };
  if (mode === "plaintext") return { mode, orgId, shard, org: null, secret: null, kem, bob: bob.userKey, anaMaster };
  const root = generateSigningKeyPair(suite);
  const s = (k: { secretKey: Uint8Array }): LinkSigner => ({ suite, secretKey: k.secretKey });
  const links: SignedLink[] = [];
  const add = (event: OrgEvent, signers: LinkSigner[]) => {
    const at = nextPosition(links.length ? linkRef(links.at(-1)!, "org") : null);
    links.push(signLink({ chain: "org", entity: orgId, chainGen: at.chainGen, seq: at.seq, prevHash: at.prevHash, time: Date.now(), event, signers }));
  };
  const secret = newScopeSecret();
  add({ type: "org_init", orgId, orgRootKey: { suite, publicKey: root.publicKey }, creatorUserId: "ana", creatorMasterKey: { suite, publicKey: ana.master.publicKey } }, [s(root), s(ana.master)]);
  add({ type: "add_member_key", userId: "ana", userKey: { kem, publicKey: ana.userKey.publicKey }, keyVersion: 1, masterKey: { suite, publicKey: ana.master.publicKey } }, [s(ana.master)]);
  add({ type: "add_member_key", userId: "bob", userKey: { kem, publicKey: bob.userKey.publicKey }, keyVersion: 1, masterKey: { suite, publicKey: bob.master.publicKey } }, [s(ana.master)]);
  add({ type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret, kem, { orgId, chainGen: 1, scope: shard, epoch: 1 }) }, [s(ana.master)]);
  add({ type: "set_policy", enabled: true, modules: "all", suite, verificationMode: "tofu-alert", adminRecovery: false }, [s(ana.master)]);
  for (const link of links) await run("e2ee:appendOrgLink", { link }, shard);
  const org = verifyOrgSigchain(links, { orgId });
  await run("e2ee:publishKeyboxes", { boxes: await sealForMembers(org, { scope: shard, epoch: 1, secret, userIds: ["ana"] }) }, shard);
  return { mode, orgId, shard, org, secret, kem, bob: bob.userKey, anaMaster };
}

type Client = { c: EmberClient; wire: Wire; e2ee: E2eeClient | null; close(): void };
/**
 * A signed-in client of `o`'s org; e2ee modes get their own unlocked plugin (keys from the org's scope secret).
 * `cacheMaxEntries: 0`: the plugin keeps no decrypted document, so every read opens every envelope.
 */
function client(o: Org, opts: { cacheMaxEntries?: number } = {}): Client {
  const wire: Wire = { inBytes: 0, outBytes: 0, inFrames: 0, outFrames: 0, queries: 0 };
  let e2ee: E2eeClient | null = null;
  if (o.org && o.secret) {
    e2ee = e2eeClient({ manifest: MANIFEST, ...opts });
    e2ee.keyring.addScope({ orgId: o.orgId, chainGen: 1, scope: o.shard, epoch: 1 }, o.secret, o.kem);
    e2ee.keyring.addSigner("master", o.anaMaster.suite, o.anaMaster.secretKey);
    e2ee.unlock({ userId: "ana", org: o.org });
  }
  const c = new EmberClient({ url: BASE, WebSocket: countingWebSocket(wire) as never, connectivity: null, idleTimeoutMs: 120_000, defaultShard: o.shard, auth: () => "u:ana", ...(e2ee ? { plugins: [e2ee.plugin] } : {}) });
  return { c, wire, e2ee, close: () => c.close() };
}
const table = (m: Mode) => (m === "plaintext" ? "items" : "sealed");
const putFn = (m: Mode) => (m === "plaintext" ? "bench:putItem" : "bench:putSealed");
const mut = (cl: Client, fn: string, args: Record<string, unknown>, shard: string) => cl.c.mutation(fn as never, args as never, { shard } as never);
const qry = (cl: Client, fn: string, args: Record<string, unknown>, shard: string) => cl.c.query(fn as never, args as never, { shard, transport: "socket" } as never);
const qryHttp = (cl: Client, fn: string, args: Record<string, unknown>, shard: string) => cl.c.query(fn as never, args as never, { shard, transport: "http" } as never);
/** Opens the client's socket to `shard` (a subscription, kept until `close`) and waits until it answered: `qry` then goes over it. */
async function socketReady(cl: Client, shard: string, t: string): Promise<() => void> {
  let off: () => void = () => {};
  await new Promise<void>((res) => {
    off = cl.c.subscribe("bench:latest" as never, { t } as never, { shard } as never, (snap: { status: string }) => void (snap.status === "success" && res()));
  });
  return off;
}

// ------------------------------------------------------------------ w. writes

async function closedLoop(orgs: Org[], window: number, call: (cl: Client, o: Org, seq: number) => Promise<unknown>) {
  const cs = orgs.map((o) => client(o));
  await Promise.all(cs.map((cl, i) => qry(cl, "bench:latest", { t: table(orgs[i]!.mode) }, orgs[i]!.shard)));
  const rows0 = await Promise.all(orgs.map((o) => rowsWritten(o.shard)));
  const lat: number[] = [];
  let ok = 0;
  let errors = 0;
  const firstErrors: string[] = [];
  let seq = 0;
  const cpu = cpuMeter();
  const end = now() + DUR;
  await Promise.all(
    cs.flatMap((cl, i) =>
      Array.from({ length: window }, async () => {
        while (now() < end) {
          const s = now();
          try {
            await call(cl, orgs[i]!, seq++);
            ok++;
            lat.push(now() - s);
          } catch (e) {
            errors++;
            if (firstErrors.length < 3) firstErrors.push(String((e as Error).message).slice(0, 200));
          }
        }
      }),
    ),
  );
  const c = cpu();
  const rows1 = await Promise.all(orgs.map((o) => rowsWritten(o.shard)));
  const out = cs.reduce((a, cl) => a + cl.wire.outBytes, 0);
  cs.forEach((cl) => cl.close());
  const rows = rows1.reduce((a, r, i) => a + r - rows0[i]!, 0);
  return { ok, errors, firstErrors, perSecond: Math.round(ok / (c.wallMs / 1000)), ackMs: summary(lat), ...c, clientCpuUsPerOp: ok ? Math.round((c.clientCpuMs * 1000) / ok) : null, serverCpuUsPerOp: ok ? Math.round((c.serverCpuMs * 1000) / ok) : null, wireOutBytesPerOp: ok ? Math.round(out / ok) : null, rowsWrittenPerOp: ok ? +(rows / ok).toFixed(2) : null, machine: machine() };
}

async function writes() {
  const out: Record<string, unknown> = {};
  for (const [clients, window] of [[1, 1], [8, 50]] as const) {
    for (const mode of MODES) {
      const orgs = await Promise.all(Array.from({ length: clients }, (_, i) => setupOrg(mode, `w${clients}x${window}-${i}`)));
      const r = await closedLoop(orgs, window, (cl, o, seq) => mut(cl, putFn(o.mode), { n: seq, sentAt: Date.now(), body: "x".repeat(64) }, o.shard));
      out[`${mode} ${clients}x${window}`] = r;
      say(`w put ${clients}x${window} [${mode}]:`, r);
    }
  }
  return out;
}

// ------------------------------------------------------------------ r. reads, f. first result

async function seed(o: Org, rows: number) {
  const cl = client(o);
  for (let i = 0; i < rows; i += 100) await Promise.all(Array.from({ length: Math.min(100, rows - i) }, (_, j) => mut(cl, putFn(o.mode), { n: i + j, sentAt: Date.now(), body: `row ${i + j}`.padEnd(64, ".") }, o.shard)));
  cl.close();
}

/**
 * Steady-state reads over a READY socket (a subscription to the shard is open before the clock starts; every measured
 * query is counted as a `q` message on that socket, or the run fails instead of measuring HTTP). For the e2ee modes,
 * two clients: one whose plugin cache already holds the documents (`cache hit`: the repeated read of a screen; costs
 * the cache key, a SHA-256 of each envelope) and one with no cache (`decrypt`: every read opens all 10 / 20 envelopes).
 */
async function reads() {
  const out: Record<string, unknown> = {};
  for (const mode of MODES) {
    const o = await setupOrg(mode, "reads");
    await seed(o, 1000);
    const variants: Array<[string, Client]> = mode === "plaintext" ? [["", client(o)]] : [[" cache hit", client(o)], [" decrypt", client(o, { cacheMaxEntries: 0 })]];
    for (const [variant, cl] of variants) {
      const off = await socketReady(cl, o.shard, table(mode));
      const cases: Array<[string, () => Promise<unknown>]> = [
        ["socket recent(10)", () => qry(cl, "bench:recent", { t: table(mode), limit: 10 }, o.shard)],
        ["socket page(20)", () => qry(cl, "bench:page", { t: table(mode), paginationOpts: { numItems: 20, cursor: null } }, o.shard)],
      ];
      // Warm-up (and, for `cache hit`, the documents into the cache).
      for (const [, fn] of cases) await fn();
      for (const conc of [1, 4]) {
        for (const [label, fn] of cases) {
          const lat: number[] = [];
          const per = conc === 1 ? 300 : 150;
          const q0 = cl.wire.queries;
          const cpu = cpuMeter();
          await Promise.all(Array.from({ length: conc }, async () => {
            for (let i = 0; i < per; i++) {
              const s = now();
              const v = (await fn()) as { page?: unknown[] } | unknown[];
              if (label.includes("page") ? (v as { page: unknown[] }).page.length !== 20 : (v as unknown[]).length !== 10) throw new Error("bad result");
              lat.push(now() - s);
            }
          }));
          const c = cpu();
          const overSocket = cl.wire.queries - q0;
          if (overSocket !== lat.length) throw new Error(`${label}${variant}: ${overSocket} of ${lat.length} queries went over the socket`);
          const args = label.includes("page") ? { t: table(mode), paginationOpts: { numItems: 20, cursor: null } } : { t: table(mode), limit: 10 };
          const answer = await (await fetch(`${BASE}/api/query`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer u:ana" }, body: encodeJson({ fn: label.includes("page") ? "bench:page" : "bench:recent", args, shard: o.shard }) })).text();
          const key = `${mode} ${label}${variant} c${conc}`;
          out[key] = { ...summary(lat), overSocket, clientCpuUsPerQuery: Math.round((c.clientCpuMs * 1000) / lat.length), answerBytes: Buffer.byteLength(answer) };
          say(`r ${label}${variant} c${conc} [${mode}]:`, out[key]);
        }
      }
      off();
      cl.close();
    }
  }
  return out;
}

async function firstResult() {
  const out: Record<string, unknown> = {};
  for (const mode of MODES) {
    const o = await setupOrg(mode, "first");
    await seed(o, 10);
    const xs: number[] = [];
    for (let i = 0; i < 30; i++) {
      const s = now();
      // Includes the plugin's creation and unlock (keyring filled, verified org handed over) and the first decrypt of
      // the 10 documents; over HTTP (`POST /api/query`): a new client has no socket to the shard yet.
      const cl = client(o);
      const v = (await qryHttp(cl, "bench:recent", { t: table(mode), limit: 10 }, o.shard)) as unknown[];
      if (v.length !== 10) throw new Error("bad first result");
      xs.push(now() - s);
      cl.close();
    }
    out[mode] = summary(xs);
    say(`f first result recent(10), new client over HTTP (plugin unlock + first decrypt included), warm shard [${mode}]:`, out[mode]);
  }
  return out;
}

// ------------------------------------------------------------------ c. fan-out

async function fanout() {
  const out: Record<string, unknown> = {};
  for (const N of FANOUT) {
    for (const mode of MODES) {
      const o = await setupOrg(mode, `fan${N}`);
      const w = client(o);
      await mut(w, putFn(mode), { n: -1, sentAt: Date.now(), body: "seed" }, o.shard);
      const arrivals = new Map<number, number[]>();
      const subs: Client[] = [];
      const ready: Promise<void>[] = [];
      for (let i = 0; i < N; i++) {
        const cl = client(o);
        subs.push(cl);
        ready.push(new Promise<void>((res) => {
          let first = true;
          cl.c.subscribe("bench:latest" as never, { t: table(mode) } as never, { shard: o.shard } as never, (s: { status: string; value?: { n: number; body: string } | null; source?: string }) => {
            if (s.status !== "success" || s.source) return;
            if (first) {
              first = false;
              res();
            }
            const doc = s.value;
            if (doc && doc.n >= 0 && doc.body.startsWith("fan")) (arrivals.get(doc.n) ?? arrivals.set(doc.n, []).get(doc.n)!).push(now());
          });
        }));
        if (i % 50 === 49) await sleep(20);
      }
      const subscribed = await Promise.race([Promise.all(ready).then(() => true), sleep(90_000).then(() => false)]);
      await sleep(1000);
      const wire0 = subs.reduce((a, c) => a + c.wire.inBytes, 0);
      const cpu = cpuMeter();
      const sends: Array<{ n: number; sent: number }> = [];
      for (let k = 0; k < 20; k++) {
        const sent = now();
        await mut(w, putFn(mode), { n: k, sentAt: Date.now(), body: `fan ${k}`.padEnd(64, ".") }, o.shard);
        sends.push({ n: k, sent });
        await sleep(250);
      }
      await sleep(3000);
      const c = cpu();
      const fromSend: number[] = [];
      let got = 0;
      for (const s of sends) for (const t of arrivals.get(s.n) ?? []) (got++, fromSend.push(t - s.sent));
      const bytes = subs.reduce((a, cl) => a + cl.wire.inBytes, 0) - wire0;
      out[`${mode} n${N}`] = { subscribers: N, allSubscribed: subscribed, updates: got, expected: N * 20, deliveryFromSendMs: summary(fromSend), bytesPerUpdate: got ? Math.round(bytes / got) : null, clientCpuUsPerDelivery: got ? Math.round((c.clientCpuMs * 1000) / got) : null, serverCpuMs: c.serverCpuMs, machine: machine() };
      say(`c fan-out ${N} [${mode}]:`, out[`${mode} n${N}`]);
      subs.forEach((cl) => cl.close());
      w.close();
      await sleep(1500);
    }
  }
  return out;
}

// ------------------------------------------------------------------ x. R2 files, s. O(1) sharing

function filesOf(cl: Client) {
  const f = new ClientFiles(cl.c);
  return { mutation: cl.c.mutation.bind(cl.c) as never, files: { url: (p: string) => f.url(p), upload: (d: Uint8Array | Blob, opts?: Record<string, unknown>) => f.upload(d, opts as never) as never } };
}
/** A deterministic source stream of `size` bytes (never the whole file in memory on the plaintext side either). */
function source(size: number): ReadableStream<Uint8Array> {
  let at = 0;
  const block = new Uint8Array(256 * 1024).map((_, i) => (i * 31) & 0xff);
  return new ReadableStream({
    pull(c) {
      if (at >= size) return c.close();
      const n = Math.min(block.length, size - at);
      c.enqueue(block.slice(0, n));
      at += n;
    },
  });
}
const rss = () => process.memoryUsage().rss;
async function peakDuring<T>(fn: () => Promise<T>): Promise<{ value: T; peakMiB: number }> {
  const base = rss();
  let peak = base;
  const t = setInterval(() => (peak = Math.max(peak, rss())), 5);
  try {
    const value = await fn();
    peak = Math.max(peak, rss());
    return { value, peakMiB: +((peak - base) / MiB).toFixed(1) };
  } finally {
    clearInterval(t);
  }
}

async function r2Files() {
  const out: Record<string, unknown> = {};
  for (const size of [10 * MiB, 50 * MiB]) {
    for (const mode of ["plaintext", "e2ee classic"] as const) {
      const o = await setupOrg(mode, `x${size}`);
      const cl = client(o);
      Bun.gc(true);
      const t0 = now();
      let ref: E2eeFileRef | null = null;
      let plainId = "";
      const up = await peakDuring(async () => {
        if (mode === "plaintext") {
          // The plain upload (ClientFiles) takes a Blob: built from the same stream, as an app would hand it a File.
          const blob = await new Response(source(size)).blob();
          plainId = (await new ClientFiles(cl.c).upload(blob, { mutation: "bench:uploadUrl", shard: o.shard, contentType: "application/octet-stream" } as never)).storageId;
        } else ref = await uploadEncryptedFile(filesOf(cl), source(size), { size, mutation: "bench:uploadUrl", shard: o.shard });
      });
      const upMs = now() - t0;
      const id = mode === "plaintext" ? plainId : ref!.id;
      const url = new ClientFiles(cl.c).url((await qry(cl, "bench:fileUrl", { id }, o.shard)) as string);
      Bun.gc(true);
      const t1 = now();
      const down = await peakDuring(async () => {
        const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
        return mode === "plaintext" ? bytes.length : (await openFileBytes(bytes, ref!)).length;
      });
      const downMs = now() - t1;
      if (down.value !== size) throw new Error(`downloaded ${down.value} of ${size}`);
      const seeks: number[] = [];
      for (let i = 0; i < 20; i++) {
        const at = Math.floor(((i * 7919) % 97) / 97 * (size - 4096));
        const s = now();
        if (mode === "plaintext") await (await fetch(url, { headers: { range: `bytes=${at}-${at + 4095}` } })).arrayBuffer();
        else await fetchFileRange(url, ref!, at, at + 4096);
        seeks.push(now() - s);
      }
      out[`${mode} ${size / MiB} MiB`] = { uploadMBps: +(size / MiB / (upMs / 1000)).toFixed(0), uploadMs: Math.round(upMs), uploadPeakRssMiB: up.peakMiB, downloadMBps: +(size / MiB / (downMs / 1000)).toFixed(0), downloadPeakRssMiB: down.peakMiB, rangeSeek4KiBMs: summary(seeks), machine: machine() };
      say(`x file ${size / MiB} MiB [${mode}]:`, out[`${mode} ${size / MiB} MiB`]);
      cl.close();
    }
  }
  return out;
}

async function sharing() {
  const out: Record<string, unknown> = {};
  const size = 50 * MiB;
  for (const mode of ["e2ee classic", "e2ee pq-hybrid"] as const) {
    const o = await setupOrg(mode, "share");
    const cl = client(o);
    const ref = await uploadEncryptedFile(filesOf(cl), source(size), { size, mutation: "bench:uploadUrl", shard: o.shard });
    const docId = (await mut(cl, "bench:addFile", { name: "report.pdf", file: ref }, o.shard)) as string;
    const filesRows = Number(((await run("bench:filesCount", {}, o.shard)) as number) ?? 0);
    // The decoded document as the plugin hands it out (its internal record holds the envelope `share` unwraps).
    const fileDoc = await cl.c.query("bench:fileDoc" as never, { id: docId } as never, { shard: o.shard } as never);
    const times: number[] = [];
    const rows: number[] = [];
    for (let i = 0; i < 10; i++) {
      const r0 = await rowsWritten(o.shard);
      const s = now();
      const g = await cl.e2ee!.share(fileDoc, { to: { kind: "user", userId: "bob", keyVersion: 1, userKey: { kem: o.bob.kem, publicKey: o.bob.publicKey } }, signer: o.anaMaster });
      const created = now() - s;
      await mut(cl, "e2ee:share", { docId, grant: g.grant }, o.shard);
      times.push(now() - s);
      rows.push((await rowsWritten(o.shard)) - r0);
      if (i === 0) say(`s grant body bytes [${mode}]: ${g.grant.body.length}, created in ${created.toFixed(1)} ms`);
    }
    out[mode] = { fileMiB: 50, shareMs: summary(times), rowsWrittenPerGrant: summary(rows), bytesReuploaded: 0, filesRows: { before: filesRows, after: Number(await run("bench:filesCount", {}, o.shard)) } };
    say(`s O(1) share of a 50 MiB file [${mode}]:`, out[mode]);
    cl.close();
  }
  return out;
}
// ------------------------------------------------------------------ q. full search

async function search() {
  const out: Record<string, unknown> = {};
  const sqlite3 = await sqlite3InitModule();
  const words = ["fatura", "recibo", "contrato", "proposta", "reunião", "orçamento", "relatório", "pedido"];
  const textOf = (i: number) => `${words[i % 8]} ${words[(i * 3) % 8]} número ${i} lorem ipsum dolor sit amet ${i % 97 === 0 ? "raríssimo" : "comum"} consectetur adipiscing elit`;
  for (const [label, sealedShare] of [["100% plaintext", 0], ["100% encrypted", 1], ["50/50 mixed", 0.5]] as const) {
    const o = await setupOrg("e2ee classic", `search-${label.replace(/\W+/g, "")}`);
    const raw = client({ ...o, org: null, secret: null });
    const cl = client(o);
    const t0 = now();
    const sealedIdx: number[] = [];
    const plain: { i: number; text: string }[] = [];
    for (let i = 0; i < SEARCH_DOCS; i++) ((i % 100) / 100 < sealedShare ? sealedIdx.push(i) : plain.push({ i, text: textOf(i) }));
    for (let i = 0; i < plain.length; i += 500) await mut(raw, "bench:addPlainNotes", { docs: plain.slice(i, i + 500) }, o.shard);
    for (let i = 0; i < sealedIdx.length; i += 200) await Promise.all(sealedIdx.slice(i, i + 200).map((j) => mut(cl, "bench:addNote", { i: j, text: textOf(j) }, o.shard)));
    const seedMs = now() - t0;
    raw.close();
    const db = new sqlite3.oo1.DB(":memory:", "c");
    const fts = inlineFts(oo1Sql(db as never, sqlite3 as never));
    const indexer = searchIndexer({ e2ee: cl.e2ee!, fts, table: "notes", searchField: "text" });
    const heap0 = sqlite3.wasm.heap8u().length;
    Bun.gc(true);
    const rss0 = rss();
    const cpu = cpuMeter();
    const t1 = now();
    const st = await indexer.backfill(queryPages(cl.c as never, "bench:notePage", {}, { shard: o.shard, numItems: 500 }));
    const indexMs = now() - t1;
    const c = cpu();
    const rssMiB = +((rss() - rss0) / MiB).toFixed(1);
    const hs = hybridSearch({ indexer, server: (q) => qry(cl, "bench:noteSearch", { text: q.text, limit: q.limit }, o.shard) as Promise<readonly unknown[]> });
    const lat: number[] = [];
    const serverOnly: number[] = [];
    let hits = 0;
    for (let k = 0; k < 200; k++) {
      const q = k % 4 === 0 ? "raríssimo" : `${words[k % 8]} ${words[(k * 5) % 8]}`;
      const s = now();
      const r = await hs.search(q, { limit: 20 });
      lat.push(now() - s);
      hits += r.hits.length;
      const s2 = now();
      await qry(cl, "bench:noteSearch", { text: q, limit: 20 }, o.shard);
      serverOnly.push(now() - s2);
    }
    out[label] = { docs: SEARCH_DOCS, sealed: sealedIdx.length, seedMs: Math.round(seedMs), indexed: st.indexedCount, indexDocsPerSec: Math.round(st.indexedCount / (indexMs / 1000)), indexMs: Math.round(indexMs), indexClientCpuMs: c.clientCpuMs, wasmHeapMiB: +((sqlite3.wasm.heap8u().length - heap0) / MiB).toFixed(1), wasmHeapTotalMiB: +(sqlite3.wasm.heap8u().length / MiB).toFixed(1), rssGrowthMiB: rssMiB, hybridQueryMs: summary(lat), serverOnlyQueryMs: summary(serverOnly), avgHits: +(hits / 200).toFixed(1), machine: machine() };
    say(`q search ${SEARCH_DOCS} docs [${label}]:`, out[label]);
    db.close();
    cl.close();
  }
  return out;
}

// ------------------------------------------------------------------ m. batch migration

async function migration() {
  const out: Record<string, unknown> = {};
  const transportFor = (shard: string): E2eeMigrationTransport => {
    const call = (fn: string, args: Record<string, unknown>) => run(fn, args, shard);
    return { query: call, mutation: call, action: call };
  };
  const status = (shard: string, direction: string) => run("mig:status", { table: "notes", direction }, shard) as Promise<{ state: string; changed?: number } | null>;
  const plainNotes = async (o: Org) => {
    const raw = client({ ...o, org: null, secret: null });
    for (let i = 0; i < MIG_DOCS; i += 250) await mut(raw, "bench:addPlainNotes", { docs: Array.from({ length: Math.min(250, MIG_DOCS - i) }, (_, j) => ({ i: i + j, text: `note ${i + j} `.padEnd(200, "lorem ") })) }, o.shard);
    raw.close();
  };
  for (const mode of ["e2ee classic", "e2ee pq-hybrid"] as const) {
    // encrypt on the server (zero-access: the scope's PUBLIC key; hpke-x25519 or X-Wing per the scope's KEM).
    {
      const o = await setupOrg(mode, "mig-server");
      await plainNotes(o);
      const r0 = await rowsWritten(o.shard);
      const cpu = cpuMeter();
      const t0 = now();
      await run("mig:start", { table: "notes", direction: "encrypt", batchSize: 100 }, o.shard);
      for (;;) {
        const st = await status(o.shard, "encrypt");
        if (st && ["done", "failed", "canceled"].includes(st.state)) {
          if (st.state !== "done") throw new Error(`encrypt ${st.state}`);
          break;
        }
        await sleep(50);
      }
      const ms = now() - t0;
      const c = cpu();
      const rows = (await rowsWritten(o.shard)) - r0;
      out[`${mode} encrypt (server, zero-access)`] = { docs: MIG_DOCS, docsPerSec: Math.round(MIG_DOCS / (ms / 1000)), ms: Math.round(ms), batches: Math.ceil(MIG_DOCS / 100), serverCpuMsPerBatch: Math.round(c.serverCpuMs / Math.ceil(MIG_DOCS / 100)), rowsWritten: rows, rowsWrittenPerDoc: +(rows / MIG_DOCS).toFixed(2), machine: machine() };
      say(`m encrypt server-side [${mode}]:`, out[`${mode} encrypt (server, zero-access)`]);
    }
    // encrypt / decrypt / rekey on the client (the keys on the operator's machine; scope-aes-gcm).
    {
      const o = await setupOrg(mode, "mig-client");
      await plainNotes(o);
      // The chain as the server serves it, verified against the pin (the runner's own legacy_import links move it).
      const verify = async () => (o.org = verifyOrgSigchain(await orgLinks(o), { orgId: o.orgId, pin: o.org!.pin }));
      // The operator's key file: every epoch's secret, in a fresh keyring per run (as `--key-file` loads it).
      const secrets = new Map<number, Uint8Array>([[1, o.secret!]]);
      const keyring = () => {
        const k = new E2eeKeyring();
        for (const [epoch, secret] of secrets) k.addScope({ orgId: o.orgId, chainGen: 1, scope: o.shard, epoch }, new Uint8Array(secret), o.kem);
        return k;
      };
      for (const direction of ["encrypt", "rekey", "decrypt"] as const) {
        if (direction === "rekey") {
          // A new epoch first (what a rekey re-seals under); the old one stays in the keyring for reading.
          const next = newScopeSecret();
          const head = o.org!.state;
          const link = signLink({ chain: "org", entity: o.orgId, chainGen: 1, seq: head.seq + 1, prevHash: head.head, time: Date.now(), event: { type: "rotate_org_epoch", epoch: 2, publicKey: scopePublicKey(next, o.kem, { orgId: o.orgId, chainGen: 1, scope: o.shard, epoch: 2 }) }, signers: [o.anaMaster] });
          await run("e2ee:appendOrgLink", { link }, o.shard);
          o.org = verifyOrgSigchain(await orgLinks(o), { orgId: o.orgId, pin: o.org!.pin });
          secrets.set(2, next);
        }
        if (direction === "decrypt") {
          const head = o.org!.state;
          const link = signLink({ chain: "org", entity: o.orgId, chainGen: 1, seq: head.seq + 1, prevHash: head.head, time: Date.now(), event: { type: "set_policy", enabled: true, modules: ["mail"], suite: suiteOf(mode), verificationMode: "tofu-alert", adminRecovery: false }, signers: [o.anaMaster] });
          await run("e2ee:appendOrgLink", { link }, o.shard);
          const v = verifyOrgSigchain(await orgLinks(o), { orgId: o.orgId, pin: o.org!.pin });
          o.org = v.policyChange ? verifyOrgSigchain(await orgLinks(o), { orgId: o.orgId, pin: o.org!.pin, acceptPolicyChange: { chainGen: v.policyChange.chainGen, seq: v.policyChange.seq, hash: v.policyChange.hash } }) : v;
        }
        const r0 = await rowsWritten(o.shard);
        const cpu = cpuMeter();
        const t0 = now();
        const pinned = { ...o.org!, firstContact: false } as never;
        const st = await runClientMigration({
          transport: transportFor(o.shard),
          module: "mig",
          manifest: MANIFEST,
          table: "notes",
          direction,
          shard: o.shard,
          keyring: keyring(),
          org: pinned,
          refreshOrg: async () => {
            const v = await verify();
            const c = v.policyChange;
            const ok = c ? (o.org = verifyOrgSigchain(await orgLinks(o), { orgId: o.orgId, pin: v.pin, acceptPolicyChange: { chainGen: c.chainGen, seq: c.seq, hash: c.hash } })) : v;
            return { ...ok, firstContact: false } as never;
          },
          minHead: { chainGen: 1, seq: o.org!.state.seq },
          legacy: { signer: o.anaMaster, kt: false },
          batchSize: 100,
          concurrency: 8,
        });
        const ms = now() - t0;
        const c = cpu();
        const rows = (await rowsWritten(o.shard)) - r0;
        if (st.state !== "done") throw new Error(`${direction}: ${JSON.stringify(st)}`);
        out[`${mode} ${direction} (client)`] = { docs: MIG_DOCS, changed: (st as { changed?: number }).changed, docsPerSec: Math.round(MIG_DOCS / (ms / 1000)), ms: Math.round(ms), clientCpuMsPerBatch: Math.round(c.clientCpuMs / Math.ceil(MIG_DOCS / 100)), serverCpuMsPerBatch: Math.round(c.serverCpuMs / Math.ceil(MIG_DOCS / 100)), rowsWritten: rows, rowsWrittenPerDoc: +(rows / MIG_DOCS).toFixed(2), machine: machine() };
        say(`m ${direction} client-side [${mode}]:`, out[`${mode} ${direction} (client)`]);
      }
    }
  }
  return out;
}
async function orgLinks(o: Org): Promise<SignedLink[]> {
  const page = (await run("mig:orgLinks", {}, o.shard)) as { links: SignedLink[] } | null;
  return page?.links ?? [];
}

// ------------------------------------------------------------------ main

mkdirSync(EVIDENCE, { recursive: true });
const evFile = join(EVIDENCE, "e2ee.json");
// A run of a subset (`ONLY`) replaces only the sections it measured; `meta.sections` says when each was measured.
const ev: Record<string, unknown> = existsSync(evFile) ? (JSON.parse(readFileSync(evFile, "utf8")) as Record<string, unknown>) : {};
const prevMeta = (ev.meta ?? {}) as { lastRun?: string; only?: string[]; sections?: Record<string, string> };
const SECTIONS: Record<string, string> = { w: "writes", r: "reads", f: "first", c: "fanout", x: "files", s: "sharing", q: "search", m: "migration" };
let app: Awaited<ReturnType<typeof startApp>> | null = null;
let exitCode = 0;
try {
  app = await startApp();
  BASE = app.url;
  MANIFEST = app.manifest;
  const lastRun = new Date().toISOString();
  const sections: Record<string, string> = { ...Object.fromEntries((prevMeta.only ?? []).map((k) => [SECTIONS[k] ?? k, prevMeta.lastRun ?? ""])), ...prevMeta.sections };
  ev.meta = { lastRun, runtime: `bun ${Bun.version}`, machine: machine(), cpu: cpus()[0]?.model, durationMs: DUR, only: ONLY, sections };
  say("meta:", ev.meta);
  // A section's time moves only once its measurement succeeded and its result is in `ev` (a failure, or a section
  // never reached after one, keeps the time of the results the file still holds).
  const measure = async (k: string, f: () => Promise<unknown>) => {
    if (!ONLY.includes(k)) return;
    const name = SECTIONS[k] ?? k;
    ev[name] = await f();
    sections[name] = lastRun;
  };
  await measure("w", writes);
  await measure("r", reads);
  await measure("f", firstResult);
  await measure("c", fanout);
  await measure("x", r2Files);
  await measure("s", sharing);
  await measure("q", search);
  await measure("m", migration);
} catch (e) {
  exitCode = 1;
  say("FAILED:", String((e as Error)?.stack ?? e));
} finally {
  writeFileSync(evFile, JSON.stringify(ev, null, 2));
  appendFileSync(join(EVIDENCE, "e2ee.txt"), `\n--- run ${ONLY.join(",")} ---\n` + logLines.join("\n") + "\n");
  await app?.stop();
  process.exit(exitCode);
}
