/**
 * D-77 (docs/design/auth-sharding.md §4.2, #217 c3b): the write-first need is off when any `account.create.before` hook
 * could change the row after Better Auth checked the identity it links. Better Auth collects such hooks from the app's
 * `databaseHooks` and from what each plugin's `init` returns (`context/helpers.mjs` `runPluginInit`), so the answer is
 * known only once its context resolves: before any transaction runs (review A6 on #376).
 */
import type { BetterAuthOptions } from "better-auth";

type Plugin = NonNullable<BetterAuthOptions["plugins"]>[number];
const hasAccountCreateBefore = (hooks: unknown): boolean => typeof (hooks as BetterAuthOptions["databaseHooks"])?.account?.create?.before === "function";

/**
 * Watches the options an Auth shard hands to `betterAuth()`, before it does: each plugin with an `init` is replaced by a
 * copy whose `init` notes the database hooks it returns (the app's plugin objects are left as they are). Answers the
 * router's `writeFirst`: true while no `account.create.before` hook is known, from the app or a plugin.
 */
export function watchAccountCreateHooks(options: BetterAuthOptions): () => boolean {
  let found = hasAccountCreateBefore(options.databaseHooks);
  const see = (out: unknown) => {
    if (hasAccountCreateBefore((out as { options?: BetterAuthOptions } | undefined)?.options?.databaseHooks)) found = true;
    return out;
  };
  if (options.plugins) {
    options.plugins = options.plugins.map((p): Plugin => {
      const init = p.init;
      if (typeof init !== "function") return p;
      const watched: typeof init = function (this: unknown, ctx) {
        const out: unknown = init.call(this, ctx);
        return (out instanceof Promise ? out.then(see) : see(out)) as ReturnType<typeof init>;
      };
      return { ...p, init: watched };
    });
  }
  return () => !found;
}
