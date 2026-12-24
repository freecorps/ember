// `ember migrate convex` (#735): a class of the app that extends `ConvexError`, and every other use of its constructor that is no
// `new ConvexError(...)`. The caller gets the payload that it got from Convex, or an item says that it does not.
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { anyApi } from "@freecorps/ember-server";
import { verify } from "./better-auth-app.ts";
import { oracle } from "./convex-oracle.ts";
import { app } from "./migrate-app.ts";
import { migrateFiles } from "./migrate-oracle.ts";

const HEAD = `import { ConvexError, type Value } from "convex/values";
import { mutation } from "./_generated/server";
import { Lost as FarLost } from "./far";
`;
/** `pre`: beside the function; `body`: what it throws. */
const KEPT: Record<string, [pre: string, body: string]> = {
  "a text": [`class Missing extends ConvexError<string> { constructor(what: string) { super(what); this.name = "Missing"; } }`, `throw new Missing("books");`],
  "an object with a code": [`class Denied extends ConvexError<{ code: string; id: string }> { constructor(id: string) { super({ code: "LOAN_DENIED", id }); } }`, `throw new Denied("b1");`],
  "an object without one": [`class Late extends ConvexError<{ days: number; message: string }> { constructor(readonly days: number) { super({ days, message: "late" }); } }`, `throw new Late(3);`],
  "no constructor": [`class Lost extends ConvexError<{ id: string }> {}`, `throw new Lost({ id: "b1" });`],
  "no constructor, with a member": [`class Lost extends ConvexError<string> implements Named<{ a: 1 }> { readonly shelf = "a"; where() { return this.data + this.shelf; } }\ninterface Named<T> { where(): string; of?: T }`, `const e = new Lost("b1"); throw new Lost(e.where());`],
  "a second level": [`class Gone extends ConvexError<string> { constructor(what: string) { super("gone: " + what); } }\nclass Burnt extends Gone { constructor() { super("book"); this.name = "Burnt"; } }`, `throw new Burnt();`],
  "a second level, with no constructor": [`class Gone extends ConvexError<string> {}\nclass Burnt extends Gone {}`, `throw new Burnt("b1");`],
  "a type parameter": [`class Of<T extends Value> extends ConvexError<{ of: T }> { constructor(of: T) { super({ of }); } }`, `throw new Of(["a", "b"]);`],
  "two calls of super": [`class Either extends ConvexError<string> { constructor(x: string) { if (x === "a") super("A_BOOK"); else super(x); } }`, `throw new Either(id ? "a" : "b");`],
  "a class expression": [`const Bent = class extends ConvexError<string> { constructor(x: string) { super(x.trim()); } };`, `throw new Bent(" b1 ");`],
  "what a stack needs": [`class Traced extends ConvexError<string> { constructor(x: string) { super(x); Object.setPrototypeOf(this, Traced.prototype); } }`, `throw new Traced("b1");`],
  "a class of another file": ["", `throw new FarLost("b1");`],
  "one that is caught, and thrown again": [`class Torn extends ConvexError<string> { constructor(x: string) { super(x); } }`, `try { throw new Torn("b1"); } catch (e) { if (e instanceof Torn && e instanceof ConvexError) throw new ConvexError({ code: "TORN", was: e.data }); throw e; }`],
  "no class": ["", `throw new ConvexError("BOOK_LOST");`],
};
const ITEM: Record<string, [pre: string, body: string, code: "error-class" | "error-value"]> = {
  "two arguments": [`class Odd extends ConvexError<string> { constructor(x: string) { super(...([x] as [string])); } }`, `throw new Odd("b1");`, "error-class"],
  "a code of its own": [`class Coded extends ConvexError<string> { readonly code = "lost"; constructor(x: string) { super(x); } }`, `throw new Coded("b1");`, "error-class"],
  "a code of its own, as a parameter": [`class Coded extends ConvexError<string> { constructor(readonly code: string) { super(code); } }`, `throw new Coded("b1");`, "error-class"],
  "a status, at the second level": [`class Gone extends ConvexError<string> {}\nclass Burnt extends Gone { status = 410; }`, `throw new Burnt("b1");`, "error-class"],
  "data that is set later": [`class Set2 extends ConvexError<string> { constructor(x: string) { super(x); this.data = "b2"; } }`, `throw new Set2("b1");`, "error-class"],
  "`this` that is handed on": [`const fill = (e: object) => Object.assign(e, { data: "b2" });\nclass Filled extends ConvexError<string> { constructor(x: string) { super(x); fill(this); } }`, `throw new Filled("b1");`, "error-class"],
  "another name": [`const Other = ConvexError;`, `throw new Other("b1");`, "error-value"],
  "given to a function": [`const make = (C: typeof ConvexError, x: string) => new C(x);`, `throw make(ConvexError, "b1");`, "error-value"],
  "Reflect.construct": ["", `throw Reflect.construct(ConvexError, ["b1"]);`, "error-value"],
  "its prototype": ["", `throw Object.assign(Object.create(ConvexError.prototype), { data: "b1", message: "b1" });`, "error-value"],
  "a class that a function gives": [`const named = (C: typeof ConvexError) => class extends C<string> {};\nclass Mixed extends named(ConvexError) {}`, `throw new Mixed("b1");`, "error-value"],
  "in an object": [`const KINDS = { lost: ConvexError };`, `throw new KINDS.lost("b1");`, "error-value"],
  "in an object, by its own name": [`const KINDS = { ConvexError };`, `throw new KINDS.ConvexError("b1");`, "error-value"],
};
const FAR = { "far.ts": `import { ConvexError } from "convex/values";\nexport class Lost extends ConvexError<string> { constructor(x: string) { super(x); } }\n` };
const source = (cases: Record<string, readonly [string, string, ...unknown[]]>) =>
  HEAD + Object.values(cases).map(([pre, body], i) => `namespace n${i} {\n${pre}\nexport const throws = (id: string): never => { ${body} };\n}\nexport const f${i} = mutation({ args: {}, handler: async (_ctx) => { n${i}.throws("a"); } });\n`).join("");
const failed = async (run: () => Promise<unknown>) => {
  try {
    return { value: await run() };
  } catch (e) {
    const { data, message } = e as { data?: unknown; message: string };
    return { data, message };
  }
};

describe("a class that extends ConvexError", () => {
  let a: Awaited<ReturnType<typeof app>>;
  let original: Awaited<ReturnType<typeof oracle>>;
  beforeAll(async () => {
    a = await app("error-classes", source(KEPT), FAR);
    original = await oracle(a.dir);
  });
  it.each(Object.keys(KEPT).map((n, i) => [n, i] as const))("gives the caller the same payload: %s", async (_, i) => {
    original.reset();
    const was = await failed(() => original.call(`f${i}`, {}, undefined));
    const is = await failed(() => (a.t.mutation as (f: unknown, args: unknown) => Promise<unknown>)((anyApi as Record<string, Record<string, unknown>>).b![`f${i}`], {}));
    expect(was.data).toBeDefined();
    expect(is.data).toEqual(was.data);
    // (Of a text the message is that text. Of an object Convex writes its JSON; Ember has its `message`, or the code.)
    if (typeof was.data === "string") expect(is.message).toBe(was.message);
    else expect(is.message).toMatch(/^(late|LoanDenied|Torn|AppError)$/);
  });
  it("has no item, and typechecks", async () => {
    expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
    expect((await verify(join(a.dir, "ember"), false)).diagnostics).toEqual([]);
  }, 60_000);
});
describe("a use of ConvexError that is not rewritten", () => {
  const BARRELS: Record<string, string> = {
    "by name": `export { ConvexError } from "convex/values";\n`,
    "of an import": `import { ConvexError } from "convex/values";\nexport { ConvexError };\n`,
    "of all": `export * from "convex/values";\n`,
  };
  const from = (library: string) => `import { ConvexError } from "./${library}";\nimport { mutation } from "./_generated/server";\nclass Lost extends ConvexError<string> {}\nexport const f = mutation({ args: {}, handler: async () => { throw id ? new Lost("a") : new ConvexError("b"); } });\ndeclare const id: string;\n`;
  const MORE: Record<string, string> = {
    "what the whole module gives": `import * as values from "convex/values";\nexport const E = values["ConvexError"];\n`,
    "a member of the whole module": `import * as values from "convex/values";\nexport const E = values.ConvexError;\n`,
    "an import that waits": `export const load = async () => (await import("convex/values")).ConvexError;\n`,
  };
  const PLAIN = `import { ConvexError } from "convex/values";\nimport * as values from "convex/values";\nexport type E = ConvexError<string>;\nexport type C = typeof ConvexError;\nexport type { ConvexError as Again } from "convex/values";\nexport const is = (e: unknown): e is ConvexError<string> => e instanceof ConvexError || e instanceof values.ConvexError;\nexport const text = values.v.string();\n`;
  let findings: ReturnType<typeof migrateFiles>["findings"];
  const files = (of: object, name: string, code: (n: string, i: number) => string) => Object.fromEntries(Object.keys(of).map((n, i) => [`${name}${i}.ts`, code(n, i)]));
  beforeAll(() => {
    ({ findings } = migrateFiles({
      ...FAR,
      ...files(ITEM, "item", (n) => source({ one: [ITEM[n]![0], ITEM[n]![1]] })),
      ...files(BARRELS, "library", (n) => BARRELS[n]!),
      ...files(BARRELS, "user", (_, i) => from(`library${i}`)),
      ...files(MORE, "more", (n) => MORE[n]!),
      "plain.ts": PLAIN,
    }));
  });
  const manual = (file: string) => findings.filter((f) => f.severity === "manual" && f.file === file);
  it.each(Object.keys(ITEM).map((n, i) => [n, i] as const))("has an item: %s", (n, i) => {
    const items = manual(`item${i}.ts`);
    expect([...new Set(items.map((f) => f.code))]).toEqual([ITEM[n]![2]]);
    if (ITEM[n]![2] === "error-value") expect(items[0]!.message).toContain("new AppError(code, message, data)");
  });
  it.each(Object.keys(BARRELS).map((n, i) => [n, i] as const))("has one where it is exported again, and those who take it from there are rewritten: %s", (_, i) => {
    expect(manual(`library${i}.ts`).map((f) => f.code)).toEqual(["error-value"]);
    expect(manual(`user${i}.ts`)).toEqual([]);
    expect(findings.filter((f) => f.code === "error-without-code" && f.file === `user${i}.ts`)).toHaveLength(1);
  });
  it.each(Object.keys(MORE).map((n, i) => [n, i] as const))("has one for %s", (_, i) => {
    expect(manual(`more${i}.ts`).map((f) => f.code)).toEqual(["error-value"]);
  });
  it("has none for a type, `instanceof`, or a member of the module that is another", () => {
    expect(manual("plain.ts")).toEqual([]);
  });
});
