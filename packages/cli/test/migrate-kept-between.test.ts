// `ember migrate convex` (#598, #238): what a call leaves for the next one in a place that has no name of its own: a field of a
// function or of an enum by another name, an object or a function that a package made as the module loaded, a value of the module
// that a builder's function in `ctx` changes. In Convex each call starts with the module as it was written. One isolate of Ember
// serves several shards, so each row here is run as two calls of one isolate, of two tenants that have a row by the same id: the
// second gets what the first left, or its call throws where the value is frozen. The rows of one table are the files of one app.
import { beforeAll, describe, expect, it } from "vitest";
import type { MigrateResult } from "../src/migrate/index.ts";
import { load, type Outcome, runConvex, runEmber } from "./convex-sim.ts";
import { migrateFiles } from "./migrate-oracle.ts";

const HEAD = `import { action, query, type QueryCtx } from "./_generated/server";
type Book = { _id: string; _creationTime: number; title: string; pages: number };
async function book(ctx: QueryCtx, id: string): Promise<Book> { return (await ctx.db.get(id as never)) as unknown as Book; }
`;
const q = (body: string) => `export const f = query({ args: {}, handler: async (ctx: QueryCtx, { id }: { id: string }) => { const b = await book(ctx, id); ${body} } });\n`;
const PKG = 'import { memoize, once, Shelf } from "some-shelf";\n';
/** A query by a builder that puts `ctx` there; `rest`: what is beside it. */
const by = (rest: string, ctx: string, body: string, name = "ctx") => `import { customCtx, customQuery } from "convex-helpers/server/customFunctions";\n${rest}\nconst mine = customQuery(query, customCtx(async (_: QueryCtx) => (${ctx})));\nexport const f = mine({ args: {}, handler: async (${name}, { id }: { id: string }) => { const b = await book(ctx as never, id); ${body} } });\n`;

/** Each gives the second tenant what the first one left. */
const REFUSED: Record<string, string> = {
  // 1. A field of a function, by any name of it.
  "a field of a function, by a cast": `function label() { return "x"; }\n${q("const own = label as any; own.last ??= b.title; return own.last;")}`,
  "a field of a function, by a name of the module": `const label = () => "x";\nconst own: any = label;\n${q("own.last ??= b.title; return own.last;")}`,
  "a field of a function, by a parameter": `const label = () => "x";\nfunction kept(of: any, to: string) { return (of.last ??= to); }\n${q("return kept(label, b.title);")}`,
  "a field of a function, by a parameter with its type": `const label = () => "x";\nfunction kept(of: () => string, to: string) { return ((of as any).last ??= to); }\n${q("return kept(label, b.title);")}`,
  "a field of a function, by one that gives it": `const label = () => "x";\nconst get = () => label;\n${q("const own = get() as any; own.last ??= b.title; return own.last;")}`,
  "a field of one of two functions": `const label = () => "x";\nconst other = () => "y";\n${q("const own = (id ? label : other) as any; own.last ??= b.title; return own.last;")}`,
  "a field of a function of a table": `const ALL: Record<string, () => string> = { "books:0": () => "x" };\n${q("const own = ALL[id]!; (own as any).last ??= b.title; return (own as any).last;")}`,
  "a field of a function, by Object.assign": `const label = () => "x";\n${q('const was = (label as any).last; Object.assign(label, { last: b.title }); return was ?? "none";')}`,
  "a field of a function, by Object.defineProperty": `const label = () => "x";\n${q('const was = (label as any).last; if (!was) Object.defineProperty(label, "last", { value: b.title }); return was ?? "none";')}`,
  "a list in a field of a function": `const label = () => "x";\n(label as any).all = [];\n${q("const own = label as any; own.all.push(b.title); return own.all.length;")}`,
  "a field of a function, by a member of what a function is given": `const label = () => "x";\nconst kept = ({ of, to }: any) => (of.last ??= to);\n${q("return kept({ of: label, to: b.title });")}`,
  "a field of a function, in an object of the call with no type": `const label = () => "x";\n${q("const all: any = { label }; return (all.label.last ??= b.title);")}`,
  "a field of a function, of a list that is gone over": `const label = () => "x";\n${q('let out = ""; for (const own of [label] as any[]) out += own.last ??= b.title; return out;')}`,
  "a field of a function, by the callback of `map`": `const label = () => "x";\n${q("return [label].map((own: any) => (own.last ??= b.title));")}`,
  "a field of a class": `class Label {}\n${q("const own = Label as any; own.last ??= b.title; return own.last;")}`,
  "a field of a package's function": PKG + q("(once as any).last ??= b.title; return (once as any).last;"),
  // 2. A field of an enum, or of a namespace.
  "a field of an enum": `enum Kind { A = "a" }\n${q("(Kind as any).last ??= b.title; return [Kind.A, (Kind as any).last];")}`,
  "a field of an enum, by another name": `enum Kind { A = "a" }\n${q("const own = Kind as any; own.last ??= b.title; return [Kind.A, own.last];")}`,
  "a field of an enum, by a parameter": `enum Kind { A = "a" }\nconst kept = (of: any, to: string) => (of.last ??= to);\n${q("return [Kind.A, kept(Kind, b.title)];")}`,
  "a field of a namespace": `namespace Kinds { export const a = "a"; }\n${q("const own = Kinds as any; own.last ??= b.title; return [Kinds.a, own.last];")}`,
  // 3. An object that a package made.
  "a registry of schemas, which is no schema": `import { z } from "zod";\nconst Title = z.object({ title: z.string() });\nconst about = z.registry();\n${q("if (!about.has(Title)) about.add(Title, { title: b.title }); return about.get(Title)!.title;")}`,
  // 4. A function that a package made.
  "a function made by `once`": `${PKG}const title = once((x: Book) => x.title);\n${q("return title(b);")}`,
  "a function made by `memoize`": `${PKG}const title = memoize((_id: string, x: Book) => x.title);\n${q("return title(id, b);")}`,
  "a function made by `once`, that is given only a text of the call": `${PKG}const upper = once((s: string) => s.toUpperCase());\n${q("return upper(b.title);")}`,
  "a function made by `once`, given to `map`": `${PKG}const title = once((x: Book) => x.title);\n${q("return [b].map(title);")}`,
  "a function made by `once`, given to a function of the app": `${PKG}const title = once((x: Book) => x.title);\nconst use = (g: (x: Book) => string, x: Book) => g(x);\n${q("return use(title, b);")}`,
  "a function made by `once`, by another name": `${PKG}const title = once((x: Book) => x.title);\n${q("const g = title; return g(b);")}`,
  "a function made by `once`, in an object of the call": `${PKG}const title = once((x: Book) => x.title);\n${q("const all = { title }; return all.title(b);")}`,
  "a function made by `once`, in an object of the module": `${PKG}const ALL = { title: once((x: Book) => x.title) };\n${q("return ALL.title(b);")}`,
  "a function made by `once`, by `call`": `${PKG}const title = once((x: Book) => x.title);\n${q("return title.call(null, b);")}`,
  "a function made by `once`, in a function of the app": `${PKG}const memo = (g: (x: Book) => string) => once(g);\nconst title = memo((x) => x.title);\n${q("return title(b);")}`,
  "a function made by `once`, on one of two ways": `${PKG}const plain = (x: Book) => x.title;\nconst title = "a" + 1 ? once(plain) : plain;\n${q("return title(b);")}`,
  "a function made by `once`, put in a variable as the module loads": `${PKG}let title: (x: Book) => string;\ntitle = once((x: Book) => x.title);\n${q("return title(b);")}`,
  "a function made by `once`, in a static field": `${PKG}class Of { static title = once((x: Book) => x.title); }\n${q("return Of.title(b);")}`,
  "a function made by `once`, behind one of the app": `${PKG}function make() { const g = once((x: Book) => x.title); return (x: Book) => g(x); }\nconst title = make();\n${q("return title(b);")}`,
  "a function made by the default of a package": `import lib from "some-shelf";\nconst title = lib.once((x: Book) => x.title);\n${q("return title(b);")}`,
  "a function made by `once`, that is given a function of the call": `${PKG}const run = once((g: () => string) => g());\n${q("return run(() => b.title);")}`,
  "a function made by `once`, that is given `ctx`": `${PKG}const load = once((ctx: QueryCtx, id: string) => book(ctx, id));\n${q("return [b.title, (await load(ctx, id)).title];").replace("[b.title, ", "[").replace("const b = await book(ctx, id); ", "")}`,
  "the cache of a function that a package made": `${PKG}const size = memoize((s: string) => s.length);\n${q("size.cache.set(b.title, 1); return size.cache.size;")}`,
  "what a function made by `once` answers for all": `${PKG}const all = once(() => [] as string[]);\n${q("all().push(b.title); return all().length;")}`,
  "a function made by `once`, of a list that is gone over": `${PKG}const ALL = [once((x: Book) => x.title)];\n${q("let out = \"\"; for (const g of ALL) out += g(b); return out;")}`,
  "a function made by `once`, taken out of an object of the module": `${PKG}const ALL = { title: once((x: Book) => x.title) };\n${q("const { title } = ALL; return title(b);")}`,
  "a function made by `once`, of a map": `${PKG}const ALL = new Map([["books:0", once((x: Book) => x.title)]]);\n${q("const g = ALL.get(id)!; return g(b);")}`,
  "a function made by `once`, put in a list as the module loads": `${PKG}const ALL: Array<(x: Book) => string> = [];\nALL.push(once((x: Book) => x.title));\n${q("const g = ALL[0]!; return g(b);")}`,
  "a function made by `once`, of an instance of a class of the app": `${PKG}class Of { title = once((x: Book) => x.title); }\nconst of = new Of();\n${q("const g = of.title; return g(b);")}`,
  "a function made by `once`, of an object that a function of the app makes": `${PKG}const make = () => ({ title: once((x: Book) => x.title) });\nconst ALL = make();\n${q("const g = ALL.title; return g(b);")}`,
  "a function made by `once`, behind one that is given it": `${PKG}const wrap = (g: (x: Book) => string) => (x: Book) => g(x);\nconst title = wrap(once((x: Book) => x.title));\n${q("return title(b);")}`,
  "a function made by `once`, of the global object": `${PKG}(globalThis as any).titleOf = once((x: Book) => x.title);\n${q("const { titleOf } = globalThis as any; return titleOf(b);")}`,
  "a method of an object of a package, bound to it": `${PKG}const shelf = new Shelf();\nconst add = shelf.addAll.bind(shelf);\n${q("return add([b]);")}`,
  "what a package answers by a method that asks": `${PKG}const shelf = new Shelf();\nshelf.set("books:0", { all: [] });\n${q("const at = shelf.get(id)!; at.all.push(b.title); return at.all.length;")}`,
  // The same function, by another name of what makes it.
  "a function made by `once`, which has another name": `${PKG}const keep = once;\nconst title = keep((x: Book) => x.title);\n${q("return title(b);")}`,
  "a function made by `once`, taken out of the package": `import * as lib from "some-shelf";\nconst { once: keep } = lib;\nconst title = keep((x: Book) => x.title);\n${q("return title(b);")}`,
  "a function made by `once`, of an object of the app": `${PKG}const util = { once };\nconst title = util.once((x: Book) => x.title);\n${q("return title(b);")}`,
  "a function made by `once`, of an object of the app by a string": `${PKG}const util = { keep: once };\nconst title = util["keep"]((x: Book) => x.title);\n${q("return title(b);")}`,
  "a function made by `once`, of a static field": `${PKG}class Util { static keep = once; }\nconst title = Util.keep((x: Book) => x.title);\n${q("return title(b);")}`,
  "a function made by `once`, bound": `${PKG}const keep = once.bind(null);\nconst title = keep((x: Book) => x.title);\n${q("return title(b);")}`,
  "a function made by `once`, which a function of the app is given": `${PKG}const make = (by: typeof once) => by((x: Book) => x.title);\nconst title = make(once);\n${q("return title(b);")}`,
  "a function made by `once` of `require`": `declare const require: any;\nconst { once } = require("some-shelf");\nconst title = once((x: Book) => x.title);\n${q("return title(b);")}`,
  "a function made by the module `lodash/once`": `import first from "lodash/once";\nconst title = first((x: Book) => x.title);\n${q("return title(b);")}`,
  "a function made by one of two functions of a package": `import { once, upper } from "some-shelf";\nconst keep = ("a" + 1 === "a" ? upper : once) as typeof once;\nconst title = keep((x: Book) => x.title);\n${q("return title(b);")}`,
  "a function made by `once` of a package that is required": `import lib = require("some-shelf");\nconst title = lib.once((x: Book) => x.title);\n${q("return title(b);")}`,
  // The same function, called by something else than the app.
  "a function made by `once`, given to a function of a package": `import { callWith } from "some-api";\n${PKG}const title = once((x: Book) => x.title);\n${q("return callWith(title, b);")}`,
  "a function made by `once`, in a schema that is called itself": `import { type } from "arktype";\n${PKG}const Title = type(once((s: string) => s.toUpperCase()));\n${q("return Title(b.title);")}`,
  "a function made by `once`, given to `Array.from`": `${PKG}const title = once((x: Book) => x.title);\n${q("return Array.from([b], title);")}`,
  "a function made by `once`, given to `replace`": `${PKG}const upper = once((s: string) => s.toUpperCase());\n${q("return b.title.replace(/^.*$/, upper);")}`,
  "a function made by `once`, given to `JSON.stringify`": `${PKG}const only = once((_key: string, x: any) => x);\n${q("return JSON.stringify(b.title, only);")}`,
  "a function made by `once`, of a type that may be undefined": `${PKG}const title: ((x: Book) => string) | undefined = once((x: Book) => x.title);\n${q("return title!(b);")}`,
  "a function made by `once`, asked whether it is there": `${PKG}const title: ((x: Book) => string) | undefined = "a" + 1 ? once((x: Book) => x.title) : undefined;\n${q("return title?.(b);")}`,
  "a function made by `once`, that a function of the app has": `${PKG}const make = (g: (x: Book) => string) => ({ of: (x: Book) => g(x) });\nconst title = make(once((x: Book) => x.title));\n${q("return title.of(b);")}`,
  "a function made by `once`, in a schema": `import { z } from "zod";\n${PKG}const Title = z.string().transform(once((s: string) => s.toUpperCase()));\n${q("return Title.parse(b.title);")}`,
  "a function made by `once`, in a schema that a function of the package is given": `import * as v from "valibot";\n${PKG}const Title = v.transform(once((s: string) => s.toUpperCase()));\n${q("return v.parse(Title, b.title);")}`,
  "a function made by `once`, that is given what a getter answers": `${PKG}const at = { get now() { return Math.random(); } };\nconst first = once((n: number) => n);\n${q("return first(at.now);")}`,
  // An object that a schema answers with for all.
  "the list of a `catch`": `import { z } from "zod";\nconst Tags = z.object({ tags: z.array(z.string()).catch([]) });\n${q("const all = Tags.parse(b); all.tags.push(b.title); return all.tags.length;")}`,
  "the list of a `catch`, sorted": `import { z } from "zod";\nconst Tags = z.object({ tags: z.array(z.string()).catch(["b", "c"]) });\n${q('const was = Tags.parse(b).tags.join(); Tags.parse(b).tags.reverse(); return was;')}`,
  "the list of a `catch`, turned around and used": `import { z } from "zod";\nconst Tags = z.object({ tags: z.array(z.string()).catch(["b", "c"]) });\n${q('return Tags.parse(b).tags.reverse().join();')}`,
  "one of two answers of a package, of which one is what the app put there": `${PKG}const shelf = new Shelf();\nshelf.set("books:0", { all: [] });\n${q('const at: any = id === "none" ? shelf.list() : shelf.get(id); at.all.push(b.title); return at.all.length;')}`,
  "the list of a `catch`, which has a name": `import { z } from "zod";\nconst none: string[] = [];\nconst Tags = z.object({ tags: z.array(z.string()).catch(() => none) });\n${q("const all = Tags.parse(b); all.tags.push(b.title); return all.tags.length;")}`,
  "the list of a `default` that nothing reads again": `import { z } from "zod";\nconst Tags = z.any().default([]);\n${q("const all = Tags.parse(undefined); all.push(b.title); return all.length;")}`,
  "the list in the object of a `default`": `import { z } from "zod";\nconst Tags = z.object({ tags: z.array(z.string()) }).default({ tags: [] });\n${q("const all = Tags.parse(undefined); all.tags.push(b.title); return all.tags.length;")}`,
  "the list of a `fallback`": `import * as v from "valibot";\nconst Tags = v.object({ tags: v.fallback(v.array(), []) });\n${q("const all = v.parse(Tags, b); all.tags.push(b.title); return all.tags.length;")}`,
  // A value of the module, by a name with no type.
  "a set of the module, in a parameter with no type": `const seen = new Set<string>();\nfunction remember(to: any, x: string) { to.add(x); }\n${q("remember(seen, b.title); return seen.size;")}`,
  "a list of the module, in a parameter with no type": `const seen: string[] = [];\nfunction remember(to: any, x: string) { to.push(x); }\n${q("remember(seen, b.title); return seen.length;")}`,
  "a list in a list of the module, in a parameter with no type": `const all: string[][] = [[]];\nfunction remember(to: any, x: string) { to[0].push(x); }\n${q("remember(all, b.title); return all[0]!.length;")}`,
  "a list in an object of the module that holds a set too, in a parameter with no type": `const last = { of: new Set<string>(), all: [] as string[] };\nfunction remember(to: any, x: string) { to.all.push(x); }\n${q("remember(last, b.title); return last.all.length;")}`,
  "a list in a list in an object of the module, by the callback of a method with no type": `const last = { at: new Date(0), all: [[]] as string[][] };\nfunction remember(to: any, x: string) { to.all.forEach((of: any) => { of.push(x); }); }\n${q("remember(last, b.title); return last.all[0]!.length;")}`,
  "a list in a list of the module, by the callback of a method with no type": `const all: string[][] = [[]];\nfunction remember(to: any, x: string) { to.forEach((of: any) => of.push(x)); }\n${q("remember(all, b.title); return all[0]!.length;")}`,
  "a field of what is in a list of the module, by the callback of a method with no type": `const last = { at: new Date(0), all: [{ n: "" }] };\nfunction remember(to: any, x: string) { to.all.forEach((of: any) => { of.n ||= x; }); }\n${q("remember(last, b.title); return last.all[0]!.n;")}`,
  "a list in an object of the module, given back by a function with no type": `const last = { of: new Set<string>(), all: [[]] as string[][] };\nconst first = (of: any) => of.all.at(0);\n${q("first(last).push(b.title); return last.all[0]!.length;")}`,
  "a set of the module, by a cast": `const seen = new Set<string>();\n${q("(seen as any).add(b.title); return seen.size;")}`,
  "a map in an object of the module, in a parameter with no type": `const last = { of: new Map<string, string>() };\nfunction remember(to: any, x: string) { to.of.set(x, x); }\n${q("remember(last, b.title); return last.of.size;")}`,
  // 5. A function that a builder puts in `ctx`: what cannot be frozen.
  "a set of the module, given to a function of `ctx` as `any`": by("const seen = new Set<string>();", "{ mark: (to: any, x: string) => { to.add(x); } }", "ctx.mark(seen, b.title); return seen.size;"),
  "a set of the module, in an object that a function of `ctx` is given as `any`": by("const seen = new Set<string>();", "{ mark: (x: any) => x.to.add(x.is) }", "ctx.mark({ to: seen, is: b.title }); return seen.size;"),
  "a map of the module, in an object that a function of `ctx` takes apart": by("const seen = new Map<string, string>();", "{ mark: ({ to, is }: any) => { to.set(is, is); } }", "ctx.mark({ to: seen, is: b.title }); return seen.size;"),
  "a set of the module, given to a function that has the place of one of Convex's": by("const seen = new Set<string>();", "{ meta: { mark: (to: Set<string>, x: string) => { to.add(x); } } }", "ctx.meta.mark(seen, b.title); return seen.size;"),
  "a set of the module, given to a function that `ctx.db` has not in Convex": by("const seen = new Set<string>();", "{ db: Object.assign(Object.create(_.db), { mark: (to: Set<string>, x: string) => { to.add(x); } }) }", "ctx.db.mark(seen, b.title); return seen.size;", "ctx: any"),
  "a set of the module, given to a function of `ctx`": by("const seen = new Set<string>();", "{ mark: (to: Set<string>, x: string) => { to.add(x); } }", "ctx.mark(seen, b.title); return seen.size;"),
  "a set of the module, given to one that is taken out of `ctx`": by("const seen = new Set<string>();", "{ mark: (to: Set<string>, x: string) => { to.add(x); } }", "const { mark } = ctx; mark(seen, b.title); return seen.size;"),
  "a set of the module, given to a function of a part of `ctx`": by("const seen = new Set<string>();", "{ tools: { mark: (to: Set<string>, x: string) => { to.add(x); } } }", "ctx.tools.mark(seen, b.title); return seen.size;"),
  "a set of the module, given to a function of a `ctx` without a type": by("const seen = new Set<string>();", "{ mark: (to: Set<string>, x: string) => { to.add(x); } }", "ctx.mark(seen, b.title); return seen.size;", "ctx: any"),
  "an object of the module, in what a function of `ctx` is given": by("const last = { of: new Set<string>() };", "{ mark: (x: { to: { of: Set<string> }; is: string }) => { x.to.of.add(x.is); } }", "ctx.mark({ to: last, is: b.title }); return last.of.size;"),
};
/** Nothing says that the package keeps what it is given, or answers one object to all: it converts, with one item to look at. */
const REVIEW: Record<string, string> = {
  "an object of a package, by a method whose result is used": `${PKG}const shelf = new Shelf();\n${q("const n = shelf.addAll([b]); return n;")}`,
  "an object of a package, by one that loads": `${PKG}const shelf = new Shelf();\n${q("return await shelf.load(id, b.title);")}`,
  "a part of an object of a package": `${PKG}const shelf = new Shelf();\n${q("return shelf.top.swap(b.title);")}`,
  "an object of a package, in a function that is given it": `${PKG}const shelf = new Shelf();\nconst fill = (to: Shelf, x: unknown) => to.addAll([x]);\n${q("return fill(shelf, b);")}`,
  "a method of an object of a package, by a name of its own": `${PKG}const { swap } = new Shelf().top;\n${q("return swap(b.title);")}`,
  "what a package's object answers for all": `${PKG}const shelf = new Shelf();\n${q("const all = shelf.list(); all.push(b); return all.length;")}`,
  "a function of a package that is given something of the call": `import { limitTo } from "some-api";\nconst limit = limitTo(2);\n${q("return limit(() => b.title);")}`,
  "a function of a package, given to `map`": `import { limitTo } from "some-api";\nconst limit = limitTo(2);\n${q("return [() => b.title].map(limit);")}`,
  "an object of a package that is asked, and may fill it": `${PKG}const shelf = new Shelf();\n${q("return shelf.find(id, () => b.title);").replace("find", "get")}`,
  "a function of a package, beside one that keeps nothing": `import { customAlphabet } from "nanoid";\nimport { limitTo } from "some-api";\nconst ALL = { code: customAlphabet("a", 4), limit: limitTo(2) };\n${q("const { limit } = ALL; return limit(() => b.title);")}`,
  "an object of a package that is asked by a function": `${PKG}const shelf = new Shelf();\n${q("return shelf.of(() => b.title);")}`,
  "what an object of a package answers, given something of the call": `${PKG}const shelf = new Shelf();\n${q("return shelf.part().addAll([b]);")}`,
  "a function of a package, by `call`": `import { limitTo } from "some-api";\nconst limit = limitTo(2);\n${q("return limit.call(null, () => b.title);")}`,
  "what a package's object answers, given back by a function of the app": `${PKG}const shelf = new Shelf();\nconst all = () => shelf.list();\nconst again = () => all();\n${q("again().push(b); return 1;")}`,
  "a function of a package, given to another function of it": `import { callWith, limitTo } from "some-api";\nconst limit = limitTo(2);\n${q("return callWith(limit, () => b.title);")}`,
  "a function of a package that has no members, by `call`": `import { shouter } from "some-api";\nconst shout = shouter();\n${q("return shout.call(null, b.title);")}`,
  "what a package's object answers, given back by a function that is given the object": `${PKG}const shelf = new Shelf();\nconst all = (of: Shelf) => of.list();\n${q("all(shelf).push(b); return 1;")}`,
  "a number of a package": `import { Decimal } from "some-api";\nconst whole = new Decimal(100);\n${q("return [b.title, whole.mul(b.pages).toNumber()];")}`,
  "a schema, by a method that puts it somewhere": `import { z } from "zod";\nconst Title = z.object({ title: z.string() });\nconst about = z.registry();\n${q("return !!Title.register(about, { title: b.title });")}`,
};
/** Plain data that a function of `ctx` changes: frozen, so the call that writes throws, and says so. */
const THROWS: Record<string, string> = {
  "an object of the module, given to a function of `ctx` that is not followed": by("const last = { title: \"\" };", "{ mark: (to: { title: string }, x: string) => { to.title ||= x; } }", "ctx.mark(last, b.title); return last.title;", "ctx: any"),
  "a list in a map of the module, in a parameter with no type": `const all = new Map<string, string[]>([["books:0", []]]);\nfunction remember(to: any, id: string, x: string) { to.get(id).push(x); return x; }\n${q("return remember(all, id, b.title);")}`,
};
/** Each of these answers from what its own call gave, in one isolate too. */
const LEFT: Record<string, string> = {
  "a field that a function has since the module loaded": `const label = () => "x";\n(label as any).title = "X";\nObject.assign(label, { more: 1 });\n${q("return [b.title, (label as any).title, label.name];")}`,
  "a field of a function that the call makes": q("const own = () => b.title; (own as any).last ??= b.title; return (own as any).last;"),
  "a field of a function that the call makes, by a parameter": `const kept = (of: () => string, to: string) => ((of as any).last ??= to);\n${q("return kept(() => b.title, b.title);")}`,
  "a field of an object of the call, by a name with no type": q('const own: any = {}; own.last ??= b.title; const read: any = JSON.parse("{}"); read.last ??= b.title; return [own.last, read.last];'),
  "an enum that is read": `enum Kind { A = "a", B = "b" }\n${q('return [b.title, Kind.A, Object.values(Kind), Kind["B"]];')}`,
  "a function of a package that is given what the module has": `${PKG}const KEY = "k";\nconst size = memoize((s: string) => s.length);\nconst now = once(() => 3);\n${q("const own = \"long\"; return [b.title, size(KEY), size(`${KEY}-1`), size(own), now()];")}`,
  "a function of the app that gives what a package answers": `import { upper } from "some-shelf";\nconst label = (s: string) => upper(s);\nconst loud = (s: string) => { const up = label(s); if (!up) throw new Error("none"); return up; };\nconst said = (s: string) => [s].map((x) => upper(x));\n${q("return [label(b.title), loud(b.title), said(b.title)];")}`,
  "a function of the app that makes one of a package's for each call": `${PKG}const title = (x: Book) => { const g = once((y: Book) => y.title); return g(x); };\n${q("return title(b);")}`,
  "an object of a package that is given what the module has": `${PKG}const shelf = new Shelf();\nenum Kind { A = "a" }\n${q('return [b.title, shelf.count("a"), shelf.count(Kind.A)];')}`,
  "an object of a package that is asked for what is there": `${PKG}const shelf = new Shelf();\n${q("return [b.title, shelf.has(id)];")}`,
  "a schema": `import { z } from "zod";\nconst Title = z.object({ title: z.string() });\n${q("return Title.parse({ title: b.title });")}`,
  "a schema, in a function that is given it": `import { z } from "zod";\nconst Title = z.object({ title: z.string() });\nconst check = (of: typeof Title, x: unknown) => of.parse(x);\n${q("return check(Title, { title: b.title });")}`,
  "a schema that the call makes of one of the module": `import { z } from "zod";\nconst Title = z.object({ title: z.string() });\n${q("return Title.extend({ [b.title]: z.string() }).parse({ title: b.title });")}`,
  "a schema that answers with a text of its own": `import { z } from "zod";\nconst Tags = z.object({ title: z.string().catch("none"), tags: z.array(z.string()).default([]), more: z.array(z.string()).catch(() => []) });\n${q("const all = Tags.parse({}); all.tags.push(b.title); all.more.push(b.title); return all;")}`,
  "a schema that has a list for all, which is only read": `import { z } from "zod";\nconst Tags = z.object({ tags: z.array(z.string()).catch([]) });\n${q("return [...Tags.parse(b).tags, b.title];")}`,
  "a set and a list of the module that are read, in a parameter with no type": `const all = new Set(["a"]);\nconst list = ["a"];\nconst has = (of: any, in_: any, x: string) => of.has(x) || in_.includes(x) || in_.at(0);\n${q("return [b.title, has(all, list, b.title)];")}`,
  "a function of a package that keeps nothing, in an object of the module": `import { customAlphabet } from "nanoid";\nconst ALL = { code: customAlphabet("a", 4) };\n${q("const { code } = ALL; return code(b.title.length);")}`,
  "a function of a package that keeps nothing, given to `map`": `import { customAlphabet } from "nanoid";\nconst code = customAlphabet("a", 4);\n${q("return [b.title.length].map(code);")}`,
  "a function that has one made by `once`, given what the module has": `${PKG}const make = (g: (s: string) => string) => ({ of: (s: string) => g(s) });\nconst upper = make(once((s: string) => s.toUpperCase()));\n${q("return [b.title, upper.of(\"a\")];")}`,
  "a list that a function of the module makes, by a name with no type": `const lists = { at: new Date(0), get: (k: string) => [k] };\nfunction fill(of: any, k: string, x: string) { const all = of.get(k); all.push(x); return all; }\n${q("return fill(lists, id, b.title);")}`,
  "an object of a package that is filled as the module loads": `${PKG}const shelf = new Shelf();\nconst fill = (x: unknown) => shelf.addAll([x]);\nfill("a");\n${q("return [b.title, shelf.count(\"a\")];")}`,
  "what the language has, by the global object": `const { structuredClone: copy } = globalThis;\n${q("return [copy({ title: b.title }), globalThis.JSON.stringify(b.title), globalThis.encodeURIComponent(b.title)];")}`,
  "a parser whose types are in a package of their own": `import { TurndownService } from "turndown";\nconst service = new TurndownService();\n${q("return service.turndown(b.title);")}`,
  "an id drawn by a function of a package": `import { customAlphabet } from "nanoid";\nconst code = customAlphabet("a", 4);\n${q("return code(b.title.length);")}`,
  "a logger": `import { createLogger } from "some-log";\nconst log = createLogger();\n${q("log.info(b.title); return b.title;")}`,
  "a value of the module, given to a function of `ctx` that reads it": by('const last = { title: "x" };', "{ is: (of: { title: string }, x: string) => of.title === x }", "return [ctx.is(last, b.title), b.title];"),
};
/** The types of the packages, where an app has them. */
const TYPES: Record<string, string> = {
  "some-shelf/index": `export declare class Shelf { addAll(all: unknown[]): number; part(): Shelf; find(of: unknown): boolean; of(f: () => unknown): unknown; load(k: string, x: string): Promise<string>; count(k: string): number; has(k: string): boolean; get(k: string, make?: () => unknown): { all: string[] } | undefined; set(k: string, x: { all: string[] }): void; list(): unknown[]; top: { swap(x: string): string } }
type Fn = <A extends unknown[], R>(f: (...a: A) => R) => (...a: A) => R;
export declare const once: Fn;
export declare const memoize: <A extends unknown[], R>(f: (...a: A) => R) => ((...a: A) => R) & { cache: Map<unknown, R> };
export declare function upper(s: string): string;
declare const lib: { once: Fn }; export default lib;`,
  "some-log/index": "export declare function createLogger(): { info(x: string): void };",
  "zod/index": `export interface Schema<T = any> { parse(x: unknown): T; extend(s: unknown): Schema; transform(f: (x: any) => any): Schema; catch(x: unknown): Schema<T>; default(x: unknown): Schema<T>; register(in_: Registry, about: { title: string }): Schema<T> }
export interface Registry { has(of: Schema): boolean; get(of: Schema): { title: string } | undefined; add(of: Schema, about: { title: string }): Registry }
export declare const z: { object(s: unknown): Schema<{ title: string; tags: string[]; more: string[] }>; string(): Schema<string>; array(of: unknown): Schema<string[]>; any(): Schema; registry(): Registry };`,
  "valibot/index": "interface S { type: string } export declare const object: (x: unknown) => S; export declare const array: () => S; export declare const transform: (f: (x: any) => unknown) => S; export declare const fallback: (of: S, x: unknown) => S; export declare const parse: (of: S, x: unknown) => { tags: string[] };",
  "arktype/index": "export declare function type(f: (x: any) => any): (x: unknown) => unknown;",
  "lodash/once": "export default function once<A extends unknown[], R>(f: (...a: A) => R): (...a: A) => R;",
  "@types/turndown/index": "export declare class TurndownService { turndown(x: string): string }",
  "some-api/index": "export declare class Decimal { constructor(n: number); mul(n: number): Decimal; toNumber(): number } export declare function shouter(): (s: string) => string; export declare function callWith<A, R>(f: (x: A) => R, x: A): R; export declare function limitTo(n: number): (<R>(f: () => R) => R) & { active: number }",
  "nanoid/index": "export declare function customAlphabet(from: string, size: number): (size?: number) => string;",
  "convex-helpers/server/customFunctions": "export declare function customCtx<O>(f: (ctx: any) => Promise<O>): { of: O };\nexport declare function customQuery<O>(base: unknown, by: { of: O }): (def: { args: unknown; handler: (ctx: { db: unknown; auth: unknown } & O, args: any) => unknown }) => unknown;",
};
type Fn = (...a: any[]) => any;
/** What the packages do: they keep what they are given, as the ones that these stand for do. */
const PACKAGES = () => {
  const once = (f: Fn): Fn => {
    let kept: { is: unknown } | undefined;
    return (...a) => (kept ??= { is: f(...a) }).is;
  };
  const memoize = (f: Fn) => {
    const cache = new Map<unknown, unknown>();
    return Object.assign((...a: unknown[]) => (cache.has(a[0]) ? cache.get(a[0]) : (cache.set(a[0], f(...a)), cache.get(a[0]))), { cache });
  };
  class Shelf {
    all: unknown[] = [];
    by = new Map<string, string>();
    top = ((last = "") => ({ swap: (x: string) => ([x, last] = [last, x])[0] || "none" }))();
    addAll(all: unknown[]) { return this.all.push(...all); }
    async load(k: string, x: string) { return this.by.get(k) ?? (this.by.set(k, x), x); }
    count(k: string) { return k.length; }
    at = new Map<string, unknown>();
    get(k: string, make?: Fn) { return this.at.get(k) ?? (make && (this.at.set(k, make()), this.at.get(k))); }
    set(k: string, x: unknown) { this.at.set(k, x); }
    part() { return this; }
    of(f: Fn) { return f(); }
    has(k: string) { return this.by.has(k); }
    list() { return this.all; }
  }
  /** A schema: `read` gives what it makes of a value, or `undefined` where it is not one. (`default`: a list goes through the schema, as in zod 3; an object is the one that is there but for its first level, as in zod 4.) */
  const schema = (read: Fn): Record<string, Fn> => ({
    parse: read,
    extend: () => schema((x) => x),
    transform: (f: Fn) => schema((x) => f(read(x))),
    catch: (of: unknown) => schema((x) => read(x) ?? (typeof of === "function" ? of() : of)),
    default: (of: object) => schema((x) => (x !== undefined ? read(x) : Array.isArray(of) ? read(of) : of)),
    register: () => schema(read),
  });
  const list = (x: unknown) => (Array.isArray(x) ? [...x] : undefined);
  const fields = (all: Record<string, { parse: Fn }>) => (x: any) => x && Object.fromEntries(Object.entries(all).map(([k, of]) => [k, of.parse(x[k])]));
  const text = (x: unknown) => (typeof x === "string" ? x : undefined);
  const registry = () => { const all = new Map(); return { has: (of: unknown) => all.has(of), get: (of: unknown) => all.get(of), add: (of: unknown, about: unknown) => all.set(of, about) }; };
  const base = Object.assign((def: unknown) => def, {
    use: (mw: Fn) => (def: { handler: Fn }) => ({ handler: (ctx: object, args: unknown) => def.handler({ ...ctx, ...mw(ctx).ctx }, args) }),
  });
  return {
    "./_generated/server": { query: base, action: base },
    "some-shelf": { once, memoize, Shelf, upper: (s: string) => s.toUpperCase(), default: { once } },
    "some-log": { createLogger: () => ({ info: () => undefined }) },
    zod: { z: { object: (all: never) => schema(fields(all)), string: () => schema(text), array: () => schema(list), any: () => schema((x) => x), registry } },
    valibot: { object: (all: never) => schema(fields(all)), array: () => schema(list), transform: (f: Fn) => schema(f), fallback: (of: { catch: Fn }, x: unknown) => of.catch(x), parse: (of: { parse: Fn }, x: unknown) => of.parse(x) },
    "lodash/once": { default: once },
    turndown: { TurndownService: class { turndown(x: string) { return x; } } },
    arktype: { type: (f: Fn) => f },
    "some-api": { shouter: () => (s: string) => s, callWith: (f: Fn, x: unknown) => f(x), limitTo: () => (f: Fn) => f(), Decimal: class { n: number; constructor(n: number) { this.n = n; } mul(n: number) { return { toNumber: () => this.n * n }; } } },
    nanoid: { customAlphabet: (from: string) => (n: number) => from.repeat(n) },
    "convex-helpers/server/customFunctions": { customCtx: (f: Fn) => f, customQuery: (_: unknown, f: Fn) => (def: { handler: Fn }) => ({ handler: async (ctx: object, args: unknown) => def.handler({ ...ctx, ...(await f(ctx)) }, args) }) },
  };
};
const rows = (title: string) => ({ books: [{ _id: "books:0", _creationTime: 1, title, pages: 1 }] });
const [FIRST, SECOND] = [rows("of the first"), rows("the second's")];
const args = { id: "books:0" };
/** The module, loaded once: every call of it is in one isolate. */
const isolate = (source: string) => load(source, "f", PACKAGES());
const files = (kind: string, all: Record<string, string>) => Object.values(all).map((src, i) => [`${kind}${i}.ts`, HEAD + src] as const);
const APP = Object.fromEntries([...files("refused", REFUSED), ...files("review", REVIEW), ...files("throws", THROWS), ...files("left", LEFT)]);
const typed = Object.fromEntries(Object.entries(TYPES).map(([k, text]) => [`../node_modules/${k}.d.ts`, text]));

describe.each([["with the types of the packages", typed], ["with none of them installed", {}]] as const)("kept between two calls, %s", (_, types) => {
  let r: MigrateResult;
  beforeAll(() => void (r = migrateFiles({ ...types, ...APP })), 120_000);
  const items = (file: string) => r.findings.filter((x) => x.severity === "manual" && x.file === file);

  it.each(Object.keys(REFUSED).map((k, i) => [k, `refused${i}.ts`] as const))("refused: %s", async (_, file) => {
    // The second call of an isolate does not get what Convex gives it.
    const run = isolate(APP[file]!);
    await runConvex(run, args, FIRST);
    const [there, convex] = [await runConvex(run, args, SECOND), await runConvex(isolate(APP[file]!), args, SECOND)];
    expect(convex).not.toHaveProperty("error");
    expect(there.value).not.toEqual(convex.value);
    // It is said, where the value is declared, and what names it stays as it was.
    expect(items(file).map((x) => x.code)).toContain("module-state");
    expect(r.outputs[file] ?? APP[file]).toContain("handler: async (ctx");
  });

  it.each(Object.keys(REVIEW).map((k, i) => [k, `review${i}.ts`] as const))("to look at: %s", (name, file) => {
    // (What the app writes besides may keep a function as it was.)
    if (!name.endsWith("loads")) expect(items(file)).toEqual([]);
    expect(items(file).map((x) => x.code)).not.toContain("module-state");
    expect(r.findings.filter((x) => x.file === file && x.severity === "review").map((x) => x.code)).toEqual(["package-state"]);
    if (!name.endsWith("loads")) expect(r.outputs[file]).toContain("handler: (ctx");
  });

  it.each(Object.keys(THROWS).map((k, i) => [k, `throws${i}.ts`] as const))("frozen: %s", async (_, file) => {
    expect(items(file)).toEqual([]);
    const run = isolate(r.outputs[file]!);
    const all: Outcome[] = [runEmber(run, args, FIRST), runEmber(run, args, SECOND)];
    for (const x of all) expect(x.error).toMatch(/Cannot assign to read only property|object is not extensible/);
    expect((await runConvex(isolate(APP[file]!), args, SECOND)).value).toBe("the second's");
  });

  it.each(Object.keys(LEFT).map((k, i) => [k, `left${i}.ts`] as const))("left alone: %s", async (_, file) => {
    expect(items(file)).toEqual([]);
    const run = isolate(r.outputs[file]!);
    const first = runEmber(run, args, FIRST);
    const [ember, convex] = [runEmber(run, args, SECOND), await runConvex(isolate(APP[file]!), args, SECOND)];
    for (const x of [first, ember, convex]) expect(x).not.toHaveProperty("error");
    expect(ember).toEqual(convex);
  });
});

describe("what a package made, by its name", () => {
  const of = (files: Record<string, string>) => migrateFiles(files).findings.filter((x) => x.code === "module-state" || x.code === "package-state");
  const states = (file: string) => of({ "a.ts": HEAD + file });
  const codes = (file: string) => states(file).map((x) => `${x.severity} ${x.code}`);
  const [KEPT, MAY] = [["manual module-state"], ["review package-state"]];
  it("the item says whether the package is known to keep what it is given, and names the call", () => {
    expect(states(`${PKG}const title = once((x: Book) => x.title);\n${q("return title(b);")}`).map((x) => x.message)).toEqual([expect.stringMatching(/^`title` outlives a call: .* `title\(b\)` \(a\.ts:6\) gives it something of a call, which the package keeps, and may answer to a later one\. Make it inside the function/)]);
    expect(states(`${PKG}const shelf = new Shelf();\n${q("return shelf.addAll([b]) + shelf.addAll([1]);")}`).map((x) => x.message)).toEqual([expect.stringMatching(/^`shelf` is made by a package as the module loads, and `shelf\.addAll\(\[b\]\)` \(a\.ts:6\) gives it something of a call, .* look in the package whether it keeps what it is given/)]);
  });
  it("one that a module exports as its default, without a name", () => {
    const by = (made: string, use: string) => of({ "kept.ts": `${PKG}export default ${made};\n`, "a.ts": `import kept from "./kept";\n${HEAD}${q(use)}` }).map((x) => `${x.severity} ${x.code} ${x.file}`);
    expect(by("new Shelf()", "return kept.addAll([b]);")).toEqual(["review package-state kept.ts"]);
    expect(by("new Shelf()", 'kept.set("a", { all: [b.title] }); return 1;')).toEqual(["manual module-state kept.ts"]);
    expect(by("once((x: any) => x.title)", "return kept(b);")).toEqual(["manual module-state kept.ts"]);
    expect(by("new Shelf()", 'return [b.title, kept.count("a")];')).toEqual([]);
    const shout = of({ ...typed, "kept.ts": 'import { shouter } from "some-api";\nexport default shouter();\n', "a.ts": `import kept from "./kept";\n${HEAD}class Of { say = kept; }\n${q("return new Of().say(b.title);")}` });
    expect(shout.map((x) => `${x.severity} ${x.code} ${x.file}`)).toEqual(["review package-state kept.ts"]);
  });
  it.each([
    ["an object of another module", 'import { once } from "some-shelf";\nexport const util = { once };\n', "{ util }", "util.once"],
    ["the default of another module", 'import { once } from "some-shelf";\nexport default { once };\n', "util", "util.once"],
    ["a constant of another module", 'import { once } from "some-shelf";\nexport const keep = once;\n', "{ keep }", "keep"],
    ["a constant of another module, by its namespace", 'import { once } from "some-shelf";\nexport const keep = once;\n', "* as util", "util.keep"],
    ["a name that another module exports again", 'export { once as keep } from "some-shelf";\n', "{ keep }", "keep"],
    ["a name of all that another module exports again", 'export * from "some-shelf";\n', "{ once }", "once"],
  ])("a function made by `once`: %s", (_, util, names, keep) => {
    for (const more of [typed, {}]) {
      const all = of({ ...more, "util.ts": util, "a.ts": `import ${names} from "./util";\n${HEAD}const title = ${keep}((x: Book) => x.title);\n${q("return title(b);")}` });
      expect(all.filter((x) => x.file === "a.ts").map((x) => x.severity)).toEqual(["manual"]);
    }
  });
  it("a client that is waited for is left alone in a part of it, and by a method that says that it sends", () => {
    const act = (body: string) => `import { Api } from "some-api";\nconst api = new Api("key");\nexport const g = action({ args: {}, handler: async (_ctx: any, { id }: any) => { ${body} } });\n`;
    for (const body of ["await api.users.create({ id });", "await api.send({ id });", "return await api.request(id);", "await api.users.of(id).update({ id });"]) expect(codes(act(body)), body).toEqual([]);
    for (const body of ["await api.load(id);", "return await api.wrap(id, () => id);", "return api.users.sign(id);"]) expect(codes(act(body)), body).toEqual(MAY);
    // (An object of the app that holds one is no part of a client; and of a chain it is the last call that is waited for.)
    const types = { "../node_modules/some-api/index.d.ts": "export declare class Api { constructor(key?: string); load(x: string): Promise<string> }" };
    expect(of({ ...types, "a.ts": HEAD + act("await all.api.load(id);").replace(");\n", ");\nconst all = { api: new Api() };\n") }).map((x) => `${x.severity} ${x.code}`)).toEqual(MAY);
    expect(codes(act("await api.with([1]).load(id);"))).toEqual(MAY);
  });
  it("one that sends is waited for by whoever it is given back to, unless its type says that it gives its answer at once", () => {
    const types = { "../node_modules/some-post/index.d.ts": "export declare class Post { send(x: unknown): string; mail: { send(x: unknown): Promise<string> } }" };
    const by = (body: string, more: Record<string, string>) => of({ ...more, "a.ts": `import { Post } from "some-post";\nconst post = new Post();\nexport const hooks = { go: ${body} };\n` }).map((x) => `${x.severity} ${x.code}`);
    for (const body of ["(x: string) => post.mail.send(x)", "(x: string) => { return post.mail.send(x); }", "() => post.mail.send(0)"]) for (const more of [types, {}]) expect(by(body, more), body).toEqual([]);
    expect(by("(x: string) => post.send(x)", {})).toEqual([]);
    expect(by("(x: string) => post.send(x)", types)).toEqual(MAY);
    for (const more of [types, {}]) for (const body of ["(x: string) => post.query(x)", "(x: string) => { const all = post.send(x) as any; all.push(x); }"]) expect(by(body, more), body).toEqual(MAY);
  });
  it("only the methods that are known of a package: a request's signature is checked, and nothing else is asked at once", () => {
    const act = (body: string) => `import { Stripe } from "stripe";\nconst stripe = new Stripe("key");\nexport const g = action({ args: {}, handler: async (_ctx: any, { id }: any) => { ${body} } });\n`;
    expect(codes(act('return stripe.webhooks.constructEvent(id, "a", "b").id;'))).toEqual([]);
    expect(codes(act("return stripe.webhooks.remember(id);"))).toEqual(MAY);
    expect(codes(act("stripe.webhooks.remember(id);"))).toEqual(KEPT);
  });
  it("a part of an object goes by the package that its type is of", () => {
    const types = { "../node_modules/markdown-it/index.d.ts": "export default class MarkdownIt { render(x: string): string; remember(x: string): string }", "../node_modules/some-kit/index.d.ts": 'import MarkdownIt from "markdown-it"; export declare class Kit { md: MarkdownIt }' };
    const by = (use: string) => of({ ...types, "a.ts": `import { Kit } from "some-kit";\n${HEAD}const kit = new Kit();\n${q(use)}` }).map((x) => `${x.severity} ${x.code}`);
    expect(by("return kit.md.render(b.title);")).toEqual([]);
    expect(by("return kit.md.remember(b.title);")).toEqual(MAY);
  });
  it("what is the language's has the item of the name that it is given, and no other for the global object", () => {
    const by = (from: string) => states(`const { crypto: platform } = ${from};\n${q("return [b.title, platform.getRandomValues(new Uint8Array(1))];")}`).map((x) => x.message.split(" ")[0]);
    expect(by("globalThis")).toEqual(["`platform`"]);
  });
  it("a name with no type: a method that only looks leaves a list as it is, and one that gives what is in it has it frozen", () => {
    const by = (made: string, use: string) => migrateFiles({ "a.ts": `${HEAD}const ALL = ${made};\nconst ask = (of: any, x: string) => ${use};\n${q("return [b.title, ask(ALL, b.title)];")}` }).findings.filter((x) => /-state$|^frozen/.test(x.code)).map((x) => x.code);
    for (const [made, use] of [['[["a"], ["b"]]', "of.join(x)"], ['[["a"], ["b"]]', "of.includes(x)"], ['["a", "b"]', "of.map((y: string) => y + x)"], ['{ all: ["a"], add: (x: string) => x }', "of.add(x)"]] as const) expect(by(made, use), use).toEqual([]);
    for (const use of ["of.filter((y: any) => y)", "of.some((y: any) => y)", "of.entries()"]) expect(by('[["a"], ["b"]]', use), use).toEqual(["frozen-constant"]);
  });
  it("a function of a package that is written to by its name has no item to review beside the manual one", () => {
    expect(codes(`import { limitTo } from "some-api";\nconst limit = limitTo(2);\n${q("(limit as any).last = b.title; return limit(() => b.title);")}`)).not.toContain(MAY[0]);
    const all = of({ ...typed, "a.ts": `import { shouter } from "some-api";\n${HEAD}const shout = shouter();\n${q("(shout as any).last = b.title; return shout(b.title);")}` }).map((x) => x.severity);
    expect([...new Set(all)]).toEqual(["manual"]);
  });
  it("an object of a package that is given to a method of another: nothing calls it", () => {
    expect(of({ ...typed, "a.ts": `import { Decimal } from "some-api";\n${PKG}${HEAD}const whole = new Decimal(1);\n${q("return [b.title, new Shelf().find(whole)];")}` })).toEqual([]);
  });
  it("a function of a package that a field of an instance has: nothing says that it keeps anything", () => {
    const by = (from: string, made: string) => of({ ...typed, "a.ts": `${from}${HEAD}const say = ${made};\nclass Of { say = say; }\n${q("return new Of().say(b.title);")}` }).map((x) => `${x.severity} ${x.code}`);
    expect(by('import { shouter } from "some-api";\n', "shouter()")).toEqual(MAY);
    expect(by(PKG, "once((s: string) => s)")).toEqual(KEPT);
  });
  it("`once` of a module that is loaded there", () => {
    expect(codes(`const { once } = await import("some-shelf");\nconst title = once((x: Book) => x.title);\n${q("return title(b);")}`)).toEqual(KEPT);
  });
  it("a field of a function that only a test sets", () => {
    const test = 'import { setLast } from "./a";\nit("runs", () => setLast("x"));\n';
    const by = (more: Record<string, string>) => of({ ...more, "a.ts": `${HEAD}const label = () => "x";\nexport function setLast(x: string) { (label as any).last = x; }\n${q("return [b.title, (label as any).last];")}` }).map((x) => `${x.severity} ${x.code}`);
    expect(by({ "a.test.ts": test })).toEqual([]);
    expect(by({ "more.ts": test })).toEqual(KEPT);
  });
  it.each([
    ["a client that is asked by a method of its own", 'import { Search } from "some-clients";\nconst web = new Search("key");\n', "const all = await web.search(id); return all.results;"],
    ["a model that is called by a method of its own", 'import { Chat } from "some-clients";\nconst chat = new Chat();\n', "return (await chat.invoke(id)).text;"],
    ["a function that runs so many at a time", 'import pLimit from "p-limit";\nconst limit = pLimit(3);\n', "return await Promise.all([id].map((x: string) => limit(() => fetch(x))));"],
    ["a number that is reckoned with", 'import Decimal from "decimal.js";\nconst whole = new Decimal(100);\n', "return whole.mul(id.length).toNumber();"],
    ["a hook of an auth package, given by a function that has `ctx`", 'import { authHook, betterAuth } from "better-auth";\nconst before = authHook(async (c) => c);\nexport const createAuthOptions = (ctx: QueryCtx) => ({ hooks: { before }, more: ctx });\nexport const createAuth = (ctx: QueryCtx) => betterAuth(createAuthOptions(ctx));\n', "return createAuth(ctx).api;"],
    ["a handler of an auth package, given the context of a request", 'import { authHook } from "better-auth";\nconst before = authHook(async (c) => c);\nexport const plugin = () => ({ handler: async (authCtx: unknown) => await before(authCtx) });\n', "return id;"],
  ])("at most one item to look at, and it converts: %s", (_, made, body) => {
    const types = {
      "../node_modules/some-clients/index.d.ts": "export declare class Search { constructor(key: string); search(x: string): Promise<{ results: string[] }> } export declare class Chat { invoke(x: string): Promise<{ text: string }> }",
      "../node_modules/p-limit/index.d.ts": "export default function pLimit(n: number): (<R>(f: () => Promise<R>) => Promise<R>) & { activeCount: number };",
      "../node_modules/decimal.js/index.d.ts": "export default class Decimal { constructor(n: number); mul(n: number): Decimal; toNumber(): number }",
      "../node_modules/better-auth/index.d.ts": "export declare function betterAuth(of: unknown): { api: unknown }; export declare function authHook(f: (ctx: unknown) => Promise<unknown>): (ctx: unknown) => Promise<unknown>;",
    };
    const src = `${made}${HEAD}export const g = action({ args: {}, handler: async (ctx: any, { id }: any) => { ${body} } });\n`;
    const r = migrateFiles({ ...types, "a.ts": src });
    expect(r.findings.filter((x) => x.severity === "manual")).toEqual([]);
    expect(["", "package-state"]).toContain(r.findings.filter((x) => /-state$/.test(x.code)).map((x) => x.code).join());
  });
});
