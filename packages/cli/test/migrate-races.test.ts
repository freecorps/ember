// What an action does after it awaits a hash that became synchronous, beside a call that changes what it reads there (#696).
import { beforeAll, describe, expect, it } from "vitest";
import { app, compare, HEAD } from "./migrate-app.ts";

const S = `const shelf = { at: "a" };`;
const M = `const moves = async () => { await turn(); shelf.at = "b"; return ""; };`;
const L = `const looks = async () => { const key = await hash("x"); return key + shelf.at; };`;
const T = `const titles = ["x", "y", "z"]; let n = 0;`;
/** Runs that come to the hash one by one, each with a row that `load` gives it; each puts what it did in one list. */
const KEPT = `${T} const kept = new Map<string, { at: string; parts: string[] }>(); const log: string[] = []; const mark = (x: { row: { at: string } }) => { x.row.at += "!"; };`;
const ROWS = (load: string) => `return await Promise.all(titles.map(async (t, i) => { for (let k = 0; k < i * 3; k++) await turn(); const row = await ${load}(t); const parts = row.parts.map((p) => p + row.at.length); mark({ row }); const key = await hash(t); log.push(t); return key + row.at + parts.length + (log.length > 0); }));`;
/** A helper that is given parts of what the runs only read, in one object, and changes a part that this call does not give. */
const ORG = `type Org = { who: string; may: ReadonlySet<string> }; type Input = { row: string; actor: { kind: "member"; who: string; may: ReadonlySet<string> }; note?: string; cache?: Map<string, string> };
const org: Org = { who: "ana", may: new Set(["lend"]) }; const orgOf = async (_: string): Promise<Org> => { await turn(); return { who: "ana", may: new Set(["lend"]) }; }; const log: string[] = [];
const kept = (input: Input) => { input.cache?.set(input.row, input.actor.who); return input.actor.may.has("lend"); };
const check = async (input: Input) => { await turn(); const ok = kept(input); return ok ? input.actor.who : "no"; };
const begin = async (org: Org, t: string) => { const gate = t === "none" ? undefined : await check({ row: t, actor: { kind: "member", who: org.who, may: org.may }, note: t }); const key = await hash(t); log.push(t); return [key, org.who, gate, log.length > 0]; };`;
/** How a function changes one part, `box`, of the object that it is given. `isAll`: by a use that may change any of it. */
const PARTS: ReadonlyArray<readonly [what: string, put: string, isAll?: true]> = [
  ["by its name", `const put = (i: In) => { i.box.at = "b"; };`],
  ["in brackets", `const put = (i: In) => { i["box"].at = "b"; };`],
  ["taken out of it", `const put = (i: In) => { const { box } = i; box.at = "b"; };`],
  ["taken out where it is given", `const put = ({ box }: In) => { box.at = "b"; };`],
  ["by another name", `const put = (i: In) => { const b = i.box; b.at = "b"; };`],
  ["of another name of it", `const put = (i: In) => { const j = i; j.box.at = "b"; };`],
  ["by a function of the language", `const put = (i: In) => { Object.assign(i.box, { at: "b" }); };`],
  ["in a function that it calls", `const inner = (i: In) => { i.box.at = "b"; }; const put = (i: In) => { inner(i); };`],
  ["in one that is given a copy", `const inner = (i: In) => { i.box.at = "b"; }; const put = (i: In) => { inner({ ...i, n: 2 }); };`],
  ["in one that is given the part", `const inner = (i: { box: { at: string } }) => { i.box.at = "b"; }; const put = (i: In) => { inner({ box: i.box }); };`],
  ["of a copy", `const put = (i: In) => { const next = { ...i, n: 2 }; next.box.at = "b"; };`],
  ["in a loop", `const put = (i: In) => { for (const b of [i.box]) b.at = "b"; };`],
  ["that a function gives back", `const boxOf = (i: In) => i.box; const put = (i: In) => { boxOf(i).at = "b"; };`],
  ["of what a function gives back with it", `const pick = (i: In) => ({ b: i.box }); const put = (i: In) => { pick(i).b.at = "b"; };`],
  ["of what a function gives back, that has a name later", `const pick = (i: In) => i.box; const put = (i: In) => { let b = { at: "c" }; b = pick(i); b.at = "b"; };`],
  ["that a function in it gives back", `const put = (i: In) => { const boxOf = () => { return i.box; }; boxOf().at = "b"; };`],
  ["that is put in a list", `const put = (i: In) => { const all: { at: string }[] = []; all.push(i.box); all[0]!.at = "b"; };`],
  ["that is put in a Map", `const put = (i: In) => { const all = new Map<string, { at: string }>(); all.set("a", i.box); all.get("a")!.at = "b"; };`],
  ["that another function puts in a list", `const keep = (all: { at: string }[], i: In) => { all.push(i.box); }; const put = (i: In) => { const all: { at: string }[] = []; keep(all, i); all[0]!.at = "b"; };`],
  ["beside a new object that is made of the other", `const make = (i: In) => ({ at: i.other.at + "x" }); const put = (i: In) => { const m = make(i); m.at = "c"; i.box.at = m.at; };`],
  ["in a list", `const put = (i: In) => { const all = [i]; all[0]!.box.at = "b"; };`, true],
  ["by a key", `const put = (i: In) => { for (const k of ["box"] as const) i[k].at = "b"; };`, true],
  ["in a callback", `const put = (i: In) => { [i].forEach((x) => { x.box.at = "b"; }); };`, true],
];
/** Two runs of functions out of a table, each given what another function makes: that one and `check` keep a formatter for each zone. */
const TABLE = (what: { org?: string; one?: string; call?: string; check?: string }) => `type Org = { who: string; tags: string[] }; type Given = Record<string, unknown>; type Zone = { show: (t: string) => string };
const DATE = /^(\\d)-(\\d)$/; const zones = new Map<string, Zone>(); const kept: Org = { who: "ana", tags: [] };
const zoneOf = (z: string): Zone => { let f = zones.get(z); if (!f) { f = { show: (t) => z + t }; zones.set(z, f); } return f; };
const dayOf = (t: string) => { const m = DATE.exec(t); return m ? m[1]! : zoneOf(t).show("?"); };
const resolved = async (who: string, name: string, input: Given): Promise<Given> => { await turn(); return { ...input, name, day: dayOf(String(input.day)), by: who }; };
const orgOf = async (t: string): Promise<Org> => { await turn(); return { who: dayOf(t), tags: [t] }; }; const sharedOf = async (_: string): Promise<Org> => { await turn(); return kept; };
const check = async (t: string) => { await turn(); ${what.check ?? ""} return dayOf(t).length; };
const begin = async (org: Org, given: { day: unknown; name: unknown }) => { const gate = await check(String(given.day)); const key = await hash(String(given.name)); return [key, org.who, org.tags.length, given.day, gate]; };
const RUNS: Record<string, (org: Org, input: Given) => Promise<unknown>> = { lend: async (org, input) => await begin(org, { day: input.day, name: input.name }), back: ${what.one ?? "async (org, input) => await begin(org, { day: input.by, name: input.name })"} };
return await Promise.all(["lend", "back", "lend"].map(async (name, i) => { for (let k = 0; k < i * 4; k++) await turn(); const org = await ${what.org ?? "orgOf"}(name); const run = RUNS[name]!; return await run(${what.call ?? "org, await resolved(org.who, name, { day: `1-${i}` })"}); }));`;
/** Runs that each count, and give `begin` a function that it calls after its hash. `sig`: how it takes it, `late`: what it does then. */
const CALLS = (sig: string, late: string, given: string, more = "", check = "lent++;") => `const log: number[] = []; let lent = 0; const check = async () => { await turn(); ${check} }; ${more}
const begin = async (${sig}, title: string) => { await check(); const key = await hash(title); ${late} };
const mid = async (count: () => number, title: string) => { await turn(); return await begin(count as any, title); };
const all = await Promise.all(["x", "y", "z"].map(async (t, i) => { const mine: string[] = []; for (let k = 0; k < i * 3; k++) await turn(); return await ${given.startsWith("mid(") ? given : `begin(${given}, t)`}; })); return [all, log];`;
const COUNTS = "another run of that function changes before its own hash, `lent++`";
/** Helpers that call each other with the function that they are given: `tell` calls it after its call of `again`. */
const CIRCLE = `const zero = () => 0; const tell = (f: () => number, n: number): number => { const more = n > 0 ? again(f, n - 1) : 0; return more + f(); }; const again = (f: () => number, n: number): number => (n > 0 ? tell(f, n - 1) : 0);
const first = (f: () => number, g: () => number, h: () => number, n: number): number => (n > 0 ? second(f, g, h, n - 1) : 0) + h(); const second = (f: () => number, g: () => number, h: () => number, n: number): number => (n > 0 ? first(g, h, f, n - 1) : 0);`;
/** Two functions, given to one helper: one reads `lent` after its hash, the other changes it after its wait. */
const ONE = "async () => { const key = await hash('x'); return key + lent; }";
const TWO = "async () => { await turn(); lent++; return ''; }";
const BOTH = (body: string, use = `await both(${ONE}, ${TWO})`, more = "") => `let lent = 0; const other = async () => { await turn(); return ""; }; const both = async (f: () => Promise<string>, g: () => Promise<string>) => ${body}; ${more} return ${use};`;
/** What a helper that keeps what it reads does with the rest of what it is given (`Input`). */
const FILLS: ReadonlyArray<readonly [what: string, body: string]> = [
  ["some by a pattern, some by name", `const { row, phase, actor } = input; const account = input.account ?? (await accountOf(row.id)); input.cache?.set(account.id, { open: new Map(), reasons: [] }); return row.id + phase + actor.who + (input.note ?? "") + account.credit;`],
  ["what another reads for it, that is given all", `let seen = input.cache?.get(input.row.id); if (!seen) { seen = await read(input); input.cache?.set(input.row.id, seen); } let sum = 0; for (const [id, n] of seen.open) if (id) sum += n; return { ok: true, sum, seen: [...seen.open] };`],
  ["a part of a union, and an error", `const seen = input.cache?.get("a") ?? (await read(input)); input.cache?.set("a", seen); if (input.phase === "z") throw failed({ reasons: seen.reasons, who: input.actor.who }); return input.actor.kind === "buyer" && input.actor.may.has("lend") ? "yes" : input.actor.kind;`],
  ["built again for the next", `const { row, phase, actor } = input; const account = input.account ?? (await accountOf(row.id)); const { sum, seen } = await standing({ org: row.org, account, control: phase, row: { id: row.id }, cache: input.cache }); return { ok: true, sum: actor.kind === "buyer" ? sum : 0, reasons: seen.reasons };`],
];
const fills = (body: string) => `type Seen = { open: Map<string, number>; reasons: string[] }; type Account = { id: string; credit: number };
type Actor = { kind: "buyer"; who: string; may: ReadonlySet<string> } | { kind: "clerk"; who: string }; type Org = { who: string; may: ReadonlySet<string> };
type Input = { row: { id: string; org: string }; phase: string; actor: Actor; note?: string; account?: Account; cache?: Map<string, Seen> };
type Low = { org: string; account: Account; control: string; row: { id: string }; cache?: Map<string, Seen> };
const accountOf = async (id: string): Promise<Account> => { await turn(); return { id, credit: 1 }; };
const read = async (i: Input): Promise<Seen> => { await turn(); return { open: new Map([[i.row.id, 1]]), reasons: [] }; };
const readLow = async (i: Low): Promise<Seen> => { await turn(); return { open: new Map([[i.row.id, i.account.credit]]), reasons: [] }; };
const standing = async (input: Low) => { let seen = input.cache?.get(input.account.id); if (!seen) { seen = await readLow(input); input.cache?.set(input.account.id, seen); } let sum = 0; for (const [id, n] of seen.open) if (id !== input.control) sum += n; return { sum, seen }; };
const failed = (data: { reasons: string[]; who: string }) => Object.assign(new Error("no"), { data });
const check = async (input: Input) => { await turn(); ${body} };
const org: Org = { who: "ana", may: new Set(["lend"]) };
const begin = async (own: Org, t: string) => { const off = t === "none"; const gate = off ? undefined : await check({ row: { id: t, org: "o" }, phase: "p", actor: { kind: "buyer", who: own.who, may: own.may }, note: t }); const key = await hash(t); return [key, own.who, gate]; };
return await Promise.all(["x", "y", "z"].map(async (t, i) => { for (let k = 0; k < i * 3; k++) await turn(); return await begin(org, t); }));`;
const beside = (put: string, given: string) => `type In = { box: { at: string }; other: { at: string }; n?: number }; ${S} const mine = { at: "c" }; ${put} const moves = async () => { await turn(); put({ ${given} }); return ""; }; ${L} return await Promise.all([looks(), moves()]);`;
/** `[what, body of the action, what comes after the hash, what is beside it]` */
const RACES: Array<[what: string, body: string, late: string, by: string]> = [
  ["in a list", `${S} ${M} ${L} return await Promise.all([looks(), moves()]);`, "shelf.at", "moves()"],
  ["in the other order", `${S} ${M} ${L} return await Promise.all([moves(), looks()]);`, "shelf.at", "moves()"],
  ["what it is given", `${S} ${M} const looks = async (s: { at: string }) => { const key = await hash("x"); return key + s.at; }; return await Promise.all([looks(shelf), moves()]);`, "s.at", "moves()"],
  ["what both are given", `${S} const moves = async (s: { at: string }) => { await turn(); s.at = "b"; return ""; }; const looks = async (s: { at: string }) => { const key = await hash("x"); return key + s.at; }; return await Promise.all([looks(shelf), moves(shelf)]);`, "s.at", "moves(shelf)"],
  ["a `let`", `let at = "a"; const moves = async () => { await turn(); at = "b"; return ""; }; const looks = async () => (await hash("x")) + at; return await Promise.all([looks(), moves()]);`, "at", "moves()"],
  ["a list", `const out: string[] = []; const puts = async () => { await turn(); out.push("b"); return ""; }; const looks = async () => { const key = await hash("x"); return key + out.length; }; return await Promise.all([looks(), puts()]);`, "out.length", "puts()"],
  ["each with a name", `${S} ${M} ${L} const p = looks(); const q = moves(); return [await p, await q];`, "shelf.at", "const q = moves();"],
  ["one with a name", `${S} ${M} ${L} const p = looks(); return await Promise.all([p, moves()]);`, "shelf.at", "moves()"],
  ["started before", `${S} ${M} const p = moves(); const key = await hash("x"); const at = shelf.at; await p; return key + at;`, "shelf.at", "moves()"],
  ["changed by what comes after its call", `${S} ${L} const p = looks(); await turn(); shelf.at = "b"; return await p;`, "shelf.at", `shelf.at = "b";`],
  ["through another", `${S} ${M} const keyOf = async () => await hash("x"); const looks = async () => { const key = await keyOf(); return key + shelf.at; }; return await Promise.all([looks(), moves()]);`, "shelf.at", "moves()"],
  ["beside who calls it", `${S} ${M} ${L} const outer = async () => { return await looks(); }; return await Promise.all([outer(), moves()]);`, "shelf.at", "moves()"],
  ["for each of a list", `${S} ${M} return await Promise.all([...["x", "y"].map(async (x) => { const key = await hash(x); return key + shelf.at; }), moves()]);`, "shelf.at", "moves()"],
  ["written there", `${S} return await Promise.all([(async () => { const key = await hash("x"); return key + shelf.at; })(), (async () => { await turn(); shelf.at = "b"; return ""; })()]);`, "shelf.at", `(async () => { await turn(); shelf.at = "b"; return ""; })()`],
  ["changed in a `then`", `${S} ${L} return await Promise.all([looks(), turn().then(() => { shelf.at = "b"; return ""; })]);`, "shelf.at", "turn().then("],
  ["read by a function that it calls then", `${S} ${M} const label = () => shelf.at; const looks = async () => { const key = await hash("x"); return key + label(); }; return await Promise.all([looks(), moves()]);`, "shelf.at", "moves()"],
  ["after two hashes", `${S} ${M} const looks = async () => { const [x, y] = await Promise.all([hash("x"), hash("y")]); return x + y + shelf.at; }; return await Promise.all([looks(), moves()]);`, "shelf.at", "moves()"],
  ["of a function that calls itself", `${S} ${M} const looks = async (k: number): Promise<string> => { if (k) return await looks(k - 1); const key = await hash("x"); return key + shelf.at; }; return await Promise.all([looks(2), moves()]);`, "shelf.at", "moves()"],
  ["changed by a function that calls itself", `${S} ${L} const puts = async (s: { at: string }, k: number): Promise<string> => { await turn(); if (k) return await puts(s, k - 1); s.at = "b"; return ""; }; return await Promise.all([looks(), puts(shelf, 1)]);`, "shelf.at", "puts(shelf, 1)"],
  ["changed by two that call each other", `${S} ${L} const one = async (s: { at: string }, k: number): Promise<string> => { await turn(); return await two(s, k); }; const two = async (s: { at: string }, k: number): Promise<string> => { if (k) return await one(s, k - 1); s.at = "b"; return ""; }; return await Promise.all([looks(), one(shelf, 1)]);`, "shelf.at", "one(shelf, 1)"],
  ["changed by a function that another makes", `${S} ${L} const mover = (s: { at: string }) => async () => { await turn(); s.at = "b"; return ""; }; const go = mover(shelf); return await Promise.all([looks(), go()]);`, "shelf.at", "go()"],
  ["changed three calls below, by other names", `${S} ${L} const c = async (z: { at: string }) => { await turn(); z.at = "b"; return ""; }; const b = async (y: { at: string }) => await c(y); const a = async (x: { at: string }) => await b(x); return await Promise.all([looks(), a(shelf)]);`, "shelf.at", "a(shelf)"],
  // Two runs of one function, that come to the hash one by one.
  ["runs that wait first, each its time", `${T} return await Promise.all(titles.map(async (t, i) => { for (let k = 0; k < i * 3; k++) await turn(); n++; const key = await hash(t); return key + n; }));`, "n", "another run of that function changes before its own hash, `n++`"],
  ["runs of which one waits first", `${T} const left: string[] = []; return await Promise.all(titles.map(async (t) => { if (t !== "x") { await turn(); await turn(); await turn(); } left.push(t); const key = await hash(t); return left.length > 1 ? key : "alone"; }));`, "left.length", "another run of that function changes before its own hash, `left"],
  ["runs that are started apart", `${T} const one = async (t: string) => { n++; const key = await hash(t); return key + n; }; const p = one("x"); await turn(); await turn(); await turn(); const q = one("y"); return [await p, await q];`, "n", "another run of that function changes before its own hash, `n++`"],
  ["runs that a loop starts, with a wait between", `${T} const one = async (t: string) => { n++; const key = await hash(t); return key + n; }; const all: Promise<string>[] = []; for (const t of titles) { all.push(one(t)); await turn(); await turn(); await turn(); } return await Promise.all(all);`, "n", "another run of that function changes before its own hash, `n++`"],
  ["runs of what calls it", `${T} const one = async (t: string) => { const key = await hash(t); return key + n; }; return await Promise.all(titles.map(async (t, i) => { for (let k = 0; k < i * 3; k++) await turn(); n++; return await one(t); }));`, "n", "another run of that function changes before its own hash, `n++`"],
  ["runs, the other way round", `${T} return await Promise.all(titles.map(async (t, i) => { for (let k = 0; k < i * 3; k++) await turn(); const was = n; const key = await hash(t); n++; return key + was; }));`, "n++", "another run of that function reads before its own hash, `n`"],
  ["runs that have one row, out of a cache that both have", `${KEPT} const load = async (t: string) => { const hit = kept.get("row"); if (hit) return hit; await turn(); const row = { at: t, parts: [t] }; kept.set("row", row); return row; }; ${ROWS("load")}`, "return key + row.at", "another run of that function changes before its own hash, `kept.set("],
  ["read by a function that is given", CALLS("count: () => number", "return [key, count()];", "() => lent"), "count()", COUNTS],
  ["read by one that has a name", CALLS("count: () => number", "return [key, count()];", "lentOf", "const lentOf = () => lent;"), "count()", COUNTS],
  ["read by one of an object", CALLS("by: { count: () => number }", "return [key, by.count()];", "{ count: () => lent }"), "by", COUNTS],
  ["read by one that is taken out of an object", CALLS("{ count }: { count: () => number }", "return [key, count()];", "{ count: () => lent }"), "count()", COUNTS],
  ["read by one that is handed on after the hash", CALLS("count: () => number", "return [key, tell(count)];", "() => lent", "const tell = (f: () => number) => `${f()}`;"), "count", COUNTS],
  ["read by one that comes from two calls above", CALLS("count: () => number", "return [key, count()];", "mid(() => lent, t)"), "count()", COUNTS],
  ["changed by a function that is given", CALLS("mark: () => void", "mark(); return key;", "() => { lent++; }", "", "log.push(lent);"), "mark()", COUNTS],
  ["read by one that goes round two helpers, the second asked after the first", CALLS("count: () => number", "return [key, tell(zero, 1), again(count, 2)];", "() => lent", CIRCLE), "count", COUNTS],
  ["read by one that goes round two helpers, which give it on in another place", CALLS("count: () => number", "return [key, first(count, zero, zero, 5)];", "() => lent", CIRCLE), "count", COUNTS],
  ["read by a function that is given, beside a change", `let lent = 0; const begin = async (count: () => number) => { const key = await hash("x"); return [key, count()]; }; const moves = async () => { await turn(); lent++; return ""; }; return await Promise.all([begin(() => lent), moves()]);`, "count()", "moves()"],
  ["changed by a function that is given, beside a read", `let lent = 0; const begin = async (mark: () => void) => { const key = await hash("x"); mark(); return key; }; const looks = async () => { await turn(); return lent; }; return await Promise.all([begin(() => { lent++; }), looks()]);`, "mark()", "looks()"],
  ["changed before the hash by a function that is given", `${T} const begin = async (mark: () => void, t: string) => { await turn(); mark(); const key = await hash(t); return key + n; }; return await Promise.all(titles.map(async (t, i) => { for (let k = 0; k < i * 3; k++) await turn(); return await begin(() => { n++; }, t); }));`, "n", "another run of that function changes before its own hash, `mark()`"],
  ["functions out of a table, started in a loop", `let lent = 0; const RUNS: Record<string, () => Promise<string>> = { a: ${ONE}, b: ${TWO} }; const jobs: Promise<string>[] = []; for (const k of ["a", "b"]) jobs.push(RUNS[k]!()); return await Promise.all(jobs);`, "lent", "another run of that function changes before its own hash, `lent++`"],
  ["two functions that are given to one helper", BOTH("await Promise.all([f(), g()])"), "lent", "g()"],
  ["the same, one started first", BOTH("{ const a = f(); await g(); return await a; }"), "lent", "await g();"],
  ["the same, handed on by another", BOTH("await Promise.all([f(), g()])", `await mid(${TWO})`, `const mid = async (g: () => Promise<string>) => await both(${ONE}, g);`), "lent", "g()"],
  ["the same, that have names", BOTH("await Promise.all([f(), g()])", "await both(one, two)", `const one = ${ONE}; const two = ${TWO};`), "lent", "g()"],
  ["the same, the other way round", BOTH("await Promise.all([f(), g()])", "await both(async () => { const key = await hash('x'); lent++; return key; }, async () => { await turn(); return `${lent}`; })"), "lent++", "g()"],
  ["functions out of a table, one beside the other", `let lent = 0; const RUNS: Record<string, () => Promise<string>> = { a: ${ONE}, b: ${TWO} }; return await Promise.all(["a", "b"].map(async (k) => await RUNS[k]!()));`, "lent", "another run of that function changes before its own hash, `lent++`"],
  ["runs of functions out of a table, which are given one row", TABLE({ org: "sharedOf", check: "kept.tags.push(t);" }), "org.who", "another run of that function changes before its own hash, `kept.tags.push(t)`"],
  ["the same, all in the call", TABLE({ call: "await sharedOf(name), await resolved(name, name, { day: `1-${i}` })", check: "kept.tags.push(t);" }), "org.who", "another run of that function changes before its own hash, `kept.tags.push(t)`"],
  ["the same, in a list that is spread", TABLE({ call: "...([await sharedOf(name), { day: `1-${i}`, name }] as [Org, Given])", check: "kept.tags.push(t);" }), "org.who", "another run of that function changes before its own hash, `kept.tags.push(t)`"],
  ["runs that are given one row", `${KEPT} const one = { at: "a", parts: ["a"] }; const load = async (_: string) => one; ${ROWS("load")}`, "return key + row.at", "another run of that function changes before its own hash, `mark({ row });`"],
  ["changed by a function in one that is given it in parts", `${S} ${L} const moves = async ({ s }: { s: { at: string } }) => { await turn(); const put = () => { s.at = "b"; }; put(); return ""; }; return await Promise.all([looks(), moves({ s: shelf })]);`, "shelf.at", "moves({ s: shelf })"],
  ...PARTS.map(([what, put]) => [`the part that it changes, ${what}`, beside(put, "box: shelf, other: mine"), "shelf.at", "moves()"] as [string, string, string, string]),
  ["the other way round", `${S} const puts = async () => { shelf.at = await hash("x"); return ""; }; const reads = async () => { await turn(); return shelf.at; }; return await Promise.all([puts(), reads()]);`, "shelf.at = await hash", "reads()"],
];
/** The hash is synchronous, and the action answers as it did. */
const SAME: Array<[what: string, body: string]> = [
  ["in turn", `${S} ${M} ${L} const was = await looks(); await moves(); return was + shelf.at;`],
  ["read before", `${S} ${M} const looks = async () => { const at = shelf.at; return at + (await hash("x")); }; return await Promise.all([looks(), moves()]);`],
  ["changed without a wait", `${S} ${L} const sets = async () => { shelf.at = "c"; return ""; }; return await Promise.all([looks(), sets()]);`],
  ["calls of one function", `const seen = new Set<string>(); const all = await Promise.all(["x", "x", "y"].map(async (x) => { const key = await hash(x); if (seen.has(key)) return null; seen.add(key); return key; })); return all.filter((x) => x).length;`],
  ["runs that come to it together, a number", `${T} return await Promise.all(titles.map(async (t) => { n++; const key = await hash(t); return key + n; }));`],
  ["runs that come to it together, a list", `${T} const left: string[] = []; return await Promise.all(titles.map(async (t) => { left.push(t); const key = await hash(t); return left.length > 1 ? key : "alone"; }));`],
  ["runs that come to it together, a set", `${T} const busy = new Set<string>(); return await Promise.all(titles.map(async (t) => { busy.add(t); await hash(t); return busy.has("z"); }));`],
  ["runs that a list starts", `${T} const one = async (t: string) => { n++; const key = await hash(t); return key + n; }; return await Promise.all([one("x"), one("y")]);`],
  ["runs that a loop starts", `${T} const one = async (t: string) => { n++; const key = await hash(t); return key + n; }; const all: Promise<string>[] = []; for (const t of titles) all.push(one(t)); return await Promise.all(all);`],
  ["runs one after the other", `${T} const out: string[] = []; for (const t of titles) { await turn(); n++; const key = await hash(t); out.push(key + n); } return out;`],
  ["runs that each have their own count", `${T} return await Promise.all(titles.map(async (t, i) => { let own = 0; for (let k = 0; k < i * 3; k++) { await turn(); own++; } const key = await hash(t); return key + own; }));`],
  ["runs of a function that each have their own list", `${T} const one = async (t: string, i: number) => { const own: string[] = []; for (let k = 0; k < i * 3; k++) { await turn(); own.push(t); } const key = await hash(t); return key + own.length; }; return await Promise.all(titles.map(async (t, i) => await one(t, i)));`],
  ["runs that each read their own row", `${KEPT} const load = async (t: string) => { await turn(); return { at: t, parts: [t] }; }; ${ROWS("load")}`],
  ["runs that each count in a function of their own", `${KEPT} return await Promise.all(titles.map(async (t, i) => { let own = 0; for (let k = 0; k < i * 3; k++) { await turn(); [t].forEach(() => { own++; }); } const key = await hash(t); log.push(t); return key + own + (log.length > 0); }));`],
  ["runs beside a function that calls the same one", `${T} const one = async (t: string) => { let own = 0; const more = () => { own++; }; await turn(); more(); const key = await hash(t); return key + own; }; const again = async (t: string) => { await turn(); return await one(t); }; return await Promise.all([one("x"), again("y")]);`],
  ...PARTS.filter(([, , isAll]) => !isAll).map(([what, put]) => [`a part that it does not change, ${what}`, beside(put, "box: mine, other: shelf")] as [string, string]),
  ["a function that is given and reads what is the run's own", CALLS("count: () => number", "return [key, count()];", "() => t.length + mine.length")],
  ["a function that goes round two helpers, and reads what is the run's own", CALLS("count: () => number", "return [key, tell(zero, 1), again(count, 2), first(count, zero, zero, 5)];", "() => t.length", CIRCLE)],
  ["two functions that are given to one helper, and have nothing in common", BOTH("await Promise.all([f(), g()])", `await both(${ONE}, other)`)],
  ["two functions that are given to one helper, which waits for the first", BOTH("{ const a = await f(); return [a, await g()]; }")],
  ["functions out of a table that have nothing in common", `let lent = 0; const RUNS: Record<string, () => Promise<string>> = { a: ${ONE}, b: async () => { await turn(); return ""; } }; return await Promise.all(["a", "b"].map(async (k) => await RUNS[k]!()));`],
  ["functions out of a table, one after the other", `let lent = 0; const RUNS: Record<string, () => Promise<string>> = { a: ${ONE}, b: ${TWO} }; const out: string[] = []; for (const k of ["a", "b"]) out.push(await RUNS[k]!()); return out;`],
  ["a function that is given and not called", CALLS("count: () => number", "return [key, count.length];", "() => lent")],
  ["a function that is given and reads what nobody changes", CALLS("count: () => number", "return [key, count()];", "() => fixed.length", "const fixed = [1, 2];")],
  ["a function that is given and fills what is the run's own", CALLS("mark: (k: string) => void", "mark(key); return key;", "(k) => { mine.push(k); }")],
  ["runs of functions out of a table, each given what another function makes", TABLE({})],
  ["the same, all in the call", TABLE({ call: "await orgOf(name), await resolved(name, name, { day: `1-${i}` })" })],
  ["the same, in a list that is spread", TABLE({ call: "...([await orgOf(name), { day: `1-${i}`, name }] as [Org, Given])" })],
  ["runs that are given what a function makes, which reads what they change", `${KEPT} const load = async (t: string) => { await turn(); return { at: t + kept.size, parts: [t] }; }; const one = async (row: { at: string; parts: string[] }, t: string) => { await turn(); kept.set(t, { at: t, parts: [] }); const key = await hash(t); return key + row.at + row.parts.length; }; return await Promise.all(titles.map(async (t) => await one(await load(t), t)));`],
  ...FILLS.map(([what, body]) => [`runs that give parts of what they have to a helper that fills another part: ${what}`, fills(body)] as [string, string]),
  ["runs that give parts of what they have to a helper that fills another part", `${T} ${ORG} return await Promise.all(titles.map(async (t, i) => { for (let k = 0; k < i * 3; k++) await turn(); return await begin(org, t); }));`],
  ["the same, of a row that each run reads", `${T} ${ORG} return await Promise.all(titles.map(async (t, i) => { for (let k = 0; k < i * 3; k++) await turn(); const own = await orgOf(t); return await begin(own, t); }));`],
  ["each puts its own", `const out: Record<string, string> = {}; await Promise.all([(async () => { out.a = await hash("x"); })(), (async () => { await turn(); out.b = "b"; })()]); return [out.a, out.b];`],
  ["what the other does not change", `${S} ${M} const looks = async (x: string) => { const key = await hash(x); return key + x.length; }; const all = await Promise.all([looks("x"), moves()]); return [...all, shelf.at];`],
];
const PRE = (i: number) => `async function hash${i}(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].slice(0, 2).join("."); }
export const add${i} = mutation({ args: { id: v.id("docs") }, handler: async (_ctx: MutationCtx) => await hash${i}("a") });\n`;
const code = (cases: ReadonlyArray<readonly [string, string, ...string[]]>) =>
  `${HEAD}const encoder = new TextEncoder();\nconst turn = () => Promise.resolve();\n${cases.map(([, body], i) => `${PRE(i)}export const ask${i} = action({ args: { id: v.id("docs") }, handler: async (_ctx: ActionCtx): Promise<any> => { ${body.replace(/\bhash\(/g, `hash${i}(`)} } });\n`).join("")}`;
const manualOf = (r: Awaited<ReturnType<typeof app>>["r"]) => r.findings.filter((f) => f.severity === "manual").map((f) => f.message);

describe.each([["is an item", RACES], ["is none", SAME]] as const)("a race of an action that awaits a hash %s", (_, cases) => {
  let a: Awaited<ReturnType<typeof app>>;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    a = await app(`races-${cases.length}`, code(cases));
    out = await compare(a, cases.map((_, i) => ({ fn: `ask${i}`, kind: "action" as const })), ["ana"]);
  });
  it.each(cases.map((c, i) => [c[0], i, c[2], c[3]] as const))("%s", (_, i, late, by) => {
    expect(out[`ask${i}`]!.original[0]).toHaveProperty("value");
    expect(out[`ask${i}`]!.converted).toEqual(out[`ask${i}`]!.original);
    const items = manualOf(a.r).filter((m) => m.includes(`mutation add${i} `));
    if (!late || !by) return expect(items).toEqual([]);
    expect(items).toEqual([expect.stringContaining(`which stays async because it is awaited (b.ts:`)]);
    expect(items[0]).toContain(`) before \`${late}`);
    expect(items[0]).toMatch(/is (read|changed), which /);
    expect(items[0]!.split(/is (?:read|changed), which `?/)[1]!.startsWith(by), items[0]).toBe(true);
  });
});

/** A helper that gets a synchronous copy for mutations: actions call the original, which awaits the same hash (#716). */
describe("a race of the original of a helper that has a copy", () => {
  const more = (i: number, looks: string) => `async function keyed${i}(ctx: MutationCtx | ActionCtx, s: { at: string }) { const key = await hash${i}("x"); const at = s.at; const who = await ctx.auth.getUserIdentity(); return key + at + (who?.subject ?? ""); }
export const see${i} = mutation({ args: { id: v.id("docs") }, handler: async (ctx: MutationCtx) => await keyed${i}(ctx, { at: "m" }) });
export const ask${i} = action({ args: { id: v.id("docs") }, handler: async (ctx: ActionCtx): Promise<any> => { ${S} ${M} ${looks} } });\n`;
  const all = [
    "return await Promise.all([keyed0(ctx, shelf), moves()]);",
    "return [await keyed1(ctx, shelf), await moves(), await keyed1(ctx, shelf)];",
    "return await Promise.all([keyed2(ctx, { at: \"c\" }), moves()]);",
  ];
  let a: Awaited<ReturnType<typeof app>>;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    a = await app("races-copy", `${HEAD}const encoder = new TextEncoder();\nconst turn = () => Promise.resolve();\n${all.map((x, i) => PRE(i) + more(i, x)).join("")}`);
    out = await compare(a, all.flatMap((_, i) => [{ fn: `ask${i}`, kind: "action" as const }, { fn: `see${i}`, kind: "mutation" as const }]), ["ana"]);
  });
  it("is an item, and nothing becomes synchronous", () => {
    const items = manualOf(a.r).filter((m) => m.includes("hash0"));
    expect(items.join("\n")).toContain("before `s.at` (b.ts:");
    expect(items.join("\n")).toContain("is read, which `moves()`");
    expect(out.ask0!.converted).toEqual(out.ask0!.original);
    expect(a.r.outputs["b.ts"]).not.toContain("keyed0Sync");
  });
  it.each([["in turn", 1], ["of an object of its own", 2]] as const)("is none: %s", (_, i) => {
    expect(manualOf(a.r).filter((m) => m.includes(`hash${i}`) || m.includes(`keyed${i}`))).toEqual([]);
    expect(a.r.outputs["b.ts"]).toContain(`keyed${i}Sync`);
    expect(out[`ask${i}`]!.converted).toEqual(out[`ask${i}`]!.original);
    expect(out[`see${i}`]!.converted).toEqual(out[`see${i}`]!.original);
  });
});

/**
 * A helper of the module that becomes synchronous itself, and reads after its hash what it was given (#787): who asks is the action that calls
 * it. `$`: the number of the case, so that each hash has its own item.
 */
describe("a race of a helper that becomes synchronous itself", () => {
  const SHARED = `type Plan = { at: string; n: number };
type Kept = { all: string[] };
const late = async (p: Plan) => { for (let i = 0; i < 3; i++) await turn(); p.at = "z"; };
const looks = async (p: Plan, to: string[]) => { for (let i = 0; i < 3; i++) await turn(); to.push(p.at); };\n`;
  const TAG = `const tag$ = async (p: Plan) => { const key = await hash$("a"); return p.at + key; };`;
  const COUNTS = `const counts$ = async (p: Plan) => { p.n++; await hash$("a"); return p.n; };`;
  const SEES = `const sees$ = async (p: Plan) => { await hash$("a"); return p.n; };`;
  const TAGGER = `class Tagger$ { constructor(private p: Plan) {} async tag() { const key = await hash$("a"); return this.p.at + key; } async twice() { return (await this.tag()) + "!"; } }`;
  const PLAN = `const plan: Plan = { at: "a", n: 0 };`;
  type Row = readonly [what: string, more: string, body: string, ...item: string[]];
  const OTHER: readonly Row[] = [
    ["a call that was started before it", TAG, "void late(plan); const tag = await tag$(plan); return { tag };", "`p.at`", "`late(plan)`"],
    ["one beside it in a list", TAG, "return await Promise.all([tag$(plan), late(plan)]);", "`p.at`", "`late(plan)`"],
    ["by way of another helper", `${TAG} const outer$ = async (p: Plan) => { const x = await tag$(p); return x + 1; };`, "void late(plan); return await outer$(plan);", "`p.at`", "`late(plan)`"],
    ["a method", `const kit$ = { tag: async (p: Plan) => { const key = await hash$("a"); return p.at + key; } };`, "void late(plan); return await kit$.tag(plan);", "`p.at`", "`late(plan)`"],
    ["what it changes, and the other reads", `const sets$ = async (p: Plan) => { await hash$("a"); p.at = "y"; };`, "const to: string[] = []; const l = looks(plan, to); await sets$(plan); await l; return to;", '`p.at = "y"`', "`looks(plan, to)`"],
    ["one beside it in a helper that is given both", `const both$ = async (f: () => Promise<string>, g: () => Promise<string>) => await Promise.all([f(), g()]);`, `return await both$(async () => { const key = await hash$("a"); return plan.at + key; }, async () => { await late(plan); return ""; });`, "`plan.at`", "`g()`"],
    ["another run of it", COUNTS, "return await Promise.all([1, 2].map(async () => await counts$(plan)));", "`p.n`", "`p.n++`"],
    ["another run of it, started later", COUNTS, "const x = counts$(plan); await turn(); const y = counts$(plan); return [await x, await y];", "`p.n`", "`p.n++`"],
    ["another run of who calls it", SEES, "return await Promise.all([1, 2].map(async () => { plan.n++; return await sees$(plan); }));", "`p.n`", "`plan.n++`"],
    ["another run of it, given a list that the first one replaces", `const next$ = async (n: number, had: string[], st: { all: string[] }) => { const key = await hash$("a"); st.all = [...had, key + n]; };`, "const st = { all: [] as string[] }; await Promise.all([1, 2].map(async (n) => await next$(n, st.all, st))); return st.all.length;", "`st.all = [...had, key + n]`", "`st.all`"],
    ["one that the helper above it started", `${TAG} const mid$ = async (p: Plan) => { void late(p); return await tag$(p); };`, "return await mid$(plan);", "`p.at`", "`late(p)`"],
    ["one that the helper two above it started", `${TAG} const mid$ = async (p: Plan) => await tag$(p); const top$ = async (p: Plan) => { void late(p); return await mid$(p); };`, "return await top$(plan);", "`p.at`", "`late(p)`"],
    ["a method that reads a field", `class Tagger$ { p: Plan; constructor(p: Plan) { this.p = p; } async tag() { const key = await hash$("a"); return this.p.at + key; } }`, "const t = new Tagger$(plan); return (await Promise.all([t.tag(), late(plan)]))[0];", "`return this.p.at + key;`", "`late(plan)`"],
    ["a method of an object that is made there", TAGGER, "void late(plan); return await new Tagger$(plan).tag();", "`return this.p.at + key;`", "`late(plan)`"],
    ["a method, of what another method sets", `class Tagger$ { at = "a"; async tag() { const key = await hash$("a"); return this.at + key; } async late() { for (let i = 0; i < 3; i++) await turn(); this.at = "z"; } }`, "const t = new Tagger$(); void t.late(); return await t.tag();", "`return this.at + key;`", "`t.late()`"],
    ["a method that reads what its object has", TAGGER, "const t = new Tagger$(plan); void late(plan); return await t.tag();", "`return this.p.at + key;`", "`late(plan)`"],
    ["a method that another of the class calls", TAGGER, "const t = new Tagger$(plan); void late(plan); return await t.twice();", "`return this.p.at + key;`", "`late(plan)`"],
    ["another run of it, given what the first one sets", `const bump$ = async (n: number, st: Plan) => { const key = await hash$("a"); st.n = n + 1; return key; };`, "await Promise.all([1, 2].map(async () => await bump$(plan.n, plan))); return plan.n;", "`st.n = n + 1`", "`plan.n`"],
    ...([
      ["a pattern takes out of it a number", `({ n }: Plan, st: Plan) => { await hash$("a"); st.n = n + 1; }`, "plan, plan", "`st.n = n + 1`", "`plan`"],
      ["a pattern takes out a number of what comes after a spread", `(_: number, { n }: Plan, st: Plan) => { await hash$("a"); st.n = n + 1; }`, "...([] as []), ...([1] as [number]), plan, plan", "`st.n = n + 1`", "`plan`"],
      ["a pattern takes a number out of all that it is given", `(...[{ n }, st]: [Plan, Plan]) => { await hash$("a"); st.n = n + 1; }`, "plan, plan", "`st.n = n + 1`", "`plan`"],
      ["a pattern takes a number out of the last ones that it is given, after a spread", `(_: number, __: number, ___: number, ...[{ n }, st]: [Plan, Plan]) => { await hash$("a"); st.n = n + 1; }`, "...([1, 2, 3] as [number, number, number]), plan, plan", "`st.n = n + 1`", "`plan`"],
      ["a pattern takes out what is in it", `({ st: { n }, put }: { st: Plan; put: (n: number) => void }) => { await hash$("a"); put(n + 1); }`, "{ st: plan, put: (n) => { plan.n = n; } }", "`put(n + 1)`", "`plan`"],
      ["a pattern copies", `({ at, ...more }: Plan, st: Plan) => { await hash$("a"); st.n = more.n + at.length; }`, "plan, plan", "`st.n = more.n + at.length`", "`plan`"],
      ["a parameter reads where it is given none", `(st: Plan, was = st.n) => { await hash$("a"); st.n = was + 1; }`, "plan", "`st.n = was + 1`", "`st.n`"],
      ["a pattern reads where it is given none", `(st: Plan, { was = st.n }: { was?: number }) => { await hash$("a"); st.n = was + 1; }`, "plan, {}", "`st.n = was + 1`", "`st.n`"],
    ] as const).map(([what, f, given, at, by]) => [`another run of it, where ${what}`, `const next$ = async ${f};`, `await Promise.all([1, 2].map(async () => await next$(${given}))); return plan.n;`, at, by] as const),
    ["another run of it, where a pattern takes out a list that is replaced", `const next$ = async ({ all }: Kept, st: Kept) => { await hash$("a"); st.all = [...all, "x"]; };`, `const st: Kept = { all: [] }; await Promise.all([1, 2].map(async () => await next$(st, st))); return st.all.length;`, '`st.all = [...all, "x"]`', "`st`"],
    ["another run of it, given what a getter makes", `class Shot$ { n = 0; get snap() { return { n: this.n }; } } const next$ = async (was: { n: number }, st: Shot$) => { await hash$("a"); st.n = was.n + 1; };`, "const st = new Shot$(); await Promise.all([1, 2].map(async () => await next$(st.snap, st))); return st.n;", "`st.n = was.n + 1`", "`st.snap`"],
    ["another run of it, given what the first one sets, by a helper that waits first", `const bump$ = async (n: number, st: Plan) => { const key = await hash$("a"); st.n = n + 1; return key; }; const one$ = async (n: number, st: Plan) => { await turn(); return await bump$(n, st); };`, "await Promise.all([1, 2].map(async (n) => { for (let i = 0; i < n * 2; i++) await turn(); await one$(plan.n, plan); })); return plan.n;", "`st.n = n + 1`", "`plan.n`"],
  ];
  const AS_IT_WAS: readonly Row[] = [
    ["another object of the class", TAGGER, `const t = new Tagger$(plan); void late({ at: "q", n: 0 }); return await t.tag();`],
    ["a helper that puts it in its place of a list", `const at$ = async (c: string, i: number, out: string[]) => { out[i] = await hash$(c); };`, `const out: string[] = []; await Promise.all(["a", "b"].map((c, i) => at$(c, i, out))); return out;`],
    ["one that pushes it", `const push$ = async (c: string, out: string[]) => { const h = await hash$(c); out.push(h); };`, `const out: string[] = []; await Promise.all(["a", "b"].map((c) => push$(c, out))); return out.sort();`],
    ["one that sets it in a map", `const set$ = async (c: string, out: Map<string, string>) => { const h = await hash$(c); out.set(c, h); };`, `const out = new Map<string, string>(); await Promise.all(["a", "b"].map((c) => set$(c, out))); return [...out].sort();`],
    ["one that sets it under a name", `const key$ = async (c: string, out: Record<string, string>) => { const h = await hash$(c); out[c] = h; };`, `const out: Record<string, string> = {}; await Promise.all(["a", "b"].map((c) => key$(c, out))); return out;`],
    ["one that counts", `const count$ = async (c: string, st: { n: number }) => { const h = await hash$(c); st.n++; return h; };`, `const st = { n: 0 }; await Promise.all(["a", "b"].map((c) => count$(c, st))); return st;`],
    ["one that keeps those that are bad", `const check$ = async (c: string, bad: string[]) => { if ((await hash$(c)) !== c) bad.push(c); };`, `const bad: string[] = []; await Promise.all(["a", "b"].map((c) => check$(c, bad))); return bad.sort();`],
    ["one that asks which it has seen", `const once$ = async (c: string, seen: Set<string>) => { const h = await hash$(c); if (seen.has(h)) return null; seen.add(h); return h; };`, `const seen = new Set<string>(); const all = await Promise.all(["a", "a"].map((c) => once$(c, seen))); return all.filter((h) => h !== null);`],
    ["one that is given it in an object", `const in$ = async (c: string, to: { out: string[] }) => { const h = await hash$(c); to.out.push(h); };`, `const kept = { out: [] as string[] }; await Promise.all(["a", "b"].map((c) => in$(c, { out: kept.out }))); return kept.out.sort();`],
    ["one that is given a function that keeps it", `const each$ = async (c: string, put: (h: string) => void) => { const h = await hash$(c); put(h); };`, `const out: string[] = []; await Promise.all(["a", "b"].map((c) => each$(c, (h) => out.push(h)))); return out.sort();`],
    ["one below a helper that waits first", `const row$ = async (r: string, o: string[]) => { const h = await hash$(r); o.push(h); }; const one$ = async (r: string, o: string[]) => { await turn(); await row$(r, o); };`, `const o: string[] = []; await Promise.all(["a", "b"].map(async (u) => { await turn(); await one$(u, o); })); return o.sort();`],
    ["one that takes out of an object what it fills", `const fill$ = async (c: string, { out, seen }: { out: string[]; seen: Set<string> }) => { const h = await hash$(c); if (!seen.has(h)) out.push(h); seen.add(h); };`, `const out: string[] = []; const seen = new Set<string>(); await Promise.all(["a", "b"].map((c) => fill$(c, { out, seen }))); return out.sort();`],
    ["one that takes out what it fills, of an object that has a name", `const fill$ = async (c: string, { list }: { list: string[] }) => { const h = await hash$(c); list.push(h); };`, `const to = { list: [] as string[] }; await Promise.all(["a", "b"].map((c) => fill$(c, to))); return to.list.sort();`],
    ["one that is given what it fills after a spread", `const fill$ = async (c: string, _: number, out: string[]) => { const h = await hash$(c); out.push(h); };`, `const out: string[] = []; await Promise.all(["a", "b"].map((c) => fill$(...([c, 1] as [string, number]), out))); return out.sort();`],
    ["one that has a list where it is given none", `const own$ = async (c: string, out: string[] = []) => { const h = await hash$(c); out.push(h); return out; };`, `const out: string[] = []; await Promise.all(["a", "b"].map((c) => own$(c, out))); return out.sort();`],
    ["the other is given another object", TAG, `void late({ at: "q", n: 0 }); return await tag$(plan);`],
    ["the other is over", TAG, "await late(plan); return await tag$(plan);"],
    ["the other comes after it", TAG, "const t = await tag$(plan); await late(plan); return t;"],
    ["it reads before its hash", `const b4$ = async (p: Plan) => { const at = p.at; return at + (await hash$("a")); };`, "void late(plan); return await b4$(plan);"],
    ["the hash is given what was read", "", `void late(plan); return await hash$(plan.at);`],
    ["runs of it that only read", TAG, "return await Promise.all([1, 2].map(async () => await tag$(plan)));"],
    ["runs of it in turn", COUNTS, "const x = await counts$(plan); const y = await counts$(plan); return [x, y];"],
    ["runs of it with an object each", COUNTS, `return await Promise.all([1, 2].map(async (n) => await counts$({ at: "a", n })));`],
    ["runs of who calls it, of which each puts its own in a list", TAG, `const out: string[] = []; await Promise.all([1, 2].map(async (n) => { out.push(await tag$({ at: String(n), n })); })); return out.sort();`],
  ];
  const all = [...OTHER, ...AS_IT_WAS];
  let a: Awaited<ReturnType<typeof app>>;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    const text = all.map(([, more, body], i) => `${PRE(i)}${more}\nexport const ask$ = action({ args: { id: v.id("docs") }, handler: async (_ctx: ActionCtx): Promise<any> => { ${PLAN} ${body} } });\n`.replaceAll("$", String(i)));
    a = await app("races-helper", `${HEAD}const encoder = new TextEncoder();\nconst turn = () => Promise.resolve();\n${SHARED}${text.join("")}`);
    out = await compare(a, all.map((_, i) => ({ fn: `ask${i}`, kind: "action" as const })), ["ana"]);
  });
  const itemsOf = (i: number) => manualOf(a.r).filter((m) => m.includes(`mutation add${i} `));
  it.each(OTHER.map(([what, , , at, by], i) => [what, i, at!, by!] as const))("is an item: %s", (_, i, at, by) => {
    expect(out[`ask${i}`]!.original[0]).toHaveProperty("value");
    expect(out[`ask${i}`]!.converted).toEqual(out[`ask${i}`]!.original);
    expect(itemsOf(i)).toEqual([expect.stringContaining(`before ${at} (b.ts:`)]);
    expect(itemsOf(i)[0]).toContain(by);
  });
  it.each(AS_IT_WAS.map(([what], i) => [what, i + OTHER.length] as const))("is none, and answers the same: %s", (_, i) => {
    expect(itemsOf(i)).toEqual([]);
    expect(a.r.outputs["b.ts"]).not.toContain(`async function hash${i}(`);
    expect(out[`ask${i}`]!.original[0]).toHaveProperty("value");
    expect(out[`ask${i}`]!.converted).toEqual(out[`ask${i}`]!.original);
  });
});
