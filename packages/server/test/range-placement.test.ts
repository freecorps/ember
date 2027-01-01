import { expect, test } from "vitest";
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
