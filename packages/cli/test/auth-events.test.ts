// `ember auth events skip <userId> --kind profile [--app-shard S]` (#217 c5c, docs/design/auth-sharding.md §5.2): the
// request it sends, the session kind refused before any request (#235, D-89), the per-shard lines and the exit status.
import { describe, expect, it } from "vitest";
import { formatSkip, skipAuthEvents, skipExitCode, type SkipResult } from "../src/auth-events.ts";

function worker(answer: { status?: number; body: unknown }) {
  const seen: Array<{ path: string; body: unknown; env: string | undefined }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer adm");
    seen.push({ path: new URL(String(input)).pathname, body: JSON.parse(String(init?.body)), env: headers["x-ember-env"] });
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
  }) as typeof fetch;
  return { seen, target: { url: "https://app.example.test", adminToken: "adm", headers: { "x-ember-env": "prod" }, fetch: fetchImpl } };
}

describe("ember auth events skip", () => {
  it("posts the user and kind (and the app shard when given) and answers each shard's result", async () => {
    const shards: SkipResult[] = [{ shard: "org:a", skipped: 7 }, { shard: "org:b", notStuck: true }];
    const w = worker({ body: { ok: true, value: { userId: "u1", kind: "profile", shards } } });
    expect(await skipAuthEvents(w.target, { userId: "u1", kind: "profile" })).toEqual(shards);
    await skipAuthEvents(w.target, { userId: "u1", kind: "profile", appShard: "org:b" });
    expect(w.seen).toEqual([
      { path: "/api/_ember/auth/events/skip", body: { userId: "u1", kind: "profile" }, env: "prod" },
      { path: "/api/_ember/auth/events/skip", body: { userId: "u1", kind: "profile", appShard: "org:b" }, env: "prod" },
    ]);
  });

  it("refuses --kind session (#235) and any other kind before sending anything", async () => {
    const w = worker({ body: {} });
    await expect(skipAuthEvents(w.target, { userId: "u1", kind: "session" })).rejects.toThrow(/#235/);
    await expect(skipAuthEvents(w.target, { userId: "u1", kind: "sessions" })).rejects.toThrow(/expected profile/);
    expect(w.seen).toEqual([]);
  });

  it("refuses an answer whose shards are not results (Mira on #395)", async () => {
    for (const shards of [[null], ["org:a"], [{ skipped: 1 }]]) {
      const w = worker({ body: { ok: true, value: { userId: "u1", kind: "profile", shards } } });
      await expect(skipAuthEvents(w.target, { userId: "u1", kind: "profile" })).rejects.toThrow(/an answer without shards/);
    }
    expect(formatSkip("u1", [{ shard: "org:a" }])).toBe("org:a: skipped");
  });

  it("surfaces the runtime's refusal (N = 1: no_app_sync)", async () => {
    const w = worker({ status: 404, body: { ok: false, error: { code: "no_app_sync", message: "nothing to skip" } } });
    await expect(skipAuthEvents(w.target, { userId: "u1", kind: "profile" })).rejects.toThrow(/no_app_sync/);
  });

  it("prints one line per shard and exits 1 only when a shard answered an error", () => {
    const rows: SkipResult[] = [{ shard: "org:a", skipped: 7 }, { shard: "org:b", notStuck: true }];
    expect(formatSkip("u1", rows)).toBe("org:a: skipped the row at uver 7\norg:b: not stuck (nothing skipped)");
    expect(formatSkip("u1", [])).toBe("no app shard holds a profile row of u1");
    expect(skipExitCode(rows)).toBe(0);
    expect(skipExitCode([...rows, { shard: "org:c", error: "down" }])).toBe(1);
    expect(formatSkip("u1", [{ shard: "org:c", error: "down" }])).toBe("org:c: error: down");
  });
});
