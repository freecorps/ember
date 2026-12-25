import { afterAll } from "vitest";

/*
 * Setup file of every suite using @cloudflare/vitest-plugin (`workerdTest`): once a test file has ended, its Durable
 * Objects ask Vitest for nothing.
 *
 * For each alarm, fetch or RPC that reaches an object (or the Worker), the plugin imports the main module again, and for
 * each import, also of a loaded module, Vitest's module runner sends a `resolve` to the main process. What is pending when
 * the file closes is rejected, so an alarm due at that moment fails a run whose tests all passed
 * (`Closing rpc while "resolve" was pending`). From the file's last hook on, such an import gets the module that is loaded.
 *
 * Nothing is stopped, no alarm is deleted and no error is caught: with `isolate: false` the next file goes on with the same
 * objects, and an error that one of them raises still fails the run.
 */
const pool = globalThis.__vitest_worker__?.providedContext?.cloudflarePoolOptions;
const runner = globalThis.__vitest_mocker__?.moduleRunner;
if (typeof pool !== "string" || typeof runner?.import !== "function") {
  throw new Error("vitest.workerd-setup.mjs does not know this version of @cloudflare/vitest-plugin or Vitest: see importModule() in the plugin's dist/worker/lib/cloudflare/test-internal.mjs");
}
const { main } = JSON.parse(pool);

let ended = false;
let loaded;
const loading = new Set();

// With `isolate: false` this file runs again for each test file, maybe on the same runner.
delete runner.import;
const load = runner.import.bind(runner);
runner.import = (id) => {
  if (id !== main) return load(id);
  if (ended && loaded !== undefined) return Promise.resolve(loaded);
  const module = (async () => {
    try {
      return (loaded = await load(id));
    } finally {
      loading.delete(module);
    }
  })();
  loading.add(module);
  return module;
};

/** From here on (`true`), or no longer (`false`), an object's turn starts without asking Vitest. For test/file-end of packages/testing. */
export async function endFile(end = true) {
  ended = end;
  await Promise.allSettled(loading);
}

// The first hook registered is the last to run, after the file's own.
afterAll(() => endFile());
