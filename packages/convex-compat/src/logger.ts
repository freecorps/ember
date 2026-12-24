// Convex's `Logger` option. Internal.
type Log = (...args: unknown[]) => void;
export type Logger = { logVerbose: Log; log: Log; warn: Log; error: Log };

/** `false`: silence; a logger: itself; else the console (`verbose`: its debug messages too). */
export function loggerOf(logger: Logger | boolean | undefined, verbose?: boolean): Logger {
  if (logger && logger !== true) return logger;
  // (Looked up at each call: an app may put its own in place of the console's later.)
  const to =
    (name: "debug" | "log" | "warn" | "error"): Log =>
    (...args) =>
      logger !== false && console[name](...args);
  return { logVerbose: verbose ? to("debug") : () => {}, log: to("log"), warn: to("warn"), error: to("error") };
}
