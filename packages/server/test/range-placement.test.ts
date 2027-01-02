import { expect, test } from "vitest";
import { PointAccess } from "../src/range-access.ts";
import { makeRangeChild } from "../src/range-ids.ts";
import { exception, localProof, type Forward } from "../src/range-placement.ts";

// Exhaust every reachable state of one local id, including going home, losing a write,
// and reading an old forwarding answer after any other transition.
const tokens = [0, 1, 65535];
type State = { live: number | undefined; last: number | undefined; forward: Forward | undefined };
function explore(fault?: "skip update" | "drop tombstone") {
  let checked = 0;
  for (const home of tokens) {
    const todo: State[] = [{ live: undefined, last: undefined, forward: undefined }];
    const seen = new Set<string>();
    for (const s of todo) {
      const row = s.live === undefined ? undefined : { token: s.live, value: "row" };
      const read = (n: number, source: "locator" | "hint" | "forward") => localProof(home, n, source, row, s.forward);
      const moved = s.last !== undefined && s.last !== home;
      const first = read(home, "locator");
      if (moved ? first.kind !== "forward" || first.token !== s.last : first.kind !== (row ? "found" : "missing"))
        throw new Error("incorrect locator proof");
      for (const n of tokens) {
        if (n === home) continue;
        const hit = s.live === n;
        if (read(n, "hint").kind !== (hit ? "found" : "unknown")) throw new Error("stale hint");
        const expected = hit ? "found" : s.last === n ? "deleted" : "unknown";
        if (read(n, "forward").kind !== expected) throw new Error("stale forward");
      }
      const key = JSON.stringify(s);
      if (seen.has(key)) continue;
      seen.add(key);
      checked++;
      for (const token of tokens) {
        const forward = fault === "skip update" && row ? s.forward : exception(home, token, false);
        todo.push({ live: token, last: token, forward });
      }
      if (row) todo.push({ live: undefined, last: row.token,
        forward: fault === "drop tombstone" ? undefined : exception(home, row.token, true) });
      todo.push(s); // rolled back or unflushed
    }
  }
  return checked;
}

test("every local placement, reattachment, deletion and stale probe", () => {
  expect(explore()).toBe(21);
  expect(() => explore("skip update")).toThrow("incorrect locator proof");
  expect(() => explore("drop tombstone")).toThrow("incorrect locator proof");
});

test("contradictory evidence cannot return a row or prove absence", () => {
  const row = { token: 1, value: "row" };
  for (const forward of [undefined, { token: 1, deleted: true }, { token: 2, deleted: false }]) {
    expect(localProof(0, 0, "locator", row, forward).kind).toBe("unknown");
    expect(localProof(0, 1, "hint", row, forward).kind).toBe("unknown");
  }
  expect(localProof(0, 1, "locator", undefined, undefined).kind).toBe("unknown");
  expect(localProof(0, 0, "locator", undefined, { token: 1, deleted: false }).kind).toBe("unknown");
});

// A fresh fixed interval never receives just one end of a forward. Check every
// disk image, including torn and contradictory evidence a valid writer cannot emit.
test("only complete local evidence can answer a child point on a fixed owner", () => {
  const images = [undefined, ...tokens];
  const entries = [undefined, ...tokens.flatMap(token => [true, false].map(deleted => ({ token, deleted })))];
  let checked = 0;
  for (const cut of [1, 65535]) for (const left of [true, false]) {
    const owns = (token: number) => (token < cut) === left;
    for (const home of tokens) for (const live of images) for (const entry of entries) {
      // Independent oracle: direct, never seen, forwarded, or a retained deletion.
      const valid = entry ? entry.token !== home && owns(entry.token) &&
        (entry.deleted ? live === undefined : live === entry.token) : live === undefined || live === home;
      const expected = !owns(home) || !valid ? "refuse" : live === undefined ? "absent" : "present";
      const id = makeRangeChild("item", 1000, () => 0.5, home);
      const access = new PointAccess({ lo: left ? 0 : cut, hi: left ? cut : 65536, draws: 1, groups: true }, new Set(["items"]));
      const tx = { exec(sql: string) {
        if (sql.includes("_token")) return live === undefined ? [] : [{ _token: live }];
        return entry ? [{ assigned: entry.token, deleted: Number(entry.deleted) }] : [];
      } };
      const refused = (call: () => void) => {
        try { call(); return false; } catch (e) {
          if (!(e instanceof Error) || !/^Static range refused (nonlocal id|child placement)$/.test(e.message)) throw e;
          return true;
        }
      };
      const immediate = refused(() => access.read(tx, "items", id));
      const commit = refused(() => access.check());
      if (immediate !== (expected === "refuse") || commit !== immediate)
        throw new Error(JSON.stringify({ home, live, entry, cut, left, expected, immediate, commit }));
      checked++;
    }
  }
  expect(checked).toBe(336);
});
