// The end of a test file while its objects go on (vitest.workerd-setup.mjs). The alarms of this file still run when it
// closes: without the setup file, nearly every run logs `Closing rpc while "resolve" was pending`, and some exit 1.
import { env } from "cloudflare:workers";
import { afterEach, expect, test, vi } from "vitest";
import { endFile } from "../../../../vitest.workerd-setup.mjs";
import type { Ticker } from "./worker.ts";

const { TICKER } = env as unknown as { TICKER: DurableObjectNamespace<Ticker> };
const worker = (globalThis as unknown as { __vitest_worker__: { rpc: object } }).__vitest_worker__;

/** How many times Vitest is asked where a module is while `run` goes on. */
async function asked(run: () => Promise<unknown>): Promise<number> {
  const { rpc } = worker;
  let count = 0;
  worker.rpc = new Proxy(rpc, {
    get(target, key) {
      if (key === "resolve") count++;
      return Reflect.get(target, key);
    },
  });
  try {
    await run();
    return count;
  } finally {
    worker.rpc = rpc;
  }
}

afterEach(() => endFile(false));

test("an object asks Vitest for the main module at each call, and for nothing once the file has ended", async () => {
  const quiet = TICKER.getByName("quiet");
  const calls = async () => { for (let i = 0; i < 3; i++) expect(await quiet.ticks).toBe(0); };
  // (If this is 0, the plugin or Vitest no longer asks, and the setup file can go.)
  expect(await asked(calls)).toBe(3);
  await endFile();
  expect(await asked(calls)).toBe(0);
  await endFile(false);
  expect(await asked(calls)).toBe(3);
});

test("the objects go on after the end of the file", async () => {
  const names = Array.from({ length: 40 }, (_, i) => `ticker ${i}`);
  await Promise.all(names.map((name) => TICKER.getByName(name).start()));
  await endFile();
  const before = await TICKER.getByName(names[0]!).ticks;
  await vi.waitFor(async () => expect(await TICKER.getByName(names[0]!).ticks).toBeGreaterThan(before + 2), { timeout: 20_000 });
});
