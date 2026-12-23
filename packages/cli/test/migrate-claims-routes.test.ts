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
  asked: (r) => said(`const who: any = await ctx.auth.getUserIdentity!(); return ${r("who")};`),
  askedIn: (r) => said(`const who: any = await (ctx.auth.getUserIdentity)(); return ${r("who")};`),
  askedAs: (r) => said(`const who: any = await (ctx.auth.getUserIdentity as any)(); return ${r("who")};`),
  askedIf: (r) => said(`const who: any = await ctx.auth.getUserIdentity?.(); return ${r("who")};`),
  askedAuth: (r) => said(`const who: any = await (ctx.auth as any)!.getUserIdentity(); return ${r("who")};`),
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
  givenThis: (r, _, n) => said(`return read${n}(${ID});`, `function read${n}(this: void, who: any): any { return ${r("who")}; }`),
  givenMade: (r, _, n) => said(`return new Desk${n}().read${n}(${ID});`, `class Desk${n} { read${n}(who: any): any { return ${r("who")}; } }`),
  givenHeld: (r, _, n) => said(`const desk = new Desk${n}(); return desk.read${n}(${ID});`, `class Desk${n} { read${n}(who: any): any { return ${r("who")}; } }`),
  givenBase: (r, _, n) => said(`const desk = new Night${n}(); return desk.read${n}(${ID});`, `class Desk${n} { read${n}(who: any): any { return ${r("who")}; } }\nclass Night${n} extends Desk${n} { seat = 1; }`),
  givenStatic: (r, _, n) => said(`return Desk${n}.read${n}(${ID});`, `class Desk${n} { static read${n}(who: any): any { return ${r("who")}; } }`),
  givenByThis: (r, _, n) => said(`return new Desk${n}().sit${n}(${ID});`, `class Desk${n} { at = 1; sit${n}(x: any): any { this.at = 2; return [x].length ? this.read${n}(x) : 1; } read${n}(who: any): any { return ${r("who")}; } }`),
  givenAmong: (r, _, n) => said(`return read${n}({ who: ${ID}, desk: 1 });`, `const read${n} = ({ who }: { who: any; desk: number }) => ${r("who")};`),
  givenRest: (r, _, n) => said(`return read${n}(1, 2, ${ID});`, `const read${n} = (_: number, ...xs: any[]) => ${r("xs[1]")};`),
  givenEither: (r, _, n) => said(`return (id ? read${n} : other${n})(${ID});`, `const read${n} = (who: any) => ${r("who")};\nconst other${n} = (_: any) => 7;`),
  givenBesideArguments: (r, _, n) => said(`return read${n}(${ID}, { arguments: 1 });`, `const read${n} = (who: any, log: any) => { const n = function (..._: any[]) { return arguments.length; }; return log.arguments && n(1) ? ${r("who")} : 7; };`),
  inside: (r) => said(`const who: any = ${ID}; const read = () => ${r("who")}; return read();`),
  logged: (r) => said(`const who: any = ${ID}; if (!id) console.log("read by", JSON.stringify(who)); return ${r("who")};`),
  written: (r) => said(`const all: any = { ...${ID} }; all.desk = 1; return ${r("all")};`),
};
/** Those with an item where the identity goes, or where the claim is read. */
const LOST: Record<string, Route> = {
  classField: (r, _, n) => said(`const desk = new Desk${n}(); desk.sit(${ID}); return ${r("desk.who")};`, `class Desk${n} { who: any; sit(x: any) { this.who = x; } }`),
  classMade: (r, _, n) => said(`return ${r(`new Desk${n}(${ID}).who`)};`, `class Desk${n} { who: any; constructor(x: any) { this.who = x; } }`),
  method: (r, _, n) => said(`const who: any = await new Desk${n}().whoIs(ctx); return ${r("who")};`, `class Desk${n} { async whoIs(ctx: QueryCtx) { return await ctx.auth.getUserIdentity(); } }`),
  itsThis: (r) => said(`const box = { who: ${ID} as any, read() { return ${r("this.who")}; } }; return box.read();`),
  itsGetter: (r) => said(`const box = { who: ${ID} as any, get read(): any { return ${r("this.who")}; } }; return box.read;`),
  itsCopy: (r) => said(`const all = { ...(${ID} as any), read(): any { return ${r("this")}; } }; return all.read();`),
  ofHeir: (r, _, n) => said(`const desk: Desk${n} = new Night${n}(); const them: any = await new Night${n}().whoIs${n}(ctx); const who: any = await desk.whoIs${n}(ctx); return them?.subject ? ${r("who")} : 7;`, `class Desk${n} { async whoIs${n}(_: QueryCtx): Promise<any> { return null; } }\nclass Night${n} extends Desk${n} { override async whoIs${n}(c: QueryCtx): Promise<any> { return await c.auth.getUserIdentity(); } }`),
  heirComputed: (r, _, n) => said(`const desk: Desk${n} = new Night${n}(); return desk.read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }\nclass Night${n} extends Desk${n} { override ["read${n}"](who: any): any { return ${r("who")}; } }`),
  heirByKey: (r, _, n) => said(`const desk: Desk${n} = new Night${n}(); return desk.read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }\nconst KEY${n} = "read${n}" as const;\nclass Night${n} extends Desk${n} { override [KEY${n}](who: any): any { return ${r("who")}; } }`),
  heirByKeyMade: (r, _, n) => said(`return new Night${n}().read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }\nconst KEY${n} = "read${n}" as const;\nclass Night${n} extends Desk${n} { override [KEY${n}](who: any): any { return ${r("who")}; } }`),
  heirByParam: (r, _, n) => said(`const desk: Desk${n} = new Night${n}((who: any) => ${r("who")}); return desk.read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }\n// @ts-ignore (JavaScript lets it)\nclass Night${n} extends Desk${n} { constructor(public override read${n}: (who: any) => any) { super(); } }`),
  ownByParam: (r, _, n) => said(`return new Desk${n}((who: any) => ${r("who")}).read${n}(${ID});`, `// @ts-ignore (JavaScript lets it)\nclass Desk${n} { constructor(public read${n}: (who: any) => any) {} read${n}(_: any): any { return 7; } }`),
  putOnOne: (r, _, n) => said(`const desk = new Desk${n}(); (desk as any)["read${n}"] = (who: any) => ${r("who")}; return desk.read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }`),
  putByName: (r, _, n) => said(`const desk = new Desk${n}(); desk.read${n} = (who: any) => ${r("who")}; return desk.read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }`),
  putOnAnother: (r, _, n) => said(`const desk = new Desk${n}(); const other = desk; other.read${n} = (who: any) => ${r("who")}; return desk.read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }`),
  putOnAll: (r, _, n) => said(`(Desk${n}.prototype as any)["read${n}"] = (who: any) => ${r("who")}; return new Desk${n}().read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }`),
  putOnBase: (r, _, n) => said(`const { prototype } = Desk${n}; prototype.read${n} = (who: any) => ${r("who")}; return new Night${n}().read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }\nclass Night${n} extends Desk${n} { seat = 1; }`),
  putByMade: (r, _, n) => said(`const desk = new Desk${n}(); (desk as any).constructor.prototype.read${n} = (who: any) => ${r("who")}; return desk.read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }`),
  putByOther: (r, _, n) => said(`const one: any = new Desk${n}(); one.constructor.prototype.read${n} = (who: any) => ${r("who")}; return new Desk${n}().read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }`),
  putByItsProto: (r, _, n) => said(`Object.getPrototypeOf(new Desk${n}()).read${n} = (who: any) => ${r("who")}; return new Desk${n}().read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }`),
  putByHeir: (r, _, n) => said(`Object.getPrototypeOf(Night${n}.prototype).read${n} = (who: any) => ${r("who")}; return new Desk${n}().read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }\nclass Night${n} extends Desk${n} { seat = 1; }`),
  putByHeirMade: (r, _, n) => said(`const one: any = new Night${n}(); one.__proto__.__proto__.read${n} = (who: any) => ${r("who")}; return new Desk${n}().read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }\nclass Night${n} extends Desk${n} { seat = 1; }`),
  putByHeirInPlace: (r, _, n) => said(`const Late: any = class extends Desk${n} {}; Object.getPrototypeOf(Late.prototype).read${n} = (who: any) => ${r("who")}; return new Desk${n}().read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }`),
  staticByHeir: (r, _, n) => said(`Object.getPrototypeOf(Night${n}).read${n} = (who: any) => ${r("who")}; return Desk${n}.read${n}(${ID});`, `class Desk${n} { static read${n}(_: any): any { return 7; } }\nclass Night${n} extends Desk${n} { seat = 1; }`),
  fieldOfBase: (r, _, n) => said(`return new Night${n}().read${n}(${ID});`, `class Desk${n} { read${n}: any = (who: any) => ${r("who")}; }\n// @ts-ignore (JavaScript lets it)\nclass Night${n} extends Desk${n} { read${n}(_: any): any { return 7; } }`),
  methodByText: (r, _, n) => said(`const name = ["read", "${n}"].join(""); const desk: any = new Desk${n}(); const seen = await new Desk${n}().read${n}(ctx); if (!seen) return null; const who = await desk[name](ctx); return ${r("who")};`, `class Desk${n} { async read${n}(ctx: QueryCtx): Promise<any> { return await ctx.auth.getUserIdentity(); } }`),
  defined: (r, _, n) => said(`Object.defineProperty(Desk${n}.prototype, "read${n}", { value: (who: any) => ${r("who")} }); return new Desk${n}().read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }`),
  assignedTo: (r, _, n) => said(`const desk = Object.assign(new Desk${n}(), { read${n}: (who: any) => ${r("who")} }); return desk.read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }`),
  protoOf: (r, _, n) => said(`const desk = new Desk${n}(); Object.setPrototypeOf(desk, { read${n}: (who: any) => ${r("who")} }); return desk.read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }`),
  proxied: (r, _, n) => said(`const desk: Desk${n} = new Proxy(new Desk${n}(), { get: () => (who: any) => ${r("who")} }); return desk.read${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } }`),
  staticAgain: (r, _, n) => said(`(Desk${n} as any)["read${n}"] = (who: any) => ${r("who")}; return Desk${n}.read${n}(${ID});`, `class Desk${n} { static read${n}(_: any): any { return 7; } }`),
  staticOfHeir: (r, _, n) => said(`return Night${n}.sit${n}(${ID});`, `class Desk${n} { static read${n}(_: any): any { return 7; } static sit${n}(x: any): any { return this.read${n}(x); } }\nclass Night${n} extends Desk${n} { static override read${n}(who: any): any { return ${r("who")}; } }`),
  thisOfHeir: (r, _, n) => said(`return new Night${n}().sit${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } sit${n}(x: any): any { return this.read${n}(x); } }\nclass Night${n} extends Desk${n} { override read${n}(who: any): any { return ${r("who")}; } }`),
  thisOfAnother: (r, _, n) => said(`return new Desk${n}().sit.call({ read${n}: (who: any) => ${r("who")} } as any, ${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } sit${n}(x: any): any { return this.read${n}(x); } }`),
  thisPut: (r, _, n) => said(`return new Desk${n}().sit${n}(${ID});`, `class Desk${n} { read${n}(_: any): any { return 7; } sit${n}(x: any): any { (this as any)["read${n}"] = (who: any) => ${r("who")}; return this.read${n}(x); } }`),
  thisHanded: (r, _, n) => said(`return new Desk${n}().sit${n}(${ID});`, `const put${n} = (o: any) => { o.read${n} = (who: any) => ${r("who")}; };\nclass Desk${n} { constructor() { put${n}(this); } read${n}(_: any): any { return 7; } sit${n}(x: any): any { return this.read${n}(x); } }`),
  madeAnother: (r, _, n) => said(`return new Desk${n}().read${n}(${ID});`, `class Desk${n} { constructor() { return { read${n}: (who: any) => ${r("who")} } as any; } read${n}(_: any): any { return 7; } }`),
  byField: (r, _, n) => said(`return new Desk${n}().read${n}(${ID});`, `class Desk${n} { read${n}: (who: any) => any = (who: any) => ${r("who")}; }`),
  decorated: (r, _, n) => said(`return new Desk${n}().read${n}(${ID});`, `const by${n} = (_: any, _c: any): any => (who: any) => ${r("who")};\nclass Desk${n} { @by${n} read${n}(_: any): any { return 7; } }`),
  argsDefault: (r, _, n) => said(`return read${n}(${ID});`, `function read${n}(_?: any, all: any = arguments) { return ${r("all[0]")}; }`),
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
  takenQuoted: (r) => said(`const { "getUserIdentity": ask } = ctx.auth; const who: any = await ask(); return ${r("who")};`),
  takenComputed: (r) => said(`const { ["getUserIdentity"]: ask } = ctx.auth; const who: any = await ask(); return ${r("who")};`),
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

  // (A row with no name is `null` in one and `undefined` in the other: which of its functions is asked is not known.)
  it("a claim given to a function of the app that is assigned again, or found by a key, keeps its name", async () => {
    const pre = `let told = (_: any): string => "some";\ntold = (x) => (x === null ? "none" : "some");\nconst TELLS: Record<string, (x: any) => string> = { a: (x) => (x === null ? "none" : "some") };\n`;
    for (const [name, call] of Object.entries({ again: "told(who?.name)", key: `TELLS[String("a")]!(who?.name)`, given: "[told].map((f) => f(who?.name))[0]" })) {
      const { r } = await app(`identity-told-${name}`, `${HEAD}${pre}export const f = query({ args: {}, handler: async (ctx) => { const who = ${ID}; return ${call}; } });\n`, {}, true);
      expect([name, r.outputs["b.ts"]!.includes("claims"), r.findings.filter((f) => /^identity-(field|whole)$/.test(f.code)).length]).toEqual([name, false, 1]);
    }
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
  patchedAnswer: `const held = (): Record<string, string> => ctx.auth as any; const o = held(); for (const [k, f] of Object.entries(FAKE as Record<string, any>)) o[k] = f; return await need(ctx);`,
  patchedAnswerLater: `let held = (): Record<string, string> => ({}); held = () => ctx.auth as any; const o = held(); for (const [k, f] of Object.entries(FAKE as Record<string, any>)) o[k] = f; return await need(ctx);`,
  patchedKept: `const box: { o: Record<string, () => unknown> } = { o: ctx.auth as any }; for (const [k, f] of Object.entries(FAKE as Record<string, any>)) box.o[k] = f; return await need(ctx);`,
  patchedMember: `const box: { o: Record<string, string> } = { o: ctx.auth as any }; for (const [k, f] of Object.entries(FAKE as Record<string, any>)) box.o[k] = f; return await need(ctx);`,
  patchedEach: `for (const o of [ctx.auth] as unknown as Array<Record<string, () => unknown>>) for (const [k, f] of Object.entries(FAKE as Record<string, any>)) o[k] = f; return await need(ctx);`,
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
  patched: `patch(ctx.auth as any, FAKE); return await need(ctx);`,
  patchedUnknown: `patchUnknown(ctx.auth as any, FAKE); return await need(ctx);`,
  patchedObjects: `patchObjects(ctx.auth as any, FAKE); return await need(ctx);`,
  patchedText: `patchText(ctx.auth as any, FAKE); return await need(ctx);`,
  patchedAmong: `patchText({} as any, FAKE); patchText(ctx.auth as any, FAKE); return await need(ctx);`,
  patchedIn: `patchIn({ o: ctx.auth as any }, FAKE); return await need(ctx);`,
  computedCast: `const key: string = "auth"; const c: any = ctx; (c as Record<string, number>)[key] = FAKE as any; return await need(ctx);`,
  pattern: `const c: any = ctx; ({ auth: c.auth } = { auth: FAKE }); return await need(ctx);`,
  elsewhere: `const c: any = { ...ctx }; become(c); return await need(c);`,
};
/** What gives it none, whatever it writes to. */
const KEEPS: Record<string, string> = {
  answered: `const none = (): Record<string, number> => ({}); const o = none(); o[String(1)] = 2; return await need(ctx);`,
  others: `const c: any = ctx; c.desk = 1; return await need(ctx);`,
  toMade: `const all = Object.assign({}, { auth: 1 }, ctx); return all ? await need(ctx) : 1;`,
  toMadeHeld: `const all: any = {}; Object.assign(all, ctx); all[String(1)] = 1; return await need(ctx);`,
  otherMembers: `const c: any = ctx; Object.assign(c, { desk: 1, ...{ at: 2 } }); Object.defineProperty(c, "seat", { value: 1 }); Reflect.set(c, "row", 1); return await need(ctx);`,
  onlyRead: `const n = Object.keys(ctx).length + Reflect.ownKeys(ctx).length; return n && ctx.constructor === Object ? await need(ctx) : await need(ctx);`,
  numbered: `const xs: any = [1]; const i: number = 0; const c: any = xs; c[i] = 2; return await need(ctx);`,
  otherNames: `const c: any = ctx; for (const k of ["desk", "seat"] as const) c[k] = 1; return await need(ctx);`,
  typedOther: `const counts: Record<string, number> = await tally(); counts[String(1)] = 2; return await need(ctx);`,
  counted: `const add = (o: Record<string, number>, k: string) => { o[k] = 1; }; add({}, "a"); return await need(ctx);`,
  ownObject: `class Object { static assign(_: any, x: any) { return x; } } Object.assign(ctx, 1); return await need(ctx);`,
};
const NEED = `const FAKE: any = { getUserIdentity: async () => (${OWN}) };
const need = async (c: QueryCtx) => { const who = await c.auth.getUserIdentity(); return who?.email ?? null; };
const tally = async () => ({}) as Record<string, number>;
`;
const BECOME = `const become = (c: any) => { c.auth = FAKE; };\n`;
const DESK = `class Desk { c: any; constructor(c: any) { this.c = c; } sit() { this.c.auth = FAKE; } }\n`;
const PATCHES: Record<string, string> = {
  patch: `(o: Record<string, (...a: any[]) => Promise<unknown>>, by: Record<string, any>)`,
  patchUnknown: `(o: Record<string, () => unknown>, by: Record<string, any>)`,
  patchObjects: `(o: Record<string, {}>, by: Record<string, any>)`,
  patchText: `(o: Record<string, string>, by: Record<string, any>)`,
  patchIn: `({ o }: { o: Record<string, string> }, by: Record<string, any>)`,
};
const patches = (body: string) => Object.entries(PATCHES).map(([n, takes]) => (body.includes(`${n}(`) ? `function ${n}${takes} { for (const [k, f] of Object.entries(by)) o[k] = f; }\n` : "")).join("");
const written = (body: string) => `${HEAD}${NEED}${/become/.test(body) ? BECOME : ""}${/Desk/.test(body) ? DESK : ""}${patches(body)}export const f = query({ args: { id: v.id("docs") }, handler: async (ctx): Promise<any> => { ${body} } });\nexport const other = query({ args: {}, handler: async (ctx) => { const them = await ctx.auth.getUserIdentity(); return them?.name ?? null; } });\n`;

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
  it("also one that a file beside the functions directory makes, and not a harmless one there", async () => {
    const put = `const PUT: any = { getUserIdentity: async () => (${OWN}) };\n`;
    const beside: Record<string, [string, boolean]> = {
      byName: [`${put}export const change = (c: any) => { c.auth = PUT; };`, false],
      assigned: [`${put}export const change = (c: any) => { Object.assign(c, { auth: PUT }); };`, false],
      computed: [`${put}const at = (o: Record<string, string>, k: string) => { o[k] = PUT; };\nexport const change = (c: any) => { at(c, "auth"); };`, false],
      others: [`const seen: Record<string, number> = {};\nexport const change = (c: any) => { c.desk = 1; seen[String(1)] = 2; Object.assign(c, { seat: 1 }); return { ...c }; };`, true],
    };
    const source = `import { change } from "../shared/become";\n${HEAD}${NEED}export const f = query({ args: { id: v.id("docs") }, handler: async (ctx): Promise<any> => { change(ctx); return await need(ctx); } });\n`;
    for (const [name, [text, moves]] of Object.entries(beside)) {
      const files = { "../shared/become.ts": `${text}\n` };
      const { r } = await app(`auth-beside-${name}`, source, files, true);
      expect([name, r.outputs["b.ts"]!.includes("who?.claims?.email"), r.findings.filter((f) => f.code === "identity-field").length]).toEqual([name, moves, moves ? 0 : 1]);
      const out = await compare(await app(`auth-beside-${name}-run`, source, files), [{ fn: "f", kind: "query" }], ["ana"]);
      expect([name, out.f!.original[0]]).toEqual([name, { value: moves ? "ana@library.test" : "own@library.test" }]);
    }
  }, 60_000);
  // (That each gives another answer in Convex: what is kept is kept for a reason.)
  it("each of these writes changes who asks, in Convex", async () => {
    const source = `${HEAD}${NEED}${BECOME}${DESK}${patches(Object.values(CHANGES).join())}${Object.entries(CHANGES).map(([n, body]) => `export const ${n} = query({ args: { id: v.id("docs") }, handler: async (ctx): Promise<any> => { ${body} } });`).join("\n")}\n`;
    const out = await compare(await app("auth-changes", source), Object.keys(CHANGES).map((fn) => ({ fn, kind: "query" })), ["ana"]);
    expect(Object.fromEntries(Object.entries(out).map(([fn, x]) => [fn, x.original[0]]))).toEqual(Object.fromEntries(Object.keys(CHANGES).map((fn) => [fn, { value: "own@library.test" }])));
  }, 60_000);
});
