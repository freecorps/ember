// Runs the app's `ember.claims` with an end to it (#651): it answers every check of a session, so one that never settles
// would hang them all, and one that asks the app itself with the session it was given asks for its own answer.
import { DEFAULT_FETCH_TIMEOUT_MS, fetchTimeoutOf, type AuthSession, type EmberAuthConfig } from "./define.ts";
import type { BetterAuthOptions } from "better-auth";

type ClaimsFn = NonNullable<NonNullable<EmberAuthConfig["ember"]>["claims"]>;

/** How many runs one session has at once; the next ones wait in line. */
const AT_ONCE = 16;

interface Session {
  running: number;
  line: Array<{ go: () => void; stop: (e: Error) => void }>;
}

const bounded = new WeakMap<ClaimsFn, (session: AuthSession) => Promise<unknown>>();

/**
 * The `ember.claims` of `config`, undefined without one. Each run has `ember.fetchTimeoutMs` (its default where that is
 * off). When one runs out of it, those waiting in line behind it fail too: a function that calls the app with this very
 * session is such a line, each run waiting for the next, and it has to end as a whole.
 */
export function appClaimsOf(config: EmberAuthConfig | BetterAuthOptions): ((session: AuthSession) => Promise<unknown>) | undefined {
  const claims = (config as EmberAuthConfig).ember?.claims;
  if (!claims) return undefined;
  let run = bounded.get(claims);
  if (!run) bounded.set(claims, (run = withEnd(claims, fetchTimeoutOf(config) || DEFAULT_FETCH_TIMEOUT_MS)));
  return run;
}

function withEnd(claims: ClaimsFn, ms: number): (session: AuthSession) => Promise<unknown> {
  const sessions = new Map<string, Session>();
  return async (session) => {
    const id = session.session.id;
    let s = sessions.get(id);
    if (!s) sessions.set(id, (s = { running: 0, line: [] }));
    const { line } = s;
    // Whoever leaves hands its place on, so a place taken from the line is counted already.
    if (s.running >= AT_ONCE) await new Promise<void>((go, stop) => line.push({ go, stop }));
    else s.running++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const answer = claims(session);
      if (typeof (answer as { then?: unknown } | null | undefined)?.then !== "function") return answer;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const e = new Error(`it did not settle within ${ms} ms (it must not call this app with the session it is given: that call would wait for these claims)`);
          reject(e);
          for (const w of line.splice(0)) w.stop(e);
        }, ms);
      });
      return await Promise.race([answer, late]);
    } finally {
      clearTimeout(timer);
      const next = line.shift();
      if (next) next.go();
      else if (--s.running === 0) sessions.delete(id);
    }
  };
}
