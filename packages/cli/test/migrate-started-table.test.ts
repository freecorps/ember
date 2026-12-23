// `ember migrate convex` (#238, #534): a Promise that is not awaited where it is made: every way to keep it by everything that is done
// with it, and the same at random (migrate-started.test.ts has the cases by name).
import { seededRandom } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { answered, app, type Call, holes, REFUSED } from "./migrate-app.ts";
import { head, ignoreRejections, isAsync, own } from "./migrate-started-cases.ts";

ignoreRejections();

// Every way to keep it, by everything that is done with it, by where the `try` is. `$S` is the call.
interface Route {
  /** What holds it. */
  make: string;
  /** How it is read of `h`, that holds it. */
  read: string;
  /** What `h` is taken out of, when it is no plain name. */
  into?: string;
}
const ROUTES: Record<string, Route> = {
  "a name": { make: "$S", read: "h" },
  "a member": { make: "{ p: $S }", read: "h.p" },
  "a nested member": { make: "{ a: { p: $S } }", read: "h.a.p" },
  "a class field": { make: "new Box($S)", read: "h.p" },
  "a list": { make: "[$S]", read: "h[0]" },
  "a filtered list": { make: "[$S, null].filter((x) => x !== null)", read: "h[0]" },
  "a Map": { make: "new Map<string, any>([[\"a\", $S]])", read: "h.get(\"a\")" },
  "a rest parameter": { make: "rest($S)", read: "h[0]" },
  "a pattern": { make: "{ p: $S }", read: "h", into: "{ p: h }" },
  "an argument": { make: "self($S)", read: "h" },
  "two arguments deep": { make: "twice($S)", read: "h" },
  "a callback by its name": { make: "run(start)", read: "h" },
  "a constructor": { make: "new Made(ctx)", read: "h.p" },
  "a returned object": { make: "started(ctx)", read: "h.p" },
};
const DONE: Record<string, string> = {
  tested: "if ($P && !(await $P)) NO",
  compared: "if ($P !== false && !(await $P)) NO",
  "awaited later": 'await ctx.db.insert("audit", { by: "later" }); if (!(await $P)) NO',
  "awaited in another function": "if (!(await allow(ctx, $P))) NO",
  "awaited in a list": "if (!(await Promise.all([$P, true])).every(Boolean)) NO",
};
const WHERE: Record<string, (h: string, make: string, use: string) => string> = {
  "no `try`": (h, make, use) => `const ${h} = ${make}; ${use}`,
  "no `try`, and no type": (h, make, use) => `const ${h}: any = ${make}; ${use}`,
  "the call in a `try`": (h, make, use) => `let h: any; try { ${h === "h" ? `h = ${make}` : `(${h} = ${make})`}; } catch { log.push("a"); } ${use}`,
  "the `await` in a `try`": (h, make, use) => `const ${h} = ${make}; try { ${use} } catch { log.push("b"); }`,
  "both in one `try`": (h, make, use) => `try { const ${h} = ${make}; ${use} } catch { log.push("c"); }`,
};
/** The rows that are known to be the same: a name whose every use waits for it, outside a `try`. The others stay async. */
const PLAIN = ["a name, awaited in a list: an answer", "a name, awaited in a list: an error"];
const CONVERTED: Record<string, string[]> = { "no `try`": PLAIN, "no `try`, and no type": PLAIN };
describe("every way to keep it, and everything done with it", () => {
  for (const [where, write] of Object.entries(WHERE))
    it(where, async () => {
      const rows: Array<{ row: string; text: string; more: Record<string, string> }> = [];
      for (const [asked, S] of [["an answer", "signedIn(ctx)"], ["an error", 'save(ctx, "a")']] as const) {
        const more = { Made: `class Made { p: any; constructor(ctx: MutationCtx) { this.p = ${S}; } }`, started: `const started = (ctx: MutationCtx) => ({ p: ${S} });` };
        for (const [route, { make, read, into }] of Object.entries(ROUTES))
          for (const [done, use] of Object.entries(DONE)) {
            const made = make.replace("$S", () => S);
            const body = write(into ?? "h", made, use.replaceAll("$P", () => read).replaceAll("NO", "return `denied ${log}`;"));
            rows.push({ row: `${route}, ${done}: ${asked}`, more, text: `const log: string[] = []; ${make.includes("start)") ? `const start = () => ${S}; ` : ""}${body}` });
          }
      }
      const text = rows.map((r, i) => own(`export const f${i} = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { ${r.text} return \`secret \${log}\`; } });\n`, i, r.more)).join("");
      const a = await app(`started-table-${where.replace(/\W+/g, "-")}`, `${head}${text}`);
      const out = await answered(a, rows.map((_, i): Call => ({ fn: `f${i}`, kind: "mutation" })));
      expect(Object.fromEntries(Object.entries(holes(out)).map(([f, x]) => [rows[Number(f.slice(1))]!.row, { ...x, code: rows[Number(f.slice(1))]!.text }]))).toEqual({});
      // What is known to be the same still converts.
      const converted = rows.filter((_, i) => !isAsync(a, `f${i}`)).map((r) => r.row);
      expect(converted).toEqual(CONVERTED[where] ?? []);
    }, 240_000);
});

// The same, at random: what is asked, how it is started and held, where, and what is done with it.
const SEED = Number(process.env.EMBER_BUILDERS_SEED ?? 1);
const ASKS = ["signedIn(ctx)", "guard(ctx)", "R.signedIn(ctx)", "ctx.auth.getUserIdentity()", "signedIn(ctx).then((x) => x)"];
/** How it is started (`S` is the call), and the name of what holds it. */
const STARTS: Array<{ code: string; of: "one" | "list" | "loop" }> = [
  { of: "one", code: "const p = S;" },
  { of: "one", code: "const p: any = id ? S : S;" },
  { of: "one", code: "const p = id ? S : undefined;" },
  { of: "one", code: "let p: any; IN{ p = S; }" },
  { of: "one", code: "const box = { p: S }; const { p } = box;" },
  { of: "one", code: "const [p] = [S];" },
  { of: "one", code: "const p = same(ctx, S);" },
  { of: "list", code: "const ps: Array<Promise<any>> = [S]; ps.push(S);" },
  { of: "list", code: "const ps = [1, 2].map(() => S);" },
  { of: "list", code: "const ps: any[] = []; IN{ ps.push(S); }" },
  { of: "list", code: "const ps: any[] = []; IN{ for (const _ of [1, 2]) ps.push(S); }" },
  { of: "list", code: "const ps: any[] = []; IN{ [1, 2].forEach(() => { ps.push(S); }); }" },
  { of: "list", code: "const ps: any[] = []; IN{ fill(ps, () => S); }" },
  { of: "loop", code: "const xs = () => each(ctx);" },
  { of: "loop", code: "async function* xs() { yield S; }" },
  { of: "loop", code: "const made: any = [S]; const xs = () => made;" },
  { of: "loop", code: "function* xs() { yield S; }" },
];
const USES: Record<"one" | "list" | "loop", string[]> = {
  one: [
    "if (!(await p)) NO", "const got = await p; if (!got) NO", "const all = await Promise.all([p, S]); if (all.some((x) => !x)) NO",
    "if (!(await p)) NO", "if (p && !(await p)) NO", "if (!p || !(await p)) NO", "const ok = p instanceof Promise ? await p : true; if (!ok) NO", "if (p) { const ok = await p; if (!ok) NO }", "const all: any[] = []; if (p) all.push(p); if (!(await Promise.all(all)).every(Boolean)) NO",
    "if (!(await gate(ctx, p))) NO", "if (!(await given(ctx, p))) NO", "if (!(await (p ?? true))) NO", "const [ok] = await Promise.all([p]); if (!ok) NO", 'const ok = typeof p?.then === "function" ? await p : true; if (!ok) NO', "const q = p; if (q !== undefined && !(await p)) NO",
  ],
  list: [
    "if (!(await Promise.all(ps)).every(Boolean)) NO", "const got = await Promise.all(ps); ps.length = 0; if (!got.length || !got.every(Boolean)) NO", "if (!(await Promise.all(ps.filter(Boolean))).every(Boolean)) NO", "for (const p of ps) if (p && !(await p)) NO", "for await (const ok of ps) if (!ok) NO",
    "let p; while ((p = ps.shift())) if (!(await p)) NO", "const got = await Promise.all(ps); ps.splice(0, ps.length, true); if (got.some((x) => !x)) NO", "await Promise.all(ps); const rest = [...ps]; if (!(await Promise.all(rest)).every(Boolean)) NO",
  ],
  loop: ["for await (const ok of xs()) if (!ok) NO", "const it: any = xs(); for await (const ok of it) if (!ok) NO", "if (!(await every(ctx, xs() as any))) NO", "for await (const ok of again(ctx, xs() as any)) if (!ok) NO"],
};
const TRIES = ["X", "X", "X", 'try { X } catch { log.push("a"); }', 'try { X } finally { log.push("b"); }'];
/** Known to convert, each of them: a name, outside a `try`, whose every use waits for it (not `R.signedIn(ctx)`, a call through a record). */
const KNOWN = {
  asks: ASKS.filter((x) => !x.startsWith("R.")),
  starts: ["const p = S;", "const p = id ? S : undefined;"],
  uses: ["if (!(await p)) NO", "const got = await p; if (!got) NO", "const all = await Promise.all([p, S]); if (all.some((x) => !x)) NO", "const [ok] = await Promise.all([p]); if (!ok) NO"],
};
it("random Promises, started and awaited apart: the same answer, or a refusal", async () => {
  const random = seededRandom(SEED);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
  let text = head;
  const calls: Call[] = [];
  const N = 160;
  for (let i = 0; i < N; i++) {
    const start = pick(STARTS);
    const code = start.code.replace(/IN\{ (.*?) \}(?= |$)/, (_, x: string) => pick(TRIES).replace("X", () => x)).replaceAll("S;", `${pick(ASKS)};`).replaceAll("S]", `${pick(ASKS)}]`).replaceAll("S)", `${pick(ASKS)})`).replaceAll("S :", `${pick(ASKS)} :`);
    const use = pick(TRIES).replace("X", () => pick(USES[start.of]).replace("S]", () => `${pick(ASKS)}]`).replaceAll("NO", 'return `denied ${log}`;'));
    text += own(`export const r${i} = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const log: string[] = []; ${pick(TRIES).replace("X", () => `${code} ${use}`)} return \`secret \${log}\`; } });\n`, i);
    calls.push({ fn: `r${i}`, kind: "query" });
  }
  for (let i = N; i < N + 24; i++) {
    const body = `${pick(KNOWN.starts)} ${pick(KNOWN.uses)}`.replace(/\bS(?=[;\] ])/g, () => pick(KNOWN.asks)).replaceAll("NO", 'return `denied ${log}`;');
    text += own(`export const r${i} = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const log: string[] = []; ${body} return \`secret \${log}\`; } });\n`, i);
    calls.push({ fn: `r${i}`, kind: "query" });
  }
  const a = await app(`started-random-${SEED}`, text);
  const out = await answered(a, calls);
  const bad = holes(out);
  expect(Object.fromEntries(Object.entries(bad).map(([fn, x]) => [text.split("\n").find((l) => l.includes(` ${fn} =`)), x])), `seed ${SEED}`).toEqual({});
  // It is not that every one is refused, or fails at a check that is written there: some of the random ones convert, and all of the known ones.
  const refused = (x: unknown) => /AsyncHandler|given a Promise/.test(JSON.stringify(x));
  const converts = (c: Call) => out[c.fn]!.converted.every((x) => x !== REFUSED && !refused(x));
  expect(calls.slice(N).filter((c) => !converts(c)).map((c) => text.split("\n").find((l) => l.includes(` ${c.fn} =`))), `seed ${SEED}`).toEqual([]);
  expect(calls.slice(0, N).filter(converts).length).toBeGreaterThan(N / 40);
}, 240_000);
