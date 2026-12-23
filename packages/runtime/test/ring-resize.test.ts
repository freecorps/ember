// `changeLogVersions` changed by a deploy (#512): the shard's version is the newest row of the change-log ring, so that row
// must outlive the trim. The ring is written by real commits under one size and booted under another.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterAll, describe, expect, it } from "vitest";
import { setEmberConfig } from "../src/config.ts";
import { forgetVerifiedInIsolate, type Shard } from "../src/shard.ts";
import { shardStub } from "./helpers.ts";
import { config } from "./worker.ts";

type Change = { after: { body?: string } | null };
type Internals = { mutation: Shard["mutation"]; version: number; changesSince(v: number): Change[] | null; driver: { exec(sql: string, ...p: unknown[]): unknown; transaction(f: () => void): void }; trimRing(): void };
const inside = <T>(shard: string, f: (i: Internals, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(shard), (i, s) => f(i as unknown as Internals, s));

afterAll(() => setEmberConfig(config));

/** The next boot runs under `size`, as a fresh isolate (it trims) or in this one (`cached`: it does not look). */
async function reboot(shard: string, size: number, cached = false): Promise<void> {
  setEmberConfig({ ...config, changeLogVersions: size });
  if (!cached) forgetVerifiedInIsolate(shardStub(shard).id.toString());
  await evictDurableObject(shardStub(shard)).catch((e: Error) => expect(e.message).toContain("not currently running")); // the first time
}
/** Commits up to version `to`: version `n` saves the body `v<n>`. */
const commit = (shard: string, from: number, to: number) =>
  inside(shard, async (i) => {
    for (let n = from; n <= to; n++) expect(await i.mutation(shard, "messages:send", { channel: "c", body: `v${n}` }, null)).toMatchObject({ ok: true });
    expect(i.version).toBe(to);
  });
/** Every answer of `changesSince` up to `version` is whole, or none; returns how far back the ring answers. */
const check = (shard: string, version: number, what: string) =>
  inside(shard, (i, s) => {
    expect(i.version, what).toBe(version);
    let reach = 0;
    for (let since = 0; since <= version; since++) {
      const got = i.changesSince(since);
      if (!got) continue;
      expect(got.map((c) => c.after?.body), `${what}, since ${since}`).toEqual(Array.from({ length: version - since }, (_, k) => `v${since + 1 + k}`));
      reach = Math.max(reach, version - since);
    }
    expect(s.storage.sql.exec("SELECT max(version) AS v FROM _ember_changes").one().v, what).toBe(version);
    return reach;
  });

const SIZES = [1, 2, 3, 5, 8];
for (const from of SIZES)
  describe(`a ring of ${from} versions`, () => {
    for (const to of SIZES.filter((s) => s !== from))
      it(`booted with ${to}: the version stays, and what changesSince answers is whole`, { timeout: 30_000 }, async () => {
        for (const version of [1, 4, 7, 8, 9, 15]) {
          const shard = `chat:resize-${from}-${to}-${version}`;
          const what = `${from} -> ${to} at ${version}`;
          await reboot(shard, from);
          await commit(shard, 1, version);
          await reboot(shard, to);
          expect(await check(shard, version, what), what).toBeGreaterThanOrEqual(1);
          await reboot(shard, to, true);
          await check(shard, version, `${what}, cached`);
          await reboot(shard, to);
          await check(shard, version, `${what}, again`);
          // The versions go on, and once the ring turned it answers for all of its size.
          await commit(shard, version + 1, version + to + 1);
          await reboot(shard, to);
          expect(await check(shard, version + to + 1, `${what}, later`)).toBe(Math.min(to, version + to + 1));
        }
      });
  });

it("a trim that is cut leaves the version and the ring as they were", async () => {
  const shard = "chat:resize-cut";
  await reboot(shard, 5);
  await commit(shard, 1, 9);
  await reboot(shard, 5);
  const ring = (s: DurableObjectState) => JSON.stringify(s.storage.sql.exec("SELECT slot, version, dedup FROM _ember_changes ORDER BY slot").toArray());
  for (let at = 1; ; at++) {
    const whole = await inside(shard, (i, s) => {
      const before = ring(s);
      const exec = i.driver.exec;
      let writes = 0;
      (i as unknown as { cfg: object }).cfg = { ...config, changeLogVersions: 3 };
      i.driver.exec = function (this: unknown, sql: string, ...p: unknown[]) {
        if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql) && ++writes === at) throw new Error("cut");
        return exec.call(this, sql, ...p);
      };
      try {
        i.trimRing();
      } catch (e) {
        expect(String(e)).toContain("cut");
        expect(ring(s)).toBe(before);
        return false;
      } finally {
        i.driver.exec = exec;
      }
      return true;
    });
    if (whole) {
      expect(at).toBeGreaterThan(2);
      break;
    }
  }
  await reboot(shard, 3);
  await check(shard, 9, "after the cuts");
});
