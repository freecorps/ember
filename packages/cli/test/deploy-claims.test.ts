// `ember deploy`'s claims version check (#217 b5, docs/design/auth-refresh.md §2.6, D-b22): the deployed Auth DO's
// status against the config being deployed, warnings only.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authRefreshOptions, defineAuth } from "@freecorps/ember-auth";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthMode } from "../src/build.ts";
import { loadProject } from "../src/config.ts";
import { claimsVersionWarnings, getSessionLines, type RefreshDeployOptions } from "../src/deploy/claims.ts";
import { deploy, type DeployOptions } from "../src/deploy/index.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const URL_ = "https://app.example.workers.dev";
const record = (o: Record<string, unknown> = {}) => ({ cv: "1", cvAt: 0, cvW: 0, cv1: "0", cvAt1: 0, cvW1: 0, cv2: null, open: false, previousOpen: false, ...o });
/** A fake `fetch` answering the status endpoint with `body` (and recording what it was asked). */
const answering = (body: unknown, status = 200) => {
  const seen: Array<{ url: string; auth: string | null }> = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { f, seen };
};
const warn = (body: unknown, refresh: RefreshDeployOptions, status = 200) => {
  const { f, seen } = answering(body, status);
  return claimsVersionWarnings({ url: URL_, adminToken: "t0ken", refresh, fetch: f }).then((w) => ({ w, seen }));
};

describe("claimsVersionWarnings", () => {
  it("reads GET /api/_ember/auth/status with the admin token; the same version: nothing to say", async () => {
    const { w, seen } = await warn({ ok: true, grantKey: "ok", wrappedUnder: 0, claimsVersion: record(), sessions: 9_000, reconfirmRate: 1, beyondSupportedScale: false }, { claimsVersion: "1", claimsRollout: 1_000 });
    expect(w).toEqual([]);
    expect(seen).toEqual([{ url: `${URL_}/api/_ember/auth/status`, auth: "Bearer t0ken" }]);
  });

  it("N Auth shards: a partial tier is said to be partial, and shards on different versions are named (review A m-3 on #415)", async () => {
    const line = (shard: number, cv: string, o: Record<string, unknown> = {}) => ({ shard, claimsVersion: record({ cv }), ...o });
    // One shard missing: no tier-wide sums; the answering shards' sessions and scale are still checked (re-check B m-B2).
    const partial = { ok: true, claimsVersion: record(), shards: [line(0, "1", { sessions: 9_000, reconfirmRate: 250, beyondSupportedScale: true }), line(2, "1", { sessions: 6_000, reconfirmRate: 1, beyondSupportedScale: false })], missingShards: [{ shard: 1, error: "late" }] };
    const head = "warning: auth claimsVersion checked on 2 of 3 Auth shards: shard 1 did not answer. The lines below are the answering shards' (the busiest one's live sessions, their scale each); the missing shards' claims version, rollout, sessions and scale were not checked";
    const scale = "warning: auth reconfirmation renewals on Auth shard 0 at 250.0/s, beyond the supported scale of Worker refresh (240/s, docs/design/auth-refresh.md D-b22): raise ember.refresh.reconfirmAfter";
    expect((await warn(partial, { claimsVersion: "1", claimsRollout: 1_000 })).w).toEqual([head, scale]);
    // A bump: each shard renews its own sessions at 150/s (§7.2, c6a-6): shard 0's 9,000 need 60 s.
    expect((await warn(partial, { claimsVersion: "2", claimsRollout: 1_000 })).w).toEqual([
      head,
      "warning: auth claimsVersion 1 → 2 with claimsRollout 1000 ms: 9000 live sessions on Auth shard 0 (the busiest of those that answered; each shard renews its own) renew at that shard within it, more than 150/s on top of the steady load (docs/design/auth-refresh.md §6.3); \"auto\" spreads them at 150/s",
      scale,
    ]);
    expect((await warn(partial, { claimsVersion: "2", claimsRollout: 60_000 })).w).toEqual([head, scale]);
    const apart = { ok: true, claimsVersion: record(), sessions: 1, shards: [line(0, "1"), line(1, "2")] };
    expect((await warn(apart, { claimsVersion: "1", claimsRollout: 1_000 })).w).toEqual([
      "warning: Auth shards report different claims versions (shard 0: 1; shard 1: 2): a boot in progress or a shard on another build; compared against the lowest answering shard's",
    ]);
    expect((await warn({ ...apart, shards: [line(0, "1"), line(1, "1")] }, { claimsVersion: "1", claimsRollout: 1_000 })).w).toEqual([]);
  });

  it("N Auth shards (#217 c6d, c6a-6): the rollout window is each shard's, so the busiest shard's sessions are measured, never the sum", async () => {
    const line = (shard: number, sessions: number) => ({ shard, claimsVersion: record(), sessions, reconfirmRate: 0, beyondSupportedScale: false });
    // 4 × 9,000 = 36,000 sessions (240 s at 150/s) but 60 s per shard: a 60 s window suffices.
    const all = { ok: true, claimsVersion: record(), sessions: 36_000, shards: [line(0, 9_000), line(1, 9_000), line(2, 9_000), line(3, 9_000)] };
    expect((await warn(all, { claimsVersion: "2", claimsRollout: 60_000 })).w).toEqual([]);
    expect((await warn(all, { claimsVersion: "2", claimsRollout: 59_999 })).w).toEqual([expect.stringMatching(/: 9000 live sessions on Auth shard 0 \(the busiest; each shard renews its own\) renew at that shard within it/)]);
  });

  it("a bump whose claimsRollout is shorter than the live sessions at 150/s; auto never is", async () => {
    const body = { ok: true, claimsVersion: record(), sessions: 15_000, reconfirmRate: 0, beyondSupportedScale: false };
    // 15,000 sessions at 150/s: 100 s.
    expect((await warn(body, { claimsVersion: "2", claimsRollout: 99_999 })).w).toEqual([expect.stringMatching(/claimsVersion 1 → 2 with claimsRollout 99999 ms: 15000 live sessions/)]);
    expect((await warn(body, { claimsVersion: "2", claimsRollout: 100_000 })).w).toEqual([]);
    expect((await warn(body, { claimsVersion: "2", claimsRollout: "auto" })).w).toEqual([]);
  });

  it("a changed session.cookieCache.version is a bump (#217 b7): the folded cv the DO reports against the one authRefreshOptions answers", async () => {
    const refresh = (version?: string) => authRefreshOptions(defineAuth({ session: { cookieCache: { enabled: true, ...(version ? { version } : {}) } }, ember: { refresh: { mode: "worker", claimsVersion: 3 } } } as never))!;
    const body = (cv: string) => ({ ok: true, claimsVersion: record({ cv }), sessions: 15_000, reconfirmRate: 0, beyondSupportedScale: false });
    // Q12 on by default (get-session-worker.md G11): the output schema's version folded in as `~b<bv>`.
    const b = refresh().claimsVersion.slice(1);
    expect(b).toMatch(/^~b[A-Za-z0-9_-]{22}$/);
    expect(refresh("2")).toEqual({ claimsVersion: `3:2${b}`, claimsRollout: "auto", getSession: { on: true }, ignoreColumns: {} });
    // Deployed under the default version ("3"), deploying version "2" with a short rollout: warned as a bump.
    expect((await warn(body(`3${b}`), { ...refresh("2"), claimsRollout: 1_000 })).w).toEqual([expect.stringMatching(new RegExp(`claimsVersion 3${b} → 3:2${b} with claimsRollout 1000 ms: 15000 live sessions`))]);
    // The same version again, or the default against the default: no bump, nothing to say.
    expect((await warn(body(`3:2${b}`), { ...refresh("2"), claimsRollout: 1_000 })).w).toEqual([]);
    expect((await warn(body(`3${b}`), { ...refresh(), claimsRollout: 1_000 })).w).toEqual([]);
  });

  it("Q12 turned on or off (only the ~b suffix): no rollout, so no rollout warning; an output change is flagged", async () => {
    const body = (cv: string) => ({ ok: true, claimsVersion: record({ cv }), sessions: 15_000, reconfirmRate: 0, beyondSupportedScale: false });
    // bv is 22 base64url characters.
    const [A, B] = ["A".repeat(22), "B".repeat(22)];
    const on = { claimsVersion: `3~b${A}`, claimsRollout: 1_000 };
    expect((await warn(body("3"), on)).w).toEqual([
      `auth claimsVersion 3 → 3~b${A}: /get-session served in the Worker turned on, no rollout (grants renew at their reconfirmation), ` +
        "unless it was last on within reconfirmAfter: then every grant renews at the Auth DO at once, so no body from before is served (docs/design/get-session-worker.md, Q12 as built, q12-2)",
    ]);
    expect((await warn(body(`3~b${A}`), { claimsVersion: "3", claimsRollout: 1_000 })).w).toEqual([expect.stringMatching(/turned off, no rollout/)]);
    // A third version still drops the oldest: said for a toggle too.
    expect((await warn({ ...body("3"), claimsVersion: record({ cv: "3", previousOpen: true }) }, on)).w).toEqual([expect.stringMatching(/turned on/), expect.stringMatching(/while the rollout before 3 is still open/)]);
    // The output schema changed (bv): a bump as any other, plus G11's note that a hidden field is not spread.
    expect((await warn(body(`3~b${A}`), { claimsVersion: `3~b${B}`, claimsRollout: 1_000 })).w).toEqual([
      expect.stringMatching(new RegExp(`3~b${A} → 3~b${B}: /get-session's output changed; if it hides a field, every grant renews at the Auth DO at once`)),
      expect.stringMatching(/with claimsRollout 1000 ms: 15000 live sessions/),
    ]);
    // A version that only looks like it carries a suffix (a configured "~b", not 22 characters after it) is no toggle.
    expect((await warn(body("3~b"), { claimsVersion: "3", claimsRollout: 1_000 })).w).toEqual([expect.stringMatching(/with claimsRollout 1000 ms/)]);
    // The DO's epoch (Q12 back on retired older bodies) is not a change of the configured version.
    expect((await warn(body(`3~b${A}.2`), { claimsVersion: `3~b${A}`, claimsRollout: 1_000 })).w).toEqual([]);
    // A changed base with the suffix on both sides is a plain bump.
    expect((await warn(body(`3~b${A}`), { claimsVersion: `4~b${A}`, claimsRollout: "auto" })).w).toEqual([]);
  });

  it("Q12 requested, but the Auth DO's boot turns it off (a plugin's init, Gitar on #364): two deploys in a row change no claims version and print the reason, not \"turned on\"", async () => {
    const A = "A".repeat(22);
    const why = "a plugin's init changes /get-session's output schema";
    // The DO records its claims version without the suffix at every boot; the build still folds `~b` in.
    const off = (cv: string) => ({ ok: true, claimsVersion: record({ cv }), sessions: 15_000, reconfirmRate: 0, beyondSupportedScale: false, getSession: { on: false, why } });
    const config = { claimsVersion: `3~b${A}`, claimsRollout: 1_000, getSession: { on: true } };
    const line = `auth /get-session: Q12 requested; the Auth DO turns it off: ${why}. Every /get-session takes the Auth DO, one call each; if this deploy removes the cause, the Auth DO turns it on at its boot (docs/design/get-session-worker.md, Q12 as built, q12-16)`;
    for (const deploy of [1, 2]) expect((await warn(off("3"), config)).w, `deploy ${deploy}`).toEqual([line]);
    // A real bump meanwhile is compared without the suffix too: a plain bump, never a toggle.
    expect((await warn(off("3"), { ...config, claimsVersion: `4~b${A}` })).w).toEqual([line, expect.stringMatching(/claimsVersion 3 → 4 with claimsRollout 1000 ms: 15000 live sessions/)]);
    // The DO serves it (on): nothing to say. An older DO that reports no state: as before, the config's version.
    expect((await warn({ ...off(`3~b${A}`), getSession: { on: true } }, config)).w).toEqual([]);
    expect((await warn({ ...off("3"), getSession: undefined }, config)).w).toEqual([expect.stringMatching(/turned on, no rollout/)]);
    // Q12 off in the config itself (the static probe saw it): the config's own version, no DO line.
    expect((await warn(off("3"), { claimsVersion: "3", claimsRollout: 1_000, getSession: { on: false, why: "x" } })).w).toEqual([]);
  });

  it("getSessionLines: on, off with why, the hooks an opt-in skips, the ignored columns (get-session-worker.md G8, §4)", () => {
    const opts = (config: Record<string, unknown>, refresh: Record<string, unknown> = {}) => authRefreshOptions(defineAuth({ ...config, ember: { refresh: { mode: "worker", ...refresh } } } as never))!;
    expect(getSessionLines(opts({}))).toEqual(["auth /get-session: served in the Worker"]);
    expect(getSessionLines(opts({}, { getSession: false }))).toEqual(["auth /get-session: answered by the Auth DO, one call each (ember.refresh.getSession is false)"]);
    const hooks = { hooks: { before: async () => {}, after: async () => {} } };
    expect(getSessionLines(opts(hooks))).toEqual([expect.stringMatching(/^auth \/get-session: answered by the Auth DO, one call each \(the app's hooks\.before and hooks\.after .* set ember\.refresh\.getSession: true/)]);
    expect(getSessionLines(opts(hooks, { getSession: true }))).toEqual([
      "auth /get-session: served in the Worker; the app's hooks.before and hooks.after run only on the Auth DO's answers of /get-session (ember.refresh.getSession: true)",
    ]);
    expect(getSessionLines(opts({ user: { additionalFields: { plan: { type: "string", required: false } } } }, { ignoreColumns: { user: ["plan"], session: ["ipAddress"] } }))).toEqual([
      "auth /get-session: served in the Worker",
      "auth /get-session: ignoreColumns user.plan, session.ipAddress can be stale in its answer up to reconfirmAfter (docs/design/get-session-worker.md §3.2)",
    ]);
    // Off: the ignored columns do not reach /get-session's answer through the Worker; an older auth package: nothing.
    expect(getSessionLines({ ...opts({}, { getSession: false, ignoreColumns: { session: ["ipAddress"] } }) })).toHaveLength(1);
    expect(getSessionLines({ claimsVersion: "1", claimsRollout: "auto" })).toEqual([]);
  });

  it("a bump while the rollout before it is open; D-b22's scale whatever the version", async () => {
    const open = { ok: true, claimsVersion: record({ previousOpen: true }), sessions: 10, reconfirmRate: 0, beyondSupportedScale: false };
    expect((await warn(open, { claimsVersion: "2", claimsRollout: "auto" })).w).toEqual([expect.stringMatching(/while the rollout before 1 is still open/)]);
    // The same open rollout with the version unchanged: no bump, no third version, nothing to say.
    expect((await warn(open, { claimsVersion: "1", claimsRollout: "auto" })).w).toEqual([]);
    const busy = { ok: true, claimsVersion: record(), sessions: 10, reconfirmRate: 312.46, beyondSupportedScale: true };
    expect((await warn(busy, { claimsVersion: "1", claimsRollout: "auto" })).w).toEqual([expect.stringMatching(/reconfirmation renewals at 312\.5\/s, beyond the supported scale .* raise ember\.refresh\.reconfirmAfter/)]);
  });

  it("an older runtime or auth package (no record), a refused or failed call: no comparison, said once", async () => {
    expect((await warn({ ok: true, grantKey: "absent", wrappedUnder: 0 }, { claimsVersion: "3", claimsRollout: 0 })).w).toEqual([]);
    expect((await warn({ ok: false }, { claimsVersion: "3", claimsRollout: 0 }, 404)).w).toEqual(["warning: auth claimsVersion not checked (GET /api/_ember/auth/status answered HTTP 404)"]);
    const failing = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    expect(await claimsVersionWarnings({ url: URL_, adminToken: "t", refresh: { claimsVersion: "3", claimsRollout: 0 }, fetch: failing })).toEqual([
      "warning: auth claimsVersion not checked (GET /api/_ember/auth/status failed: connection refused)",
    ]);
  });

  it("the admin token goes only where checkCredentialUrl allows (CWE-319): plain http to another host is never asked", async () => {
    const { f, seen } = answering({ ok: true, claimsVersion: record(), sessions: 1, reconfirmRate: 0, beyondSupportedScale: false });
    const refresh = { claimsVersion: "1", claimsRollout: "auto" as const };
    expect(await claimsVersionWarnings({ url: "http://app.example.com", adminToken: "t0ken", refresh, fetch: f })).toEqual([
      expect.stringMatching(/^warning: auth claimsVersion not checked \(GET \/api\/_ember\/auth\/status failed: Refusing to send the admin token over plain http to http:\/\/app\.example\.com/),
    ]);
    expect(await claimsVersionWarnings({ url: "ftp://app.example.com", adminToken: "t0ken", refresh, fetch: f })).toEqual([expect.stringMatching(/not checked .*Refusing to send the admin token/)]);
    expect(seen).toEqual([]);
    // Loopback (`ember dev`) and https are asked.
    expect(await claimsVersionWarnings({ url: "http://127.0.0.1:8787", adminToken: "t0ken", refresh, fetch: f })).toEqual([]);
    expect(seen.map((x) => x.url)).toEqual(["http://127.0.0.1:8787/api/_ember/auth/status"]);
  });
});

const root = join(TMP, `deploy-claims-${process.pid}`);
mkdirSync(root, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));
const CODE = "export default {}";
let n = 0;

/** A project deployed once (so the Worker exists), then deployed with `build`'s claims version against a fake status. */
async function deployed(build: { auth: AuthMode; authRefresh?: RefreshDeployOptions | null; authRefreshMissing?: "auth-package" | "not-evaluated"; authRefreshNotes?: string[] }) {
  const cf = fakeAccount();
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "app", account: "acc", compatibilityDate: "2026-10-01", environments: { prod: {} } }, null, 2));
  const project = loadProject(dir);
  const asked: Array<{ url: string; auth: string | null; env: string | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/_ember/auth/status") {
      asked.push({ url: url.href, auth: new Headers(init?.headers).get("authorization"), env: new Headers(init?.headers).get("x-ember-env") });
      return new Response(JSON.stringify({ ok: true, grantKey: "ok", wrappedUnder: 0, claimsVersion: record(), sessions: 15_000, reconfirmRate: 0, beyondSupportedScale: false }), { headers: { "content-type": "application/json" } });
    }
    // A local-auth deploy reads the new Worker's JWKS (a no-op `sleep` would turn its retry loop into a spin).
    if (url.pathname === "/api/auth/jwks") return new Response(JSON.stringify({ keys: [{ kid: "k1", kty: "OKP", crv: "Ed25519", x: "AAAA" }] }), { status: 200 });
    return cf.fetchImpl(input, init);
  }) as typeof fetch;
  const lines: string[] = [];
  const prebuilt: NonNullable<DeployOptions["prebuilt"]> = {
    build: { code: CODE, entry: "e", outFile: "index.js", bytes: CODE.length, sha256: "f".repeat(64), ...build },
    hasCrons: false,
    schemaVersion: "1".repeat(64),
  };
  const go = (extra: Partial<DeployOptions> = {}) => {
    lines.length = 0;
    return deploy(project, { env: "prod", token: "t", fetch: fetchImpl, prebuilt, registry: false, log: (l) => lines.push(l), sleep: async () => {}, ...extra });
  };
  await go();
  asked.length = 0;
  return { go, lines, asked };
}

describe("ember deploy: the claims version check", () => {
  it("a --prebuilt deploy is checked too: the build carries ember/auth.config.ts's refresh options", async () => {
    const t = await deployed({ auth: null, authRefresh: { claimsVersion: "2", claimsRollout: 1_000 } });
    await t.go({ adminToken: "t0ken", e2eeGuardUrl: "https://app.example.com" });
    expect(t.asked).toEqual([{ url: "https://app.example.com/api/_ember/auth/status", auth: "Bearer t0ken", env: "prod" }]);
    expect(t.lines).toContainEqual(expect.stringMatching(/^ {2}warning: auth claimsVersion 1 → 2 with claimsRollout 1000 ms: 15000 live sessions/));
  });

  it("a --prebuilt deploy prints the build's auth refresh notes (#358: codegen, which says them otherwise, does not run)", async () => {
    const note = 'auth: ember.refresh mode "worker" is off (Better Auth\'s disabledPaths lists "/token", so Better Auth answers it 404 and the Worker must not serve it): every /token goes to the Auth DO, which issues no grant';
    const t = await deployed({ auth: null, authRefresh: null, authRefreshNotes: [note] });
    await t.go();
    expect(t.lines.filter((l) => l.includes("ember.refresh"))).toEqual([`warning: ${note}`]);
    const quiet = await deployed({ auth: null, authRefresh: null });
    await quiet.go();
    expect(quiet.lines.filter((l) => l.includes("ember.refresh"))).toEqual([]);
  });

  it("the deploy URL through checkCredentialUrl: --url http://<another host> never gets the admin token", async () => {
    const t = await deployed({ auth: null, authRefresh: { claimsVersion: "2", claimsRollout: 1_000 } });
    await t.go({ adminToken: "t0ken", e2eeGuardUrl: "http://app.example.com" });
    expect(t.asked).toEqual([]);
    expect(t.lines).toContainEqual(expect.stringMatching(/^ {2}warning: auth claimsVersion not checked \(.*Refusing to send the admin token over plain http/));
  });

  it("every deploy in mode worker prints /get-session's state, checked or not (get-session-worker.md G8)", async () => {
    const t = await deployed({ auth: null, authRefresh: { claimsVersion: "1", claimsRollout: "auto", getSession: { on: false, why: "session.deferSessionRefresh moves slides to POST /get-session" } } });
    await t.go({});
    expect(t.lines.filter((l) => l.includes("/get-session"))).toEqual(["  auth /get-session: answered by the Auth DO, one call each (session.deferSessionRefresh moves slides to POST /get-session)"]);
    expect(t.lines).toContainEqual("  warning: auth claimsVersion not checked (no EMBER_ADMIN_TOKEN)");
  });

  it("mode off: no call; a local-auth build that does not carry the options says the check did not run, and what to do", async () => {
    const off = await deployed({ auth: null, authRefresh: null });
    await off.go({ adminToken: "t0ken", e2eeGuardUrl: "https://app.example.com" });
    expect(off.asked).toEqual([]);
    expect(off.lines.filter((l) => l.includes("claimsVersion"))).toEqual([]);
    const local = { kind: "local", project: "app", syncShard: "global:main" } as const;
    for (const [missing, why] of [
      [undefined, "the build carries no refresh options: rebuild it with this CLI's buildWorker"],
      ["auth-package", "the project's @freecorps/ember-auth has no authRefreshOptions: upgrade it to the CLI's version"],
      ["not-evaluated", "the build did not evaluate ember/auth.config.ts: pass codegen's `loaded` to buildWorker"],
    ] as const) {
      const unknown = await deployed({ auth: local, ...(missing ? { authRefreshMissing: missing } : {}) });
      await unknown.go({ adminToken: "t0ken", e2eeGuardUrl: "https://app.example.com" }).catch(() => undefined);
      expect(unknown.asked).toEqual([]);
      expect(unknown.lines.filter((l) => l.includes("claimsVersion"))).toEqual([`  warning: auth claimsVersion not checked (${why})`]);
    }
  });
});
