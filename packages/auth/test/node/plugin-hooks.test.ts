/** `captureDatabaseHooks` (#235, M2 on PR #477): what it reads, and that the app's plugin objects are left as they were. */
import { betterAuth, type BetterAuthOptions, type BetterAuthPlugin } from "better-auth";
import { expect, it } from "vitest";
import { captureDatabaseHooks } from "../../src/plugin-hooks.ts";
import { writeFirstOf } from "../../src/shards/write-first.ts";

const before = async () => {};
const hooks = { user: { create: { before } } };
class Private {
  readonly id = "private";
  #n = 0;
  init() {
    this.#n++;
    return { options: { databaseHooks: hooks } };
  }
  inits = () => this.#n;
}
const optionsOf = (plugins: unknown[], o: Partial<BetterAuthOptions> = {}): BetterAuthOptions => ({ secret: "synthetic-secret-synthetic-secret-0123", baseURL: "http://localhost", logger: { disabled: true }, ...o, plugins: plugins as BetterAuthPlugin[] });
const start = async (options: BetterAuthOptions) => {
  const captured = captureDatabaseHooks(options);
  const auth = captured.start(() => betterAuth(options));
  return { captured, ctx: await auth.$context };
};

it("plugins' hooks in order, then the app's; the plugin objects are Better Auth's own and come back as they were", async () => {
  const own = { id: "own", init: async () => ({ options: { databaseHooks: hooks } }) };
  const sealed = Object.seal({ id: "sealed", init: () => ({ options: { databaseHooks: hooks } }) });
  const getter = Object.defineProperty({ id: "getter" }, "init", { configurable: true, get: () => () => undefined });
  const [init, sealedInit] = [own.init, sealed.init];
  const priv = new Private();
  const plugins = [priv, own, { id: "none" }, sealed, getter];
  const { captured, ctx } = await start(optionsOf(plugins, { databaseHooks: { session: {} } }));
  expect(captured.hooks().map((h) => h.source)).toEqual(["plugin:private", "plugin:own", "plugin:sealed", "user"]);
  expect(captured.missed).toEqual([]);
  expect(plugins.every((p) => (ctx.options.plugins as unknown[]).includes(p))).toBe(true);
  expect(priv.inits()).toBe(1);
  expect([own.init, sealed.init]).toEqual([init, sealedInit]);
  expect(Object.hasOwn(priv, "init")).toBe(false);
  expect(Object.getOwnPropertyDescriptor(getter, "init")!.get).toBeDefined();
});

it("two contexts starting at once over the same plugin object each get their own hooks", async () => {
  let n = 0;
  const shared = { id: "shared", init: async () => ({ options: { databaseHooks: { user: { create: { before: Object.assign(async () => {}, { n: ++n }) } } } } }) };
  const init = shared.init;
  const all = await Promise.all([start(optionsOf([shared])), start(optionsOf([shared]))]);
  expect(all.map(({ captured }) => (captured.hooks()[0]!.hooks.user!.create!.before as unknown as { n: number }).n)).toEqual([1, 2]);
  expect(shared.init).toBe(init);
});

it("an init that throws leaves the plugin as it was", async () => {
  const bad = { id: "bad", init: async () => Promise.reject(new Error("synthetic")) };
  const init = bad.init;
  await expect(start(optionsOf([bad]))).rejects.toThrow("synthetic");
  expect(bad.init).toBe(init);
});

it("a frozen plugin still starts; its hooks are known to be unknown", async () => {
  const frozen = Object.freeze({ id: "frozen", init: () => ({ options: { databaseHooks: hooks } }) });
  const { captured } = await start(optionsOf([frozen]));
  expect(captured.missed).toEqual(["frozen"]);
  // The router then never writes first: the hook may be an `account.create.before`.
  expect(writeFirstOf(captured)()).toBe(false);
});

it("writeFirst is off once an account.create.before hook is known, from a plugin or the app", async () => {
  const account = { account: { create: { before } } };
  const on = async (o: BetterAuthOptions) => writeFirstOf((await start(o)).captured)();
  expect(await on(optionsOf([new Private()]))).toBe(true);
  expect(await on(optionsOf([{ id: "p", init: () => ({ options: { databaseHooks: account } }) }]))).toBe(false);
  expect(await on(optionsOf([], { databaseHooks: account }))).toBe(false);
});
