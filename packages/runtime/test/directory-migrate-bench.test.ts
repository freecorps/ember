// U2 (#218 slice 4b2′, docs/design/catalog.md §9.1 "Expected duration"): the copy rate and the registration pause of
// `migrate` measured on local workerd with synthetic legacy rows, the steps driven through the admin endpoints as the
// CLI drives them (the deploy's propagation, ≈ 10–30 s on Cloudflare, is not part of it). A bench, never a threshold.
// Opt-in: RUN_LONG=1 bunx vitest run --project catalog --silent=false test/directory-migrate-bench.test.ts
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { dirTest } from "../src/directory.ts";
import { BROADCAST_DDL } from "../src/replicated.ts";
import type { Shard } from "../src/shard.ts";

const N = 32;
const INC = "bench-1";
const ROWS = 100_000;
const gm = () => env.SHARD.get(env.SHARD.idFromName("global:main"));
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`http://ember${path}`, { ...init, headers: { authorization: "Bearer admin-secret" } });
const post = async (body: unknown) => (await call("/api/_ember/shards/migration", { method: "POST", body: JSON.stringify(body) })).json() as Promise<Record<string, unknown>>;

describe.skipIf(env.RUN_LONG !== "1")("U2: migrate's copy rate and pause on local workerd", () => {
  it(`${ROWS} legacy rows`, { timeout: 600_000 }, async () => {
    for (let at = 0; at < ROWS; at += 20_000) {
      await runInDurableObject(gm(), (_i: Shard, state) => {
        for (const q of BROADCAST_DDL) state.storage.sql.exec(q);
        for (let k = at; k < Math.min(ROWS, at + 20_000); k++) state.storage.sql.exec("INSERT INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES (?, ?, ?, ?)", `org:${k.toString(36)}x${k}`, "org", `${k.toString(36)}x${k}`, 1_700_000_000_000 + k);
      });
    }
    expect((await post({ start: true, cli: 32, n: N, incarnation: INC })).ok).toBe(true);
    dirTest.layout = `buckets:${N}:${INC}`; // the secret's deploy: the pause starts here
    const paused = Date.now();
    let at: Record<string, number> | null = { after: 0 };
    let calls = 0;
    while (at) {
      const r = await post({ copy: true, n: N, incarnation: INC, ...at });
      expect(r.ok).toBe(true);
      calls++;
      at = r.next as Record<string, number> | null;
    }
    const copied = Date.now();
    const side = async (s: "legacy" | "buckets") => {
      let count = 0;
      for (let p: number | null = 0; p !== null; ) {
        const r = (await (await call(`/api/_ember/shards/migration/verify?side=${s}&${s === "legacy" ? "after" : "from"}=${p}`)).json()) as { count: number; next: number | null; maxRowid?: number; sum: string };
        count += r.count;
        p = r.next;
      }
      return count;
    };
    const [l, b] = [await side("legacy"), await side("buckets")];
    expect(b).toBe(l);
    const verified = Date.now();
    const maxRowid = ((await (await call("/api/_ember/shards/migration")).json()) as { maxRowid: number }).maxRowid;
    expect((await post({ open: true, cli: 32, incarnation: INC, maxRowid })).ok).toBe(true);
    const opened = Date.now();
    delete dirTest.layout;
    const copyS = (copied - paused) / 1000;
    console.log(`U2 local workerd: ${ROWS} rows, copy ${copyS.toFixed(2)} s in ${calls} calls (${Math.round(ROWS / copyS)} rows/s), verify ${((verified - copied) / 1000).toFixed(2)} s, open ${((opened - verified) / 1000).toFixed(2)} s; pause without the deploy ${((opened - paused) / 1000).toFixed(2)} s`);
  });
});
