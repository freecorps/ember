// R-r1 (#220; docs/design/replicated-snapshots.md D-r8, §9, §15 C4, §16 "Remote"; write-up in
// docs/spikes/remote/replicated-rr1.md, raw numbers in docs/spikes/remote/evidence/replicated-rr1.json): does the
// Cache API work inside Durable Objects, and how many R2 GETs per colo do head reads cost.
//
//   bun docs/spikes/remote/scripts/replicated-rr1.ts preflight          read-only: the account, the zone, the DNS
//                                                                        listing, Custom Domains, routes, totals
//   bun docs/spikes/remote/scripts/replicated-rr1.ts run                the remote run (heavy lock, then teardown)
//   bun docs/spikes/remote/scripts/replicated-rr1.ts teardown           tears down the run in the state file
//   bun docs/spikes/remote/scripts/replicated-rr1.ts analytics          R2 and DO analytics of the last run
//   bun docs/spikes/remote/scripts/replicated-rr1.ts --fake [opts]      the whole run on Miniflare, no account call
//     --inject=error@<point> | sigint@<point>   points: deployed, attached, probes, c4, isolates
//     --budget-do=<n>                            a smaller DO-request budget (the budget stop)
//     --leave-dns                                the fake Custom Domain leaves its DNS record behind on detach
//   run options (also with --fake):
//     --expires-up   the Cache API entry's Expires rounded up to the next second, the reader rejecting an entry by
//                    its exact read time (the variant run; without it, Expires is truncated as `toUTCString` does)
//     --only=c4      skip the isolates step
//     --fixed-host   slice 2's cache key instead (#362): every head under https://ember-replicas.invalid/<scope>/head
//                    and objects under the same host by key, <scope> a random 64-hex id per app; per host, probes
//                    (put/match in a DO, same colo vs other colos, two scopes kept apart, an object key, the other
//                    host) and ROUNDS staggered rounds with Expires rounded up. No burst, memo-only or isolates step.
//     --tag=<name>   evidence as replicated-rr1-<name>.json and -log.txt
//
// What `run` does (only resources named ember-bench-rr1-<run>, <run> drawn at random per process):
//   1. preflight  the account, the zone, the zone's DNS listing (counts and a digest only) and Custom Domains; refuses unless
//                 ember-bench-rr1-<run>.freecorps.com.br has no DNS record, no Custom Domain and no matching route;
//                 account totals.
//   2. deploy     an R2 bucket, the bench Worker (workers/rr1.js: Durable Object `Target`, never writes storage),
//                 workers.dev, then the Custom Domain (D-66), which must add exactly one DNS record, of our name.
//   3. probes     per host: `caches.default` put/match from a DO, across requests, across DO instances, and between
//                 a DO and the Worker entry.
//   4. c4         per host, 100 targets (DOs) read a fresh head within headTtl (3 s), ROUNDS staggered (the fill,
//                 then one read every SPACING_MS) and ROUNDS as one burst; plus memo-only rounds on the custom
//                 domain and an expiry check (a read after headTtl must go back to R2).
//   5. isolates   1,000 DOs pinged, left idle IDLE_MS, then all read a fresh head at once with the cache off (the
//                 memo-only fallback): distinct isolates and R2 GETs.
//   6. teardown   (in `finally`, also on a budget stop, an error, SIGINT or SIGTERM) objects wiped, the Custom Domain
//                 detached, its DNS record verified gone (deleted only if it is exactly ours and appeared after the
//                 attach), the Worker and the bucket deleted, then everything verified by listing: account totals
//                 and the zone's DNS listing before and after.
//   7. analytics  after the teardown, R2's own GetObject counts per object and DO requests per colo (GraphQL),
//                 waited for until two readings a minute apart agree.
// Credentials: DNS through the `cf` CLI's own login; the Worker, Custom Domain, R2 and GraphQL through the CLI's
// `resolveToken` (CLOUDFLARE_API_TOKEN, else the wrangler login), as the earlier remote spikes. Nothing secret is
// printed; account, zone and resource ids, the workers.dev subdomain and the bench token are redacted from the output.
// Exit: 0 ok, 1 failure or incomplete teardown, 3 budget stop, 130 aborted.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";

// ------------------------------------------------------------------ parameters and the envelope

const ZONE = "freecorps.com.br";
const TARGETS = 100;
const ROUNDS = 5;
const MEMO_ROUNDS = 2;
const TTL_MS = 3_000;
const SPACING_MS = 20; // 99 reads × 20 ms ≈ 2 s after the fill: inside headTtl
const EXPIRY_READS = 3;

const argv = process.argv.slice(2);
const FAKE = argv.includes("--fake");
const flag = (name: string) => {
  const prefix = `--${name}=`;
  return argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
};
const ISO_TARGETS = Number(process.env.RR1_ISO_TARGETS ?? (FAKE ? 200 : 1_000));
const ISO_CHUNK = 250;
const IDLE_MS = Number(process.env.RR1_IDLE_MS ?? (FAKE ? 2_000 : 180_000));

// The budget: DO requests the driver may issue, R2 PUTs (seeds), Cloudflare API calls, and wall time.
const BUDGET = {
  doRequests: Number(flag("budget-do") ?? 12_000),
  r2Puts: 100,
  apiCalls: 600,
  wallMs: 75 * 60_000,
};
const FIXED_HOST_MODE = process.argv.includes("--fixed-host");
// The envelope is a fixed ceiling, not the budget: `--budget-do` may set a smaller budget than the plan, so the
// budget stop can be exercised (it then fires during the run, exit 3).
const ENVELOPE_DO = 12_000;
const PLANNED_DO = FIXED_HOST_MODE
  ? 2 * (TARGETS + ROUNDS * TARGETS + 80)
  : 2 * (TARGETS + 2 * ROUNDS * TARGETS + EXPIRY_READS + 20 + TARGETS) + 2 * MEMO_ROUNDS * TARGETS + 2 * ISO_TARGETS;
if (TARGETS > 100 || ISO_TARGETS > 1_000 || PLANNED_DO > ENVELOPE_DO || TTL_MS !== 3_000 || (TARGETS - 1) * SPACING_MS > TTL_MS - 700)
  throw new Error("outside the envelope");

// ------------------------------------------------------------------ the account interface (real and fake)

export type DnsRecord = { id: string; name: string; type: string; content?: string; createdOn?: string };
export type Inventory = {
  totals: { workers: number; r2Buckets: number; doNamespaces: number; queues: number; d1: number };
  emberBench: { workers: string[]; r2Buckets: string[]; doNamespaces: string[]; queues: string[]; d1: string[] };
};
export interface Account {
  readonly kind: "cloudflare" | "fake";
  apiCalls(): number;
  secrets(): string[];
  zone(name: string): Promise<{ id: string; name: string }>;
  dnsRecords(zoneId: string): Promise<DnsRecord[]>;
  deleteDnsRecord(zoneId: string, id: string): Promise<void>;
  customDomains(zoneId: string): Promise<{ id: string; hostname: string; service: string }[]>;
  routes(zoneId: string): Promise<{ pattern: string; script?: string | null }[]>;
  attachDomain(host: string, service: string, zoneId: string): Promise<{ id: string }>;
  detachDomain(id: string): Promise<void>;
  createBucket(name: string): Promise<void>;
  bucketKeys(name: string): Promise<string[]>;
  deleteObject(bucket: string, key: string): Promise<void>;
  deleteBucket(name: string): Promise<{ ok: boolean; detail: string }>;
  uploadWorker(name: string, source: string, o: { bucket: string; benchToken: string }): Promise<void>;
  enableWorkersDev(name: string): Promise<string>;
  customUrl(host: string): string;
  workerExists(name: string): Promise<boolean>;
  deleteWorker(name: string): Promise<{ ok: boolean; detail: string }>;
  doNamespaces(script: string): Promise<{ id: string; name: string }[]>;
  inventory(): Promise<Inventory>;
  graphql(query: string, variables: Record<string, unknown>): Promise<any>;
  dispose(): Promise<void>;
}

const assertBench = (name: string) => {
  if (!/^ember-bench-rr1-[a-z0-9]+$/.test(name)) throw new Error(`refusing a resource not named ember-bench-rr1-*: ${name}`);
};

async function realAccount(): Promise<Account> {
  const { CfClient, CloudflareApiError, resolveToken } = await import("../../../../packages/cli/src/deploy/cf.ts");
  let token = resolveToken();
  const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as any;
  const candidates = ((accounts.result ?? []) as { id: string; name: string }[]).filter((a) => /freecorps/i.test(a.name));
  const picked = candidates.length === 1 ? candidates[0] : accounts.result?.length === 1 ? accounts.result[0] : null;
  if (!picked) throw new Error(`refusing to pick a Cloudflare account: ${accounts.result?.length ?? 0} visible, ${candidates.length} named FreeCorps`);
  const accountId = picked.id as string;
  let calls = 0;
  let cf = new CfClient({ accountId, token });
  // The wrangler login's token can expire or be rotated under a run (run 4's teardown got 401 from minute 8): every
  // 401 resolves it again and retries once. Never printed.
  const renew = () => {
    token = resolveToken();
    cf = new CfClient({ accountId, token });
    secrets.push(token);
  };
  type Api = Pick<InstanceType<typeof CfClient>, "request" | "call">;
  const api: Api = {
    async request<T = any>(method: string, path: string, body?: unknown) {
      let r = await cf.request<T>(method, path, body);
      // 401, or 403 with an auth code (run 8: 9109 "Invalid access token" after 25 minutes queued on the lock).
      const authFailed = r.status === 401 || (r.status === 403 && (r.errors as { code?: number }[]).some((e) => e.code === 9109 || e.code === 10000));
      if (authFailed) {
        renew();
        r = await cf.request<T>(method, path, body);
      }
      return r;
    },
    async call<T = any>(method: string, path: string, body?: unknown) {
      const r = await api.request<T>(method, path, body);
      if (!r.success) throw new CloudflareApiError(`${method} ${path}`, r.status, r.errors);
      return r.result as T;
    },
  };
  const client = () => {
    calls++;
    return api;
  };
  const subdomain = ((await client().request<{ subdomain?: string }>("GET", "/workers/subdomain")).result?.subdomain ?? "") as string;
  if (!subdomain) throw new Error("no workers.dev subdomain on the account");
  // DNS goes through the `cf` CLI (its own login, D-66): JSON on stdout with -q, never a token.
  const cfCli = (args: string[]) => {
    calls++;
    return execFileSync(process.env.CF_BIN ?? "cf", args, { stdio: ["ignore", "pipe", "pipe"], timeout: 60_000, maxBuffer: 32 << 20 }).toString();
  };
  return {
    kind: "cloudflare",
    apiCalls: () => calls,
    // The workers.dev subdomain only as part of a workers.dev hostname: it can equal a zone's label.
    secrets: () => [accountId, `${subdomain}.workers.dev`, token],
    async zone(name) {
      const zones = await client().call<Array<{ id: string; name: string }>>("GET", `/zones?name=${encodeURIComponent(name)}&account.id=${accountId}`);
      const z = (zones ?? []).find((x) => x.name === name);
      if (!z) throw new Error(`zone ${name} not found on the account`);
      return { id: z.id, name: z.name };
    },
    async dnsRecords(zoneId) {
      const out: DnsRecord[] = [];
      for (let page = 1; page <= 50; page++) {
        const rows = JSON.parse(cfCli(["dns", "records", "list", "-z", zoneId, "--per-page", "1000", "--page", String(page), "-q"])) as DnsRecord[];
        out.push(...rows.map((r: any) => ({ id: r.id, name: r.name, type: r.type, content: r.content, createdOn: r.created_on })));
        if (rows.length < 1000) return out;
      }
      throw new Error("DNS listing: more than 50 pages");
    },
    async deleteDnsRecord(zoneId, id) {
      cfCli(["dns", "records", "delete", id, "-z", zoneId, "-f", "-q"]);
    },
    async customDomains(zoneId) {
      return (await client().call<Array<{ id: string; hostname: string; service: string }>>("GET", `/workers/domains?zone_id=${zoneId}`)) ?? [];
    },
    async routes(zoneId) {
      return (await client().call<Array<{ pattern: string; script?: string | null }>>("GET", `/zones/${zoneId}/workers/routes`)) ?? [];
    },
    async attachDomain(host, service, zoneId) {
      assertBench(service);
      const r = await client().call<{ id: string }>("PUT", "/workers/domains", { hostname: host, service, zone_id: zoneId, environment: "production" });
      return { id: r.id };
    },
    async detachDomain(id) {
      // Answers 204 with no body on success, which `call` would read as a failure.
      const r = await client().request("DELETE", `/workers/domains/${id}`);
      if (!r.success && r.status !== 204) throw new Error(`DELETE /workers/domains: ${r.status} ${JSON.stringify(r.errors).slice(0, 200)}`);
    },
    async createBucket(name) {
      assertBench(name);
      await client().call("POST", "/r2/buckets", { name });
    },
    async bucketKeys(name) {
      assertBench(name);
      const r = await client().request<any>("GET", `/r2/buckets/${name}/objects?per_page=1000`);
      if (!r.success) throw new Error(`list objects: ${r.status} ${JSON.stringify(r.errors).slice(0, 200)}`);
      return ((Array.isArray(r.result) ? r.result : (r.result?.objects ?? [])) as { key: string }[]).map((o) => o.key);
    },
    async deleteObject(bucket, key) {
      assertBench(bucket);
      await client().call("DELETE", `/r2/buckets/${bucket}/objects/${encodeURIComponent(key)}`);
    },
    async deleteBucket(name) {
      assertBench(name);
      const r = await client().request("DELETE", `/r2/buckets/${name}`);
      return { ok: r.success, detail: r.success ? "deleted" : `${r.status} ${JSON.stringify(r.errors).slice(0, 200)}` };
    },
    async uploadWorker(name, source, o) {
      assertBench(name);
      const meta = {
        main_module: "rr1.js",
        compatibility_date: "2026-10-01",
        bindings: [
          { type: "durable_object_namespace", name: "TARGET", class_name: "Target" },
          { type: "r2_bucket", name: "BUCKET", bucket_name: o.bucket },
          { type: "secret_text", name: "BENCH_TOKEN", text: o.benchToken },
        ],
        exports: { Target: { type: "durable-object", storage: "sqlite" } },
      };
      const fd = new FormData();
      fd.append("metadata", new Blob([JSON.stringify(meta)], { type: "application/json" }));
      fd.append("rr1.js", new Blob([source], { type: "application/javascript+module" }), "rr1.js");
      await client().call("PUT", `/workers/scripts/${name}`, fd);
    },
    async enableWorkersDev(name) {
      assertBench(name);
      await client().call("POST", `/workers/scripts/${name}/subdomain`, { enabled: true, previews_enabled: false });
      return `https://${name}.${subdomain}.workers.dev`;
    },
    customUrl: (host) => `https://${host}`,
    async workerExists(name) {
      // Only a 404 means gone: any other failure must not skip a teardown step.
      const r = await client().request("GET", `/workers/scripts/${name}/settings`);
      if (r.success) return true;
      if (r.status === 404 || (r.errors as any[]).some((e) => e.code === 10007)) return false;
      throw new Error(`GET /workers/scripts/${name}/settings: ${r.status} ${JSON.stringify(r.errors).slice(0, 200)}`);
    },
    async deleteWorker(name) {
      assertBench(name);
      const r = await client().request("DELETE", `/workers/scripts/${name}?force=true`);
      return { ok: r.success, detail: r.success ? "deleted" : `${r.status} ${JSON.stringify(r.errors).slice(0, 200)}` };
    },
    async doNamespaces(script) {
      const ns = await client().call<Array<{ id: string; name: string; script?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000");
      return ns.filter((n) => n.script === script).map(({ id, name }) => ({ id, name }));
    },
    async inventory() {
      const c = client();
      calls += 4;
      const scripts = (await c.call<Array<{ id: string }>>("GET", "/workers/scripts")).map((s) => s.id);
      const queues: string[] = [];
      for (let page = 1; ; page++) {
        calls++;
        const r = await c.request<any[]>("GET", `/queues?per_page=500&page=${page}`);
        queues.push(...(r.result ?? []).map((q: any) => q.queue_name));
        if (page >= ((r as any).resultInfo?.total_pages ?? 1)) break;
      }
      const r2 = ((await c.request<any>("GET", "/r2/buckets?per_page=1000")).result?.buckets ?? []).map((b: any) => b.name as string);
      const d1 = (await c.call<Array<{ name: string }>>("GET", "/d1/database?per_page=100")).map((d) => d.name);
      const ns = await c.call<Array<{ name: string; script?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000");
      const bench = (n: string) => n.startsWith("ember-bench-");
      return {
        totals: { workers: scripts.length, r2Buckets: r2.length, doNamespaces: ns.length, queues: queues.length, d1: d1.length },
        emberBench: {
          workers: scripts.filter(bench),
          r2Buckets: r2.filter(bench),
          doNamespaces: ns.filter((n) => bench(n.script ?? "") || bench(n.name)).map((n) => `${n.script ?? ""}:${n.name}`),
          queues: queues.filter(bench),
          d1: d1.filter(bench),
        },
      };
    },
    async graphql(query, variables) {
      calls++;
      const post = () =>
        fetch("https://api.cloudflare.com/client/v4/graphql", {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ query, variables: { a: accountId, ...variables } }),
        });
      let r = await post();
      if (r.status === 401 || r.status === 403) {
        renew();
        r = await post();
      }
      let j = (await r.json()) as any;
      if (j.errors?.some((e: any) => e.code === 10000 || e.code === 9109 || /authentication|access token/i.test(e.message ?? ""))) {
        renew();
        j = (await (await post()).json()) as any;
      }
      if (j.errors?.length) throw new Error(`graphql: ${JSON.stringify(j.errors).slice(0, 300)}`);
      return j.data.viewer.accounts[0];
    },
    async dispose() {},
  };
}

// ------------------------------------------------------------------ run identity, output, redaction

const RUN = `rr1-${randomBytes(3).toString("hex")}`; // never a shared default: a fresh run id per process
const OUT_DIR = FAKE ? join(import.meta.dir, "../../../../packages/cli/.tmp/rr1-fake") : join(import.meta.dir, "../evidence");
// `run` writes the evidence; `teardown` and `analytics` write their own files and never overwrite it.
const PHASE_SUFFIX = (() => {
  const p = argv.find((a) => !a.startsWith("--"));
  if (p && p !== "run" && p !== "preflight") return `-${p}`;
  const tag = argv.find((a) => a.startsWith("--tag="))?.slice(6);
  if (tag && !/^[a-z0-9-]+$/.test(tag)) throw new Error("--tag: lowercase letters, digits and dashes");
  return tag ? `-${tag}` : "";
})();
const EXPIRES_ROUND = argv.includes("--expires-up") || FIXED_HOST_MODE ? "up" : "truncate";
const ONLY_C4 = argv.includes("--only=c4");
const EV_FILE = join(OUT_DIR, `replicated-rr1${PHASE_SUFFIX}.json`);
const LOG_FILE = join(OUT_DIR, `replicated-rr1${PHASE_SUFFIX}-log.txt`);
const STATE = join(import.meta.dir, `../../../../packages/cli/.tmp/rr1-state${FAKE ? "-fake" : ""}.json`);
let benchToken = randomBytes(24).toString("base64url");

type State = {
  run: string;
  /** Local only (packages/cli/.tmp is ignored): lets a later `teardown` wipe the bucket through the Worker. */
  benchToken?: string;
  worker: string;
  bucket: string;
  host: string;
  zoneId?: string;
  domainId?: string;
  attachAt?: number;
  dnsBefore?: DnsRecord[];
  dnsAppeared?: DnsRecord[];
  namespaces?: { id: string; name: string }[];
  startedAt: number;
  endedAt?: number;
  workerCounts?: Record<string, number>;
};
const loadState = (): State | null => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : null);
const saveState = (s: State) => {
  mkdirSync(join(STATE, ".."), { recursive: true });
  writeFileSync(STATE, JSON.stringify(s, null, 2));
};

let secrets: string[] = [benchToken];
const redact = (s: string) => {
  let out = s;
  for (const x of secrets) if (x && x.length >= 6) out = out.split(x).join("<redacted>");
  return out
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, "<jwt>")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>")
    .replace(/\/Users\/[^\s"']+/g, "<path>")
    .replace(/\b[0-9a-f]{32}(?:[0-9a-f]{8})?\b/g, "<id>"); // DNS record, Custom Domain and other resource ids
};
const logLines: string[] = [];
const say = (...xs: unknown[]) => {
  const line = redact(`[${new Date().toISOString()}] ` + xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  logLines.push(line);
  console.log(line);
};
const ev: Record<string, any> = {};
/** Indented JSON with every flat array and flat object on one line (the per-DO tables stay readable and small). */
function compactJson(v: unknown, indent = ""): string {
  const flat = (x: unknown) => x === null || typeof x !== "object";
  if (flat(v)) return JSON.stringify(v) ?? "null";
  const inner = indent + "  ";
  if (Array.isArray(v)) {
    if (!v.length) return "[]";
    if (v.every(flat)) return `[${v.map((x) => JSON.stringify(x) ?? "null").join(", ")}]`;
    return `[\n${v.map((x) => inner + compactJson(x, inner)).join(",\n")}\n${indent}]`;
  }
  const entries = Object.entries(v as Record<string, unknown>).filter(([, x]) => x !== undefined);
  if (!entries.length) return "{}";
  if (entries.every(([, x]) => flat(x))) return `{ ${entries.map(([k, x]) => `${JSON.stringify(k)}: ${JSON.stringify(x)}`).join(", ")} }`;
  return `{\n${entries.map(([k, x]) => `${inner}${JSON.stringify(k)}: ${compactJson(x, inner)}`).join(",\n")}\n${indent}}`;
}
const flush = () => {
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(EV_FILE, redact(compactJson(ev)) + "\n");
  writeFileSync(LOG_FILE, logLines.join("\n") + "\n");
};

// ------------------------------------------------------------------ abort, budget, injected faults

class BudgetStop extends Error {}
class Aborted extends Error {}
const abort = new AbortController();
let signals = 0;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    signals++;
    if (signals === 1) {
      say(`${sig}: aborting; the teardown runs before exit`);
      abort.abort(new Aborted(sig));
    } else say(`${sig} again: the teardown is running; resources are named in ${STATE} (\`teardown\` resumes it)`);
  });
}
const checkAbort = () => {
  if (abort.signal.aborted) throw abort.signal.reason instanceof Error ? abort.signal.reason : new Aborted("aborted");
};
const sleep = (ms: number) =>
  new Promise<void>((resolve, reject) => {
    checkAbort();
    const t = setTimeout(() => (abort.signal.removeEventListener("abort", onAbort), resolve()), ms);
    const onAbort = () => (clearTimeout(t), reject(abort.signal.reason));
    abort.signal.addEventListener("abort", onAbort, { once: true });
  });

const spent = { doRequests: 0, r2Puts: 0, startedAt: Date.now() };
let acct: Account;
function charge(kind: "doRequests" | "r2Puts", n: number) {
  checkAbort();
  if (spent[kind] + n > BUDGET[kind]) throw new BudgetStop(`budget stop: ${kind} ${spent[kind]} + ${n} > ${BUDGET[kind]}`);
  if (acct.apiCalls() > BUDGET.apiCalls) throw new BudgetStop(`budget stop: ${acct.apiCalls()} API calls > ${BUDGET.apiCalls}`);
  if (Date.now() - spent.startedAt > BUDGET.wallMs) throw new BudgetStop(`budget stop: wall time over ${BUDGET.wallMs / 60_000} min`);
  spent[kind] += n;
}
const inject = flag("inject");
function point(name: string) {
  checkAbort();
  if (!inject) return;
  const [what, at] = inject.split("@");
  if (at !== name) return;
  say(`injected ${what} at ${name}`);
  if (what === "error") throw new Error(`injected error at ${name}`);
  if (what === "sigint") process.kill(process.pid, "SIGINT");
}

// ------------------------------------------------------------------ the heavy lock (remote runs only)

async function heavyLock(): Promise<() => void> {
  const dir = "/tmp/ember-heavy.lock";
  for (;;) {
    try {
      mkdirSync(dir);
      break;
    } catch {
      const pid = Number(existsSync(`${dir}/pid`) ? readFileSync(`${dir}/pid`, "utf8").trim() : "");
      let alive = false;
      if (pid) {
        try {
          process.kill(pid, 0);
          alive = true;
        } catch {}
      }
      // Stale only when its pid is dead; a lock with no pid file is someone else's, never removed: wait for it.
      if (pid && !alive) rmSync(dir, { recursive: true, force: true });
      else {
        say(`heavy lock held${pid ? ` by pid ${pid}` : " (no pid file yet)"}; retrying in 30 s`);
        await sleep(30_000);
      }
    }
  }
  writeFileSync(`${dir}/pid`, String(process.pid));
  say(`heavy lock taken (pid ${process.pid})`);
  const release = () => {
    process.off("exit", release);
    // Only our own lock: its pid file must still name this process.
    try {
      if (readFileSync(`${dir}/pid`, "utf8").trim() === String(process.pid)) rmSync(dir, { recursive: true, force: true });
    } catch {}
  };
  process.on("exit", release);
  return release;
}

// ------------------------------------------------------------------ talking to the bench Worker

let pending: Promise<unknown> | null = null; // a resource creation in flight: the teardown waits for it
async function creating<T>(label: string, fn: () => Promise<T>): Promise<T> {
  checkAbort();
  const p = fn();
  pending = p.catch(() => {});
  try {
    const r = await p;
    say(`created ${label}`);
    return r;
  } finally {
    pending = null;
  }
}

// The custom domain is new: the laptop's resolver may cache its NXDOMAIN from before the record propagated (attempt
// 1 waited 10 minutes on it). Requests to it go through curl with DNS over HTTPS instead of the system resolver; the
// headers come from a 0600 file, so the bench token never shows in a process list.
const HDR_FILE = join(import.meta.dir, "../../../../packages/cli/.tmp/rr1-headers.txt");
// RR1_FORCE_CURL=1 sends every request through curl (the dry run's check of this path against Miniflare).
const viaDoh = (url: string) => process.env.RR1_FORCE_CURL === "1" || (!FAKE && new URL(url).hostname.endsWith(`.${ZONE}`));
// Once the custom domain answers, its address is pinned (`--resolve`): attempt 3 saw DoH answer NXDOMAIN again after
// a first success, so no request after the health check resolves the name at all.
const pinned = new Map<string, string>();
async function httpRequest(url: string, method: "GET" | "POST", body: string | undefined, timeoutMs: number): Promise<{ status: number; text: string }> {
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]);
  const headers = { authorization: `Bearer ${benchToken}`, "content-type": "application/json" };
  if (!viaDoh(url)) {
    const r = await fetch(url, { method, headers, ...(body === undefined ? {} : { body }), signal });
    return { status: r.status, text: await r.text() };
  }
  mkdirSync(join(HDR_FILE, ".."), { recursive: true });
  writeFileSync(HDR_FILE, Object.entries(headers).map(([k, v]) => `${k}: ${v}`).join("\n") + "\n", { mode: 0o600 });
  const { hostname } = new URL(url);
  const ip = pinned.get(hostname);
  const resolve = ip ? ["--resolve", `${hostname}:443:${ip}`] : ["--doh-url", "https://cloudflare-dns.com/dns-query"];
  const args = ["-sS", ...resolve, "-X", method, "-H", `@${HDR_FILE}`, "--max-time", String(Math.ceil(timeoutMs / 1000)), "-w", "\n%{http_code} %{remote_ip}", url];
  if (body !== undefined) args.push("--data-binary", "@-");
  const out = await new Promise<string>((resolve, reject) => {
    const child = execFile("curl", args, { signal, maxBuffer: 64 << 20 }, (err, stdout, stderr) => (err ? reject(new Error(`curl: ${String(stderr).trim() || err.message}`)) : resolve(String(stdout))));
    // A curl that already exited (abort, timeout, error) must not turn the body write into an unhandled EPIPE.
    child.stdin?.on("error", () => {});
    if (body !== undefined) child.stdin?.end(body);
  });
  const nl = out.lastIndexOf("\n");
  const [code, remoteIp] = out.slice(nl + 1).split(" ");
  if (!ip && code === "200" && remoteIp && !process.env.RR1_FORCE_CURL) pinned.set(hostname, remoteIp);
  return { status: Number(code), text: out.slice(0, nl) };
}

async function post(base: string, path: string, body: unknown): Promise<any> {
  const r = await httpRequest(`${base}${path}`, "POST", JSON.stringify(body), 180_000);
  let j: any;
  try {
    j = JSON.parse(r.text);
  } catch {
    j = { raw: r.text.slice(0, 300) };
  }
  if (r.status < 200 || r.status >= 300) throw new Error(`POST ${path}: ${r.status} ${JSON.stringify(j).slice(0, 400)}`);
  return j;
}

async function waitHealthy(base: string, label: string, timeoutMs: number) {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < timeoutMs) {
    checkAbort();
    try {
      const r = await httpRequest(`${base}/health`, "GET", undefined, 15_000);
      if (r.status === 200) {
        const j = JSON.parse(r.text) as { colo: string };
        say(`${label} healthy after ${Date.now() - start} ms (entry colo ${j.colo})`);
        return { ms: Date.now() - start, colo: j.colo };
      }
      last = `HTTP ${r.status}`;
    } catch (e) {
      if (abort.signal.aborted) throw abort.signal.reason;
      last = (e as Error).message;
    }
    await sleep(5_000);
  }
  throw new Error(`${label} not healthy after ${timeoutMs} ms (${last})`);
}

/** A synthetic head (D-r8's object shape, not slice 2's): seeded per key from this run's random bytes. */
const headBody = (key: string) => JSON.stringify({ synthetic: true, key, lineage: 1, seq: Number.parseInt(randomBytes(2).toString("hex"), 16), pad: randomBytes(512).toString("hex") });
async function seed(base: string, key: string) {
  charge("r2Puts", 1);
  await post(base, "/seed", { key, body: headBody(key) });
}
async function drive(base: string, plan: Record<string, unknown> & { targets?: string[] }, doRequests: number) {
  charge("doRequests", doRequests);
  return post(base, "/drive", plan);
}

// ------------------------------------------------------------------ analysis

type Read = { target: string; isolate: string; colo: string; source: string; joined?: string; readAt: number; startedAt: number; endedAt: number; ageMs: number; stale?: boolean; isolateR2Gets: number; cacheErrors?: string[]; error?: string; launchedAt: number };

function analyzeRound(reads: Read[], ttlMs: number) {
  const ok = reads.filter((r) => !r.error);
  // The round's first read time (an R2 read's, when there is one); a round with no read at all has no window.
  const fillAt = ok.length ? Math.min(...ok.map((r) => r.readAt)) : 0;
  const inTtl = ok.filter((r) => r.startedAt < fillAt + ttlMs);
  const sources: Record<string, number> = {};
  for (const r of ok) sources[r.source] = (sources[r.source] ?? 0) + 1;
  // Per colo, the fill: the first R2 read there to complete (its Cache API put is awaited before it returns). A
  // read that starts after it is "after the fill" (C4's staggered case); an R2 GET before it overlapped the fill
  // (caches.default does not coalesce misses, Q5).
  const fillEnd: Record<string, number> = {};
  const fillMs: Record<string, number> = {};
  for (const r of ok)
    if (r.source === "r2" && r.endedAt < (fillEnd[r.colo] ?? Infinity)) {
      fillEnd[r.colo] = r.endedAt;
      fillMs[r.colo] = r.endedAt - r.startedAt;
    }
  const afterFill = (r: Read) => fillEnd[r.colo] !== undefined && r.startedAt > fillEnd[r.colo]!;
  const byColo: Record<string, { reads: number; r2Gets: number; isolates: number; fillMs?: number; afterFillReads: number; afterFillR2Gets: number; duringFillR2Gets: number }> = {};
  const isoSets: Record<string, Set<string>> = {};
  const byIsolate: Record<string, { colo: string; reads: number; r2Gets: number; targets: number }> = {};
  for (const r of inTtl) {
    const c = (byColo[r.colo] ??= { reads: 0, r2Gets: 0, isolates: 0, ...(fillMs[r.colo] === undefined ? {} : { fillMs: fillMs[r.colo] }), afterFillReads: 0, afterFillR2Gets: 0, duringFillR2Gets: 0 });
    c.reads++;
    if (r.source === "r2") c.r2Gets++;
    if (afterFill(r)) {
      c.afterFillReads++;
      if (r.source === "r2") c.afterFillR2Gets++;
    } else if (r.source === "r2") c.duringFillR2Gets++;
    (isoSets[r.colo] ??= new Set()).add(r.isolate);
    const i = (byIsolate[r.isolate] ??= { colo: r.colo, reads: 0, r2Gets: 0, targets: 0 });
    i.reads++;
    i.targets++;
    if (r.source === "r2") i.r2Gets++;
  }
  for (const [colo, s] of Object.entries(isoSets)) byColo[colo]!.isolates = s.size;
  const starts = ok.map((r) => r.startedAt);
  const t0 = starts.length ? Math.min(...starts) : 0;
  const ends = ok.map((r) => r.endedAt);
  return {
    reads: reads.length,
    errors: reads.length - ok.length,
    errorSamples: [...new Set(reads.filter((r) => r.error).map((r) => r.error))].slice(0, 3),
    outsideTtl: ok.length - inTtl.length,
    r2Gets: inTtl.filter((r) => r.source === "r2").length,
    r2GetsAll: ok.filter((r) => r.source === "r2").length,
    sources,
    colos: Object.keys(byColo).length,
    isolates: Object.keys(byIsolate).length,
    maxR2PerColo: Math.max(0, ...Object.values(byColo).map((c) => c.r2Gets)),
    maxR2PerIsolate: Math.max(0, ...Object.values(byIsolate).map((c) => c.r2Gets)),
    afterFillR2Gets: Object.values(byColo).reduce((a, c) => a + c.afterFillR2Gets, 0),
    maxAfterFillR2PerColo: Math.max(0, ...Object.values(byColo).map((c) => c.afterFillR2Gets)),
    windowMs: ends.length ? Math.max(...ends) - t0 : 0,
    byColo,
    byIsolate,
    staleCacheHits: ok.filter((r) => r.stale).length,
    maxAgeMs: Math.max(0, ...ok.map((r) => r.ageMs)),
    startSpreadMs: starts.length ? Math.max(...starts) - Math.min(...starts) : 0,
    cacheErrors: [...new Set(ok.flatMap((r) => r.cacheErrors ?? []))].slice(0, 5),
    staleRejected: ok.filter((r) => r.cacheErrors?.includes("stale entry rejected")).length,
    // Per DO: [target, isolate, colo, source, ageMs, start, end] (times in ms from the round's first start; each DO's
    // own clock, so within a colo only roughly comparable).
    perDo: reads.map((r) => (r.error ? [r.target, null, null, "error", null, null, null] : [r.target, r.isolate, r.colo, r.joined ? `${r.source}:${r.joined}` : r.source, r.ageMs, r.startedAt - t0, r.endedAt - t0])),
  };
}

const workerCounts: Record<string, number> = {}; // R2 GETs per object key, from the bench Worker's own reports
const countReads = (key: string, reads: Read[]) => {
  workerCounts[key] = (workerCounts[key] ?? 0) + reads.filter((r) => !r.error && r.source === "r2").length;
};

// ------------------------------------------------------------------ the phases

type Hosts = { custom: string; workersDev: string };

async function probes(label: keyof Hosts, base: string) {
  const key = `${RUN}-${label}-${randomBytes(3).toString("hex")}`;
  const v1 = `v1-${randomBytes(4).toString("hex")}`;
  const v2 = `v2-${randomBytes(4).toString("hex")}`;
  const others = Array.from({ length: 12 }, (_, i) => `probe-${String.fromCharCode(98 + i)}`); // probe-b … probe-m
  const step = async (steps: Record<string, unknown>[]) => (await drive(base, { kind: "probe", steps }, steps.filter((s) => s.target !== "entry").length)).results as any[];
  const [put] = await step([{ target: "probe-a", step: "put", key, value: v1 }]);
  const [again] = await step([{ target: "probe-a", step: "match", key, value: v1 }]);
  const across = await step(others.map((t) => ({ target: t, step: "match", key, value: v1 })));
  const [entrySeesDo] = await step([{ target: "entry", step: "match", key, value: v1 }]);
  const [entryPut] = await step([{ target: "entry", step: "put", key: `${key}-e`, value: v2 }]);
  const [doSeesEntry] = await step([{ target: "probe-b", step: "match", key: `${key}-e`, value: v2 }]);
  const doColos = [...new Set([put, again, ...across, doSeesEntry].map((r) => r.colo))];
  const out = {
    doColos,
    doPutOk: put.putOk,
    doPutError: put.putError ?? null,
    doSameRequest: put.hit && put.valueMatches,
    doAcrossRequests: again.hit && again.valueMatches,
    doAcrossInstances: across.filter((r) => r.hit && r.valueMatches).length,
    doAcrossInstancesOf: across.length,
    // The cache is per colo: what counts is the instances in the putter's colo.
    doSameColoInstances: across.filter((r) => r.colo === put.colo).length,
    doSameColoHits: across.filter((r) => r.colo === put.colo && r.hit && r.valueMatches).length,
    doOtherColoHits: across.filter((r) => r.colo !== put.colo && r.hit).length,
    putColo: put.colo,
    entryColo: entryPut.colo ?? null,
    doAcrossInstancesIsolates: [...new Set(across.map((r) => r.isolate))].length,
    probeAIsolate: put.isolate,
    entryPutOk: entryPut.putOk,
    entrySameRequest: entryPut.hit && entryPut.valueMatches,
    entrySeesDoEntry: entrySeesDo.hit && entrySeesDo.valueMatches,
    doSeesEntryEntry: doSeesEntry.hit && doSeesEntry.valueMatches,
    raw: { put, again, across, entrySeesDo, entryPut, doSeesEntry },
  };
  const works = out.doAcrossRequests && out.doSameColoInstances > 0 && out.doSameColoHits === out.doSameColoInstances;
  say(`probes ${label}: Cache API in a DO ${works ? "WORKS" : "does not work"}`, { ...out, raw: undefined });
  return { ...out, cacheWorksInDo: works };
}

// A Worker invocation keeps only about six outgoing calls open at once, so one invocation driving 100 DOs spreads
// a "burst" over ~2 s (runs 2, 4 and 5). A burst is therefore BURST_CHUNK targets per `/drive` request, all requests
// sent at once from here: no invocation queues its calls.
const BURST_CHUNK = 5;
const chunked = <T>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, (i + 1) * n));
async function burst(base: string, targets: string[], plan: Record<string, unknown>) {
  const parts = await Promise.all(chunked(targets, BURST_CHUNK).map((c) => drive(base, { ...plan, kind: "read", mode: "burst", targets: c }, c.length)));
  return { entryColo: parts[0]?.entryColo, ms: Math.max(...parts.map((p) => p.ms)), results: parts.flatMap((p) => p.results) as Read[], requests: parts.length };
}

async function readRound(base: string, mode: "staggered" | "burst", targets: string[], key: string, cache: boolean) {
  await seed(base, key);
  const plan = { key, cache, ttlMs: TTL_MS, spacingMs: SPACING_MS, expiresRound: EXPIRES_ROUND };
  const res = mode === "burst" ? await burst(base, targets, plan) : await drive(base, { kind: "read", mode, targets, ...plan }, targets.length);
  countReads(key, res.results);
  return { key, entryColo: res.entryColo, driveMs: res.ms, ...analyzeRound(res.results, TTL_MS) };
}

const rotate = <T>(xs: T[], k: number) => [...xs.slice(k % xs.length), ...xs.slice(0, k % xs.length)];

async function c4(label: keyof Hosts, base: string) {
  const targets = Array.from({ length: TARGETS }, (_, i) => `c4-${i}`);
  const warm = await drive(base, { kind: "ping", targets }, TARGETS);
  const out: Record<string, any> = { warm: { isolates: new Set(warm.results.map((r: any) => r.isolate)).size, colos: [...new Set(warm.results.map((r: any) => r.colo))] } };
  for (const mode of ["staggered", "burst"] as const) {
    out[mode] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const r = await readRound(base, mode, rotate(targets, round * 17), `rr1/${RUN}/${label}/${mode}/${round}/head.json`, true);
      say(`c4 ${label} ${mode} #${round}: R2 GETs ${r.r2Gets} (in TTL; ${r.r2GetsAll} all), colos ${r.colos}, isolates ${r.isolates}, max/colo ${r.maxR2PerColo}, after the fill ${r.afterFillR2Gets} (max/colo ${r.maxAfterFillR2PerColo}), max/isolate ${r.maxR2PerIsolate}, start spread ${r.startSpreadMs} ms, sources ${JSON.stringify(r.sources)}, per colo ${JSON.stringify(Object.fromEntries(Object.entries(r.byColo).map(([c, x]) => [c, `${x.r2Gets}/${x.reads} fill ${x.fillMs ?? "-"} ms, after ${x.afterFillR2Gets}/${x.afterFillReads}`])))}, errors ${r.errors}, outside TTL ${r.outsideTtl}`);
      if (r.errors > TARGETS * 0.05) throw new Error(`c4 ${label} ${mode} #${round}: ${r.errors} read errors (${JSON.stringify(r.errorSamples)})`);
      out[mode].push(r);
      if (round === 0) point("c4");
      await sleep(1_000);
    }
  }
  if (label === "custom") {
    for (const mode of ["staggered", "burst"] as const) {
      out[`memoOnly-${mode}`] = [];
      for (let round = 0; round < MEMO_ROUNDS; round++) {
        const r = await readRound(base, mode, rotate(targets, round * 31 + 5), `rr1/${RUN}/${label}/memo-${mode}/${round}/head.json`, false);
        say(`c4 ${label} memo-only ${mode} #${round}: R2 GETs ${r.r2Gets}, isolates ${r.isolates}, max/isolate ${r.maxR2PerIsolate}`);
        out[`memoOnly-${mode}`].push(r);
        await sleep(1_000);
      }
    }
  }
  // Expiry: a key read again after headTtl must go back to R2 (the entry's Expires and the memo both lapse).
  const key = `rr1/${RUN}/${label}/expiry/head.json`;
  const first = await readRound(base, "staggered", targets.slice(0, EXPIRY_READS), key, true);
  await sleep(TTL_MS + 1_500);
  const after = await drive(base, { kind: "read", mode: "staggered", targets: targets.slice(50, 50 + EXPIRY_READS), key, cache: true, ttlMs: TTL_MS, spacingMs: SPACING_MS, expiresRound: EXPIRES_ROUND }, EXPIRY_READS);
  countReads(key, after.results);
  out.expiry = { first: first.sources, afterTtl: after.results.map((r: Read) => ({ source: r.source, stale: !!r.stale, ageMs: r.ageMs })) };
  say(`c4 ${label} expiry: after headTtl ${JSON.stringify(out.expiry.afterTtl)}`);
  // The isolates' own counters, for the cross-check against the per-read sources.
  const fin = await drive(base, { kind: "ping", targets }, TARGETS);
  const perIsolate: Record<string, number> = {};
  for (const r of fin.results) perIsolate[r.isolate] = Math.max(perIsolate[r.isolate] ?? 0, r.counters.r2Gets);
  out.isolateCounters = { isolates: Object.keys(perIsolate).length, r2GetsCounted: Object.values(perIsolate).reduce((a, b) => a + b, 0) };
  return out;
}

// ------------------------------------------------------------------ slice 2's fixed `.invalid` cache key (#362)

const FIXED_HOST = "ember-replicas.invalid";
const fixedHeadUrl = (scope: string) => `https://${FIXED_HOST}/${scope}/head`;
const fixedObjectUrl = (scope: string, key: string) => `https://${FIXED_HOST}/${scope}/${key}`;
const newScope = () => randomBytes(32).toString("hex"); // the shape of a Durable Object id (global:main's, per app)

/**
 * Per host: is a `caches.default` entry under the fixed `.invalid` host stored and served inside a DO, shared by the
 * DOs of the putter's colo and by no other colo, and are two scopes kept apart? `crossFrom`: a head put through the
 * other host, matched here by the same DO, to learn whether the DO's store depends on the hostname it was reached
 * through. (Run 10: it does; the match missed in the same DO, isolate and colo.)
 */
async function fixedProbes(label: keyof Hosts, base: string, crossFrom?: { scope: string; value: string }) {
  const a = newScope();
  const b = newScope();
  const v1 = `a-${randomBytes(4).toString("hex")}`;
  const v2 = `b-${randomBytes(4).toString("hex")}`;
  const v3 = `o-${randomBytes(4).toString("hex")}`;
  const objKey = `rep/v1/snap/g/${randomBytes(4).toString("hex")}/1/0.ndjson.gz`;
  const others = Array.from({ length: 12 }, (_, i) => `probe-${String.fromCharCode(98 + i)}`); // probe-b … probe-m
  const step = async (steps: Record<string, unknown>[]) => (await drive(base, { kind: "probe", steps }, steps.length)).results as any[];
  const head = (scope: string) => ({ key: "head", url: fixedHeadUrl(scope) });
  const [coldB] = await step([{ target: "probe-a", step: "match", ...head(b), value: v2 }]);
  const [put] = await step([{ target: "probe-a", step: "put", ...head(a), value: v1 }]);
  const [again] = await step([{ target: "probe-a", step: "match", ...head(a), value: v1 }]);
  const across = await step(others.map((t) => ({ target: t, step: "match", ...head(a), value: v1 })));
  // Scopes apart: B is absent while A is there; once B is put, each DO of the colo reads A's value under A and B's under B.
  const [bAfterA] = await step([{ target: "probe-a", step: "match", ...head(b), value: v2 }]);
  const [putB] = await step([{ target: "probe-a", step: "put", ...head(b), value: v2 }]);
  const sameColo = across.filter((r) => r.colo === put.colo).map((r) => r.target as string);
  const both = await step(["probe-a", ...sameColo].flatMap((t) => [{ target: t, step: "match", ...head(a), value: v1 }, { target: t, step: "match", ...head(b), value: v2 }]));
  // An immutable object by key, under the same host and scope.
  const [putObj] = await step([{ target: "probe-a", step: "put", key: objKey, url: fixedObjectUrl(a, objKey), value: v3 }]);
  const objAcross = await step(others.map((t) => ({ target: t, step: "match", key: objKey, url: fixedObjectUrl(a, objKey), value: v3 })));
  const [cross] = crossFrom ? await step([{ target: "probe-a", step: "match", ...head(crossFrom.scope), value: crossFrom.value }]) : [];
  const ok = (r: any) => r.hit && r.valueMatches;
  const out = {
    url: `https://${FIXED_HOST}/<scope>/head`,
    doColos: [...new Set([put, ...across].map((r) => r.colo))],
    putColo: put.colo,
    doPutOk: put.putOk,
    doPutError: put.putError ?? null,
    coldMiss: !coldB.hit,
    doSameRequest: ok(put),
    doAcrossRequests: ok(again),
    doSameColoInstances: across.filter((r) => r.colo === put.colo).length,
    doSameColoHits: across.filter((r) => r.colo === put.colo && ok(r)).length,
    doOtherColoInstances: across.filter((r) => r.colo !== put.colo).length,
    doOtherColoHits: across.filter((r) => r.colo !== put.colo && r.hit).length,
    isolates: new Set(across.map((r) => r.isolate)).size,
    scopes: {
      bMissWhileAPresent: !bAfterA.hit,
      bPutOk: putB.putOk,
      matches: both.length,
      eachReadsItsOwn: both.filter(ok).length,
      wrongValue: both.filter((r) => r.hit && !r.valueMatches).length,
    },
    object: {
      putOk: putObj.putOk && ok(putObj),
      sameColoHits: objAcross.filter((r) => r.colo === putObj.colo && ok(r)).length,
      sameColoInstances: objAcross.filter((r) => r.colo === putObj.colo).length,
      otherColoHits: objAcross.filter((r) => r.colo !== putObj.colo && r.hit).length,
    },
    ...(crossFrom ? { otherHostEntrySeen: ok(cross), otherHostColo: cross.colo } : {}),
    raw: { coldB, put, again, across, bAfterA, putB, both, putObj, objAcross, ...(cross ? { cross } : {}) },
  };
  const works =
    out.coldMiss && out.doAcrossRequests && out.doSameColoInstances > 0 && out.doSameColoHits === out.doSameColoInstances && out.doOtherColoHits === 0 &&
    out.scopes.bMissWhileAPresent && out.scopes.eachReadsItsOwn === out.scopes.matches && out.object.putOk && out.object.sameColoHits === out.object.sameColoInstances;
  say(`fixed-host probes ${label}: ${works ? "WORKS" : "does not work"}`, { ...out, raw: undefined });
  return { ...out, works, own: { scope: a, value: v1 } };
}

/** ROUNDS staggered rounds, every head under one fixed `.invalid` key of one scope (a fresh R2 key per round). */
async function fixedRounds(label: keyof Hosts, base: string) {
  const targets = Array.from({ length: TARGETS }, (_, i) => `c4-${i}`);
  const warm = await drive(base, { kind: "ping", targets }, TARGETS);
  const scope = newScope();
  const out: Record<string, any> = { warm: { isolates: new Set(warm.results.map((r: any) => r.isolate)).size, colos: [...new Set(warm.results.map((r: any) => r.colo))] }, staggered: [] };
  for (let round = 0; round < ROUNDS; round++) {
    const key = `rr1/${RUN}/${label}/fixed/${round}/head.json`;
    await seed(base, key);
    const res = await drive(base, { kind: "read", mode: "staggered", targets: rotate(targets, round * 17), key, cache: true, ttlMs: TTL_MS, spacingMs: SPACING_MS, expiresRound: EXPIRES_ROUND, fixedScope: scope }, TARGETS);
    countReads(key, res.results);
    const r = { key, entryColo: res.entryColo, driveMs: res.ms, ...analyzeRound(res.results, TTL_MS) };
    const foreign = (res.results as Read[]).filter((x) => x.cacheErrors?.includes("entry of another key rejected")).length;
    say(`fixed-host ${label} staggered #${round}: R2 GETs ${r.r2Gets}, colos ${r.colos}, isolates ${r.isolates}, max/colo ${r.maxR2PerColo}, after the fill ${r.afterFillR2Gets}, max/isolate ${r.maxR2PerIsolate}, sources ${JSON.stringify(r.sources)}, per colo ${JSON.stringify(Object.fromEntries(Object.entries(r.byColo).map(([c, x]) => [c, `${x.r2Gets}/${x.reads} fill ${x.fillMs ?? "-"} ms, after ${x.afterFillR2Gets}/${x.afterFillReads}`])))}, foreign entries rejected ${foreign}, cache errors ${JSON.stringify(r.cacheErrors)}, errors ${r.errors}`);
    if (r.errors > TARGETS * 0.05) throw new Error(`fixed-host ${label} #${round}: ${r.errors} read errors (${JSON.stringify(r.errorSamples)})`);
    out.staggered.push({ ...r, foreignRejected: foreign });
    if (round === 0) point("c4");
    // The fixed key outlives the round (Expires rounded up: ≤ headTtl + 1 s after the fill): let it lapse first.
    await sleep(TTL_MS + 1_500);
  }
  return out;
}

async function isolates(base: string) {
  const targets = Array.from({ length: ISO_TARGETS }, (_, i) => `iso-${i}`);
  const chunks: string[][] = [];
  for (let i = 0; i < targets.length; i += ISO_CHUNK) chunks.push(targets.slice(i, i + ISO_CHUNK));
  const ping = await Promise.all(chunks.map((c) => drive(base, { kind: "ping", targets: c }, c.length)));
  const before = ping.flatMap((p) => p.results);
  const isoBefore = new Set(before.map((r: any) => r.isolate));
  say(`isolates: ${targets.length} DOs pinged on ${isoBefore.size} isolates, colos ${JSON.stringify([...new Set(before.map((r: any) => r.colo))])}; idle ${IDLE_MS} ms`);
  point("isolates");
  await sleep(IDLE_MS);
  const key = `rr1/${RUN}/isolates/head.json`;
  await seed(base, key);
  const reads = (await burst(base, targets, { key, cache: false, ttlMs: TTL_MS })).results;
  countReads(key, reads);
  const a = analyzeRound(reads, TTL_MS);
  const isoAfter = new Set(reads.filter((r) => !r.error).map((r) => r.isolate));
  const okReads = reads.filter((r) => !r.error);
  const dosPerIso: Record<string, number> = {};
  const getsPerIso: Record<string, number> = {};
  for (const r of okReads) {
    dosPerIso[r.isolate] = (dosPerIso[r.isolate] ?? 0) + 1;
    if (r.source === "r2") getsPerIso[r.isolate] = (getsPerIso[r.isolate] ?? 0) + 1;
  }
  const perIso = Object.values(dosPerIso).sort((x, y) => x - y);
  const histo = (xs: number[]) => xs.reduce<Record<string, number>>((h, x) => ((h[x] = (h[x] ?? 0) + 1), h), {});
  const out = {
    dos: targets.length,
    idleMs: IDLE_MS,
    isolatesBefore: isoBefore.size,
    isolatesAfter: isoAfter.size,
    isolatesReused: [...isoAfter].filter((i) => isoBefore.has(i)).length,
    dosPerIsolate: { min: perIso[0] ?? 0, median: perIso[Math.floor(perIso.length / 2)] ?? 0, max: perIso[perIso.length - 1] ?? 0 },
    memoOnlyR2Gets: a.r2GetsAll,
    activationWindowMs: a.windowMs,
    readsWithinTtlOfFirst: a.reads - a.errors - a.outsideTtl,
    r2GetsPerIsolate: histo(Object.values(getsPerIso)),
    dosPerIsolateHistogram: histo(perIso),
    isolatesPerColo: Object.fromEntries(Object.entries(okReads.reduce<Record<string, Set<string>>>((m, r) => ((m[r.colo] ??= new Set()).add(r.isolate), m), {})).map(([c, set]) => [c, set.size])),
    maxR2PerIsolate: a.maxR2PerIsolate,
    colos: a.byColo,
    errors: a.errors,
    errorSamples: a.errorSamples,
    sources: a.sources,
  };
  say("isolates after idle:", out);
  return out;
}

// ------------------------------------------------------------------ deploy and teardown

async function deployAll(st: State): Promise<Hosts> {
  const source = readFileSync(join(import.meta.dir, "../workers/rr1.js"), "utf8");
  await creating(`R2 bucket ${st.bucket}`, () => acct.createBucket(st.bucket));
  await creating(`Worker ${st.worker}`, () => acct.uploadWorker(st.worker, source, { bucket: st.bucket, benchToken }));
  const workersDev = await acct.enableWorkersDev(st.worker);
  st.namespaces = await acct.doNamespaces(st.worker);
  saveState(st);
  ev.deploy = { workersDevHealthy: await waitHealthy(workersDev, "workers.dev", 180_000), namespaces: st.namespaces.map((n) => n.name) };
  point("deployed");
  // The Custom Domain (D-66): checked free again right before, then exactly one new DNS record, of our name.
  await assertHostFree(st);
  st.attachAt = Date.now() - 5_000; // clock skew margin; a record created before the attach was in the listing anyway
  saveState(st);
  const dom = await creating(`Custom Domain ${st.host}`, () => acct.attachDomain(st.host, st.worker, st.zoneId!));
  st.domainId = dom.id;
  saveState(st);
  const beforeIds = new Set(st.dnsBefore!.map((r) => r.id));
  let appeared: DnsRecord[] = [];
  for (let i = 0; i < 12; i++) {
    appeared = (await acct.dnsRecords(st.zoneId!)).filter((r) => !beforeIds.has(r.id));
    if (appeared.length) break;
    await sleep(5_000);
  }
  st.dnsAppeared = appeared;
  saveState(st);
  // Only the bench hostname's own records are named; anything else is counted (the zone's other names stay private).
  ev.deploy.dnsAppearedAfterAttach = appeared.map((r) => (r.name === st.host ? { name: r.name, type: r.type } : { name: "<other>", type: r.type }));
  say("DNS records that appeared after the attach:", ev.deploy.dnsAppearedAfterAttach);
  const foreign = appeared.filter((r) => r.name !== st.host).length;
  if (foreign) throw new Error(`${foreign} DNS record(s) other than the bench hostname appeared after the attach`);
  point("attached");
  const custom = acct.customUrl(st.host);
  ev.deploy.customHealthy = await waitHealthy(custom, "custom domain", 600_000);
  flush();
  return { custom, workersDev };
}

async function assertHostFree(st: State) {
  const dns = await acct.dnsRecords(st.zoneId!);
  const domains = await acct.customDomains(st.zoneId!);
  const { routeMatchesHost } = await import("../../../../packages/cli/src/domains.ts");
  const routes = (await acct.routes(st.zoneId!)).filter((r) => routeMatchesHost(r.pattern, st.host));
  const taken = [
    ...dns.filter((r) => r.name.toLowerCase() === st.host).map((r) => `DNS ${r.type} record`),
    ...domains.filter((d) => d.hostname.toLowerCase() === st.host).map(() => "Custom Domain"),
    ...routes.map((r) => `route ${r.pattern}`),
  ];
  if (taken.length) throw new Error(`refusing ${st.host}: ${taken.join(", ")}`);
  return { dnsRecords: dns.length, wildcard: dns.some((r) => r.name === `*.${ZONE}`) };
}

// The evidence never lists the zone's records (the repository is public): it keeps the record count, the distinct
// hostname count and a SHA-256 of the normalized listing, sorted `type name content` lines. Equal digests before and
// after mean the zone's listing is unchanged, contents included.
function dnsSummary(rs: DnsRecord[]) {
  const lines = rs.map((r) => `${r.type} ${r.name.toLowerCase()} ${r.content ?? ""}`).sort();
  return {
    records: rs.length,
    hostnames: new Set(rs.map((r) => r.name.toLowerCase())).size,
    sha256: createHash("sha256").update(lines.join("\n")).digest("hex"),
  };
}

let tornDown: Promise<string[]> | null = null;
function teardown(st: State): Promise<string[]> {
  tornDown ??= doTeardown(st);
  return tornDown;
}

async function doTeardown(st: State): Promise<string[]> {
  if (pending) {
    say("teardown: waiting for the creation in flight");
    await Promise.race([pending, new Promise((r) => setTimeout(r, 90_000))]);
  }
  const t: Record<string, any> = { at: new Date().toISOString(), steps: [] };
  const step = async (label: string, fn: () => Promise<unknown>) => {
    try {
      const r = await fn();
      t.steps.push({ label, ok: true, ...(r === undefined ? {} : { result: r }) });
      say(`teardown ${label}: ok`, r ?? "");
    } catch (e) {
      t.steps.push({ label, ok: false, error: (e as Error).message });
      say(`teardown ${label}: FAILED ${(e as Error).message}`);
    }
  };
  // An existence check that fails (auth, 5xx) is not "gone": the wipe is tried anyway. If it fails, the bucket
  // step below deletes the objects through the API.
  const workerUp = await acct.workerExists(st.worker).catch((e) => {
    say(`teardown: the Worker's existence check failed (${(e as Error).message}); trying the wipe anyway`);
    return true;
  });
  if (workerUp) {
    await step("wipe objects through the Worker", async () => {
      const base = await acct.enableWorkersDev(st.worker);
      const r = await fetch(`${base}/wipe`, { method: "POST", headers: { authorization: `Bearer ${benchToken}` }, signal: AbortSignal.timeout(60_000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    });
  }
  if (st.zoneId) {
    // Only the Custom Domain of our exact hostname that points at our Worker; anything else is never touched.
    await step("detach the Custom Domain", async () => {
      const mine = (await acct.customDomains(st.zoneId!)).filter((d) => d.hostname.toLowerCase() === st.host && d.service === st.worker);
      for (const d of mine) await acct.detachDomain(d.id);
      return { detached: mine.length };
    });
    await step("the bench DNS record is gone", async () => {
      const beforeIds = new Set((st.dnsBefore ?? []).map((r) => r.id));
      for (let i = 0; i < 12; i++) {
        const left = (await acct.dnsRecords(st.zoneId!)).filter((r) => r.name.toLowerCase() === st.host);
        if (!left.length) return { gone: true, waitedMs: i * 5_000 };
        if (i < 11) {
          await new Promise((r) => setTimeout(r, 5_000));
          continue;
        }
        // Still there after a minute: deleted only when it is exactly ours: our hostname, absent from the listing
        // before, and seen appearing after our attach (or created after it).
        const appeared = new Set((st.dnsAppeared ?? []).map((r) => r.id));
        const after = (r: DnsRecord) => !!st.attachAt && !!r.createdOn && Date.parse(r.createdOn) >= st.attachAt;
        const ours = st.domainId ? left.filter((r) => !beforeIds.has(r.id) && (appeared.has(r.id) || after(r))) : [];
        for (const r of ours) await acct.deleteDnsRecord(st.zoneId!, r.id);
        const still = (await acct.dnsRecords(st.zoneId!)).filter((r) => r.name.toLowerCase() === st.host);
        if (still.length) throw new Error(`${still.length} record(s) named ${st.host} remain (${ours.length} deleted as ours)`);
        return { gone: true, deletedByTeardown: ours.length };
      }
    });
  }
  await step("delete the Worker", () => acct.deleteWorker(st.worker));
  await step("delete the R2 bucket", async () => {
    let r = await acct.deleteBucket(st.bucket);
    if (!r.ok && /not empty|10008/i.test(r.detail)) {
      for (const k of await acct.bucketKeys(st.bucket)) await acct.deleteObject(st.bucket, k);
      r = await acct.deleteBucket(st.bucket);
    }
    if (!r.ok && !/not found|10006/i.test(r.detail)) throw new Error(r.detail);
    return r;
  });
  const left: string[] = [];
  await step("verify by listing", async () => {
    const inv = await acct.inventory();
    t.inventoryAfter = inv;
    const mine = (n: string) => n.includes(st.worker) || n.includes(st.bucket);
    left.push(...Object.values(inv.emberBench).flat().filter(mine));
    if (await acct.workerExists(st.worker)) left.push(`Worker ${st.worker}`);
    if (st.zoneId) {
      const dom = (await acct.customDomains(st.zoneId)).filter((d) => d.hostname.toLowerCase() === st.host);
      if (dom.length) left.push(`Custom Domain ${st.host}`);
      const dnsAfter = await acct.dnsRecords(st.zoneId);
      const before = st.dnsBefore ?? [];
      t.dnsBefore = dnsSummary(before);
      t.dnsAfter = dnsSummary(dnsAfter);
      // A state file written before records carried `content` (a recovery teardown of an older run) is compared
      // without contents, and the evidence says so.
      const legacy = before.some((r) => r.content === undefined);
      const noContent = (rs: DnsRecord[]) => rs.map((r) => ({ ...r, content: undefined }));
      t.dnsUnchanged = legacy ? dnsSummary(noContent(before)).sha256 === dnsSummary(noContent(dnsAfter)).sha256 : t.dnsBefore.sha256 === t.dnsAfter.sha256;
      if (legacy) t.dnsComparedWithoutContent = true;
      t.benchRecordRemoved = !dnsAfter.some((r) => r.name.toLowerCase() === st.host);
      if (!t.benchRecordRemoved) left.push(`DNS record ${st.host}`);
      if (!t.dnsUnchanged) left.push("the zone's DNS listing differs from before");
    }
    return { left };
  });
  // A failed step, the verification included, is never reported as verified.
  for (const s of t.steps as { label: string; ok: boolean }[]) if (!s.ok && s.label !== "wipe objects through the Worker") left.push(`step failed: ${s.label}`);
  t.left = left;
  ev.teardown = t;
  say(left.length ? `TEARDOWN INCOMPLETE: ${left.join(", ")}` : "teardown verified: no Worker, DO namespace, R2 bucket, Custom Domain or DNS record of this run remains; the DNS listing matches the one before");
  st.endedAt = Date.now();
  st.workerCounts = workerCounts;
  saveState(st);
  flush();
  return left;
}

// ------------------------------------------------------------------ analytics (after teardown)

async function analytics(st: State) {
  const start = new Date(st.startedAt - 60_000).toISOString();
  const end = new Date((st.endedAt ?? Date.now()) + 60_000).toISOString();
  const expected = Object.values(st.workerCounts ?? {}).reduce((a, b) => a + b, 0);
  // Per object when R2's dataset has the `objectName` dimension; otherwise per action only (key "*").
  let byObject = true;
  const r2Query = async (): Promise<Record<string, Record<string, number>> | null> => {
    const dims = byObject ? "actionType objectName" : "actionType";
    const q = `query($a:String!,$s:Time!,$e:Time!,$b:String!){viewer{accounts(filter:{accountTag:$a}){r2OperationsAdaptiveGroups(limit:1000,filter:{bucketName:$b,datetime_geq:$s,datetime_leq:$e}){sum{requests} dimensions{${dims}}}}}}`;
    let d: any;
    try {
      d = await acct.graphql(q, { s: start, e: end, b: st.bucket });
    } catch (e) {
      if (byObject && /objectName/.test((e as Error).message)) {
        byObject = false;
        return r2Query();
      }
      throw e;
    }
    if (!d) return null;
    const perKey: Record<string, Record<string, number>> = {};
    for (const g of d.r2OperationsAdaptiveGroups as any[]) {
      const k = byObject ? g.dimensions.objectName : "*";
      const x = (perKey[k] ??= {});
      x[g.dimensions.actionType] = (x[g.dimensions.actionType] ?? 0) + g.sum.requests;
    }
    return perKey;
  };
  const out: Record<string, any> = { window: { start, end }, workerCountedGets: expected };
  try {
    let prev: string | null = null;
    let perKey: Record<string, Record<string, number>> | null = null;
    let settled = false;
    const total = (p: Record<string, Record<string, number>>) => Object.values(p).reduce((a, x) => a + (x.GetObject ?? 0), 0);
    // Waited for, not read early: two readings a minute apart agree and cover at least the GETs the Worker
    // counted (at most 10 readings; otherwise reported as not settled).
    // The wait between readings is abort-aware (sleep), and there is none after the last reading.
    for (let i = 0; i < 10; i++) {
      if (i > 0) await sleep(60_000);
      perKey = await r2Query();
      if (!perKey) break;
      const cur = JSON.stringify(perKey);
      if (prev === cur && total(perKey) >= expected) {
        settled = true;
        break;
      }
      prev = cur;
    }
    const pk = perKey;
    if (!pk) out.r2 = { unavailable: acct.kind === "fake" ? "fake account" : "no data" };
    else {
      const wc = st.workerCounts ?? {};
      const gets = (k: string) => pk[k]?.GetObject ?? 0;
      const keys = Object.keys(wc).sort();
      out.r2 = {
        settled,
        byObject,
        getObjectTotal: Object.keys(pk).reduce((a, k) => a + gets(k), 0),
        putObjectTotal: Object.values(pk).reduce((a, x) => a + (x.PutObject ?? 0), 0),
        // Keys without the run's own `rr1/<run>/` prefix (compact; compared with the full keys above).
        perKeyPrefixStripped: `rr1/${st.run}/`,
        perKey: byObject ? keys.map((k) => ({ key: k.replace(`rr1/${st.run}/`, ""), worker: wc[k], r2: gets(k) })) : [],
        mismatches: byObject ? keys.filter((k) => wc[k] !== gets(k)).length : null,
      };
    }
  } catch (e) {
    out.r2 = { error: (e as Error).message };
  }
  // The two DO queries fail independently: one error never drops the other's measurement.
  const ns = (st.namespaces ?? []).map((n) => n.id);
  if (ns.length && acct.kind === "cloudflare") {
    try {
      const d = await acct.graphql(
        `query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsInvocationsAdaptiveGroups(limit:100,filter:{namespaceId_in:$n,datetime_geq:$s,datetime_leq:$e}){sum{requests errors} dimensions{coloCode}}}}}`,
        { s: start, e: end, n: ns },
      );
      out.durableObjects = (d.durableObjectsInvocationsAdaptiveGroups as any[]).map((x) => ({ colo: x.dimensions.coloCode, requests: x.sum.requests, errors: x.sum.errors }));
    } catch (e) {
      out.durableObjects = { error: (e as Error).message };
    }
    try {
      const p = await acct.graphql(
        `query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:1000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e,namespaceId_in:$n}){sum{rowsWritten rowsRead cpuTime}}}}}`,
        { s: start.slice(0, 16) + ":00Z", e: end.slice(0, 16) + ":00Z", n: ns },
      );
      const rows = p.durableObjectsPeriodicGroups as any[];
      out.durableObjectsBilled = { rowsWritten: rows.reduce((a, r) => a + r.sum.rowsWritten, 0), rowsRead: rows.reduce((a, r) => a + r.sum.rowsRead, 0), cpuMs: Math.round(rows.reduce((a, r) => a + r.sum.cpuTime, 0) / 1000) };
    } catch (e) {
      out.durableObjectsBilled = { error: (e as Error).message };
    }
  }
  say("analytics:", { ...out, r2: out.r2?.perKey ? { ...out.r2, perKey: `${out.r2.perKey.length} keys` } : out.r2 });
  ev.analytics = out;
  flush();
}

// ------------------------------------------------------------------ verdict

function verdict() {
  if (FIXED_HOST_MODE) return fixedVerdict();
  const p = ev.probes ?? {};
  const c = ev.c4 ?? {};
  const yn = (b: boolean | undefined) => (b === undefined ? "unmeasured" : b ? "yes" : "no");
  // C4's staggered half: per colo, no R2 GET after that colo's fill (the fill itself is the one GET).
  const staggeredMet = (h: string) => (c[h]?.staggered?.length ? c[h].staggered.every((r: any) => r.maxAfterFillR2PerColo === 0) : undefined);
  // The Cache API serving another isolate in a C4 round is direct evidence that it works in DOs.
  const cacheServed = (h: string) => (c[h]?.staggered ?? []).concat(c[h]?.burst ?? []).reduce((a: number, r: any) => a + (r.sources?.cache ?? 0), 0);
  const burstPerIsolate = (h: string) => (c[h]?.burst?.length ? c[h].burst.every((r: any) => r.maxR2PerIsolate <= 1) : undefined);
  const works = (h: string) => (p[h] === undefined && !c[h] ? undefined : !!p[h]?.cacheWorksInDo || cacheServed(h) > 0);
  const customCache = works("custom");
  const perColo = staggeredMet("custom");
  const uses = customCache
    ? "D-r8 as written: the Cache API entry by read time, the isolate memo and single-flight"
    : "the isolate memo and single-flight only, with the Worker-entry fallback F11 (#347)";
  const line = `Cache API in DOs: ${yn(customCache)} on custom domain, ${yn(works("workersDev"))} on workers.dev; C4 per colo: ${perColo === undefined ? "unmeasured" : perColo ? "met" : "not met"}; slice 2 uses ${uses}.`;
  ev.verdict = {
    line,
    cacheServedReads: { custom: cacheServed("custom"), workersDev: cacheServed("workersDev") },
    c4: {
      customStaggeredPerColo: perColo ?? null,
      customBurstPerIsolate: burstPerIsolate("custom") ?? null,
      workersDevStaggeredPerColo: staggeredMet("workersDev") ?? null,
      workersDevBurstPerIsolate: burstPerIsolate("workersDev") ?? null,
    },
  };
  say(`VERDICT: ${line}`);
}

function fixedVerdict() {
  const f = ev.fixedHost ?? { probes: {}, rounds: {} };
  // Per host: the probes hold, and every staggered round was served by the Cache API with no GET after a colo's fill.
  const host = (h: string) => {
    const p = f.probes?.[h];
    const rounds: any[] = f.rounds?.[h]?.staggered ?? [];
    if (!p || rounds.length < ROUNDS) return undefined;
    const served = rounds.reduce((a, r) => a + (r.sources?.cache ?? 0), 0);
    // One isolate (Miniflare) serves every read from its memo: the Cache API has nothing to serve there.
    const oneIsolate = rounds.every((r) => r.isolates === 1);
    return p.works && (served > 0 || oneIsolate) && rounds.every((r) => r.maxAfterFillR2PerColo === 0);
  };
  const c = host("custom");
  const w = host("workersDev");
  const word = (b: boolean | undefined) => (b === undefined ? "unmeasured" : b ? "works" : "doesn't");
  const all = c === undefined || w === undefined ? undefined : c && w;
  const line = `fixed \`.invalid\` host: ${word(all)} (custom domain: ${word(c)}; workers.dev: ${word(w)})`;
  ev.verdict = {
    line,
    perHost: { custom: c ?? null, workersDev: w ?? null },
    cacheServedReads: Object.fromEntries(["custom", "workersDev"].map((h) => [h, (f.rounds?.[h]?.staggered ?? []).reduce((a: number, r: any) => a + (r.sources?.cache ?? 0), 0)])),
  };
  say(`VERDICT: ${line}`);
}

// ------------------------------------------------------------------ main

const phase = argv.find((a) => !a.startsWith("--")) ?? (FAKE ? "run" : "");
if (!["preflight", "run", "teardown", "analytics"].includes(phase)) {
  console.error("usage: replicated-rr1.ts preflight | run | teardown | analytics | --fake [--inject=error@<point>|sigint@<point>] [--budget-do=<n>] [--leave-dns]");
  process.exit(2);
}
if (FAKE) {
  const { FakeAccount } = await import("./replicated-rr1-fake.ts");
  acct = new FakeAccount({
    leaveDnsAfterDetach: argv.includes("--leave-dns"),
    preexisting: { dns: [ZONE, `www.${ZONE}`, `*.${ZONE}`, `api.${ZONE}`], domains: [{ hostname: `app.${ZONE}`, service: "some-other-worker" }] },
  });
} else acct = await realAccount();
secrets = [...secrets, ...acct.secrets()];

let exitCode = 0;
if (phase === "teardown" || phase === "analytics") {
  const st = loadState();
  if (!st) throw new Error(`no state file at ${STATE}`);
  if (st.benchToken) {
    benchToken = st.benchToken;
    secrets.push(benchToken);
  }
  if (phase === "teardown") {
    // --no-lock: a recovery teardown of this run's own resources (a few API calls, no load) does not queue behind
    // another holder of the heavy lock; it never touches that lock.
    const release = argv.includes("--no-lock") ? () => {} : await heavyLock();
    const left = await teardown(st);
    release();
    exitCode = left.length ? 1 : 0;
  } else await analytics(st);
  await acct.dispose();
  process.exit(exitCode);
}

if (phase === "preflight") {
  // Read only: what step 1 of `run` reads, without the lock or any write.
  const zoneId = (await acct.zone(ZONE)).id;
  secrets.push(zoneId);
  const host = `ember-bench-${RUN}.${ZONE}`;
  const dns = await acct.dnsRecords(zoneId);
  const free = await assertHostFree({ run: RUN, worker: `ember-bench-${RUN}`, bucket: `ember-bench-${RUN}`, host, zoneId, startedAt: Date.now() });
  const inv = await acct.inventory();
  say(`preflight (read only): ${host} is free; ${dns.length} DNS records (hostnames ${dnsSummary(dns).hostnames} distinct), ${(await acct.customDomains(zoneId)).length} Custom Domains, wildcard ${free.wildcard}; totals`, inv.totals, "ember-bench-*", inv.emberBench, `API calls ${acct.apiCalls()}`);
  await acct.dispose();
  process.exit(0);
}

const st: State = { run: RUN, benchToken, worker: `ember-bench-${RUN}`, bucket: `ember-bench-${RUN}`, host: `ember-bench-${RUN}.${ZONE}`, startedAt: Date.now() };
assertBench(st.worker);
assertBench(st.bucket);
ev.meta = {
  run: RUN,
  mode: acct.kind,
  at: new Date().toISOString(),
  host: st.host,
  params: { TARGETS, ROUNDS, MEMO_ROUNDS, TTL_MS, SPACING_MS, ISO_TARGETS, IDLE_MS, EXPIRY_READS, BURST_CHUNK, expiresRound: EXPIRES_ROUND, onlyC4: ONLY_C4, fixedHost: FIXED_HOST_MODE },
  budget: BUDGET,
  plannedDoRequests: PLANNED_DO,
  tools: { dns: acct.kind === "fake" ? "fake" : "cf CLI", worker: acct.kind === "fake" ? "Miniflare" : "Cloudflare REST API (packages/cli CfClient)" },
};
say(`R-r1 ${acct.kind} run ${RUN}: Worker ${st.worker}, bucket ${st.bucket}, host ${st.host}`);
const release = FAKE ? () => {} : await heavyLock();
// The token was resolved before the lock wait, which can last long enough for it to expire: resolved again now.
if (!FAKE) {
  acct = await realAccount();
  secrets = [...secrets, ...acct.secrets()];
}
let failure: unknown = null;
let budgetStopped = false;
try {
  // 1. preflight (read only)
  st.zoneId = (await acct.zone(ZONE)).id;
  secrets.push(st.zoneId);
  st.dnsBefore = await acct.dnsRecords(st.zoneId);
  saveState(st);
  const free = await assertHostFree(st);
  ev.preflight = { inventoryBefore: await acct.inventory(), dnsBefore: dnsSummary(st.dnsBefore), hostFree: true, ...free };
  say(`preflight: ${st.host} is free (${free.dnsRecords} DNS records in the zone${free.wildcard ? ", a wildcard among them" : ""}); account totals`, ev.preflight.inventoryBefore.totals);
  flush();
  // 2. deploy
  const hosts = await deployAll(st);
  if (FIXED_HOST_MODE) {
    // 3–4. slice 2's fixed `.invalid` key: probes per host (workers.dev also matches the custom domain's head), rounds.
    ev.fixedHost = { probes: {}, rounds: {} };
    const custom = await fixedProbes("custom", hosts.custom);
    ev.fixedHost.probes.custom = { ...custom, own: undefined };
    ev.fixedHost.probes.workersDev = { ...(await fixedProbes("workersDev", hosts.workersDev, custom.own)), own: undefined };
    point("probes");
    flush();
    for (const h of ["custom", "workersDev"] as const) {
      ev.fixedHost.rounds[h] = await fixedRounds(h, hosts[h]);
      flush();
    }
  } else {
    // 3. probes
    ev.probes = {};
    for (const h of ["custom", "workersDev"] as const) ev.probes[h] = await probes(h, hosts[h]);
    point("probes");
    flush();
    // 4. C4
    ev.c4 = {};
    for (const h of ["custom", "workersDev"] as const) {
      ev.c4[h] = await c4(h, hosts[h]);
      flush();
    }
    // 5. isolates
    // workers.dev: the isolates step reads memo-only (no Cache API), and 200 concurrent requests go through fetch, not curl.
    if (!ONLY_C4) ev.isolates = await isolates(hosts.workersDev);
  }
  ev.counterCrossCheck = { readsFlaggedR2: Object.values(workerCounts).reduce((a, b) => a + b, 0), perKey: Object.keys(workerCounts).length };
} catch (e) {
  failure = e;
  budgetStopped = e instanceof BudgetStop;
  say(`${budgetStopped ? "BUDGET STOP" : e instanceof Aborted ? "ABORTED" : "FAILED"}: ${(e as Error).stack ?? e}`);
  ev.failure = { kind: budgetStopped ? "budget" : e instanceof Aborted ? "aborted" : "error", message: (e as Error).message };
} finally {
  ev.spent = { ...spent, apiCalls: acct.apiCalls(), wallMs: Date.now() - spent.startedAt };
  try {
    const left = await teardown(st);
    if (left.length) failure ??= new Error("teardown incomplete");
    if (left.length) ev.failure ??= { kind: "teardown", message: left.join(", ") };
  } catch (e) {
    say(`TEARDOWN FAILED: ${(e as Error).stack ?? e}`);
    failure ??= e;
  }
  verdict();
  flush();
}
try {
  if (!abort.signal.aborted) {
    if (acct.kind === "cloudflare") {
      say("analytics: waiting 2 minutes for R2 and DO analytics to land");
      await new Promise((r) => setTimeout(r, 120_000));
    }
    await analytics(st);
  }
} finally {
  rmSync(HDR_FILE, { force: true });
  release(); // the lock covers the whole run: teardown and analytics too
  await acct.dispose();
}
exitCode = abort.signal.aborted ? 130 : budgetStopped ? 3 : failure ? 1 : 0;
say(`exit ${exitCode}`);
flush();
process.exit(exitCode);
