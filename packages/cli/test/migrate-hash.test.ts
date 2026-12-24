// A helper that only hashes, which queries, mutations and actions call: synchronous, and what an action does with it is the same.
import { beforeAll, describe, expect, it } from "vitest";
import { app, compare, HEAD, holes } from "./migrate-app.ts";

const HEX = `const encoder = new TextEncoder();
const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
`;
const DIGEST = `await crypto.subtle.digest("SHA-256", encoder.encode(text))`;
const HASH = `async function hash(text: string) { const digest = ${DIGEST}; return hex(new Uint8Array(digest)); }\n`;
/** Something of an action that is not synchronous. */
const WAIT = `const wait = async <T>(x: T): Promise<T> => { await new Promise((r) => setTimeout(r, 1)); return x; };\n`;
const add = (call = "hash(id)", name = "add") => `export const ${name} = mutation({ args: { id: v.id("docs") }, handler: async (ctx: MutationCtx, args: any) => { const id: string = (await ctx.db.get(args.id as any) as any).body; const key = await ${call}; await ctx.db.insert("audit", { by: String(key) }); return key; } });\n`;
const ask = (body: string, name = "ask") => `export const ${name} = action({ args: { id: v.id("docs") }, handler: async (_ctx: ActionCtx, _args: any) => { const id: string = "secret"; ${body} } });\n`;
const manualOf = (r: Awaited<ReturnType<typeof app>>["r"]) => r.findings.filter((f) => f.severity === "manual").map((f) => f.message);
/** An app of several cases, each with functions of its own: `hash` is `hash3` in the fourth. */
const own = (i: number, code: string) => code.replace(/\b(hash|digest|add|ask|toHex|NAME|ticket|inner)\b(?!\()(?!: )|\b(hash|digest|add|ask|toHex|ticket|inner)(?=\()/g, (m, _a, _b, at: number) => (code.slice(at - 7, at) === "subtle." ? m : `${m}${i}`));
const CASES: Array<[what: string, body: string]> = [
  ["beside something else", `const [x, y] = await Promise.all([hash(id), wait(id)]); return x + y;`],
  ["after it", `const [x, y] = await Promise.all([wait(id), hash(id)]); return x + y;`],
  ["for each of a list", `return await Promise.all([id, "b"].map((x) => hash(x)));`],
  ["for each, by name", `return await Promise.all([id, "b"].map(hash));`],
  ["for each, with something of its own", `return await Promise.all([id, "b"].map((x) => { const y = x.trim(); return hash(y); }));`],
  ["a list, beside something else", `return await Promise.all([...[id, "b"].map((x) => hash(x)), wait(id)]);`],
  ["in a branch", `const [x, y] = await Promise.all([id ? hash(id) : undefined, id === "none" ? wait(id) : undefined]); return [x, y ?? null];`],
  ["in a branch that is awaited", `return await (id ? hash(id) : wait(id));`],
  ["in a closure", `const one = async (x: string) => { const [a, b] = await Promise.all([hash(x), wait(x)]); return a + b; }; return await one(id);`],
  ["in a list that has a name", `const all = Promise.all([hash(id), wait(id)]); const [x, y] = await all; return x + y;`],
  ["also of those that only call it", `const [x, y, z] = await Promise.all([keyOf(id), wait(id), pair(id, id)]); return x + y + z;`],
];
const KEYS = `const keyOf = async (a: string, b?: string) => (await hash(\`\${a.trim().toLowerCase()}:\${b ?? ""}\`)).slice(0, 12);
async function pair(a: string, b: string) { return JSON.stringify({ a: await keyOf(a), both: [await keyOf(b, a), 1] }); }
`;
/** Each may fail: synchronous, before the call beside it is started. */
const FAILS: Array<[what: string, helper: string]> = [
  ["a signature, of a key that may be empty", `async function hash(text: string) { const key = await crypto.subtle.importKey("raw", encoder.encode(text.slice(99)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text)))); }`],
  ["a `throw`", `async function hash(text: string) { if (!text) throw new Error("empty"); return hex(new Uint8Array(${DIGEST})); }`],
  ["a part that may not be there", `async function hash(text: string) { const part = text.split("@")[1]!.trim(); return part + hex(new Uint8Array(${DIGEST})); }`],
  ["what has any type", `async function hash(text: any) { const part = text.trim(); return part + hex(new Uint8Array(${DIGEST})); }`],
  ["JSON of what may not be data", `async function hash(value: unknown) { const text = JSON.stringify(value); return hex(new Uint8Array(${DIGEST})); }`],
  ["a function that is not followed", `async function hash(text: string) { return decodeURIComponent(text) + hex(new Uint8Array(${DIGEST})); }`],
];
const USES: Array<[what: string, body: string, use: string]> = [
  ["its Promise in a name", `await hash(id); const p = hash(id + 1); await wait(id); return await p;`, "hash(id + 1)"],
  ["`.then`", `await hash(id); return await hash(id + 1).then((x) => x + 1);`, "hash(id + 1)"],
  ["`Promise.race`", `await hash(id); return await Promise.race([hash(id + 1), wait(id)]);`, "hash(id + 1)"],
  ["given to another function", `await hash(id); const twice = async (f: (x: string) => Promise<string>) => f(await f(id)); return await twice(hash);`, "twice(hash)"],
];
const READS: Array<[what: string, helper: string, buffer: boolean]> = [
  ["by Node's Buffer", `async function hash(text: string) { const d = ${DIGEST}; return Buffer.from(d).toString("base64url"); }`, true],
  ["by a function that takes an ArrayBuffer", `const toHex = (b: ArrayBuffer) => hex(new Uint8Array(b, 0, 8));\nasync function hash(text: string) { return toHex(${DIGEST}); }`, true],
  ["by a DataView", `async function hash(text: string) { const d = ${DIGEST}; return new DataView(d).getUint32(0) + d.slice(4).byteLength; }`, true],
  ["in a `let`", `async function hash(text: string) { let d = ${DIGEST}; d = d.slice(0, 4); return hex(new Uint8Array(d)); }`, true],
  ["by who calls it", `async function digest(text: string) { return crypto.subtle.digest("SHA-256", encoder.encode(text)); }\nasync function hash(text: string) { return hex(new Uint8Array(await digest(text))); }`, true],
  ["as bytes, with the algorithm in a `const`", `const NAME = "SHA-256";\nasync function hash(text: string) { const d = await crypto.subtle.digest(NAME, encoder.encode(text)); return hex(new Uint8Array(d)); }`, false],
  ["a signature, by Node's Buffer", `async function hash(text: string) { const key = await crypto.subtle.importKey("raw", encoder.encode("k"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); const d = await crypto.subtle.sign("HMAC", key, encoder.encode(text)); return Buffer.from(d).toString("hex"); }`, true],
];
/** Functions that are not `async`, and give back the Promise of the hash. */
const GIVES: Array<[what: string, code: string, converted: string]> = [
  ["with no type written", `${HASH}function ticket(seat: string) { return hash(\`seat:\${seat}\`); }`, "function ticket(seat: string) { return hash("],
  ["with its type written", `${HASH}function ticket(seat: string): Promise<string> { const at = seat.length; return hash(\`\${at}.\${seat}\`); }`, "function ticket(seat: string): string {"],
  ["a `const`", `${HASH}const ticket = (seat: string): Promise<string> => hash(seat);`, "const ticket = (seat: string): string => hash("],
  ["through another", `${HASH}const inner = (seat: string) => hash(seat + "!");\nfunction ticket(seat: string): Promise<string> { return inner(seat); }`, "function ticket(seat: string): string { return inner("],
  ["in a branch", `${HASH}function ticket(seat: string): Promise<string> | string { if (!seat) return "none"; return seat === "a" ? hash("first") : hash(seat); }`, "function ticket(seat: string): string { if"],
  ["what WebCrypto gives", `function digest(text: string) { return crypto.subtle.digest("SHA-256", encoder.encode(text)); }\nasync function ticket(seat: string) { return hex(new Uint8Array(await digest(seat))); }`, "function ticket(seat: string) { return hex(new Uint8Array(digest("],
];
const check = `export const NAME = mutation({ args: { id: v.id("docs") }, handler: async (ctx: MutationCtx, args: any) => { const id: string = (await ctx.db.get(args.id as any) as any).body; const key = await ticket(id); if (key !== (await ticket(id)) || key === (await ticket(id + 1))) throw new Error("no ticket"); await ctx.db.insert("audit", { by: key }); return \`\${id}.\${await ticket(id)}\`; } });\n`;
/** What keeps it: the use of it that is named, in an action or beside it. */
const SIGN = `${HASH}function ticket(seat: string) { return hash(seat); }\n`;
const KEPT: Array<[what: string, code: string, use: string]> = [
  ["its Promise in a name", SIGN + ask("const p = ticket(id); await wait(id); return await p;"), "`ticket(id)`"],
  ["in a list", SIGN + ask("const all = [ticket(id)]; return await all[0];"), "`ticket(id)`"],
  ["in an object", SIGN + ask("const seen = { of: ticket(id) }; return await seen.of;"), "`ticket(id)`"],
  ["compared", SIGN + ask(`return (ticket(id) as unknown) === "x";`), "`ticket(id)`"],
  ["`.then`", SIGN + ask("return await ticket(id).then((x) => x + 1);"), "`ticket(id)`"],
  ["given to another function", SIGN + ask("const twice = async (f: (x: string) => Promise<string>) => f(await f(id)); return await twice(ticket);"), "`twice(ticket)`"],
  ["through another", `${SIGN}const inner = (seat: string) => ticket(seat);\n${ask("const p = inner(id); await wait(id); return await p;")}`, "`inner(id)`"],
  ["a type that is written apart from it", `${HASH}const ticket : (seat: string) => Promise<string> = (seat) => hash(seat);\n`, "`hash(seat)`"],
  ["a Promise in another branch", `${HASH}function ticket(seat: string): Promise<string> { return seat ? hash(seat) : wait(seat); }\n`, "it returns `wait`"],
  ["what may fail, beside something else", `async function hash(text: string) { if (!text) throw new Error("empty"); return hex(new Uint8Array(${DIGEST})); }\nfunction ticket(seat: string) { return hash(seat); }\n${ask("const [x, y] = await Promise.all([ticket(id), wait(id)]); return x + y;")}`, "`[ticket(id), wait(id)]`"],
  ["what may fail, in a `try` that does not see it", `async function hash(text: string) { if (!text) throw new Error("empty"); return hex(new Uint8Array(${DIGEST})); }\nfunction ticket(seat: string): Promise<string> | string { try { return hash(seat); } catch { return "none"; } }\n`, "it calls `hash(seat)` inside a `try`"],
  ["code of an action that says a Promise", `${HASH}async function ticket(seat: string) { return await hash(seat); }\n${ask("const inner = (x: string): Promise<string> => hash(x); return await inner(id);")}`, "is given back as a Promise by `inner`"],
  ["one that actions call too, with a ctx", `${HASH}function ticket(_ctx: MutationCtx | ActionCtx, seat: string): Promise<string> { return hash(seat); }\nasync function inner(seat: string) { return await hash(seat); }\n${ask("return await ticket(_ctx, id);")}`, "is given back as a Promise by `ticket`"],
];
const OTHERS = ["SHA-1", "SHA-384", "SHA-512"];
/** The text of a converted function. */
const textOf = (text: string, i: number) => text.slice(text.indexOf(`function hash${i}(`)).split(/\n(?=export |const |(async )?function )/)[0]!;

describe("what an action does with it", () => {
  let a: Awaited<ReturnType<typeof app>>;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    a = await app("hash-uses", HEAD + HEX + HASH + WAIT + KEYS + add() + add(`pair(id, "x")`, "addPair") + CASES.map(([, body], i) => ask(body, `ask${i}`)).join(""));
    out = await compare(a, [{ fn: "add", kind: "mutation" }, { fn: "addPair", kind: "mutation" }, ...CASES.map((_, i) => ({ fn: `ask${i}`, kind: "action" as const }))]);
  });
  it("the helper is synchronous, with nothing left for a person", () => {
    expect(manualOf(a.r)).toEqual([]);
    expect(a.r.outputs["b.ts"]).toContain("function hash(text: string) { const digest = sha256(encoder.encode(text));");
    expect(a.r.outputs["b.ts"]).toContain("function pair(a: string, b: string) { return JSON.stringify({ a: keyOf(a)");
    expect(holes({ add: out.add!, addPair: out.addPair! })).toEqual({});
  });
  it.each(CASES.map(([what, body], i) => [what, body, i] as const))("%s", (_, body, i) => {
    expect(a.r.outputs["b.ts"]).toContain(body);
    expect(out[`ask${i}`]!.converted).toEqual(out[`ask${i}`]!.original);
    expect(out[`ask${i}`]!.original[1]).toHaveProperty("value");
  });
});

describe("what may fail is not synchronous beside something else", () => {
  const beside = `const [x, y] = await Promise.all([hash(id), wait(id)]); return x + y;`;
  const all = (body: string) => HEAD + HEX + WAIT + FAILS.map(([, helper], i) => own(i, `${helper}\n${add()}${ask(body)}`)).join("");
  let items: string[];
  let alone: string[];
  beforeAll(async () => {
    items = manualOf((await app("hash-fails", all(beside), {}, true)).r);
    alone = manualOf((await app("hash-alone", all(`return await hash(id);`), {}, true)).r);
  });
  it.each(FAILS.map(([what], i) => [what, i] as const))("%s", (_, i) => {
    expect(items.filter((m) => m.includes(`mutation add${i} `))).toEqual([expect.stringMatching(new RegExp(`awaits \`hash${i}\` \\(b\\.ts:\\d+\\), which stays async because it uses \`\\[hash${i}\\(id\\), wait\\(id\\)\\]\` \\(b\\.ts:\\d+\\) without waiting for \`hash${i}\\(id\\)\``))]);
  });
  it("alone the action fails as it did", () => expect(alone).toEqual([]));
});

describe("the item names what keeps it", () => {
  let items: string[];
  beforeAll(async () => {
    const uses = USES.map(([, body], i) => own(i, `${HASH}async function keyOf${i}(x: string) { return await hash(x); }\n${add(`keyOf${i}(id)`)}${ask(body)}`));
    const others = OTHERS.map((name, i) => own(10 + i, `async function hash(text: string) { return hex(new Uint8Array(await crypto.subtle.digest("${name}", encoder.encode(text)))); }\n${add()}${ask(`return await hash(id);`)}`));
    items = manualOf((await app("hash-items", HEAD + HEX + WAIT + uses.join("") + others.join("") + own(20, HASH + add() + ask(`const m = { map: (_f: (x: string) => unknown) => [id] }; return await Promise.all(m.map((x) => hash(x)));`)), {}, true)).r);
  });
  it.each(USES.map(([what, , use], i) => [what, use, i] as const))("%s: that use, and not the first one", (_, use, i) => {
    const [m, ...rest] = items.filter((x) => x.includes(`mutation add${i} `));
    expect(rest).toEqual([]);
    expect(m).toMatch(new RegExp(`awaits \`keyOf${i}\` \\(b\\.ts:\\d+\\), which awaits \`hash${i}\` \\(b\\.ts:\\d+\\), which only hashes, and has a use that is not known to do the same with its value as with its Promise: `));
    expect(m).toContain(`: \`${use.replace(/\bhash\b/, `hash${i}`)}\` (b.ts:`);
  });
  it.each(OTHERS.map((name, i) => [name, i] as const))("%s, which has no synchronous form", (name, i) => {
    expect(items.filter((x) => x.includes(`mutation add${10 + i} `))).toEqual([expect.stringContaining(`, which awaits \`crypto.subtle.digest("${name}", …)\` (WebCrypto is asynchronous, and Ember has no synchronous ${name}`)]);
  });
  it("the `map` of what is no list", () => {
    expect(items.filter((x) => x.includes("mutation add20 "))).toEqual([expect.stringContaining(": `hash20(x)` (b.ts:")]);
  });
});

describe("how the hash is read", () => {
  let a: Awaited<ReturnType<typeof app>>;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    a = await app("hash-reads", HEAD + HEX + READS.map(([, helper], i) => own(i, `${helper}\n${add()}`)).join(""));
    out = await compare(a, READS.map((_, i) => ({ fn: `add${i}`, kind: "mutation" as const })));
  });
  it.each(READS.map(([what, , buffer], i) => [what, buffer, i] as const))("%s", (_, buffer, i) => {
    expect(manualOf(a.r)).toEqual([]);
    const text = a.r.outputs["b.ts"]!;
    if (i !== 4) expect(textOf(text, i).includes(").buffer")).toBe(buffer);
    else expect(text).toContain(`function digest4(text: string) { return sha256(encoder.encode(text)).buffer; }`);
    expect(holes({ add: out[`add${i}`]! })).toEqual({});
    expect(out[`add${i}`]!.original[1]).toHaveProperty("value");
  });
});

describe("a function that is not async, and gives back the hash's Promise", () => {
  let a: Awaited<ReturnType<typeof app>>;
  let out: Awaited<ReturnType<typeof compare>>;
  let items: string[];
  const cases = GIVES.map(([, code], i) => own(i, `${code}\n${check}${ask("const [x, y] = await Promise.all([ticket(id), wait(id)]); return [x, y, await ticket(id)];")}`));
  beforeAll(async () => {
    const lib = `${HEX}export ${HASH}export function sign(seat: string, at: number): Promise<string> { return hash(\`\${seat}|\${at}\`); }\n`;
    const far = `import * as lib from "./lib";\nimport { sign } from "./lib";\n${add("sign(id, 1)", "far")}${add("lib.sign(id, 2)", "farther")}${ask("return [await lib.sign(id, 1), ...(await Promise.all([1, 2].map((at) => sign(id, at))))];", "farAsk")}`;
    a = await app("hash-gives", HEAD + HEX + WAIT + far + cases.join(""), { "lib.ts": lib });
    out = await compare(a, [...GIVES.flatMap((_, i) => [{ fn: `NAME${i}`, kind: "mutation" as const }, { fn: `ask${i}`, kind: "action" as const }]), { fn: "far", kind: "mutation" }, { fn: "farther", kind: "mutation" }, { fn: "farAsk", kind: "action" }]);
    items = manualOf((await app("hash-kept", HEAD + HEX + WAIT + KEPT.map(([, code], i) => own(i, `${code}${add(code.includes("_ctx: MutationCtx") ? "inner(id)" : "ticket(id)")}`)).join(""), {}, true)).r);
  });
  it.each(GIVES.map(([what, , converted], i) => [what, converted, i] as const))("%s", (_, converted, i) => {
    expect(manualOf(a.r)).toEqual([]);
    expect(a.r.outputs["b.ts"]).toContain(converted.replace(/\b(ticket|hash|inner|digest)\b/g, `$1${i}`));
    expect(a.r.outputs["b.ts"]).toContain(`if (key !== ticket${i}(id) || key === ticket${i}(id + 1)) throw`);
    expect(holes({ add: out[`NAME${i}`]! })).toEqual({});
    expect(out[`NAME${i}`]!.original[1]).toHaveProperty("value");
    expect(out[`ask${i}`]!.converted).toEqual(out[`ask${i}`]!.original);
    expect(out[`ask${i}`]!.original[1]).toHaveProperty("value");
  });
  it("in another file, by its name and by the module's", () => {
    expect(a.r.outputs["lib.ts"]).toContain("export function sign(seat: string, at: number): string { return hash(");
    expect(a.r.outputs["b.ts"]).toContain("const key = lib.sign(id, 2);");
    expect(holes({ far: out.far!, farther: out.farther! })).toEqual({});
    expect(out.farAsk!.converted).toEqual(out.farAsk!.original);
  });
  it.each(KEPT.map(([what, , use], i) => [what, use, i] as const))("stays, with an item that says why: %s", (_, use, i) => {
    const [m, ...rest] = items.filter((x) => x.includes(`mutation add${i} `));
    expect(rest).toEqual([]);
    expect(m).toContain(use.replace(/\b(ticket|hash|inner)\b/g, `$1${i}`));
  });
});
