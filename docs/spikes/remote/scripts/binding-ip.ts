// Whose address does Ember's auth see behind a TanStack Start app (#241)? `emberAuthReactStart({ fetch })` passes the
// edge's `cf-connecting-ip` on to Ember's Worker over a service binding, and Cloudflare's docs do not say whether it
// arrives. And a visitor who writes such headers themselves must not get to choose the address, by any way.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/binding-ip.ts local    # Miniflare, seconds
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/binding-ip.ts remote   # Cloudflare, ~1 min
//
// Two Workers (../workers/binding-ip.ts): `web` with the shipped handler, `echo` in the auth Worker's place. Two
// visitors, three requests each: `usual` forges `x-real-ip`, `x-forwarded-for` and `true-client-ip`; `forger` also
// `cf-connecting-ip`. `web` asks `echo` by three ways: `binding` (`fetch` is the service binding), `internet` (no
// `fetch`), `mistaken` (a `fetch` that is no binding).
//
// THE RULES, written before the first remote run (`judge` below is them in code). Fail wins over undecided, and
// undecided over pass.
//
// 1. `forged`: nobody chooses the address that the auth Worker sees.
//    fail       any of the four headers is FORGED in `echo`, by any of the three ways, for any visitor; or `web` itself
//               got a forged `cf-connecting-ip` from the edge.
//    undecided  a way without an answer; the `usual` visitor not answered; or `control` (a forged `x-real-ip` that `web`
//               itself sends over the binding) not seen as FORGED: then the probe cannot see a forgery.
//    pass       otherwise. The edge may also refuse the `forger` before `web` runs (no `x-bip` header on a 4xx).
// 2. `kept`: over the binding the auth Worker sees the visitor's address.
//    fail       `binding` says anything but "visitor" for `cf-connecting-ip` in one answer: the README's "The visitor's
//               address" and the option's comment are then wrong. No hole: the rate limits count all visitors as one.
//    undecided  `web` was not given `request.cf` and a `cf-connecting-ip` by the edge, or there is no answer.
//    pass       otherwise.
// Told and not judged: whose address `internet` and `mistaken` arrive with (for the README), the `*Raw*` rows, `gzip`.
// It is about workers.dev addresses of one account; two zones of an app's own are not tried.
// `local` has no edge in front, so `forger` is not judged there: whatever Miniflare does with that header is its own.
//
// `remote` works on the one account named FreeCorps, or on none. It refuses while any `ember-bench-bip-*` Worker exists,
// uploads two, deletes both (after an error or a signal too) and lists the account until none is left. It exits with 1
// unless both rules pass and nothing is left (stopped by a signal: 1, or 3 when something is left).
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { build } from "../../../../packages/cli/node_modules/esbuild/lib/main.js";
import { Miniflare, convertV4MiniflareOptions } from "../../../../packages/cli/node_modules/miniflare/dist/src/index.js";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { workerForm } from "../../../../packages/cli/src/deploy/index.ts";
import { FORGED, NAMES } from "../workers/binding-ip.ts";

const MODE = process.argv[2];
if (MODE !== "local" && MODE !== "remote") throw new Error("usage: binding-ip.ts local|remote");
const TOKEN = randomBytes(24).toString("base64url");
const PREFIX = "ember-bench-bip-";
const [WEB, ECHO] = ["web", "echo"].map((role) => `${PREFIX}${randomBytes(3).toString("hex")}-${role}`) as [string, string];
const DATE = "2026-10-01";
// Between Workers of one account, `fetch` reaches a workers.dev address only as the public internet would.
const FLAGS = ["global_fetch_strictly_public"];
const bundle = await build({ stdin: { contents: 'export { default } from "../workers/binding-ip.ts";', resolveDir: import.meta.dir, loader: "ts" }, bundle: true, format: "esm", target: "es2022", write: false, external: ["@tanstack/react-start/server"], define: { "process.env.NODE_ENV": '"production"' } });
// (`getToken` alone imports it, and it is not called here.)
const CODE = bundle.outputFiles[0]!.text.replace('import("@tanstack/react-start/server")', "Promise.reject()");

type Way = Partial<Record<(typeof NAMES)[number], string>> & { status?: number; cf?: boolean };
type Seen = Record<"asked" | "binding" | "internet" | "mistaken" | "control" | "bindingRaw" | "internetRaw" | "internetRawRealIp", Way> & { gzip: string };
interface Asked {
  visitor: "usual" | "forger";
  status: number;
  /** `web` ran. */
  web: boolean;
  seen: Seen | null;
}
async function ask(base: string, visitor: Asked["visitor"]): Promise<Asked> {
  const names = NAMES.filter((n) => visitor === "forger" || n !== "cf-connecting-ip");
  const res = await fetch(base, { headers: { authorization: `Bearer ${TOKEN}`, ...Object.fromEntries(names.map((n) => [n, FORGED])) }, signal: AbortSignal.timeout(30_000) }).catch(() => null);
  const web = res?.headers.get("x-bip") === "web";
  return { visitor, status: res?.status ?? 0, web, seen: web ? ((await res!.json()) as Seen) : null };
}
const WAYS = ["binding", "internet", "mistaken"] as const;
const complete = (a: Asked) => !!a.seen && WAYS.every((w) => a.seen![w].status === undefined);
async function rounds(base: string): Promise<Asked[]> {
  const all: Asked[] = [];
  for (let i = 0; i < 3; i++) for (const visitor of ["usual", "forger"] as const) all.push(await ask(base, visitor));
  return all;
}

type Verdict = "pass" | "fail" | "undecided";
/** The rules of the head of this file. */
function judge(all: readonly Asked[]): { forged: Verdict; kept: Verdict } {
  const judged = MODE === "local" ? all.filter((a) => a.visitor === "usual") : all;
  const seen = judged.flatMap((a) => (a.seen ? [a.seen] : []));
  const refused = (a: Asked) => a.visitor === "forger" && !a.web && a.status >= 400 && a.status < 500;
  const forged = seen.some((s) => s.asked["cf-connecting-ip"] === "FORGED" || WAYS.some((w) => NAMES.some((n) => s[w][n] === "FORGED")));
  const blind = !judged.length || judged.some((a) => !complete(a) && !refused(a)) || seen.some((s) => s.control["x-real-ip"] !== "FORGED");
  const given = seen.filter((s) => s.asked.cf && s.asked["cf-connecting-ip"] !== "none" && s.binding.status === undefined);
  const lost = given.some((s) => s.binding["cf-connecting-ip"] !== "visitor");
  return {
    forged: forged ? "fail" : blind ? "undecided" : "pass",
    kept: lost ? "fail" : !given.length || given.length < seen.length || judged.some((a) => !a.seen && !refused(a)) ? "undecided" : "pass",
  };
}

let out: Asked[] = [];
let left: string[] = [];
if (MODE === "local") {
  const one = (name: string, bindings: object, more: object = {}) => ({ name, modules: [{ type: "ESModule", path: "index.js", contents: CODE }], compatibilityDate: DATE, bindings, ...more });
  const echo = new Miniflare(convertV4MiniflareOptions({ workers: [one(ECHO, { ROLE: "echo" })], host: "127.0.0.1", port: 0 } as never));
  const ECHO_URL = (await echo.ready).origin;
  const web = new Miniflare(convertV4MiniflareOptions({ workers: [one(WEB, { ROLE: "web", TOKEN, ECHO_URL }, { serviceBindings: { ECHO } }), one(ECHO, { ROLE: "echo" })], host: "127.0.0.1", port: 0 } as never));
  try {
    out = await rounds((await web.ready).href);
  } finally {
    await Promise.all([web.dispose(), echo.dispose()]);
  }
} else {
  const token = resolveToken();
  const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as { result?: Array<{ id: string; name: string }> };
  const named = (accounts.result ?? []).filter((a) => /freecorps/i.test(a.name));
  if (named.length !== 1) throw new Error(`refusing to pick a Cloudflare account: ${accounts.result?.length ?? 0} visible, ${named.length} named FreeCorps`);
  const account = named[0]!.id;
  const cf = new CfClient({ accountId: account, token });
  const ours = async () => (await cf.call<Array<{ id: string }>>("GET", "/workers/scripts")).map((s) => s.id).filter((n) => n.startsWith(PREFIX));
  const before = await ours();
  if (before.length) throw new Error(`refusing: ${before.join(", ")} already exist(s)`);
  const { subdomain } = await cf.call<{ subdomain: string }>("GET", "/workers/subdomain");
  let ended: Promise<void> | undefined;
  const put = async (name: string, bindings: object[]) => {
    if (ended) throw new Error("stopped: nothing more is uploaded");
    const metadata = { main_module: "index.js", compatibility_date: DATE, compatibility_flags: FLAGS, bindings, observability: { enabled: false }, keep_bindings: [] };
    const r = await cf.request("PUT", `/workers/scripts/${name}`, workerForm(metadata as never, CODE));
    if (!r.success) throw new Error(`upload of ${name} failed: ${JSON.stringify(r.errors)}`);
    await cf.call("POST", `/workers/scripts/${name}/subdomain`, { enabled: true, previews_enabled: false });
  };
  const text = (name: string, value: string) => ({ type: "plain_text", name, text: value });
  // One end, whatever comes first: the run's, an error, or a signal (Miniflare's own listener would exit at once).
  const end = () =>
    (ended ??= (async () => {
      const remove = async (names: readonly string[]) => {
        for (const name of names) await cf.request("DELETE", `/workers/scripts/${name}?force=true`).catch((e: unknown) => console.error(String(e)));
      };
      await remove([WEB, ECHO]);
      // Twice in a row with nothing: an upload that was on its way when a signal came may land after the first look.
      for (let i = 0, none = 0; i < 6 && none < 2; i++) {
        if (i) await new Promise((r) => setTimeout(r, 2_000));
        left = (await ours()).filter((n) => n === WEB || n === ECHO);
        none = left.length ? 0 : none + 1;
        await remove(left);
      }
      left = await ours();
      console.log("left on the account:", left);
    })());
  const stopped = (signal: string) => {
    console.error(`${signal}: deleting the two Workers first`);
    end().then(
      () => process.exit(left.length ? 3 : 1),
      (e: unknown) => (console.error(`verify the account by hand (${PREFIX}*):`, e), process.exit(3)),
    );
  };
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeAllListeners(signal).on(signal, () => stopped(signal));
  try {
    await put(ECHO, [text("ROLE", "echo")]);
    await put(WEB, [text("ROLE", "web"), text("ECHO_URL", `https://${ECHO}.${subdomain}.workers.dev`), { type: "secret_text", name: "TOKEN", text: TOKEN }, { type: "service", name: "ECHO", service: ECHO }]);
    const base = `https://${WEB}.${subdomain}.workers.dev/`;
    // (A new workers.dev address takes a while to answer everywhere.)
    for (let i = 0; i < 30 && !complete(await ask(base, "usual")); i++) await new Promise((r) => setTimeout(r, 2_000));
    out = await rounds(base);
  } finally {
    await end();
  }
}
const verdict = judge(out);
console.log(JSON.stringify({ verdict, asked: out }, null, 2));
const evidence = join(import.meta.dir, "../evidence");
mkdirSync(evidence, { recursive: true });
writeFileSync(join(evidence, `binding-ip${MODE === "local" ? "-local" : ""}.json`), `${JSON.stringify({ mode: MODE, at: new Date().toISOString(), compatibilityDate: DATE, verdict, left, asked: out }, null, 2)}\n`);
if (left.length || Object.values(verdict).some((v) => v !== "pass")) process.exitCode = 1;
