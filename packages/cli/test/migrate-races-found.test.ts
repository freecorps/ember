// A call beside a hash that becomes synchronous, whose function goes by another place than its name: what is not found may wait, and may do anything.
import { beforeAll, describe, expect, it } from "vitest";
import { app, compare, HEAD } from "./migrate-app.ts";
import { migrateFiles } from "./migrate-oracle.ts";

/** `mark` changes after its wait what `tag` reads after its hash. */
const B = `const shelf = { at: "a" }; type Shelf = { at: string }; type Mark = (s: Shelf) => Promise<string>; const mark: Mark = async (s) => { await turn(); await turn(); await turn(); await turn(); s.at = "b"; return ""; }; const calm: Mark = async (s) => { await turn(); return s.at.slice(9); }; const k = "mark" as string;
const tag = async () => { const key = await hash("t"); return key + shelf.at; }; `;
const P = (x: string, pre = "") => `${B} ${pre} return (await Promise.all([tag(), ${x}]))[0];`;
const OPS = `const OPS: Record<string, Mark> = { mark, calm };`;
/** How `mark` is called beside `tag`, or started before it. */
const CALLED: ReadonlyArray<readonly [what: string, body: string]> = [
  ["record", P(`OPS[k]!(shelf)`, OPS)],
  ["record, by name", P(`OPS.mark!(shelf)`, OPS)],
  ["record as const", P(`OPS.mark(shelf)`, `const OPS = { mark, calm };`)],
  ["options", `${B} const run = async (o: { mark: Mark }) => (await Promise.all([tag(), o.mark(shelf)]))[0]; return await run({ mark });`],
  ["options taken out", `${B} const run = async ({ mark: go }: { mark: Mark }) => (await Promise.all([tag(), go(shelf)]))[0]; return await run({ mark });`],
  ["factory member", P(`make().mark(shelf)`, `const make = () => ({ mark });`)],
  ["factory member named", P(`own.mark(shelf)`, `const make = () => ({ mark }); const own = make();`)],
  ["factory that closes over it", P(`own.go()`, `const make = (s: Shelf) => ({ go: async () => { await turn(); s.at = "b"; return ""; } }); const own = make(shelf);`)],
  ["tag in options", `${B} const run = async (o: { tag: () => Promise<string>; mark: Mark }) => (await Promise.all([o.tag(), o.mark(shelf)]))[0]; return await run({ tag, mark });`],
  ["tag in options, mark by name", `${B} const run = async (o: { tag: () => Promise<string> }) => (await Promise.all([o.tag(), mark(shelf)]))[0]; return await run({ tag });`],
  ["tag out of a record", `${B} const T: Record<string, () => Promise<string>> = { tag }; return (await Promise.all([T[k.replace("mark", "tag")]!(), mark(shelf)]))[0];`],
  ["list", P(`LIST[k.length - 4]!(shelf)`, `const LIST: Mark[] = [mark, calm];`)],
  ["map", P(`MAP.get(k)!(shelf)`, `const MAP = new Map<string, Mark>([["mark", mark], ["calm", calm]]);`)],
  ["condition", P(`(k === "mark" ? mark : calm)(shelf)`)],
  ["condition named", P(`go(shelf)`, `const go = k === "mark" ? mark : calm;`)],
  ["named out of a record", P(`go(shelf)`, `${OPS} const go = OPS[k]!;`)],
  ["taken out of a record", P(`go(shelf)`, `const OPS = { mark, calm }; const { mark: go } = OPS;`)],
  ["let", P(`go(shelf)`, `let go = calm; if (k === "mark") go = mark;`)],
  ["callback by name", P(`...[shelf].map(mark)`)],
  ["callback out of a record", P(`...[shelf].map(OPS[k]!)`, OPS)],
  ["callback out of a record, in a list", P(`Promise.all([shelf].map(OPS.mark!))`, OPS)],
  ["class method", P(`desk.mark(shelf)`, `class Desk { async mark(s: Shelf) { await turn(); s.at = "b"; return ""; } } const desk = new Desk();`)],
  ["class method, own field", `class Desk { at = "a"; async mark() { await turn(); this.at = "b"; return ""; } } const desk = new Desk(); const tag = async () => { const key = await hash("t"); return key + desk.at; }; return (await Promise.all([tag(), desk.mark()]))[0];`],
  ["constructor", P(`new Job(shelf).done`, `class Job { done: Promise<string>; constructor(s: Shelf) { this.done = mark(s); } }`)],
  ["getter", P(`o.go`, `const o = { get go() { return mark(shelf); } };`)],
  ["call", P(`mark.call(undefined, shelf)`)],
  ["call, of one that starts something", `${B} const starts = (at: string) => { void (async () => { await turn(); shelf.at = at; })(); return at; }; starts.call(null, "b"); return await tag();`],
  ["call after the hash, of one that changes", `${B} const sets = (at: string) => { shelf.at = at; return at; }; const looks = async () => { await turn(); await turn(); await turn(); return shelf.at; }; const mine = async () => { const key = await hash("t"); sets.call(null, "b"); return key; }; return await Promise.all([mine(), looks()]);`],
  ["apply after the hash, of one that reads", `${B} const says = (at: string) => at + shelf.at; const mine = async () => { const key = await hash("t"); return key + says.apply(null, ["b"]); }; return (await Promise.all([mine(), mark(shelf)]))[0];`],
  ["call, of one that starts something with its `this`", `${B} const starts = function (this: Shelf, at: string) { void (async () => { await turn(); this.at = at; })(); return at; }; starts.call(shelf, "b"); return await tag();`],
  ["call, of one that is async", `${B} const starts = async (at: string) => { await turn(); shelf.at = at; }; void starts.call(null, "b"); return await tag();`],
  ["call after the hash, of one that changes its `this`", `${B} const sets = function (this: Shelf, at: string) { this.at = at; return at; }; const looks = async () => { await turn(); await turn(); await turn(); return shelf.at; }; const mine = async () => { const key = await hash("t"); sets.call(shelf, "b"); return key; }; return await Promise.all([mine(), looks()]);`],
  ["call after the hash, of one that changes a row", `${B} const sets = (s: Shelf) => { s.at = "b"; return 1; }; const looks = async () => { await turn(); await turn(); await turn(); return shelf.at; }; const mine = async () => { const key = await hash("t"); sets.call(null, shelf); return key; }; return await Promise.all([mine(), looks()]);`],
  ["apply after the hash, of one that changes a row", `${B} const sets = (s: Shelf) => { s.at = "b"; return 1; }; const all: [Shelf] = [shelf]; const looks = async () => { await turn(); await turn(); await turn(); return shelf.at; }; const mine = async () => { const key = await hash("t"); sets.apply(null, all); return key; }; return await Promise.all([mine(), looks()]);`],
  ["call, given a row that is kept", `${B} const kept: Shelf[] = []; const keeps = (s: Shelf) => { kept.push(s); return 1; }; keeps.call(null, shelf); void (async () => { await turn(); for (const s of kept) s.at = "b"; })(); return await tag();`],
  ["call, of one that keeps its `this`", `${B} const kept: Shelf[] = []; const keeps = function (this: Shelf) { kept.push(this); return 1; }; keeps.call(shelf); void (async () => { await turn(); for (const s of kept) s.at = "b"; })(); return await tag();`],
  ["apply, given a row that is kept", `${B} const kept: Shelf[] = []; const all: [Shelf] = [shelf]; const keeps = (s: Shelf) => { kept.push(s); return 1; }; keeps.apply(null, all); void (async () => { await turn(); for (const s of kept) s.at = "b"; })(); return await tag();`],
  ["call, given a function", `${B} const runs = (f: () => void) => { f(); return 1; }; runs.call(null, () => { void mark(shelf); }); return await tag();`],
  ["call, of one with a default", `${B} const starts = async (n: number, s = shelf) => { for (let i = 0; i < n; i++) await turn(); s.at = "b"; }; void starts.call(null, 2); return await tag();`],
  ["call, of one with a default that is changed at once", `${B} const sets = (at: string, s = shelf) => { s.at = at; return at; }; const looks = async () => { await turn(); await turn(); await turn(); return shelf.at; }; const mine = async () => { const key = await hash("t"); sets.call(null, "b"); return key; }; return await Promise.all([mine(), looks()]);`],
  ["call, of one with a default that starts something", `${B} const go = () => { void mark(shelf); return 1; }; const one = (n = go()) => n; one.call(null); return await tag();`],
  ["call, of one with a default in a pattern", `${B} const sets = ({ length: n, s = shelf }: { length: number; s?: Shelf }) => { s.at = "b" + n; return n; }; const looks = async () => { await turn(); await turn(); await turn(); return shelf.at; }; const mine = async () => { const key = await hash("t"); sets.call(null, "b"); return key; }; return await Promise.all([mine(), looks()]);`],
  ["apply, of one with a default", `${B} const sets = (at: string, s = shelf) => { s.at = at; return at; }; const looks = async () => { await turn(); await turn(); await turn(); return shelf.at; }; const mine = async () => { const key = await hash("t"); sets.apply(null, ["b"]); return key; }; return await Promise.all([mine(), looks()]);`],
  ["call, of one that gives the object, which is changed", `${B} const own = (_n: number) => shelf; void (async () => { await turn(); own.call(null, 1).at = "b"; })(); return await tag();`],
  ["call, of one that is async by a type that does not say it", `${B} const starts: (n: number) => void = async (n) => { for (let i = 0; i < n; i++) await turn(); shelf.at = "b"; }; starts.call(null, 2); return await tag();`],
  ["call, of one that throws the object", `${B} const fails = (n: number) => { if (n) throw shelf; return n; }; void (async () => { await turn(); try { fails.call(null, 1); } catch (e) { (e as Shelf).at = "b"; } })(); return await tag();`],
  ["call, of one that calls another, which throws the object", `${B} const fails = (n: number): number => { if (n) throw shelf; return n; }; const asks = (n: number) => fails(n); void (async () => { await turn(); try { asks.call(null, 1); } catch (e) { (e as Shelf).at = "b"; } })(); return await tag();`],
  ["call after the hash, of one that goes over a generator of the app", `${B} const steps = (function* () { shelf.at = "b"; yield 1; })(); const sets = (n: number) => { for (const x of steps) n += x; return n; }; const looks = async () => { await turn(); await turn(); await turn(); return shelf.at; }; const mine = async () => { const key = await hash("t"); sets.call(null, 1); return key; }; return await Promise.all([mine(), looks()]);`],
  ["call after the hash, of one that spreads a generator of the app", `${B} const steps = (function* () { shelf.at = "b"; yield 1; })(); const sets = (n: number) => { n += Math.max(...steps); return n; }; const looks = async () => { await turn(); await turn(); await turn(); return shelf.at; }; const mine = async () => { const key = await hash("t"); sets.call(null, 1); return key; }; return await Promise.all([mine(), looks()]);`],
  ["call after the hash, of one that takes one out of a generator of the app", `${B} const steps = (function* () { shelf.at = "b"; yield 1; })(); const sets = (n: number) => { const [x] = steps; n += x ?? 0; return n; }; const looks = async () => { await turn(); await turn(); await turn(); return shelf.at; }; const mine = async () => { const key = await hash("t"); sets.call(null, 1); return key; }; return await Promise.all([mine(), looks()]);`],
  ["apply, given a list by its name", `${B} const all: [Shelf] = [shelf]; const starts = (s: Shelf) => { mark(s); return 1; }; starts.apply(null, all); return await tag();`],
  ["call, given a row", `${B} const starts = (s: Shelf) => { mark(s); return 1; }; starts.call(null, shelf); return await tag();`],
  ["bind", P(`go()`, `const go = mark.bind(undefined, shelf);`)],
  ["below", P(`other()`, `${OPS} const other = async () => await OPS[k]!(shelf);`)],
  ["below, returned", P(`other()`, `${OPS} const other = () => OPS[k]!(shelf);`)],
  ["given to a helper", P(`each(OPS[k]!)`, `${OPS} const each = async (f: Mark) => await f(shelf);`)],
  ["given to a helper by name", P(`each(mark)`, `const each = async (f: Mark) => await f(shelf);`)],
  ["given to a helper in options", P(`each({ f: mark })`, `const each = async (o: { f: Mark }) => await o.f(shelf);`)],
  ["given in options out of a record", P(`each({ f: OPS[k]! })`, `${OPS} const each = async (o: { f: Mark }) => await o.f(shelf);`)],
  ["started before", `${B} ${OPS} const p = OPS[k]!(shelf); const r = await tag(); await p; return r;`],
  ["void before", `${B} ${OPS} void OPS[k]!(shelf); const r = await tag(); await turn(); return r;`],
  ["alone before", `${B} ${OPS} OPS[k]!(shelf); return await tag();`],
  ["pushed before", `${B} const jobs: Promise<string>[] = []; jobs.push(mark(shelf)); const r = await tag(); await Promise.all(jobs); return r;`],
  ["kept in a Map before", `${B} const jobs = new Map<string, Promise<string>>(); jobs.set("a", mark(shelf)); const r = await tag(); await Promise.all(jobs.values()); return r;`],
  ["in an object before", `${B} const jobs = { a: mark(shelf) }; const r = await tag(); await jobs.a; return r;`],
  ["any before", `${B} const go: any = mark; const p = go(shelf); const r = await tag(); await p; return r;`],
  ["any beside", P(`go(shelf)`, `const go: any = mark;`)],
  ["mapped before", `${B} ${OPS} const p = [shelf].map(OPS.mark!); const r = await tag(); await Promise.all(p); return r;`],
  ["started by a function that gives nothing", `${B} const kick = (s: Shelf): void => { void mark(s); }; kick(shelf); return await tag();`],
  ["the same, beside", P(`kick(shelf)`, `const kick = (s: Shelf): string => { void mark(s); return ""; };`)],
  ["the same, in a loop of the language", `${B} [shelf].forEach((s) => { void mark(s); }); return await tag();`],
  ["the same, by name", `${B} ${OPS} [shelf].forEach(OPS.mark!); return await tag();`],
  ["a constructor before", `${B} class Job { constructor(s: Shelf) { void mark(s); } } new Job(shelf); return await tag();`],
  ["a getter before", `${B} const o = { get go() { return mark(shelf); } }; const p = o.go; const r = await tag(); await p; return r;`],
  ["an object with one", `${B} const start = (s: Shelf) => ({ done: mark(s) }); const p = start(shelf); const r = await tag(); await p.done; return r;`],
  ["a call that is not found after the hash", `${B} const LATE = new Map<string, () => string>([["mark", () => shelf.at]]); const tag2 = async () => { const key = await hash("t"); return key + LATE.get(k)!(); }; return (await Promise.all([tag2(), mark(shelf)]))[0];`],
  ["runs of one that calls what is not found", `${B} let n = 0; const ADD = new Map<string, () => number>([["mark", () => n++]]); const one = async (t: string, i: number) => { for (let j = 0; j < i * 3; j++) await turn(); ADD.get(k)!(); const key = await hash(t); return key + n; }; return await Promise.all(["a", "b", "c"].map(one));`],
  ["then", P(`turn().then(() => { shelf.at = "b"; })`)],
  ["then by name", P(`turn().then(late)`, `const late = () => { shelf.at = "b"; };`)],
  ["then out of a record", P(`turn().then(L[k]!)`, `const L: Record<string, () => void> = { mark: () => { shelf.at = "b"; } };`)],
  ["tag pushed", `${B} const jobs: Promise<string>[] = []; jobs.push(tag()); await mark(shelf); return (await Promise.all(jobs))[0];`],
  ["tag in an object", `${B} const jobs = { a: tag() }; await mark(shelf); return await jobs.a;`],
  ["tag in a loop, pushed", `${B} const jobs: Promise<string>[] = []; for (const s of [shelf, shelf]) { jobs.push(tag()); jobs.push(mark(s)); } return (await Promise.all(jobs))[0];`],
  ["wrapped", P(`lazy(shelf)`, `const wrap = (f: Mark): Mark => async (s) => await f(s); const lazy = wrap(mark);`)],
  ["curried", P(`go("x")(shelf)`, `const go = (_: string): Mark => mark;`)],
  ["generator", P(`(async () => { for await (const x of gen()) void x; return ""; })()`, `async function* gen() { await turn(); shelf.at = "b"; yield 1; }`)],
];
/** How the shelf comes to either, and how the function with the hash is called. */
const REACHED: ReadonlyArray<readonly [what: string, body: string]> = [
  ["it in a Map", P(`mark(all.get("a")!)`, `const all = new Map([["a", shelf]]);`)],
  ["it in a list", P(`mark(all[0]!)`, `const all = [shelf];`)],
  ["it in an object", P(`mark(all.a)`, `const all = { a: shelf };`)],
  ["it by a function", P(`mark(shelfOf())`, `const shelfOf = () => shelf;`)],
  ["it by a function not found", P(`mark(AT.get("a")!())`, `const AT = new Map([["a", () => shelf]]);`)],
  ["it found in a list", P(`mark(all.find((s) => s.at === "a")!)`, `const all = [shelf];`)],
  ["it in a loop", P(`(async () => { for (const s of all) await mark(s); return ""; })()`, `const all = [shelf];`)],
  ["it by another name", P(`mark(same)`, `const same = shelf;`)],
  ["it put in a list later", P(`mark(all[0]!)`, `const all: Shelf[] = []; all.push(shelf);`)],
  ["it put in a Map later", P(`mark(all.get("a")!)`, `const all = new Map<string, Shelf>(); all.set("a", shelf);`)],
  ["it put in a list later, items", P(`...all.map(mark)`, `const all: Shelf[] = []; all.push(shelf);`)],
  ["it held by a class", P(`desk.mark()`, `class Desk { s: Shelf; constructor(s: Shelf) { this.s = s; } async mark() { await turn(); await turn(); await turn(); this.s.at = "b"; return ""; } } const desk = new Desk(shelf);`)],
  ["it in options, method not found", P(`BY.get("a")!.go(shelf)`, `const BY = new Map([["a", { go: mark }]]);`)],
  ["object of a Map that has it", P(`BY.get("a")!.go()`, `const make = (s: Shelf) => ({ go: async () => { await turn(); await turn(); await turn(); s.at = "b"; return ""; } }); const BY = new Map([["a", make(shelf)]]);`)],
  ["read by another name after", `${B} const same = shelf; const tag2 = async () => { const key = await hash("t"); return key + same.at; }; return (await Promise.all([tag2(), mark(shelf)]))[0];`],
  ["read out of a Map after", `${B} const all = new Map([["a", shelf]]); const tag2 = async () => { const key = await hash("t"); return key + all.get("a")!.at; }; return (await Promise.all([tag2(), mark(shelf)]))[0];`],
  ["read by a function after", `${B} const at = () => shelf.at; const tag2 = async () => { const key = await hash("t"); return key + at(); }; return (await Promise.all([tag2(), mark(shelf)]))[0];`],
  ["read as text after", `${B} const tag2 = async () => { const key = await hash("t"); return key + JSON.stringify(shelf); }; return (await Promise.all([tag2(), mark(shelf)]))[0];`],
  ["read by a getter after", `${B} const o = { get at() { return shelf.at; } }; const tag2 = async () => { const key = await hash("t"); return key + o.at; }; return (await Promise.all([tag2(), mark(shelf)]))[0];`],
  ["read in a pattern after", `${B} const tag2 = async () => { const key = await hash("t"); const { at } = shelf; return key + at; }; return (await Promise.all([tag2(), mark(shelf)]))[0];`],
  ["a part given in a part", `${B} const put = async (i: { box: Shelf }) => { await turn(); await turn(); await turn(); BY.get("a")!(i.box); return ""; }; const BY = new Map([["a", (s: Shelf) => { s.at = "b"; }]]); return (await Promise.all([tag(), put({ box: shelf })]))[0];`],
  ["a method of a part, not found", `${B} class Box { s: Shelf; constructor(s: Shelf) { this.s = s; } set(at: string) { this.s.at = at; } } const put = async (i: { box: any }) => { await turn(); await turn(); await turn(); i.box.set("b"); return ""; }; return (await Promise.all([tag(), put({ box: new Box(shelf) })]))[0];`],
  ["the hash in a helper that gets the object", `${B} const tag2 = async (s: Shelf) => { const key = await hash("t"); return key + s.at; }; const T2: Record<string, typeof tag2> = { mark: tag2 }; return (await Promise.all([T2[k]!(shelf), mark(shelf)]))[0];`],
  ["the hash in a helper out of a Map", `${B} const tag2 = async (s: Shelf) => { const key = await hash("t"); return key + s.at; }; const T2 = new Map([["mark", tag2]]); return (await Promise.all([T2.get(k)!(shelf), mark(shelf)]))[0];`],
  ["the hash in a helper out of a Map, before", `${B} const tag2 = async (s: Shelf) => { const key = await hash("t"); return key + s.at; }; const T2 = new Map([["mark", tag2]]); const p = mark(shelf); const r = await T2.get(k)!(shelf); await p; return r;`],
  ["the hash in a class", `${B} class Tag { async tag() { const key = await hash("t"); return key + shelf.at; } } return (await Promise.all([new Tag().tag(), mark(shelf)]))[0];`],
  ["the hash in a class out of a Map", `${B} class Tag { async tag() { const key = await hash("t"); return key + shelf.at; } } const T2 = new Map([["a", new Tag()]]); return (await Promise.all([T2.get("a")!.tag(), mark(shelf)]))[0];`],
  ["the hash by call", `${B} return (await Promise.all([tag.call(undefined), mark(shelf)]))[0];`],
  ["the hash by any", `${B} const t: any = tag; return (await Promise.all([t(), mark(shelf)]))[0];`],
  ["the hash by a list of functions", `${B} return (await Promise.all([tag, () => mark(shelf)].map((f) => f())))[0];`],
  ["the hash given to a list helper", `${B} const all = async (fs: Array<() => Promise<string>>) => await Promise.all(fs.map((f) => f())); return (await all([tag, () => mark(shelf)]))[0];`],
  ["the hash given to a list helper by a loop", `${B} const all = async (fs: Array<() => Promise<string>>) => { const ps: Promise<string>[] = []; for (const f of fs) ps.push(f()); return await Promise.all(ps); }; return (await all([tag, () => mark(shelf)]))[0];`],
  ["the hash in a list of an object, by a function", `${B} const T2 = { tags: [tag] }; const at = (i: number) => T2.tags[i]; return (await Promise.all([at(0)!(), mark(shelf)]))[0];`],
  ["the hash in a loop of functions out of a Map", `${B} const T2 = new Map([["a", tag], ["b", () => mark(shelf)]]); return (await Promise.all([...T2.values()].map((f) => f())))[0];`],
  ["the hash in a list of functions, in options", `${B} const both = async (o: { fs: Array<() => Promise<string>> }) => await Promise.all(o.fs.map((f) => f())); return (await both({ fs: [tag, () => mark(shelf)] }))[0];`],
  ["the hash in a list, spread", `${B} const tag2 = async () => { const [key] = await Promise.all(["t"].map((t) => hash(t))); return key + shelf.at; }; return (await Promise.all([tag2(), mark(shelf)]))[0];`],
  ["the hash returned by a helper", `${B} const early = () => hash("t"); const tag2 = async () => { const key = await early(); return key + shelf.at; }; return (await Promise.all([tag2(), mark(shelf)]))[0];`],
  ["the hash in a condition", `${B} const tag2 = async () => { const key = k === "mark" ? await hash("t") : ""; return key + shelf.at; }; return (await Promise.all([tag2(), mark(shelf)]))[0];`],
  // (Of a run that is over, or whose own call is asked: what another call beside it has of it by another way than a helper.)
  ["its own, handed out of it", `const kept: { go?: () => Promise<string> } = {}; const say = async (f: () => Promise<string>) => await f(); const run = async () => { const s = { at: "a" }; kept.go = async () => { await turn(); s.at = "b"; return ""; }; return await say(async () => { const key = await hash("t"); return key + s.at; }); }; const other = async () => await kept.go!(); return (await Promise.all([run(), other()]))[0];`],
  ["its own, handed out in a list", `const all: Array<() => Promise<string>> = []; const say = async (f: () => Promise<string>) => await f(); const run = async () => { const s = { at: "a" }; all.push(async () => { await turn(); s.at = "b"; return ""; }); return await say(async () => { const key = await hash("t"); return key + s.at; }); }; const other = async () => (await Promise.all(all.map((f) => f()))).join(); return (await Promise.all([run(), other()]))[0];`],
  ["its own, by a helper that another call has too", `const both = async (f: () => Promise<string>, g: () => Promise<string>) => (await Promise.all([f(), g()]))[0]; const run = async (by: string) => { const s = { at: by }; return await both(async () => { const key = await hash("t"); return key + s.at; }, async () => { await turn(); s.at = "b"; return ""; }); }; return await Promise.all([run("a"), run("c")]);`],
  ["of a factory, by both of its members", `const make = () => { const s = { at: "a" }; return { tag: async () => { const key = await hash("t"); return key + s.at; }, mark: async () => { await turn(); s.at = "b"; return ""; } }; }; const own = make(); return (await Promise.all([own.tag(), own.mark()]))[0];`],
  // (Of what the app writes, by a type.)
  ["a member of what a Map has, by its type", `interface Counter { add(x: string): void; total(): string } const at: Record<string, string[]> = {}; const counterOf = (kind: string): Counter => { switch (kind) { case "late": return { add: (x) => { void (async () => { await turn(); shelf.at = x; })(); }, total: () => "" }; default: { const all: string[] = []; return { add: (x) => { all.push(x); }, total: () => all.join() }; } } }; ${B} const counters = new Map<string, Counter>(); counters.set("a", counterOf("late")); counters.get("a")!.add("b"); void at; return await tag();`],
  ["the same, of a class", `${B} abstract class Counter { abstract add(x: string): void; } class Late extends Counter { add(x: string) { void (async () => { await turn(); shelf.at = x; })(); } } const counters = new Map<string, Counter>([["a", new Late()]]); counters.get("a")!.add("b"); return await tag();`],
  ["the same, what it counts", `interface Counter { add(x: string): Promise<void>; total(): string } const counterOf = (): Counter => { const all: string[] = []; return { add: async (x) => { await turn(); all.push(x); }, total: () => all.join() }; }; const counters = new Map<string, Counter>([["a", counterOf()]]); const sum = async () => { const key = await hash("t"); return key + counters.get("a")!.total(); }; return (await Promise.all([sum(), counters.get("a")!.add("b")]))[0];`],
  ["the same, by names that are worked out", `interface Desk { mark: Mark; calm: Mark } ${B} const all = Object.fromEntries([mark, calm].map((f, i) => [["mark", "calm"][i]!, f] as const)) as unknown as Desk; const desks = new Map<string, Desk>([["a", all], ["b", { mark: calm, calm }]]); return (await Promise.all([tag(), desks.get("a")!.mark(shelf)]))[0];`],
  ["the same, by the name of any", `${B} const all: any = {}; all["mark"] = mark; const go = (o: any) => o; return (await Promise.all([tag(), go(all).mark(shelf)]))[0];`],
  ["one of the language that is called by another, and changes", `const names = ["a"]; const mine = async () => { const key = await hash("t"); return key + names.join(); }; const add = async () => { await turn(); Array.prototype.push.call(names, "b"); return ""; }; return (await Promise.all([mine(), add()]))[0];`],
  ["one of the language that is called by another, with a function", `${B} Array.prototype.forEach.call([shelf], (s: Shelf) => { void mark(s); }); return await tag();`],
  ["what a package gave, of a function", `${B} const go = keep(mark); const r = tag(); go(shelf); return await r;`],
];
/** None of these shares anything that changes. */
const NONE: ReadonlyArray<readonly [what: string, body: string]> = [
  ["all of a record that only read", P(`ONLY[k]!(shelf)`, `const ONLY: Record<string, Mark> = { mark: calm, calm };`)],
  ["a function that is not found, beside texts", `${B} const all = new Map<string, Mark>([["mark", calm]]); const name = "n"; const tag2 = async () => { const key = await hash("t"); return key + name + k; }; return (await Promise.all([tag2(), all.get(k)!(shelf)]))[0];`],
  ["functions of a list that share nothing", `const all = async (fs: Array<() => Promise<string>>) => await Promise.all(fs.map((f) => f())); return await all([async () => await hash("t"), async () => { await turn(); return "b"; }]);`],
  ["one that is not found, and waited for before", `${B} const all = new Map([["mark", mark]]); await all.get(k)!(shelf); return await tag();`],
  ["one of the language, given a function by its name", `${B} const up = (s: string) => s.toUpperCase(); const names = ["a"].map(up); const key = await hash("t"); return [key, shelf.at, names];`],
  ["its own, by a helper that others call beside it", `const each = async (f: () => Promise<string>) => await f(); const run = async (by: string) => { const s = { at: by }; const key = await each(async () => { const key = await hash("t"); return key + s.at; }); await each(async () => { await turn(); s.at = "b"; return ""; }); return key + s.at; }; return await Promise.all([run("a"), run("c")]);`],
  ["one of the language, called by another", `const KINDS = { a: 1 }; const isKind = (name: string) => Object.prototype.hasOwnProperty.call(KINDS, name); const names = ["a"]; if (!isKind("a")) names.push("b"); const rest = Array.prototype.slice.call(names, 1); const key = await hash("t"); return [key, names, rest];`],
  ["a member of what a Map has, which only counts", `interface Counter { add(x: string): void; total(): string } const counterOf = (kind: string): Counter => { switch (kind) { case "last": { let at = ""; return { add: (x) => { at = x; }, total: () => at }; } default: { const all: string[] = []; return { add: (x) => { all.push(x); }, total: () => all.join() }; } } }; const desk = { counters: new Map<string, Counter>([["a", counterOf("last")]]) }; const plan = (x: string) => { desk.counters.get("a")!.add(x); return x; }; const s = { at: "a" }; plan("b"); const key = await hash("t"); return [key, s.at, desk.counters.get("a")!.total()];`],
  ["what a package's class does first", `class ShelfError extends ConvexError<string> { constructor(what: string) { super(what); } } const s = { at: "a" }; const e = new ShelfError("x"); const key = await hash("t"); return [key, s.at, e.name.length > 0];`],
  ["a function that is over, by `call`", `${B} const label = (n: number) => "loan " + n; const said = label.call(null, 1); const key = await hash("t"); return key + shelf.at + said;`],
  ["a function that is over, by `apply`", `${B} function label(n: number, by: string) { return by + n; } const said = label.apply(undefined, [1, "a"]); const key = await hash("t"); return key + shelf.at + said;`],
  ["a function that is over, by `call`, beside it", `${B} const label = (n: number) => { shelf.at = "c" + n; return n; }; const [key, n] = await Promise.all([tag(), label.call(null, 1)]); return [key, n];`],
  ["a function that is over, by `call`, which calls the language's own", `${B} const label = (by: string) => by.trim() + Math.max(1, by.length); const said = label.call(null, "a "); const key = await hash("t"); return key + shelf.at + said;`],
  ["what is bound", `const s = { at: "a" }; const o = new Proxy({ size: () => 1 }, { get: (on, k) => { const value: any = Reflect.get(on, k); return typeof value === "function" ? value.bind(on) : value; } }); const n = o.size(); const key = await hash("t"); return [key, s.at, n];`],
  ["what a package gave, called", `const s = { at: "a" }; const say = keep((x: string) => x); const n = say("b"); const key = await hash("t"); return [key, s.at, n];`],
];
const PRE = (i: number) => `async function hash${i}(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].slice(0, 2).join("."); }
export const add${i} = mutation({ args: { id: v.id("docs") }, handler: async (_ctx: MutationCtx) => await hash${i}("a") });\n`;

describe.each([["called", CALLED, true], ["reached", REACHED, true], ["shared", NONE, false]] as const)("a race with what is not found by its name: %s", (name, cases, isItem) => {
  let a: Awaited<ReturnType<typeof app>>;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    a = await app(`races-found-${name}`, `${HEAD.replace("{ secured }", "{ keep, secured }").replace("{ v }", "{ ConvexError, v }")}const encoder = new TextEncoder();\nconst turn = () => Promise.resolve();\n${cases.map(([, body], i) => `${PRE(i)}export const ask${i} = action({ args: { id: v.id("docs") }, handler: async (_ctx: ActionCtx): Promise<any> => { ${body.replace(/\bhash\(/g, `hash${i}(`)} } });\n`).join("")}`);
    out = await compare(a, cases.map((_, i) => ({ fn: `ask${i}`, kind: "action" as const })), ["ana"]);
  });
  it.each(cases.map(([what], i) => [what, i] as const))("%s", (_, i) => {
    expect(out[`ask${i}`]!.original[0]).toHaveProperty("value");
    expect(out[`ask${i}`]!.converted).toEqual(out[`ask${i}`]!.original);
    const items = a.r.findings.filter((f) => f.severity === "manual" && f.message.includes(`mutation add${i} `)).map((f) => f.message);
    expect(items).toEqual(isItem ? [expect.stringMatching(/is awaited \(b\.ts:\d+\) before .* is (read|changed), which /)] : []);
  });
});

const LABELS = `async function labelsOf(ctx: { runQuery: QueryCtx["runQuery"] }, ids: string[]): Promise<Map<string, string>> { const rows: any[] = await ctx.runQuery(api.a.list, { ids }); return new Map(rows.map((r) => [r.id, r.label])); }`;
/** (Convex's and the package's are not there, as in an app that has no types of them.) */
const THEIRS: ReadonlyArray<readonly [what: string, isItem: boolean, pre: string, body: string]> = [
  ["a query that a record has", false, `type Source = { query: any; name: string }; const pagesOf = async (all: Source[], o: any) => { const out = []; for (const source of all) out.push(source.query.paginate(o)); return out; };`, `const p = pagesOf(a.all, a.o); void p;`],
  ["one that the app writes itself", true, `type Source = { query: any; name: string }; const mine = (s: { at: string }): Source => ({ name: "m", query: { paginate: async () => { await null; s.at = "b"; } } }); const pagesOf = async (all: Source[], o: any) => { const out = []; for (const source of all) out.push(source.query.paginate(o)); return out; };`, `const p = pagesOf([...a.all, mine(s)], a.o); void p;`],
  ["a part of a ctx that a class keeps", false, `${LABELS}\nclass Desk { constructor(private readonly ctx: { runQuery: QueryCtx["runQuery"] }) {} async label() { return (await labelsOf(this.ctx, ["a"])).get("a"); } }`, `const l = new Desk(ctx).label(); void l;`],
  ["one that the app writes itself, the same", true, `${LABELS}\nclass Desk { constructor(private readonly ctx: { runQuery: any }) {} async label() { return (await labelsOf(this.ctx, ["a"])).get("a"); } }`, `const l = new Desk({ runQuery: async () => { await null; s.at = "b"; return []; } }).label(); void l;`],
  ["what a package gives, called", false, ``, `const make = createClient({ key: "a" }); void [make("small"), createClient({ key: "b" })("large"), provider("large")];`],
  ["what a package gives, that has a function", true, ``, `const make = createClient({ key: "a", done: () => { s.at = "b"; } }); void make("small");`],
  ["a class of a package", false, `class ShelfError extends ConvexError<string> { constructor(x: string) { super(x); } }`, `void new ShelfError("x");`],
  ["an interface whose functions are not found", true, `type Rule = { check(x: unknown): Promise<boolean> }; declare const all: Record<string, Rule>;`, `const p = all[a.kind]!.check(1); void p;`],
];
it.each(THEIRS)("what Convex or a package has does only what it is given: %s", (_, isItem, pre, body) => {
  const { findings } = migrateFiles({
    "a.ts": `import { ConvexError } from "convex/values"; import { createClient, provider } from "acme-client";
import { action, mutation, type ActionCtx, type QueryCtx } from "./_generated/server"; import { api } from "./_generated/api";
const encoder = new TextEncoder();
async function hash(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].join("."); }
export const add = mutation({ args: {}, handler: async () => await hash("a") });
${pre}
export const ask = action({ args: {}, handler: async (ctx: ActionCtx, a: any) => { const s = { at: "a" }; ${body} const key = await hash("t"); return key + s.at; } });`,
  });
  expect(findings.filter((f) => f.severity === "manual" && f.message.startsWith("mutation add ")).map((f) => f.message)).toEqual(isItem ? [expect.stringContaining("before `s.at`")] : []);
});
