// The root-cause report of `ember migrate convex` (#238): the manual items of test/fixtures/convex-roots/convex
// grouped by root, the markdown and `--json` counts agreeing, two runs byte-identical, and "unblocks alone" checked
// against the codemod run again with that root really resolved.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateConvex, rootsJson, type MigrateResult } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/convex-roots/convex", import.meta.url));

/** The codemod (dry run) over a copy of the fixture with some files replaced. */
function variant(name: string, files: Record<string, string>): MigrateResult {
  const dir = join(TMP, `migrate-roots-${name}-${process.pid}`, "convex");
  rmSync(join(dir, ".."), { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  cpSync(FIXTURE, dir, { recursive: true });
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
  try {
    return migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}

const count = (report: string, re: RegExp) => Number(re.exec(report)?.[1]);

describe("ember migrate convex: the root-cause report", () => {
  let r: MigrateResult;
  beforeAll(() => {
    r = migrateConvex({ src: FIXTURE, dryRun: true });
  });

  it("groups the manual items by root", () => {
    expect(r.manual).toBe(9);
    expect(r.roots.rootItems).toBe(5);
    expect(r.roots.rootCauses).toBe(4);
    expect(r.roots.roots.map(({ items: _, ...x }) => x)).toEqual([
      { key: "async-function:geocode@lib/geo.ts:2", kind: "async-function", file: "lib/geo.ts", line: 2, label: "geocode", unblocks: 5, unblocksHandlers: 3, blastRadius: 7, blastHandlers: 5 },
      { key: "new-promise:new Promise", kind: "new-promise", file: "jobs.ts", line: 12, label: "new Promise", unblocks: 1, unblocksHandlers: 1, blastRadius: 2, blastHandlers: 2 },
      { key: "finding:convex-component@limits.ts:1", kind: "finding", file: "limits.ts", line: 1, label: "convex-component", unblocks: 1, unblocksHandlers: 0, blastRadius: 1, blastHandlers: 0 },
      // Read from the declaration (the callback was never scanned by the fixed point): notify also awaits geocode.
      { key: "promise-type:mailer.send", kind: "promise-type", file: "jobs.ts", line: 34, label: "mailer.send", unblocks: 0, unblocksHandlers: 0, blastRadius: 1, blastHandlers: 1 },
    ]);
    // Where each root is a direct blocker: notify and the level-1 helper; the nested callback of `throttle` and
    // `both`; the callback of `notify`, which has no finding of its own.
    expect(r.roots.roots.map((x) => x.items.map((i) => `${i.file}:${i.line}:${i.code}`))).toEqual([
      ["jobs.ts:29:async-handler", "lib/places.ts:6:async-helper"],
      ["jobs.ts:11:async-callback", "jobs.ts:21:async-handler"],
      ["limits.ts:1:convex-component"],
      ["jobs.ts:33:nested"],
    ]);
  });

  it("names cascades, Promise.all elements and mapped callees", () => {
    const blockers = (file: string, line: number) => r.roots.findings.find((f) => f.file === file && f.line === line)!.blockers!;
    // pair: the array literal's element and its callee.
    expect(blockers("places.ts", 21)).toEqual([
      {
        kind: "cascade",
        line: 22,
        label:
          "awaits `Promise.all`, element `placeCard(ctx, a)`: `placeCard` (lib/places.ts:13), which stays async because it awaits `placeWithGeo` (lib/places.ts:6), which awaits `geocode` (lib/geo.ts:2), an async function that is not a database helper",
        callee: { name: "placeCard", file: "lib/places.ts", line: 13 },
      },
    ]);
    // cards: `.map(callback)`, the callback awaiting the level-1 helper (named once: an awaited value is not reported
    // again where it is returned).
    expect(blockers("places.ts", 14).map((b) => b.callee)).toEqual([{ name: "cards (nested function)", file: "places.ts", line: 15 }]);
    expect(blockers("places.ts", 15)).toMatchObject([{ kind: "cascade", label: "inside cards (places.ts:14), which stays async" }, { kind: "cascade", callee: { name: "placeWithGeo" } }]);
    expect(blockers("lib/places.ts", 6)).toEqual([{ kind: "root", line: 9, label: "awaits `geocode` (lib/geo.ts:2), an async function that is not a database helper", key: "async-function:geocode@lib/geo.ts:2" }]);
    // Findings outside the async analysis carry no blockers.
    expect(r.roots.findings.find((f) => f.code === "convex-component")!.blockers).toBeUndefined();
  });

  it("recomputes the blockers against the final sync set, without touching the findings", () => {
    // `both` dropped on `new Promise` while placeCard was still synchronous: its message (unchanged) names only that,
    // and the report adds the cascade, so resolving `new Promise` alone does not unblock it.
    const both = r.roots.findings.find((f) => f.file === "jobs.ts" && f.line === 21)!;
    expect(both.message).toBe(
      "mutation both stays async because it awaits `new Promise` (only an action can wait on it) (line 22). Ember runs queries and mutations synchronously (PLAN D6): move the I/O to an action (ctx.scheduler.runAfter(0, ...) from the mutation, or an action that calls ctx.runMutation)",
    );
    expect(both.blockers!.map((b) => b.key ?? b.callee!.name)).toEqual(["new-promise:new Promise", "placeCard"]);
    // The findings themselves are the analyzer's: exactly these, without report fields; the report's copies add only
    // `blockers`.
    expect(r.findings.map((f) => `${f.file}:${f.line}:${f.severity}:${f.code}`)).toEqual([
      "ember.config.ts:1:info:limits",
      "jobs.ts:9:manual:async-handler",
      "jobs.ts:11:review:async-callback",
      "jobs.ts:21:manual:async-handler",
      "jobs.ts:29:manual:async-handler",
      "lib/places.ts:6:manual:async-helper",
      "lib/places.ts:13:manual:async-helper",
      "limits.ts:1:manual:convex-component",
      "places.ts:7:manual:async-handler",
      "places.ts:14:manual:async-handler",
      "places.ts:15:review:async-callback",
      "places.ts:21:manual:async-handler",
    ]);
    for (const f of r.findings) expect(Object.keys(f).sort()).toEqual(["code", "file", "line", "message", "severity"]);
    expect(r.roots.findings.map(({ blockers: _, ...f }) => f)).toEqual(r.findings);
  });

  it("puts the root causes right after the summary, with the same counts as --json", () => {
    const md = r.report;
    expect(md.indexOf("## Root causes")).toBeGreaterThan(md.indexOf("## Summary"));
    expect(md.indexOf("## Root causes")).toBeLessThan(md.indexOf("## Needs a decision"));
    expect(md).toContain("1. fix `geocode` (lib/geo.ts:2) [async-function]: unblocks 5 manual items (3 handlers); blocks 7 (5 handlers)");
    expect(md).toContain("2. fix `new Promise` (jobs.ts:12) [new-promise]: unblocks 1 manual item (1 handler); blocks 2 (2 handlers)");
    expect(md).toContain('"Unblocks alone" is an estimate over the blocker graph');
    const json = JSON.parse(rootsJson(r)) as { version: number; manual: number; review: number; rootItems: number; rootCauses: number; roots: unknown[]; findings: unknown[] };
    expect(json.version).toBe(1);
    expect(count(md, /\*\*Needs a decision\*\* \| \*\*(\d+)\*\* manual/)).toBe(json.manual);
    expect(count(md, /\| Root items \| (\d+) /)).toBe(json.rootItems);
    expect(count(md, /\| Values followed \| (\d+) of 1000000 /)).toBeGreaterThan(0);
    expect(count(md, /\| Root causes \| (\d+) \|/)).toBe(json.rootCauses);
    expect(md.match(/^\d+\. fix /gm)).toHaveLength(json.roots.length);
    expect(json.findings).toHaveLength(r.findings.length);
  });

  it("is byte-identical across runs", () => {
    const again = migrateConvex({ src: FIXTURE, dryRun: true });
    expect(again.report).toBe(r.report);
    expect(rootsJson(again)).toBe(rootsJson(r));
  });

  it("'unblocks alone' matches the codemod run again with that root resolved", () => {
    // geocode synchronous: the chain, cards, pair and card convert; `both` still awaits new Promise, and notify's
    // callback, now scanned with the checker, still awaits mailer.send (what the report read from its declaration).
    const geo = variant("geo", { "lib/geo.ts": "export function geocode(address: string): { lat: number; lng: number } {\n  return { lat: address.length, lng: 0 };\n}\n" });
    expect(r.manual - geo.manual).toBe(r.roots.roots[0]!.unblocks);
    expect(geo.findings.filter((f) => f.severity === "manual").map((f) => `${f.file}:${f.line}:${f.code}`)).toEqual(["jobs.ts:9:async-handler", "jobs.ts:21:async-handler", "jobs.ts:29:async-handler", "limits.ts:1:convex-component"]);
    expect(geo.findings.find((f) => f.file === "jobs.ts" && f.line === 33)!.message).toContain("`mailer.send(id)`, a Promise (Promise<void>)");
    // The timer gone from throttle's callback: throttle converts, `both` (blocked by both roots) does not.
    const jobs = readFileSync(join(FIXTURE, "jobs.ts"), "utf8").replace("        await new Promise((resolve) => setTimeout(resolve, 10));\n", "");
    const timer = variant("timer", { "jobs.ts": jobs });
    expect(r.manual - timer.manual).toBe(r.roots.roots[1]!.unblocks);
  });
});

describe("ember migrate convex --json", () => {
  const dir = join(TMP, `migrate-roots-cli-${process.pid}`);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("writes the grouping next to the markdown report", async () => {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    cpSync(FIXTURE, join(dir, "convex"), { recursive: true });
    const { migrateCommand } = await import("../src/migrate/command.ts");
    const cwd = process.cwd();
    process.chdir(dir);
    try {
      expect(await migrateCommand(["convex", "--dry-run", "--report", "r.md", "--json", "r.json"])).toBe(0);
    } finally {
      process.chdir(cwd);
    }
    const json = readFileSync(join(dir, "r.json"), "utf8");
    const direct = migrateConvex({ src: join(dir, "convex"), dryRun: true });
    expect(json).toBe(rootsJson(direct));
    expect(JSON.parse(json)).toMatchObject({ version: 1, manual: 9, rootItems: 5, rootCauses: 4 });
    expect(readFileSync(join(dir, "r.md"), "utf8")).toContain("## Root causes");
  });
});
