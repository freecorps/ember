// The floors of integer ids (`id-floor.ts`, #1145) on a random walk: rows made and deleted, starts that move the bookmark's
// field with no restore, restores to any time before, clocks that go back, a plugin that comes and goes, rollbacks to the
// version before #1145 and upgrades, and imported rows with ids of their own, any distance above the others. Every id has to
// be above all that were given before it, those of erased times too.
// What the product does not promise is left out: a restore around a start that could not read the bookmark (contracts.md);
// and after a restore that erased an import, the operator does what the README says before anybody signs up: one row again,
// with an id above them all.
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import type { BetterAuthOptions } from "better-auth";
import { organization } from "better-auth/plugins";
import { expect, it } from "vitest";
import { migrate, type SqlLike } from "../../src/ddl.ts";
import { bootIdFloors, idFloor, idFloorDDL } from "../../src/id-floor.ts";
import { bootIdFloorsBefore1145 } from "./id-floor-before-1145.ts";

const base = { emailAndPassword: { enabled: true }, advanced: { database: { generateId: "serial" } } } as BetterAuthOptions;
const withPlugin = { ...base, plugins: [organization()] } as BetterAuthOptions;
/** Of each: what a boot compares with, the same all along. */
const DDL = new Map([base, withPlugin].map((o) => [o, idFloorDDL(o).filter((stmt) => stmt.startsWith("CREATE TRIGGER"))]));
const AT = "2026-01-01T00:00:00.000Z";
/** Rows a second: what one object makes in production, at most (`RATE`). */
const MADE = { user: 250, session: 1_000, organization: 250 };
type Model = keyof typeof MADE;
const COLUMNS: Record<Model, [string, (id: number) => SQLInputValue[]]> = {
  user: [`"id", "name", "email", "emailVerified", "createdAt", "updatedAt"`, (id) => [id, "Synthetic", `${id}@example.test`, 0, AT, AT]],
  session: [`"id", "userId", "token", "expiresAt", "createdAt", "updatedAt"`, (id) => [id, 1, `t${id}`, AT, AT, AT]],
  organization: [`"id", "name", "slug", "createdAt"`, (id) => [id, "Synthetic", `o${id}`, AT]],
};
/** The rows that a walk makes in all: under a whole gap (2^24), which is what a deep restore rests on. */
const BUDGET = 12_000_000;

/** mulberry32. */
const seeded = (seed: number) => () => {
  let t = (seed += 0x6d2b79f5);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

const seen: Record<string, number> = {};
function walk(seed: number, steps: number): void {
  const random = seeded(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
  const count = (what: string) => (seen[what] = (seen[what] ?? 0) + 1);
  const log: string[] = [];
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  /** Each compiled once for a database: that is most of a walk's time. */
  const statements = new Map<string, StatementSync>();
  const sql: SqlLike = {
    exec: (q, ...p) => {
      const s = statements.get(q) ?? db.prepare(q);
      statements.set(q, s);
      const rows = s.all(...(p as SQLInputValue[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
  sql.exec(`CREATE TABLE "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
  // The world: what a restore does not take back.
  let [now, field, before, plugin] = [Date.parse(AT), Math.floor(random() * 3), random() < 0.5, random() < 0.5];
  const given: Record<Model, number> = { user: 0, session: 0, organization: 0 };
  const left: Record<Model, number> = { user: BUDGET, session: BUDGET, organization: BUDGET };
  let started = now;
  /** The imports so far, on any time: one that a restore's time has not had was erased. */
  let imports = 0;

  const boot = (clock: number) => {
    const o = plugin ? withPlugin : base;
    // The tables that there are do not change: a migration only where some are not there.
    if (!sql.exec(`SELECT 1 FROM sqlite_master WHERE name = ?`, plugin ? "organization" : "user").toArray().length) migrate(sql, o);
    const have = new Set(sql.exec(`SELECT sql FROM sqlite_master WHERE type = 'trigger'`).toArray().map((r) => r.sql));
    const current = DDL.get(o)!.every((stmt) => have.has(stmt));
    db.exec("BEGIN");
    (before ? bootIdFloorsBefore1145 : bootIdFloors)(sql, o, current, field.toString(16).padStart(8, "0"), clock);
    db.exec("COMMIT");
    started = now;
  };
  const keptTime = () => {
    const [r] = sql.exec(`SELECT json_extract("value", '$.time') AS t FROM "_ember_auth_meta" WHERE "key" = 'id_floor'`).toArray();
    return typeof r?.t === "number" ? r.t : null;
  };
  /** The clock of the machine that starts it: right within 10 s, or so wrong that it shows. */
  const clock = () => {
    const kept = keptTime();
    if (kept !== null && random() < 0.1) return count("a clock that went back"), kept - 1 - Math.floor(random() * 86_400_000);
    return now + Math.floor((random() - 0.5) * 20_000);
  };
  /** A user with this id, as an import writes it. */
  const bring = (id: number) => {
    sql.exec(`INSERT INTO "user" (${COLUMNS.user[0]}) VALUES (${COLUMNS.user[1](0).map(() => "?").join(", ")})`, ...COLUMNS.user[1](id));
    given.user = id;
    imports++;
  };
  /** The object is awake for a while, and makes rows: up to all that it can. */
  const awake = () => {
    const ms = pick([100, 5_000, 60_000, 3_600_000]) * random();
    now += ms;
    for (const m of ["user", "session", ...(plugin ? ["organization"] : [])] as Model[]) {
      const n = Math.min(left[m], Math.floor(((ms * MADE[m]) / 1_000) * pick([0, 0.01, 1])));
      if (!n) continue;
      left[m] -= n;
      const top = Number(sql.exec(`SELECT MAX("id") AS id FROM "${m}"`).toArray()[0]!.id ?? 0);
      const first = Math.max(top, idFloor(sql, m) ?? 0) + 1;
      if (first <= given[m]) throw new Error(`seed ${seed}: ${m} ${first} may be given twice (the highest so far: ${given[m]}) after\n${log.join("\n")}`);
      given[m] = first + n - 1;
      // The last of them alone: the others would only make the walk slower.
      sql.exec(`INSERT INTO "${m}" (${COLUMNS[m][0]}) VALUES (${COLUMNS[m][1](0).map(() => "?").join(", ")})`, ...COLUMNS[m][1](given[m]));
      if (random() < 0.3) sql.exec(`DELETE FROM "${m}" WHERE "id" = ?`, given[m]);
    }
  };

  const times: Array<[name: string, bytes: Uint8Array, imports: number]> = [];
  boot(clock());
  for (let i = 0; i < steps; i++) {
    awake();
    if (random() < 0.4) times.push([`${i} (field ${field}, up ${Math.round((now - started) / 1000)} s)`, db.serialize(), imports]);
    if (random() < 0.15) {
      bring(given.user + 1 + Math.floor(random() * pick([100, 100_000, 2 ** 26])));
      count("an import");
      log.push(`${i} import up to ${given.user}`);
    }
    awake();
    let erased = false;
    const what = pick(["idle", "idle", "idle", "restore", "restore", "deploy"] as const);
    if (what === "idle") {
      now += 80_000 + random() * pick([60_000, 3_600_000, 3 * 86_400_000]);
      field++;
    } else if (what === "restore") {
      if (!times.length) continue;
      const [name, bytes, had] = pick(random() < 0.5 ? times.slice(-1) : times);
      erased = had < imports;
      now += random() * pick([1_000, 60_000, 86_400_000]);
      statements.clear();
      db.deserialize(bytes);
      // A start that ended before it kept the field leaves two steps.
      field += random() < 0.1 ? 2 : 1;
      log.push(`restore to ${name}`);
    }
    // A deploy often comes with a start, and does not always move the field.
    if (what === "deploy" || random() < 0.2) {
      const was = [before, plugin];
      [before, plugin] = [random() < 0.4, random() < 0.6];
      if (before !== was[0]) count(before ? "a rollback" : "an upgrade");
      if (plugin !== was[1]) count(plugin ? "a plugin back" : "a plugin away");
    }
    count(what);
    log.push(`${i} ${what}: field ${field}, ${before ? "the version before" : "this version"}, ${plugin ? "with" : "without"} the plugin`);
    boot(clock());
    if (erased) (bring(given.user + 1), count("an import erased"));
  }
  db.close();
}

it.each([0, 1, 2, 3])("no id is given twice (part %i)", (part) => {
  for (let i = 0; i < 75; i++) walk(1 + part * 75 + i, 40);
  // Each kind of step was there, and often.
  for (const what of ["idle", "restore", "deploy", "a rollback", "an upgrade", "a plugin back", "a plugin away", "a clock that went back", "an import", "an import erased"]) expect([what, (seen[what] ?? 0) > 50]).toEqual([what, true]);
});
