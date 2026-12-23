// `ember auth shards status [--inbox] [--json]` (#217 c6a, docs/design/auth-sharding.md §9): the capability it needs
// (level 36) asked first, an N = 1 environment refused, a URL that would send the admin token in clear refused before
// any request (gotcha 3), the inbox sum only with --inbox, the table, and exit status 1 on a partial answer.
import { describe, expect, it } from "vitest";
import { authShardsExitCode, authShardsStatus, formatAuthShards, type AuthShardLine, type AuthShardsStatus } from "../src/auth-shards.ts";

function worker(answers: Record<string, unknown>, url = "https://app.example.test") {
  const seen: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    expect((init?.headers as Record<string, string>).authorization).toBe("Bearer adm");
    const u = new URL(String(input));
    const path = u.pathname;
    seen.push(path + u.search);
    return Response.json(answers[path] ?? { ok: false, error: { code: "not_found", message: path } }, { status: path in answers ? 200 : 404 });
  }) as typeof fetch;
  return { seen, target: { url, adminToken: "adm", fetch: fetchImpl } };
}

const line = (shard: number, o: Partial<AuthShardLine> = {}): AuthShardLine => ({
  shard,
  objectId: `id${shard}`,
  grantKey: "ok",
  wrappedUnder: 1,
  users: 10 * (shard + 1),
  sessions: 5,
  directoryEntries: 20,
  directoryPending: 0,
  outboxDepth: 0,
  stuckQueues: [],
  reconfirmRate: 0.5,
  sensitiveRate: 2,
  authBusy: 0,
  ...o,
});
const caps = { ok: true, level: 36, features: ["auth/status", "auth/status-shards"] };

describe("ember auth shards status", () => {
  it("asks the capability, then the status; answers it as the runtime sent it", async () => {
    const status: AuthShardsStatus = { grantKey: "ok", wrappedUnder: 1, shards: [line(1), line(0)] };
    const w = worker({ "/api/_ember/capabilities": caps, "/api/_ember/auth/status": { ok: true, ...status } });
    expect(await authShardsStatus(w.target)).toEqual({ ok: true, ...status });
    expect(w.seen).toEqual(["/api/_ember/capabilities", "/api/_ember/auth/status"]);
    expect(authShardsExitCode(status)).toBe(0);
    // The inbox sum wakes app shards: asked for only with --inbox.
    await authShardsStatus(w.target, { inbox: true });
    expect(w.seen.slice(2)).toEqual(["/api/_ember/capabilities", "/api/_ember/auth/status?inbox=1"]);
  });

  it("refuses an older runtime and an environment at N = 1, and sends no token to a URL in clear", async () => {
    const old = worker({ "/api/_ember/capabilities": { ok: true, level: 35, features: ["auth/status"] } });
    await expect(authShardsStatus(old.target)).rejects.toThrow(/predates auth\/status-shards \(admin level 36\)/);
    expect(old.seen).toEqual(["/api/_ember/capabilities"]);
    const n1 = worker({ "/api/_ember/capabilities": caps, "/api/_ember/auth/status": { ok: true, grantKey: "ok", wrappedUnder: 1 } });
    await expect(authShardsStatus(n1.target)).rejects.toThrow(/one Auth DO \(ember.shards is 1\)/);
    const clear = worker({ "/api/_ember/capabilities": caps }, "http://app.example.test");
    await expect(authShardsStatus(clear.target)).rejects.toThrow(/Refusing to send the admin token/);
    expect(clear.seen).toEqual([]);
  });

  it("prints one row per shard, then what needs a look; a missing shard or app shard exits 1", () => {
    const status: AuthShardsStatus = {
      grantKey: "ok",
      wrappedUnder: null,
      shards: [line(2, { beyondSupportedScale: true, stuckQueues: [{ target: 3, since: Date.UTC(2026, 11, 1), attempts: 9, error: "unreachable" }], syncOutboxDepth: 4 }), line(0)],
      missingShards: [{ shard: 1, error: "Auth shard 1 did not answer in time" }],
      authInbox: { stuck: 1, stuckProfileSync: [{ shard: "org:a", userId: "u1", attempts: 10, error: "sync down" }], targets: 2, missingTargets: [{ shard: "org:b", error: "down" }] },
    };
    const out = formatAuthShards(status).split("\n");
    expect(out[0]!.trim().split(/\s+/)).toEqual(["shard", "users", "sessions", "dir", "pending", "outbox", "sync", "feed", "reconfirm/s", "sensitive/s", "busy", "wrapped"]);
    expect(out[1]!.trim().split(/\s+/)).toEqual(["2", "30", "5", "20", "0", "0", "4", "-", "0.5", "2.0", "0", "1"]);
    expect(out.slice(3)).toEqual([
      "grant key ok; key material wrapped under generation unknown (a shard is missing or has none)",
      "shard 2: reconfirmation rate beyond the supported scale (D-b22)",
      "shard 2: queue to shard 3 failing since 2026-12-01T00:00:00.000Z (9 attempts): unreachable",
      "MISSING shard 1: Auth shard 1 did not answer in time",
      "profile sync: 1 stuck user(s) over 2 app shard(s)",
      "  org:a u1: 10 attempts: sync down (ember auth events skip u1 --kind profile --app-shard org:a)",
      "MISSING app shard org:b: down",
    ]);
    expect(authShardsExitCode(status)).toBe(1);
    expect(authShardsExitCode({ ...status, missingShards: [], authInbox: { ...status.authInbox!, missingTargets: [] } })).toBe(0);
  });

  it("a sum that did not ask every app shard, or met one without an inbox, is partial: said so, and exit 1 (review A m-1)", () => {
    const base: AuthShardsStatus = { grantKey: "ok", wrappedUnder: 1, shards: [line(0)], authInbox: { stuck: 0, stuckProfileSync: [], targets: 1000 } };
    const budget: AuthShardsStatus = { ...base, authInbox: { ...base.authInbox!, truncated: true, truncatedBy: ["budget"], notAsked: 13 } };
    expect(formatAuthShards(budget).split("\n").at(-1)).toBe("profile sync: 0 stuck user(s) over 1000 app shard(s) (PARTIAL: not every app shard was asked: 13 not asked within the invocation's Durable Object call budget)");
    // Every cause the runtime names (re-check B n-5).
    const all = { ...base.authInbox!, truncated: true as const, truncatedBy: ["auth-shard-missing", "budget", "invalid-target", "no-targets", "targets-listed"], notAsked: 2 };
    expect(formatAuthShards({ ...base, authInbox: all }).split("\n").at(-1)).toBe(
      "profile sync: 0 stuck user(s) over 1000 app shard(s) (PARTIAL: not every app shard was asked: an Auth shard did not answer; 2 not asked within the invocation's Durable Object call budget; an Auth shard named an invalid one; an Auth shard named none while others did; an Auth shard listed only its first 100)",
    );
    const idle: AuthShardsStatus = { ...base, authInbox: { ...base.authInbox!, notSyncing: ["org:z"] } };
    expect(formatAuthShards(idle).split("\n").at(-1)).toBe("NOT SYNCING app shard org:z: it answered without profile sync's inbox (its stuck users are not counted)");
    expect([base, budget, idle].map(authShardsExitCode)).toEqual([0, 1, 1]);
    // A transaction of a shard saved halfway (#493).
    const half: AuthShardsStatus = { ...base, shards: [{ ...base.shards[0]!, savedHalfway: { first: Date.UTC(2026, 0, 1), last: Date.UTC(2026, 0, 1), times: 1 } }] };
    expect(formatAuthShards(half)).toContain(`\nHALF SAVED  a transaction of Auth shard ${half.shards[0]!.shard} was saved halfway (found 2026-01-01T00:00:00.000Z): its data may be inconsistent`);
    // Also of one that serves nothing.
    const stopped: AuthShardsStatus = { ...base, missingShards: [{ shard: 3, error: "AuthShardsChanged: why", savedHalfway: half.shards[0]!.savedHalfway! }] };
    expect(formatAuthShards(stopped)).toContain("SERVES NOTHING shard 3 (AuthShardsChanged): why\nHALF SAVED  a transaction of Auth shard 3 was saved halfway");
  });
});
