// Set up of the test files that share a process (vitest.config.ts): one after another in it, so that TypeScript, Convex's packages and
// the declarations they are checked against are loaded once for all of them, and not for each. Everything else is as in a process of
// their own: each file has the modules of `src` and `test` anew, and one that leaves something of the process changed fails here.
import ts from "typescript";
import { afterAll, expect, vi } from "vitest";

const KEPT = Symbol.for("ember.test.parsed-declarations");
const inProcess = process as { [KEPT]?: typeof import("../src/shared-sources.ts").parsed };

vi.resetModules();
// What a file has parsed is the next one's too, while it is the same on disk (test/shared-sources.test.ts): not its own apps' packages.
const { parsed } = await import("../src/shared-sources.ts");
for (const [key, file] of inProcess[KEPT] ?? []) if (!key.includes("/packages/cli/.tmp/")) parsed.set(key, file);
inProcess[KEPT] = parsed;

/** What appears on the global object with no test's doing: Node's own `fetch`, and what copies of Ember's packages share. */
const SHARED_BY_ALL = /^globalThis\.Symbol\((undici\.globalDispatcher\.\d|ember\.(syncRun|moduleEnv|cli\.authTodos))\)$/;
/** Ember's between two runs: no function runs, no module is evaluated. (`ember.cli.authTodos` is by the path of a file: no two test files have one in common.) */
const AT_REST: Record<string, object> = {
  "ember.syncRun": { running: null, fn: "", refused: null },
  "ember.moduleEnv": { source: null, placeholders: false, section: null, fn: "" },
};

/** What modules have in common beyond themselves, by name. */
function processState(): Map<string, unknown> {
  const state = new Map<string, unknown>([["the working directory", process.cwd()]]);
  const of = (name: string, object: object) => {
    for (const key of Reflect.ownKeys(object)) {
      const d = Object.getOwnPropertyDescriptor(object, key)!;
      state.set(`${name}.${String(key)}`, d.get ?? d.value);
    }
  };
  of("process.env", { ...process.env });
  of("globalThis", globalThis);
  of("console", console);
  of("ts", ts);
  of("ts.sys", ts.sys);
  for (const c of [Object, Array, Function, String, Number, Map, Set, WeakMap, WeakSet, Promise, Date, RegExp, Error, JSON, Math]) of(c === JSON ? "JSON" : c === Math ? "Math" : (c as { name: string }).name, c);
  for (const c of [Object, Array, Function, String, Map, Set, WeakMap, Promise, Date, RegExp, Error]) of(`${c.name}.prototype`, c.prototype as object);
  for (const event of ["exit", "beforeExit", "uncaughtException", "unhandledRejection", "warning", "SIGINT", "SIGTERM"]) state.set(`the listeners of ${event}`, process.listenerCount(event));
  return state;
}
const before = processState();
afterAll(() => {
  const after = processState();
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((k) => !SHARED_BY_ALL.test(k) && (before.has(k) !== after.has(k) || !Object.is(before.get(k), after.get(k))));
  expect(changed, "left changed for the test files that run after this one in its process: undo it, or give the file a process of its own (LEAVE_SOMETHING in vitest.config.ts)").toEqual([]);
  for (const [name, rest] of Object.entries(AT_REST)) {
    const slot = (globalThis as unknown as Record<symbol, object | undefined>)[Symbol.for(name)];
    if (slot) expect(slot, name).toMatchObject(rest);
  }
});
