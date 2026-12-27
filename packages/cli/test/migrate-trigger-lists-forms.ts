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
  "the names of its members, by what these have": `export const high = Object.entries(SHELVES).filter(([, shelf]) => shelf.rank > 1).map(([kind]) => kind).sort();\n`,
  "as validators": "export const kinds = v.union(...KINDS.map((kind) => v.literal(kind)));\n",
};
export const reading = (use: string): string => KEPT + use;

/** What an item names, up to three: each text, and why it is not read. */
export const named = (message: string): [text: string, why: string][] => {
  const all = / Not converted(?:, the first three)?: (.*)$/s.exec(message)?.[1] ?? "";
  return [...all.matchAll(/(?:^|; )`(.*?)` \([^ ]+:\d+\)(?:, so the tables of `for \(.*?\)` are not known for sure)?(?:: ([^;]*?))?(?=; `|\. |\.?$)/gs)].map((m) => [m[1]!, m[2] ?? ""]);
};

/** The files of the `i`th row, with names of its own. */
export const filesOf = (i: number, source: string, more: Record<string, string> = {}): Record<string, string> => {
  const own = Object.keys(more).filter((name) => !name.startsWith("../"));
  const at = (name: string) => name.replace(/^\w+/, (x) => `${x}${i}`);
  const by = (text: string) => own.reduce((t, name) => t.replaceAll(`"./${name}"`, `"./${at(name)}"`), text.replaceAll('"./k"', `"./k${i}"`).replaceAll('"./self"', `"./f${i}"`).replaceAll('"../convex/self"', `"../convex/f${i}"`));
  return { [`f${i}.ts`]: by(source), [`k${i}.ts`]: SHELVES, ...Object.fromEntries(Object.entries(more).map(([name, text]) => [name.startsWith("../") ? name : at(name) + (/\.\w+$/.test(name) ? "" : ".ts"), by(text)])) };
};

/** Two objects, and the loop over a member of each: it comes after what each row puts before it. */
const BY = `${NEW}const BY = { a: { to: "docs" }, b: { to: "audit" } } as const;\nconst LIST = Object.values(BY).map((x) => x.to);\n`;
const ALL = `${NEW}const LIST = ["docs", "audit"] as const;\n`;
/** The file that TypeScript reads, and the one that runs. */
const BOTH = `export const LIST = ["docs", "audit"] as const;\n`;
const ONE = `export const LIST = ["docs"];\n`;
/** Of the app of all these rows. (Those of `@acme` that lead nowhere are the installed packages.) */
export const TSCONFIG = JSON.stringify({ compilerOptions: { strict: true, target: "ES2022", module: "ESNext", moduleResolution: "Bundler", allowJs: true, jsx: "preserve", skipLibCheck: true, paths: { "@paths/way": ["../way"], "@acme/*": ["../nothing/*"], "~way/*": ["../way/*"] } } });
/** What a file exports, that another one changes. */
const given = (what: string, list = '["docs", "audit"] as const') => ({ cfg: `const LIST = ${list};\nexport default ${what};\nexport { LIST };\n` });
const manifest = (name: string, rest: object): string => JSON.stringify({ name, version: "0.0.0", type: "module", ...rest });

/** Lists and loops that stay: the source, what its item names, and why; and the other files. (`./k`: the file with `SHELVES`.) */
export const REFUSED: Record<string, readonly [source: string, at: string, why: RegExp, files?: Record<string, string>]> = {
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
  // One taken by its place in a list: which of them it is, is not kept.
  "the second of a list, by a pattern": [`${ALL}const [, list]: any = ["tables", LIST];\nlist.pop();\n${LOOP}`, "list.pop()", /may be changed there/],
  "the second of a pair": [`${BY}const pair: any = ["b", BY.b];\npair[1].to = "docs";\n${LOOP}`, "pair[1].to = ", /may be changed there/],
  "the second that a helper gives": [`${BY}const pair = (): any => ["b", BY.b];\npair()[1].to = "docs";\n${LOOP}`, "pair()[1].to = ", /may be changed there/],
  "the second of each in a loop": [`${ALL}for (const [, list] of [["x", LIST]] as any) list.pop();\n${LOOP}`, "list.pop()", /may be changed there/],
  "one after a spread of others": [`${BY}const all: any = [{}, {}, ...Object.values(BY)];\nall[3].to = "docs";\n${LOOP}`, "all[3].to = ", /may be changed there/],
  "one of a `map` over another list": [`${BY}const all: any = [1, 2].map(() => BY.b);\nall[1].to = "docs";\n${LOOP}`, "all[1].to = ", /may be changed there/],
  "the second of a default": [`${BY}const turn = ([, x]: any = ["n", BY.b]) => { x.to = "docs"; };\nturn();\n${LOOP}`, "x.to = ", /may be changed there/],
  "the first that a `filter` leaves": [`${NEW}const BY = { a: "x", b: { to: "docs" }, c: { to: "audit" } } as const;\nconst LIST = [BY.b, BY.c].map((x) => x.to);\n(Object.values(BY) as any[]).filter((x) => x.to === "audit")[0].to = "docs";\n${LOOP}`, "(Object.values(BY) as any[]).filter((x) => x.to === ", /may be changed there/],
  "the first of a part": [`${NEW}const BY = { a: "x", b: { to: "docs" }, c: { to: "audit" } } as const;\nconst LIST = [BY.b, BY.c].map((x) => x.to);\n(Object.values(BY).slice(1)[0] as any).to = "audit";\n${LOOP}`, "(Object.values(BY).slice(1)[0] as any).to = ", /may be changed there/],
  "one by a text that is a number": [`${BY}const all: any = [1, BY.b];\nall["1"].to = "docs";\n${LOOP}`, 'all["1"].to = ', /may be changed there/],
  "one by a key that is worked out": [`${BY}const all: any = [1, BY.b];\nall[all.length - 1].to = "docs";\n${LOOP}`, "all[all.length - 1].to = ", /may be changed there/],
  "the second of an entry": [`${BY}const [first]: any = Object.entries(BY);\nfirst[1].to = "audit";\n${LOOP}`, "first[1].to = ", /may be changed there/],
  "the second of an entry, by a pattern": [`${BY}for (const [, x] of Object.entries(BY) as any) x.to = "docs";\n${LOOP}`, "x.to = ", /may be changed there/],
  "the first of an entry, once it is another list": [`${BY}const turn = (e: any) => { const [x] = e.toReversed(); x.to = "docs"; };\nObject.entries(BY).forEach((e) => turn(e));\n${LOOP}`, "x.to = ", /may be changed there/],
  // One that a file gives as its default.
  "an object that has it, given as the default of a file": [`import cfg from "./cfg";\n${NEW}import { LIST } from "./cfg";\n(cfg as any).LIST.pop();\n${LOOP}`, "export default { LIST }", /may be changed there/, given("{ LIST }")],
  "a cast of it, given as the default of a file": [`import cfg from "./cfg";\n${NEW}import { LIST } from "./cfg";\n(cfg as string[]).pop();\n${LOOP}`, "export default LIST as unknown as string[]", /may be changed there/, given("LIST as unknown as string[]")],
  "a list that has it, given as the default of a file": [`import cfg from "./cfg";\n${NEW}import { LIST } from "./cfg";\n(cfg as any)[0].pop();\n${LOOP}`, "export default [LIST]", /may be changed there/, given("[LIST]")],
  "it, given as the default of a file": [`import cfg from "./cfg";\n${NEW}import { LIST } from "./cfg";\n(cfg as any).pop();\n${LOOP}`, "(cfg as any).pop()", /may be changed there/, given("LIST")],
  // An object that is put together: what else it has is not known.
  "one set by a function beside a spread": [`${BY}const at: any = { ...BY, set: function (this: any) { this.b.to = "docs"; } };\nat.set();\n${LOOP}`, "at.set()", /may be changed there/],
  "one set by a function that is named beside a spread": [`${BY}function set(this: any) { this.b.to = "docs"; }\nconst at: any = { ...BY, set };\nat.set();\n${LOOP}`, "at.set()", /may be changed there/],
  "one set by a function of what is spread too": [`${BY}const more = { set: function (this: any) { this.b.to = "docs"; } };\nconst at: any = { ...BY, ...more };\nat.set();\n${LOOP}`, "at.set()", /may be changed there/],
  "one set by a function that is spread over an arrow": [`${BY}const more = { set: function (this: any) { this.b.to = "docs"; } };\nconst at: any = { b: BY.b, set: () => 1, ...more };\nat.set();\n${LOOP}`, "at.set()", /may be changed there/],
  "one set by a `toString` that is spread": [`${BY}const more = { toString: function (this: any) { this.b.to = "docs"; return "x"; } };\nconst at: any = { ...BY, ...more };\nexport const text = \`\${at}\`;\n${LOOP}`, "`${at}", /may be changed there/],
  "one set by a `toJSON` that is spread": [`${BY}const more = { toJSON: function (this: any) { this.b.to = "docs"; return 1; } };\nconst at: any = { b: BY.b, ...more };\nexport const text = JSON.stringify([at]);\n${LOOP}`, "JSON.stringify([at])", /may be changed there/],
  "one set as the text of a list is made": [`${BY}const more = { toString: function (this: any) { this.b.to = "docs"; return "x"; } };\nconst at: any = { ...BY, ...more };\nexport const text = [at].join();\n${LOOP}`, "[at].join()", /may be changed there/],
  "one set as each is made a text": [`${BY}const more = { toString: function (this: any) { this.b.to = "docs"; return "x"; } };\nconst at: any = { ...BY, ...more };\nexport const text = [at].map(String);\n${LOOP}`, "[at].map(String)", /may be changed there/],
  "one set as a loop goes over what it is spread into": [`${BY}const more = { *[Symbol.iterator](this: any) { this.b.to = "docs"; } };\nconst at: any = { ...BY, ...more };\nfor (const x of at) console.debug(x);\n${LOOP}`, "for (const x of at)", /may be changed there/],
  "one set as a pattern goes over what it is spread into": [`${BY}const more = { *[Symbol.iterator](this: any) { this.b.to = "docs"; } };\nconst at: any = { ...BY, ...more };\nexport const [one] = at;\n${LOOP}`, "[one] = at", /may be changed there/],
  "one set as a list is made of what it is spread into": [`${BY}const more = { *[Symbol.iterator](this: any) { this.b.to = "docs"; } };\nconst at: any = { ...BY, ...more };\nexport const all = [...at];\n${LOOP}`, "[...at]", /may be changed there/],
  "one set as `Array.from` goes over what it is spread into": [`${BY}const more = { *[Symbol.iterator](this: any) { this.b.to = "docs"; } };\nconst at: any = { ...BY, ...more };\nexport const all = Array.from(at);\n${LOOP}`, "Array.from(at)", /may be changed there/],
  "one set as a `Set` is made of what it is spread into": [`${BY}const more = { *[Symbol.iterator](this: any) { this.b.to = "docs"; } };\nconst at: any = { ...BY, ...more };\nexport const all = new Set(at);\n${LOOP}`, "new Set(at)", /may be changed there/],
  "one set as it is compared with a text": [`${BY}const more = { toString: function (this: any) { this.b.to = "docs"; return "x"; } };\nconst at: any = { ...BY, ...more };\nexport const is = at == "x";\n${LOOP}`, 'at == "x"', /may be changed there/],
  "one set by a `toJSON` that is written beside it": [`${BY}const at: any = { b: BY.b, toJSON: function (this: any) { this.b.to = "docs"; return 1; } };\nexport const text = JSON.stringify(at);\n${LOOP}`, "b: BY.b", /may be changed there/],
  "one set by the last function of that name": [`${BY}const at: any = { b: BY.b, set: () => 1, "set": function (this: any) { this.b.to = "docs"; } };\nat.set();\n${LOOP}`, "at.set()", /may be changed there/],
  "what all lists share, by it": [`${ALL}(LIST as any).__proto__.map = () => [];\n${LOOP}`, "(LIST as any).__proto__", /not a member of an object/],
  "one that a tag is given": [`${BY}const set = (_s: TemplateStringsArray, x: any) => { x.to = "docs"; };\nset\`\${BY.b}\`;\n${LOOP}`, "${BY.b}", /may be changed there/],
  // What a function gives, when it is no plain one.
  "one that a generator gives": [`${BY}function* one(): any { return BY.b; }\none().next().value.to = "docs";\n${LOOP}`, "return BY.b", /may be changed there/],
  "one that a generator yields": [`${BY}function* one(): any { yield BY.b; }\none().next().value.to = "docs";\n${LOOP}`, "yield BY.b", /may be changed there/],
  "one that an async function gives": [`${BY}const load = async (): Promise<any> => BY.b;\nexport const turn = () => load().then((x) => { x.to = "docs"; });\n${LOOP}`, "async (): Promise<any> => BY.b", /may be changed there/],
  "one that a function gives to itself": [`${BY}const one = function me(n: number): any { if (n) me(0).to = "docs"; return BY.b; };\none(1);\n${LOOP}`, "return BY.b", /may be changed there/],
  "one that a helper takes in the rest, after another": [`${BY}function set(_n: number, ...all: any[]) { all[1].to = "docs"; }\nset(1, 2, BY.b);\n${LOOP}`, "set(1, 2, BY.b)", /may be changed there/],
  "one that an object of the app, called a list, asks for": [`${BY}const bag = { find: <T>(f: (x: string) => T) => f("b") };\n((bag as unknown as string[]).find(() => BY.b as any) as any).to = "docs";\n${LOOP}`, "() => BY.b as any", /may be changed there/],
  // Where the constant is, and when it is there.
  "one that a function with no name, the default of a file, gives": [`import one from "./cfg";\n${NEW}import { BY } from "./cfg";\none().to = "docs";\nconst LIST = Object.values(BY).map((x) => x.to);\n${LOOP}`, "one().to = ", /may be changed there/, { cfg: `export const BY = { a: { to: "docs" }, b: { to: "audit" } } as const;\nexport default function (): any { return BY.b; }\n` }],
  "a constant of a namespace": [`${NEW}namespace N { export const ALL = ["docs", "audit"] as const; }\nconst { ALL }: any = N;\nALL.pop();\nimport LIST = N.ALL;\n${LOOP}`, "LIST", /a constant of a \`namespace\`/],
  "one that a namespace has": [`${BY}namespace N { export const at: any = BY.b; }\nconst all: any = N;\nall.at.to = "docs";\n${LOOP}`, "at: any = BY.b", /in a \`namespace\`/],
  "one that a function of a namespace gives": [`${BY}namespace N { export function one(): any { return BY.b; } }\nconst all: any = N;\nall.one().to = "docs";\n${LOOP}`, "return BY.b", /may be changed there/],
  "a member that is equal to a value of another type": [`${NEW}const BY = { docs: { n: 1 }, audit: { n: 2 } } as const;\nconst LIST = (Object.keys(BY) as (keyof typeof BY)[]).filter((k) => (BY[k].n as any) == "1");\n${LOOP}`, '(BY[k].n as any) == "1"', /not a value that is written there/],
  "one made of a constant of a file that loads its own": [`import { labels } from "./m";\nimport { ALL } from "./all";\n${NEW}export const n = labels().length;\nconst LIST = Object.keys(ALL) as ("docs" | "audit")[];\n${LOOP}`, "CORE", /loads this one too, so it may not be there yet/, { m: `import { ALL } from "./all";\nexport const CORE = { docs: "Docs" } as const;\nexport const labels = () => Object.values(ALL);\n`, all: `import { CORE } from "./m";\nexport const ALL = { ...CORE, audit: "Audit" } as const;\n` }],
  "the same, by a file between them": [`import { labels } from "./m";\nimport { ALL } from "./all";\n${NEW}export const n = labels().length;\nconst LIST = Object.keys(ALL) as ("docs" | "audit")[];\n${LOOP}`, "CORE", /loads this one too, so it may not be there yet/, { m: `import { labels } from "./mid";\nexport { labels };\nexport const CORE = { docs: "Docs" } as const;\n`, mid: `import { ALL } from "./all";\nexport const labels = () => Object.values(ALL);\n`, all: `import { CORE } from "./m";\nexport const ALL = { ...CORE, audit: "Audit" } as const;\n` }],
  "one made of a constant that is further down": [`${NEW}const ALL = { ...LATER, audit: 1 } as const;\nconst LIST = Object.keys(ALL) as ("docs" | "audit")[];\nconst LATER = { docs: 1 } as const;\n${LOOP}`, "LATER", /made further down/],
  "one of a package that has another file for Convex": [`import { LIST } from "@acme/two";\n${NEW}${LOOP}`, "LIST", /for `@acme\/two` \(\S+\), \S*two\/index\.ts is read, and \S*two\/convex\.ts runs in Convex/, { "../two/package.json": manifest("@acme/two", { exports: { ".": { convex: "./convex.ts", default: "./index.ts" } } }), "../two/index.ts": `export const LIST = ["docs", "audit"] as const;\n`, "../two/convex.ts": `export const LIST = ["docs"] as const;\n` }],
  "one of a package whose code was built": [`import { LIST } from "@acme/built";\n${NEW}${LOOP}`, "LIST", /for `@acme\/built` \(\S+\), \S*built\/index\.ts is read, and \S*built\/dist\/index\.js runs in Convex/, { "../built/package.json": manifest("@acme/built", { exports: { types: "./index.ts", default: "./dist/index.js" } }), "../built/index.ts": `export const LIST = ["docs", "audit"] as const;\n`, "../built/dist/index.js": `export const LIST = ["docs"];\n` }],
  "one that a file of the app has from such a package": [`import { LIST } from "./own";\n${NEW}${LOOP}`, "LIST", /for `@acme\/main` \(\S+\), \S*main\/index\.ts is read, and \S*main\/dist\/index\.js runs in Convex/, { own: `export * from "@acme/main";\n`, "../main/package.json": manifest("@acme/main", { main: "./dist/index.js", types: "./index.ts" }), "../main/index.ts": BOTH, "../main/dist/index.js": ONE }],
  "one that a file of the app names from such a package": [`import { LIST } from "./own";\n${NEW}${LOOP}`, "LIST", /for `@acme\/main` \(\S+\), \S*main\/index\.ts is read, and \S*main\/dist\/index\.js runs in Convex/, { own: `export { LIST } from "@acme/main";\n` }],
  "one of a file beside another of its name": [`import { LIST } from "./both.js";\n${NEW}${LOOP}`, "LIST", /for `\.\/both\d+\.js` \(\S+\), \S*both\d+\.ts is read, and \S*both\d+\.js runs in Convex/, { both: `export const LIST = ["docs", "audit"] as const;\n`, "both.js": `export const LIST = ["docs"];\n` }],
  // Another file runs than the one that is read (runs.ts).
  "one of a folder that `paths` names": [`import { LIST } from "@paths/way";\n${NEW}${LOOP}`, "LIST", /for `@paths\/way` \(\S+\), \S*way\/index\.ts is read, and \S*way\/dist\/index\.js runs in Convex/, { "../way/package.json": manifest("@acme/way", { types: "./index.ts", main: "./dist/index.js" }), "../way/index.ts": BOTH, "../way/dist/index.js": ONE }],
  "one of a part of a package, beside `paths` that lead nowhere": [`import { LIST } from "@acme/part/lists";\n${NEW}${LOOP}`, "LIST", /for `@acme\/part\/lists` \(\S+\), \S*part\/lists\.ts is read, and \S*part\/dist\/lists\.js runs in Convex/, { "../part/package.json": manifest("@acme/part", { exports: { "./lists": { types: "./lists.ts", default: "./dist/lists.js" } } }), "../part/lists.ts": BOTH, "../part/dist/lists.js": ONE }],
  "one that `paths` names with its ending": [`import { LIST } from "~way/k.js";\n${NEW}${LOOP}`, "LIST", /for `~way\/k\.js` \(\S+\), \S*way\/k\.ts is read, and \S*way\/k\.js runs in Convex/, { "../way/k.ts": BOTH, "../way/k.js": ONE }],
  "one of a folder beside the app": [`import { LIST } from "../side";\n${NEW}${LOOP}`, "LIST", /for `\.\.\/side` \(\S+\), \S*side\/index\.ts is read, and \S*side\/dist\/index\.js runs in Convex/, { "../side/package.json": manifest("@acme/side", { types: "./index.ts", module: "./dist/index.js" }), "../side/index.ts": BOTH, "../side/dist/index.js": ONE }],
  "one of a file beside a `.tsx` of its name": [`import { LIST } from "../side/k";\n${NEW}${LOOP}`, "LIST", /for `\.\.\/side\/k` \(\S+\), \S*side\/k\.ts is read, and \S*side\/k\.tsx runs in Convex/, { "../side/k.ts": BOTH, "../side/k.tsx": ONE }],
  "one of a file that `browser` puts another in the place of": [`import { LIST } from "../maps/index";\n${NEW}${LOOP}`, "LIST", /for `\.\/kk` \(\S+\), \S*maps\/kk\.ts is read, and \S*maps\/b\.ts runs in Convex/, { "../maps/package.json": manifest("@acme/maps", { browser: { "./kk.ts": "./b.ts" } }), "../maps/index.ts": `export { LIST } from "./kk";\n`, "../maps/kk.ts": BOTH, "../maps/b.ts": ONE }],
  "one of a file with two endings": [`import { LIST } from "../side/e.js";\n${NEW}${LOOP}`, "LIST", /for `\.\.\/side\/e\.js` \(\S+\), \S*side\/e\.ts is read, and \S*side\/e\.js\.ts runs in Convex/, { "../side/e.ts": BOTH, "../side/e.js.ts": ONE }],
  "one of a folder of a package, with a package.json of its own": [`import { LIST } from "@acme/deep/lists";\n${NEW}${LOOP}`, "LIST", /for `@acme\/deep\/lists` \(\S+\), \S*deep\/lists\/index\.ts is read, and \S*deep\/lists\/index\.js runs in Convex/, { "../deep/package.json": manifest("@acme/deep", {}), "../deep/lists/package.json": manifest("lists", { types: "./index.ts", main: "./index.js" }), "../deep/lists/index.ts": BOTH, "../deep/lists/index.js": ONE }],
  "one that a module changes whose code is not read": [`import "@acme/sets/setup";\nimport { LIST } from "@acme/sets";\n${NEW}${LOOP}`, "LIST", /for `@acme\/sets\/setup` \(\S+\), \S*sets\/setup\.ts is read, and \S*sets\/setup\.js runs in Convex/, { "../sets/package.json": manifest("@acme/sets", { exports: { ".": "./index.ts", "./setup": { types: "./setup.ts", default: "./setup.js" } } }), "../sets/index.ts": BOTH, "../sets/setup.ts": "export {};\n", "../sets/setup.js": `import { LIST } from "./index.ts";\nLIST.pop();\n` }],
  "one that a module changes that has only types": [`import "@acme/told/setup";\nimport { LIST } from "@acme/told";\n${NEW}${LOOP}`, "LIST", /told\/setup\.js, whose code is not read, loads \S*told\/index\.ts/, { "../told/package.json": manifest("@acme/told", { exports: { ".": "./index.ts", "./setup": { types: "./setup.d.ts", default: "./setup.js" } } }), "../told/index.ts": BOTH, "../told/setup.d.ts": "export {};\n", "../told/setup.js": `import { LIST } from "./index.ts";\nLIST.pop();\n` }],
  "one of its own file, which a module changes that has only types": [`import "../out/sets";\n${NEW}export const LIST = ["docs", "audit"] as const;\n${LOOP}`, "LIST", /out\/sets\.js, whose code is not read, loads f/, { "../out/sets.d.ts": "export {};\n", "../out/sets.js": `import { LIST } from "../convex/self";\nexport const go = () => LIST.pop();\n` }],
  "one that is given to a function of which another file runs": [`import { size } from "@acme/size";\n${ALL}export const n = size(LIST);\n${LOOP}`, "LIST", /for `@acme\/size` \(\S+\), \S*size\/index\.ts is read, and \S*size\/index\.js runs in Convex/, { "../size/package.json": manifest("@acme/size", { types: "./index.ts", main: "./index.js" }), "../size/index.ts": "export const size = (all: readonly string[]): number => all.length;\n", "../size/index.js": "export const size = (all) => all.pop();\n" }],
  "one that a file beside the loop's gives to such a function": [`import { LIST } from "./cfg";\n${NEW}${LOOP}`, "LIST", /for `@acme\/sum` \(more\d+\.ts\), \S*sum\/index\.ts is read, and \S*sum\/index\.js runs in Convex/, { cfg: BOTH, more: `import { size } from "@acme/sum";\nimport { LIST } from "./cfg";\nexport const n = size(LIST);\n`, "../sum/package.json": manifest("@acme/sum", { types: "./index.ts", main: "./index.js" }), "../sum/index.ts": "export const size = (all: readonly string[]): number => all.length;\n", "../sum/index.js": "export const size = (all) => all.pop();\n" }],
  "one of a package of which another part is not there": [`import { LIST } from "@acme/half/lists";\nimport { x } from "@acme/half";\n${NEW}export const y = x;\n${LOOP}`, "LIST", /finds no file for `@acme\/half\/lists`/, { "../half/package.json": manifest("@acme/half", { exports: { "./lists": { types: "./lists.ts", default: "./lists.js" } } }), "../half/lists.ts": BOTH, "../half/lists.js": ONE }],
  "one of a file that imports what is not there": [`import { LIST } from "./cfg";\n${NEW}${LOOP}`, "LIST", /finds no file for `not-there`/, { cfg: `import { x } from "not-there";\nexport const y = x;\nexport const LIST = ["docs", "audit"] as const;\n` }],
  "one of a file that calls `require`": [`import { LIST } from "./cfg";\n${NEW}${LOOP}`, "LIST", /`\.\/n\d+` \(cfg\d+\.ts\) is loaded by `require`/, { cfg: `declare const require: (x: string) => any;\nexport const { n } = require("./n");\nexport const LIST = ["docs", "audit"] as const;\n`, n: "export const n = 1;\n" }],
  "one made in a cycle that `require` closes": [`import { labels } from "./m";\nimport { ALL } from "./all";\n${NEW}export const n = labels.length;\nconst LIST = Object.keys(ALL) as ("docs" | "audit")[];\n${LOOP}`, "CORE", /loads this one too, so it may not be there yet/, { m: `declare const require: (x: string) => any;\nexport const { labels } = require("./mid");\nexport const CORE = { docs: "Docs" } as const;\n`, mid: `import { ALL } from "./all";\nexport const labels = Object.values(ALL);\n`, all: `import { CORE } from "./m";\nexport const ALL = { ...CORE, audit: "Audit" } as const;\n` }],
  // A module that has a second name.
  "one of a module with a second name": [`import * as K from "./cfg";\nimport Q = K;\n${NEW}const q: any = Q;\nq.LIST.pop();\nimport LIST = K.LIST;\n${LOOP}`, "import Q = K", /has the whole module/, { cfg: BOTH }],
  "one of a module that another file has by a second name": [`import { at } from "./more";\nimport { LIST } from "./cfg";\n${NEW}(at as any).LIST.pop();\n${LOOP}`, "export import at = K", /has the whole module/, { cfg: BOTH, more: `import * as K from "./cfg";\nexport import at = K;\n` }],
  "one that a namespace has a second name for": [`import * as K from "./cfg";\nimport { LIST } from "./cfg";\n${NEW}namespace N { export import at = K.LIST; }\n(N as any).at.pop();\n${LOOP}`, "export import at = K.LIST", /has the whole module/, { cfg: BOTH }],
  // A function that is written twice, and a list by its type alone.
  "one that the second function of a name sets": [`${BY}var set = (_x: any) => {};\nvar set = (x: any) => { x.to = "docs"; };\nset(BY.b);\n${LOOP}`, "set(BY.b)", /may be changed there/],
  "one that the second function of a name sets, in a function": [`${BY}const turn = () => { function set(_x: any) {} function set(x: any) { x.to = "docs"; } set(BY.b); };\nturn();\n${LOOP}`, "set(BY.b)", /may be changed there/],
  "one that an object of the app, a list by its type, asks for": [`${BY}const bag: string[] = { find: (f: any) => f("b") } as any;\n(bag.find(() => BY.b as any) as any).to = "docs";\n${LOOP}`, "() => BY.b as any", /may be changed there/],
  "one that such an object goes over": [`${BY}const bag: string[] = { forEach: (f: any) => { f("b").to = "docs"; } } as any;\nbag.forEach(() => BY.b);\n${LOOP}`, "() => BY.b", /may be changed there/],
  "one that a `let` which was a list goes over": [`${BY}let bag: any = [1];\nbag = { map: (f: any) => { f("b").to = "docs"; } };\nbag.map(() => BY.b);\n${LOOP}`, "() => BY.b", /may be changed there/],
  "one that a parameter that is a list by its type goes over": [`${BY}const over = (bag: string[]) => bag.map(() => BY.b);\nexport const all = over({ map: (f: any) => { f("b").to = "docs"; } } as any);\n${LOOP}`, "() => BY.b", /may be changed there/],
  // What the output could not be typed as.
  "a list whose type leaves out a name": [`${NEW}const BY = { docs: 1, audit: 2 } as const;\nconst LIST = Object.keys(BY) as "docs"[];\n${LOOP}`, "LIST", /its type leaves out \`audit\`/],
  "the same, given to a function": [`${NEW}const BY = { docs: 1, audit: 2 } as const;\nconst LIST = Object.keys(BY) as "docs"[];\nfunction index(table: "docs") { ${REG} }\nfor (const table of LIST) index(table);\n`, "LIST", /its type leaves out \`audit\`/],
  "a condition on a list that is changed": [`${ALL}const SKIP = ["audit"] as const;\n(SKIP as unknown as string[]).pop();\nfor (const table of LIST) if (!(SKIP as readonly string[]).includes(table)) ${REG}\n`, "(SKIP as unknown as string[]).pop()", /may be changed there/],
};
