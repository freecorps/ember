import { expect, test } from "vitest";
import { longestTurns, type Profile } from "../turns.ts";

/** `stacks`: one sample a ms each, the outermost function first. */
function profileOf(stacks: string[][]): Profile {
  const nodes: Profile["nodes"] = [{ id: 1, callFrame: { functionName: "(root)" }, children: [] }];
  const samples = stacks.map((stack) => {
    let at = nodes[0]!;
    for (const functionName of stack) {
      let next = at.children!.map((c) => nodes[c - 1]!).find((n) => n.callFrame.functionName === functionName);
      if (!next) {
        nodes.push((next = { id: nodes.length + 1, callFrame: { functionName }, children: [] }));
        at.children!.push(next.id);
      }
      at = next;
    }
    return at.id;
  });
  return { nodes, samples, timeDeltas: samples.map(() => 1000) };
}

test("a turn goes on over a garbage collection, and ends where something else was seen", () => {
  const out = ["move", "commit", "commitCold"];
  const t = longestTurns(
    profileOf([["(idle)"], out, ["(garbage collector)"], out, ["move", "digestsOf2"], out, ["(program)"], ["(garbage collector)"], ["run", "collect", "read"], ["collect", "read", "group"], ["fetch"], ["run", "move", "digestsOf"], ["run"], ["(idle)"]]),
  );
  expect(t).toEqual({
    "take rows out": { turns: 2, p50: 1, p99: 3, max: 3 },
    "read rows": { turns: 1, p50: 2, p99: 2, max: 2 },
    "hash, pack or compare": { turns: 2, p50: 1, p99: 2, max: 2 },
  });
});
