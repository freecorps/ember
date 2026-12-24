/**
 * given.test.ts in workerd: mail through the Worker's own `email()` handler, the app's key query asked over the RPC to the
 * component's shard. A key query that forgot its `return` refuses the message, with and without `requireSealed`, and one that
 * asks another query for `null` is told `null`.
 */
import { createExecutionContext, env, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { expect, it } from "vitest";
import { SEALED_SUBJECT } from "../../src/index.ts";
import { inbound, INSTALLS, nameOf, SECRET } from "../given-app.ts";
import worker from "./worker.ts";

const stub = () => env.SHARD.get(env.SHARD.idFromName("global:main"));
const call = async (kind: "query" | "mutation", fn: string, args: unknown): Promise<unknown> => {
  const out = await (stub() as unknown as Record<string, (...a: unknown[]) => Promise<{ ok: boolean; value?: unknown; error?: unknown }>>)[kind]!("global:main", fn, args, null, true);
  if (!out.ok) throw new Error(JSON.stringify(out.error));
  return out.value;
};

it.each(INSTALLS)("mail to %s, whose key is asked of %s, with requireSealed %s", async (domain, key, _, then) => {
  const name = nameOf(domain);
  await call("mutation", "setup:mailbox", { name });
  if (then === "sealed") expect(await call("query", key, { mailbox: "support" })).toMatchObject({ scope: "mailbox:support" });
  else expect(await call("query", key, { mailbox: "support" })).toBeNull();
  const files = async () => (await env.EMBER_FILES.list()).objects.map((o) => o.key);
  const before = await files();
  const m = inbound(domain);
  const ctx = createExecutionContext();
  await worker.email!(m.message as never, env as never, ctx);
  await waitOnExecutionContext(ctx);
  expect(m.rejected()).toBe(then === "refused" ? "Mailbox unavailable" : null);
  // Nothing of a refused message is in the database or in R2, and a sealed one is in neither in clear.
  const rows = await runInDurableObject(stub(), (_i, state) => {
    const tables = state.storage.sql.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ?`, `${name}$%`).toArray();
    return tables.map((t) => JSON.stringify(state.storage.sql.exec(`SELECT * FROM "${t.name}"`).toArray())).join("\n");
  });
  expect(rows.includes(SECRET)).toBe(then === "in clear");
  expect(rows.includes(SEALED_SUBJECT)).toBe(then === "sealed");
  const stored = await Promise.all((await files()).filter((k) => !before.includes(k)).map(async (k) => await (await env.EMBER_FILES.get(k))!.text()));
  expect(stored.map((s) => s.includes(SECRET))).toEqual({ refused: [], sealed: [false], "in clear": [true] }[then]);
});
