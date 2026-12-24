// A call of a package's function beside a hash that becomes synchronous (#722): it is done with what it is given once it gave its
// result, unless it was given a function, gives a Promise that nothing waits for, or does not say what it gives.
import { beforeAll, describe, expect, it } from "vitest";
import { app, compare, HEAD } from "./migrate-app.ts";

/** One of `node_modules`, with its types: a validator, and what goes on after it gave its result. */
const DESK = {
  "../node_modules/desk/package.json": '{ "name": "desk", "version": "0.0.0", "type": "module", "main": "index.js", "types": "index.d.ts" }',
  "../node_modules/desk/index.js": `const turns = async () => { for (let i = 0; i < 4; i++) await null; };
const typeOf = (fields) => ({ safeParse: (x) => (x !== null && typeof x === "object" && Object.keys(fields).every((k) => typeof x[k] === fields[k]) ? { success: true, data: x } : { success: false, error: { issues: [] } }) });
export const d = { string: () => "string", number: () => "number", object: typeOf };
export const later = (x, f) => (void turns().then(f), 1);
export const laterWith = (x, o) => (void turns().then(o.done), 1);
export const anyOf = (x) => (void turns().then(() => { x.at = "b"; }), 1);
export const listOf = (x) => [anyOf(x)];
export const mark = async (x) => { await turns(); x.at = "b"; };
export const jobOf = (x) => ({ done: mark(x) });
export const stamp = (x) => { x.at = "b"; return 1; };
export const sizeOf = (x) => { if (x.done) void turns().then(x.done); return 1; };
export const busOf = (o) => ({ send: (x) => { void turns().then(o.done); } });
`,
  "../node_modules/desk/index.d.ts": `export interface Issue { path: Array<string | number>; message: string }
export declare class DeskError<T = unknown> extends Error { type: T; issues: Issue[]; format(): string }
export type Result<T> = { success: true; data: T; error?: undefined } | { success: false; data?: undefined; error: DeskError<T> };
export interface Type<T = unknown> { safeParse(x: unknown): Result<T>; safeParseAsync(x: unknown): Promise<Result<T>>; refine(is: (x: T) => unknown): Type<T> }
export declare const d: { string(): Type<string>; number(): Type<number>; object(fields: Record<string, Type>): Type<Record<string, unknown>> };
export declare function later(x: object, f: () => void): number;
export declare function laterWith(x: object, o: { by?: string; done: () => void }): number;
export declare function anyOf(x: object): any;
export declare function listOf(x: object): any[];
export declare function mark(x: { at: string }): Promise<void>;
export declare function jobOf(x: { at: string }): { done: Promise<void> };
export declare function stamp(x: { at: string }): number;
export declare function sizeOf(x: unknown): number;
export declare function busOf(o: { done: () => void }): { send(x: string): void };
export interface Job { run(x: { at: string }): number }
`,
};
/** One of the same repository, whose source is read. */
const PRINT = {
  "../shared/package.json": '{ "name": "@acme/shared", "type": "module", "exports": "./src/print.ts" }',
  "../shared/src/print.ts": `export interface Row { name: string; n: number }
export interface Layout { kind: "old" | "new"; head: boolean; cols: string[] }
const PAINT: Record<string, (r: Row) => string> = { old: (r) => r.name, new: (r) => r.name + r.n };
const PADS = new Map<string, (s: string) => string>([["old", (s) => s.padEnd(4)]]);
export function linesOf(rows: Row[], layout: Layout): string[] {
  const pad = PADS.get(layout.kind);
  const out = rows.map((r) => PAINT[layout.kind]!(r)).map((l) => (pad ? pad(l) : l));
  return out.concat(layout.cols.map((c) => c.toUpperCase()));
}
/** It changes what it is given, at once. */
export function plain(layout: Layout): Layout { const pad = PADS.get(layout.kind); layout.cols = layout.cols.map((c) => (pad ? pad(c) : c)); return layout; }
const LATER = new Map<string, (l: Layout) => Promise<void>>([["old", async (l) => { for (let i = 0; i < 4; i++) await null; l.kind = "new"; }]]);
export async function send(layout: Layout): Promise<void> { await LATER.get(layout.kind)!(layout); }
`,
};
const SCOPE = `const scope: { layout: Layout; from: string } = { layout: { kind: "old", head: true, cols: ["a"] }, from: "ana" };`;
const S = `const shelf = { at: "a" };`;
const READ = `const key = await hash("t"); return key + shelf.at;`;
const TAG = `const tag = async () => { ${READ} };`;
const DONE: ReadonlyArray<readonly [what: string, body: string]> = [
  ["a function of another package of the workspace, in a function of its own", `${SCOPE} const wide = (rows: Row[], layout: Layout) => (layout.kind === "old" ? linesOf(rows, layout).join("").length : 0); const plan = { digest: async () => await hash(JSON.stringify(scope)) }; let n = scope.layout.head ? wide([], scope.layout) : 0; n += 1; return { digest: await plan.digest(), from: scope.from, n };`],
  ["the same, called where it is", `${SCOPE} const n = linesOf([{ name: "a", n: 1 }], scope.layout).length; const key = await hash("t"); return [key, scope.from, n];`],
  ["one that changes what it is given at once", `${SCOPE} const was = plain(scope.layout); const key = await hash("t"); return [key, scope.layout.cols, was.kind];`],
  ["a validator that is asked in a loop", `const NAMES = ["book", "loan"] as const; const FIELDS = { book: { id: d.string() }, loan: { id: d.string(), n: d.number() } }; const types = Object.fromEntries(NAMES.map((n) => [n, d.object(FIELDS[n])])) as Record<(typeof NAMES)[number], Type<Record<string, unknown>>>;
function parse(name: (typeof NAMES)[number], input: unknown) { const p = types[name].safeParse(input); return p.success ? p.data : null; }
const requests: Array<{ id: string; tool: (typeof NAMES)[number]; input: unknown }> = [{ id: "1", tool: "book", input: { id: "x" } }, { id: "2", tool: "loan", input: 3 }]; const out: string[] = [];
for (const request of requests) { const input = parse(request.tool, request.input); const by = input ? await hash(JSON.stringify(input)) : ""; out.push(request.id + by); } return out;`],
  ["a text that is given on", `${S} const n = sizeOf("a"); const key = await hash("t"); return [key, shelf.at, n];`],
];
/** (What the package does then is of no use to the first run: once synchronous it would come before it.) */
const GOES_ON: ReadonlyArray<readonly [what: string, body: string]> = [
  ["is given a function", `${S} later(shelf, () => { shelf.at = "b"; }); ${READ}`],
  ["is given a function in an object", `${S} laterWith(shelf, { by: "x", done: () => { shelf.at = "b"; } }); ${READ}`],
  ["is given one by a function that does not say so", `${S} const size = (x: unknown) => sizeOf(x); size({ done: () => { shelf.at = "b"; } }); ${READ}`],
  ["was made with a function", `${S} const bus = busOf({ done: () => { shelf.at = "b"; } }); bus.send("x"); ${READ}`],
  ["does not say what it gives", `${S} anyOf(shelf); ${READ}`],
  ["gives a list, and does not say of what", `${S} listOf(shelf); ${READ}`],
  ["gives a Promise that nothing waits for", `${S} void mark(shelf); ${READ}`],
  ["gives an object with a Promise", `${S} jobOf(shelf); ${READ}`],
  ["gives a Promise, of the workspace", `${SCOPE} void send(scope.layout); const key = await hash("t"); return key + scope.layout.kind;`],
  ["is one of the app, under the same name", `${S} const wait = async () => { for (let i = 0; i < 4; i++) await null; shelf.at = "b"; }; const stamp = (_x: { at: string }): number => { void wait(); return 1; }; stamp(shelf); ${READ}`],
  ["is one of the app, by an interface of the package", `${S} const wait = async (x: { at: string }) => { for (let i = 0; i < 4; i++) await null; x.at = "b"; }; const job: Job = { run: (x) => { void wait(x); return 1; } }; job.run(shelf); ${READ}`],
  ["is one of the app, by an interface of it, and is given a function in an object", `${S} interface Desk { send(o: { by: string; done: () => void }): number } const deskOf = (kind: string): Desk => (kind === "a" ? { send: (o) => { void (async () => { for (let i = 0; i < 4; i++) await null; o.done(); })(); return 1; } } : { send: () => 0 }); const desks = new Map<string, Desk>([["a", deskOf("a")]]); desks.get("a")!.send({ by: "x", done: () => { shelf.at = "b"; } }); ${READ}`],
  ["is one of the app, by an interface of it, that hands the function to a package", `${S} interface Desk { send(o: { by: string; done: () => void }): number } const deskOf = (kind: string): Desk => (kind === "a" ? { send: (o) => laterWith({}, o) } : { send: () => 0 }); const desks = new Map<string, Desk>([["a", deskOf("a")]]); desks.get("a")!.send({ by: "x", done: () => { shelf.at = "b"; } }); ${READ}`],
  ["is called after a wait, beside the hash", `${S} ${TAG} return (await Promise.all([tag(), (async () => { for (let i = 0; i < 4; i++) await null; stamp(shelf); return ""; })()]))[0];`],
];
/** An app that has functions under names that no code writes: only what may be one of these is not found then. */
const KEYED = `const LINES = Object.fromEntries(["a", "b"].map((n) => [n, (x: string) => x + n]));\nexport const lineOf = (n: string) => LINES[n]?.("x");\n`;
const JOB = `const go = async (x: { at: string }) => { for (let i = 0; i < 4; i++) await null; x.at = "b"; }; const run = (x: { at: string }) => { void go(x); return 1; };`;
const KEYED_ON: ReadonlyArray<readonly [what: string, body: string]> = [
  ["is given a function that changes what a list has", `${S} const kept: Array<{ at: string }> = []; kept.push(shelf); later({}, () => { kept[0]!.at = "b"; }); ${READ}`],
  ["is given the object, and does not say what it gives", `${S} anyOf(shelf); ${READ}`],
  ["is given a function that has the object", `${S} later({}, () => { shelf.at = "b"; }); ${READ}`],
  ["is one of the app under such a name, said to be the package's", `${S} ${JOB} const job = Object.fromEntries(["run"].map((n) => [n, run])) as unknown as Job; job.run(shelf); ${READ}`],
  ["is one of the app under such a name, by an `any`", `${S} ${JOB} const all: any = Object.fromEntries(["run"].map((n) => [n, run])); const job: Job = all; job.run(shelf); ${READ}`],
  ["is one of the app under such a name, put in another object", `${S} ${JOB} const job = { ...Object.fromEntries(["run"].map((n) => [n, run])) } as unknown as Job; job.run(shelf); ${READ}`],
];
const PRE = (i: number) => `async function hash${i}(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].slice(0, 2).join("."); }
export const add${i} = mutation({ args: { id: v.id("docs") }, handler: async (_ctx: MutationCtx) => await hash${i}("a") });\n`;

describe.each([
  ["is done with what it is given", DONE, false, ""],
  ["may go on", GOES_ON, true, ""],
  ["is done, where functions have names that no code writes", DONE, false, KEYED],
  ["may go on, where functions have names that no code writes", KEYED_ON, true, KEYED],
] as const)("a package's function before a hash %s", (_, cases, isItem, more) => {
  let a: Awaited<ReturnType<typeof app>>;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    const using = `import { anyOf, busOf, d, jobOf, later, laterWith, listOf, mark, sizeOf, stamp, type Job, type Type } from "desk"; import { linesOf, plain, send, type Layout, type Row } from "@acme/shared"; ${HEAD}`;
    a = await app(`races-packages-${isItem}-${!!more}`, `${using}const encoder = new TextEncoder();\n${more}${cases.map(([, body], i) => `${PRE(i)}export const ask${i} = action({ args: { id: v.id("docs") }, handler: async (_ctx: ActionCtx): Promise<any> => { ${body.replace(/\bhash\(/g, `hash${i}(`)} } });\n`).join("")}`, { ...DESK, ...PRINT });
    out = await compare(a, cases.map((_, i) => ({ fn: `ask${i}`, kind: "action" as const })), ["ana"]);
  });
  it.each(cases.map(([what], i) => [what, i] as const))("%s", (_, i) => {
    expect(out[`ask${i}`]!.original[0]).toHaveProperty("value");
    expect(out[`ask${i}`]!.converted).toEqual(out[`ask${i}`]!.original);
    const items = a.r.findings.filter((f) => f.severity === "manual" && f.message.includes(`mutation add${i} `)).map((f) => f.message);
    expect(items).toEqual(isItem ? [expect.stringMatching(/is awaited \(b\.ts:\d+\) before .* is read, which /)] : []);
  });
});
