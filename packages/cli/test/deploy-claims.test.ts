// `ember deploy`'s claims version check (#217 b5, docs/design/auth-refresh.md §2.6, D-b22): the deployed Auth DO's
// status against the config being deployed, warnings only.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { authRefreshOptions, defineAuth } from "@freecorps/ember-auth";
import { afterAll, describe, expect, it } from "vitest";
import type { AuthMode } from "../src/build.ts";
import { loadProject } from "../src/config.ts";
import { claimsVersionWarnings } from "../src/deploy/claims.ts";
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
const warn = (body: unknown, refresh: { claimsVersion: string; claimsRollout: number | "auto" }, status = 200) => {
  const { f, seen } = answering(body, status);
  return claimsVersionWarnings({ url: URL_, adminToken: "t0ken", refresh, fetch: f }).then((w) => ({ w, seen }));
};

describe("claimsVersionWarnings", () => {
  it("reads GET /api/_ember/auth/status with the admin token; the same version: nothing to say", async () => {
    const { w, seen } = await warn({ ok: true, grantKey: "ok", wrappedUnder: 0, claimsVersion: record(), sessions: 9_000, reconfirmRate: 1, beyondSupportedScale: false }, { claimsVersion: "1", claimsRollout: 1_000 });
    expect(w).toEqual([]);
    expect(seen).toEqual([{ url: `${URL_}/api/_ember/auth/status`, auth: "Bearer t0ken" }]);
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
    expect(refresh("2")).toEqual({ claimsVersion: "3:2", claimsRollout: "auto" });
    // Deployed under the default version ("3"), deploying version "2" with a short rollout: warned as a bump.
    expect((await warn(body("3"), { ...refresh("2"), claimsRollout: 1_000 })).w).toEqual([expect.stringMatching(/claimsVersion 3 → 3:2 with claimsRollout 1000 ms: 15000 live sessions/)]);
    // The same version again, or the default against the default: no bump, nothing to say.
    expect((await warn(body("3:2"), { ...refresh("2"), claimsRollout: 1_000 })).w).toEqual([]);
    expect((await warn(body("3"), { ...refresh(), claimsRollout: 1_000 })).w).toEqual([]);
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
async function deployed(build: { auth: AuthMode; authRefresh?: { claimsVersion: string; claimsRollout: number | "auto" } | null; authRefreshMissing?: "auth-package" | "not-evaluated"; authRefreshNotes?: string[] }) {
  const cf = fakeAccount();
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "app", account: "acc", compatibilityDate: "2026-10-01", environments: { prod: {} } }, null, 2));
  const project = loadProject(dir);
  const asked: Array<{ url: string; auth: string | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/api/_ember/auth/status") {
      asked.push({ url: url.href, auth: new Headers(init?.headers).get("authorization") });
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
    expect(t.asked).toEqual([{ url: "https://app.example.com/api/_ember/auth/status", auth: "Bearer t0ken" }]);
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
