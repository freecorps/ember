// `ember migrate convex`: the crons section (docs/design/due-indexes.md §11, §14, #247 slice 4). The fixture
// (test/fixtures/migrate-due, a synthetic app) has one cron per case: each class is recognized with what to write in
// its place, the negatives stay on `global:main` with the reason, and nothing is rewritten. The suggested code itself
// passes `ember codegen` and `tsc` when put together as an app, and runs: a sweep, a sweep with I/O and a per-tenant
// schedule are delivered by the due turns of `emberTest`. The cases below it are single handlers.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { nextCronMatch, parseCron, type GenericId, type GenericShards, type GenericTables, type SchemaDefinition } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { migrateConvex, verifyMigration, type CronReport, type MigrateResult } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/migrate-due/convex", import.meta.url));

function tmp<T>(name: string, files: Record<string, string>, run: (dir: string) => T): T {
  const root = join(TMP, `migrate-due-${name}-${process.pid}`);
  rmSync(root, { recursive: true, force: true });
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, "app", f)), { recursive: true });
    writeFileSync(join(root, "app", f), text);
  }
  const done = () => rmSync(root, { recursive: true, force: true });
  let out: T;
  try {
    out = run(join(root, "app"));
  } catch (e) {
    done();
    throw e;
  }
  if (out instanceof Promise) return out.finally(done) as T;
  done();
  return out;
}

const r = migrateConvex({ src: FIXTURE, dryRun: true });
const cron = (name: string, from: MigrateResult = r): CronReport => {
  const c = from.crons.find((x) => x.name === name);
  if (!c) throw new Error(`no cron ${name}`);
  return c;
};
const one = (name: string) => {
  const { suggestions } = cron(name);
  expect(suggestions).toHaveLength(1);
  return suggestions[0]!;
};

describe("ember migrate convex: the crons of the fixture", () => {
  it("puts every cron in its class", () => {
    const by = (c: CronReport["class"]) => r.crons.filter((x) => x.class === c).map((x) => x.name);
    expect(by("sweep")).toEqual(["expire sessions", "reclaim leases", "expire invites per org", "purge messages", "send reminders", "trash and drafts", "release holds", "fail stuck tasks", "release uploads", "expire links", "purge events", "expire quotes", "purge exports"]);
    expect(by("scan")).toEqual(["close polls"]);
    expect(by("schedule")).toEqual(["daily digest", "sync-crm", "weekly report", "morning briefing"]);
    expect(by("global")).toEqual(["usage rollup", "ping", "upcoming events", "expiring soon", "filter after index", "sweep with a global counter", "overdue mail", "pending jobs", "scan in code", "built elsewhere", "stored states", "purge events until", "expire some quotes", "page of jobs", "every job", "tenant retention", "purge exports timed", "count letters"]);
  });

  it("makes a finding of each cron to change: manual, or review for a scan; none for the ones kept", () => {
    const found = r.findings.filter((f) => f.code.startsWith("due-"));
    expect(found.every((f) => f.file === "crons.ts")).toBe(true);
    const lines = (code: string, severity: string) => found.filter((f) => f.code === code && f.severity === severity).map((f) => f.line);
    const at = (c: CronReport["class"]) => r.crons.filter((x) => x.class === c).map((x) => x.line);
    expect(lines("due-index", "manual")).toEqual(at("sweep"));
    expect(lines("due-index", "review")).toEqual(at("scan"));
    expect(lines("due-schedule", "manual")).toEqual(at("schedule"));
    expect(found).toHaveLength(18);
  });

  it("rewrites neither the schema nor a handler for it", () => {
    expect(Object.values(r.outputs).join("\n")).not.toMatch(/\.due\(|dueArgs/);
    expect(r.outputs["crons.ts"]).toContain('crons.interval("expire sessions", { minutes: 5 }, internal.sessions.expire);');
    expect(r.outputs["sessions.ts"]).toContain("export const expire = internalMutation({\n  args: {},");
  });

  it("a plain sweep: `.due()` on its index, `.take()` as the batch, the period as coalesceMs", () => {
    const s = one("expire sessions");
    expect(s.table).toBe("sessions");
    expect(s.schema).toBe('.index("by_expiresAt", ["expiresAt"])\n.due("expiresAt", internal.sessions.expire, { batch: 200, coalesceMs: 300_000 })');
    expect(s.module).toBe("sessions.ts");
    expect(s.handler).toContain('export const expire = internalMutation({\n  args: dueArgs("sessions"),\n  handler: (ctx, { ids, now }) => {');
    expect(s.handler).toContain("Compute a next time from `now`, not Date.now().");
    expect(s.handler).toContain("move `expiresAt` past now");
    expect(s.notes).toEqual([]);
  });

  it("through helpers: a literal equality is `where`, and an optional field is noted", () => {
    const s = one("reclaim leases");
    expect(s.schema).toBe('.index("by_state_lease", ["state", "leaseExpiresAt"])\n.due("leaseExpiresAt", internal.tasks.reclaim, { where: { state: "leased" }, coalesceMs: 60_000 })');
    expect(s.notes.join("\n")).toContain("`leaseExpiresAt` may be absent or null");
  });

  it("an index has one binding: the second sweep over it gets a copy, and a subtracted constant is `after`", () => {
    const s = one("fail stuck tasks");
    expect(s.schema).toBe('.index("by_state_lease_2", ["state", "leaseExpiresAt"])\n.due("leaseExpiresAt", internal.tasks.failStuck, { where: { state: "queued" }, after: 600_000, coalesceMs: 60_000 })');
    expect(s.notes.join("\n")).toContain("an index has one `.due()`");
  });

  it("an equality on the iterated tenant leaves the index: the shard is the tenant", () => {
    const s = one("expire invites per org");
    expect(s.schema).toBe('.index("by_status_expiresAt", ["status", "expiresAt"])\n.due("expiresAt", internal.invites.expire, { where: { status: "pending" }, coalesceMs: 3_600_000 })');
    expect(s.notes.join("\n")).toContain("a new index without `orgId`");
  });

  it("the per-tenant function a fan-out schedules is followed; an index that already fits is reused", () => {
    const s = one("release holds");
    expect(s.schema).toBe('.index("holds_until", ["until"])\n.due("until", internal.jobs.holds.fanOut, { coalesceMs: 600_000 })');
    expect(s.module).toBe("jobs/holds.ts");
    expect(s.handler).toContain('from "../_generated/server"');
    expect(s.notes).toEqual([]);
  });

  it("retention on the creation time: its own index, coalesceMs at its maximum, no self-scheduling", () => {
    const s = one("purge messages");
    expect(s.schema).toBe('.index("by_created", ["_creationTime"])\n.due("_creationTime", internal.messages.purge, { after: 7_776_000_000, coalesceMs: 3_600_000 })');
    expect(s.notes.join("\n")).toContain("`coalesceMs` is at its maximum, 1 h");
    expect(s.notes.join("\n")).toContain("The handler schedules itself to go on");
    expect(s.handler).toContain("not due: delete it.");
  });

  it("I/O per row: an internal mutation next to the action, with the lease of the job that does it", () => {
    const s = one("send reminders");
    expect(s.schema).toBe('.index("by_sent_due", ["sent", "dueAt"])\n.due("dueAt", internal.reminders.sendDue, { where: { sent: false }, batch: 50, coalesceMs: 120_000 })');
    expect(s.handler).toContain("const jobId = ctx.scheduler.runAfter(0, internal.reminders.sendDueWork, { ids });\n    return { leaseJob: jobId };");
  });

  it("two sweeps in one handler: one binding and one handler each, `after` from the cron's arguments", () => {
    expect(cron("trash and drafts").suggestions.map((s) => s.schema)).toEqual([
      '.index("by_deleted", ["deletedAt"])\n.due("deletedAt", internal.cleanup.sweep, { after: 60_000, coalesceMs: 3_600_000 })',
      '.index("by_touched", ["touchedAt"])\n.due("touchedAt", internal.cleanup.sweepDrafts, { after: 60_000, coalesceMs: 3_600_000 })',
    ]);
  });

  it("a loop over constants: a binding per value, each with its copy of the index, and one handler", () => {
    const s = one("release uploads");
    expect(s.schema).toBe(
      [
        '.index("by_state_lease", ["state", "leaseUntil"])',
        '.due("leaseUntil", internal.uploads.release, { where: { state: "queued" }, batch: 50, coalesceMs: 120_000 })',
        '.index("by_state_lease_2", ["state", "leaseUntil"])',
        '.due("leaseUntil", internal.uploads.release, { where: { state: "running" }, batch: 50, coalesceMs: 120_000 })',
      ].join("\n"),
    );
    expect(s.notes.join("\n")).toContain("The cron sweeps 2 values of `state` in a loop");
    // An imported list, `.map()`, the rows handled after the loop.
    expect(one("expire links").schema.match(/where: \{ kind: "\w+" \}/g)).toEqual(['where: { kind: "share" }', 'where: { kind: "invite" }']);
  });

  it("a bound that defaults to the clock when the cron passes none, in pages that hand it on", () => {
    const s = one("purge events");
    expect(s.schema).toBe('.index("by_start", ["startsAt"])\n.due("startsAt", internal.retention.purgeEvents, { coalesceMs: 3_600_000 })');
    expect(s.handler).not.toContain("leaseJob");
    // The same through the app's own builder, which only wraps the ctx.
    expect(one("purge exports").schema).toBe('.index("by_expiresAt", ["expiresAt"])\n.due("expiresAt", internal.exports.purge, { coalesceMs: 3_600_000 })');
  });

  it("a branch taken only with an argument the cron does not pass is not read", () => {
    expect(one("expire quotes").schema).toBe('.index("by_status_expiresAt", ["status", "expiresAt"])\n.due("expiresAt", internal.quotes.expire, { where: { status: "sent" }, batch: 200, coalesceMs: 1_800_000 })');
  });

  it("a fan-out over the tenants' settings: every page, rows skipped in code, the tenant by its key", () => {
    const { reason } = cron("morning briefing");
    expect(reason).toContain("runs `briefing:run` for every row of `companySettings`, whose `companyId` is taken for the tenant (the app reads `companySettings` one row at a time by it)");
    const s = one("morning briefing");
    // The row is already there: the field goes on it.
    expect(s.table).toBe("companySettings");
    expect(s.schema).toBe('// one more field: nextMorningBriefingAt: v.optional(v.number())\n  .index("by_nextMorningBriefingAt", ["nextMorningBriefingAt"])\n  .due("nextMorningBriefingAt", internal.briefing.morningBriefingDue, { batch: 1 })');
    // The tenant's key goes, the other arguments stay.
    expect(s.handler).toContain('ctx.scheduler.runAfter(0, internal.briefing.run, { kind: "morning" });');
    expect(s.notes[0]).toContain("skips a row by its local time (`localHour(settings.timeZone) !== 8`): that becomes the next time in the row's own time zone");
    expect(s.notes[1]).toContain("skips rows in code (`!settings.briefing`)");
  });

  it("a scan with the comparison in a filter: the index to add", () => {
    const s = one("close polls");
    expect(cron("close polls").reason).toContain("add an index on `closesAt`");
    expect(s.schema).toBe('.index("by_open_closesAt", ["open", "closesAt"])\n.due("closesAt", internal.polls.close, { where: { open: true }, coalesceMs: 900_000 })');
  });

  it("a fan-out: a due row per tenant, its next time from the cron's schedule or its interval", () => {
    const daily = one("daily digest");
    expect(cron("daily digest").reason).toContain("runs `digest:send` for every row of `orgs`");
    expect(daily.schema).toBe('tenantSettings: defineTable({ nextDailyDigestAt: v.optional(v.number()) })\n  .index("by_nextDailyDigestAt", ["nextDailyDigestAt"])\n  .due("nextDailyDigestAt", internal.digest.dailyDigestDue, { batch: 1 }),');
    expect(daily.handler).toContain('const SCHEDULE = parseCron("0 9 * * *");');
    expect(daily.handler).toContain('ctx.db.patch(id, { nextDailyDigestAt: nextCronMatch(SCHEDULE, now, "UTC")! });');
    // The second schedule is one more field of the same table.
    const crm = one("sync-crm");
    expect(crm.newTable).toBeUndefined();
    expect(crm.schema).toContain("// one more field: nextSyncCrmAt: v.optional(v.number())");
    expect(crm.handler).toContain("ctx.scheduler.runAfter(0, internal.crm.sync, {});");
    expect(crm.handler).toContain("ctx.db.patch(id, { nextSyncCrmAt: now + 7_200_000 });");
    expect(one("weekly report").handler).toContain('parseCron("0 8 * * 1")');
  });

  it("says why a cron stays on global:main", () => {
    const why = (name: string) => cron(name).reason;
    expect(why("usage rollup")).toBe('a read model over `orgs`, `users`. If that is a row per tenant, `defineProjection` keeps it without a cron: docs/migrate-from-convex.md "A cron that counts for every tenant"');
    expect(why("ping")).toBe("no index range on Date.now()");
    expect(why("upcoming events")).toContain("a `gt` bound on `startsAt`");
    expect(why("expiring soon")).toContain("a time ahead of now");
    expect(why("filter after index")).toContain("in a .filter() after the index `jobs.by_status`");
    expect(why("sweep with a global counter")).toContain("also writes `counters` once per run");
    expect(why("overdue mail")).toContain("neither changes them nor hands them on");
    expect(why("pending jobs")).toContain("for the rows of `jobs` a query selects");
    expect(why("scan in code")).toContain("it reads `polls` whole");
    expect(why("stored states")).toContain("the equality on `state` of `uploads.by_state_lease` is not a literal");
    expect(why("purge events until")).toContain("for the rows of `events` a query selects");
    expect(why("expire some quotes")).toContain("the equality on `orgId` of `quotes.by_org_status_expiresAt` is not a literal");
    expect(why("page of jobs")).toContain("for the rows of `jobs` a query selects");
    expect(why("every job")).toContain("nothing shows that a row is one tenant's");
    expect(why("count letters")).toContain("nothing shows that a row is one tenant's");
    expect(why("purge exports timed")).toBe("no index range on Date.now()");
    expect(why("tenant retention")).toContain("a value that is not a constant");
    expect(why("built elsewhere")).toBe("its handler was not found statically");
    expect(r.crons.filter((c) => c.class === "global").every((c) => c.suggestions.length === 0)).toBe(true);
  });

  it("the report's section: a count per class, a snippet per cron, the ones kept with their reason", () => {
    const from = r.report.indexOf("## Crons\n");
    const section = r.report.slice(from, r.report.indexOf("\n## ", from));
    expect(section).toContain("| Sweeps an index up to now: `.due()` replaces it | 13 |");
    expect(section).toContain("| Scans up to now: `.due()` replaces it once there is an index | 1 |");
    expect(section).toContain("| Runs a function per tenant: a due row per tenant replaces it | 4 |");
    expect(section).toContain("| Kept on `global:main` | 18 |");
    for (const c of r.crons) for (const s of c.suggestions) for (const text of [s.schema, s.handler, ...s.notes]) expect(section).toContain(text);
    const kept = section.slice(section.indexOf("### Crons kept on global:main"));
    for (const c of r.crons) expect(kept.includes(`- ${c.name} (\`crons.ts:${c.line}\``)).toBe(c.class === "global");
  });

  it("the suggested schema and handlers pass codegen and tsc", async () => {
    // Every suggestion as written, on the fixture's tables without their old indexes.
    const docs: Record<string, string> = {
      sessions: "{ expiresAt: v.number() }",
      tasks: '{ state: v.union(v.literal("queued"), v.literal("leased"), v.literal("done")), leaseExpiresAt: v.optional(v.number()) }',
      invites: "{ status: v.string(), expiresAt: v.number() }",
      messages: "{ body: v.string() }",
      reminders: "{ sent: v.boolean(), dueAt: v.number() }",
      trash: "{ deletedAt: v.number() }",
      drafts: "{ touchedAt: v.number() }",
      holds: "{ until: v.number() }",
      polls: "{ open: v.boolean(), closesAt: v.number() }",
      uploads: "{ state: v.string(), leaseUntil: v.number() }",
      links: "{ kind: v.string(), expiresAt: v.number() }",
      events: "{ startsAt: v.number() }",
      exports: "{ expiresAt: v.number() }",
      quotes: "{ status: v.string(), expiresAt: v.number() }",
      companySettings: "{ nextMorningBriefingAt: v.optional(v.number()), companyId: v.string() }",
    };
    const all = r.crons.flatMap((c) => c.suggestions);
    const chain = (table: string) => all.filter((s) => s.table === table).map((s) => s.schema.replace(/^\/\/ one more field: .*\n/, "")).join("\n");
    const settings = all.filter((s) => s.table === "tenantSettings").map((s) => s.schema.replace(/,$/, ""));
    const more = settings.flatMap((s) => /^\/\/ one more field: (.*)$/m.exec(s)?.[1] ?? []);
    expect(more).toHaveLength(2);
    const tables = [...Object.entries(docs).map(([t, doc]) => `${t}: defineTable(${doc})\n${chain(t)},`), `${settings.map((s) => s.replace(/^\/\/.*\n/, "")).join("\n").replace("{ next", `{ ${more.join(", ")}, next`)},`];
    const files: Record<string, string> = {
      "schema.ts": `import { defineSchema, defineTable, v } from "@freecorps/ember-server";\nimport { internal } from "./_generated/api";\n\nexport default defineSchema({\n  tables: {\n${tables.join("\n")}\n  },\n});\n`,
    };
    // The functions they schedule, which are the app's own.
    const own: Record<string, string[]> = {
      "reminders.ts": ['export const sendDueWork = internalAction({ args: { ids: v.array(v.id("reminders")) }, handler: async () => {} });'],
      "digest.ts": ["export const send = internalAction({ args: {}, handler: async () => {} });"],
      "briefing.ts": ["export const run = internalAction({ args: { kind: v.string() }, handler: async () => {} });"],
      "crm.ts": ["export const sync = internalAction({ args: {}, handler: async () => {} });"],
    };
    for (const module of new Set(all.map((s) => s.module))) {
      const lines = all.filter((s) => s.module === module).flatMap((s) => s.handler.split("\n"));
      const imports = new Set(lines.filter((l) => l.startsWith("import ")));
      if (own[module]) {
        imports.add('import { internalAction } from "./_generated/server";');
        imports.add('import { v } from "@freecorps/ember-server";');
      }
      let n = 0;
      // Two schedules in one module: each brings its own SCHEDULE.
      const body = lines.filter((l) => !l.startsWith("import ")).map((l) => (l.startsWith("const SCHEDULE") && ++n > 1 ? l.replace("SCHEDULE", "SCHEDULE_2") : n > 1 ? l.replace("SCHEDULE", "SCHEDULE_2") : l));
      files[module] = [...imports, ...body, ...(own[module] ?? []), ""].join("\n");
    }
    const v = await tmp("apply", files, (dir) => verifyMigration(dir, { compilerOptions: { customConditions: ["@freecorps/ember-source"], types: [] } }));
    expect(v.codegenError).toBeUndefined();
    expect(v.diagnostics).toEqual([]);
  }, 120_000);
});

describe("the suggested code, run by the due turns of emberTest", () => {
  const T0 = Date.UTC(2026, 0, 5, 8, 30);
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;

  /** The app the developer ends with: the suggestions as written, with only what they leave to write filled in. */
  async function app<T>(run: (t: ReturnType<typeof emberTest>) => Promise<T>): Promise<T> {
    const sweep = one("reclaim leases");
    const io = one("send reminders");
    const schedule = one("daily digest");
    // The one thing the sweep leaves to write: what the old handler did to a row (the fixture's `requeue`).
    const todo = /\n {6}\/\/ What `reclaim` does to one row[^\n]*\n {6}\/\/ Compute a next time from `now`[^\n]*\n/;
    expect(sweep.handler).toMatch(todo);
    const files = {
      "schema.ts": `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";

export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    tasks: defineTable({ state: v.union(v.literal("queued"), v.literal("leased"), v.literal("done")), leaseExpiresAt: v.optional(v.number()) })
${sweep.schema},
    reminders: defineTable({ sent: v.boolean(), dueAt: v.number() })
${io.schema},
    ${schedule.schema}
    sentDigests: defineTable({ n: v.number() }),
  },
});
`,
      "tasks.ts": sweep.handler.replace(todo, '\n      ctx.db.patch(id, { state: "queued", leaseExpiresAt: undefined });\n'),
      // The functions the other two schedule are the app's own.
      "reminders.ts": `import { v } from "@freecorps/ember-server";
import { internalAction } from "./_generated/server";
${io.handler}
export const sendDueWork = internalAction({
  args: { ids: v.array(v.id("reminders")) },
  handler: async (ctx, { ids }) => ctx.runMutation(internal.reminders.sent, { ids }),
});
export const sent = internalMutation({
  args: { ids: v.array(v.id("reminders")) },
  handler: (ctx, { ids }) => {
    for (const id of ids) ctx.db.patch(id, { sent: true });
  },
});
`,
      "digest.ts": `import { internalAction } from "./_generated/server";
${schedule.handler}
export const send = internalAction({ args: {}, handler: async (ctx) => ctx.runMutation(internal.digest.sent, {}) });
export const sent = internalMutation({ args: {}, handler: (ctx) => void ctx.db.insert("sentDigests", { n: 1 }) });
`,
    };
    return tmp("run", files, async (dir) => {
      const checked = await verifyMigration(dir, { compilerOptions: { customConditions: ["@freecorps/ember-source"], types: [] } });
      expect(checked.codegenError).toBeUndefined();
      expect(checked.diagnostics).toEqual([]);
      const load = async (f: string) => (await import(pathToFileURL(join(dir, f)).href)) as Record<string, unknown>;
      const schema = (await load("schema.ts")).default as SchemaDefinition<GenericTables, GenericShards>;
      return run(emberTest({ schema, modules: { tasks: await load("tasks.ts"), reminders: await load("reminders.ts"), digest: await load("digest.ts") }, now: T0 }));
    });
  }

  it("a sweep, a sweep with I/O and a per-tenant schedule", async () => {
    await app(async (t) => {
      const a = { shard: "org:a" };
      const b = { shard: "org:b" };
      const count = (o: { shard: string }) => t.run((ctx) => ctx.db.query("sentDigests").collect().length, o);

      // The sweep: `reclaim` empties the leases that ended (`coalesceMs` is the old cron's minute), and nothing else.
      const [ended, held, done] = await t.run((ctx) => [
        ctx.db.insert("tasks", { state: "leased", leaseExpiresAt: T0 + 5_000 }),
        ctx.db.insert("tasks", { state: "leased", leaseExpiresAt: T0 + 2 * HOUR }),
        ctx.db.insert("tasks", { state: "done", leaseExpiresAt: T0 + 5_000 }),
      ], a);
      const task = (id: GenericId<string>) => t.run((ctx) => ctx.db.get(id) as { state: string; leaseExpiresAt?: number }, a);
      await t.advance(64_999);
      expect((await task(ended!)).state).toBe("leased");
      await t.advance(1);
      const { _id, _creationTime, ...freed } = (await task(ended!)) as Record<string, unknown>;
      expect(freed).toEqual({ state: "queued" });
      expect((await task(held!)).state).toBe("leased");
      expect((await task(done!)).state).toBe("done");

      // The sweep with I/O: the rows stay leased to the action the handler scheduled, then are sent.
      const reminder = await t.run((ctx) => ctx.db.insert("reminders", { sent: false, dueAt: t.now() - 120_000 }), a);
      const sent = () => t.run((ctx) => (ctx.db.get(reminder) as { sent: boolean }).sent, a);
      expect(await t.due.run()).toBe(1); // The turn alone: the action has not run.
      expect(t.due.rows()).toMatchObject([{ id: reminder, state: "leased", attempts: 0 }]);
      expect(await sent()).toBe(false);
      await t.finishScheduled();
      expect(await sent()).toBe(true);
      expect(t.due.rows()).toEqual([]);

      // The schedule ("0 9 * * *"): each tenant at 9:00 by its own row, once a day, set again from the handler's `now`.
      const next = (o: { shard: string }) => t.run((ctx) => ctx.db.query("tenantSettings").collect().map((r) => (r as { nextDailyDigestAt?: number }).nextDailyDigestAt), o);
      const nine = Date.UTC(2026, 0, 5, 9);
      const first = nextCronMatch(parseCron("0 9 * * *"), t.now(), "UTC")!;
      expect(first).toBe(nine);
      await t.run((ctx) => ctx.db.insert("tenantSettings", { nextDailyDigestAt: first }), a);
      // This tenant's row is five days behind: one digest now, not one per day missed.
      await t.run((ctx) => ctx.db.insert("tenantSettings", { nextDailyDigestAt: nine - 5 * DAY }), b);
      await t.advance(1);
      expect([await count(a), await count(b)]).toEqual([0, 1]);
      expect(await next(b)).toEqual([nine]);
      await t.advance(nine - t.now() - 1);
      expect([await count(a), await count(b)]).toEqual([0, 1]);
      await t.advance(1);
      expect([await count(a), await count(b)]).toEqual([1, 2]);
      expect([await next(a), await next(b)]).toEqual([[nine + DAY], [nine + DAY]]);
      await t.advance(3 * DAY);
      expect([await count(a), await count(b)]).toEqual([4, 5]);
      expect(t.due.rows()).toEqual([]);
      expect((await task(held!)).state).toBe("queued");
    });
  }, 120_000);
});

// ------------------------------------------------------------------------------------------------- single handlers

const SERVER = 'import { internalAction, internalMutation, internalQuery } from "./_generated/server";\nimport { internal } from "./_generated/api";\n';
const SCHEMA = `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({
  users: defineTable({ name: v.string(), seen: v.number() }).index("by_name", ["name"]),
  items: defineTable({ userId: v.id("users"), kind: v.string(), at: v.number() }).index("by_at", ["at"]).index("by_kind_at", ["kind", "at"]),
  log: defineTable({ n: v.number() }),
});
`;
let seq = 0;
/** The report of one cron, whose handler is \`internal.a.run\`. */
function handler(body: string, opts: { cron?: string; files?: Record<string, string> } = {}): CronReport {
  const crons = `import { cronJobs } from "convex/server";\nimport { internal } from "./_generated/api";\nconst crons = cronJobs();\n${opts.cron ?? 'crons.interval("c", { minutes: 1 }, internal.a.run);'}\nexport default crons;\n`;
  const m = tmp(`h${seq++}`, { "crons.ts": crons, "schema.ts": SCHEMA, "a.ts": `${SERVER}${body}`, ...opts.files }, (dir) => migrateConvex({ src: dir, dryRun: true }));
  return cron("c", m);
}
const mutation = (body: string) => `export const run = internalMutation({ args: {}, handler: async (ctx, args) => {\n${body}\n} });\n`;
const DUE = 'ctx.db.query("items").withIndex("by_at", (q) => q.lte("at", Date.now()))';

/** The suggestion has a schedule to write, which throws until it is. */
function noSchedule(c: CronReport): void {
  expect(c.class).toBe("schedule");
  const text = c.suggestions[0]!.handler;
  const expr = /parseCron\((".*?")\)/.exec(text)?.[1];
  expect(expr, text).toBeDefined();
  expect(() => parseCron(JSON.parse(expr!) as string)).toThrow();
  expect(text).toContain("the one in crons.ts is not a literal");
}

describe("ember migrate convex: one cron at a time", () => {
  const wheres = (c: CronReport) => c.suggestions.flatMap((s) => s.schema.split("\n").filter((l) => l.startsWith(".due(")).map((l) => /where: (\{.*?\})/.exec(l)?.[1]));
  const byKind = (kind: string, bound = "Date.now()") => `ctx.db.query("items").withIndex("by_kind_at", (q) => q.eq("kind", ${kind}).lt("at", ${bound})).collect()`;

  it("a write with the table first, also in a variable, is one of the row (#662)", () => {
    const over = (write: string) => handler(`const ITEMS = "items" as const;\n${mutation(`for (const i of await ${DUE}.collect()) await ctx.db.${write};`)}`);
    const said = (c: CronReport) => ({ class: c.class, due: c.suggestions.map((s) => [s.schema, s.notes]) });
    const alone = said(over("delete(i._id)"));
    expect(alone.class).toBe("sweep");
    for (const write of ['delete("items", i._id)', "delete(ITEMS, i._id)", "delete(args.table, i._id)"]) expect(said(over(write)), write).toEqual(alone);
    expect(said(over("patch(ITEMS, i._id, { at: 0 })"))).toEqual(said(over("patch(i._id, { at: 0 })")));
  });

  it("a loop over constants, however it is written", () => {
    const both = ['{ kind: "a" }', '{ kind: "b" }'];
    expect(wheres(handler(`const KINDS = ["a", "b"];\n${mutation(`for (const kind of KINDS) for (const i of await ${byKind("kind")}) await ctx.db.delete(i._id);`)}`))).toEqual(both);
    expect(wheres(handler(mutation(`await Promise.all(["a", "b"].map(async (kind) => { for (const i of await ${byKind("kind")}) await ctx.db.delete(i._id); }));`)))).toEqual(both);
    // Through a helper called per value, and a callback by name.
    const purge = `async function purge(ctx, kind) { for (const i of await ${byKind("kind")}) await ctx.db.delete(i._id); }\n`;
    const helper = handler(mutation('for (const kind of ["a", "b"]) await purge(ctx, kind);') + purge);
    expect(wheres(helper)).toEqual(both);
    expect(helper.suggestions).toHaveLength(1);
    expect(wheres(handler(mutation(`const each = async (kind) => { for (const i of await ${byKind("kind")}) await ctx.db.delete(i._id); };\nawait Promise.all(["a", "b"].map(each));`)))).toEqual(both);
    // Two calls are two pieces of code, each with its handler.
    expect(handler(mutation('await purge(ctx, "a");\nawait purge(ctx, "b");') + purge).suggestions).toHaveLength(2);
    // The values of one element go together.
    const pairs = handler(mutation(`for (const { kind, ttl } of [{ kind: "a", ttl: 1000 }, { kind: "b", ttl: 2000 }]) for (const i of await ${byKind("kind", "Date.now() - ttl")}) await ctx.db.delete(i._id);`));
    expect(pairs.suggestions[0]!.schema.match(/where: .*?after: \w+/g)).toEqual(['where: { kind: "a" }, after: 1_000', 'where: { kind: "b" }, after: 2_000']);
  });

  it("a list that is not constant is not looped over; a write per value is still the app's", () => {
    expect(handler(mutation(`for (const kind of args.kinds) for (const i of await ${byKind("kind")}) await ctx.db.delete(i._id);`), { cron: 'crons.interval("c", { minutes: 1 }, internal.a.run, { kinds: pick() });' })).toMatchObject({ class: "global", reason: expect.stringContaining("is not a literal") });
    expect(handler(mutation(`for (const kind of ["a", other()]) for (const i of await ${byKind("kind")}) await ctx.db.delete(i._id);`)).class).toBe("global");
    expect(handler(mutation(`for (const kind of ["a", "b"]) {\nfor (const i of await ${byKind("kind")}) await ctx.db.delete(i._id);\nawait ctx.db.insert("log", { n: 1 });\n}`))).toMatchObject({ class: "global", reason: expect.stringContaining("also writes `log`") });
  });

  it("an argument the cron leaves out: the default is read, in every form", () => {
    const over = (cutoff: string, cron?: string) => handler(mutation(`${cutoff}\nfor (const i of await ctx.db.query("items").withIndex("by_at", (q) => q.lt("at", cutoff)).collect()) await ctx.db.delete(i._id);`), cron ? { cron } : {});
    const FORMS = [
      "const cutoff = args.cutoff ?? Date.now();",
      "const cutoff = args.cutoff || Date.now();",
      "const cutoff = args.cutoff === undefined ? Date.now() : args.cutoff;",
      "const cutoff = args.cutoff != null ? args.cutoff : Date.now();",
      "const cutoff = !args.cutoff ? Date.now() : args.cutoff;",
      "const { cutoff = Date.now() } = args;",
    ];
    for (const form of FORMS) expect(over(form).class, form).toBe("sweep");
    // The cron passes it: a fixed time, or a value that is not known.
    for (const form of FORMS) for (const value of ["1_700_000_000_000", "pick()"]) expect(over(form, `crons.interval("c", { minutes: 1 }, internal.a.run, { cutoff: ${value} });`).class, form).toBe("global");
    expect(over(FORMS[0]!, 'crons.interval("c", { minutes: 1 }, internal.a.run, { ...more() });').class).toBe("global");
  });

  it("a function builder that adds arguments leaves them unknown; one that only wraps the ctx does not", () => {
    const body = `const cutoff = args.cutoff ?? Date.now();\nfor (const i of await ctx.db.query("items").withIndex("by_at", (q) => q.lt("at", cutoff)).collect()) await ctx.db.delete(i._id);`;
    const wrapped = (mod: string, before = "") => handler(`import { customCtx, customMutation } from "convex-helpers/server/customFunctions";\n${before}const built = customMutation(internalMutation, ${mod});\n${mutation(body).replace("internalMutation(", "built(")}`);
    expect(wrapped("customCtx((ctx) => ctx)").class).toBe("sweep");
    // `{ args, input }` with `args: {}` in both adds nothing, however `input` is given.
    const NONE = [
      "{ args: {}, input: async (ctx) => ({ ctx, args: {} }) }",
      "{ args: {}, input: (ctx) => { if (pick()) return { ctx, args: {} }; return { ctx: { ...ctx }, args: {}, onSuccess: () => { return 1; } }; } }",
      "{ args: {}, async input(ctx) { return { ctx, args: {} }; } }",
    ];
    expect(wrapped("{ args: {}, input: wrap }", "async function wrap(ctx) { return { ctx, args: {} }; }\n").class).toBe("sweep");
    expect(wrapped("mod", "const input = (ctx) => ({ ctx, args: {} });\nconst mod = { args: {}, input };\n").class).toBe("sweep");
    expect(wrapped("mod", "const input = (ctx) => ({ ctx, args: { cutoff: 5 } });\nconst mod = { args: {}, input };\n").class).toBe("global");
    for (const mod of NONE) expect(wrapped(mod).class, mod).toBe("sweep");
    const SOME = [
      "{ args: {}, input: async (ctx) => ({ ctx, args: { cutoff: 5 } }) }",
      "{ args: {}, input: async (ctx) => ({ ctx, args: {}, ...pick() }) }",
      "{ args: {}, input: async (ctx) => ({ ctx, args: { ...pick() } }) }",
      "{ args: {}, input: async (ctx, args) => ({ ctx, args }) }",
      "{ args: {}, input: async (ctx) => { if (pick()) return { ctx, args: { cutoff: 5 } }; return { ctx, args: {} }; } }",
      "{ args: {}, input: async (ctx) => build(ctx) }",
      "{ args: {}, input: async (ctx) => ({ ctx, args: pick() }) }",
      "{ args: {}, input: async (ctx) => ({ ctx: {}, args: { cutoff: 5 } }) }",
      "{ args: {}, input: async (ctx) => ({ ctx }) }",
      "{ args: { cutoff: v.number() }, input: async (ctx) => ({ ctx, args: {} }) }",
      "{ args: {}, input: pick() }",
      "{ args: {}, input: async (ctx) => ({ ctx, args: {} }), ...pick() }",
    ];
    for (const mod of SOME) expect(wrapped(mod).class, mod).toBe("global");
    // Built on a builder that does.
    const on = `import { customCtx, customMutation } from "convex-helpers/server/customFunctions";\nconst inner = customMutation(internalMutation, ${SOME[0]});\nconst built = customMutation(inner, ${NONE[0]});\n`;
    expect(handler(on + mutation(body).replace("internalMutation(", "built(")).class).toBe("global");
  });

  it("code that does not run for the cron is not read", () => {
    const one = `for (const i of await ${byKind('"a"')}) await ctx.db.delete(i._id);`;
    const all = `for (const i of await ${DUE}.collect()) await ctx.db.delete(i._id);`;
    const helper = (body: string, call: string) => handler(`${mutation(call)}async function purge(ctx, input) {\n${body}\n}\nasync function some(ctx) { ${one} }\nasync function every(ctx) { ${all} }\n`);
    for (const body of [`if (input.kind) {\n${one}\nreturn;\n}\n${all}`, `if (!input.kind) {\n${all}\nreturn;\n}\n${one}`, `if (input.kind) {\n${one}\n} else {\n${all}\n}`,
      `if (input.kind === undefined) {\n${all}\nreturn;\n}\n${one}`,
      `input.kind ? await some(ctx) : await every(ctx);`]) {
      expect(wheres(helper(body, "await purge(ctx, { limit: 1 });")), body).toEqual([undefined]);
      expect(wheres(helper(body, "await purge(ctx, args);")), body).toEqual([undefined]);
      expect(wheres(helper(body, 'await purge(ctx, { kind: "a" });')), body).toEqual(['{ kind: "a" }']);
      // Not decided: both are read.
      expect(wheres(helper(body, "await purge(ctx, { kind: pick() });")).sort(), body).toEqual(['{ kind: "a" }', undefined]);
    }
    expect(handler(mutation(`if (!args.force) return;\n${all}`)).class).toBe("global");
  });

  it("a query kept in a const is followed to where it is used", () => {
    expect(wheres(handler(mutation(`const q = ctx.db.query("items").withIndex("by_at", (q) => q.lt("at", Date.now()));\nconst rows = await q.take(10);\nfor (const i of rows) await ctx.db.delete(i._id);`)))).toEqual([undefined]);
    const two = handler(mutation('const items = ctx.db.query("items");\nconst due = pick() ? items.withIndex("by_kind_at", (q) => q.eq("kind", "a").lt("at", Date.now())) : items.withIndex("by_kind_at", (q) => q.eq("kind", other()).lt("at", Date.now()));\nfor (const i of await due.collect()) await ctx.db.delete(i._id);'));
    expect(wheres(two)).toEqual(['{ kind: "a" }']);
    // Two uses, each with its own range and its own rows: two sweeps. The same range twice is one.
    const each = (range: string) => `for (const i of await items.withIndex(${range}).collect()) await ctx.db.delete(i._id);\n`;
    const byAt = '"by_at", (q) => q.lt("at", Date.now() - 5000)';
    const byKindAt = '"by_kind_at", (q) => q.eq("kind", "a").lt("at", Date.now())';
    const uses = (...ranges: string[]) => handler(mutation(`const items = ctx.db.query("items");\n${ranges.map(each).join("")}`)).suggestions.map((s) => s.schema.split("\n")[1]);
    expect(uses(byAt, byKindAt)).toEqual([expect.stringContaining("{ after: 5_000, "), expect.stringContaining('{ where: { kind: "a" }, coalesceMs')]);
    expect(uses(byAt, byAt)).toHaveLength(1);
    // Used in a branch the cron does not take.
    expect(wheres(handler(mutation('const items = ctx.db.query("items");\nif (args.kind) for (const i of await items.withIndex("by_kind_at", (q) => q.eq("kind", "a").lt("at", Date.now())).collect()) await ctx.db.delete(i._id);\nelse for (const i of await items.withIndex("by_at", (q) => q.lt("at", Date.now())).collect()) await ctx.db.delete(i._id);')))).toEqual([undefined]);
    const dead = handler(mutation('const items = ctx.db.query("items");\nif (args.kind) for (const i of await items.withIndex("by_at", (q) => q.lt("at", Date.now())).collect()) await ctx.db.delete(i._id);'));
    expect(dead).toMatchObject({ class: "global", reason: "no index range on Date.now()" });
  });

  const SETTINGS = 'import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({\n  settings: defineTable({ team: v.string(), on: v.boolean() }).index("by_team", ["team"]),\n  bills: defineTable({ team: v.string() }).index("by_team", ["team"]),\n  log: defineTable({ n: v.number() }),\n});\n';
  const work = (body: string) => `export const work = internalMutation({ args: {}, handler: async (ctx, args) => {\n${body}\n} });\n`;
  const BILLS = 'await ctx.db.query("bills").withIndex("by_team", (q) => q.eq("team", args.team)).collect();';
  const fan = (body: string, rest: string) => handler(mutation(body) + rest, { files: { "schema.ts": SETTINGS } });
  const EACH = 'for (const s of await ctx.db.query("settings").collect()) await ctx.scheduler.runAfter(0, internal.a.work, { team: s.team });';

  it("a tenant's key is told by what reads it: evidence for, none, and against", () => {
    const keyed = fan(EACH, work(BILLS));
    expect(keyed.class).toBe("schedule");
    expect(keyed.reason).toContain("(`a:work` reads `bills` by it)");
    // Nothing reads anything by it.
    expect(fan(EACH, work("")).class).toBe("global");
    // Several rows of one team are read elsewhere: a row is not a team.
    const many = 'export const list = internalQuery({ args: {}, handler: async (ctx, args) => await ctx.db.query("settings").withIndex("by_team", (q) => q.eq("team", args.team)).collect() });\n';
    expect(fan(EACH, work(BILLS) + many)).toMatchObject({ class: "global", reason: expect.stringContaining("nothing shows that a row is one tenant's") });
    // The row's own id is handed on too: the work is the row's, unless there is one row per team.
    const both = EACH.replace("{ team: s.team }", "{ team: s.team, id: s._id }");
    expect(fan(both, work(BILLS)).class).toBe("global");
    const single = 'export const get = internalQuery({ args: {}, handler: async (ctx, args) => await ctx.db.query("settings").withIndex("by_team", (q) => q.eq("team", args.team)).unique() });\n';
    expect(fan(both, work(BILLS) + single).class).toBe("schedule");
    // `.unique()` by exactly the field decides, whatever else reads the table; `.first()` does not.
    expect(fan(both, work(BILLS) + single + many).class).toBe("schedule");
    expect(fan(EACH, work("") + single + many).class).toBe("schedule");
    const first = single.replace(".unique()", ".first()");
    expect(fan(both, work(BILLS) + first).class).toBe("schedule");
    expect(fan(both, work(BILLS) + first + many).class).toBe("global");
    // Not by exactly the field: filtered, or with another field in the range.
    expect(fan(EACH, work(BILLS) + single.replace(".unique()", ".filter((q) => q.eq(q.field(\"on\"), true)).unique()") + many).class).toBe("global");
    expect(fan(EACH, work(BILLS) + single.replace('q.eq("team", args.team)', 'q.eq("team", args.team).gt("_creationTime", 5)')).class).toBe("global");
    expect(fan(EACH, work(BILLS) + single.replace('q.eq("team", args.team)', 'q.eq("team", args.team).eq("on", true)')).class).toBe("global");
    const helpers = 'import { getOneFrom } from "convex-helpers/server/relationships";\nexport const get = internalQuery({ args: {}, handler: async (ctx, args) => await getOneFrom(ctx.db, "settings", "by_team", args.team) });\n';
    expect(fan(both, work(BILLS) + helpers).class).toBe("schedule");
    expect(fan(both, work(BILLS) + helpers + many).class).toBe("schedule");
    expect(fan(EACH, work(BILLS) + helpers.replaceAll("getOneFrom", "getManyFrom")).class).toBe("global");
  });

  it("a range over a policy keeps the cron global when its rows are handled, not when they are only read", () => {
    const old = (each: string) => fan(`for (const b of await ctx.db.query("bills").withIndex("by_creation_time", (q) => q.lt("_creationTime", Date.now() - pick())).collect()) ${each};\n${EACH}`, work(BILLS));
    expect(old("await ctx.db.delete(b._id)").class).toBe("global");
    expect(old("console.log(b.team)").class).toBe("schedule");
  });

  it("pages: every one of them, by the function itself or a while; one page is a queue's", () => {
    const page = (onward: string) => fan(`const r = await ctx.db.query("settings").paginate({ cursor: args.cursor ?? null, numItems: 10 });\nfor (const s of r.page) await ctx.scheduler.runAfter(0, internal.a.work, { team: s.team });\n${onward}`, work(BILLS));
    expect(page("if (!r.isDone) await ctx.scheduler.runAfter(0, internal.a.run, { cursor: r.continueCursor });").class).toBe("schedule");
    expect(page("")).toMatchObject({ class: "global", reason: expect.stringContaining("a query selects") });
    // It runs again from the start: the next rows of a queue.
    expect(page("await ctx.scheduler.runAfter(0, internal.a.run, {});").class).toBe("global");
    expect(page("await ctx.scheduler.runAfter(0, internal.a.run, { more: !r.isDone, last: r.isDone });").class).toBe("global");
    // The cursor goes to an argument its `.paginate()` does not take, or to another function: the first page again.
    expect(page("await ctx.scheduler.runAfter(0, internal.a.run, { last: r.continueCursor });").class).toBe("global");
    expect(page("await ctx.scheduler.runAfter(0, internal.a.audit, { cursor: r.continueCursor });\n} });\nexport const audit = internalMutation({ args: {}, handler: async () => {").class).toBe("global");
    expect(page("await ctx.scheduler.runAfter(0, internal.a.run, { cursor: r.isDone });").class).toBe("global");
    const opts = (onward: string, given = "args.paginationOpts ?? { cursor: null, numItems: 10 }") => fan(`const r = await ctx.db.query("settings").paginate(${given});\nfor (const s of r.page) await ctx.scheduler.runAfter(0, internal.a.work, { team: s.team });\nawait ctx.scheduler.runAfter(0, internal.a.run, ${onward});`, work(BILLS));
    expect(opts("{ paginationOpts: { cursor: r.continueCursor, numItems: 10 } }").class).toBe("schedule");
    // A cursor that cannot be read is not taken for none.
    expect(opts("{ paginationOpts: { cursor: r.continueCursor } }", "{ ...args.paginationOpts, numItems: 10 }").class).toBe("schedule");
    expect(opts("{ paginationOpts: { cursor: null, numItems: 10 }, last: r.continueCursor }").class).toBe("global");
    // Read by a helper of the function: the cursor's way there is not followed again.
    const helped = fan("const r = await pageOf(ctx, args.cursor);\nfor (const s of r.page) await ctx.scheduler.runAfter(0, internal.a.work, { team: s.team });\nawait ctx.scheduler.runAfter(0, internal.a.run, { cursor: r.continueCursor });", `${work(BILLS)}async function pageOf(ctx, cursor) { return await ctx.db.query("settings").paginate({ cursor: cursor ?? null, numItems: 10 }); }\n`);
    expect(helped.class).toBe("schedule");
    const loop = handler(`export const list = internalQuery({ args: {}, handler: async (ctx, args) => await ctx.db.query("settings").paginate({ cursor: args.cursor, numItems: 10 }) });
${work(BILLS)}export const run = internalAction({ args: {}, handler: async (ctx) => {
  let cursor = null;
  while (true) {
    const r = await ctx.runQuery(internal.a.list, { cursor });
    for (const s of r.page) await ctx.runMutation(internal.a.work, { team: s.team });
    if (r.isDone) break;
    cursor = r.continueCursor;
  }
} });
`, { files: { "schema.ts": SETTINGS } });
    expect(loop.class).toBe("schedule");
  });

  it("the tenant of a sweep is a key, not any value read from another table", () => {
    const over = (value: string, rest = "") => fan(`for (const s of await ctx.db.query("settings").collect()) for (const b of await ctx.db.query("bills").withIndex("by_team", (q) => q.eq("team", ${value}).lt("_creationTime", Date.now())).collect()) await ctx.db.delete(b._id);`, rest);
    expect(over("s.team").suggestions[0]!.schema).toContain('.index("by_created", ["_creationTime"])');
    expect(over("s.label")).toMatchObject({ class: "global", reason: expect.stringContaining("is not a literal") });
    // Another name: a key when the app reads one row by it, not by it and something else.
    const by = (range: string) => over("s.label", `export const get = internalQuery({ args: {}, handler: async (ctx, args) => await ctx.db.query("settings").withIndex("by_label", (q) => ${range}).unique() });\n`).class;
    expect(by('q.eq("label", args.label)')).toBe("sweep");
    expect(by('q.eq("label", args.label).eq("on", true)')).toBe("global");
  });

  it("one row per run: writes keyed on the swept row are the row's, a write per run is the app's", () => {
    const claim = (rest: string) => handler(mutation(`const item = await ${DUE}.first();\nif (!item) return;\nawait ctx.db.delete(item._id);\n${rest}`));
    expect(claim('await ctx.db.insert("log", { n: item.at });').class).toBe("sweep");
    expect(claim('const user = await ctx.db.query("users").withIndex("by_name", (q) => q.eq("name", item.kind)).first();\nawait ctx.db.patch(user._id, { seen: 1 });').class).toBe("sweep");
    expect(claim("await ctx.db.patch(item.userId, { seen: 1 });").class).toBe("sweep");
    expect(claim('await ctx.db.insert("log", { n: 1 });')).toMatchObject({ class: "global", reason: expect.stringContaining("also writes `log`") });
    expect(handler(mutation(`const items = await ${DUE}.collect();\nfor (const i of items) await ctx.db.delete(i._id);\nawait ctx.db.insert("log", { n: items.length });`))).toMatchObject({ class: "global" });
  });

  it("a write to what a row points at does not make the row not due", () => {
    expect(handler(mutation(`for (const i of await ${DUE}.collect()) await ctx.db.patch(i.userId, { seen: 1 });`))).toMatchObject({ class: "global", reason: expect.stringContaining("neither changes them") });
  });

  it("equalities: a value `where` cannot hold is not guessed", () => {
    const eq = (value: string) => handler(mutation(`const kind = pick();\nfor (const i of await ctx.db.query("items").withIndex("by_kind_at", (q) => q.eq("kind", ${value}).lt("at", Date.now())).collect()) await ctx.db.delete(i._id);`) + "declare function pick(): string;\n");
    expect(eq('"a"').suggestions[0]!.schema).toContain('where: { kind: "a" }');
    expect(eq("kind")).toMatchObject({ class: "global", reason: expect.stringContaining("is not a literal") });
    expect(eq("undefined")).toMatchObject({ class: "global", reason: expect.stringContaining("`undefined`, which `where` cannot hold") });
  });

  it("the bound: Date.now() by argument or new Date().getTime(), minus constants; anything else is not the clock", () => {
    const bound = (e: string) => handler(`const HOUR = 60 * 60 * 1000;\n${mutation(`const limit = ${e};\nfor (const i of await ctx.db.query("items").withIndex("by_at", (q) => q.lt("at", limit)).collect()) await ctx.db.delete(i._id);`)}`);
    expect(bound("new Date().getTime() - HOUR").suggestions[0]!.schema).toContain("after: 3_600_000");
    expect(bound("Date.now() - 2 * HOUR - 1").suggestions[0]!.schema).toContain("after: 7_200_001");
    expect(bound("Date.now() - Number(process.env.TTL)")).toMatchObject({ class: "global", reason: expect.stringContaining("not a constant") });
    expect(bound("Date.now() + HOUR")).toMatchObject({ class: "global", reason: expect.stringContaining("ahead of now") });
    expect(bound("1700000000000")).toMatchObject({ class: "global", reason: "no index range on Date.now()" });
  });

  it("a range that is not a plain chain is not guessed", () => {
    expect(handler(mutation('for (const i of await ctx.db.query("items").withIndex("by_at", (q) => (args.all ? q : q.lt("at", Date.now()))).collect()) await ctx.db.delete(i._id);'))).toMatchObject({
      class: "global",
      reason: expect.stringContaining("not a plain chain of comparisons"),
    });
  });

  it("rows handed to a scheduled action without a write: the lease; with the write in the mutation: no lease", () => {
    const send = "export const send = internalAction({ args: {}, handler: async () => {} });\n";
    const handed = handler(mutation(`for (const i of await ${DUE}.collect()) await ctx.scheduler.runAfter(0, internal.a.send, { id: i._id });`) + send);
    expect(handed.suggestions[0]!.handler).toContain("leaseJob: jobId");
    const written = handler(mutation(`for (const i of await ${DUE}.collect()) {\nawait ctx.db.patch(i._id, { at: Infinity });\nawait ctx.scheduler.runAfter(0, internal.a.send, { id: i._id });\n}`) + send);
    expect(written.class).toBe("sweep");
    expect(written.suggestions[0]!.handler).not.toContain("leaseJob");
  });

  it("an action's work is I/O whatever it calls: the lease", () => {
    const c = handler(`import Mailer from "mailer";
export const due = internalQuery({ args: {}, handler: async (ctx) => await ${DUE}.collect() });
export const clear = internalMutation({ args: {}, handler: async (ctx, { id }) => { await ctx.db.delete(id); } });
export const run = internalAction({ args: {}, handler: async (ctx) => {
  for (const item of await ctx.runQuery(internal.a.due, {})) {
    await new Mailer().send(item.kind);
    await ctx.runMutation(internal.a.clear, { id: item._id });
  }
} });
`);
    expect(c.suggestions[0]!.handler).toContain("leaseJob: jobId");
  });

  it("the range must be the index's: its field right after the equalities, a constant lower bound, not a search index", () => {
    const over = (query: string) => handler(mutation(`for (const i of await ctx.db.query("items")${query}.collect()) await ctx.db.delete(i._id);`));
    expect(over('.withIndex("by_kind_at", (q) => q.lt("at", Date.now()))')).toMatchObject({ class: "global", reason: expect.stringContaining("not the field of `items.by_kind_at` right after its equalities") });
    expect(over('.withIndex("by_at", (q) => q.gt("at", pick()).lt("at", Date.now()))')).toMatchObject({ class: "global", reason: expect.stringContaining("a lower bound that is not a constant") });
    expect(over('.withSearchIndex("search", (q) => q.search("kind", "a")).filter((q) => q.lt(q.field("at"), Date.now()))').class).toBe("global");
  });

  it("the other conditions of a filter are noted: a row they leave out is due all the same", () => {
    const note = (query: string) => handler(mutation(`for (const i of await ctx.db.query("items")${query}.collect()) await ctx.db.delete(i._id);`)).suggestions[0]!.notes.join("\n");
    expect(note('.withIndex("by_at", (q) => q.lt("at", Date.now())).filter((q) => q.neq(q.field("kind"), "a"))')).toContain("other conditions");
    expect(note('.filter((q) => q.and(q.lt(q.field("at"), Date.now()), q.neq(q.field("kind"), "a")))')).toContain("other conditions");
    expect(note('.filter((q) => q.lt(q.field("at"), Date.now()))')).not.toContain("other conditions");
  });

  it("says so when a handler reaches too much to be read", () => {
    const chain = Array.from({ length: 45 }, (_, i) => `async function f${i}(ctx) { await f${i + 1}(ctx); }`).join("\n");
    expect(handler(`${mutation("await f0(ctx);")}${chain}\nasync function f45(ctx) {}\n`).reason).toBe("it reaches too many functions to be read statically");
  });

  it("an action that hands the ids on in one batch", () => {
    const c = handler(`export const due = internalQuery({ args: {}, handler: async (ctx) => await ${DUE}.collect() });
export const purge = internalMutation({ args: {}, handler: async (ctx, { ids }) => { for (const id of ids) await ctx.db.delete(id); } });
export const run = internalAction({ args: {}, handler: async (ctx) => {
  const items = await ctx.runQuery(internal.a.due, {});
  await ctx.runMutation(internal.a.purge, { ids: items.map((i) => i._id) });
} });
`);
    expect(c.class).toBe("sweep");
    expect(c.suggestions[0]!.schema).toContain("internal.a.runDue");
  });

  it("names it suggests do not collide with the module's own functions", () => {
    const c = handler(`${mutation("")}export const cDue = internalMutation({ args: {}, handler: async () => {} });\n`.replace('handler: async (ctx, args) => {\n\n}', 'handler: async (ctx) => {\nfor (const u of await ctx.db.query("users").collect()) await ctx.scheduler.runAfter(0, internal.a.cDue, { id: u._id });\n}'));
    expect(c.class).toBe("schedule");
    expect(c.suggestions[0]!.schema).toContain("internal.a.cDue2");
  });

  it("two crons of one handler: the second needs no suggestion of its own", () => {
    const m = tmp(`h${seq++}`, {
      "crons.ts": 'import { cronJobs } from "convex/server";\nimport { internal } from "./_generated/api";\nconst crons = cronJobs();\ncrons.interval("x", { minutes: 1 }, internal.a.run);\nif (process.env.NIGHT) crons.cron("y", "0 3 * * *", internal.a.run);\nexport default crons;\n',
      "schema.ts": SCHEMA,
      "a.ts": SERVER + mutation(`for (const i of await ${DUE}.collect()) await ctx.db.delete(i._id);`),
    }, (dir) => migrateConvex({ src: dir, dryRun: true }));
    expect(m.crons.map((c) => [c.class, c.suggestions.length])).toEqual([["sweep", 1], ["sweep", 0]]);
    expect(m.report).toContain("The suggestion for an earlier cron of `a:run` covers it.");
  });

  it("a schedule that is not a literal leaves its place open", () => {
    const c = handler(mutation('for (const u of await ctx.db.query("users").collect()) await ctx.runMutation(internal.a.other, { id: u._id });') + "export const other = internalMutation({ args: {}, handler: async () => {} });\n", {
      cron: 'crons.daily("c", { hourUTC: Number(process.env.HOUR), minuteUTC: 0 }, internal.a.run);',
    });
    expect(c.class).toBe("schedule");
    noSchedule(c);
  });

  it("what a suggestion needs and the source does not give is a hole that cannot run, never a guess", () => {
    const FAN = mutation('for (const u of await ctx.db.query("users").collect()) await ctx.runMutation(internal.a.other, { id: u._id });') + "export const other = internalMutation({ args: {}, handler: async () => {} });\n";
    // Every way a part of the schedule is not read: a name, a spread, a part left out, an object from elsewhere.
    for (const cron of [
      'const { hourUTC } = env();\ncrons.daily("c", { hourUTC, minuteUTC: 0 }, internal.a.run);',
      'crons.daily("c", { ...env(), minuteUTC: 0 }, internal.a.run);',
      'crons.daily("c", { hourUTC: 3 }, internal.a.run);',
      'crons.weekly("c", env(), internal.a.run);',
      'crons.monthly("c", { day: env(), hourUTC: 0, minuteUTC: 0 }, internal.a.run);',
      'crons.interval("c", { hours: 1, minutes: env() }, internal.a.run);',
      'crons.cron("c", env(), internal.a.run);',
    ]) noSchedule(handler(FAN, { cron }));
    // The parts that are read still are, by name too.
    expect(handler(FAN, { cron: 'const hourUTC = 5;\ncrons.daily("c", { hourUTC, minuteUTC: 0 }, internal.a.run);' }).suggestions[0]!.handler).toContain('parseCron("0 5 * * *")');
    // An argument that is not a literal does not compile.
    const args = handler(FAN.replace("{ id: u._id }", '{ id: u._id, day: today(), kind: "x" }')).suggestions[0]!.handler;
    expect(args).toContain('internal.a.other, { day: /* write it here, the cron passes today() */, kind: "x" });');
    expect(ts.transpileModule(args, { reportDiagnostics: true }).diagnostics?.length).toBeGreaterThan(0);
    // Options `.due()` has a default for are left out, and said so.
    const sweep = handler(mutation(`for (const i of await ${DUE}.take(size())) await ctx.db.delete(i._id);`), { cron: 'crons.cron("c", env(), internal.a.run);' }).suggestions[0]!;
    expect(sweep.schema).toBe('.index("by_at", ["at"])\n.due("at", internal.a.run)');
    expect(sweep.notes.join("\n")).toContain("there is no `coalesceMs`");
    expect(sweep.notes.join("\n")).toContain("`batch` is left at its default, 100");
  });

  it("values that lead back to themselves end", () => {
    const loop = "async function f(ctx, a) { if (a.x) return await g(ctx, a.y); return await g(ctx, a.z); }\nasync function g(ctx, a) { if (a.x) return await f(ctx, a.y); return await f(ctx, a.z); }\n";
    expect(handler(`${mutation("for (const i of await f(ctx, args)) await ctx.db.delete(i._id);")}${loop}`).class).toBe("global");
    expect(handler(mutation("const { rows } = rows;\nawait ctx.db.delete(rows._id);")).class).toBe("global");
  }, 20_000);

  it("functions that call each other end; an app without crons has no section", () => {
    expect(handler(`${mutation(`await f(ctx);`)}async function f(ctx) { await g(ctx); }\nasync function g(ctx) { await f(ctx); }\n`)).toMatchObject({ class: "global", reason: "no index range on Date.now()" });
    const m = tmp(`h${seq++}`, { "a.ts": SERVER }, (dir) => migrateConvex({ src: dir, dryRun: true }));
    expect(m.crons).toEqual([]);
    expect(m.report).not.toContain("## Crons");
  });

  it("the package's own fixture app keeps its crons where they are", () => {
    const m = migrateConvex({ src: fileURLToPath(new URL("./fixtures/convex-app/convex", import.meta.url)), dryRun: true });
    expect(m.crons.map((c) => c.class)).toEqual(["global", "global", "global"]);
    expect(readFileSync(join(FIXTURE, "crons.ts"), "utf8")).not.toContain("maintenance");
  });
});
