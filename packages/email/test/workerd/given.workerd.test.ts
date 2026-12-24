/**
 * given.test.ts in workerd: mail through the Worker's own `email()` handler, the app's key query asked over the RPC to the
 * component's shard. A key query that forgot its `return` refuses the message, with and without `requireSealed`.
 */
import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { expect, it } from "vitest";
import { inbound, INSTALLS, nameOf, SECRET } from "../given-app.ts";
import worker from "./worker.ts";

const stub = () => env.SHARD.get(env.SHARD.idFromName("global:main"));
const call = async (kind: "query" | "mutation", fn: string, args: unknown): Promise<unknown> => {
  const out = await (stub() as unknown as Record<string, (...a: unknown[]) => Promise<{ ok: boolean; value?: unknown; error?: unknown }>>)[kind]!("global:main", fn, args, null, true);
  if (!out.ok) throw new Error(JSON.stringify(out.error));
  return out.value;
};

it.each(INSTALLS)("mail to %s, whose key is asked of %s, with requireSealed %s", async (domain, key, _, rejected) => {
  const name = nameOf(domain);
  await call("mutation", "setup:mailbox", { name });
  expect(await call("query", key, { mailbox: "support" })).toBeNull();
  const files = async () => (await env.EMBER_FILES.list()).objects.length;
  const before = await files();
  const m = inbound(domain);
  const ctx = createExecutionContext();
  await worker.email!(m.message as never, env as never, ctx);
  await waitOnExecutionContext(ctx);
  expect(m.rejected()).toBe(rejected);
  // Nothing of a refused message is in the database or in R2.
  const rows = await runInDurableObject(stub(), (_i, state) => {
    const tables = state.storage.sql.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ?`, `${name}$%`).toArray();
    return tables.map((t) => JSON.stringify(state.storage.sql.exec(`SELECT * FROM "${t.name}"`).toArray())).join("\n");
  });
  expect(rows.includes(SECRET)).toBe(rejected === null);
  if (rejected) expect(await files()).toBe(before);
});
