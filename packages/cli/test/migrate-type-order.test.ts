// A long chain, each of it made from the one before, is not too deep for TypeScript, from wherever the codemod asks for the type of the
// last one (#769, #617): what that is made of is asked first (type-order.ts).
import { expect, it } from "vitest";
import { migrateFiles } from "./migrate-oracle.ts";

const N = 2500;
/** From the last to the first, so that nothing of it is known yet when the last is asked for. */
const chain = (each: (i: number) => string, first: string): string => `${Array.from({ length: N }, (_, i) => each(N - i)).join("\n")}\n${first}\n`;
const HEAD = `import { action, mutation } from "./_generated/server";
const encoder = new TextEncoder();
async function hash(text: string) { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].join("."); }
export const add = mutation({ args: {}, handler: async () => await hash("a") });
const mark = async (x: { at: string }): Promise<void> => { for (let i = 0; i < 4; i++) await null; x.at = "b"; };
const seen = new Proxy({ name: "a", size: 1 }, { get: (o, k) => Reflect.get(o, k) as unknown }); void seen;
`;
/** `note` leaves `mark(x)` running, and is waited for: what it does is asked for before anything else of it. */
const ask = (e: string): string => `const note = async (x: { at: string }) => { void mark(x); return JSON.stringify(${e}); };
export const ask = action({ args: {}, handler: async () => { const s = { at: "a" }; await note(s); const key = await hash("t"); return key + s.at; } });
`;

it.each([
  ["objects", chain((i) => `export const s${i} = { n: s${i - 1}.n, last: ${i} };`, "export const s0 = { n: 0, last: 0 };"), `import { s${N} } from "../lib/chain";`, `s${N}`],
  ["objects, by the name of their module", chain((i) => `export const s${i} = { n: s${i - 1}.n, last: ${i} };`, "export const s0 = { n: 0, last: 0 };"), `import * as Shelves from "../lib/chain";`, `Shelves.s${N}`],
  ["types", chain((i) => `export type S${i} = { n: S${i - 1}["n"] };\nexport declare const s${i}: S${i};`, "export type S0 = { n: number };"), `import { s${N} } from "../lib/chain";`, `s${N}`],
])("a chain of %s, in what a call that is waited for runs", (_, lib, using, e) => {
  const { findings } = migrateFiles({ "../lib/chain.ts": lib, "a.ts": `${using}\n${HEAD}${ask(e)}` });
  expect(findings.filter((f) => f.message.startsWith("mutation add ")).map((f) => f.message)).toEqual([expect.stringMatching(/which `mark\(x\)` \(a\.ts:\d+\), which `note\(s\)` \(a\.ts:\d+\) left running, changes: /)]);
});
