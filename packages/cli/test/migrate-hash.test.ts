// A helper that only hashes, which queries, mutations and actions call: synchronous, and what an action does with it is the same.
import { beforeAll, describe, expect, it } from "vitest";
import { answered, app, compare, HEAD, holes } from "./migrate-app.ts";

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
/** The base64 of bytes: `btoa` fails only for a character that is none. */
const BASE64: Array<[what: string, code: string]> = [
  ["in a loop", `function toHex(bytes: Uint8Array) { let binary = ""; for (const byte of bytes) binary += String.fromCharCode(byte); return btoa(binary); }`],
  ["in a loop, by another function, for a link", `function encoded(bytes: Uint8Array) { let binary = ""; for (const byte of bytes) { binary = binary + String.fromCharCode(byte); } return btoa(binary); }\nconst toHex = (bytes: Uint8Array) => encoded(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");`],
  ["`Array.from` with a function", `const toHex = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""));`],
  ["`Array.from`, and `map`", `const toHex = (bytes: Uint8Array) => { const binary = Array.from(bytes).map((b) => String.fromCharCode(b)).join(""); return btoa(binary); };`],
  ["a spread, and `map`", "const toHex = (bytes: Uint8Array) => btoa(`v1:${[...bytes].map((b) => String.fromCharCode(b)).join(\"\")}`);"],
];
/** `[what, how, what may fail]` */
const BASE64_OF_MORE: Array<[what: string, code: string, may?: string]> = [
  ["numbers that are no bytes", `const toHex = (bytes: Uint8Array) => { const all: number[] = [...bytes, 300]; let binary = ""; for (const n of all) binary += String.fromCharCode(n); return btoa(binary); };`],
  ["a byte that is changed", `const toHex = (bytes: Uint8Array) => { let binary = ""; for (let b of bytes) { b += 300; binary += String.fromCharCode(b); } return btoa(binary); };`],
  ["a byte and more", `const toHex = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b + 200)).join(""));`],
  ["the place in the list too", `const toHex = (bytes: Uint8Array) => btoa(Array.from(bytes, (b, i) => String.fromCharCode(i * 9)).join(""));`],
  ["what `map` gives a function by its name", `const toHex = (bytes: Uint8Array) => btoa(Array.from(bytes).map(String.fromCharCode).join(""));`, "String.fromCharCode`"],
  ["a text that something else is added to", `const toHex = (bytes: Uint8Array, end = "\\u2014") => { let binary = ""; for (const b of bytes) binary += String.fromCharCode(b); binary += end; return btoa(binary); };`],
  ["bytes joined by what is none", `const toHex = (bytes: Uint8Array) => btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join("\\u2014"));`],
  ["so many arguments as there are bytes", `const toHex = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));`, "String.fromCharCode(...bytes)`"],
];
/** Each may fail: synchronous, before the call beside it is started. */
const FAILS: Array<[what: string, helper: string, may: string]> = [
  ["a signature, of a key that may be empty", `async function hash(text: string) { const key = await crypto.subtle.importKey("raw", encoder.encode(text.slice(99)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text)))); }`, `crypto.subtle.importKey("raw", encoder.`],
  ["a `throw`", `async function hash(text: string) { if (!text) throw new Error("empty"); return hex(new Uint8Array(${DIGEST})); }`, `throw new Error("empty");`],
  ["a part that may not be there", `async function hash(text: string) { const part = text.split("@")[1]!.trim(); return part + hex(new Uint8Array(${DIGEST})); }`, `text.split("@")[1]`],
  ["what has any type", `async function hash(text: any) { const part = text.trim(); return part + hex(new Uint8Array(${DIGEST})); }`, "text.trim()"],
  ["JSON of what may not be data", `async function hash(value: unknown) { const text = JSON.stringify(value); return hex(new Uint8Array(${DIGEST})); }`, "JSON.stringify(value)"],
  ["a function that is not followed", `async function hash(text: string) { return decodeURIComponent(text) + hex(new Uint8Array(${DIGEST})); }`, "decodeURIComponent(text)"],
  ["one of two functions, for each of a list", `const bare = (x: string): string => { if (x === "-") throw new Error("bare"); return x; };\nconst same = (x: string): string => x;\nasync function hash(text: string) { const parts = text.split("").map(text.length > 2 ? bare : same); return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(parts.join(""))))); }`, 'text.split("").map('],
  ...BASE64_OF_MORE.map(([what, code, may]): [string, string, string] => [`base64 of ${what}`, `${code}\nasync function hash(text: string) { return toHex(new Uint8Array(${DIGEST})); }`, may ?? "btoa("]),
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
  ["with numbers that are worked out", `async function hash(text: string) { const n = Math.max(Math.floor(text.length / 2), Number(text), 1); return n + String(Boolean(n)) + hex(new Uint8Array(${DIGEST})); }`, false],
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
/**
 * A hash that also reads what the call beside it changes: `[what, module, in the handler, its call, change, what it reads after it has
 * waited]`. Without the last one it reads it before that, as it did.
 */
const OUTLIVES = "it uses `shelf";
const LATE = (of: string) => `const d = ${DIGEST}; return hex(new Uint8Array(d)).slice(0, 4) + ${of};`;
const CHANGED: Array<[what: string, helper: string, own: string, call: string, change: string, reads?: string]> = [
  ["an object that it is given", `async function hash(text: string, shelf: { at: string }) { ${LATE("shelf.at")} }`, `const shelf = { at: "a" };`, "hash(id, shelf)", `shelf.at = "b";`, "shelf"],
  ["one that has a name of its own", `async function hash(text: string, shelf: { at: string }) { const mine = shelf; ${LATE("mine.at")} }`, `const shelf = { at: "a" };`, "hash(id, shelf)", `shelf.at = "b";`, "mine"],
  ["a list that it is given", `async function hash(text: string, shelves: string[]) { ${LATE(`shelves.join("")`)} }`, `const shelves = ["a"];`, "hash(id, shelves)", `shelves.push("b");`, "shelves"],
  ["a `let` of the module", `let shelf = "a";\nasync function hash(text: string) { ${LATE("shelf")} }`, "", "hash(id)", `shelf = shelf + "b";`, OUTLIVES],
  ["an object of the module", `const shelf = { at: "a" };\nasync function hash(text: string) { ${LATE("shelf.at")} }`, "", "hash(id)", `shelf.at = shelf.at + "b";`, OUTLIVES],
  ["by a function that it calls then", `const place = (shelf: { at: string }) => shelf.at;\nasync function hash(text: string, shelf: { at: string }) { ${LATE("place(shelf)")} }`, `const shelf = { at: "a" };`, "hash(id, shelf)", `shelf.at = "b";`, "shelf"],
  ["in a loop", `async function hash(text: string, shelf: { at: string }) { let out = ""; for (const x of ["1", "2"]) { out += shelf.at; out += hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text + x)))).slice(0, 4); } return out; }`, `const shelf = { at: "a" };`, "hash(id, shelf)", `shelf.at = "b";`, "shelf"],
  ["an object that it captures", `async function hash(text: string) { return hex(new Uint8Array(${DIGEST})); }`, `const shelf = { at: "a" }; const looks = async () => { const d = await crypto.subtle.digest("SHA-256", encoder.encode(id)); return hex(new Uint8Array(d)).slice(0, 4) + shelf.at; };`, "looks()", `shelf.at = "b";`],
  ["an object, before it waits", `async function hash(text: string, shelf: { at: string }) { const at = shelf.at; ${LATE("at")} }`, `const shelf = { at: "a" };`, "hash(id, shelf)", `shelf.at = "b";`],
  ["an object that it hashes", `async function hash(shelf: { at: string }) { return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(shelf.at)))); }`, `const shelf = { at: "a" };`, "hash(shelf)", `shelf.at = "b";`],
  ["a text of an object", `async function hash(text: string) { ${LATE("text.length")} }`, `const shelf = { at: "a" };`, "hash(shelf.at)", `shelf.at = "bc";`],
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
  it.each(FAILS.map(([what, , may], i) => [what, may, i] as const))("%s", (_, may, i) => {
    expect(items.filter((m) => m.includes(`mutation add${i} `))).toEqual([expect.stringMatching(new RegExp(`awaits \`hash${i}\` \\(b\\.ts:\\d+\\), which stays async because it uses \`\\[hash${i}\\(id\\), wait\\(id\\)\\]\` \\(b\\.ts:\\d+\\) without waiting for \`hash${i}\\(id\\)\``))]);
    expect(items.find((m) => m.includes(`mutation add${i} `))).toMatch(/: `[^:]*` \(b\.ts:\d+\) may fail, and once synchronous its error would come before/);
    expect(items.find((m) => m.includes(`mutation add${i} `))).toContain(`: \`${own(i, may)}`);
  });
  it("alone the action fails as it did", () => expect(alone).toEqual([]));
});

describe("a hash that reads what the call beside it changes", () => {
  let a: Awaited<ReturnType<typeof app>>;
  let out: Awaited<ReturnType<typeof compare>>;
  const names = CHANGED.flatMap((_, i) => ["Hash", "Acts"].map((first) => `${i}${first}`));
  beforeAll(async () => {
    const code = CHANGED.map(([, helper, own_, call, change], i) => {
      const of = (first: string, waits: string) => `${own_} const acts = async () => { ${waits} ${change} return "done"; }; return await Promise.all([${first === "Hash" ? `${call}, acts()` : `acts(), ${call}`}]);`;
      const both = ["Hash", "Acts"].map((first) => `export const turn${i}${first} = mutation({ args: { id: v.id("docs") }, handler: async (ctx: MutationCtx, args: any) => { const id = "book"; ${of(first, "await ctx.db.get(args.id as any);")} } });\n${ask(of(first, "await Promise.resolve();"), `act${i}${first}`)}`);
      // (Alone, in a mutation: there it may be synchronous.)
      return `${helper}\nexport const alone${i} = mutation({ args: {}, handler: async (_ctx: MutationCtx) => { const id = "book"; ${own_} return await ${call}; } });\n${both.join("")}`.replace(/\b(hash|place)\b/g, `$1${i}`).replace(/^(let|const) shelf\b[^]*/, (m) => m.replace(/\bshelf\b/g, `shelf${i}`));
    });
    a = await app("hash-changed", HEAD + HEX + code.join(""));
    out = await answered(a, [...CHANGED.map((_, i) => ({ fn: `alone${i}`, kind: "mutation" as const })), ...names.flatMap((n) => [{ fn: `turn${n}`, kind: "mutation" as const }, { fn: `act${n}`, kind: "action" as const }])]);
  });
  it.each(CHANGED.map(([what, , , , , reads], i) => [what, i, reads] as const))("%s", (_, i, reads) => {
    for (const first of ["Hash", "Acts"]) {
      const [turn, act] = [`turn${i}${first}`, `act${i}${first}`] as const;
      for (const fn of [turn, act]) expect(out[fn]!.original[1], fn).toHaveProperty("value");
      expect(holes({ [turn]: out[turn]! })).toEqual({});
      expect(out[act]!.converted, act).toEqual(out[act]!.original);
    }
    const items = manualOf(a.r).filter((m) => m.includes(`mutation alone${i} `));
    expect(items).toEqual(reads ? [expect.stringContaining(reads === OUTLIVES ? reads : `: it reads \`${reads}\` (b.ts:`)] : []);
  });
});

describe("the base64 of a hash, beside something else", () => {
  let a: Awaited<ReturnType<typeof app>>;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    a = await app("hash-base64", HEAD + HEX + WAIT + BASE64.map(([, code], i) => own(i, `${code.replace(/\bencoded\b/g, `encoded${i}`)}\nasync function hash(text: string) { return toHex(new Uint8Array(${DIGEST})); }\n${add()}${ask(`const [x, y] = await Promise.all([hash(id), wait(id)]); return x + y;`)}`)).join(""));
    out = await compare(a, BASE64.flatMap((_, i) => [{ fn: `add${i}`, kind: "mutation" as const }, { fn: `ask${i}`, kind: "action" as const }]));
  });
  it.each(BASE64.map(([what], i) => [what, i] as const))("%s", (_, i) => {
    expect(manualOf(a.r)).toEqual([]);
    expect(out[`ask${i}`]!.original[1]).toHaveProperty("value");
    expect(holes({ add: out[`add${i}`]!, ask: out[`ask${i}`]! })).toEqual({});
  });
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
