import { describe, expect, it } from "vitest";
import { v } from "@freecorps/ember-values";
import { deepFreeze } from "../src/index.ts";

describe("deepFreeze", () => {
  it("freezes every object and list in it: each write throws, and reads and copies go on", () => {
    const X = {
      plans: { free: { seats: 1, tags: ["b", "a"] } },
      match: [/^a/i],
      run: (k: string) => `${k}!`,
      add() {
        this.plans.free.seats++;
      },
      get n() {
        return 1;
      },
    };
    deepFreeze({ X });
    const writes: Array<() => unknown> = [
      () => (X.plans.free.seats = 2),
      () => X.plans.free.tags.push("b"),
      () => X.plans.free.tags.sort(),
      () => delete (X.plans as Partial<typeof X.plans>).free,
      () => (X.run = () => ""),
      () => Object.assign(X, { more: 1 }),
      () => X.add(),
      () => Object.defineProperty(X, "n", { value: 2 }),
      () => Object.setPrototypeOf(X, null),
    ];
    for (const write of writes) expect(write, String(write)).toThrow(TypeError);
    expect([X.plans.free, X.match[0]!.test("Ab"), "xA".replace(/a/i, "b"), X.run("a"), X.n]).toEqual([{ seats: 1, tags: ["b", "a"] }, true, "xb", "a!", 1]);
    expect("ab".replace(X.match[0]!, "-") + "xa".search(X.match[0]!) + "ab".split(X.match[0]!).length).toBe("-b-12");
    const mine = structuredClone(X.plans);
    mine.free.tags.push("b");
    const { run: _run, ...rest } = X;
    expect([mine.free.tags, Object.isFrozen(rest), [...X.plans.free.tags, "c"].sort()]).toEqual([["b", "a", "b"], false, ["a", "b", "c"]]);
  });

  it("goes on in what is frozen already, twice, and round a cycle", () => {
    const A: { in: { n: number }; self?: unknown } = { in: { n: 1 } };
    A.self = A;
    const B = Object.freeze({ list: [1] });
    deepFreeze({ A, B });
    deepFreeze({ B, A });
    expect(() => (A.in.n = 2)).toThrow(TypeError);
    expect(() => B.list.push(2)).toThrow(TypeError);
  });

  it("a long chain does not fill the stack", () => {
    let x: { next?: unknown } = {};
    const first = x;
    for (let i = 0; i < 100_000; i++) x = x.next = {};
    deepFreeze({ first });
    expect(Object.isFrozen(x)).toBe(true);
  });

  it("leaves a function, a class, a regular expression and a validator", () => {
    class Client {
      static one?: Client;
    }
    const run = () => 1;
    const X = { Client, run, up: Math.ceil, is: /a/, name: v.string().max(3) };
    deepFreeze({ X });
    Client.one = new Client();
    expect([X, run, Math.ceil, X.is].map((x) => Object.isFrozen(x))).toEqual([true, false, false, false]);
    expect(X.name.kind).toBe("string");
  });

  it("throws at what would still change, or no longer work, with the way to it", () => {
    class Client {
      #calls = 0;
      ask() {
        return ++this.#calls;
      }
    }
    const cases: Array<[unknown, string]> = [
      [{ a: [new Client()] }, "`X.a[0]` is an instance of Client"],
      [[[new Uint8Array(1)]], "`X[0][0]` is an instance of Uint8Array"],
      [{ of: /a/g }, "`X.of` is a regular expression with `g` or `y`"],
      [new Map(), "`X` is an instance of Map"],
      [new Set(), "`X` is an instance of Set"],
      [{ at: new Date() }, "`X.at` is an instance of Date"],
      [Promise.resolve(1), "`X` is an instance of Promise"],
      [[1].values(), "`X` is an instance of "],
    ];
    for (const [X, said] of cases) expect(() => deepFreeze({ X })).toThrow(said);
  });
});
