// Convex's `Logger` option. Internal.
type Log = (...args: unknown[]) => void;
export type Logger = { logVerbose: Log; log: Log; warn: Log; error: Log };

const none = () => {};

/** `false`: silence; a logger: itself; else the console (`verbose`: its debug messages too). */
export function loggerOf(logger: Logger | boolean | undefined, verbose?: boolean): Logger {
  if (logger && logger !== true) return logger;
  if (logger === false) return { logVerbose: none, log: none, warn: none, error: none };
  // (Looked up at each call: an app may put its own in place of the console's later.)
  const to =
    (name: "debug" | "log" | "warn" | "error"): Log =>
    (...args) =>
      console[name](...args);
  return { logVerbose: verbose ? to("debug") : none, log: to("log"), warn: to("warn"), error: to("error") };
}
