// The reader in workerd: its zlib, a file in R2 through `ctx.storage.open`, rows into a shard.
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { all, book } from "../make.ts";

const call = async (kind: "query" | "action", fn: string, args: unknown, shard: string) => {
  const res = await SELF.fetch(`http://ember/api/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn, args, shard }) });
  return (await res.json()) as { ok: boolean; value?: unknown; error?: unknown };
};
const put = async (kind: string) => (await call("action", "files:put", { kind }, "global:main")).value as string;

it("an import by an action: in batches, with its dates", async () => {
  const file = await put("good");
  expect(await call("action", "imports:run", { file }, "global:main")).toMatchObject({ ok: true, value: 3 });
  expect((await call("query", "imports:count", {}, "global:main")).value).toEqual({ count: 1_200, first: [1, "Synthetic 0", "2025-12-09"], last: 1_200 });
});

it.each([
  ["a bomb that says its size", "bomb", { code: "XlsxTooLarge", data: { limit: "unpackedBytes" } }],
  ["one that does not", "liar", { code: "XlsxInvalid", data: { reason: "a part is larger than it says" } }],
])("%s: the action's caller gets the error with its name, and nothing was written", async (_, kind, error) => {
  const file = await put(kind);
  const before = (await call("query", "imports:count", {}, "global:main")).value;
  expect(await call("action", "imports:run", { file }, "global:main")).toMatchObject({ ok: false, error });
  expect((await call("query", "imports:count", {}, "global:main")).value).toEqual(before);
});

it("in pieces of 1 byte and of 7: the same rows", async () => {
  const file = book({ sheets: [`<row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" s="1"><v>46381.4375</v></c><!-- c --><c r="D1" t="str"><v><![CDATA[<x>]]>&amp;</v></c></row>`], strings: ["<t>é課😀 &lt;</t>"], formats: [0, 22] });
  for (const piece of [1, 7, 4 << 20]) expect((await all(file, {}, { piece }))[0]!.rows).toEqual([{ row: 1, cells: ["é課😀 <", null, "2026-12-25T10:30:00", "<x>&"] }]);
});
