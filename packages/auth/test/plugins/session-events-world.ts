/**
 * #235 slice 5b (`session-events.test.ts`): an app that subscribes to session events, at one Auth DO without profile sync,
 * and at N = 2 with it (its lineage next to the session events' own). `sessionWorld` is what a test changes: where the
 * events go, and whether the app subscribes at all (read by the runtime's wrap at each start of the object).
 */
import { authOutbox } from "@freecorps/ember-runtime";
import { internalMutation, authSessionEvent, unsafeRef } from "@freecorps/ember-server";
import { emberAuthLazy } from "../../src/lazy.ts";
import { SESSION_EVENTS, type SessionEventKind } from "../../src/session-events.ts";
import { withTestShards } from "../../src/shards/flag.ts";
import { emberAuth } from "../../src/worker.ts";
import { ORIGIN } from "./auth.config.ts";

export const sessionWorld: { to: (host: string, s: { id: string; userId: string; createdAt: number }) => string; off: boolean } = { to: (host) => `sess:${host}`, off: false };
export const SESSION_PLACE_KEY = "7e".repeat(32);

/** The app's subscriber: what it got, in order. */
export const onSession = internalMutation({
  args: authSessionEvent,
  handler: (ctx, event) => {
    ctx.db.insert("sessionEvents" as never, { userId: event.userId, event } as never);
  },
});

const options = (host: string, kinds?: SessionEventKind[]) => ({
  emailAndPassword: { enabled: true },
  baseURL: ORIGIN,
  trustedOrigins: [ORIGIN],
  rateLimit: { enabled: false },
  ember: { replicate: { events: { session: { to: (s: { id: string; userId: string; createdAt: number }) => sessionWorld.to(host, s), fn: unsafeRef("app:onSession") as never, ...(kinds ? { kinds } : {}) } } } },
});
const FAST = { backoffBaseMs: 20, backoffMaxMs: 100, journalGraceMs: 500, replication: { backoffBaseMs: 20, backoffMaxMs: 100 } };

const oneOutbox = authOutbox({ fn: "no:sync", ...FAST });
export const sessionsOne = emberAuth(options("one") as never, { project: "plug-sessions", binding: "AUTH_SESSIONS_ONE" });
const OneAuth = oneOutbox.wrap(sessionsOne.Auth);
type Source = { [SESSION_EVENTS](): unknown };
export class SessionsOneAuth extends OneAuth {
  [SESSION_EVENTS]() {
    return sessionWorld.off ? undefined : (OneAuth.prototype as unknown as Source)[SESSION_EVENTS].call(this);
  }
}

// As the generated Worker's entry builds it: `emberAuthLazy`, told by the CLI that the config subscribes.
const twoOutbox = authOutbox({ shard: "global:main", fn: "users:sync", ...FAST });
const twoSettings = withTestShards({ sessionEvents: true, project: "plug-sessions", binding: "AUTH_SESSIONS_TWO", onUserChange: twoOutbox.onUserChange }, { shards: 2, placeKey: SESSION_PLACE_KEY });
export const sessionsTwo = emberAuthLazy(async () => ({ default: options("two", ["create", "update", "delete"]) }), twoSettings, () => import("../../src/worker.ts"));
export const SessionsTwoAuth = twoOutbox.wrap(sessionsTwo.Auth);
