// Loops that register triggers on tables which are not known for sure (migrate-trigger-lists.test.ts), and what the rows share.
const NEW = "const triggers = new Triggers<any>();\n";

/** Notes each insert, once: what a trigger writes starts with "s". */
export const says = (what: string, db = "innerDb") => `async (ctx: any, change: any) => { const by = change.newDoc?.by ?? change.newDoc?.body; if (change.operation === "insert" && !by.startsWith("s")) await ctx.${db}.insert("audit", { by: "s ${what} " + table + " " + by }); }`;
/** The tables of the kinds of a package of the same repository: two kinds have one. What else it says of a kind is a list, and a function. */
export const SHELVES = `export const SHELVES = { novel: { table: "docs", rank: 1, aka: ["tale", "book"], url: (id: string) => "/novel/" + id }, note: { table: "audit", rank: 2, aka: [], url: (id: string) => "/note/" + id }, late: { table: "docs", rank: 3, aka: ["overdue"], url: (id: string) => "/late/" + id } } as const satisfies Record<string, { table: string; rank: number; aka: readonly string[]; url: (id: string) => string }>;
export type Kind = keyof typeof SHELVES;
export type Shelf = (typeof SHELVES)[Kind]["table"];
export const KINDS = Object.keys(SHELVES) as Kind[];
export const STOCK = Array.from(new Set(KINDS.map((kind) => SHELVES[kind].table))) as Shelf[];
`;

const REG = `triggers.register(table, ${says("x")});`;
const LOOP = `for (const table of LIST) ${REG}\n`;
const env = "declare const process: { env: Record<string, string> };\n";
const KEPT = `import { KINDS, SHELVES, STOCK, type Kind, type Shelf } from "./k";\n${NEW}function index(table: Shelf) { triggers.register(table, ${says("x")}); }\nfor (const table of STOCK) index(table);\n`;
/** Uses of what the list is made of that change nothing. */
export const READS: Record<string, string> = {
  "a member, held first": `const at = (kind: Kind) => { const shelf = SHELVES[kind]; const { rank } = shelf; return [rank, shelf.table === "docs", typeof shelf, !shelf, \`\${KINDS}\`]; };\n`,
  "a member that a helper gives, and another reads": `function shelfOf(kind: Kind) { return SHELVES[kind]; }\nconst rankOf = ({ rank }: { rank: number }) => rank;\nexport const rank = (kind: Kind) => rankOf(shelfOf(kind)) + (kind ? shelfOf("late") : SHELVES.note).rank;\n`,
  "whether it has a key": `export const has = (kind: string) => kind in SHELVES || Object.hasOwn(SHELVES, kind) || Object.prototype.hasOwnProperty.call(SHELVES, kind) || KINDS.includes(kind as Kind);\n`,
  "in an object that is read": `export const both = (kind: Kind) => { const at = { kind, shelf: SHELVES[kind], KINDS, all: [STOCK], say: () => 1 }; at.say(); return at.shelf.table + at.KINDS.length + at.all[0]!.join(); };\n`,
  "a copy": `export const copies = [[...KINDS].sort(), { ...SHELVES.note }, { ...SHELVES }.note.rank, STOCK.slice(1), new Set(KINDS), JSON.stringify(SHELVES), Array.from(KINDS).length];\n`,
  "in a loop, and in callbacks": `const isHigh = (shelf: { rank: number }) => shelf.rank > 1;\nexport const go = () => { for (const shelf of Object.values(SHELVES)) if (shelf.rank) return KINDS.map((kind) => SHELVES[kind]).filter(isHigh).find((x) => x.rank)?.table; for (const [kind, { rank }] of Object.entries(SHELVES)) if (kind) return rank; for (const kind in SHELVES) return kind; };\n`,
  "the default of a parameter, which its callers change a copy of": `function open(may: ReadonlySet<string>, asked: readonly Kind[] = KINDS) { const wanted = new Set(asked); return KINDS.filter((kind) => wanted.has(kind) && may.has(SHELVES[kind].table)); }
const sizeOf = ({ from = KINDS }: { from?: readonly Kind[] }) => from.length;
export const without = (given: Kind[] | undefined, parsed: Kind[]) => { const asked = given?.length ? given : parsed.length ? parsed : KINDS; const left = new Set(open(new Set(["docs"]), asked)); left.delete("novel"); return [left.size, open(new Set()).length, sizeOf({})]; };\n`,
  "a list of its own, of texts": `function pick(asked: string[] | undefined): Shelf[] { if (asked === undefined) return [...STOCK]; const chosen = new Set(asked); const out = STOCK.filter((table) => chosen.has(table)); if (!out.length) throw new Error("none"); return out; }
export const keep = mutation({ args: {}, handler: async (ctx) => { const tables = pick(["docs"]); tables.push("audit"); await ctx.db.insert("audit", { by: "s" + tables.join() }); return tables; } });
export const own = [STOCK.slice(1), KINDS.map((kind) => SHELVES[kind].table), Array.from(STOCK), Object.values(SHELVES.note.aka), Object.entries(SHELVES.novel.aka), Array.from(KINDS)].map((list) => list.sort());
export const sorted = () => { const all = KINDS.filter((kind) => kind !== "late"); all.sort(); all.length = 1; return { all }; };\n`,
  "what an app does with such a table": `const byName = new Map<string, Kind>();
for (const kind of KINDS) for (const name of SHELVES[kind].aka) byName.set(name, kind);
export const ranks = Object.fromEntries(KINDS.map((kind) => [kind, SHELVES[kind].rank]));
export const isShelf = (x: string) => (STOCK as string[]).includes(x) || x in SHELVES;
export const kindOf = (table: string) => { const found = Object.entries(SHELVES).find(([, shelf]) => shelf.table === table); return found?.[0]; };
export const url = (kind: Kind, id: string) => SHELVES[kind].url(id);
export const one = query({ args: { kind: v.string(), id: v.string() }, handler: async (ctx, { kind, id }) => { const shelf = SHELVES[kind as Kind]; const table = SHELVES[kind as Kind].table; const at = ctx.db.normalizeId(table, id); const row = at && (await ctx.db.get(at)); return row ? shelf.url(id) + shelf.rank : null; } });
export { KINDS, type Kind };\n`,
  "a function that it may not have": `export const say = (kind: Kind) => (SHELVES[kind] as { say?: (x: string) => string }).say?.("x");\n`,
  "as validators": "export const kinds = v.union(...KINDS.map((kind) => v.literal(kind)));\n",
};
export const reading = (use: string): string => KEPT + use;

/** What an item names, up to three: each text, and why it is not read. */
export const named = (message: string): [text: string, why: string][] => {
  const all = / Not converted(?:, the first three)?: (.*)$/s.exec(message)?.[1] ?? "";
  return [...all.matchAll(/(?:^|; )`(.*?)` \([^ ]+:\d+\)(?:, so the tables of `for \(.*?\)` are not known for sure)?(?:: ([^;]*?))?(?=; `|\. |\.?$)/gs)].map((m) => [m[1]!, m[2] ?? ""]);
};

/** Lists and loops that stay: the source, what its item names, and why. (`./k`: the file with `SHELVES`.) */
export const REFUSED: Record<string, readonly [source: string, at: string, why: RegExp]> = {
  // What the list is.
  "a list that a function gives": [`${NEW}const stock = () => ["docs", "audit"] as const;\nconst LIST = stock();\n${LOOP}`, "stock()", /what a call gives is not worked out/],
  "a list out of `process.env`": [`${env}${NEW}const LIST = (process.env.TABLES ?? "docs").split(",") as "docs"[];\n${LOOP}`, `(process.env.TABLES ?? "docs").split(",")`, /what a call gives is not worked out/],
  "one name out of `process.env`": [`${env}${NEW}const LIST = ["docs", process.env.MORE as "audit"] as const;\n${LOOP}`, "process.env.MORE", /only its type is there/],
  "a name that stands for a text": [`${NEW}const LAST = "audit";\nconst LIST = ["docs", LAST] as const;\n${LOOP}`, "LAST", /a name of a text/],
  "a list that is not `as const`": [`${NEW}const LIST: ("docs" | "audit")[] = ["docs", "audit"];\n${LOOP}`, `LIST: ("docs" | "audit")[] = ["docs", "audit"]`, /not written `as const`/],
  "a variable that may be another": [`${NEW}let LIST = ["docs", "audit"] as const;\n${LOOP}`, "LIST", /not a constant of a module/],
  "a list of which only the type is there": [`import { LIST } from "guards/lists";\n${NEW}${LOOP}`, "LIST", /only its type is there/],
  "an object with a key that is worked out": [`${NEW}const KEY: string = "a";\nconst BY = { [KEY]: "docs", b: "audit" } as const;\nconst LIST = Object.values(BY) as ("docs" | "audit")[];\n${LOOP}`, `[KEY]: "docs"`, /no plain member/],
  "an object with a getter": [`${NEW}const BY = { a: "docs", get b() { return "audit" as const; } } as const;\nconst LIST = Object.values(BY);\n${LOOP}`, `get b() { return "audit" as const; }`, /no plain member/],
  "a member that is worked out": [`${env}${NEW}const BY = { a: { to: "docs" }, b: { to: process.env.TO as "audit" } } as const;\nconst LIST = Object.values(BY).map((x) => x.to);\n${LOOP}`, "process.env.TO", /only its type is there/],
  "a `map` that does more than read": [`${NEW}const BY = { a: "docs", b: "audit" } as const;\nconst LIST = Object.values(BY).map((x) => { console.log(x); return x; });\n${LOOP}`, "(x) => { console.log(x); return x; }", /not an arrow that only gives a member/],
  "a `map` by a function of the app": [`${NEW}const same = (x: "docs" | "audit") => x;\nconst LIST = Object.values({ a: "docs", b: "audit" } as const).map(same);\n${LOOP}`, `Object.values({ a: "docs", b: "audit" } as const).map(same)`, /what a call gives is not worked out/],
  "an `Object` of the app's own": [`${NEW}const Object = { keys: (_: unknown) => ["audit"] as "audit"[] };\nconst LIST = Object.keys({ docs: 1 } as const);\n${LOOP}`, "Object.keys({ docs: 1 } as const)", /what a call gives is not worked out/],
  "a list written in the loop that is not `as const`": [`${NEW}for (const table of ["docs", "audit"]) ${REG}\n`, `["docs", "audit"]`, /not written `as const`/],
  "an object": [`${NEW}const LIST = { docs: 1 } as const;\n${LOOP}`, "LIST", /it is not a list/],
  "a list with a number": [`${NEW}const LIST = ["docs", 1] as const;\n${LOOP}`, "LIST", /not all that is in it is a text/],
  "an object that has a `toJSON`": [`${NEW}const BY = { a: { to: "docs", toJSON() { return 1; } } } as const;\nconst LIST = Object.values(BY).map((x) => x.to);\n${LOOP}`, "toJSON() { return 1; }", /no plain member/],
  "a member that every object has": [`${NEW}const BY = { a: { to: "docs" } } as const;\nconst LIST = Object.values(BY).filter((x) => x.constructor === undefined).map((x) => x.to);\n${LOOP}`, "x.constructor", /not a member of an object/],
  "a `filter` that waits": [`${NEW}const LIST = (["docs", "audit"] as const).filter(async (x) => x === "docs");\n${LOOP}`, 'async (x) => x === "docs"', /not an arrow that only gives a member/],
  "a `filter` by the place in the list": [`${NEW}const LIST = (["docs", "audit"] as const).filter((x, _i) => x === "docs");\n${LOOP}`, '(x, _i) => x === "docs"', /not an arrow that only gives a member/],
  "a member with a default": [`${NEW}const BY = { a: {}, b: { to: "audit" } } as const;\nconst LIST = (Object.values(BY) as { to?: "docs" | "audit" }[]).map(({ to = "docs" }) => to);\n${LOOP}`, 'to = "docs"', /has a default/],
  // What the loop does.
  "a condition that is not on the name": [`${env}${NEW}const LIST = ["docs", "audit"] as const;\nfor (const table of LIST) if (process.env.ON) ${REG}\n`, "process.env.ON", /only its type is there/],
  "a condition that asks a function": [`${NEW}const LIST = ["docs", "audit"] as const;\nconst is = (x: string) => x !== "docs";\nfor (const table of LIST) if (is(table)) ${REG}\n`, "is(table)", /what a call gives is not worked out/],
  "a condition that leaves none": [`${NEW}const LIST = ["docs", "audit"] as const;\nfor (const table of LIST) if (table !== "docs" && table !== "audit") ${REG}\n`, "LIST", /no table is left/],
  "a condition with an `else`": [`${NEW}const LIST = ["docs", "audit"] as const;\nfor (const table of LIST) if (table === "docs") ${REG} else console.log(table);\n`, "triggers.register(table,", /^$/],
  "a loop that does more": [`${NEW}const LIST = ["docs", "audit"] as const;\nfor (const table of LIST) { console.log(table); ${REG} }\n`, "triggers.register(table,", /^$/],
  "a loop that registers on another table": [`${NEW}const LIST = ["docs", "audit"] as const;\nconst other = "docs";\nfor (const table of LIST) triggers.register(other, ${says("x")});\n`, "triggers.register(other,", /^$/],
  "a loop in a function": [`${NEW}const LIST = ["docs", "audit"] as const;\nconst start = () => { for (const table of LIST) ${REG} };\nstart();\n`, "triggers.register(table,", /^$/],
  "a loop that waits": [`${NEW}const LIST = ["docs", "audit"] as const;\nfor await (const table of LIST) ${REG}\n`, "triggers.register(table,", /^$/],
  // What may change it.
  "a list that is added to": [`${KEPT}export const more = () => STOCK.push("docs");\n`, 'STOCK.push("docs")', /may be changed there/],
  "a list that is sorted": [`${KEPT}export const sorted = KINDS.sort();\n`, "KINDS.sort()", /may be changed there/],
  "an object whose member is set": [`${KEPT}export const turn = () => { (SHELVES.note as any).table = "docs"; };\n`, '(SHELVES.note as any).table = "docs"', /may be changed there/],
  "one that is deleted": [`${KEPT}export const drop = () => { delete (SHELVES as any).late; };\n`, "delete (SHELVES as any).late", /may be changed there/],
  "one set by another name of it": [`${KEPT}export const turn = (kind: Kind) => { const shelf: any = SHELVES[kind]; shelf.table = "docs"; };\n`, 'shelf.table = "docs"', /may be changed there/],
  "one set by a pattern": [`${KEPT}export const turn = () => { const { note }: any = SHELVES; [note.table] = ["docs"]; };\n`, "[note.table]", /may be changed there/],
  "one set in a loop": [`${KEPT}export const turn = () => { for (const shelf of Object.values(SHELVES) as any[]) shelf.table = "docs"; };\n`, 'shelf.table = "docs"', /may be changed there/],
  "one set in a callback": [`${KEPT}export const turn = () => { Object.entries(SHELVES).forEach(([, shelf]: any) => { shelf.table = "docs"; }); };\n`, 'shelf.table = "docs"', /may be changed there/],
  "one set by a helper": [`${KEPT}function set(shelf: any) { shelf.table = "docs"; }\nexport const turn = (kind: Kind) => set(SHELVES[kind]);\n`, 'shelf.table = "docs"', /may be changed there/],
  "one set by who has it from a helper": [`${KEPT}function shelfOf(kind: Kind) { return SHELVES[kind]; }\nexport const turn = () => { (shelfOf("note") as any).table = "docs"; };\n`, '(shelfOf("note") as any).table = "docs"', /may be changed there/],
  "one set in an object that has it": [`${KEPT}export const turn = (kind: Kind) => { const at: any = { kind, shelf: SHELVES[kind] }; at.shelf.table = "docs"; };\n`, 'at.shelf.table = "docs"', /may be changed there/],
  "one set by a method of such an object": [`${KEPT}export const turn = (kind: Kind) => { const at: any = { shelf: SHELVES[kind], set() { this.shelf.table = "docs"; } }; at.set(); };\n`, "shelf: SHELVES[kind]", /may be changed there/],
  "one set by `Object.assign`": [`${KEPT}export const turn = () => Object.assign(SHELVES.note, { table: "docs" });\n`, 'Object.assign(SHELVES.note, { table: "docs" })', /may be changed there/],
  "one that a package is given": [`import { keep } from "guards";\n${KEPT}export const kept = keep(KINDS);\n`, "keep(KINDS)", /may be changed there/],
  "one of a module that is taken whole": [`import * as all from "./k";\n${KEPT}export const kept = () => all;\n`, "all", /has the whole module/],
  "one that a callback is given beside its element": [`${KEPT}export const turn = () => KINDS.map((_k, _i, all) => all.pop());\n`, "KINDS.map((_k, _i, all) => all.pop())", /may be changed there/],
  "one whose own function may set it": [`${NEW}const BY = { a: { to: "docs", set(this: any) { this.to = "audit"; } } } as const;\nconst LIST = Object.values(BY).map((x) => x.to);\nexport const turn = () => BY.a.set();\n${LOOP}`, "BY.a.set()", /may be changed there/],
  "a member of one that is deleted": [`${KEPT}export const drop = () => { delete (SHELVES as any).note.rank; };\n`, 'delete (SHELVES as any).note.rank', /may be changed there/],
  "one in the rest of a pattern": [`${KEPT}export const turn = () => { const { late: _, ...rest }: any = SHELVES; rest.note.table = "docs"; };\n`, '...rest', /may be changed there/],
  "one in a `Set`": [`${KEPT}export const turn = () => new Set<any>(Object.values(SHELVES)).forEach((shelf) => { shelf.table = "docs"; });\n`, 'new Set<any>(Object.values(SHELVES))', /may be changed there/],
  "one that is found": [`${KEPT}export const turn = () => { (KINDS.map((kind) => SHELVES[kind]).find((x) => x.rank) as any).table = "docs"; };\n`, '(KINDS.map((kind) => SHELVES[kind]).find((x) => x.rank) as a', /may be changed there/],
  "one of those that are left": [`${KEPT}export const turn = () => { (Object.values(SHELVES).filter(Boolean)[0] as any).table = "docs"; };\n`, '(Object.values(SHELVES).filter(Boolean)[0] as any).table', /may be changed there/],
  "one of those of a `flatMap`": [`${KEPT}export const turn = () => { (KINDS.flatMap((kind) => SHELVES[kind])[0] as any).table = "docs"; };\n`, '(kind) => SHELVES[kind]', /may be changed there/],
  "one that an object of the app asks a function for": [`${KEPT}const bag = { find: <T>(f: (kind: Kind) => T) => f("note") };\nexport const turn = () => { (bag.find((kind) => SHELVES[kind]) as any).table = "docs"; };\n`, '(kind) => SHELVES[kind]', /may be changed there/],
  "one set by the rest of a callback": [`${KEPT}export const turn = () => STOCK.forEach((...all: any[]) => { all[2].pop(); });\n`, 'STOCK.forEach((...all: any[]) => { all[2].pop(); })', /may be changed there/],
  "one set by the `arguments` of a callback": [`${KEPT}export const turn = () => STOCK.forEach(function () { arguments[2].pop(); });\n`, 'STOCK.forEach(function () { arguments[2].pop(); })', /may be changed there/],
  "one set by the `arguments` of a helper": [`${KEPT}function set(_shelf: unknown) { arguments[0].table = "docs"; }\nexport const turn = () => set(SHELVES.note);\n`, 'set(SHELVES.note)', /may be changed there/],
  "one set by the rest of a helper": [`${KEPT}function set(...all: any[]) { all[0].table = "docs"; }\nexport const turn = () => set(SHELVES.note);\n`, 'set(SHELVES.note)', /may be changed there/],
  "one that a helper is given after a spread": [`${KEPT}function set(_a: number, _b: number, shelf: any) { shelf.table = "docs"; }\nconst two = [1, 2] as const;\nexport const turn = () => set(...two, SHELVES.note);\n`, 'set(...two, SHELVES.note)', /may be changed there/],
  "one that is given to a function which may be another": [`${KEPT}let set = (_shelf: any): void => {};\nexport const start = () => { set = (shelf) => { shelf.table = "docs"; }; };\nexport const turn = () => set(SHELVES.note);\n`, 'set(SHELVES.note)', /may be changed there/],
  "one set by a function that a tag is": [`${KEPT}const at: any = { shelf: SHELVES.note, set: function (this: any) { this.shelf.table = "docs"; } };\nexport const turn = () => at.set\`\`;\n`, 'at.set``', /may be changed there/],
  "one set by a function that the object is given": [`${KEPT}function set(this: any) { this.shelf.table = "docs"; }\nexport const turn = () => { const at = { shelf: SHELVES.note, set }; at.set(); };\n`, 'at.set()', /may be changed there/],
  "one that a copy is made of by a function": [`${KEPT}export const turn = () => Array.from(Object.values(SHELVES), (shelf: any) => { shelf.table = "docs"; });\n`, 'Array.from(Object.values(SHELVES), (shelf: any) => { shelf', /may be changed there/],
  "one that a text is made of by a function": [`${KEPT}export const turn = () => JSON.stringify(SHELVES, (_key, shelf) => { shelf.table = "docs"; return shelf; });\n`, 'JSON.stringify(SHELVES, (_key, shelf) => { shelf', /may be changed there/],
  "one that a variable keeps": [`${KEPT}let last: any;\nexport const turn = () => { last = SHELVES.note; };\nexport const more = () => { last.table = "docs"; };\n`, 'last = SHELVES.note', /may be changed there/],
  "one that is thrown": [`${KEPT}export const turn = () => { throw SHELVES.note; };\n`, 'throw SHELVES.note', /may be changed there/],
  "one from a helper that goes on": [`${KEPT}function shelfOf(kind: Kind) { return SHELVES[kind]; }\nexport const all = { shelfOf };\n`, 'shelfOf', /may be changed there/],
  "one from a helper whose module is taken whole": [`${KEPT}import * as own from "./self";\nexport function shelfOf(kind: Kind) { return SHELVES[kind]; }\nexport const kept = () => own;\n`, 'own', /may be changed there/],
  "one in an object under a key that is worked out": [`${KEPT}export const turn = (kind: Kind) => { const at: any = { [kind]: SHELVES.note }; at.note.table = "docs"; };\n`, "[kind]: SHELVES.note", /may be changed there/],
  "one in an object that has all of it": [`${KEPT}export const turn = () => { const at: any = { ...SHELVES, more: 1 }; at.note.table = "docs"; };\n`, "at.note.table = ", /may be changed there/],
  "one in a list that has all of it": [`${KEPT}export const turn = () => { const all: any[] = [...Object.values(SHELVES), 1]; all[0].table = "docs"; };\n`, "all[0].table = ", /may be changed there/],
  "one that is emptied by its length": [`${KEPT}export const turn = () => { STOCK.length = 0; };\n`, "STOCK.length = 0", /may be changed there/],
  "one that a method of a list is called on": [`${KEPT}export const turn = () => { const add: any = STOCK.push; add.call(STOCK, "docs"); };\n`, 'add.call(STOCK, "docs")', /may be changed there/],
  "a default that is then changed": [`${KEPT}export const turn = (from: any = KINDS) => { from.pop(); };\n`, "from.pop()", /may be changed there/],
  "a default whose parameter is set again": [`${KEPT}export const turn = (from: readonly Kind[] | null = KINDS) => { from = null; return from; };\n`, "from = null", /may be changed there/],
  "a default in a pattern that is then changed": [`${KEPT}export const turn = ({ from = SHELVES }: any) => { from.note.table = "docs"; };\n`, "from.note.table = ", /may be changed there/],
  "one that a copy of a list has": [`${KEPT}export const turn = () => { const all: any[] = Object.values(SHELVES).slice(1); all[0].table = "docs"; };\n`, "all[0].table = ", /may be changed there/],
  "one that a pair has": [`${KEPT}export const turn = () => { const all: any[] = Object.entries(SHELVES); all[0][1].table = "docs"; };\n`, "all[0][1].table = ", /may be changed there/],
  "one that a list from another has": [`${KEPT}export const turn = () => { const all: any[] = Array.from(Object.values(SHELVES)); all.reverse()[0].table = "docs"; };\n`, "all.reverse()", /may be changed there/],
  "a list in a member that is added to": [`${KEPT}export const turn = () => { (SHELVES.note.aka as unknown as string[]).push("x"); };\n`, "(SHELVES.note.aka as unknown as string[]).push(", /may be changed there/],
  "one asked by a method of every object": [`${KEPT}export const turn = () => (SHELVES as any).valueOf().note;\n`, "(SHELVES as any).valueOf()", /may be changed there/],
  "a default that becomes a member of a class": [`${KEPT}class Desk { constructor(readonly from: any = KINDS) {} }\nexport const turn = () => new Desk().from.pop();\n`, "readonly from: any = KINDS", /may be changed there/],
};
