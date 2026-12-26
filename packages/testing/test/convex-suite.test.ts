// What Convex suites do with `convexTest` besides calling functions: they mock a module of the functions folder, leave vars unset,
// compare whole answers, read an error's message, and take a file's hash from its URL.
import { AppError, defineSchema, defineTable, unsafeRef, v } from "@freecorps/ember-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { convexTest } from "../src/convex-test.ts";
import { emberTest } from "../src/index.ts";
import * as orders from "./fixtures/shop/orders.ts";
import * as prices from "./fixtures/shop/prices.ts";

const schema = defineSchema({ orders: defineTable({ price: v.number() }) });
const modules = () => (import.meta as unknown as { glob(p: string): Record<string, () => Promise<unknown>> }).glob("./fixtures/shop/*.ts");
const q = (name: string) => unsafeRef<"query">(`orders:${name}`);
const m = (name: string) => unsafeRef<"mutation">(`orders:${name}`);
const a = (name: string) => unsafeRef<"action">(`orders:${name}`);

describe("a module of the functions folder that the test mocks", () => {
  beforeEach(() => void vi.resetModules());
  afterEach(() => {
    vi.doUnmock("./fixtures/shop/prices.ts");
    vi.doUnmock("./fixtures/shop/users.ts");
    vi.resetModules();
  });

  it("is loaded without being asked for what its factory does not give", async () => {
    vi.doMock("./fixtures/shop/prices.ts", () => ({ quote: vi.fn(() => 7), env: {} }));
    using t = convexTest(schema, modules());
    await t.mutation(m("add"), { kg: 1 });
    expect(await t.query(q("prices"), {})).toEqual([7]);
    await expect(t.query(unsafeRef<"query">("prices:list"), {})).rejects.toThrow(/prices:list not found/);
  });

  it("the modules that the harness reads something of: triggers and users", async () => {
    vi.doMock("./fixtures/shop/prices.ts", () => ({ quote: vi.fn(() => 7), env: {} }));
    using t = convexTest(schema, { ...modules(), "./fixtures/shop/triggers.ts": () => import("./fixtures/shop/prices.ts"), "./fixtures/shop/users.ts": () => import("./fixtures/shop/prices.ts") });
    await t.mutation(m("add"), { kg: 1 });
    expect(await t.query(q("prices"), {})).toEqual([7]);
  });
});

describe("a declared var that is not set", () => {
  afterEach(() => void vi.unstubAllEnvs());
  const start = () => convexTest(schema, { orders, prices });
  const region = (t: Pick<ReturnType<typeof start>, "action">) => t.action(a("region"), {});

  it("is undefined, also for a module that the test imports itself; one that is set is read as it is now", async () => {
    expect(prices.REGION).toBeUndefined();
    using t = convexTest(schema, { orders, prices });
    expect(await region(t)).toEqual({ isLocal: true, read: null });
    vi.stubEnv("REGION_URL", "https://eu.example");
    expect(await region(t)).toEqual({ isLocal: false, read: "https://eu.example" });
    using own = convexTest(schema, { orders, prices }, { env: { OTHER: "x" } });
    expect(await region(own)).toEqual({ isLocal: true, read: null });
    using set = convexTest(schema, { orders, prices }, { env: { REGION_URL: "http://localhost:1" } });
    expect(await region(set)).toEqual({ isLocal: true, read: "http://localhost:1" });
    set.close();
    own.close();
    expect(await region(t)).toEqual({ isLocal: false, read: "https://eu.example" });
  });

  it("is EnvMissing in emberTest, also beside a convexTest that is open", async () => {
    using t = convexTest(schema, { orders, prices });
    for (const env of [undefined, { OTHER: "x" }]) {
      using strict = emberTest({ schema, modules: { orders, prices }, ...(env && { env }) });
      await expect(strict.action(a("region"), {})).rejects.toMatchObject({ code: "EnvMissing" });
    }
    expect(await region(t)).toEqual({ isLocal: true, read: null });
  });
});

const ROW = { name: "tea", lines: [{ kg: 1 }] };
describe.each([
  ["convexTest", () => convexTest(schema, { orders, prices })],
  ["emberTest", () => emberTest({ schema, modules: { orders, prices } })],
] as const)("%s", (name, start) => {
  it("an answer has no members that are undefined, whoever gets it", async () => {
    using t = start();
    for (const row of [await t.query(q("rowOf"), {}), await t.mutation(m("writeRow"), {}), await t.action(a("actRow"), {})]) expect(row).toStrictEqual(ROW);
    expect(await t.action(a("keys"), {})).toEqual([false, false, false]);
  });

  it("t.action runs an internal action, as t.query and t.mutation do", async () => {
    using t = start();
    expect(await t.action(a("secret"), { a: 1 })).toBe(2);
    await expect(t.action(a("add"), { kg: 1 })).rejects.toThrow(/orders:add not found/);
  });

  it(`an error of the app: its message is ${name === "convexTest" ? "its data, as in Convex" : "its text"}`, async () => {
    using t = start();
    const json = '{"code":"FORBIDDEN","message":"Not yours","seen":2}';
    for (const call of [() => t.query(q("refuseQuery"), {}), () => t.mutation(m("refuseMutation"), {}), () => t.action(a("refuseAction"), {})]) {
      const e = await call().then(() => null, (e: unknown) => e as AppError);
      expect(e).toMatchObject({ code: "Forbidden", data: { code: "FORBIDDEN", message: "Not yours", seen: 2 }, message: name === "convexTest" ? json : "Not yours" });
    }
    await expect(t.mutation(m("refuseText"), {})).rejects.toThrow(name === "convexTest" ? "closed on Sundays" : "Not yours");
    // What the app's own code reads is what it reads in production.
    expect(await t.action(a("caught"), {})).toBe("Not yours");
  });
});

it("what t.run and a function given in the call answer has none either, and an error thrown there reads the same", async () => {
  using t = convexTest(schema, { orders, prices });
  const row = () => ({ name: "tea", closedAt: undefined });
  for (const answer of [await t.run(row), await t.query(row), await t.mutation(row), await t.action(row)]) expect(answer).toStrictEqual({ name: "tea" });
  await expect(t.run(() => { throw new AppError("Forbidden", "no", { code: "FORBIDDEN" }); })).rejects.toThrow('{"code":"FORBIDDEN"}');
  await expect(t.run(() => { throw new AppError("Forbidden", "no", { at: undefined, n: 5n }); })).rejects.toThrow('{"at":"undefined","n":"5n"}');
  const long = await t.run(() => { throw new AppError("Forbidden", "no", { all: "x".repeat(17_000) }); }).then(() => "", (e: Error) => e.message);
  expect([long.length, long.slice(0, 10), long.slice(-16)]).toEqual([16_384, '{"all":"xx', "xx[...truncated]"]);
  await expect(t.run(() => { throw new AppError("Gone", "it is gone", undefined); })).rejects.toThrow("it is gone");
});

describe("a file's URL", () => {
  const PREFIX = "https://some-deployment.convex.cloud/api/storage/";

  it("is convex-test's: the hash that the file's row has, by which it is found and served", async () => {
    using t = convexTest(schema, { orders, prices });
    const file = (await t.action(a("save"), { text: "a picture" })) as string;
    const url = (await t.mutation(m("picture"), { file })) as string;
    expect(await t.action(a("pictureOf"), { file })).toBe(url);
    expect(await t.run((ctx) => ctx.storage.getUrl(file))).toBe(url);
    expect(url.startsWith(PREFIX)).toBe(true);
    const row = await t.run((ctx) => ctx.db.system.query("_storage").filter((f) => f.eq(f.field("sha256"), url.slice(PREFIX.length))).unique());
    expect(row).toMatchObject({ _id: file, size: 9, contentType: "text/plain" });
    const served = await t.fetch(url);
    expect([served.status, served.headers.get("content-type"), await served.text()]).toEqual([200, "text/plain", "a picture"]);
    expect((await t.fetch(PREFIX + "0".repeat(64))).status).toBe(404);
    await t.run((ctx) => ctx.storage.delete(file));
    expect((await t.fetch(url)).status).toBe(404);
  });

  it("the ticket's too, and an upload by it goes on working", async () => {
    using t = convexTest(schema, { orders, prices });
    const ticket = (await t.mutation(m("upload"), {})) as { url: string; headers: Record<string, string>; storageId: string; token: string; shard: string };
    expect(ticket.url.startsWith(`${PREFIX}upload?token=`)).toBe(true);
    expect((await t.fetch(ticket.url, { method: "PUT", headers: ticket.headers, body: "sent" })).status).toBe(200);
    const { shard, storageId, token } = ticket;
    expect((await t.fetch("/api/storage/confirm", { method: "POST", body: JSON.stringify({ shard: shard ?? "global:main", storageId, token }) })).status).toBe(200);
    expect(await (await t.fetch((await t.run((ctx) => ctx.storage.getUrl(storageId)))!)).text()).toBe("sent");
  });

  it("emberTest's is signed, and serves no hash", async () => {
    using t = emberTest({ schema, modules: { orders, prices } });
    const file = (await t.action(a("save"), { text: "a picture" })) as string;
    const url = (await t.mutation(m("picture"), { file })) as string;
    expect(url).toMatch(/^http:\/\/ember\.test\/api\/storage\/get\?.*sig=/);
    const sha = (await t.run((ctx) => ctx.storage.getMetadata(file)))!.sha256!;
    expect((await t.fetch(`/api/storage/${sha}`)).status).toBe(404);
  });
});
