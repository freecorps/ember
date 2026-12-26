// The module-level `env` of `_generated/server` in a test: `emberTest`'s option `env`, and `convexTest`'s, where a declared var that is
// not set reads as `undefined`, as `process.env` does in a Convex suite.
import { isUnsetUndefined, setEnvSource, unsetIsUndefined, type EnvSource } from "@freecorps/ember-server";

/**
 * The module-level env source is one per process (server `setEnvSource`). The harnesses given `env` share it through
 * one list of the open ones (on `globalThis`, as the source itself, so two copies of this module agree): the active
 * source is always the most recently opened harness still open, or, with none open, the source from before the first
 * one opened. Closing a harness removes its own entry wherever it sits, so harnesses closed in any order never leave a
 * closed one's env active (Gitar, Prunae, #471).
 */
type HarnessEnvs = { open: Array<() => Record<string, unknown>>; base: EnvSource | null };
const HARNESS_ENVS = Symbol.for("ember.testing.harnessEnvs");
function harnessEnvs(): HarnessEnvs {
  const g = globalThis as { [HARNESS_ENVS]?: HarnessEnvs };
  return (g[HARNESS_ENVS] ??= { open: [], base: null });
}
const processEnv = (): Record<string, unknown> => process.env;
/** The source in use. */
export const activeEnv = (): EnvSource => {
  const active = setEnvSource(null);
  setEnvSource(active.source, { placeholders: active.placeholders === true });
  return active;
};
/**
 * Opens a harness's env (it becomes the active source); the function returned closes it (once). Without `values`: the source from before
 * the first one opened. `isLenient`: a declared var that is not set reads as `undefined` (`convexTest`), and does not throw.
 */
export function openHarnessEnv(values: Record<string, unknown> | undefined, isLenient: boolean): () => void {
  const s = harnessEnvs();
  const env = values && { ...values };
  if (!s.open.length) s.base = activeEnv();
  const under = s.base?.source ?? processEnv;
  const mine = env ? () => env : () => under();
  setEnvSource(isLenient ? unsetIsUndefined(mine) : mine);
  s.open.push(mine);
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    const i = s.open.lastIndexOf(mine);
    if (i >= 0) s.open.splice(i, 1);
    const top = s.open[s.open.length - 1];
    if (top) setEnvSource(top);
    else {
      setEnvSource(s.base?.source ?? null, { placeholders: s.base?.placeholders === true });
      s.base = null;
    }
  };
}

/** For what the app's modules read as they load, when the file of a test imports them itself: before any `convexTest(...)`. */
export function lenientBeforeHarness(): void {
  const { source, placeholders } = activeEnv();
  const under = source ?? processEnv;
  if (!harnessEnvs().open.length) setEnvSource(unsetIsUndefined(() => under()), { placeholders: placeholders === true });
}
