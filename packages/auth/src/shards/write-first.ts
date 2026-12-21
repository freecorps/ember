/**
 * D-77 (docs/design/auth-sharding.md §4.2, #217 c3b): the write-first need is off when any `account.create.before` hook
 * could change the row after Better Auth checked the identity it links. Better Auth collects such hooks from the app's
 * `databaseHooks` and from what each plugin's `init` returns, so the answer is known only once its context resolves:
 * before any transaction runs (review A6 on #376).
 */
import type { CapturedHooks } from "../plugin-hooks.ts";

/** The router's `writeFirst`: true while no `account.create.before` hook is known, and every plugin's hooks are. */
export function writeFirstOf(captured: CapturedHooks): () => boolean {
  return () => captured.missed.length === 0 && !captured.hooks().some((e) => typeof e.hooks.account?.create?.before === "function");
}
