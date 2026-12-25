// #243, next to cold-shard.ts: how long the built Worker takes to be parsed and evaluated, which workerd's clock does not
// say (it stands still in the global scope). V8 of Node, one process per sample, with stubs for `cloudflare:*`.
//
//   node docs/spikes/local-bench/cold-shard-eval.mjs <main.js>...
import { execFileSync } from "node:child_process";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

if (process.argv[2] === "--one") {
  const stub = "export class DurableObject {} export class WorkerEntrypoint {} export class WorkflowEntrypoint {} export class RpcTarget {} export class RpcStub {} export class EmailMessage {} export const env = {}; export const exports = {}; export const waitUntil = () => {}; export const connect = () => {}; export default {};";
  registerHooks({
    resolve: (s, c, next) => (s.startsWith("cloudflare:") ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true } : next(s, c)),
  });
  await import("cloudflare:workers");
  const t = performance.now();
  await import(pathToFileURL(process.argv[3]).href);
  console.log(performance.now() - t);
  process.exit(0);
}
for (const main of process.argv.slice(2)) {
  const xs = Array.from({ length: Number(process.env.N ?? 15) }, () => Number(execFileSync(process.execPath, [fileURLToPath(import.meta.url), "--one", main], { encoding: "utf8" }))).sort((a, b) => a - b);
  console.log(`${main.split("/").slice(-4).join("/")}: median ${xs[xs.length >> 1].toFixed(1)} ms (${xs[0].toFixed(1)} to ${xs.at(-1).toFixed(1)}, n ${xs.length})`);
}
