// Runs the app's `ember.claims` with an end to it (#651): it answers every check of a session, so one that never settles
// would hang them all, and one that asks the app itself with the session it was given asks for its own answer.
import { DEFAULT_FETCH_TIMEOUT_MS, fetchTimeoutOf, type AuthSession, type EmberAuthConfig } from "./define.ts";
import type { BetterAuthOptions } from "better-auth";

type ClaimsFn = NonNullable<NonNullable<EmberAuthConfig["ember"]>["claims"]>;
export type AppClaims = (session: AuthSession) => Promise<unknown>;

/** How many runs one session has at once; the next ones wait in line. */
const AT_ONCE = 16;

interface Session {
  running: number;
  /** When a run last came to an end by itself, with an answer or a throw. */
  ended: number;
  line: Set<{ go: () => void; stop: (e: Error) => void }>;
  /** Nothing starts: see `over` below. Until a run has an answer, or none is left. */
  stuck: boolean;
}

/**
 * The `ember.claims` of `config`, undefined without one. Each call has `ember.fetchTimeoutMs` (its default where that is
 * off) from its start, the time in line included. A run that is out of time gives its place to the next in line, though
 * the app's function goes on.
 *
 * One per Auth object for the checks, and one of its own for each admin revoke, which the user's checks must not hold up.
 * Never one per isolate: a reset (`ctx.abort()`) runs no timer and no `finally` of what was going on, so what is counted here
 * has to go with the object, and not stay with the isolate.
 */
export function appClaimsOf(config: EmberAuthConfig | BetterAuthOptions): AppClaims | undefined {
  const claims = (config as EmberAuthConfig).ember?.claims;
  return claims && withEnd(claims, fetchTimeoutOf(config) || DEFAULT_FETCH_TIMEOUT_MS);
}

function withEnd(claims: ClaimsFn, ms: number): AppClaims {
  const sessions = new Map<string, Session>();
  const late = () => new Error(`it did not settle within ${ms} ms (it must not call this app with the session it is given: that call would wait for these claims)`);
  /** A place in `line`, for `ms` at most. Whoever leaves hands its place on, so the one taken here is counted already. */
  const place = (line: Session["line"]) =>
    new Promise<void>((resolve, reject) => {
      const leave = () => (clearTimeout(timer), line.delete(me));
      const me = { go: () => (leave(), resolve()), stop: (e: Error) => (leave(), reject(e)) };
      const timer = setTimeout(() => me.stop(late()), ms);
      line.add(me);
    });
  return async (session) => {
    const id = session.session.id;
    const until = Date.now() + ms;
    let s = sessions.get(id);
    if (!s) sessions.set(id, (s = { running: 0, ended: 0, line: new Set(), stuck: false }));
    const { line } = s;
    if (s.stuck) throw late();
    if (s.running >= AT_ONCE) await place(line);
    else s.running++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let out = false;
    try {
      const answer = claims(session);
      if (typeof (answer as { then?: unknown } | null | undefined)?.then !== "function") return answer;
      const over = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          out = true;
          reject(late());
          // Not one run ended since this call came, a whole deadline ago: a function that calls the app with this very
          // session makes such a chain, each run waiting for the next. It has to end as a whole, or its last one would
          // start another for ever. An end in that time says that runs do end, and that this one was late in the line.
          if (s.ended > until - ms) return;
          s.stuck = true;
          for (const w of [...line]) w.stop(late());
        }, until - Date.now());
      });
      const said = await Promise.race([answer, over]);
      s.stuck = false;
      return said;
    } finally {
      clearTimeout(timer);
      if (!out) s.ended = Date.now();
      const [next] = line;
      if (next) next.go();
      else if (--s.running === 0) sessions.delete(id);
    }
  };
}
