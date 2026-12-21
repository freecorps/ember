/**
 * The database hooks Better Auth runs, which its context does not expose (`context/helpers.mjs` `runPluginInit`: what
 * each plugin's `init` returns, in plugin order, then the app's `options.databaseHooks`). Read by the Auth commands
 * (#235, `commands.ts`: a command writes through the same hooks as a request) and by the router's write-first need
 * (D-77, `shards/write-first.ts`).
 *
 * The plugin objects handed to Better Auth are the app's own, never copies: an `init` may keep state on `this`, and a
 * class instance's `#private` fields exist on that object alone (M2 on PR #477). So `init` is shadowed on the object
 * itself while a context is being built, and put back when it settles. A plugin object may serve several Auth objects
 * of an isolate at once: the shadow is shared and counted, and what an `init` returned is noted under the context it
 * was called with (`runPluginInit` passes each `init` the very object `$context` resolves to).
 */
import type { BetterAuthOptions } from "better-auth";

type Plugin = NonNullable<BetterAuthOptions["plugins"]>[number];
type Hooks = NonNullable<BetterAuthOptions["databaseHooks"]>;
export type DatabaseHooksEntry = { source: string; hooks: Hooks };

/** What each plugin's `init` returned, by the context it ran for. */
const notes = new WeakMap<object, Map<Plugin, Hooks>>();
const shadows = new WeakMap<Plugin, { users: number; restore(): void }>();

/** Shadows `p.init` (or joins the shadow there is). False: the object is frozen, its `init` cannot be watched. */
function shadow(p: Plugin): boolean {
  const joined = shadows.get(p);
  if (joined) {
    joined.users++;
    return true;
  }
  const init = p.init!;
  const own = Object.getOwnPropertyDescriptor(p, "init");
  const watched: typeof init = function (this: unknown, ctx) {
    const out: unknown = init.call(this, ctx);
    const note = (r: unknown) => {
      const hooks = (r as { options?: BetterAuthOptions } | undefined)?.options?.databaseHooks;
      if (hooks) {
        let of = notes.get(ctx);
        if (!of) notes.set(ctx, (of = new Map()));
        of.set(p, hooks);
      }
      return r;
    };
    return (out instanceof Promise ? out.then(note) : note(out)) as ReturnType<typeof init>;
  };
  // A plain assignment where the property is the object's own and writable (a sealed object allows it), else a definition.
  const assign = own?.writable === true;
  if (!assign && !(own ? own.configurable : Object.isExtensible(p))) return false;
  if (assign) p.init = watched;
  else Object.defineProperty(p, "init", { value: watched, configurable: true, writable: true, enumerable: own?.enumerable ?? false });
  shadows.set(p, {
    users: 1,
    restore() {
      shadows.delete(p);
      if (p.init !== watched) return; // Replaced meanwhile: not ours to put back.
      if (assign) p.init = init;
      else if (own) Object.defineProperty(p, "init", own);
      else delete p.init;
    },
  });
  return true;
}

function release(p: Plugin): void {
  const s = shadows.get(p);
  if (s && --s.users === 0) s.restore();
}

export interface CapturedHooks {
  /** The hooks, in the order Better Auth runs them. Whole once the context of `start` resolved; the app's own before. */
  hooks(): DatabaseHooksEntry[];
  /** Plugins whose hooks are unknown (a frozen object with an `init`). */
  readonly missed: readonly string[];
  /** Runs `make` (`betterAuth(options)`, which starts every `init`), watching the plugins until its context settles. */
  start<T extends { $context: Promise<object> }>(make: () => T): T;
}

export function captureDatabaseHooks(options: BetterAuthOptions): CapturedHooks {
  let found: Map<Plugin, Hooks> | undefined;
  const missed: string[] = [];
  return {
    missed,
    hooks() {
      const own = options.databaseHooks;
      const plugins = (options.plugins ?? []).flatMap((p) => {
        const hooks = found?.get(p);
        return hooks ? [{ source: `plugin:${p.id}`, hooks }] : [];
      });
      return own ? [...plugins, { source: "user", hooks: own }] : plugins;
    },
    start(make) {
      const watching: Plugin[] = [];
      for (const p of options.plugins ?? []) {
        if (typeof p.init !== "function") continue;
        if (shadow(p)) watching.push(p);
        else missed.push(p.id);
      }
      const done = () => watching.splice(0).forEach(release);
      try {
        const auth = make();
        // Registered before anything awaits the context: whoever sees it resolved sees the hooks.
        auth.$context.then((ctx) => {
          found = notes.get(ctx);
          done();
        }, done);
        return auth;
      } catch (e) {
        done();
        throw e;
      }
    },
  };
}
