// `changeLogVersions` changed by a deploy (#512): the shard's version is the newest row of the change-log ring, so that row
// must outlive the trim. The ring is written by real commits under one size and booted under another.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterAll, describe, expect, it } from "vitest";
import { setEmberConfig } from "../src/config.ts";
import { forgetVerifiedInIsolate, type Shard } from "../src/shard.ts";
import type { ServerMessage } from "../src/protocol.ts";
import { connect, hello, is, shardStub } from "./helpers.ts";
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
      expect(got.map((c) => c.after?.body?.trimEnd()), `${what}, since ${since}`).toEqual(Array.from({ length: version - since }, (_, k) => `v${since + 1 + k}`));
      reach = Math.max(reach, version - since);
    }
    expect(s.storage.sql.exec("SELECT max(version) AS v FROM _ember_changes").one().v ?? 0, what).toBe(version);
    return reach;
  });

/** A commit that changes no document: its version is no other, and its guard may leave a row of version 0. */
const jobOnly = (shard: string) => inside(shard, async (i) => expect(await i.mutation(shard, "jobs:later", { label: "x" }, null)).toMatchObject({ ok: true }));
const rowsOfZero = (shard: string) => inside(shard, (_i, s) => Number(s.storage.sql.exec("SELECT count(*) AS n FROM _ember_changes WHERE version = 0").one().n));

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

it("a shard at version 0 that only scheduled jobs, resized twice: it boots, and its next commits are guarded", async () => {
  const shard = "chat:resize-zero";
  await reboot(shard, 1);
  await jobOnly(shard);
  await reboot(shard, 5);
  await jobOnly(shard);
  expect(await rowsOfZero(shard)).toBe(2);
  await reboot(shard, 1);
  expect(await check(shard, 0, "resized twice")).toBe(0);
  expect(await rowsOfZero(shard)).toBe(0);
  // The guard's place in the ring is gone: the next commit makes it again. It is open while the commit runs, closed after it.
  const marks = await inside(shard, async (i, s) => {
    const seen: unknown[] = [];
    const exec = i.driver.exec;
    const open = () => s.storage.sql.exec("SELECT MAX(open) AS o FROM _ember_changes").one().o;
    i.driver.exec = function (this: unknown, sql: string, ...p: unknown[]) {
      const r = exec.call(this, sql, ...p);
      if (/^\s*INSERT INTO _jobs/.test(sql)) seen.push(open());
      return r;
    };
    expect(await i.mutation(shard, "jobs:later", { label: "x" }, null)).toMatchObject({ ok: true });
    i.driver.exec = exec;
    return [...seen, open()];
  });
  expect(marks).toEqual([1, null]);
  await commit(shard, 1, 3);
  await reboot(shard, 1);
  await check(shard, 3, "after its first commits");
});

it("many resizes in a row, with commits of every kind between them", { timeout: 60_000 }, async () => {
  let seed = 512;
  const next = (n: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) % n;
  for (let run = 0; run < 12; run++) {
    const shard = `chat:resize-random-${run}`;
    const did: string[] = [];
    let version = 0;
    for (let step = 0; step < 14; step++) {
      const size = 1 + next(8);
      did.push(`size ${size}`);
      await reboot(shard, size);
      await check(shard, version, did.join(", "));
      for (let n = next(3); n > 0; n--)
        if (next(2)) {
          did.push("job");
          await jobOnly(shard);
        } else {
          did.push("commit");
          await commit(shard, version + 1, ++version);
        }
    }
  }
});

it("a newest row whose changes are over the ceiling: its second row, out of the ring, stays where it is", async () => {
  for (const [from, to] of [[5, 3], [3, 1], [2, 5]] as const) {
    const shard = `chat:resize-big-${from}-${to}`;
    const small = { ...config, changeLogEntryMaxBytes: 1_000 };
    await reboot(shard, from);
    await commit(shard, 1, 8);
    const rows = () => inside(shard, (_i, s) => s.storage.sql.exec("SELECT slot, version FROM _ember_changes WHERE version = 9 ORDER BY slot").toArray());
    setEmberConfig({ ...small, changeLogVersions: from });
    await evictDurableObject(shardStub(shard));
    await inside(shard, async (i) => expect(await i.mutation(shard, "messages:send", { channel: "c", body: "v9".padEnd(5_000) }, null)).toMatchObject({ ok: true }));
    expect(await rows()).toEqual([{ slot: -9, version: 9 }, { slot: 9 % from, version: 9 }]);
    await reboot(shard, to);
    // Growing trims nothing; the row then keeps the slot it had.
    expect(await rows()).toEqual([{ slot: -9, version: 9 }, { slot: 9 % Math.min(from, to), version: 9 }]);
    await inside(shard, (i) => {
      expect(i.version).toBe(9);
      expect(i.changesSince(9)).toEqual([]);
      for (let since = 0; since < 9; since++) expect(i.changesSince(since), `since ${since}`).toBeNull();
    });
  }
});

it("an outcome nobody acknowledged, in the row that moves: a retry after the trim still gets it, and does not run again", async () => {
  const shard = "chat:resize-outcome";
  await reboot(shard, 5);
  await commit(shard, 1, 8);
  type Mres = Extract<ServerMessage, { t: "mres" }>;
  const send = async () => {
    const c = await connect(shard);
    await hello(c, "dev-1", "good:dan", ["ack"]);
    c.send({ t: "mut", mid: "m", fn: "messages:send", args: { channel: "c", body: "v9" } });
    const r = await c.waitFor<Mres>(is("mres", (m) => m.mid === "m"));
    c.close();
    return r;
  };
  const first = await send();
  expect(first).toMatchObject({ ok: true });
  await inside(shard, (_i, s) => expect(s.storage.sql.exec("SELECT dedup FROM _ember_changes WHERE slot = 4 AND version = 9").one().dedup).not.toBeNull());
  await reboot(shard, 3);
  await check(shard, 9, "with an outcome");
  expect(await send()).toEqual(first);
  await check(shard, 9, "after the retry");
});
