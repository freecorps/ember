// R27 (#597): the driver of ../workers/pending-call.js. The plan and the rule are in ../pending-call-r27.md (written
// before the run).
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/pending-call.ts local    # Miniflare, ~10 s
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/pending-call.ts remote   # Cloudflare, ~6 min
//
// `remote` refuses while any `ember-bench-pend-r27-*` Worker exists, uploads two (one per compatibility date) with the
// CLI's `CfClient`, runs the cases, deletes both in a `finally` and lists what is left of the prefix.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { workerForm } from "../../../../packages/cli/src/deploy/index.ts";
import { Miniflare, convertV4MiniflareOptions } from "../../../../packages/cli/node_modules/miniflare/dist/src/index.js";

const MODE = process.argv[2];
if (MODE !== "local" && MODE !== "remote") throw new Error("usage: pending-call.ts local|remote");
const LOCAL = MODE === "local";
const EVIDENCE = join(import.meta.dir, "../evidence");
const CODE = readFileSync(join(import.meta.dir, "../workers/pending-call.js"), "utf8");
const TOKEN = randomBytes(24).toString("base64url"); // memory only: the Workers' secret and our bearer
const PREFIX = "ember-bench-pend-r27-";
const RUN = `${PREFIX}${randomBytes(3).toString("hex")}`;
/** The day before pending calls keep an object alive by default, and the day it starts. */
const DATES = { old: "2026-09-30", new: "2026-10-01" } as const;
type Side = keyof typeof DATES;
const SIDES = Object.keys(DATES) as Side[];
const WAITS = LOCAL ? [2_000] : [5_000, 30_000, 120_000, 240_000];
const HOW = ["floating", "waitUntil", "awaited"] as const;
const OBJECTS = LOCAL ? 1 : 3;
const MARGIN = LOCAL ? 1_500 : 30_000;

let redact = (t: string) => t;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const base = {} as Record<Side, string>;
async function call(side: Side, path: string, body?: unknown): Promise<any> {
  const res = await fetch(base[side] + path, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000) });
  if (res.status !== 200) throw new Error(`${path}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  return res.json();
}

type Entry = { what: string; boot: string; at: number; note: string | null };
/** One object: armed, left alone until its call has had time to end, read once. */
async function one(side: Side, how: (typeof HOW)[number], ms: number, i: number) {
  const o = `${how}-${ms}-${i}-${RUN.slice(-6)}`;
  await call(side, `/arm?o=${o}`, { how, ms });
  await sleep(ms + MARGIN);
  const { log, ended } = (await call(side, `/read?o=${o}`)) as { log: Entry[]; ended: number | null };
  const at = (what: string) => log.find((e) => e.what === what);
  const [sent, answer] = [at("sent"), at("answered") ?? at("failed")];
  return {
    side, how, ms, i,
    answer: answer?.what ?? null,
    answerMs: sent && answer ? answer.at - sent.at : null,
    sameInstance: sent && answer ? sent.boot === answer.boot : null,
    alarmMs: sent && at("alarm returned") ? at("alarm returned")!.at - sent.at : null,
    secondTurnMs: sent && at("second turn") ? at("second turn")!.at - sent.at : null,
    calleeEndedMs: sent && ended ? ended - sent.at : null,
    boots: log.filter((e) => e.what === "boot").length,
    log,
  };
}

const ours = async (cf: CfClient) => (await cf.call<Array<{ id: string }>>("GET", "/workers/scripts")).map((s) => s.id).filter((n) => n.startsWith(PREFIX));

const ev: Record<string, unknown> = { mode: MODE, startedAt: new Date().toISOString(), dates: DATES };
const mf: Miniflare[] = [];
let cf: CfClient | null = null;
try {
  if (LOCAL) {
    for (const side of SIDES) {
      const m = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: `pending-${side}`, modules: [{ type: "ESModule", path: "index.js", contents: CODE }], compatibilityDate: DATES[side], durableObjects: { PROBE: { className: "Probe", useSQLite: true }, SLOW: { className: "Slow", useSQLite: true } }, bindings: { TOKEN } }], host: "127.0.0.1", port: 0 } as never));
      mf.push(m);
      base[side] = (await m.ready).href.replace(/\/$/, "");
    }
  } else {
    const token = resolveToken();
    const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as { result?: Array<{ id: string }> };
    const account = accounts.result?.[0]?.id;
    if (!account) throw new Error("no account visible to the token (wrangler login?)");
    const client = new CfClient({ accountId: account, token });
    const before = await ours(client);
    if (before.length) throw new Error(`refusing: ${before.join(", ")} already exist(s)`);
    cf = client; // from here on, the `finally` deletes
    const subdomain = (await cf.call<{ subdomain: string }>("GET", "/workers/subdomain")).subdomain;
    redact = (t) => t.split(account).join("<ACCOUNT_ID>").split(subdomain).join("<subdomain>");
    for (const side of SIDES) {
      const name = `${RUN}-${side}`;
      const metadata = {
        main_module: "index.js",
        compatibility_date: DATES[side],
        compatibility_flags: [],
        bindings: [
          { type: "durable_object_namespace", name: "PROBE", class_name: "Probe" },
          { type: "durable_object_namespace", name: "SLOW", class_name: "Slow" },
          { type: "secret_text", name: "TOKEN", text: TOKEN },
        ],
        exports: { Probe: { type: "durable-object", storage: "sqlite", state: "created" }, Slow: { type: "durable-object", storage: "sqlite", state: "created" } },
        observability: { enabled: false },
        keep_bindings: [],
      };
      const r = await cf.request("PUT", `/workers/scripts/${name}`, workerForm(metadata as never, CODE));
      if (!r.success) throw new Error(`upload of ${name} failed: ${JSON.stringify(r.errors)}`);
      await cf.call("POST", `/workers/scripts/${name}/subdomain`, { enabled: true, previews_enabled: false });
      base[side] = `https://${name}.${subdomain}.workers.dev`;
    }
    for (const side of SIDES) {
      for (let i = 0; !(await call(side, "/").then(() => true, () => false)); i++) {
        if (i >= 60) throw new Error(`${side}: not reachable`);
        await sleep(2_000);
      }
    }
  }
  const rows = await Promise.all(SIDES.flatMap((side) => HOW.flatMap((how) => WAITS.flatMap((ms) => Array.from({ length: OBJECTS }, (_, i) => one(side, how, ms, i).catch((e: unknown) => ({ side, how, ms, i, error: String(e) })))))));
  ev.rows = rows;
  for (const r of rows) console.log(redact(JSON.stringify({ ...r, log: undefined })));
} finally {
  await Promise.all(mf.map((m) => m.dispose()));
  if (cf) {
    for (const side of SIDES) await cf.request("DELETE", `/workers/scripts/${RUN}-${side}?force=true`).catch((e: unknown) => console.error(String(e)));
    ev.left = await ours(cf);
    console.log("left on the account:", ev.left);
  }
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, `pending-call-r27${LOCAL ? "-local" : ""}.json`), `${redact(JSON.stringify(ev, null, 2))}\n`);
}
