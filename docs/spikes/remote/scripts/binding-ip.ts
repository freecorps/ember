// Does the visitor's address survive a service binding (#241)? `emberAuthReactStart({ fetch })` passes the edge's
// `cf-connecting-ip` on to Ember's Worker over one; Cloudflare's docs do not say whether it arrives.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/binding-ip.ts local    # Miniflare, seconds
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/binding-ip.ts remote   # Cloudflare, ~1 min
//
// Expected: `binding` says "visitor", and no case says "FORGED" but `raw*` (what a Worker does to itself).
// `remote` refuses while any `ember-bench-bip-*` Worker exists, uploads two and deletes both in a `finally`.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "../../../../packages/cli/node_modules/esbuild/lib/main.js";
import { Miniflare, convertV4MiniflareOptions } from "../../../../packages/cli/node_modules/miniflare/dist/src/index.js";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { workerForm } from "../../../../packages/cli/src/deploy/index.ts";

const MODE = process.argv[2];
if (MODE !== "local" && MODE !== "remote") throw new Error("usage: binding-ip.ts local|remote");
const TOKEN = randomBytes(24).toString("base64url");
const PREFIX = "ember-bench-bip-";
const [WEB, ECHO] = ["web", "echo"].map((role) => `${PREFIX}${randomBytes(3).toString("hex")}-${role}`) as [string, string];
const DATE = "2026-10-01";
// Between Workers of one account, `fetch` reaches a workers.dev address only as the public internet would.
const FLAGS = ["global_fetch_strictly_public"];
const bundle = await build({ entryPoints: [join(import.meta.dir, "../workers/binding-ip.ts")], bundle: true, format: "esm", target: "es2022", write: false, external: ["@tanstack/react-start/server"], define: { "process.env.NODE_ENV": '"production"' } });
// (`getToken` alone imports it, and it is not called here.)
const CODE = bundle.outputFiles[0]!.text.replace('import("@tanstack/react-start/server")', "Promise.reject()");

/** As a visitor who forges each header, but the one that the edge refuses to take. */
async function ask(base: string): Promise<{ status: number; result: unknown }> {
  const res = await fetch(base, { headers: { authorization: `Bearer ${TOKEN}`, "x-real-ip": "198.51.100.66", "x-forwarded-for": "198.51.100.66", "true-client-ip": "198.51.100.66" }, signal: AbortSignal.timeout(30_000) });
  return { status: res.status, result: res.status === 200 ? await res.json() : null };
}

let out: { status: number; result: unknown };
if (MODE === "local") {
  const one = (name: string, bindings: object, more: object = {}) => ({ name, modules: [{ type: "ESModule", path: "index.js", contents: CODE }], compatibilityDate: DATE, bindings, ...more });
  const echo = new Miniflare(convertV4MiniflareOptions({ workers: [one(ECHO, { ROLE: "echo" })], host: "127.0.0.1", port: 0 } as never));
  const ECHO_URL = (await echo.ready).origin;
  const web = new Miniflare(convertV4MiniflareOptions({ workers: [one(WEB, { ROLE: "web", TOKEN, ECHO_URL }, { serviceBindings: { ECHO } }), one(ECHO, { ROLE: "echo" })], host: "127.0.0.1", port: 0 } as never));
  try {
    out = await ask((await web.ready).href);
  } finally {
    await Promise.all([web.dispose(), echo.dispose()]);
  }
} else {
  const token = resolveToken();
  const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as { result?: Array<{ id: string }> };
  const account = accounts.result?.[0]?.id;
  if (!account) throw new Error("no account visible to the token (wrangler login?)");
  const cf = new CfClient({ accountId: account, token });
  const ours = async () => (await cf.call<Array<{ id: string }>>("GET", "/workers/scripts")).map((s) => s.id).filter((n) => n.startsWith(PREFIX));
  const before = await ours();
  if (before.length) throw new Error(`refusing: ${before.join(", ")} already exist(s)`);
  const { subdomain } = await cf.call<{ subdomain: string }>("GET", "/workers/subdomain");
  const put = async (name: string, bindings: object[]) => {
    const metadata = { main_module: "index.js", compatibility_date: DATE, compatibility_flags: FLAGS, bindings, observability: { enabled: false }, keep_bindings: [] };
    const r = await cf.request("PUT", `/workers/scripts/${name}`, workerForm(metadata as never, CODE));
    if (!r.success) throw new Error(`upload of ${name} failed: ${JSON.stringify(r.errors)}`);
    await cf.call("POST", `/workers/scripts/${name}/subdomain`, { enabled: true, previews_enabled: false });
  };
  const text = (name: string, value: string) => ({ type: "plain_text", name, text: value });
  try {
    await put(ECHO, [text("ROLE", "echo")]);
    await put(WEB, [text("ROLE", "web"), text("ECHO_URL", `https://${ECHO}.${subdomain}.workers.dev`), { type: "secret_text", name: "TOKEN", text: TOKEN }, { type: "service", name: "ECHO", service: ECHO }]);
    const complete = (r: typeof out) => r.status === 200 && Object.values(r.result as Record<string, { status?: number }>).every((x) => !x?.status);
    for (let i = 0; ; i++) {
      out = await ask(`https://${WEB}.${subdomain}.workers.dev/`).catch(() => ({ status: 0, result: null }));
      if (complete(out) || i >= 30) break; // a new workers.dev address takes a while to answer everywhere
      await new Promise((r) => setTimeout(r, 2_000));
    }
  } finally {
    for (const name of [WEB, ECHO]) await cf.request("DELETE", `/workers/scripts/${name}?force=true`).catch((e: unknown) => console.error(String(e)));
    console.log("left on the account:", await ours());
  }
}
console.log(JSON.stringify(out, null, 2));
const evidence = join(import.meta.dir, "../evidence");
mkdirSync(evidence, { recursive: true });
writeFileSync(join(evidence, `binding-ip${MODE === "local" ? "-local" : ""}.json`), `${JSON.stringify({ mode: MODE, at: new Date().toISOString(), compatibilityDate: DATE, ...out }, null, 2)}\n`);
