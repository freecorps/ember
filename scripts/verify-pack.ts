// Packs every publishable package exactly as `release.ts publish` would, installs the tarballs into a throwaway
// project outside the repo and checks what a user gets from npm:
//
//   - tarball contents: dist/ JS + .d.ts for every export, LICENSE/README, no sources or tests; the CLI ships bin/
//     and the prebuilt dashboard;
//   - `ember --help`, `ember init`, `ember codegen` on plain Node (no flags), then `tsc --noEmit` on the sample app;
//     without TypeScript, `--help` still works and `codegen` names the package;
//   - consumer code importing server/client/react (bundler resolution) and values/server/client (nodenext) type-checks,
//     with a deliberate type error that must fail (so the types are real, not `any`);
//   - Node-safe packages import at runtime; the CLI builds the dashboard from its prebuilt copy;
//   - `ember dev` bundles the published runtime into a Worker, serves it, and a mutation + query round-trip works.
//
//   bun scripts/verify-pack.ts [--no-build] [--keep] [--node /path/to/node] [--npm-cache /path/to/cache] [--skip-dev]
//
// Temp dirs (project, tarballs, npm cache unless --npm-cache / EMBER_VERIFY_PACK_NPM_CACHE is set) are removed at the end unless --keep.

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";
import { pack, stage } from "./release.ts";

const args = process.argv.slice(2);
const flag = (f: string) => args.includes(f);
const flagValue = (f: string) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : undefined;
};
const NODE = flagValue("--node") ?? "node";

const tmp = mkdtempSync(join(tmpdir(), "ember-verify-"));
const app = join(tmp, "app");
const cache = flagValue("--npm-cache") ?? process.env.EMBER_VERIFY_PACK_NPM_CACHE ?? join(tmp, "npm-cache");
mkdirSync(cache, { recursive: true });
// Plain Node: no inherited flags or loaders from the caller.
const env = { ...process.env, NODE_OPTIONS: "", npm_config_cache: cache, npm_config_update_notifier: "false" };
let failures = 0;

function step(name: string, fn: () => void | Promise<void>) {
  return Promise.resolve()
    .then(fn)
    .then(
      () => console.log(`  ok    ${name}`),
      (e) => {
        failures++;
        console.log(`  FAIL  ${name}\n${String((e as Error)?.message ?? e).replace(/^/gm, "        ")}`);
      },
    );
}

function run(cmd: string, argv: string[], cwd = app, expectFail = false): string {
  const r = spawnSync(cmd, argv, { cwd, env, encoding: "utf8" });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  if (expectFail ? r.status === 0 : r.status !== 0) throw new Error(`${cmd} ${argv.join(" ")} → exit ${r.status}\n${out.slice(-4000)}`);
  return out;
}

function runAsync(cmd: string, argv: string[], cwd = app, expectFail = false): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, argv, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("error", reject);
    child.on("close", (code) => {
      if (expectFail ? code === 0 : code !== 0) reject(new Error(`${cmd} ${argv.join(" ")} → exit ${code}\n${out.slice(-4000)}`));
      else resolvePromise(out);
    });
  });
}

// Through the bin link npm created (proves the package.json "bin" entry survives packing).
const EMBER_BIN = () => join(app, "node_modules/.bin/ember");
const ember = (...a: string[]) => run(NODE, [EMBER_BIN(), ...a]);
const tscAsync = (project: string, expectFail = false) => runAsync(NODE, [join(app, "node_modules/typescript/bin/tsc"), "--noEmit", "-p", project], app, expectFail);

async function runPool(tasks: Array<() => Promise<void>>, concurrency = Math.min(4, Math.max(2, availableParallelism()))) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
      while (i < tasks.length) {
        const fn = tasks[i++]!;
        await fn();
      }
    }),
  );
}

const CONSUMER = `import { EmberClient } from "@freecorps/ember-client";
import { useSmoothText } from "@freecorps/ember-agent/react";
import { usePresence } from "@freecorps/ember-presence/react";
import { useFlag } from "@freecorps/ember-flags/react";
import { connect, embedPage, type DashboardBridge } from "@freecorps/ember-dashboard-sdk";
import { EmberProvider, useMutation, useQuery } from "@freecorps/ember-react";
import { EmberAuthProvider } from "@freecorps/ember-auth/react";
import { register as registerAuth, type BetterAuthTestApi } from "@freecorps/ember-auth/test";
import { emberAuthReactStart, keepTokenPrivate } from "@freecorps/ember-auth/react-start";
import { ConvexProviderWithAuth, ConvexReactClient, useQuery as useConvexQuery, usePaginatedQuery } from "@freecorps/ember-convex-compat/react";
import { ConvexHttpClient } from "@freecorps/ember-convex-compat/browser";
import { ConvexQueryClient, convexQuery } from "@freecorps/ember-convex-compat/react-query";
import type { FunctionArgs, FunctionReturnType } from "@freecorps/ember-convex-compat/server";
import { ConvexError } from "@freecorps/ember-convex-compat/values";
import { ConvexBetterAuthProvider, type AuthClient } from "@freecorps/ember-convex-compat/better-auth/react";
import { convexBetterAuthReactStart } from "@freecorps/ember-convex-compat/better-auth/react-start";
import { convexClient } from "@freecorps/ember-convex-compat/better-auth/client/plugins";
import { defineSchema, defineTable, v } from "@freecorps/ember-server";
import { api } from "../ember/_generated/api";

export const schema = defineSchema({ tables: { notes: defineTable({ text: v.string() }) } });

export function useGeneral(): number | undefined {
  const send = useMutation(api.messages.send);
  void send;
  return useQuery(api.messages.count, { channel: "general" });
}
export const provider: typeof EmberProvider = EmberProvider;
export type Client = EmberClient;
export const smooth = (t: string): [string, { isStreaming: boolean }] => useSmoothText(t);
export const online = (): readonly { user: string | null; state: { name: string } | undefined }[] => usePresence<{ name: string }>("room:1").members;
export const fresh = (): boolean => useFlag("newCheckout", false);
export const embedded = (): Promise<number> => { const dash: DashboardBridge = connect(); return dash.query<number>("lib:count", {}); };
export const useGeneralAsOnConvex = (): FunctionReturnType<typeof api.messages.count> | undefined => useConvexQuery(api.messages.count, { channel: "general" } satisfies FunctionArgs<typeof api.messages.count>);
export const authApi: (t: Parameters<typeof registerAuth>[0]) => BetterAuthTestApi = registerAuth;
export const start = [EmberAuthProvider, emberAuthReactStart, keepTokenPrivate] as const;
export const convexNames = [ConvexProviderWithAuth, ConvexReactClient, usePaginatedQuery, ConvexHttpClient, ConvexQueryClient, convexQuery, ConvexError] as const;
export type ConvexAuthClient = AuthClient;
export const convexAuth = [ConvexBetterAuthProvider, convexBetterAuthReactStart, convexClient] as const;
export const page: string = embedPage({ title: "t", script: "EmberDashboard.connect()" });
`;
const CONSUMER_ERR = `import { useQuery } from "@freecorps/ember-react";
import { api } from "../ember/_generated/api";
export const n: number | undefined = useQuery(api.messages.count, { channel: 1 });
`;
const NODENEXT = `import { v, type Infer } from "@freecorps/ember-values";
import { defineSchema, defineTable } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { EmberClient } from "@freecorps/ember-client";
import { multiTab } from "@freecorps/ember-client/multitab";
import { files, type ClientFiles } from "@freecorps/ember-client/files";
const row = v.object({ a: v.string(), b: v.optional(v.number()) });
export const x: Infer<typeof row> = { a: "s" };
export const s = defineSchema({ tables: { t: defineTable({ a: v.string() }) } });
export type C = EmberClient;
export const make = () => new EmberClient({ url: "https://x.test", multiTab: multiTab({ name: "x" }), files: files(), zframe: true });
export const upload = (f: ClientFiles) => f.upload(new Uint8Array(1), { partAttempts: 3 });
export const d = createNodeSqliteDriver;
import { isE2eeEnvelope, type E2eeEnvelope, type PlainOrEncrypted } from "@freecorps/ember-e2ee/envelope";
import { sealToPublicKey } from "@freecorps/ember-e2ee/seal";
import { openEnvelope } from "@freecorps/ember-e2ee";
export const isEnv = (x: unknown): x is E2eeEnvelope => isE2eeEnvelope(x);
export type Msg = PlainOrEncrypted<{ subject: string; body: string; folder: string }, "subject" | "body">;
export const msg: Msg = { folder: "inbox", _e2ee: undefined as unknown as E2eeEnvelope };
export const sealed = (pk: Uint8Array): Promise<E2eeEnvelope> => sealToPublicKey({ doc: { shard: "s", table: "t", docId: "t_1" }, scope: "org:a", epoch: 0, wkm: "hpke-x25519", publicKey: pk, fields: { a: 1 } });
import { parseRecoveryKey, type VaultSlotRow } from "@freecorps/ember-e2ee/custody";
import { createBackup, type BackupManifest } from "@freecorps/ember-e2ee/backup";
import { pairingChannel } from "@freecorps/ember-e2ee/pairing";
export const rk = (s: string): Uint8Array => parseRecoveryKey(s);
export const slots: VaultSlotRow[] = [];
export const backup = createBackup;
export type M = BackupManifest;
export const pc = pairingChannel;
export const opened = (e: E2eeEnvelope, sk: Uint8Array): Promise<Record<string, unknown>> => openEnvelope({ doc: { shard: "s", table: "t", docId: "t_1" }, envelope: e, key: { wkm: "hpke-x25519", secretKey: sk }, expect: { wkm: "hpke-x25519" } }).then((o) => o.fields);
`;

function tsconfig(extra: Record<string, unknown>, include: string[]) {
  return JSON.stringify({
    compilerOptions: { strict: true, noEmit: true, skipLibCheck: false, target: "ES2022", lib: ["ES2023", "DOM"], types: [], ...extra },
    include,
  });
}

async function devRoundTrip() {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(NODE, [EMBER_BIN(), "dev", "--port", String(port), "--no-persist"], {
    cwd: app,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  try {
    const url = await new Promise<string>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`ember dev did not start in 90s\n${log}`)), 90_000);
      const poll = setInterval(() => {
        const m = /ember dev: (\S+)/.exec(log);
        if (m) {
          clearTimeout(t);
          clearInterval(poll);
          resolve(m[1]!.replace(/\/$/, ""));
        }
      }, 100);
      child.on("exit", (code) => reject(new Error(`ember dev exited (${code})\n${log}`)));
    });
    const call = async (kind: string, fn: string, a: unknown) => {
      const res = await fetch(`${url}/api/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn, args: a, shard: "global:main" }) });
      const body = (await res.json()) as { ok: boolean; value?: unknown; error?: unknown };
      if (!body.ok) throw new Error(`${kind} ${fn}: ${JSON.stringify(body)}\n${log}`);
      return body.value;
    };
    await call("mutation", "messages:send", { channel: "general", author: "verify", body: "hello" });
    const n = await call("query", "messages:count", { channel: "general" });
    if (n !== 1) throw new Error(`messages:count returned ${JSON.stringify(n)}`);
  } finally {
    child.kill("SIGINT");
    await new Promise((r) => setTimeout(r, 500));
    if (child.exitCode === null) child.kill("SIGKILL");
  }
}

try {
  console.log(`verify-pack: ${tmp} (node: ${run(NODE, ["--version"], tmp).trim()})`);
  const staged = await stage({ build: !flag("--no-build") });
  const packed = await pack(staged, join(tmp, "tarballs"));

  console.log("\ntarballs:");
  for (const p of packed) {
    const files = p.info.files.map((f) => f.path);
    console.log(`  ${p.name.padEnd(30)} ${String(p.info.entryCount).padStart(3)} files ${(p.info.size / 1024).toFixed(1).padStart(7)} KiB packed ${(p.info.unpackedSize / 1024).toFixed(1).padStart(7)} KiB unpacked`);
    await step(`${p.name}: contents`, () => {
      const json = JSON.parse(readFileSync(join(p.dir, "package.json"), "utf8"));
      const need = ["package.json", "LICENSE", "README.md"];
      const walk = (e: unknown): string[] => (typeof e === "string" ? [e] : e && typeof e === "object" ? Object.values(e).flatMap(walk) : []);
      for (const t of walk(json.exports)) need.push(t.replace(/^\.\//, ""));
      if (json.bin) need.push(...Object.values(json.bin as Record<string, string>).map((b) => b.replace(/^\.\//, "")));
      if (p.name === "@freecorps/ember-cli") need.push("dist/dashboard/app.js", "dist/dashboard/app.css", "dist/dashboard/worker.js");
      const missing = need.filter((f) => !files.includes(f));
      if (missing.length) throw new Error(`missing: ${missing.join(", ")}`);
      const bad = files.filter((f) => /^(src|test)\//.test(f) || /\.test\.|tsconfig|vitest/.test(f));
      if (bad.length) throw new Error(`unexpected: ${bad.join(", ")}`);
    });
  }

  console.log("\ninstall + checks:");
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "ember-verify-app", private: true, type: "module" }, null, 2));
  const ts = JSON.parse(readFileSync(join(import.meta.dir, "..", "node_modules/typescript/package.json"), "utf8")).version;
  // `/convex` of ember-agent needs its optional peer `ai`: the version its tests run with.
  const ai = JSON.parse(readFileSync(join(import.meta.dir, "..", "packages/agent/package.json"), "utf8")).devDependencies.ai;
  await step("npm install tarballs (+ typescript, react, @types/react, @types/node, ai)", () => {
    run("npm", ["install", "--no-audit", "--no-fund", "--prefer-offline", "--loglevel=error", ...packed.map((p) => p.tarball), `typescript@${ts}`, `ai@${ai}`, "react@19", "@types/react@19", "@types/node@22"]);
  });
  await Promise.all([
    step("ember --help on plain node", async () => {
      const out = await runAsync(NODE, [EMBER_BIN(), "--help"]);
      if (!out.includes("ember <command>")) throw new Error(out);
    }),
    step("npx @freecorps/ember-cli --help (the documented entry point; single bin)", async () => {
      const out = await runAsync("npx", ["--offline", "@freecorps/ember-cli", "--help"]);
      if (!out.includes("ember <command>")) throw new Error(out);
    }),
  ]);
  await step("ember init", () => void ember("init", "--project", "verify-app"));
  await step("ember codegen", () => {
    ember("codegen");
    if (!existsSync(join(app, "ember/_generated/api.d.ts")) && !existsSync(join(app, "ember/_generated/api.ts"))) throw new Error("no ember/_generated/api");
  });
  await step("without TypeScript only the commands that use it fail, and say so", () => {
    const at = join(app, "node_modules/typescript");
    renameSync(at, `${at}-away`);
    try {
      if (!ember("--help").includes("ember <command>")) throw new Error("no usage");
      const out = run(NODE, [EMBER_BIN(), "codegen"], app, true);
      if (!out.includes("Cannot find package 'typescript' imported from")) throw new Error(out);
    } finally {
      renameSync(`${at}-away`, at);
    }
  });
  mkdirSync(join(app, "src"), { recursive: true });
  writeFileSync(join(app, "src/consumer.ts"), CONSUMER);
  writeFileSync(join(app, "src/consumer-error.ts"), CONSUMER_ERR);
  writeFileSync(join(app, "src/nodenext.ts"), NODENEXT);
  const bundler = { module: "ESNext", moduleResolution: "Bundler", jsx: "react-jsx", types: ["react"] };
  writeFileSync(join(app, "tsconfig.bundler.json"), tsconfig(bundler, ["src/consumer.ts"]));
  writeFileSync(join(app, "tsconfig.error.json"), tsconfig(bundler, ["src/consumer-error.ts"]));
  writeFileSync(join(app, "tsconfig.nodenext.json"), tsconfig({ module: "NodeNext", moduleResolution: "NodeNext", types: ["node"] }, ["src/nodenext.ts"]));
  const nodeCheck = (name: string, code: string) => () => step(name, () => runAsync(NODE, ["--input-type=module", "-e", code]).then(() => undefined));
  await runPool([
    ...(!flag("--skip-dev") ? [() => step("ember dev: bundle the published runtime, mutation + query round-trip", devRoundTrip)] : []),
    () => step("tsc --noEmit (sample app, ember/tsconfig.json)", () => tscAsync("ember/tsconfig.json").then(() => undefined)),
    () => step("types: server + client + react + agent/react + presence/react + flags/react + dashboard-sdk + generated api (bundler, skipLibCheck off)", () => tscAsync("tsconfig.bundler.json").then(() => undefined)),
    () =>
      step("types: a wrong arg type is rejected (types are not any)", async () => {
        const out = await tscAsync("tsconfig.error.json", true);
        if (!/TS2322|TS2345|TS2769/.test(out)) throw new Error(`unexpected tsc output:\n${out}`);
      }),
    () => step("types: values + server(/testing) + client + e2ee (NodeNext)", () => tscAsync("tsconfig.nodenext.json").then(() => undefined)),
    nodeCheck(
      "client subpaths on node: /multitab and /files, and the modules the client loads with import()",
      `const mt = await import("@freecorps/ember-client/multitab");
       const f = await import("@freecorps/ember-client/files");
       if (typeof mt.multiTab !== "function" || mt.multiTab().kind !== "ember.multiTab" || typeof f.files !== "function" || typeof f.uploadFile !== "function") throw new Error("missing subpath exports");
       const base = import.meta.resolve("@freecorps/ember-client");
       const lazy = await Promise.all(["./multitab.js", "./files.js", "./plugin-run.js"].map((p) => import(new URL(p, base).href)));
       if (typeof lazy[0].multiTab !== "function" || typeof lazy[1].ClientFiles !== "function" || typeof lazy[2].seal !== "function") throw new Error("the import() targets of client.js are missing");
       const { EmberClient } = await import("@freecorps/ember-client");
       const c = new EmberClient({ url: "http://x.test", WebSocket: null, connectivity: null, files: f.files() });
       if (!(c.files instanceof f.ClientFiles)) throw new Error("option files");
       c.close();`,
    ),
    nodeCheck(
      "runtime imports on node (values, server, server/testing, client, push, rate-limit, workflows, migrations, migrations/convex, email, email/cloudflare, email/schema, agent, agent/convex, workpool, workpool/convex, rate-limit/convex, {workpool,rate-limit,migrations,agent}/test, presence, flags, flags/eval, webhooks, webhooks/verify, xlsx, expo-updates, dashboard-sdk, sentry, sentry/client)",
      `const m = await Promise.all(["@freecorps/ember-values", "@freecorps/ember-server", "@freecorps/ember-server/testing", "@freecorps/ember-client", "@freecorps/ember-push", "@freecorps/ember-rate-limit", "@freecorps/ember-workflows", "@freecorps/ember-email", "@freecorps/ember-email/cloudflare", "@freecorps/ember-email/schema", "@freecorps/ember-migrations"].map((p) => import(p)));
       if (typeof m[1].defineSchema !== "function" || typeof m[0].v?.string !== "function" || typeof m[2].createNodeSqliteDriver !== "function" || typeof m[3].EmberClient !== "function") throw new Error("missing exports");
       if (typeof m[1].defineComponent !== "function" || m[5].rateLimit?.name !== "rateLimit" || m[6].workflows?.name !== "workflows" || m[4].pushComponent?.name !== "push" || m[10].migrations?.name !== "migrations" || typeof m[10].Migrations !== "function") throw new Error("missing component exports");
       if (m[7].email?.name !== "email" || typeof m[7].parseInbound !== "function" || typeof m[8].syncDomain !== "function" || typeof m[8].emailResources !== "function" || typeof m[9].emailSchema !== "object") throw new Error("missing email exports");
       const p = await m[7].parseInbound("From: a@b.test\\r\\nSubject: hi\\r\\n\\r\\nbody"); if (p.text.trim() !== "body") throw new Error("postal-mime did not parse");
       const ag = await import("@freecorps/ember-agent");
       if (ag.agent?.name !== "agent" || typeof ag.Agent !== "function" || typeof ag.workersAi !== "function" || typeof ag.aiSdk !== "function") throw new Error("missing agent exports");
       const ac = await import("@freecorps/ember-agent/convex");
       if (ac.agent?.name !== "agent" || ac.agent === ag.agent || typeof ac.saveMessages !== "function") throw new Error("missing agent/convex exports");
       const acr = await import("@freecorps/ember-agent/convex/react");
       if (typeof acr.useUIMessages !== "function" || typeof acr.optimisticallySendMessage !== "function") throw new Error("missing agent/convex/react exports");
       const mc = await import("@freecorps/ember-migrations/convex");
       if (mc.migrations?.name !== "migrations" || typeof mc.Migrations !== "function" || mc.Migrations === m[10].Migrations) throw new Error("missing migrations/convex exports");
       const wp = await import("@freecorps/ember-workpool");
       if (wp.workpool?.name !== "workpool" || typeof wp.Workpool !== "function") throw new Error("missing workpool exports");
       const wpc = await import("@freecorps/ember-workpool/convex");
       if (typeof wpc.Workpool !== "function" || wpc.Workpool === wp.Workpool) throw new Error("missing workpool/convex exports");
       const rlc = await import("@freecorps/ember-rate-limit/convex");
       if (rlc.rateLimiter?.name !== "rateLimiter" || typeof rlc.RateLimiter !== "function") throw new Error("missing rate-limit/convex exports");
       for (const [pkg, name] of [["workpool", "workpool"], ["rate-limit", "rateLimiter"], ["migrations", "migrations"], ["agent", "agent"]]) {
         const { register, default: all } = await import(\`@freecorps/ember-\${pkg}/test\`);
         const t = { registerComponent: (...a) => a };
         if (JSON.stringify(register(t).slice(0, 1)) !== JSON.stringify([name]) || all.register !== register || register(t, "x")[1] !== all.schema || !all.schema?.manifest) throw new Error("missing " + pkg + "/test exports");
       }
       const pr = await import("@freecorps/ember-presence");
       if (typeof pr.Presence !== "function" || typeof pr.presenceChannel !== "function" || pr.presenceMessage().shape?.kind !== "union") throw new Error("missing presence exports");
       const ff = await import("@freecorps/ember-flags");
       const fe = await import("@freecorps/ember-flags/eval");
       if (ff.flags?.name !== "flags" || typeof ff.FeatureFlags !== "function" || fe.evaluate({ key: "k", type: "boolean", defaultValue: false, enabled: true, rules: [] }) !== true) throw new Error("missing flags exports");
       const wh = await import("@freecorps/ember-webhooks");
       const wv = await import("@freecorps/ember-webhooks/verify");
       if (wh.webhooks?.name !== "webhooks" || typeof wh.Webhooks !== "function") throw new Error("missing webhooks exports");
       // The Standard Webhooks test vector, through the published /verify entry (WebCrypto on Node).
       const sig = await wv.signWebhook("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}');
       if (sig !== "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=") throw new Error("webhook signature vector: " + sig);
       const xl = await import("@freecorps/ember-xlsx");
       const none = await xl.readXlsx(new Uint8Array(30))[Symbol.asyncIterator]().next().catch((e) => e);
       if (!xl.xlsxErrors.XlsxInvalid.is(none) || typeof xl.xlsxRow.validate !== "function") throw new Error("missing xlsx exports");
       const eu = await import("@freecorps/ember-expo-updates");
       if (eu.expoUpdates?.name !== "expoUpdates" || typeof eu.renderResponse !== "function" || typeof eu.resolvePlan !== "function") throw new Error("missing expo-updates exports");
       const ds = await import("@freecorps/ember-dashboard-sdk");
       if (typeof ds.connect !== "function" || typeof ds.EMBED_SDK_SCRIPT !== "string" || !ds.embedPage({ title: "t", script: "1" }).includes(ds.EMBED_SDK_SCRIPT)) throw new Error("missing dashboard-sdk exports");
       if (!m[7].email.http?.routes?.some((r) => r.path === "/dashboard/preview")) throw new Error("the email component lost its preview route");
       const se = await import("@freecorps/ember-sentry");
       const sc = await import("@freecorps/ember-sentry/client");
       if (se.sentry?.name !== "sentry" || typeof se.parseEnvelope !== "function" || typeof se.symbolicate !== "function" || typeof se.sentryErrorReporter !== "function" || typeof sc.init !== "function" || typeof sc.captureException !== "function") throw new Error("missing sentry exports");
       const env = se.parseEnvelope(se.serializeEnvelope({ event_id: "a" }, [{ header: { type: "event" }, payload: { message: "m" } }]));
       if (env.items.length !== 1 || env.items[0].header.type !== "event") throw new Error("sentry envelope round trip");`,
    ),
    nodeCheck(
      "auth/test on node: convexTest over the auth database, with ember-runtime/auth-replicas",
      `const { convexTest } = await import("@freecorps/ember-testing/convex-test");
       const { register } = await import("@freecorps/ember-auth/test");
       const { defineAuth } = await import("@freecorps/ember-auth");
       const { defineSchema } = await import("@freecorps/ember-server");
       const t = convexTest(defineSchema({ tables: {} }), { "../ember/_generated/api.js": {}, "../ember/auth.config.js": { default: defineAuth({ emailAndPassword: { enabled: true } }) } });
       const { adapter } = register(t);
       const user = await t.mutation(adapter.create, { input: { model: "user", data: { name: "Ana", email: "ana@x.test", emailVerified: true, createdAt: 1, updatedAt: 1 } } });
       if ((await t.query(adapter.findOne, { model: "user" }))?._id !== user._id || user.createdAt !== 1) throw new Error("missing auth/test exports");
       t.close();`,
    ),
    nodeCheck(
      "convex-compat on node: every entry",
      `const [r, q, b, s, v] = await Promise.all(["react", "react-query", "browser", "server", "values"].map((e) => import("@freecorps/ember-convex-compat/" + e)));
       const [ba, bs, bp] = await Promise.all(["react", "react-start", "client/plugins"].map((e) => import("@freecorps/ember-convex-compat/better-auth/" + e)));
       if (typeof ba.AuthBoundary !== "function" || typeof bs.convexBetterAuthReactStart({ convexUrl: "https://x.test", convexSiteUrl: "https://x.test" }).handler !== "function" || bp.convexClient().id !== "convex") throw new Error("missing convex-compat/better-auth exports");
       if (typeof r.ConvexReactClient !== "function" || typeof r.useQueries !== "function" || typeof q.ConvexQueryClient !== "function" || typeof b.ConvexHttpClient !== "function" || typeof s.getFunctionName !== "function" || !(new v.ConvexError("x") instanceof v.ConvexError)) throw new Error("missing convex-compat exports");`,
    ),
    nodeCheck(
      "analytics + audit on node: components, the analytics client, SQL builders, the audit diff",
      `const an = await import("@freecorps/ember-analytics");
       const cl = await import("@freecorps/ember-analytics/client");
       const au = await import("@freecorps/ember-audit");
       if (an.analytics?.name !== "analytics" || typeof an.Analytics !== "function" || typeof cl.createAnalytics !== "function") throw new Error("missing analytics exports");
       if (!an.funnelSql({ dataset: "d", install: "analytics" }, { steps: ["a", "b"] }).includes("countIf")) throw new Error("funnelSql");
       let refused = false; try { an.funnelSql({ dataset: "d", install: "analytics" }, { steps: ["a", "b' OR 1=1"] }); } catch { refused = true; }
       if (!refused) throw new Error("an adversarial name was not refused");
       if (au.audit?.name !== "audit" || typeof au.Audit !== "function" || typeof au.auditTriggers !== "function") throw new Error("missing audit exports");
       if (JSON.stringify(au.auditDiff({ a: 1, p: "x" }, { a: 2, p: "y" }, { redact: ["p"] }).diff) !== '{"a":{"from":1,"to":2},"p":{"from":"[redacted]","to":"[redacted]"}}') throw new Error("auditDiff");
       const gz = await au.gzipNdjson([{ n: 1n }]); if ((await au.gunzipNdjson(gz))[0].n !== 1n) throw new Error("NDJSON round trip");`,
    ),
    nodeCheck(
      "e2ee on node: /envelope alone, /seal (X-Wing, public key only) opened by the root, wk bound to the payload, /crypto",
      `const env = await import("@freecorps/ember-e2ee/envelope");
       const seal = await import("@freecorps/ember-e2ee/seal");
       const e2ee = await import("@freecorps/ember-e2ee");
       const c = await import("@freecorps/ember-e2ee/crypto");
       const kp = c.generateHpkeKeyPair(c.HPKE_PQ_HYBRID);
       const doc = { shard: "org:a", table: "messages", docId: "msg_1" };
       const sealed = await seal.sealToPublicKey({ doc, scope: "mailbox:m", epoch: 0, wkm: "hpke-x25519-mlkem768", publicKey: kp.publicKey, fields: { body: "hi" } });
       if (!env.isE2eeEnvelope(sealed) || sealed.wk.length !== 1168) throw new Error("not an envelope");
       const key = { wkm: "hpke-x25519-mlkem768", secretKey: kp.secretKey };
       const out = await e2ee.openEnvelope({ doc, envelope: sealed, key, expect: { wkm: "hpke-x25519-mlkem768" } });
       if (out.fields.body !== "hi" || out.source !== "wk" || out.wkm !== "hpke-x25519-mlkem768" || sealed.kc.length !== 32) throw new Error("did not open");
       const scopeKey = c.randomBytes(32);
       const a = await e2ee.sealEnvelope({ doc, scope: "org:a", epoch: 0, key: { wkm: "scope-aes-gcm", scopeKey }, fields: { body: "a" } });
       const b = await e2ee.sealEnvelope({ doc, scope: "org:a", epoch: 0, key: { wkm: "scope-aes-gcm", scopeKey }, fields: { body: "b" } });
       let bound = false; try { await e2ee.openEnvelope({ doc, envelope: { ...a, iv: b.iv, ct: b.ct, kc: b.kc }, key: { wkm: "scope-aes-gcm", scopeKey } }); } catch (e) { bound = e.code === "E2eeDecryptFailed" && e.data.stage === "wk"; }
       if (!bound) throw new Error("wk does not authenticate the payload");
       let refused = false; try { await e2ee.openEnvelope({ doc: { ...doc, docId: "msg_2" }, envelope: sealed, key, expect: { wkm: "hpke-x25519-mlkem768" } }); } catch (e) { refused = e.code === "E2eeDecryptFailed"; }
       if (!refused) throw new Error("an envelope moved to another document opened");
       let downgrade = false; try { await e2ee.openEnvelope({ doc, envelope: sealed, key }); } catch (e) { downgrade = e.code === "E2eeInvalidEnvelope"; }
       if (!downgrade) throw new Error("an hpke envelope opened without expect.wkm");
       if ("fail" in e2ee || "guard" in e2ee || "assertCanonicalFiles" in e2ee || "assertCanonicalFiles" in c) throw new Error("internal helpers are exported");
       const s = c.generateSigningKeyPair("pq-hybrid"); const m = new TextEncoder().encode("m");
       if (!c.verify("pq-hybrid", s.publicKey, "ctx", m, c.sign("pq-hybrid", s.secretKey, "ctx", m))) throw new Error("hybrid signature");`,
    ),
    nodeCheck(
      "e2ee PR 4 on node: /custody (recovery key, account, vault), /custody/worker, /pairing, /backup round trip, /rn",
      `const cu = await import("@freecorps/ember-e2ee/custody");
       const w = await import("@freecorps/ember-e2ee/custody/worker");
       const pa = await import("@freecorps/ember-e2ee/pairing");
       const bk = await import("@freecorps/ember-e2ee/backup");
       const rn = await import("@freecorps/ember-e2ee/rn");
       const c = await import("@freecorps/ember-e2ee/crypto");
       if (typeof w.serveScryptWorker !== "function" || typeof pa.startPairing !== "function" || typeof pa.pairingChannel().authorize !== "function" || typeof rn.secureStoreLocalSlot !== "function") throw new Error("missing PR 4 exports");
       const k = cu.generateRecoveryKey();
       if (c.hex(cu.parseRecoveryKey(cu.recoveryKeyToWords(k).join(" "))) !== c.hex(k) || c.hex(cu.parseRecoveryKey(cu.createRecoveryKit({ userId: "u", recoveryKey: k, createdAt: 1 }).qr)) !== c.hex(k)) throw new Error("recovery key round trip");
       const a = await cu.setupEncryptedAccount({ userId: "u", now: 1 });
       const umk = await cu.openVaultSlot({ userId: "u", row: a.slots[0], unlock: { recoveryKey: a.recoveryKey } });
       if (c.hex(umk) !== c.hex(a.umk)) throw new Error("vault round trip");
       const out = []; const s = c.generateSigningKeyPair("classic");
       const bw = await bk.createBackup({ sink: (b) => void out.push(b), key: { recoveryKey: k }, signer: s, userId: "u", schemaVersion: "1", now: 1 });
       await bw.addRows("t", [{ id: "t_1", fields: { a: 1 } }]); await bw.finish();
       const sink = bk.memoryBackupSink();
       await bk.restoreBackup({ source: () => out, key: { recoveryKey: k }, trust: { keys: [{ suite: "classic", publicKey: s.publicKey }] }, sink });
       if (sink.rows.get("t")?.[0]?.fields.a !== 1) throw new Error("backup round trip");
       if ("sealSlot" in cu || "commitSeal" in bk || "fail" in pa) throw new Error("internal helpers are exported");`,
    ),
    nodeCheck(
      "e2ee PR 5 on node: /client (plugin, legacy_import proofs), /multitab",
      `const cl = await import("@freecorps/ember-e2ee/client");
       const mt = await import("@freecorps/ember-e2ee/multitab");
       const c = await import("@freecorps/ember-e2ee/crypto");
       if (typeof mt.e2eeMultiTab !== "function") throw new Error("missing /multitab");
       const pairs = [1, 2, 3].map((i) => ({ docId: "d_" + i, digest: c.randomBytes(32) }));
       const t = cl.legacyImportTree(pairs);
       const other = { docId: "d_9", digest: c.randomBytes(32) };
       if (cl.checkLegacyImport(t.root, pairs[1], cl.legacyImportProof(t, pairs[1])) !== "included" || cl.checkLegacyImport(t.root, other, cl.legacyImportProof(t, other)) !== "absent") throw new Error("legacy_import proofs");
       const e = cl.e2eeClient({ manifest: { tables: { m: { prefix: "m", mode: "required", scope: "org", fields: ["a"], wkms: ["scope-aes-gcm"] } }, functions: { "m:put": { table: "m", fields: ["a"], id: "id" } } } });
       if (!e.locked || e.decode([{ _id: "x_1", a: 1 }], { kind: "query", fn: "q", shard: "s" })[0].a !== 1) throw new Error("plaintext pass-through");
       let refused = false;
       try { e.seal({ a: 1 }, { kind: "mutation", fn: "m:put", shard: "s" }); } catch (x) { refused = x.code === "E2eeLocked"; }
       if (!refused) throw new Error("locked seal not refused");
       if ("cacheKey" in cl || "locked" in cl) throw new Error("internal helpers are exported");`,
    ),
    nodeCheck(
      "e2ee PR 8 on node: /files round trip and range, email/agent/presence /e2ee, push /sender, audit + webhooks + sentry redaction",
      `const f = await import("@freecorps/ember-e2ee/files");
       const plain = new Uint8Array(3000).map((_, i) => i & 255);
       const s = await f.sealFileBytes(plain, { chunkSize: 1024 });
       const ref = f.fileRef(s.file, { storageId: "_storage_1", sha256: s.sha256 });
       const back = await f.openFileBytes(s.sealed, ref);
       const mid = await f.readFileRange(ref, 1000, 1100, async (a, b) => s.sealed.slice(a, b));
       if (back.length !== 3000 || back[2999] !== plain[2999] || mid[0] !== plain[1000] || mid.length !== 100) throw new Error("files round trip");
       const em = await import("@freecorps/ember-email/e2ee");
       const ag = await import("@freecorps/ember-agent/e2ee");
       const pr = await import("@freecorps/ember-presence/e2ee");
       const ps = await import("@freecorps/ember-push/sender");
       if (typeof em.zeroAccessInbound !== "function" || typeof ag.zeroAccessHistory !== "function" || typeof pr.encryptedChannels !== "function" || ps.wakeUpScope(ps.wakeUpMessage({ scope: "s:1" }).data) !== "s:1") throw new Error("missing PR 8 exports");
       const au = await import("@freecorps/ember-audit");
       const env = { __e2ee: 1, alg: "aes-256-gcm", scope: "org:a", epoch: 1, wk: new Uint8Array(80), wkm: "scope-aes-gcm", iv: new Uint8Array(12), ct: new Uint8Array(16), kc: new Uint8Array(32) };
       if (au.auditDiff(null, { _e2ee: env }).diff._e2ee.to.__e2ee !== 1) throw new Error("audit summary");
       const wh = await import("@freecorps/ember-webhooks");
       if (wh.e2eeWebhookPayload({ d: env }).d.encrypted !== true) throw new Error("webhooks contract");
       const se = await import("@freecorps/ember-sentry");
       if (se.scrubE2ee({ extra: { _e2ee: env } }).extra._e2ee !== "[e2ee]") throw new Error("sentry scrub");
       if ("FileCipher" in f || "checkRef" in f) throw new Error("internal helpers are exported");`,
    ),
    nodeCheck(
      "e2ee PR 6 on node: /search (FTS5 over node:sqlite, snippet, encrypted persistence), /search/worker, /offline, /blind-index",
      `const { DatabaseSync } = await import("node:sqlite");
       const se = await import("@freecorps/ember-e2ee/search");
       const sw = await import("@freecorps/ember-e2ee/search/worker");
       const of = await import("@freecorps/ember-e2ee/offline");
       const bi = await import("@freecorps/ember-e2ee/blind-index");
       if (typeof sw.serveMemoryFts !== "function" || typeof of.e2eeOfflineStorage !== "function" || typeof bi.blindIndexValues !== "function") throw new Error("missing PR 6 exports");
       const db = new DatabaseSync(":memory:");
       const sql = { run: (q, p) => void db.prepare(q).run(...(p ?? [])), all: (q, p) => db.prepare(q).all(...(p ?? [])) };
       const fts = new se.MemoryFts(sql);
       fts.define({ name: "docs" });
       const r = fts.apply("docs", fts.generation, [{ op: "put", id: "d1", version: 1, digest: "a", text: "a fatura de outubro", doc: { _id: "d1" }, encrypted: true }]);
       const q = se.compileQuery("fatura");
       if (r.applied !== 1 || fts.search("docs", q.match).length !== 1) throw new Error("local FTS5");
       if (se.snippet("a fatura de outubro", q).parts.find((p) => p.match)?.text !== "fatura") throw new Error("snippet");
       fts.purge();
       if (fts.search("docs", q.match).length !== 0) throw new Error("purge");
       const blobs = se.memoryBlobStore();
       const key = new Uint8Array(32).fill(7);
       const image = new Uint8Array(5000).fill(9);
       await se.persistentEncryptedIndex({ blobs, key, name: "x", pageSize: 1024 }).save(image);
       const back = await se.persistentEncryptedIndex({ blobs, key, name: "x", pageSize: 1024 }).load();
       if (!back || back.length !== 5000 || back[4999] !== 9) throw new Error("encrypted persistence");
       if ("fail" in se || "requiredByPrefix" in of || "indexUnder" in bi) throw new Error("internal helpers are exported");`,
    ),
    nodeCheck(
      "auth/session-lookup on node: the origin's side of L14 imports alone and checks Ember's signature",
      `const { signSessionLookup, verifySessionLookupRequest } = await import("@freecorps/ember-auth/session-lookup");
       const body = JSON.stringify({ sid: "s1", sub: "u1" });
       const req = (secret) => signSessionLookup(body, secret).then((h) => new Request("https://o.test/s", { method: "POST", headers: { "x-ember-signature": h }, body }));
       const ok = await verifySessionLookupRequest(await req("k"), "k");
       if (!ok.ok || ok.sid !== "s1" || ok.sub !== "u1") throw new Error("did not verify");
       if ((await verifySessionLookupRequest(await req("other"), "k")).ok) throw new Error("wrong secret accepted");`,
    ),
    nodeCheck(
      "push E2E across packages: ember-push seals (WebCrypto), ember-expo-push opens (noble); config plugin loads",
      `import { createRequire } from "node:module";
       const push = await import("@freecorps/ember-push");
       const device = await import("@freecorps/ember-expo-push");
       const key = device.generatePushKeyPair((n) => crypto.getRandomValues(new Uint8Array(n)));
       const env = await push.sealPushContent(device.toBase64url(key.publicKey), { title: "t", body: "b" });
       if (device.openPushEnvelope(env, [key]).body !== "b") throw new Error("did not open");
       const plugin = createRequire(process.cwd() + "/")("@freecorps/ember-expo-push/app.plugin.cjs");
       if (typeof plugin !== "function" || plugin.resolveApsEnvironment({}, { EAS_BUILD: "1" }) !== "production") throw new Error("bad config plugin");
       // What eas-cli's bundled resolver asks Node for: app.plugin.js, through exports.
       const js = createRequire(process.cwd() + "/")("@freecorps/ember-expo-push/app.plugin.js");
       if ((js.default ?? js) !== plugin) throw new Error("app.plugin.js is not the config plugin");`,
    ),
    nodeCheck(
      "the prebuilt dashboard needs no package: its Worker runs from a folder without node_modules (npm, pnpm and bun lay them out differently)",
      `const { cpSync, mkdtempSync, readFileSync, rmSync } = await import("node:fs");
       const { join } = await import("node:path");
       const { build } = await import("esbuild");
       const dir = mkdtempSync(join((await import("node:os")).tmpdir(), "ember-dashboard-"));
       try {
         cpSync("node_modules/@freecorps/ember-cli/dist/dashboard", dir, { recursive: true });
         for (const f of ["app.js", "worker.js"]) {
           // Everything that it asks for is marked external, so that each name is listed.
           const { metafile } = await build({ entryPoints: [join(dir, f)], bundle: true, write: false, metafile: true, format: "esm", packages: "external", logLevel: "silent" });
           const names = Object.values(metafile.outputs).flatMap((o) => o.imports.map((i) => i.path));
           if (names.length) throw new Error(f + " imports " + names.join(", "));
         }
         const { createDashboard } = await import("file://" + join(dir, "worker.js"));
         const res = await createDashboard({ html: "<p>dash</p>", js: "", css: "" }).fetch(new Request("https://dash.example/app.css"), {});
         if (!(res instanceof Response)) throw new Error("the Worker gave no answer");
         if (!readFileSync(join(dir, "worker.js"), "utf8").includes("not an answer of")) throw new Error("the Worker lost the check of redirects (ember-values)");
       } finally {
         rmSync(dir, { recursive: true, force: true });
       }`,
    ),
    nodeCheck(
      "dashboard builds from the prebuilt copy in the CLI package",
      `const m = await import("@freecorps/ember-cli"); const b = await m.buildDashboard(); if (b.bytes < 50000 || b.assets.js < 50000) throw new Error("bad dashboard build " + JSON.stringify(b.assets));`,
    ),
  ]);
} finally {
  if (flag("--keep")) console.log(`\nkept ${tmp}`);
  else rmSync(tmp, { recursive: true, force: true });
}

console.log(failures ? `\nverify-pack: ${failures} check(s) failed` : "\nverify-pack: all checks passed");
process.exit(failures ? 1 : 0);
