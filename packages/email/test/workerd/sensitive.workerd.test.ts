/** A `sensitive` send in a real shard: once it has ended, no table of the shard holds its content, the change log neither. */
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";

const stub = () => env.SHARD.get(env.SHARD.idFromName("global:main"));
const call = async (kind: "query" | "mutation", fn: string, args: unknown): Promise<any> => {
  const out = await (stub() as unknown as Record<string, (...a: unknown[]) => Promise<{ ok: boolean; value?: unknown; error?: unknown }>>)[kind]!("global:main", fn, args, null, true);
  if (!out.ok) throw new Error(JSON.stringify(out.error));
  return out.value;
};
/** The tables with a row that holds `word`, as text or as bytes. */
const holding = (word: string) =>
  runInDurableObject(stub(), (_i, state) => {
    const tables = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'").toArray();
    const text = (x: unknown) => (x instanceof ArrayBuffer ? new TextDecoder().decode(x) : String(x));
    return tables.map((t) => t.name).filter((t) => state.storage.sql.exec(`SELECT * FROM "${t}"`).toArray().some((r) => Object.values(r).some((x) => text(x).includes(word))));
  });

it("leaves its content in no table once it ends", async () => {
  const send = (word: string, over: object) => call("mutation", "@none/lib:send", { from: "hello@acme.test", to: `${word}@user.test`, subject: word, html: `<p>${word}</p>`, sendAt: Date.now() + 3_600_000, ...over });
  await send("plainword", {});
  const { id } = await send("hiddenword", { sensitive: true });
  // The search finds what is there: the change log has what an ordinary send says.
  expect(await holding("plainword")).toEqual(expect.arrayContaining(["_ember_changes", "none$emails"]));
  expect(await holding("hiddenword")).toEqual(["none$sensitive"]);
  await call("mutation", "@none/lib:cancel", { id });
  expect(await holding("hiddenword")).toEqual([]);
  expect(await call("query", "@none/lib:get", { id })).toMatchObject({ status: "canceled", to: [], subject: "" });
});
