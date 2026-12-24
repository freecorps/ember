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
/** What a module has beside the function, by names that are its own: `_I` is the number of the row. */
type Row = readonly [what: string, body: string, top: string];
const AT = "return key + at.n;";
const HELP = `return await help_I();`;
const help = (body: string): string => `async function help_I() { const at = { n: 0 }; ${body} }`;
const HELPERS: readonly Row[] = [
  ["with a function given to a package", HELP, help(`later(at, () => { at.n = 1; }); const key = await hash("t"); ${AT}`)],
  ["with one given in an object", HELP, help(`sizeOf({ done: () => { at.n = 1; } }); const key = await hash("t"); ${AT}`)],
  ["with a `then` that nothing waits for", HELP, help(`void Promise.resolve().then(() => { at.n = 1; }); const key = await hash("t"); ${AT}`)],
  ["with one given to what the language has", HELP, help(`queueMicrotask(() => { at.n = 1; }); const key = await hash("t"); ${AT}`)],
  ["that is the hash", HELP, help(`later(at, () => { at.n = 1; }); const key = (await crypto.subtle.digest("SHA-256", encoder.encode("t"))).byteLength; ${AT}`) + ` export const more_I = mutation({ args: { id: v.id("docs") }, handler: async (_ctx: MutationCtx) => await help_I() });`],
];
/** Schemas under names, read by a function that says which by a type parameter, and lists and counts that are filled under names. */
const FILLS = `export function countsOf(xs: string[]) { const by: Record<string, string[]> = {}; const n: Record<string, number> = {}; for (const x of xs) { (by[x] ??= []).push(x); n[x] ??= 0; n[x]++; n[x] += 1; } return { by, n }; }\n`;
const READER = `const FIELDS_I = { book: { id: d.string() }, loan: { id: d.string(), n: d.number() } }; type Name_I = keyof typeof FIELDS_I; type Inputs_I = { book: Type<{ id: string }>; loan: Type<{ id: string; n: number }> };
const inputs_I = Object.fromEntries((Object.keys(FIELDS_I) as Name_I[]).map((n) => [n, d.object(FIELDS_I[n])])) as unknown as Inputs_I;
type InputOf_I<N extends Name_I> = Inputs_I[N] extends Type<infer T> ? T : never;
function read_I<N extends Name_I>(name: N, input: unknown): InputOf_I<N> | null { const r = inputs_I[name].safeParse(input); return r.success ? (r.data as InputOf_I<N>) : null; }\n`;
const READS = `const out: string[] = []; for (const [name, x] of [["book", { id: "x" }], ["loan", 3]] as Array<[Name_I, unknown]>) { const input = read_I(name, x); out.push(name + (input ? await hash(JSON.stringify(input)) : "")); } return out;`;
const GENERIC: readonly Row[] = [
  ["by a type parameter that extends their names", READS, READER],
];
const RUNS = `const go_I = async (x: { at: string }) => { for (let i = 0; i < 4; i++) await null; x.at = "b"; }; const run_I = (x: { at: string }) => { void go_I(x); return 1; };`;
const GENERIC_ON: readonly Row[] = [
  ["set by a function that says nothing of the type", `${S} jobs_I.at(0)!.run(shelf); ${READ}`, `const jobs_I: Job[] = []; ${RUNS} function put_I<T>(to: Record<string, T>, k: string, x: T) { to[k] = x; } const all_I: Record<string, unknown> = {}; put_I(all_I, ["r", "un"].join(""), run_I); jobs_I.push(all_I as unknown as Job);\n`],
  ["set by a function that takes anything", `${S} jobs_I.at(0)!.run(shelf); ${READ}`, `const jobs_I: Job[] = []; ${RUNS} function put_I(to: Record<string, unknown>, k: string, x: unknown) { to[k] = x; } const all_I: Record<string, unknown> = {}; put_I(all_I, ["r", "un"].join(""), run_I); jobs_I.push(all_I as unknown as Job);\n`],
  ["read by a type parameter that may be one of the app's", `${S} runs_I("mine", shelf); ${READ}`, `${RUNS} interface Jobs_I { theirs: Job; mine: Job } const jobs_I: Jobs_I = { theirs: { run: () => 1 }, mine: { run: run_I } }; function runs_I<K extends keyof Jobs_I>(k: K, x: { at: string }) { return jobs_I[k].run(x); }\n`],
  ["read by one that extends the app's", `${S} runs_I(jobs_I[0]!, shelf); ${READ}`, `${RUNS} const jobs_I: Job[] = [{ run: run_I }]; function runs_I<J extends Job>(j: J, x: { at: string }) { return j.run(x); }\n`],
  ["set where there was none", `${S} jobs_I.at(0)!.run(shelf); ${READ}`, `${RUNS} const all_I: Partial<Record<string, Job["run"]>> = {}; all_I[["r", "un"].join("")] ??= run_I; const jobs_I = [all_I as unknown as Job];\n`],
  ["set where there was none, by another name", `${S} jobs_I.at(0)!.run(shelf); ${READ}`, `${RUNS} const RUN_I: Record<string, Job["run"]> = { a: run_I }; const all_I: Partial<Record<string, Job["run"]>> = {}; all_I[["r", "un"].join("")] ||= RUN_I["a"]; const jobs_I = [all_I as unknown as Job];\n`],
  ["set by a pattern", `${S} jobs_I.at(0)!.run(shelf); ${READ}`, `${RUNS} const all_I: Partial<Record<string, Job["run"]>> = {}; [all_I[["r", "un"].join("")]] = [run_I]; const jobs_I = [all_I as unknown as Job];\n`],
];
/** A call whose arguments wait: what these do is over before it is made. What it does itself, and what they leave, is not. */
const CACHE = `const cached = <K extends string, T>(read: (id: K) => Promise<T>) => { const kept = new Map<K, T>(); return { async load(id: K) { if (!kept.has(id)) kept.set(id, await read(id)); return kept.get(id)!; }, peek(id: K) { return kept.get(id); } }; };
const books = cached(async (id: string) => { await null; return { title: id }; }); const desks = cached(async (id: string) => { await null; return { by: id }; });`;
const TURNS = `for (let i = 0; i < 4; i++) await null;`;
const JUDGE = `const key = await hash(JSON.stringify(facts)); return key + ["a", "b"].map((id) => books.peek(id)?.title).join();`;
const ARGS: ReadonlyArray<readonly [what: string, body: string]> = [
  ["loads what a cache that is read later has too", `${CACHE} const factsOf = (o: { bookOf: (id: string) => string; desk: { by: string } }) => ({ by: o.desk.by, titles: ["a", "b"].filter((x) => !!x).sort().map((id) => ({ id, title: o.bookOf(id) })) });
const judge = async (id: string) => { await books.load(id); const facts = factsOf({ bookOf: (x) => books.peek(x)?.title ?? "", desk: await desks.load(id) }); if (!facts) return null; ${JUDGE} }; const out: unknown[] = []; for (const id of ["a", "b"]) out.push(await judge(id)); return out;`],
  ["loads it for a function that does not say what it gives", `${CACHE} const factsOf = (desk: { by: string }): any => ({ by: desk.by }); await books.load("a"); const facts = factsOf(await desks.load("d")); ${JUDGE}`],
  ["changes what is read later, and waits for that", `${S} const mark = async () => { ${TURNS} shelf.at = "b"; return 1; }; const sum = (x: number, y: number): any => x + y; const n = sum(1, await mark()); const key = await hash("t"); return key + shelf.at + n;`],
];
const ARGS_ON: ReadonlyArray<readonly [what: string, body: string]> = [
  ["goes on itself", `${S} const by = async () => "x"; const go = async (to: string) => { ${TURNS} shelf.at = to; }; const start = (to: string) => { void go(to); return 1; }; start(await by()); ${READ}`],
  ["goes on with what was loaded", `const kept = new Map<string, { at: string }>([["a", { at: "a" }]]); const load = async (id: string) => { await null; return kept.get(id)!; }; const go = async (x: { at: string }) => { ${TURNS} x.at = "b"; }; const start = (x: { at: string }) => { void go(x); return 1; }; start(await load("a")); const key = await hash("t"); return key + kept.get("a")!.at;`],
  ["is given what is not waited for", `${S} const by = async () => "x"; const go = async () => { ${TURNS} shelf.at = "b"; }; const both = (_x: unknown, _y: string) => 1; both(go(), await by()); ${READ}`],
  ["is given a function that goes on", `${S} const by = async () => "x"; const go = async (to: string) => { ${TURNS} shelf.at = to; }; const each = (f: (to: string) => void, x: string) => { f(x); return 1; }; each((x) => void go(x), await by()); ${READ}`],
  ["gives it to a package", `${S} const by = async () => "x"; laterWith({}, { by: await by(), done: () => { shelf.at = "b"; } }); ${READ}`],
];
const PRE = (i: number) => `async function hash${i}(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].slice(0, 2).join("."); }
export const add${i} = mutation({ args: { id: v.id("docs") }, handler: async (_ctx: MutationCtx) => await hash${i}("a") });\n`;

describe.each<readonly [what: string, cases: ReadonlyArray<readonly [what: string, body: string, top?: string]>, isItem: boolean, more: string]>([
  ["is done with what it is given", DONE, false, ""],
  ["may go on", GOES_ON, true, ""],
  ["is done, where functions have names that no code writes", DONE, false, KEYED],
  ["may go on, where functions have names that no code writes", KEYED_ON, true, KEYED],
  ["may go on, in a helper that only hashes", HELPERS, true, ""],
  ["is over, as its arguments wait", ARGS, false, ""],
  ["may go on, though its arguments wait", ARGS_ON, true, ""],
  ["is found under a name", GENERIC, false, FILLS],
  ["may be one of the app's under a name", GENERIC_ON, true, FILLS],
])("a package's function before a hash %s", (which, cases, isItem, more) => {
  let a: Awaited<ReturnType<typeof app>>;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    const using = `import { anyOf, busOf, d, jobOf, later, laterWith, listOf, mark, sizeOf, stamp, type Job, type Type } from "desk"; import { linesOf, plain, send, type Layout, type Row } from "@acme/shared"; ${HEAD}`;
    a = await app(`races-packages-${which.replace(/\W+/g, "-")}`, `${using}const encoder = new TextEncoder();\n${more}${cases.map(([, body, top = ""], i) => `${PRE(i)}${top}\nexport const ask${i} = action({ args: { id: v.id("docs") }, handler: async (_ctx: ActionCtx): Promise<any> => { ${body} } });\n`.replace(/\bhash\(/g, `hash${i}(`).replaceAll("_I", `${i}`)).join("")}`, { ...DESK, ...PRINT });
    out = await compare(a, cases.map((_, i) => ({ fn: `ask${i}`, kind: "action" as const })), ["ana"]);
  });
  it.each(cases.map(([what], i) => [what, i] as const))("%s", (_, i) => {
    expect(out[`ask${i}`]!.original[0]).toHaveProperty("value");
    expect(out[`ask${i}`]!.converted).toEqual(out[`ask${i}`]!.original);
    const items = a.r.findings.filter((f) => f.severity === "manual" && (f.message.includes(`mutation add${i} `) || f.message.includes(`mutation more${i} `))).map((f) => f.message);
    expect(items).toEqual(isItem ? [expect.stringMatching(/is awaited \(b\.ts:\d+\) before .* is read, which /)] : []);
  });
});
