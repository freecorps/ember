// `ember auth events skip <userId> --kind profile [--app-shard S]` (#217 c5c, docs/design/auth-sharding.md §5.2): the
// request it sends, the session kind refused before any request (#235, D-89), the per-shard lines (per event, review A
// m2) and the exit status.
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

  it("sends --force, and says what each skipped event leaves (review A m2): a delete keeps the user's data in the app, a delete without --force exits 1", async () => {
    const w = worker({ body: { ok: true, value: { userId: "u1", kind: "profile", shards: [] } } });
    await skipAuthEvents(w.target, { userId: "u1", kind: "profile", force: true });
    expect(w.seen[0]!.body).toEqual({ userId: "u1", kind: "profile", force: true });
    const refused: SkipResult[] = [{ shard: "org:a", needsForce: true, event: "delete", uver: 5 }];
    expect(formatSkip("u1", refused)).toMatch(/^org:a: not skipped: the stuck row is u1's delete \(uver 5\)\. Skipping it leaves the user's data in the app\..*--force/);
    expect(skipExitCode(refused)).toBe(1);
    const deleted = formatSkip("u1", [{ shard: "org:a", skipped: 5, event: "delete" }]);
    expect(deleted).toMatch(/skipped the delete at uver 5\. WARNING: the app on org:a still holds u1's data/);
    expect(deleted).toMatch(/no later row or reconcile brings the profile back/);
    expect(deleted).toMatch(/Remove the data yourself/);
    expect(skipExitCode([{ shard: "org:a", skipped: 5, event: "delete" }])).toBe(0);
    expect(formatSkip("u1", [{ shard: "org:a", skipped: 2, event: "create" }])).toBe("org:a: skipped the create at uver 2: the app never received u1; the user's next change arrives as a create");
    expect(formatSkip("u1", [{ shard: "org:a", skipped: 3, event: "update" }])).toBe("org:a: skipped the update at uver 3: the app keeps u1's older copy until the next change");
    expect(formatSkip("u1", [{ shard: "org:a", skipped: 0, event: "reconcile" }])).toBe("org:a: skipped a row waiting to be reconciled through u1's home; the user's next change arrives as usual");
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
