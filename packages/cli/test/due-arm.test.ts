// The arm walk of due indexes (#247, docs/design/due-indexes.md §6.1): `ember deploy` wakes every shard for the `.due()`
// bindings no complete walk covered yet (the registry's `due_armed`), paced and resumable (`.ember/due-arm.json`), and
// never fails the deploy; `ember due arm` runs it by hand. Against the fake Cloudflare account and its node:sqlite D1,
// with a Worker that answers `POST /api/_ember/due/arm` as the runtime does (packages/runtime/test/due-indexes.test.ts).
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { projectFrom, validateConfig, type Project } from "../src/config.ts";
import { deploy, type DeployOptions } from "../src/deploy/index.ts";
import { destroy } from "../src/destroy.ts";
import { dueArmCommand, loadDueArmProgress, walkDueArm, type DueArmAnswer } from "../src/due.ts";
import { wholeCatalog } from "../src/catalog.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `due-arm-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function repo(): Project {
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  const config = validateConfig({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {} } });
  writeFileSync(join(dir, "ember.json"), JSON.stringify(config));
  return projectFrom(dir, config);
}

const CODE = "export default { fetch() { return new Response('ok') } }";
const BASE = "https://ember-chat-prod.acme.workers.dev";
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
  const live = { bindings: [] as string[], asked: [] as string[], fail: {} as Record<string, () => Response | Partial<DueArmAnswer>>, stale: 0 };
  const waits: number[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== BASE) return cf.fetchImpl(input, init);
    if (url.pathname !== "/api/_ember/due/arm") return Response.json({ ok: true, features: [] }, { status: url.pathname === "/api/_ember/capabilities" ? 200 : 404 });
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer admin");
    const { shard } = JSON.parse(String(init?.body)) as { shard: string };
    live.asked.push(shard);
    if (live.stale > 0) {
      live.stale--;
      return Response.json({ ok: true, shard, bindings: [], armed: null, refused: null });
    }
    const f = live.fail[shard]?.();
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
  const armed = () => sql("SELECT binding FROM due_armed WHERE project = 'chat' AND env = 'prod' ORDER BY binding").map((r) => r.binding);
  const target = { url: BASE, adminToken: "admin", fetch: fetchImpl };
  const command = (project: Project, o: { resume?: boolean; rate?: number } = {}) => {
    live.asked.length = lines.length = 0;
    return dueArmCommand({ exec, project, env: "prod", target, sleep, log: (l) => lines.push(l), catalog: () => wholeCatalog({ exec, project: "chat", env: "prod", target }), ...o });
  };
  const due = () => lines.filter((l) => /due indexes|^ {4}/.test(l)).join("\n");
  return { cf, live, waits, sql, lines, run, shards, armed, command, due, fetchImpl, target };
}
const rooms = (k: number) => Array.from({ length: k }, (_, i) => `room:${String(i).padStart(3, "0")}`);

describe("ember deploy: the arm walk", () => {
  it("a first deploy has no shard to arm; one that adds a binding wakes every shard; the next wakes none", async () => {
    const w = world();
    const p = repo();
    expect((await w.run(p, [A])).dueArm).toEqual({ bindings: [A], fresh: true });
    expect(w.live.asked).toEqual([]);
    expect(w.armed()).toEqual([A]);

    w.shards(rooms(3));
    const r = await w.run(p, [A, B]);
    expect(r.dueArm).toEqual({ bindings: [B], report: { shards: 4, armed: 1, failed: [] } });
    expect(w.live.asked).toEqual(["global:main", "global:main", ...rooms(3)]); // the first call waits for the new version
    expect(w.armed()).toEqual([A, B]);
    expect(w.due()).toBe("  due indexes: 4 shards armed for the schema's bindings (1 with rows that are or will be due)");
    expect(existsSync(join(p.stateDir, "due-arm.json")) && loadDueArmProgress(p, "prod")).toBeFalsy();

    expect((await w.run(p, [A, B])).dueArm).toBeUndefined();
    expect(w.live.asked).toEqual([]);
    expect(w.due()).toBe("");
  });

  it("a schema without .due() calls nothing; a binding that was dropped and comes back is armed again", async () => {
    const w = world();
    const p = repo();
    await w.run(p, [A]);
    expect((await w.run(p, [])).dueArm).toBeUndefined();
    expect(w.live.asked).toEqual([]);
    expect(w.armed()).toEqual([]);
    expect((await w.run(p, [A], { allowSchemaRollback: true })).dueArm).toEqual({ bindings: [A], report: { shards: 1, armed: 0, failed: [] } });
  });

  it("an environment whose walk is not recorded (its runtime just gained due indexes) is armed for every binding", async () => {
    const w = world();
    const p = repo();
    await w.run(p, [A, B]);
    w.sql("DELETE FROM due_armed");
    expect((await w.run(p, [A, B])).dueArm).toMatchObject({ bindings: [A, B], report: { failed: [] } });
    expect(w.armed()).toEqual([A, B]);
  });

  it("is paced: 50 shards a second by default, --due-arm-rate otherwise", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(120));
    await w.run(p, [A]);
    // 121 shards: three seconds' worth, so two waits of about a second.
    expect(w.waits.filter((ms) => ms > 0 && ms <= 1_000)).toHaveLength(2);
    expect(w.due()).toContain("arming 121 shards, about 3 s at 50/s");
    await w.run(p, [A, B], { dueArm: { rate: 121 } });
    expect(w.waits.filter((ms) => ms > 0 && ms <= 1_000)).toHaveLength(0);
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
    expect(w.live.asked).toEqual([...Array<string>(4).fill("global:main"), "global:main", "room:000", "room:001", "room:001", "room:001"]);
    expect(w.armed()).toEqual([A]);
  });

  it("shards that cannot be armed do not fail the deploy; --resume asks only them", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(10));
    w.live.fail["room:003"] = () => ({ refused: { code: "MigrationRefused", message: "no\nmore" }, armed: null });
    w.live.fail["room:007"] = () => Response.json({ ok: false, error: { code: "Unavailable", message: "busy" } }, { status: 503 });
    const r = await w.run(p, [A]);
    expect(r.versionId).toBeTruthy();
    expect(r.dueArm).toMatchObject({ report: { shards: 9, failed: [{ shard: "room:003", error: "MigrationRefused: no" }, { shard: "room:007" }] } });
    expect(w.due()).toMatch(/warning: due indexes: 2 shards not armed: .*ember due arm --env prod --resume\n {4}room:003: MigrationRefused: no\n {4}room:007: .*Unavailable: busy/);
    expect(w.armed()).toEqual([]); // not covered: the next deploy walks again
    expect(loadDueArmProgress(p, "prod")).toEqual({ versionId: r.versionId, bindings: [A], after: "room:009", failed: ["room:003", "room:007"] });

    w.live.fail = {};
    expect(await w.command(p, { resume: true })).toEqual({ shards: 2, armed: 0, failed: [] });
    expect(w.live.asked).toEqual(["global:main", "room:003", "room:007"]);
    expect(w.armed()).toEqual([A]);
    expect(loadDueArmProgress(p, "prod")).toBeNull();
    await w.command(p, { resume: true });
    expect(w.due()).toContain("nothing to resume, every shard was armed");
  });

  it("a walk that stops half way goes on from the last shard it asked, and starts over once another version is deployed", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(6));
    // The token is refused half way (rotated): no shard would answer, so the walk stops.
    w.live.fail["room:004"] = () => Response.json({ ok: false, error: { code: "unauthorized", message: "bad token" } }, { status: 401 });
    const r = await w.run(p, [A], { dueArm: { rate: 2 } });
    expect(r.dueArm).toMatchObject({ bindings: [A], skipped: expect.stringContaining("unauthorized") as string });
    expect(w.due()).toMatch(/warning: due indexes: the arm walk stopped .*ember due arm --env prod --resume/);
    expect(loadDueArmProgress(p, "prod")).toMatchObject({ after: "room:002", failed: [] });
    w.live.fail = {};
    await w.command(p, { resume: true });
    expect(w.live.asked).toEqual(["global:main", "room:003", "room:004", "room:005"]);
    expect(w.armed()).toEqual([A]);

    w.live.fail["room:004"] = () => Response.json({ ok: false, error: { code: "unauthorized", message: "bad token" } }, { status: 401 });
    await w.run(p, [A, B], { dueArm: { rate: 2 } });
    await w.run(p, [A, B], { dueArm: false });
    w.live.fail = {};
    await w.command(p, { resume: true });
    expect(w.due()).toContain("no walk of the deployed version to resume here");
    expect(w.live.asked.filter((s) => s !== "global:main")).toEqual(rooms(6));
    expect(w.armed()).toEqual([A, B]);
  });

  it("does not walk with --no-due-arm, on a gradual deploy, without a token or without a registry; each says how to arm", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    for (const [extra, why] of [
      [{ dueArm: false }, /^ {2}due indexes: a new binding takes effect at each shard's next wake \(--no-due-arm\); .*ember due arm --env prod$/],
      [{ gradual: 10 }, /^ {2}due indexes: .*\(a gradual deployment: the previous version still answers\)/],
      [{ adminToken: "" }, /^ {2}warning: due indexes: .*\(no EMBER_ADMIN_TOKEN\)/],
      [{ registry: false }, /^ {2}warning: due indexes: .*\(no account registry, so no list of shards\)/],
    ] as Array<[Partial<DeployOptions>, RegExp]>) {
      const r = await w.run(p, [A], extra);
      expect(r.dueArm).toMatchObject({ bindings: [A], skipped: expect.any(String) as string });
      expect(w.due()).toMatch(why);
      expect(w.live.asked).toEqual([]);
      if (extra.registry === undefined) expect(w.armed()).toEqual([]);
    }
    // The next plain deploy arms what they left.
    expect((await w.run(p, [A])).dueArm).toMatchObject({ report: { failed: [] } });
  });

  it("a walk that ends after another deploy dropped its binding records nothing: the binding is armed again when it is back", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.shards(rooms(1));
    // Another machine deploys the schema without the binding while this walk asks its last shard.
    w.live.fail["room:000"] = () => {
      w.sql("UPDATE environments SET version_id = 'other' WHERE project = 'chat' AND env = 'prod'");
      return {};
    };
    expect((await w.run(p, [A])).dueArm).toMatchObject({ report: { shards: 2, failed: [] } });
    expect(w.armed()).toEqual([]);
    w.live.fail = {};
    expect((await w.run(p, [A])).dueArm).toMatchObject({ bindings: [A], report: { failed: [] } });
    expect(w.armed()).toEqual([A]);
  });

  it("a catalog that cannot be read is a warning, not a failed deploy", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.sql("DROP TABLE shards");
    const broken = async (input: string | URL | Request, init?: RequestInit) => (new URL(String(input)).pathname === "/api/_ember/capabilities" ? new Response("{}", { status: 500 }) : w.fetchImpl(input, init));
    const r = await w.run(p, [A], { fetch: broken as typeof fetch });
    expect(r.versionId).toBeTruthy();
    expect(r.dueArm).toMatchObject({ skipped: expect.any(String) as string });
    expect(w.armed()).toEqual([]);
  });

  it("ember destroy forgets what was armed", async () => {
    const w = world();
    const p = repo();
    await w.run(p, [A]);
    await destroy(p, { env: "prod", yes: true, token: "t", accountId: "acc", fetch: w.fetchImpl, sleep: async () => {}, log: () => {} });
    expect(w.armed()).toEqual([]);
  });
});

describe("ember due arm", () => {
  it("walks every shard for the deployed version's bindings, and says when there are none", async () => {
    const w = world();
    const p = repo();
    await w.run(p, [A]);
    w.shards(rooms(2));
    expect(await w.command(p)).toEqual({ shards: 3, armed: 1, failed: [] });
    expect(w.live.asked).toEqual(["global:main", "global:main", "global:main", ...rooms(2)]);
    w.live.bindings = [];
    expect(await w.command(p)).toBeNull();
    expect(w.due()).toContain("the deployed schema has no .due() index");
  });

  it("gives up when the deployed version never answers", async () => {
    const w = world();
    const p = repo();
    await w.run(p, []);
    w.live.stale = Infinity;
    await expect(walkDueArm({ target: w.target, bindings: [A], catalog: async () => ["global:main"], sleep: async () => {} })).rejects.toThrow(/global:main: still on a version without sessions/);
  });
});
