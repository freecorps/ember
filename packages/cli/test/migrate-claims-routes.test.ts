// The ways an identity goes from `getUserIdentity()` to what reads it (#240): each is followed, or an item says where it is
// lost. Every way with every claim, run twice as migrate-app.ts says; and what an app may do to the `auth` of a `ctx`.
import { describe, expect, it } from "vitest";
import { NAMELESS } from "./convex-oracle.ts";
import { answered, app, compare, HEAD, holes, type Call } from "./migrate-app.ts";

const ID = "(await ctx.auth.getUserIdentity())";
const OWN = `{ subject: "own", email: "own@library.test", name: "Own", emailVerified: false, plan: "own" }`;

/** `read(x)`: a claim of `x`, or `null`. */
type Route = (read: (x: string) => string, k: string, n: string) => { before?: string; body: string };
const said = (body: string, before?: string): { before?: string; body: string } => ({ body, ...(before ? { before } : {}) });
/** Those followed to the end: of one that only reads `subject` nothing is said. */
const FOLLOWED: Record<string, Route> = {
  name: (r) => said(`const who: any = ${ID}; return ${r("who")};`),
  let: (r) => said(`let who: any = ${ID}; return ${r("who")};`),
  later: (r) => said(`let who: any; who = ${ID}; return ${r("who")};`),
  laterIfNone: (r) => said(`let who: any; who ??= ${ID}; return ${r("who")};`),
  either: (r) => said(`const who: any = ctx ? ${ID} : null; return ${r("who")};`),
  orEmpty: (r) => said(`const who: any = ${ID} ?? {}; return ${r("who")};`),
  byName: (r) => said(`const who: any = await ctx.auth["getUserIdentity"](); return ${r("who")};`),
  member: (r) => said(`const box = { who: ${ID} as any }; return ${r("box.who")};`),
  memberShort: (r) => said(`const who: any = ${ID}; const box = { who, desk: 1 }; return ${r(`box["who"]`)};`),
  memberNested: (r) => said(`const box = { at: { desk: 1, who: ${ID} as any } }; return ${r("box.at.who")};`),
  memberPattern: (r) => said(`const { at: { who } } = { at: { who: ${ID} as any } }; return ${r("who")};`),
  memberRest: (r) => said(`const { desk, ...rest } = { desk: 1, who: ${ID} as any }; return desk ? ${r("rest.who")} : 7;`),
  spread: (r) => said(`const all: any = { ...${ID}, desk: 1 }; return ${r("all")};`),
  spreadTwice: (r) => said(`const box = { all: { ...${ID}, desk: 1 } as any }; const more = { ...box, desk: 2 }; return ${r("more.all")};`),
  spreadUnder: (r) => said(`const all: any = { email: "under@library.test", ...${ID} }; return ${r("all")};`),
  spreadOver: (r) => said(`const all: any = { ...${ID}, email: "over@library.test" }; return ${r("all")};`),
  list: (r) => said(`const all = [1, ${ID}] as any[]; return ${r("all[1]")};`),
  listPattern: (r) => said(`const [who] = [${ID} as any]; return ${r("who")};`),
  promiseAll: (r) => said(`const [who, doc] = await Promise.all([ctx.auth.getUserIdentity(), ctx.db.get(id)]); return doc ? ${r("(who as any)")} : 7;`),
  promiseAllHeld: (r) => said(`const all = await Promise.all([ctx.db.get(id), ctx.auth.getUserIdentity()]); return ${r("(all[1] as any)")};`),
  promiseAllRest: (r) => said(`const [doc, ...rest] = await Promise.all([ctx.db.get(id), ctx.auth.getUserIdentity()]); return doc ? ${r("(rest[0] as any)")} : 7;`),
  promiseAllPattern: (r, k) => said(`const [{ ${k}: got = 5 as any }] = [${ID} as any ?? {}]; return got;`),
  returned: (r, _, n) => said(`const box = await got${n}(ctx); return ${r("box.who")};`, `const got${n} = async (ctx: QueryCtx) => ({ desk: 1, who: ${ID} as any });`),
  helper: (r, _, n) => said(`const who: any = await got${n}(ctx); return ${r("who")};`, `async function got${n}(ctx: QueryCtx) { return await ctx.auth.getUserIdentity(); }`),
  helperMember: (r, _, n) => said(`const who: any = await got${n}.whoIs(ctx); return ${r("who")};`, `const got${n} = { whoIs: async (ctx: QueryCtx) => await ctx.auth.getUserIdentity() };`),
  given: (r, _, n) => said(`return read${n}(${ID});`, `const read${n} = (who: any) => ${r("who")};`),
  givenAmong: (r, _, n) => said(`return read${n}({ who: ${ID}, desk: 1 });`, `const read${n} = ({ who }: { who: any; desk: number }) => ${r("who")};`),
  givenRest: (r, _, n) => said(`return read${n}(1, 2, ${ID});`, `const read${n} = (_: number, ...xs: any[]) => ${r("xs[1]")};`),
  givenEither: (r, _, n) => said(`return (id ? read${n} : other${n})(${ID});`, `const read${n} = (who: any) => ${r("who")};\nconst other${n} = (_: any) => 7;`),
  inside: (r) => said(`const who: any = ${ID}; const read = () => ${r("who")}; return read();`),
  logged: (r) => said(`const who: any = ${ID}; if (!id) console.log("read by", JSON.stringify(who)); return ${r("who")};`),
  written: (r) => said(`const all: any = { ...${ID} }; all.desk = 1; return ${r("all")};`),
  ofHeir: (r, _, n) => said(`const desk: Desk${n} = new Night${n}(); const them: any = await new Night${n}().whoIs${n}(ctx); const who: any = await desk.whoIs${n}(ctx); return them?.subject ? ${r("who")} : 7;`, `class Desk${n} { async whoIs${n}(_: QueryCtx): Promise<any> { return null; } }\nclass Night${n} extends Desk${n} { override async whoIs${n}(c: QueryCtx): Promise<any> { return await c.auth.getUserIdentity(); } }`),
};
/** Those with an item where the identity goes, or where the claim is read. */
const LOST: Record<string, Route> = {
  classField: (r, _, n) => said(`const desk = new Desk${n}(); desk.sit(${ID}); return ${r("desk.who")};`, `class Desk${n} { who: any; sit(x: any) { this.who = x; } }`),
  classMade: (r, _, n) => said(`return ${r(`new Desk${n}(${ID}).who`)};`, `class Desk${n} { who: any; constructor(x: any) { this.who = x; } }`),
  method: (r, _, n) => said(`const who: any = await new Desk${n}().whoIs(ctx); return ${r("who")};`, `class Desk${n} { async whoIs(ctx: QueryCtx) { return await ctx.auth.getUserIdentity(); } }`),
  itsThis: (r) => said(`const box = { who: ${ID} as any, read() { return ${r("this.who")}; } }; return box.read();`),
  itsGetter: (r) => said(`const box = { who: ${ID} as any, get read(): any { return ${r("this.who")}; } }; return box.read;`),
  itsCopy: (r) => said(`const all = { ...(${ID} as any), read(): any { return ${r("this")}; } }; return all.read();`),
  args: (r, _, n) => said(`return read${n}(${ID});`, `function read${n}(_?: any) { return ${r("arguments[0]")}; }`),
  spreadArgs: (r, _, n) => said(`return read${n}(...([${ID}] as const));`, `const read${n} = (who: any) => ${r("who")};`),
  json: (r) => said(`const who: any = JSON.parse(JSON.stringify(${ID})); return ${r("who")};`),
  entries: (r) => said(`const who: any = Object.fromEntries(Object.entries(${ID} ?? {})); return ${r("who")};`),
  copied: (r) => said(`const who: any = Object.assign({}, ${ID}); return ${r("who")};`),
  cloned: (r) => said(`const who: any = structuredClone(${ID}); return ${r("who")};`),
  assignedPattern: (_, k) => said(`let got: any; ({ ${k}: got } = (${ID} ?? {}) as any); return got ?? null;`),
  assignedMember: (r) => said(`const box: any = {}; box.who = ${ID}; return ${r("box.who")};`),
  assignedList: (r) => said(`let who: any; [who] = [${ID}]; return ${r("who")};`),
  taken: (r) => said(`const { getUserIdentity } = ctx.auth; const who: any = await getUserIdentity(); return ${r("who")};`),
  takenDeep: (r) => said(`const { auth: { getUserIdentity: ask } } = ctx; const who: any = await ask(); return ${r("who")};`),
  takenMember: (r) => said(`const ask = ctx.auth.getUserIdentity; const who: any = await ask(); return ${r("who")};`),
  takenCalled: (r) => said(`const who: any = await ctx.auth.getUserIdentity.call(ctx.auth); return ${r("who")};`),
  map: (r) => said(`const who: any = new Map([["who", ${ID}]]).get("who"); return ${r("who")};`),
  each: (r) => said(`return [${ID} as any].map((who) => ${r("who")})[0];`),
  loop: (r) => said(`for (const who of [${ID} as any]) return ${r("who")}; return 7;`),
  computed: (_, k) => said(`const who: any = ${ID}; const key = String("${k}"); return who ? (who[key] ?? null) : null;`),
  pickedBy: (_, k) => said(`const who: any = ${ID}; return who ? ((["${k}"] as const).map((key) => who[key] ?? null)[0]) : null;`),
  yielded: (r, _, n) => said(`for (const who of all${n}(${ID})) return ${r("who")}; return 7;`, `function* all${n}(x: any) { yield x; }`),
  then: (r) => said(`return await ctx.auth.getUserIdentity().then((who: any) => ${r("who")});`),
  kept: (r, _, n) => said(`kept${n} = ${ID}; return read${n}();`, `let kept${n}: any; const read${n} = () => ${r(`kept${n}`)};`),
  aside: (r, _, n) => said(`const who: any = (await Promise.all([ctx].map(got${n})))[0]; return ${r("who")};`, `const got${n} = async (ctx: QueryCtx) => await ctx.auth.getUserIdentity();`),
  whole: () => said(`return ${ID};`),
};
/** Those where what is read may be another's: nothing moves there. */
const OTHERS: Record<string, Route> = {
  emptyNamed: (r) => said(`const guest: any = {}; guest.email = "guest@library.test"; const who: any = ${ID} ?? guest; return ${r("who")};`),
  emptyLater: (r) => said(`const guest: any = ctx ? {} : null; const who: any = ${ID} ?? guest; if (guest && !who.subject) guest.name = "Guest"; return ${r("who")};`),
  emptyGiven: (r, _, n) => said(`const guest = made${n}(); guest.email = "guest@library.test"; const who: any = ${ID} ?? guest; return ${r("who")};`, `const made${n} = (): any => ({});`),
  helperAgain: (r, _, n) => said(`const who: any = norm${n}(${ID}); return ${r("who")};`, `let norm${n} = (x: any): any => x;\nnorm${n} = () => (${OWN});`),
  functionAgain: (r, _, n) => said(`const who: any = norm${n}(${ID}); return ${r("who")};`, `function norm${n}(x: any): any { return x; }\n// @ts-expect-error (JavaScript lets it)\nnorm${n} = () => (${OWN});`),
  sourceAgain: (r, _, n) => said(`const who: any = await got${n}(ctx); return ${r("who")};`, `let got${n} = async (ctx: QueryCtx): Promise<any> => await ctx.auth.getUserIdentity();\ngot${n} = (_): any => (${OWN});`),
  filledAgain: (r, _, n) => said(`const who: any = ${ID}; fill${n}(who); return ${r("who")};`, `let fill${n} = (_: any) => {};\nfill${n} = (x) => { if (x) { x.email = "filled@library.test"; x.name = "Filled"; } };`),
  filledByHeir: (r, _, n) => said(`const who: any = ${ID}; const desk: Desk${n} = new Night${n}(); desk.fill(who); return ${r("who")};`, `class Desk${n} { fill(_: any) {} }\nclass Night${n} extends Desk${n} { override fill(x: any) { if (x) x.email = "filled@library.test"; } }`),
  sourceOfHeir: (r, _, n) => said(`const desk: Desk${n} = new Night${n}(); const who: any = await desk.whoIs(ctx); return ${r("who")};`, `class Desk${n} { async whoIs(ctx: QueryCtx): Promise<any> { return await ctx.auth.getUserIdentity(); } }\nclass Night${n} extends Desk${n} { override async whoIs(_: QueryCtx) { return ${OWN}; } }`),
  readByHeir: (r, _, n) => said(`const desk: Desk${n} = new Night${n}(); return [await desk.read(ctx), await new Night${n}().read(ctx)];`, `class Desk${n} { async read(_: any): Promise<any> { return 7; } }\nclass Night${n} extends Desk${n} { override async read(c: any) { const who = await c.auth.getUserIdentity(); return ${r("who")}; } }`),
  heirOfFake: (r, _, n) => said(`const desk: Desk${n} = new Night${n}(); return [await desk.read({ auth: { getUserIdentity: async () => (${OWN}) } }), await new Night${n}().read(ctx)];`, `class Desk${n} { async read(_: any): Promise<any> { return 7; } }\nclass Night${n} extends Desk${n} { override async read(c: any) { const who = await c.auth.getUserIdentity(); return ${r("who")}; } }`),
  tellsNullAgain: (_, k, n) => said(`const who: any = ${ID}; return who ? tell${n}(who.${k}) : 7;`, `let tell${n} = (_: any): any => 1;\ntell${n} = (x) => x === null;`),
  tellsNullOfHeir: (_, k, n) => said(`const desk: Desk${n} = new Night${n}(); const who: any = ${ID}; return who ? desk.tell(who.${k}) : 7;`, `class Desk${n} { tell(_: any): any { return 1; } }\nclass Night${n} extends Desk${n} { override tell(x: any) { return x === null; } }`),
};

const READS = ["email", "name", "emailVerified", "plan", "subject"];
describe("ember migrate convex: where an identity goes", () => {
  it.each([["followed", FOLLOWED], ["lost", LOST], ["another's", OTHERS]] as const)("%s: every read of it answers as in Convex, or an item is there", async (group, routes) => {
    let source = HEAD;
    const lines = new Map<string, number[]>();
    const calls: Call[] = [];
    for (const [name, route] of Object.entries(routes)) for (const k of READS) {
      const fn = `${name}_${k}`;
      const { before, body } = route((x) => `(${x}?.${k} ?? null)`, k, `_${fn}`);
      const from = source.split("\n").length;
      source += `${before ? `${before}\n` : ""}export const ${fn} = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }): Promise<any> => { ${body} } });\n`;
      lines.set(fn, Array.from({ length: source.split("\n").length - from }, (_, i) => from + i));
      calls.push({ fn, kind: "query" });
    }
    const a = await app(`identity-routes-${group.slice(0, 4)}`, source);
    const items = a.r.findings.filter((f) => f.code === "identity-field" || f.code === "identity-whole");
    const of = (fn: string) => items.filter((f) => lines.get(fn)!.includes(f.line));
    const out = await answered(a, calls, [undefined, "ana", NAMELESS]);
    expect(Object.fromEntries(Object.entries(holes(out)).filter(([fn]) => !of(fn).length).map(([fn, x]) => [fn, [source.split("\n").filter((_, i) => lines.get(fn)!.includes(i + 1)), x]]))).toEqual({});
    // A claim of the app's own is `undefined` under its name: said each time, but where another member has it.
    expect(calls.map((c) => c.fn).filter((fn) => fn.endsWith("_plan") && !of(fn).length)).toEqual([]);
    // Nothing is said of what both have, where the whole way is seen.
    if (group === "followed") expect(calls.map((c) => c.fn).filter((fn) => fn.endsWith("_subject") && of(fn).length)).toEqual([]);
  }, 120_000);

  it("a list of Promise.all gives it to a name: its claims move", async () => {
    const { r } = await app("identity-all", `${HEAD}export const f = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const [who, doc] = await Promise.all([ctx.auth.getUserIdentity(), ctx.db.get(id)]); return [who?.email, doc?.body]; } });\n`, {}, true);
    expect(r.outputs["b.ts"]).toContain("who?.claims?.email");
    expect(r.findings.filter((f) => /^identity-(field|whole)$/.test(f.code))).toEqual([]);
  });

  it("another put over it in a copy is not one: nothing is said of its members", async () => {
    const { r } = await app("identity-over", `${HEAD}export const f = query({ args: {}, handler: async (ctx) => { const box = { who: ${ID} as any }; const more = { ...box, who: { plan: "own" } }; return [box.who?.subject, more.who.plan]; } });\n`, {}, true);
    expect(r.findings.filter((f) => /^identity-(field|whole)$/.test(f.code))).toEqual([]);
  });
});

/** What may give a real `ctx` another `auth`: each keeps the claims of the whole app. */
const CHANGES: Record<string, string> = {
  aCopy: `const c: any = ctx; c.auth = FAKE; return await need(ctx);`,
  itsAuth: `const auth: any = ctx.auth; auth.getUserIdentity = FAKE.getUserIdentity; return await need(ctx);`,
  aLet: `let auth: any = ctx.auth; auth.getUserIdentity = FAKE.getUserIdentity; return await need(ctx);`,
  boxed: `const box: any = { ctx }; box.ctx.auth = FAKE; return await need(ctx);`,
  looped: `for (const c of [ctx] as any[]) c.auth = FAKE; return await need(ctx);`,
  loopedInto: `const c: any = ctx; for (c.auth of [FAKE]); return await need(ctx);`,
  each: `[ctx].forEach(become); return await need(ctx);`,
  byClass: `new Desk(ctx).sit(); return await need(ctx);`,
  given: `become(ctx); return await need(ctx);`,
  assigned: `Object.assign(ctx, { auth: FAKE }); return await need(ctx);`,
  assignedFrom: `const more: any = { auth: FAKE }; Object.assign(ctx, more); return await need(ctx);`,
  assignedSpread: `Object.assign(ctx, { ...{ auth: FAKE } }); return await need(ctx);`,
  assignedAs: `const put: any = Object.assign; put(ctx, { auth: FAKE }); return await need(ctx);`,
  assignedTaken: `const { assign: put } = Object as any; put(ctx, { auth: FAKE }); return await need(ctx);`,
  assignedBy: `(Object as any)["assign"](ctx, { auth: FAKE }); return await need(ctx);`,
  assignedCalled: `Object.assign.call(Object, ctx, { auth: FAKE }); return await need(ctx);`,
  assignedAll: `Object.assign(...([ctx, { auth: FAKE }] as [any, any])); return await need(ctx);`,
  assignedGiven: `const by = (f: any) => f(ctx, { auth: FAKE }); by(Object.assign); return await need(ctx);`,
  global: `globalThis.Object.assign(ctx, { auth: FAKE }); return await need(ctx);`,
  held: `const O: any = Object; O.assign(ctx, { auth: FAKE }); return await need(ctx);`,
  defined: `Object.defineProperty(ctx, "auth", { value: FAKE }); return await need(ctx);`,
  definedAll: `Object.defineProperties(ctx, { auth: { value: FAKE } }); return await need(ctx);`,
  reflected: `Reflect.set(ctx, "auth", FAKE); return await need(ctx);`,
  reflectedBy: `const key = String("auth"); Reflect.set(ctx, key, FAKE); return await need(ctx);`,
  applied: `Reflect.apply(Object.assign, null, [ctx, { auth: FAKE }]); return await need(ctx);`,
  byPackage: `(globalThis as any)["Object"].assign(ctx, { auth: FAKE }); return await need(ctx);`,
  getter: `(ctx as any).__defineGetter__("auth", () => FAKE); return await need(ctx);`,
  computed: `const key: string = "auth"; const c: any = ctx; c[key] = FAKE; return await need(ctx);`,
  computedTyped: `const key = "auth" as "auth" | "db"; (ctx as any)[key] = FAKE; return await need(ctx);`,
  computedOfCtx: `const key = "auth" as keyof QueryCtx; (ctx as { -readonly [K in keyof QueryCtx]: any })[key] = FAKE; return await need(ctx);`,
  computedRecord: `const key: string = "auth"; const c: Record<string, any> = ctx; c[key] = FAKE; return await need(ctx);`,
  computedCast: `const key: string = "auth"; const c: any = ctx; (c as Record<string, number>)[key] = FAKE as any; return await need(ctx);`,
  pattern: `const c: any = ctx; ({ auth: c.auth } = { auth: FAKE }); return await need(ctx);`,
  elsewhere: `const c: any = { ...ctx }; become(c); return await need(c);`,
};
/** What gives it none, whatever it writes to. */
const KEEPS: Record<string, string> = {
  others: `const c: any = ctx; c.desk = 1; return await need(ctx);`,
  toMade: `const all = Object.assign({}, { auth: 1 }, ctx); return all ? await need(ctx) : 1;`,
  toMadeHeld: `const all: any = {}; Object.assign(all, ctx); all[String(1)] = 1; return await need(ctx);`,
  otherMembers: `const c: any = ctx; Object.assign(c, { desk: 1, ...{ at: 2 } }); Object.defineProperty(c, "seat", { value: 1 }); Reflect.set(c, "row", 1); return await need(ctx);`,
  onlyRead: `const n = Object.keys(ctx).length + Reflect.ownKeys(ctx).length; return n && ctx.constructor === Object ? await need(ctx) : await need(ctx);`,
  numbered: `const xs: any = [1]; const i: number = 0; const c: any = xs; c[i] = 2; return await need(ctx);`,
  otherNames: `const c: any = ctx; for (const k of ["desk", "seat"] as const) c[k] = 1; return await need(ctx);`,
  typedOther: `const counts: Record<string, number> = await tally(); counts[String(1)] = 2; return await need(ctx);`,
  ownObject: `class Object { static assign(_: any, x: any) { return x; } } Object.assign(ctx, 1); return await need(ctx);`,
};
const NEED = `const FAKE: any = { getUserIdentity: async () => (${OWN}) };
const need = async (c: QueryCtx) => { const who = await c.auth.getUserIdentity(); return who?.email ?? null; };
const tally = async () => ({}) as Record<string, number>;
`;
const BECOME = `const become = (c: any) => { c.auth = FAKE; };\n`;
const DESK = `class Desk { c: any; constructor(c: any) { this.c = c; } sit() { this.c.auth = FAKE; } }\n`;
const written = (body: string) => `${HEAD}${NEED}${/become/.test(body) ? BECOME : ""}${/Desk/.test(body) ? DESK : ""}export const f = query({ args: { id: v.id("docs") }, handler: async (ctx): Promise<any> => { ${body} } });\nexport const other = query({ args: {}, handler: async (ctx) => { const them = await ctx.auth.getUserIdentity(); return them?.name ?? null; } });\n`;

describe("ember migrate convex: an app that writes to the auth of a ctx", () => {
  const claims = async (name: string, body: string) => {
    const { r } = await app(`auth-${name}`, written(body), {}, true);
    const text = r.outputs["b.ts"]!;
    return { moved: [text.includes("who?.claims?.email"), text.includes("them?.claims?.name")], said: r.findings.filter((f) => f.code === "identity-field").map((f) => /^`(.*?)`/.exec(f.message)![1]) };
  };
  it("keeps every claim of the app, with an item", async () => {
    const out: Record<string, unknown> = {};
    for (const [name, body] of Object.entries(CHANGES)) out[name] = await claims(name, body);
    expect(out).toEqual(Object.fromEntries(Object.keys(CHANGES).map((n) => [n, { moved: [false, false], said: ["who?.email", "them?.name"] }])));
  }, 120_000);
  it("not one that writes other members, or to an object made there", async () => {
    const out: Record<string, unknown> = {};
    for (const [name, body] of Object.entries(KEEPS)) out[name] = await claims(name, body);
    expect(out).toEqual(Object.fromEntries(Object.keys(KEEPS).map((n) => [n, { moved: [true, true], said: [] }])));
  }, 60_000);
  // (That each gives another answer in Convex: what is kept is kept for a reason.)
  it("each of these writes changes who asks, in Convex", async () => {
    const source = `${HEAD}${NEED}${BECOME}${DESK}${Object.entries(CHANGES).map(([n, body]) => `export const ${n} = query({ args: { id: v.id("docs") }, handler: async (ctx): Promise<any> => { ${body} } });`).join("\n")}\n`;
    const out = await compare(await app("auth-changes", source), Object.keys(CHANGES).map((fn) => ({ fn, kind: "query" })), ["ana"]);
    expect(Object.fromEntries(Object.entries(out).map(([fn, x]) => [fn, x.original[0]]))).toEqual(Object.fromEntries(Object.keys(CHANGES).map((fn) => [fn, { value: "own@library.test" }])));
  }, 60_000);
});
