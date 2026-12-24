// Projections end to end in `ember dev` (#249 slice B3): codegen's types, a real build, the Worker that ships, local shards and buckets.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loadProject } from "../src/config.ts";
import { dev, type DevSession } from "../src/dev.ts";
import { INDEXES_FILE } from "../src/dev-indexes.ts";
import { init } from "../src/init.ts";
import { formatShardReport, inspectShard } from "../src/shards.ts";
import { TMP } from "./helpers.ts";

const dir = join(TMP, `dev-projections-${process.pid}`);
let session: DevSession | null = null;
let lines: string[] = [];
const write = (file: string, text: string) => writeFileSync(join(dir, "ember", file), text);
/** `value`: what the row has beside `n`. */
const projections = (o: { version: number; extra?: string; /** `map` fails for a shard with so many rows. */ fails?: number }) => write("projections.ts", `import { v } from "@freecorps/ember-server";
import { defineProjection } from "./_generated/server";
export const summary = defineProjection("summary", {
  from: ["boxes"], shard: "room", version: ${o.version}, debounceMs: 1_000, orderBy: ["n"],
  value: v.object({ n: v.number()${o.extra ? ", extra: v.string()" : ""} }),
  map: (ctx) => {
    const boxes = ctx.db.query("boxes").collect();
    if (boxes.some((b) => b.address === "bad")) throw new Error("an address that map cannot read");
    if (boxes.length === ${o.fails ?? -1}) throw new Error("a count that map cannot read");
    return { n: boxes.length${o.extra ? `, extra: "${o.extra}"` : ""} };
  },
});
`);
const start = async () => {
  lines = [];
  session = await dev(loadProject(dir), { port: 0, log: (l) => void lines.push(l) });
  await session.idle();
};
const reload = async () => {
  await session!.reload("code");
  await session!.idle();
};
const add = async (shard: string, address: string) => {
  const res = await fetch(new URL("/api/mutation", session!.url), { method: "POST", headers: { "content-type": "application/json", origin: session!.url.origin }, body: JSON.stringify({ fn: "boxes:add", args: { address }, shard }) });
  expect(res.status, await res.clone().text()).toBe(200);
};
type Answer = { rows: Array<{ shard: string; value: { n: number; extra?: string } }>; complete: boolean; failing: number };
const list = async (): Promise<Answer> => {
  const res = await fetch(new URL("/summary", session!.url));
  expect(res.status, await res.clone().text()).toBe(200);
  const { rows, complete, failing } = (await res.json()) as Answer;
  return { rows: rows.map(({ shard, value }) => ({ shard, value })), complete, failing };
};
const until = (rows: Answer["rows"], o = { complete: true, failing: 0 }) => vi.waitFor(async () => expect(await list()).toEqual({ rows, ...o }), { timeout: 45_000, interval: 100 });
const said = () => lines.filter((l) => /^(warning: )?projection/.test(l));
const target = () => ({ url: session!.url.origin, adminToken: session!.adminToken });

beforeAll(() => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  init({ dir, project: "devproj" });
  for (const f of ["messages", "crons"]) rmSync(join(dir, `ember/${f}.ts`), { force: true });
  write("schema.ts", `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
export default defineSchema({ shards: { room: defineShard({ key: v.string() }) }, tables: { boxes: defineTable({ address: v.string() }) } });
`);
  write("boxes.ts", `import { v } from "@freecorps/ember-server";
import { mutation } from "./_generated/server";
export const add = mutation({ args: { address: v.string() }, handler: (ctx, a) => void ctx.db.insert("boxes", a) });
`);
});
afterAll(async () => {
  await session?.close();
  rmSync(dir, { recursive: true, force: true });
});

it("a reload that adds a projection collects idle shards; another version is built again, and another shape under the same version too, with a warning", async () => {
  await start();
  await add("room:a", "1");
  expect(said()).toEqual([]);

  projections({ version: 1 });
  write("ember.config.ts", `import { defineApp } from "@freecorps/ember-server";
import { summary } from "./projections";
export default defineApp({ projections: [summary] });
`);
  write("http.ts", `import { httpRouter } from "@freecorps/ember-server";
import { httpAction } from "./_generated/server";
import { summary } from "./projections";
export default httpRouter().route({ method: "GET", path: "/summary", handler: httpAction(async (ctx) => Response.json(await ctx.directory.projection(summary).list({ orderBy: "n", order: "desc" }))) });
`);
  await reload();
  expect(said()).toEqual([expect.stringMatching(/^projections: summary: complete \(\d shards? asked\)$/)]);
  await until([{ shard: "room:a", value: { n: 1 } }]);
  await add("room:b", "1");
  await add("room:b", "2");
  await until([{ shard: "room:b", value: { n: 2 } }, { shard: "room:a", value: { n: 1 } }]);

  lines = [];
  projections({ version: 2, extra: "x" });
  await reload();
  expect(said()).toEqual([expect.stringContaining("projections: summary: complete")]);
  await until([{ shard: "room:b", value: { n: 2, extra: "x" } }, { shard: "room:a", value: { n: 1, extra: "x" } }]);

  lines = [];
  projections({ version: 2 });
  await reload();
  expect(said()).toEqual([expect.stringMatching(/^warning: projection summary: .*Raise version to 3.*ember deploy refuses it/), expect.stringContaining("projections: summary: complete")]);
  await until([{ shard: "room:b", value: { n: 2 } }, { shard: "room:a", value: { n: 1 } }]);
}, 240_000);

it("a restart keeps the build; a `map` that fails is counted, and its shard says why", async () => {
  await session!.close();
  await start();
  expect(said()).toEqual([]);
  await add("room:c", "bad");
  await until([{ shard: "room:b", value: { n: 2 } }, { shard: "room:a", value: { n: 1 } }], { complete: false, failing: 1 });
  const kept = JSON.parse(readFileSync(join(dir, ".ember/state", INDEXES_FILE), "utf8")) as { indexes: Record<string, { build: number; ready: number }> };
  const [{ build, ready }] = Object.values(kept.indexes) as [{ build: number; ready: number }];
  expect(ready).toBe(build);
  expect(formatShardReport(await inspectShard(target(), "room:c"))).toMatch(/projection {2}summary: done; failed \d+ times? \(counted as failing\), next at .*: an address that map cannot read/);
  expect(formatShardReport(await inspectShard(target(), "room:a"))).toContain("projection  summary: done; its row is sent");
}, 120_000);

it("the rows of another shape go before the build that replaces them, and a build with a `map` that fails is not called complete", async () => {
  lines = [];
  projections({ version: 2, extra: "y", fails: 2 });
  await reload();
  // Under the same `version`, a row of before would be shown as one of the new shape.
  await until([{ shard: "room:a", value: { n: 1, extra: "y" } }], { complete: false, failing: 2 });
  expect(said().slice(1)).toEqual([expect.stringMatching(/^warning: projections: summary is built, but `map` fails in room:b, room:c, which have no row of this version/)]);
}, 120_000);
