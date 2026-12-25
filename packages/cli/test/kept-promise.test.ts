// What a module may keep between requests on Workers, by which `ember migrate convex` decides (module-state.ts `startsPromise`): a
// Promise goes on only with the request that started it, so one that is not settled by the time that request is over never is, and
// who asks later waits for good, with no error. What it gives may be kept. Here on workerd itself: where a row that says "never"
// begins to say "ok", the platform has changed, and the rule may be asked again.
//
// Nothing here goes by the clock. "never": a load that is the same and was begun later, once the first request is over and what it
// waited for has come, is done, three times in a row, and the kept one is not. "ok" is waited for as long as it takes.
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const LOADS = `
const importKey = (raw) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt"]);
export const oneStep = () => importKey(new Uint8Array(32));
export const twoSteps = async () => await importKey(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("secret")));
export const fetched = async (env, id) => { await (await env.SLOW.fetch("http://slow/" + id)).text(); return await twoSteps(); };
export const refused = async () => { await scheduler.wait(1); return await twoSteps(); };
`;
/** A module that starts Promises as it loads. */
const READY = `import { refused, twoSteps } from "./loads.js";\nexport const ready = twoSteps();\nexport const io = refused();\nio.catch(() => {});\n`;
const MAIN = `
import { DurableObject } from "cloudflare:workers";
import * as loads from "./loads.js";
import { io, ready } from "./ready.js";
const kept = {};
const make = { ...loads, atLoad: () => ready, ioAtLoad: () => io, atImport: async () => (await import("./later.js")).ready, atCut: async () => (await import("./cut.js")).ready };
const ways = {
  promise: (id, load) => (kept[id] ??= load()),
  value: async (id, load) => { if (!kept[id]) kept[id] = { key: await load() }; return kept[id].key; },
};
async function handle(request, env, ctx) {
  const [, , way, what, id, how] = new URL(request.url).pathname.split("/");
  const key = ways[way](id, () => make[what](env, id));
  if (how === "answers") return new Response("answered");
  if (how === "aborts") { ctx.abort("over"); return new Response("not seen"); }
  if (how === "looks") {
    let isDone = false;
    key.then(() => { isDone = true; }, () => { isDone = true; });
    for (let i = 0; i < 3; i++) { await (loads[what] ?? loads.twoSteps)(env, "own"); await scheduler.wait(0); }
    if (!isDone) return new Response("never");
  }
  try {
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: new Uint8Array(12) }, await key, new Uint8Array(1));
    return new Response("ok");
  } catch (e) { return new Response(String(e.message)); }
}
export class Room extends DurableObject { fetch(request) { return handle(request, this.env, this.ctx); } }
export default { fetch(request, env, ctx) {
  const at = new URL(request.url).pathname.split("/")[1];
  return at === "worker" ? handle(request, env, ctx) : env.ROOM.get(env.ROOM.idFromName(at)).fetch(request);
} };`;

const PLACES = [["worker", "worker"], ["a", "a"], ["a", "b"], ["worker", "a"], ["a", "worker"]] as const;
// (A Worker of one file, and one whose modules are split: `workerCompatibilityFlags`.)
describe.each([[["nodejs_compat"]], [["nodejs_compat", "new_module_registry"]]])("with %s", (compatibilityFlags) => {
  let mf: Miniflare;
  /** What the loads of an id wait for, until the test opens it. */
  const gates = new Map<string, { until: Promise<void>; open: () => void }>();
  beforeAll(async () => {
    mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: Object.entries({ "main.js": MAIN, "loads.js": LOADS, "ready.js": READY, "later.js": READY, "cut.js": READY }).map(([path, contents]) => ({ type: "ESModule" as const, path, contents })),
        compatibilityDate: "2026-10-01",
        compatibilityFlags,
        durableObjects: { ROOM: { className: "Room", useSQLite: true } },
        serviceBindings: { SLOW: async (request: { url: string }) => { await gates.get(new URL(request.url).pathname.slice(1))?.until; return new Response("x") as never; } },
      }),
    );
    await mf.ready;
  }, 60_000);
  afterAll(() => mf?.dispose());

  let n = 0;
  /** What the second request finds, once the first has started it and is over by `how`. */
  async function second(way: string, what: string, how: string, [from, to]: readonly [string, string], says: string): Promise<string> {
    const id = `k${n++}`;
    // (Objects of its own: an abort ends every request of its object.)
    const ask = async (at: string, by: string) => await (await mf.dispatchFetch(`http://x/${at === "worker" ? at : id + at}/${way}/${what}/${id}/${by}`)).text();
    if (how === "together") return [...new Set(await Promise.all([ask(from, "waits"), ask(to, "waits"), ask(to, "waits")]))].join();
    let open = (): void => {};
    if (how !== "waits") gates.set(id, { until: new Promise((done) => (open = done)), open: () => open() });
    const first = await ask(from, how);
    expect(first).not.toBe("not seen");
    open();
    return await ask(to, says === "never" ? "looks" : "waits");
  }
  const found = async (way: string, what: string, how: string, says: readonly string[]) => expect([how, await Promise.all(PLACES.map((at, i) => second(way, what, how, at, says[i]!)))]).toEqual([how, says]);
  const all = (says: string) => PLACES.map(() => says);

  it.each([
    // One call of WebCrypto is settled as it is made, and two are before the event loop goes on: no other request comes between.
    ["promise", "oneStep", { waits: "ok", together: "ok", answers: "ok", aborts: "ok" }],
    ["promise", "twoSteps", { waits: "ok", together: "ok", answers: "ok", aborts: "never" }],
    ["promise", "fetched", { waits: "ok", together: "ok", aborts: "never" }],
    ["value", "twoSteps", { waits: "ok", together: "ok", answers: "ok", aborts: "ok" }],
    ["value", "fetched", { waits: "ok", together: "ok", answers: "ok", aborts: "ok" }],
    // `const ready = load()` at the top of a module is of no request.
    ["promise", "atLoad", { waits: "ok", together: "ok", answers: "ok", aborts: "ok" }],
  ] as const)("a %s of %s", async (way, what, rows) => {
    for (const [how, says] of Object.entries(rows)) await found(way, what, how, all(says));
  });
  it("a promise of a `fetch`, whose request answered first", async () => {
    // (The requests of one object share what they wait for, as long as it lives. Those of a Worker do not.)
    await found("promise", "fetched", "answers", ["never", "ok", "ok", "never", "ok"]);
  });
  it("what waits for more than WebCrypto as a module loads is refused, and says so", async () => {
    for (const how of ["waits", "answers", "aborts"]) expect(await second("promise", "ioAtLoad", how, ["worker", "a"], "")).toMatch(/^Disallowed operation called within global scope/);
  });
  it("a promise that a module starts as it is imported by a call", async () => {
    for (const how of ["waits", "together", "answers"]) await found("value", "atImport", how, all("ok"));
    // (Ember puts a module that has only actions behind an `import()`. A context that is over in the very turn of the first one takes the
    // Promises of the module with it, with the new registry. Ember aborts one only in the maintenance of a shard, so the codemod has no item for it.)
    const says = compatibilityFlags.includes("new_module_registry") ? "never" : "ok";
    expect(await second("value", "atCut", "aborts", ["worker", "a"], says)).toBe(says);
  });
});
