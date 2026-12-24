// The arm walk of due indexes (#247, docs/design/due-indexes.md §6.1): `ember deploy` wakes every shard for the `.due()`
// bindings no complete walk covered yet, paced and resumable from any machine (the registry's `due_armed`), and never
// fails the deploy; `ember due arm` runs it by hand. Against the fake Cloudflare account and its node:sqlite D1,
// with a Worker that answers `POST /api/_ember/due/arm` as the runtime does (packages/runtime/test/due-indexes.test.ts).
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { projectFrom, validateConfig, type Project } from "../src/config.ts";
import { deploy, type DeployOptions } from "../src/deploy/index.ts";
import { destroy } from "../src/destroy.ts";
import { dueArmCommand, dueArmOne, readDueRecord, stampDeployed, walkDueArm, type DueArmAnswer } from "../src/due.ts";
import { deployWithDashboard } from "../src/dashboard-link.ts";
import { keptProgress, type WalkProgress } from "../src/shard-walk.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `due-arm-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
/** A checkout; `of`: another one of the same repository (its ember.json, no local state). */
function repo(of?: Project): Project {
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  const config = of ? validateConfig(JSON.parse(readFileSync(join(of.root, "ember.json"), "utf8"))) : validateConfig({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {} } });
  writeFileSync(join(dir, "ember.json"), JSON.stringify(config));
  return projectFrom(dir, config);
}

const CODE = "export default { fetch() { return new Response('ok') } }";
const WORKER = "ember-chat-prod";
const BASE = `https://${WORKER}.acme.workers.dev`;
const A = "sessions.by_expiresAt#aaaaaaaa";
const B = "tasks.by_at#bbbbbbbb";
const bundle = (bindings: string[]): NonNullable<DeployOptions["prebuilt"]> => ({
  build: { code: CODE, entry: "entry.mjs", outFile: "index.js", bytes: CODE.length, sha256: "f".repeat(64), auth: null, dueIndexes: 1 },
  hasCrons: false,
  schemaVersion: String(bindings.length).repeat(64),
  schema: { tables: Object.fromEntries(bindings.map((b) => [b.split(".")[0]!, { indexes: [], due: [{ index: b.split(/[.#]/)[1]!, field: "at", batch: 100, fn: "t:due", binding: b }] }])) } as never,
});

function world() {
  const cf = fakeAccount({ namespaces: true, versions: true });
  /** The Worker: the bindings its live version has, what each shard answers instead, and the shards asked, in order. */
  const live = {
    bindings: [] as string[], asked: [] as string[], fail: {} as Record<string, () => Response | Partial<DueArmAnswer>>, stale: 0,
    /** Every shard but `global:main` answers this. */
    others: null as null | (() => Response | Partial<DueArmAnswer>),
    /** The other admin endpoints (`GET shards`, `shards/migration`, `status`...), by path. */
    api: {} as Record<string, (url: URL) => unknown>,
    features: [] as string[],
    inFlight: 0, most: 0,
    /** Waits inside a shard's answer. */
    hold: null as null | ((shard: string) => Promise<void>),
  };
  const waits: number[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== BASE) return cf.fetchImpl(input, init);
    const path = url.pathname.slice("/api/_ember/".length);
    if (live.api[path]) {
      const r = live.api[path](url);
      return r instanceof Response ? r : Response.json(r);
    }
    if (path !== "due/arm") return Response.json({ ok: true, features: live.features, directory: { protocol: 1 } }, { status: path === "capabilities" ? 200 : 404 });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer admin");
    const { shard } = JSON.parse(String(init?.body)) as { shard: string };
    live.asked.push(shard);
    live.most = Math.max(live.most, ++live.inFlight);
    await live.hold?.(shard);
    live.inFlight--;
    if (live.stale > 0) {
      live.stale--;
      return Response.json({ ok: true, shard, bindings: [], armed: null, refused: null });
    }
    const f = live.fail[shard]?.() ?? (shard === "global:main" ? undefined : live.others?.());
    if (f instanceof Response) return f;
    return Response.json({ ok: true, shard, bindings: live.bindings, armed: shard.endsWith("0") ? 1 : null, refused: null, ...f });
  }) as typeof fetch;
  const db = () => [...cf.dbs.values()][0]!.db;
  const sql = (q: string, ...p: Array<string | number | null>) => db().prepare(q).all(...p) as Array<Record<string, unknown>>;
  const exec = async (q: string, ...p: unknown[]) => sql(q, ...(p as Array<string | number | null>));
  const lines: string[] = [];
  const sleep = async (ms: number) => void waits.push(ms);
  const run = async (project: Project, bindings: string[], extra: Partial<DeployOptions> = {}) => {
    live.bindings = bindings;
    live.asked.length = lines.length = waits.length = 0;
    return deploy(project, { env: "prod", token: "t", accountId: "acc", fetch: fetchImpl, sleep, adminToken: "admin", prebuilt: bundle(bindings), log: (l) => lines.push(l), ...extra });
  };
  const shards = (names: string[]) => names.forEach((s) => sql("INSERT OR REPLACE INTO shards (project, env, shard, kind, key, reported_at) VALUES ('chat', 'prod', ?, 'room', ?, ?)", s, s.slice(5), Date.now() + 60_000));
  /** Cloudflare's deployment in service. */
  const inService = () => {
    const all = cf.history.get(WORKER) ?? [];
    return all[0] && { id: `d-${WORKER}-${all.length}`, versions: all[0].versions.map((v) => v.version_id) };
  };
  /** The registry's row: what is armed and the walk under way, with whether it holds for the environment's version. */
  const record = () => {
    const [r] = sql("SELECT a.state, a.version_id IS e.version_id AS current FROM due_armed a LEFT JOIN environments e ON e.project = a.project AND e.env = a.env WHERE a.project = 'chat' AND a.env = 'prod'");
    if (!r) return null;
    const { deployment, ...state } = JSON.parse(String(r.state)) as { armed: string[]; walk: { bindings: string[]; after: string | null; failed: string[]; seen: unknown } | null; deployment: string | null };
    return { ...state, current: r.current === 1 && deployment === inService()?.id };
  };
  const armed = () => record()?.armed ?? [];
  /** A deployment made outside this CLI (`wrangler rollback`): the registry does not know. */
  const outside = (version_id: string) => cf.deployNow(WORKER, [{ version_id, percentage: 100 }]);
  const target = { url: BASE, adminToken: "admin", fetch: fetchImpl };
  const command = (o: { resume?: boolean; rate?: number } = {}) => {
    live.asked.length = lines.length = 0;
    return dueArmCommand({ exec, project: "chat", env: "prod", target, sleep, active: async () => inService(), log: (l) => lines.push(l), ...o });
  };
  const due = () => lines.filter((l) => /due indexes|^ {4}/.test(l)).join("\n");
  return { cf, live, waits, sql, exec, lines, run, shards, record, armed, outside, command, due, fetchImpl, target };
}
const rooms = (k: number) => Array.from({ length: k }, (_, i) => `room:${String(i).padStart(3, "0")}`);

const REFUSED = { refused: { code: "MigrationRefused", message: "no\nmore" }, armed: null };
const busy = () => Response.json({ ok: false, error: { code: "Unavailable", message: "busy" } }, { status: 503 });
const unauthorized = () => Response.json({ ok: false, error: { code: "unauthorized", message: "bad token" } }, { status: 401 });

describe("ember deploy: the arm walk", () => {
  it("a first deploy has no shard to arm; one that adds a binding wakes every shard; the next wakes none", async () => {
    const w = world();
    const p = repo();
    expect((await w.run(p, [A])).dueArm).toEqual({ bindings: [A], fresh: true });
    expect(w.live.asked).toEqual([]);
    expect(w.record()).toEqual({ armed: [A], walk: null, current: true });

    w.shards(rooms(3));
    const r = await w.run(p, [A, B]);
    expect(r.dueArm).toEqual({ bindings: [B], report: { shards: 4, armed: 1, failed: [] } });
    expect(w.live.asked).toEqual(["global:main", ...rooms(3)]);
    expect(w.record()).toEqual({ armed: [A, B], walk: null, current: true });
    expect(w.due()).toBe("  due indexes: 4 shards armed for the schema's bindings (1 with rows that are or will be due)");

    // The record follows each deploy that keeps the bindings.
    for (let i = 0; i < 2; i++) {
      expect((await w.run(p, [A, B])).dueArm).toBeUndefined();
      expect(w.live.asked).toEqual([]);
      expect(w.due()).toBe("");
      expect(w.record()).toEqual({ armed: [A, B], walk: null, current: true });
    }
  });

  it("a schema without .due() asks neither the shards nor the registry; a binding that was dropped and comes back is armed again", async () => {
    const w = world();
    const p = repo();
    await w.run(p, [A, B]);
    // The registry's table is unusable: a deploy without .due() does not notice.
    w.sql("ALTER TABLE due_armed RENAME TO kept");
    expect((await w.run(p, [])).dueArm).toBeUndefined();
    expect(w.live.asked).toEqual([]);
    expect(w.due()).toBe("");
    w.sql("DROP TABLE due_armed");
    w.sql("ALTER TABLE kept RENAME TO due_armed");
    expect((await w.run(p, [A, B], { allowSchemaRollback: true })).dueArm).toEqual({ bindings: [A, B], report: { shards: 1, armed: 0, failed: [] } });
    // One of two dropped: the other stays armed.
    await w.run(p, [A], { allowSchemaRollback: true });
    expect(w.armed()).toEqual([A]);
    expect((await w.run(p, [A, B], { allowSchemaRollback: true })).dueArm).toMatchObject({ bindings: [B], report: { failed: [] } });
  });

  it("an environment whose walk is not recorded (its runtime just gained due indexes) is armed for every binding", async () => {
    const w = world();
    const p = repo();
    await w.run(p, [A, B]);
    w.sql("DELETE FROM due_armed");
    expect((await w.run(p, [A, B])).dueArm).toMatchObject({ bindings: [A, B], report: { failed: [] } });
    expect(w.armed()).toEqual([A, B]);
  });

  it("M2: after a rollback made outside the CLI every shard is armed again, whatever the record says", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    const old = w.cf.deployments.get(WORKER)!.versions[0]!.version_id;
    w.shards(rooms(2));
    await w.run(p, [A]);
    expect(w.armed()).toEqual([A]);
    // The version without the binding serves again, then this CLI deploys the schema with it.
    w.outside(old);
    expect((await w.run(p, [A])).dueArm).toEqual({ bindings: [A], report: { shards: 3, armed: 1, failed: [] } });
    expect(w.due()).toMatch(/due indexes: the running version \(.*\) is not the last one deployed from here \(.*\): every shard is armed again/);
    expect((await w.run(p, [A])).dueArm).toBeUndefined();

    // A split deployment, and one that cannot be read, are not trusted either.
    await w.run(p, [A], { gradual: 10 });
    expect((await w.run(p, [A])).dueArm).toMatchObject({ bindings: [A], report: { failed: [] } });
    expect(w.due()).toContain("the running deployment is split between versions: every shard is armed again");
    let reads = 0;
    const flaky = async (input: string | URL | Request, init?: RequestInit) => {
      // The second read of the deployments is the walk's own: the first is the deploy's, which cannot go on without it.
      if (String(input).endsWith(`/workers/scripts/${WORKER}/deployments`) && (init?.method ?? "GET") === "GET" && ++reads > 1) return Response.json({ success: false, errors: [{ code: 1, message: "down" }] }, { status: 403 });
      return w.fetchImpl(input, init);
    };
    expect((await w.run(p, [A], { fetch: flaky as typeof fetch })).dueArm).toMatchObject({ bindings: [A], report: { failed: [] } });
    expect(w.due()).toMatch(/warning: due indexes: the active version could not be read \(.*\): every shard is armed again/);
    // A deploy that did not record its version (its record is of the version before) is not trusted.
    w.sql("UPDATE environments SET version_id = 'unknown'");
    expect((await w.run(p, [A])).dueArm).toMatchObject({ bindings: [A], report: { failed: [] } });
  });

  it("#635: after a rollback made outside the CLI and undone, every shard is armed again", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    const old = w.cf.deployments.get(WORKER)!.versions[0]!.version_id;
    w.shards(rooms(2));
    const { versionId } = await w.run(p, [A]);
    expect((await w.run(p, [A])).dueArm).toBeUndefined();
    const now = w.cf.deployments.get(WORKER)!.versions[0]!.version_id;
    expect(now).not.toBe(versionId);
    // The shard that ran the version without the binding has no alarm for the rows written meanwhile.
    w.outside(old);
    w.outside(now);
    expect((await w.run(p, [A])).dueArm).toEqual({ bindings: [A], report: { shards: 3, armed: 1, failed: [] } });
    expect(w.due()).toContain("the running version was put in service again since the last deploy, so another one may have run in between: every shard is armed again");
    expect((await w.run(p, [A])).dueArm).toBeUndefined();
  });

  it("#635: `ember due arm` takes no record for its own across such a rollback, and records the deployment it began under", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    const old = w.cf.deployments.get(WORKER)!.versions[0]!.version_id;
    w.shards(rooms(2));
    await w.run(p, [A]);
    const now = w.cf.deployments.get(WORKER)!.versions[0]!.version_id;
    w.outside(old);
    w.outside(now);
    expect(w.record()).toMatchObject({ armed: [A], current: false });
    await w.command();
    expect(new Set(w.live.asked)).toEqual(new Set(["global:main", ...rooms(2)]));
    expect(w.record()).toEqual({ armed: [A], walk: null, current: true });
    expect((await w.run(p, [A])).dueArm).toBeUndefined();
  });

  it("#635: a record from before the CLI kept the deployment, and one stamped while another version served, arm again", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(2));
    await w.run(p, [A]);
    w.sql("UPDATE due_armed SET state = json_remove(state, '$.deployment')");
    expect((await w.run(p, [A])).dueArm).toMatchObject({ bindings: [A], report: { shards: 3 } });
    expect(w.due()).toContain("the registry does not say with which deployment the running version went live: every shard is armed again");
    expect((await w.run(p, [A])).dueArm).toBeUndefined();
    const versionId = w.cf.deployments.get(WORKER)!.versions[0]!.version_id;
    const before = await readDueRecord(w.exec, "chat", "prod");
    const history = async () => [{ id: "other", versions: ["another"] }, { id: "ours", versions: [versionId] }, { id: before!.deployment, versions: ["before"] }];
    expect(await stampDeployed({ exec: w.exec, project: "chat", env: "prod", versionId, keys: [A], before, fresh: false, history, log: () => {} })).toEqual({ had: { armed: [], walk: null, deployment: null }, upTo: null });
    // A deployment without an id is not the one of a record without one, and a Worker that something else was put in service on is not new.
    const stamp = (o: Pick<Parameters<typeof stampDeployed>[0], "before" | "fresh">) => stampDeployed({ exec: w.exec, project: "chat", env: "prod", versionId, keys: [A], history: async () => [{ id: "ours", versions: [versionId] }, { id: null, versions: ["before"] }], log: () => {}, ...o });
    for (const o of [{ before: { armed: [A], walk: null, deployment: null }, fresh: false }, { before: null, fresh: true }]) expect((await stamp(o)).had).toEqual({ armed: [], walk: null, deployment: "ours" });
    expect((await w.run(p, [A])).dueArm).toMatchObject({ bindings: [A], report: { shards: 3 } });
  });

  it("another's deployment on a list that lacks the deploy's own secret is not taken for that secret's", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(1));
    await w.run(p, [A]);
    const versionId = w.cf.deployments.get(WORKER)!.versions[0]!.version_id;
    const before = await readDueRecord(w.exec, "chat", "prod");
    const stamp = async (own: Array<string | null>, ...newer: string[]) =>
      (await stampDeployed({ exec: w.exec, project: "chat", env: "prod", versionId, keys: [A], before, fresh: false, own, log: () => {}, history: async () => [...newer.map((id) => ({ id, versions: [`v-${id}`] })), { id: "me", versions: [versionId] }, { id: before!.deployment, versions: ["before"] }] })).had.armed;
    expect(await stamp(["secret"], "secret")).toEqual([A]);
    expect(await stamp(["secret"], "other")).toEqual([]);
    // Which deployment the secret made could not be read.
    expect(await stamp([null], "secret")).toEqual([]);
    expect(await stamp(["one", "two"], "two", "one")).toEqual([A]);
    expect(await stamp(["one", "two"], "one", "two")).toEqual([]);
  });

  describe("another version in service while a deploy runs: every shard is armed again", () => {
    /** Two deploys: one without the binding, one with it that armed both shards. `during` runs around the calls of the next. */
    const armedOnce = async () => {
      const w = world();
      const p = repo();
      await w.run(p, []);
      const old = w.cf.deployments.get(WORKER)!.versions[0]!.version_id;
      w.shards(rooms(2));
      await w.run(p, [A]);
      const next = (during: (call: string, when: "before" | "after") => Promise<void> | void) => {
        const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
          const call = `${init?.method ?? "GET"} ${new URL(String(input)).pathname.split(`/${WORKER}`)[1] ?? ""}`;
          await during(call, "before");
          const r = await w.fetchImpl(input, init);
          await during(call, "after");
          return r;
        }) as typeof globalThis.fetch;
        return w.run(p, [A], { fetch });
      };
      const check = async (r: Awaited<ReturnType<typeof next>>) => {
        expect(r.dueArm).toEqual({ bindings: [A], report: { shards: 3, armed: 1, failed: [] } });
        expect(w.due()).toContain("another version was in service, or may have been, while this deploy ran: every shard is armed again");
        // What was recorded holds from there on.
        expect((await w.run(p, [A])).dueArm).toBeUndefined();
      };
      return { w, p, old, next, check };
    };

    it("P2: a rollback made outside and undone, after it went live and before it recorded what was armed", async () => {
      const { w, old, next, check } = await armedOnce();
      await check(await next((call, when) => {
        if (call !== "POST /deployments" || when !== "after") return;
        const now = w.cf.deployments.get(WORKER)!.versions[0]!.version_id;
        w.outside(old);
        w.outside(now);
      }));
    });

    it("P2b: a whole deploy without the binding, between what this one read and its version", async () => {
      const { w, p, next, check } = await armedOnce();
      let done = false;
      await check(await next(async (call, when) => {
        if (done || call !== "POST /versions" || when !== "before") return;
        done = true;
        await w.run(p, [], { allowSchemaRollback: true });
        w.live.bindings = [A];
      }));
      expect(done).toBe(true);
    });

    it("P2c: a rollback made outside, which this deploy then replaces", async () => {
      const { w, old, next, check } = await armedOnce();
      await check(await next((call, when) => void (call === "POST /versions" && when === "before" && w.outside(old))));
    });

    it("a list that shows the new deployment late is asked again; one that cannot be read, or never shows it, is no proof", async () => {
      const { w, p } = await armedOnce();
      const late = (hidden: number) => {
        const shown = new Map<string, number>();
        const known = w.cf.history.get(WORKER)!.length;
        return (async (input: string | URL | Request, init?: RequestInit) => {
          const r = await w.fetchImpl(input, init);
          if ((init?.method ?? "GET") !== "GET" || !String(input).endsWith(`/${WORKER}/deployments`)) return r;
          const x = (await r.json()) as { result: { deployments: Array<{ id: string }> } };
          const list = x.result.deployments.filter((d, i, all) => all.length - i <= known || shown.set(d.id, (shown.get(d.id) ?? 0) + 1).get(d.id)! > hidden);
          return Response.json({ ...x, result: { deployments: list } });
        }) as typeof fetch;
      };
      expect((await w.run(p, [A], { fetch: late(2) })).dueArm).toBeUndefined();
      expect((await w.run(p, [A])).dueArm).toBeUndefined();
      expect((await w.run(p, [A], { fetch: late(99) })).dueArm).toMatchObject({ report: { shards: 3 } });
      await w.run(p, [A]);
      // Nor is one that ends before the deployment it has to go back to.
      const cut = (async (input: string | URL | Request, init?: RequestInit) => {
        const r = await w.fetchImpl(input, init);
        if ((init?.method ?? "GET") !== "GET" || !String(input).endsWith(`/${WORKER}/deployments`)) return r;
        const x = (await r.json()) as { result: { deployments: unknown[] } };
        return Response.json({ ...x, result: { deployments: x.result.deployments.slice(0, 1) } });
      }) as typeof fetch;
      expect((await w.run(p, [A], { fetch: cut })).dueArm).toMatchObject({ report: { shards: 3 } });
      let live = false;
      const down = (async (input: string | URL | Request, init?: RequestInit) => {
        if (live && (init?.method ?? "GET") === "GET" && String(input).endsWith(`/${WORKER}/deployments`)) return Response.json({ success: false, errors: [{ code: 1, message: "down" }] }, { status: 403 });
        live ||= init?.method === "POST" && String(input).endsWith("/deployments");
        return w.fetchImpl(input, init);
      }) as typeof fetch;
      expect((await w.run(p, [A], { fetch: down })).dueArm).toMatchObject({ report: { shards: 3 } });
      expect(w.due()).toMatch(/Cloudflare's list of deployments could not be read \(.*down.*\): every shard is armed again/);
    });
  });

  it("is paced: 50 shards a second by default, --due-arm-rate otherwise; says how far it is", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(120));
    await w.run(p, [A]);
    // 120 shards: three seconds' worth, so two waits of about a second.
    expect(w.waits.filter((ms) => ms > 0 && ms <= 1_000)).toHaveLength(2);
    expect(w.due()).toContain("arming 120 shards, about 3 s at 50/s");
    await w.run(p, [A, B], { dueArm: { rate: 120 } });
    expect(w.waits.filter((ms) => ms > 0 && ms <= 1_000)).toHaveLength(0);
    w.shards(rooms(700));
    w.sql("DELETE FROM due_armed");
    await w.run(p, [A, B]);
    expect(w.due()).toContain("  due indexes: 500 of 700 shards asked\n");
  });

  it("a shard that hangs holds its own call only", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(200));
    let release!: () => void;
    const hung = new Promise<void>((r) => (release = r));
    w.live.hold = async (s) => {
      if (s === "room:000") await hung;
      // The others go on to the last one while it hangs.
      else if (s === "room:199") release();
    };
    expect((await w.run(p, [A])).dueArm).toMatchObject({ report: { shards: 201, failed: [] } });
  });

  it.each([
    ["the default rate: a second's worth", undefined, 50],
    ["a high rate: 100", 1_000, 100],
  ])("calls in flight are capped when no shard answers, at %s", async (_name, rate, cap) => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(200));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    w.live.hold = (s) => (s === "global:main" ? Promise.resolve() : held);
    const run = w.run(p, [A], rate === undefined ? {} : { dueArm: { rate } });
    try {
      await vi.waitFor(() => expect(w.live.inFlight).toBe(cap), { timeout: 5_000 });
      // The harness's sleep does not wait: a walk without the cap would go on to the 200th shard here.
      for (let i = 0; i < 50; i++) await new Promise((r) => setTimeout(r));
      expect(w.live.inFlight).toBe(cap);
    } finally {
      release();
    }
    expect((await run).dueArm).toMatchObject({ report: { shards: 201, failed: [] } });
    expect(w.live.most).toBe(cap);
  });

  it("waits for the deployed version, and asks again a shard that still ran the old one", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(2));
    w.live.stale = 3; // global:main answers three times from the version before the deploy
    let old = 2;
    w.live.fail["room:001"] = () => (old-- > 0 ? { bindings: [] } : {});
    const r = await w.run(p, [A]);
    expect(r.dueArm).toMatchObject({ report: { shards: 3, failed: [] } });
    expect(w.live.asked).toEqual([...Array<string>(4).fill("global:main"), "room:000", "room:001", "room:001", "room:001"]);
    expect(w.armed()).toEqual([A]);
  });

  it("asks a shard created during the walk", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(["room:b", "room:c"]);
    w.live.fail["room:c"] = () => (w.shards(["room:a"]), {});
    expect((await w.run(p, [A])).dueArm).toMatchObject({ report: { shards: 4, failed: [] } });
    expect(w.live.asked).toEqual(["global:main", "room:b", "room:c", "room:a"]);
  });

  it("shards that cannot be armed do not fail the deploy; a refusal is not asked again in the same walk", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(10));
    w.live.fail["room:003"] = () => REFUSED;
    w.live.fail["room:007"] = busy;
    const r = await w.run(p, [A]);
    expect(r.versionId).toBeTruthy();
    expect(r.dueArm).toMatchObject({ report: { shards: 9, failed: [{ shard: "room:003", error: "MigrationRefused: no" }, { shard: "room:007" }] } });
    expect(w.live.asked.filter((s) => s === "room:003")).toHaveLength(1);
    expect(w.live.asked.filter((s) => s === "room:007")).toHaveLength(4);
    expect(w.due()).toMatch(/warning: due indexes: 2 shards not armed: .*ember due arm --env prod --resume .*\n {4}room:003: MigrationRefused: no\n {4}room:007: .*Unavailable: busy/);
    expect(w.record()).toEqual({ armed: [], walk: { bindings: [A], after: "room:009", failed: ["room:003", "room:007"], seen: expect.any(String) }, current: true });

    // --resume, from the registry alone (another machine), asks only them.
    w.live.fail = {};
    expect(await w.command({ resume: true })).toEqual({ shards: 3, armed: 0, failed: [] });
    expect(w.live.asked).toEqual(["global:main", "global:main", "room:003", "room:007"]);
    expect(w.record()).toEqual({ armed: [A], walk: null, current: true });
    await w.command({ resume: true });
    expect(w.due()).toContain("nothing to resume, every shard was armed");
  });

  it("M3: one shard that never arms costs the next deploys that shard, not the walk", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(500));
    w.live.fail["room:250"] = () => REFUSED;
    await w.run(p, [A]);
    expect(w.live.asked).toHaveLength(501);
    // Each deploy from another checkout: nothing local is needed.
    for (let i = 0; i < 2; i++) {
      const r = await w.run(repo(p), [A]);
      expect(r.dueArm).toMatchObject({ bindings: [A], report: { failed: [{ shard: "room:250" }] } });
      expect(w.live.asked).toEqual(["global:main", "room:250"]);
    }
    // A new binding is a walk of its own, for both.
    await w.run(repo(p), [A, B]);
    expect(w.live.asked).toHaveLength(501);
    w.live.fail = {};
    await w.run(repo(p), [B], { allowSchemaRollback: true });
    expect(w.live.asked).toEqual(["global:main", "room:250"]);
    expect(w.record()).toEqual({ armed: [B], walk: null, current: true });
  });

  it("keeps at most 500 names, and the cursor: the others are left over for their groups", () => {
    const s = rooms(9);
    expect(keptProgress("room:008", ["global:main", "room:007", "room:001"], 3)).toEqual({ after: "room:008", failed: ["room:001", "room:007"], rest: [] });
    expect(keptProgress("room:008", s.slice(2), 3)).toEqual({ after: "room:008", failed: ["room:002", "room:003", "room:004"], rest: ["room:005", "room:006", "room:007", "room:008"] });
    // Shards past the cursor are asked anyway.
    expect(keptProgress("room:003", ["room:002", "room:006"], 3)).toEqual({ after: "room:003", failed: ["room:002"], rest: [] });
    expect(keptProgress(null, ["room:002"], 3)).toEqual({ after: null, failed: [], rest: [] });
  });

  it("M4: --wait reports a refused migration at once: no walk, and the next deploy does it", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(1_000));
    w.live.others = () => REFUSED;
    const migrationError = { at: 1, fromVersion: null, toVersion: "1", code: "MigrationRefused", message: "no" };
    w.live.api.status = (url) => ({ ok: true, expectedVersion: "1".repeat(64), shards: url.searchParams.getAll("shard").map((shard) => ({ shard, ready: false, staged: [], schemaVersion: null, migrationError, lastMigrationError: null })) });
    await expect(w.run(p, [A], { wait: true })).rejects.toThrow(/refused/i);
    expect(w.live.asked).toEqual([]);
    expect(w.due()).toMatch(/takes effect at each shard's next wake \(shards refuse this deploy's migration: fix it and deploy again\)/);
    expect(w.record()).toEqual({ armed: [], walk: null, current: true });
  });

  it("M4: no shard is asked when global:main refuses, and the walk stops when the first 100 all fail", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(1_000));
    w.live.fail["global:main"] = () => REFUSED;
    expect((await w.run(p, [A])).dueArm).toMatchObject({ report: { shards: 0, stopped: expect.stringContaining("global:main refuses") as string } });
    expect(w.live.asked).toEqual(["global:main"]);
    expect(w.due()).toMatch(/the arm walk stopped: global:main refuses to serve this version.*\n {4}global:main: MigrationRefused: no/);

    w.live.fail = {};
    w.live.others = () => REFUSED;
    const r = await w.run(p, [A]);
    expect(r.dueArm).toMatchObject({ report: { shards: 1, stopped: expect.stringMatching(/^none of the first 1\d\d shards asked was armed$/) as string } });
    expect(w.live.asked.length).toBeLessThanOrEqual(1 + 150);
    expect(w.waits.filter((ms) => ms > 1_000)).toEqual([]); // no retry
    const kept = w.record()!.walk!;
    expect(kept.failed.length).toBeGreaterThanOrEqual(100);

    // The next one goes on after them, then asks them again.
    w.live.others = null;
    expect((await w.run(p, [A])).dueArm).toMatchObject({ report: { shards: 1_001, failed: [] } });
    expect(w.live.asked[1]).toBe(rooms(1_000)[kept.failed.length]);
    expect(w.armed()).toEqual([A]);
  });

  it("the stop counts the shards that failed, not those still on the older version, which are asked again", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(1_000));
    // One shard on the older version does not keep a walk going whose every other shard fails.
    w.live.others = () => REFUSED;
    w.live.fail["room:003"] = () => ({ bindings: [] });
    expect((await w.run(p, [A])).dueArm).toMatchObject({ report: { stopped: expect.stringMatching(/^none of the first 1\d\d shards asked was armed$/) as string } });
    expect(w.live.asked.length).toBeLessThanOrEqual(1 + 151);

    // A version that takes its time to reach the shards: every one is asked, and again once they have it.
    const slow = world();
    const q = repo();
    await slow.run(q, []);
    slow.shards(rooms(300));
    let old = 300;
    slow.live.others = () => (old-- > 0 ? { bindings: [] } : {});
    expect((await slow.run(q, [A])).dueArm).toMatchObject({ report: { shards: 301, failed: [] } });
    expect(slow.armed()).toEqual([A]);
  });

  it("walks after --wait, also when the wait timed out", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(1));
    let ready = true;
    w.live.api.status = () => (expect(w.live.asked).toEqual([]), { ok: true, expectedVersion: "1".repeat(64), shards: [{ shard: "global:main", ready, staged: [], expectedVersion: "1".repeat(64), schemaVersion: "0".repeat(64), migrationError: null, lastMigrationError: null }] });
    expect(await w.run(p, [A], { wait: true })).toMatchObject({ shards: [{ shard: "global:main" }], dueArm: { report: { shards: 2 } } });
    w.sql("DELETE FROM due_armed");
    ready = false;
    await expect(w.run(p, [A], { wait: { timeoutMs: 1 } })).rejects.toThrow(/Timed out/);
    expect(w.armed()).toEqual([A]);
  });

  it("links the dashboard before the walk", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(1));
    const order: string[] = [];
    w.live.hold = async (s) => void order.push(s);
    await w.run(p, [A], { beforeDueArm: async () => void order.push("linked") });
    expect(order).toEqual(["linked", "global:main", "room:000"]);
    // Nothing to walk: the deploy resolves, and that links it (deployWithDashboard).
    order.length = 0;
    await w.run(p, [A], { beforeDueArm: async () => void order.push("linked") });
    expect(order).toEqual([]);
    const io = { interactive: false, prompter: null as never, log: () => {}, show: () => {} };
    expect(await deployWithDashboard(p, { flag: false, env: "prod", dryRun: false, io, client: () => w.cf.client, registry: async () => null as never, deploy: async (_t, finish) => (await finish(), "ok") })).toBe("ok");
  });

  it("a walk that stops half way goes on from the last shard it asked", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(6));
    // The token is refused half way (rotated): no shard would answer, so the walk stops.
    w.live.fail["room:004"] = unauthorized;
    const r = await w.run(p, [A], { dueArm: { rate: 2 } });
    expect(r.dueArm).toMatchObject({ bindings: [A], skipped: expect.stringContaining("unauthorized") as string });
    expect(w.due()).toMatch(/warning: due indexes: the arm walk stopped .*ember due arm --env prod --resume/);
    expect(w.record()!.walk).toMatchObject({ after: "room:003", failed: [] });
    w.live.fail = {};
    await w.command({ resume: true });
    expect(w.live.asked).toEqual(["global:main", "global:main", "room:004", "room:005"]);
    expect(w.armed()).toEqual([A]);
  });

  it("does not walk with --no-due-arm, on a gradual deploy, in a migration's deploy, without a token or without a registry; each says how to arm", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    for (const [extra, why] of [
      [{ dueArm: false }, /^ {2}due indexes: a new binding takes effect at each shard's next wake \(--no-due-arm\); .*ember due arm --env prod$/],
      [{ directory: { holder: "h", bundleHash: "f".repeat(64) } }, /^ {2}due indexes: .*\(a migration's deploy\)/],
      [{ gradual: 10 }, /^ {2}due indexes: .*\(a gradual deployment: the previous version still answers\)/],
      [{ adminToken: "" }, /warning: due indexes: .*\(no EMBER_ADMIN_TOKEN\)/],
      [{ registry: false }, /^ {2}warning: due indexes: .*\(no account registry, so no list of shards\)/],
    ] as Array<[Partial<DeployOptions>, RegExp]>) {
      const migration = extra.directory;
      if (migration) w.sql("UPDATE environments SET dir_op = ?", migration.holder);
      const r = await w.run(p, [A], extra);
      if (migration) w.sql("UPDATE environments SET dir_op = NULL");
      expect(r.dueArm).toMatchObject({ bindings: [A], skipped: expect.any(String) as string });
      expect(w.due()).toMatch(why);
      expect(w.live.asked).toEqual([]);
      if (extra.registry === undefined) expect(w.armed()).toEqual([]);
    }
    // The next plain deploy arms what they left.
    expect((await w.run(p, [A])).dueArm).toMatchObject({ report: { failed: [] } });
  });

  it("a walk that ends after another deploy records nothing", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(1));
    // Another machine deploys while this walk asks its last shard.
    w.live.fail["room:000"] = () => {
      w.sql("UPDATE environments SET version_id = 'other' WHERE project = 'chat' AND env = 'prod'");
      return {};
    };
    expect((await w.run(p, [A])).dueArm).toMatchObject({ report: { shards: 2, failed: [] } });
    expect(w.record()).toEqual({ armed: [], walk: null, current: false });
    w.live.fail = {};
    expect((await w.run(p, [A])).dueArm).toMatchObject({ bindings: [A], report: { failed: [] } });
    expect(w.armed()).toEqual([A]);
  });

  it("a prebuilt deploy without its schema clears the record, and says so once", async () => {
    const w = world();
    const p = repo();
    await w.run(p, [A]);
    const { schema: _, ...bare } = bundle([]);
    await w.run(p, [], { prebuilt: bare, allowSchemaRollback: true });
    expect(w.due()).toBe("  due indexes: this input has no schema, so the record of armed shards was cleared: the next deploy with .due() arms every shard again");
    expect(w.record()).toBeNull();
    await w.run(p, [], { prebuilt: bare, allowSchemaRollback: true });
    expect(w.due()).toBe("");
  });

  it("a registry that cannot be written is a warning, not a failed deploy", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    const r = await w.run(p, [A], { fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      if (/due_armed/.test(String(init?.body)) && !/CREATE TABLE/.test(String(init?.body))) return Response.json({ success: false, errors: [{ code: 7500, message: "D1 is down" }] }, { status: 500 });
      return w.fetchImpl(input, init);
    }) as typeof fetch });
    expect(r.versionId).toBeTruthy();
    expect(w.due()).toMatch(/warning: due indexes: what was armed could not be recorded \(.*D1 is down.*\)/);
    const { schema: _, ...bare } = bundle([]);
    expect((await w.run(p, [], { prebuilt: bare, allowSchemaRollback: true, fetch: (async (input: string | URL | Request, init?: RequestInit) => (/DELETE FROM due_armed/.test(String(init?.body)) ? new Response("{}", { status: 500 }) : w.fetchImpl(input, init))) as typeof fetch })).versionId).toBeTruthy();
    expect(w.due()).toMatch(/warning: due indexes: the record of armed shards could not be cleared/);
  });

  it("a catalog that cannot be read is a warning, not a failed deploy", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.live.api.capabilities = () => new Response("{}", { status: 500 });
    const r = await w.run(p, [A]);
    expect(r.versionId).toBeTruthy();
    expect(r.dueArm).toMatchObject({ skipped: expect.any(String) as string });
    expect(w.armed()).toEqual([]);
  });

  it("ember destroy forgets what was armed", async () => {
    const w = world();
    const p = repo();
    await w.run(p, [A]);
    await destroy(p, { env: "prod", yes: true, token: "t", accountId: "acc", fetch: w.fetchImpl, sleep: async () => {}, log: () => {} });
    expect(w.record()).toBeNull();
  });
});

describe("the bucketed catalog", () => {
  /** The runtime of a bucketed environment: its own list, and the catalog's state. */
  function buckets(shards: string[]) {
    const w = world();
    const state = { losses: { since: 0, acked: 0, rows: [] as unknown[] }, missing: [] as unknown[] };
    w.live.features = ["shards", "shards-kinds-all", "shards-losses", "shards-migration", "shards-occupancy-cross-check"];
    w.live.api.shards = (url) => {
      const lossy = state.losses.since > state.losses.acked;
      if (lossy && url.searchParams.get("lossy") !== "ok") return Response.json({ ok: false, error: { code: "directory_lossy", message: "an unacknowledged loss" } }, { status: 503 });
      return { ok: true, shards: shards.map((shard) => ({ shard })), next: null, ...(lossy ? { lossy: true } : {}) };
    };
    w.live.api["shards/migration"] = () => ({ ok: true, layout: "buckets", root: "decided", n: 32, incarnation: "i", dirDoId: "d", maxRowid: 0, losses: state.losses });
    w.live.api["shards/buckets"] = () => ({ ok: true, missing: state.missing, errors: [], next: null });
    return { ...w, state };
  }

  it("arms the shards the runtime lists, and records it", async () => {
    const w = buckets(["room:x", "room:y"]);
    const p = repo();
    await w.run(p, []);
    w.shards(["room:y", "room:z"]);
    expect((await w.run(p, [A])).dueArm).toEqual({ bindings: [A], report: { shards: 4, armed: 0, failed: [] } });
    expect(w.live.asked).toEqual(["global:main", "room:x", "room:y", "room:z"]);
    expect(w.armed()).toEqual([A]);
  });

  it("with an unacknowledged loss: arms the shards it knows, records nothing, points at ack-loss", async () => {
    const w = buckets(["room:x"]);
    const p = repo();
    await w.run(p, []);
    w.state.losses = { since: 1, acked: 0, rows: [] };
    const r = await w.run(p, [A]);
    expect(r.dueArm).toMatchObject({ report: { shards: 2, failed: [], incomplete: [expect.stringContaining("loss 1, acknowledged up to 0")] } });
    expect(w.due()).toMatch(/the shard catalog may miss shards, so the walk is not recorded .*\n.*loss 1.*\n.*ember shards directory ack-loss/);
    expect(w.record()).toEqual({ armed: [], walk: null, current: true });
    w.state.losses.acked = 1;
    expect((await w.run(p, [A])).dueArm).toMatchObject({ report: { shards: 2, failed: [] } });
    expect(w.armed()).toEqual([A]);
  });

  it("a gap in the catalog found before or during the walk is not recorded as armed", async () => {
    const w = buckets(["room:x"]);
    const p = repo();
    await w.run(p, []);
    w.state.missing = [["shards", "room", 3]];
    expect((await w.run(p, [A])).dueArm).toMatchObject({ report: { incomplete: [expect.stringContaining("room@3")] } });
    expect(w.armed()).toEqual([]);
    w.state.missing = [];
    w.live.fail["room:x"] = () => ((w.state.losses = { since: 1, acked: 0, rows: [] }), {});
    expect((await w.run(p, [A])).dueArm).toMatchObject({ report: { shards: 2, incomplete: [expect.stringContaining("loss 1")] } });
    expect(w.record()).toEqual({ armed: [], walk: null, current: true });
    // Repaired while the walk runs: the walk began from the incomplete list, so it is not trusted either.
    w.live.fail["room:x"] = () => ((w.state.losses.acked = 1), {});
    expect((await w.run(p, [A])).dueArm).toMatchObject({ report: { shards: 2, incomplete: [expect.stringContaining("loss 1")] } });
    expect(w.record()).toEqual({ armed: [], walk: null, current: true });
  });
});

describe("ember due arm", () => {
  it("walks every shard for the deployed version's bindings, and says when there are none", async () => {
    const w = world();
    const p = repo();
    await w.run(p, [A]);
    w.shards(rooms(2));
    expect(await w.command()).toEqual({ shards: 3, armed: 1, failed: [] });
    expect(w.live.asked).toEqual(["global:main", "global:main", ...rooms(2)]);
    w.live.bindings = [];
    expect(await w.command()).toBeNull();
    expect(w.due()).toContain("the deployed schema has no .due() index");
  });

  it("a walk by hand that stops leaves its bindings unarmed, so --resume and the next deploy go on with it", async () => {
    const w = world();
    const p = repo();
    await w.run(p, [A]);
    w.shards(rooms(4));
    w.live.fail["room:002"] = unauthorized;
    await expect(w.command({ rate: 1 })).rejects.toThrow(/unauthorized/);
    expect(w.record()).toEqual({ armed: [], walk: { bindings: [A], after: "room:001", failed: [], seen: expect.any(String) }, current: true });
    w.live.fail = {};
    await w.run(p, [A]);
    expect(w.live.asked).toEqual(["global:main", "room:002", "room:003"]);
    // After a rollback made elsewhere --resume starts over.
    w.outside("elsewhere");
    await w.command({ resume: true });
    expect(w.live.asked).toEqual(["global:main", "global:main", ...rooms(4)]);
  });

  it("a walk that goes on asks a shard created below where it stopped, also when the list of the end could not be read", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(["room:b", "room:c"]);
    w.live.fail["room:c"] = () => REFUSED;
    await w.run(p, [A]);
    expect(w.record()!.walk).toMatchObject({ after: "room:c", failed: ["room:c"] });
    w.shards(["room:a"]);
    w.live.fail = {};
    await w.command({ resume: true });
    expect(w.live.asked).toEqual(["global:main", "global:main", "room:a", "room:b", "room:c"]);
    expect(w.due()).toContain("the shards up to where the last walk stopped are not the same ones any more");
    expect(w.armed()).toEqual([A]);

    // The same with a list that fails at the walk's end, after the shard was created.
    let lists = 0;
    const catalog = async () => {
      if (lists++) throw new Error("D1 is down");
      return ["global:main", "room:b", "room:c"];
    };
    const saved: WalkProgress[] = [];
    const walk = (o: Partial<Parameters<typeof walkDueArm>[0]>) => walkDueArm({ target: w.target, bindings: [A], catalog, sleep: async () => {}, save: async (x) => void saved.push(x), ...o });
    await expect(walk({})).rejects.toThrow("D1 is down");
    expect(saved).toEqual([]);
    // What was saved before that says which shards it knew.
    lists = 0;
    await expect(walk({ rate: 1, catalog: async () => (lists++ ? Promise.reject(new Error("D1 is down")) : rooms(12)) })).rejects.toThrow("D1 is down");
    expect(saved).toEqual([{ after: "room:009", failed: [], seen: expect.any(String) }]);
    w.live.asked.length = 0;
    await walk({ from: { bindings: [A], ...saved[0]! }, catalog: async () => [...rooms(12), "room:0005"] });
    expect(w.live.asked).toHaveLength(14);
  });

  it("--resume while global:main still answers from the version before says so, instead of nothing to resume", async () => {
    const w = world();
    const p = repo();
    await w.run(p, [A]);
    w.shards(rooms(2));
    w.live.fail["room:001"] = unauthorized;
    await expect(w.command({ rate: 1 })).rejects.toThrow(/unauthorized/);
    const before = w.record();
    w.live.fail = {};
    w.live.stale = 1;
    await expect(w.command({ resume: true })).rejects.toThrow(/still answers from the version before the last deploy \(without sessions/);
    expect(w.live.asked).toEqual(["global:main"]);
    expect(w.record()).toEqual(before);
    expect(await w.command({ resume: true })).toMatchObject({ failed: [] });
    expect(w.armed()).toEqual([A]);
  });

  it("gives up when the deployed version never answers", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.live.stale = Infinity;
    await expect(walkDueArm({ target: w.target, bindings: [A], catalog: async () => ["global:main"], sleep: async () => {} })).rejects.toThrow(/global:main: still on a version without sessions/);
  });

  it("--shard refuses a shard the catalog does not have, which asking would create; --force asks", async () => {
    const w = world();
    const p = repo();
    await w.run(p, [A]);
    const one = (shard: string, known: () => Promise<string[]>, force?: boolean) => dueArmOne({ target: w.target, shard, known, ...(force ? { force } : {}) });
    await expect(one("room:typo", async () => ["room:000"])).rejects.toThrow(/room:typo is not in the shard catalog: asking for it would create it \(--force/);
    await expect(one("room:000", async () => Promise.reject(new Error("down")))).rejects.toThrow(/the shard catalog could not be read \(down\).*--force/);
    expect(w.live.asked).toEqual([]);
    expect(await one("room:000", async () => ["room:000"])).toMatchObject({ armed: 1 });
    expect(await one("room:typo", async () => [], true)).toMatchObject({ armed: null });
    expect(await one("global:main", async () => [])).toMatchObject({ armed: null });
  });
});

describe("ember deploy: parked rows (§6.2)", () => {
  /** `GET due` of each shard: its parked rows of A. */
  const parkedOn = (w: ReturnType<typeof world>, rows: Record<string, number>) => {
    const asked: string[] = [];
    w.live.api.due = (url) => {
      const shard = url.searchParams.get("shard")!;
      asked.push(shard);
      return { ok: true, value: [{ table: "sessions", index: "by_expiresAt", binding: A, parked: rows[shard] ?? 0 }] };
    };
    return asked;
  };

  it("a deploy that walks says how many rows of each binding stay parked, where, and how to retry them", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(8));
    w.live.others = () => ({ parked: { [A]: 2 } });
    const r = await w.run(p, [A]);
    expect(r.dueArm).toMatchObject({ report: { shards: 9, parked: [{ binding: A, rows: 16, shards: 8, first: rooms(5) }] } });
    expect(w.due()).toContain("  due indexes: 16 parked rows of sessions.by_expiresAt in room:000, room:001, room:002, room:003, room:004 and 3 more shards: they stay undelivered, also after this deploy. If it fixes the handler: ember due retry --env prod --shard room:000 --index sessions.by_expiresAt --all");
    // By hand: the same lines.
    await w.command();
    expect(w.due()).toContain("16 parked rows of sessions.by_expiresAt");
  });

  it("a deploy that goes on with a walk counts global:main and --wait's shards too, each once", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(6));
    // The first walk leaves room:004 alone unarmed, so the next one asks global:main and room:004.
    w.live.fail["room:004"] = busy;
    await w.run(p, [A]);
    expect(w.record()!.walk).toEqual({ bindings: [A], after: "room:005", failed: ["room:004"], seen: expect.any(String) });
    const rows: Record<string, number> = { "global:main": 1, "room:001": 3, "room:002": 9, "room:004": 5 };
    const asked = parkedOn(w, rows);
    w.live.fail = Object.fromEntries(Object.entries(rows).map(([s, n]) => [s, () => ({ parked: { [A]: n } })]));
    w.live.api.status = (url) => ({ ok: true, expectedVersion: "1".repeat(64), shards: url.searchParams.getAll("shard").map((shard) => ({ shard, ready: true, schemaVersion: "1".repeat(64), staged: [], migrationError: null })) });
    const r = await w.run(p, [A], { wait: { shards: ["room:001", "room:004", "room:001"] } });
    expect(w.live.asked.sort()).toEqual(["global:main", "room:004"]);
    expect(asked).toEqual(["room:001"]);
    expect(r.dueArm).toMatchObject({ report: { shards: 2, parked: [{ binding: A, rows: 9, shards: 3, first: ["global:main", "room:001", "room:004"] }] } });
    expect(w.due()).toContain("9 parked rows of sessions.by_expiresAt in global:main, room:001, room:004:");
  });

  it("a deploy that walks nothing asks global:main, and the shards --wait names, for theirs; it wakes no other", async () => {
    const w = world();
    const p = repo();
    await w.run(p, [A]);
    w.shards(rooms(4));
    const asked = parkedOn(w, { "global:main": 1, "room:001": 3, "room:002": 9 });
    expect((await w.run(p, [A])).dueArm).toBeUndefined();
    expect(asked).toEqual(["global:main"]);
    expect(w.live.asked).toEqual([]);
    expect(w.due()).toMatch(/^ {2}due indexes: 1 parked row of sessions\.by_expiresAt in global:main: it stays undelivered/);

    asked.length = 0;
    w.live.api.status = (url) => ({ ok: true, expectedVersion: "1".repeat(64), shards: url.searchParams.getAll("shard").map((shard) => ({ shard, ready: true, schemaVersion: "1".repeat(64), staged: [], migrationError: null })) });
    await w.run(p, [A], { wait: { shards: ["room:001", "room:003"] } });
    expect(asked.sort()).toEqual(["global:main", "room:001", "room:003"]);
    expect(w.due()).toContain("4 parked rows of sessions.by_expiresAt in global:main, room:001:");
  });

  it("says nothing with none parked, on an older runtime, or when no shard answers, and never fails the deploy", async () => {
    const w = world();
    const p = repo();
    await w.run(p, [A]);
    for (const answer of [{ ok: true, value: [] }, Response.json({ ok: false, error: { code: "not_found", message: "not found" } }, { status: 404 }), busy()]) {
      w.live.api.due = () => (answer instanceof Response ? answer.clone() : answer);
      expect((await w.run(p, [A])).versionId).toEqual(expect.any(String));
      expect(w.due()).toBe("");
    }
  });
});
