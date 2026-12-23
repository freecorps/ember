// The app's own functions that take a function builder and give one back (`ember migrate convex`,
// src/migrate/wrapped.ts): `const query = stamped(baseQuery)`. Their handlers run where the builder's do, when nothing
// else gets them, and what is built refuses every call. Each app runs as it was written and converted (migrate-app.ts).
import { seededRandom } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { app, compare, HEAD, holes, REFUSED, type Call } from "./migrate-app.ts";

const CHECK = `const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return { who: who.subject };`;
const RIGHT = [{ error: "denied" }, { value: "secret" }];
const NO = [REFUSED, REFUSED];
const BASES = `import { action as baseAction, mutation as baseMutation, query as baseQuery } from "./_generated/server";\nimport { keep } from "guards";\n`;
/** `C`: the handler's ctx. */
const FN = `async (ctx: any) => { await member(ctx); return "secret"; }`;
const def = (fn = FN) => `{ args: { id: v.id("docs") }, handler: ${fn} }`;
const MEMBER = `async function member(ctx: QueryCtx) { ${CHECK} }\n`;
/** A module of the app, `desk.ts`, with the wrapper, `stamped`. */
const desk = (text: string) => ({ "desk.ts": `type Handler = (ctx: any, args: any) => any;\ntype Loan = { args?: any; handler: Handler };\n/** Marks the answers of the desk. */\nfunction timed(handler: Handler): Handler {\n  return async (ctx, args) => { const answer = await handler(ctx, args); return answer; };\n}\n${text}\n` });

/** Ways to write one. */
const WRAPPERS: Record<string, string> = {
  both: `export function stamped<B>(builder: B): B {
  const loan = builder as unknown as (given: unknown) => unknown;
  return ((given: unknown) => {
    if (typeof given === "function") return loan(timed(given as Handler));
    const card = given as Loan;
    return loan({ ...card, handler: timed(card.handler) });
  }) as unknown as B;
}`,
  arrow: `export const stamped = <B,>(builder: B): B => ((card: Loan) => (builder as any)({ ...card, handler: timed(card.handler) })) as any;`,
  rest: `export const stamped = <B,>(builder: B): B => (({ handler, ...card }: Loan) => (builder as any)({ ...card, handler: timed(handler) })) as any;`,
  inline: `export const stamped = <B,>(builder: B): B => ((card: Loan) => (builder as any)({ ...card, handler: async (ctx: any, args: any) => ((await card.handler(ctx, args)) as string) })) as any;`,
  named: `export function stamped<B>(builder: B): B { const lend = (card: Loan) => (builder as any)(card); return lend as any; }`,
  either: `export const stamped = <B,>(builder: B): B => ((card: Loan) => (card.args ? (builder as any)(card) : (builder as any)({ args: {}, ...card }))) as any;`,
};
/** Ways for an action to get the handler all the same: `shelf` is where the module keeps what the action calls. */
const LEAKS: Record<string, string> = {
  stored: `(card: Loan) => { shelf.last = card.handler; return (builder as any)(card); }`,
  storedWhole: `(card: Loan) => { shelf.cards.push(card); shelf.last = (c: any, a: any) => shelf.cards[0].handler(c, a); return (builder as any)(card); }`,
  storedByAnother: `(card: Loan) => { put(card.handler); return (builder as any)(card); }`,
  storedWrapped: `(card: Loan) => { const handler = timed(card.handler); shelf.last = handler; return (builder as any)({ ...card, handler }); }`,
  storedInside: `(card: Loan) => (builder as any)({ ...card, handler: storing(card.handler) })`,
  storedSpread: `(card: Loan) => { const copy: any = { ...card }; shelf.last = copy.handler; return (builder as any)(card); }`,
  storedRest: `({ args, ...card }: Loan) => { shelf.last = card.handler; return (builder as any)({ args, ...card }); }`,
  storedLater: `(card: Loan) => (builder as any)({ ...card, handler: async (ctx: any, args: any) => { shelf.last = card.handler; return card.handler(ctx, args); } })`,
  library: `(card: Loan) => { shelf.last = keep(card).handler; return (builder as any)(card); }`,
  listed: `(card: Loan) => { shelf.last = Object.values(card).find((x) => typeof x === "function"); return (builder as any)(card); }`,
  byKey: `(card: Loan) => { for (const k of Object.keys(card)) if (k === "handler") shelf.last = (card as any)[k]; return (builder as any)(card); }`,
  assigned: `(card: Loan) => { Object.assign(shelf, { last: card.handler }); return (builder as any)(card); }`,
  returned: `(card: Loan) => { const made = (builder as any)(card); shelf.made = { made, last: card.handler }; shelf.last = shelf.made.last; return made; }`,
  arguments: `function (_card: Loan) { shelf.last = arguments[0].handler; return (builder as any)(arguments[0]); }`,
  more: `(card: Loan, ...others: any[]) => { shelf.last = card.handler; return (builder as any)(card, ...others); }`,
};

describe("ember migrate convex: the app's own wrappers of builders", () => {
  it.each(Object.entries(WRAPPERS))("what one gives back refuses every call, with one item at the wrapper: %s", async (name, text) => {
    const b = `${HEAD}${BASES}import { stamped } from "./desk";
${MEMBER}const loanQuery = stamped(baseQuery);
export const loanMutation = stamped(baseMutation);
export const loanAction = stamped(baseAction);
export const list = loanQuery(${def()});
export const lend = loanMutation(${def()});
export const notify = loanAction(${def(`async (ctx: any) => { const who = await ctx.auth.getUserIdentity(); if (!who) throw new Error("denied"); return "secret"; }`)});
${["query", "mutation"].map((k) => `export const plain_${k} = ${k}(${def()});`).join("\n")}\n`;
    const a = await app(`wrapped-${name}`, b, desk(text));
    const out = await compare(a, [{ fn: "list", kind: "query" }, { fn: "lend", kind: "mutation" }, { fn: "notify", kind: "action" }, { fn: "plain_query", kind: "query" }, { fn: "plain_mutation", kind: "mutation" }]);
    expect(holes(out)).toEqual({});
    expect(Object.fromEntries(Object.entries(out).map(([k, x]) => [k, x.converted]))).toEqual({ list: NO, lend: NO, notify: RIGHT, plain_query: RIGHT, plain_mutation: RIGHT });
    // The handlers are a query's and a mutation's: the check they share is synchronous, with no copy.
    expect(a.text).toContain("\nfunction member(");
    expect(a.r.findings.filter((f) => ["sync-twin", "mixed-ctx", "async-callback", "async-helper", "async-handler"].includes(f.code)).map((f) => `${f.code} ${f.message}`)).toEqual([]);
    const items = a.r.findings.filter((f) => f.severity === "manual");
    expect(items.map((f) => [f.code, f.file])).toEqual([["custom-builder", "desk.ts"]]);
    expect(items[0]!.message).toMatch(/loanQuery .*loanMutation .*The 2 functions built with it: b\.ts:list, b\.ts:lend/);
    expect(items[0]!.message).not.toContain("loanAction");
    expect(a.r.refused.map((x) => [x.builder, x.functions])).toEqual([["loanQuery", ["b.ts:list"]], ["loanMutation", ["b.ts:lend"]]]);
    expect(a.text).toContain(`const loanAction = stamped(baseAction);`);
  }, 60_000);

  it("one that is not proven has an item, once, and an action's has none", async () => {
    const b = `${HEAD}${MEMBER}const shelf: any = {};
const role = (kind: string) => (base: any) => ((card: any) => base({ ...card, handler: async (ctx: any, args: any) => { if (kind) await member(ctx); return card.handler(ctx, args); } })) as any;
const stored = (base: any) => { shelf.last = base; return base; };
export const list = role("a")(query)(${def()});
export const lend = role("b")(mutation)(${def()});
export const kept = stored(query)(${def()});
export const notify = stored(action)(${def()});
const usual = (base: any = query) => role("a")(base);
const byName = ({ base }: any) => role("a")(base);
const byNameUsual = ({ kind = "a", base = mutation }: any = {}) => role(kind)(base);
const listed = (bases: any[]) => role("a")(bases[0]);
const inKind = { query };
export const usualFn = usual()(${def()});
export const byNameFn = byName({ base: query })(${def()});
export const byShortFn = byName({ query, base: query })(${def()});
export const byNameUsualFn = byNameUsual()(${def()});
export const listedFn = listed([query])(${def()});
export const heldFn = ((of: any) => role("a")(of.query))(inKind)(${def()});
export const inAction = byName({ base: action })(${def()});\n`;
    const a = await app("wrapped-unproven", b);
    const items = a.r.findings.filter((f) => f.code === "custom-builder");
    // (`role("a")` is known to return one function: the builder it gives refuses every call.)
    expect(items[0]!.message).toMatch(/^role gives back the function builder it is given.*b\.ts:list/);
    expect(items.map((f) => [f.severity, /^`[^`]*`/.exec(f.message)?.[0]])).toEqual([["manual", undefined], ["manual", "`stored(query)`"], ["manual", "`usual()`"], ["manual", "`byName({ base: query })`"], ["manual", "`byNameUsual()`"], ["manual", "`listed([query])`"]]);
    const out = await compare(a, [{ fn: "list", kind: "query" }, { fn: "lend", kind: "mutation" }, { fn: "kept", kind: "query" }, ...["usualFn", "byNameFn", "byShortFn", "listedFn", "heldFn"].map((fn): Call => ({ fn, kind: "query" })), { fn: "byNameUsualFn", kind: "mutation" }]);
    // `role(…)` itself refuses. Each of the others stays as it was, asynchronous, and Ember refuses it: they answer nobody.
    for (const [fn, x] of Object.entries(out)) expect(x.converted, fn).toEqual([1, 2].map(() => (fn === "list" || fn === "lend" ? REFUSED : { error: expect.stringMatching(/returned a Promise/) })));
  }, 60_000);

  it("on a builder of convex-helpers, and under another", async () => {
    const a = await app(
      "wrapped-custom",
      `${HEAD}${BASES}import { labelled, stamped } from "./desk";
${MEMBER}const deskMutation = customMutation(baseMutation, customCtx(async (ctx) => { await member(ctx); return {}; }));
const loanMutation = stamped(deskMutation);
const labelledQuery = labelled("desk", baseQuery);
export const label = labelledQuery(${def()});
const branchMutation = customMutation(loanMutation, customCtx(async () => ({ branch: 1 })));
export const own = deskMutation(${def(`async () => "secret"`)});
export const lend = loanMutation(${def()});
export const move = branchMutation(${def()});\n`,
      desk(`${WRAPPERS.both!}\nexport const labelled = <B,>(label: string, builder: B): B => ((card: Loan) => (builder as any)({ ...card, handler: label ? card.handler : null })) as any;`),
    );
    const out = await compare(a, [{ fn: "own", kind: "mutation" }, { fn: "lend", kind: "mutation" }, { fn: "move", kind: "mutation" }, { fn: "label", kind: "query" }]);
    expect(holes(out)).toEqual({});
    expect([out.own!.converted, out.lend!.converted, out.move!.converted, out.label!.converted]).toEqual([RIGHT, NO, NO, NO]);
    expect(a.r.findings.filter((f) => f.severity === "manual").map((f) => f.code)).toEqual(["custom-builder", "custom-builder"]);
  }, 60_000);

  it.each(Object.entries(LEAKS))("an action that gets a handler from the wrapper keeps its check: %s", async (name, inner) => {
    const module = `import { keep } from "guards";\nvoid keep;\nexport const shelf: any = { cards: [] };\nconst put = (x: unknown) => { shelf.last = x; };\nconst storing = (h: Handler): Handler => { put(h); return async (ctx, args) => h(ctx, args); };\nvoid put; void storing;\nexport const stamped = <B,>(builder: B): B => (${inner}) as any;`;
    const text = `${HEAD}${BASES}import { shelf, stamped } from "./desk";
${MEMBER}const loanQuery = stamped(baseQuery);
export const list = loanQuery(${def()});
export const get = query(${def()});
export const peek = action(${def(`async (ctx) => { await shelf.last(ctx, {}); return "secret"; }`)});\n`;
    const a = await app(`wrapped-leak-${name}`, text, desk(module));
    // (What a handler keeps is there once it ran.)
    const out = await compare(a, [{ fn: "list", kind: "query" }, { fn: "peek", kind: "action" }]);
    expect(out.peek!.converted[0], name).not.toEqual({ value: "secret" });
    expect(a.r.refused).toEqual([]);
    expect(a.text).toContain("\nasync function member(");
  }, 60_000);

  it("two kinds of builder in one, a wrapper that may be another function, or two that share a helper are not known", async () => {
    const two = `export const pair = <B,>(one: B, other: unknown): B => ((card: Loan) => (card.args ? (other as any)(card) : (one as any)(card))) as any;`;
    const late = `let made: any = (b: any) => (card: Loan) => b(card);\nexport const changed = (f: any) => { made = f; };\nexport const stamped = <B,>(b: B): B => made(b);`;
    const a = await app("wrapped-unknown", `${HEAD}${BASES}import { changed as change, one, other, pair, stamped } from "./desk";
${MEMBER}const mixed = pair(baseQuery, baseAction) as unknown as typeof baseAction;
const changed = stamped(baseQuery);
void change;
export const first = one(baseQuery)(${def()});
export const second = other(baseAction)(${def()});
export const both = mixed(${def()});
export const list = changed(${def()});
export const get = query(${def()});\n`, desk(`${two}\n${late}\nexport const one = (b: any): any => (card: Loan) => b({ ...card, handler: timed(card.handler) });\nexport const other = (b: any): any => (card: Loan) => b({ ...card, handler: timed(card.handler) });`));
    const out = await compare(a, [{ fn: "both", kind: "action" }, { fn: "second", kind: "action" }, { fn: "get", kind: "query" }]);
    expect(out.both!.converted).toEqual(RIGHT);
    expect(out.second!.converted).toEqual(RIGHT);
    expect(a.text).toContain("\nasync function member(");
    expect(a.r.refused).toEqual([]);
  }, 60_000);

  // Wrappers made of random parts: some give the handler to `shelf`, where an action takes it.
  const SEED = Number(process.env.EMBER_BUILDERS_SEED ?? 1);
  /** The definition's handler, `H`, on its way to the builder; `N` is the wrapper's number. */
  const PASSES = ["H", "H", "TIMED(H)", "(async (c: any, a: any) => H(c, a))", "(async (c: any, a: any) => { const answer = await H(c, a); return answer; })", "GIVEN(H)", "[H].slice()[0]!", "Object.freeze({ it: H }).it", "((h: Handler): Handler => async (c, a) => h(c, a))(H)", "(H as any)", "(H ?? TIMED(H))"];
  const KEEPS = ["keep(H)", "storing(H, N)", "(shelf[N] = H)", "new Slip(H, N).handler", "Object.assign(shelf, { [N]: H })[N]"];
  const BEFORE = ["", "", "void card.args;", `if (typeof card === "function") return BUILD(card);`, "const copy: any = { ...card }; void copy.args;", "for (const k of Object.keys(card)) void k;"];
  const LEAVES = ["shelf[N] = H;", "put(H, N);", "put({ ...card }.handler, N);", "shelf[N] = (c: any, a: any) => H(c, a);", "const twin: any = { ...card }; shelf[N] = twin.handler;", "[card].forEach((x: any) => { shelf[N] = x.handler; });", "Object.entries(card).forEach(([k, x]) => { if (k === \"handler\") shelf[N] = x; });", "const { handler: taken } = card; shelf[N] = taken;"];
  it("random wrappers: an action keeps its check, a query answers the same or refuses", async () => {
    const random = seededRandom(SEED);
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
    const calls: Call[] = [];
    let module = `import { keep } from "guards";\nexport const shelf: any = {};\nconst put = (x: any, n: number) => { shelf[n] = x; };\nconst storing = (h: Handler, n: number): Handler => { put(h, n); return h; };\nclass Slip { constructor(readonly handler: any, n: number) { shelf[n] = handler; } }\nvoid keep; void put; void storing; void Slip;\n`;
    let text = "";
    const names: string[] = [];
    let clean = 0;
    for (let i = 0; i < 60; i++) {
      const leaks = random() < 0.5;
      const before = [pick(BEFORE), ...(leaks && random() < 0.6 ? [pick(LEAVES)] : []), pick(BEFORE.slice(0, 3))];
      const pass = leaks && !before.some((x) => LEAVES.includes(x)) ? pick(KEEPS) : pick(PASSES);
      const [build, alias] = pick([["builder", ""], ["(builder as any)", ""], ["make", "const make = builder as unknown as (card: unknown) => unknown;"]] as const);
      const out = pick(["{ ...card, handler: P }", "{ args: card.args, handler: P }"]);
      const own = (x: string) => x.replaceAll("P", pass).replaceAll("BUILD", build).replace(/\b(TIMED|GIVEN)\b/g, (x) => `${x.toLowerCase()}${i}`).replace(/\bH\b/g, "card.handler").replace(/\bN\b/g, String(i));
      // (Its own helpers: two wrappers that share one are not told apart.)
      module += `const given${i} = (h: Handler): Handler => h;\nconst timed${i} = (h: Handler): Handler => async (c, a) => { const answer = await h(c, a); return answer; };\nvoid given${i}; void timed${i};\n`;
      module += `export function stamped${i}(builder: any): any { ${alias} return (card: any) => { ${own(before.join(" "))} return ${build}(${own(out)}); }; }\n`;
      names.push(`stamped${i}`);
      const kind = pick(["query", "mutation"] as const);
      text += `async function member${i}(ctx: QueryCtx) { ${CHECK} }\nconst made${i} = stamped${i}(${kind});\nexport const q${i} = made${i}(${def(`async (ctx: any) => { await member${i}(ctx); return "secret"; }`)});\n`;
      text += `export const a${i} = action(${def(`async (ctx) => { const kept = shelf[${i}]; if (!kept) throw new Error("missing"); await kept(ctx, {}); return "secret"; }`)});\n`;
      calls.push({ fn: `q${i}`, kind }, { fn: `a${i}`, kind: "action" });
      if (!leaks) clean++;
    }
    const a = await app(`wrapped-random-${SEED}`, `${HEAD}import { shelf, ${names.join(", ")} } from "./desk";\n${text}`, desk(module));
    const out = await compare(a, calls);
    // (One whose builder is not known stays async, and Ember refuses it.)
    for (const x of Object.values(out)) x.converted = x.converted.map((c) => ("error" in c && /returned a Promise: \w+ handlers must be synchronous/.test(c.error) ? REFUSED : c));
    expect(holes(out), `seed ${SEED}`).toEqual({});
    for (const c of calls) if (c.kind === "action") expect(out[c.fn]!.converted, `seed ${SEED} ${c.fn}`).toEqual(out[c.fn]!.original);
    // (It is not that none is known.)
    expect(a.r.refused.length).toBeGreaterThan(clean / 2);
  }, 120_000);
});
