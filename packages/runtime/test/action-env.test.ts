// `ctx.env` is one object for all the actions of an isolate, so an app may keep a client by it (a WeakMap keyed by env).
import { env } from "cloudflare:test";
import { defineApp, v } from "@freecorps/ember-server";
import { expect, it } from "vitest";
import { ActionRunner, type EmberConfig, type ShardApi } from "../src/index.ts";
import { config } from "./worker.ts";
import { shardStub } from "./helpers.ts";

const runner = (c: EmberConfig, e: object) => new ActionRunner(c, e as never, (s) => shardStub(s) as unknown as ShardApi);

it.each([
  ["with declared vars", { ...config, app: defineApp({ env: { SHELF_KEY: v.string() } }) } as EmberConfig],
  ["without", config],
])("ctx.env is the same object in two actions, %s", (_what, c) => {
  const bound = { ...env, SHELF_KEY: "k1" };
  const first = runner(c, bound).ctx("global:main", null).env;
  // Another runner, as another request has, and another shard.
  expect(runner(c, bound).ctx("org:two", null).env).toBe(first);
  expect(first.SHELF_KEY).toBe("k1");
  // Another env never shares it.
  const other = runner(c, { ...env, SHELF_KEY: "k2" }).ctx("global:main", null).env;
  expect(other).not.toBe(first);
  expect(other.SHELF_KEY).toBe("k2");
});
