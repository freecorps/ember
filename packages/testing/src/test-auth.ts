// The Better Auth component of a `convexTest` (`register` of `@freecorps/ember-auth/test`): an auth database of its own,
// which that package opens (nothing here knows Better Auth). Here: who may call it, its writes within the harness's one
// transaction at a time, their delivery to the organizations' shards, which runs the app's triggers, and `ctx.authAdmin`
// and the commands of `ctx.authCommands`, which that package applies.
import { type AnyFunctionReference, type AuthAdminHost, getFunctionName, type Identity, makeId, type ReplicaTableSpec, type SqlDriver, type TriggersDefinition } from "@freecorps/ember-server";
import { ALONE, APPLY_ROWS, type AuthRun, type HeldEnd, type HeldRunner, SHARD } from "./held-run.ts";

/** What a module of `@freecorps/ember-auth/test` has the opener under. */
export const TEST_AUTH: unique symbol = Symbol.for("ember.testing.auth") as never;

export interface AuthDelivery {
  shard: string;
  rows: Array<{ table: string; id: string | number; op: "upsert" | "delete"; doc?: Record<string, unknown> }>;
  done(): void;
}
/** What the opener answers (`TestAuth` of `@freecorps/ember-auth`). */
export interface TestAuth {
  replicas: ReplicaTableSpec[];
  shards: number;
  events: boolean;
  begin(): void;
  commit(): AuthDelivery[];
  rollback(): void;
  written(): { user: boolean; alone: boolean; session: boolean };
  commandsAt(driver: SqlDriver): number | null;
  send(o: { shard: string; driver: SqlDriver; onComplete(fn: string, args: unknown): void; deliver(): void }): Promise<void>;
  admin(source: string, run: AuthRun | undefined): { host: AuthAdminHost; ended(): Promise<unknown> };
  call(kind: "query" | "mutation", fn: string, args: unknown): unknown;
  claims(userId: string, sessionId: string): Promise<Record<string, unknown> | null>;
  refused(): Error | undefined;
  /** The options that are still to write in the app's config, or "". */
  missing: string;
  close(): void;
}
export type OpenTestAuth = ((o: { config: unknown; env: Record<string, unknown>; now: () => number; shards?: number | undefined }) => Promise<TestAuth>) & {
  /** Loads ember/auth.config.ts, whose `todo()`s are recorded then, and answers its default export. */
  load(module: () => Promise<unknown>): Promise<unknown>;
};

/** Real time, whatever fakes the timers later. */
const [realSetTimeout, realClearTimeout] = [globalThis.setTimeout.bind(globalThis), globalThis.clearTimeout.bind(globalThis)];
/** How long a hook goes on after its call was answered, before the console says what the test waits for. */
const STUCK_MS = 2_000;
const closedError = () => new Error("emberTest: this harness is closed (t.close())");
type AnyCtx = { runQuery?(ref: unknown, args?: unknown): unknown; runMutation?(ref: unknown, args?: unknown): unknown };

/** What the harness added to an error's message: `convexTest` gives the error Convex's message, and keeps this after it. */
export const notes = new WeakMap<Error, string>();

export class AuthOfTest {
  private readonly told = new Set<string>();
  private closed = false;
  /** Whether the run that is open wrote. */
  private writing = false;

  constructor(
    readonly name: string,
    private readonly auth: TestAuth,
    private readonly harness: () => HeldRunner,
    /** What `finishAllScheduledFunctions` waits for. */
    private readonly track: (work: Promise<unknown>) => void,
    private readonly app: () => { triggers: TriggersDefinition | undefined; /** It has `users:sync`. */ profileSync: boolean },
  ) {}

  /** Throws what a call of Better Auth failed with because its config is not whole, also when the app caught it. */
  check(): void {
    const e = this.auth.refused();
    if (e) throw e;
  }

  /** An error about a copied table (or an index of one) that is not there says what the app's config lacks. */
  explain(e: Error): void {
    if (this.auth.missing && /Unknown table "auth:|ndex auth:/.test(e.message) && !e.message.includes(this.auth.missing)) e.message += `. ${this.auth.missing}`;
  }

  get shards(): number {
    return this.auth.shards;
  }

  /** The component's function that `ref` names (`adapter:create`), or undefined. */
  functionOf(ref: unknown): string | undefined {
    const name = typeof ref === "function" ? "" : getFunctionName(ref as AnyFunctionReference);
    const prefix = `@${this.name}/`;
    return name.startsWith(prefix) ? name.slice(prefix.length) : undefined;
  }

  /** The ctx of code the test wrote, which may call the component; `alone` is given where the ctx is no transaction. */
  ctx<C>(ctx: C, alone?: (kind: "query" | "mutation", ref: unknown, args: unknown) => Promise<unknown>): C {
    const { runQuery, runMutation } = ctx as AnyCtx;
    const run = (kind: "query" | "mutation", ref: unknown, args: unknown) => (alone && this.functionOf(ref) !== undefined ? alone(kind, ref, args) : this.run(kind, ref, args));
    return {
      ...ctx,
      ...(runQuery ? { runQuery: (ref: unknown, args?: unknown) => run("query", ref, args) ?? runQuery(ref, args) } : {}),
      ...(runMutation ? { runMutation: (ref: unknown, args?: unknown) => run("mutation", ref, args) ?? runMutation(ref, args) } : {}),
    };
  }

  /** A Promise, as Convex's; undefined: not the component's. */
  private run(kind: "query" | "mutation", ref: unknown, args: unknown): Promise<unknown> | undefined {
    const fn = this.functionOf(ref);
    if (fn === undefined) return undefined;
    if (this.closed) return Promise.reject(closedError());
    // At once, and not in the Promise: two calls of one `Promise.all` go one after the other.
    try {
      if (kind === "mutation" && !this.writing) {
        this.auth.begin();
        this.writing = true;
      }
      return Promise.resolve(this.auth.call(kind, fn, args));
    } catch (e) {
      return Promise.reject(e as Error);
    }
  }

  /** The end of the run whose ctx had `ctx()`: its auth writes stay or go with it, and those that stay reach the shards. */
  readonly end: HeldEnd = {
    commit: () => {
      if (!this.writing) return;
      this.writing = false;
      const failed = this.deliver();
      if (failed) {
        const e = failed.error as Error;
        const note = ` (in a trigger, or the copy, of ${failed.shard}. The auth row was kept, and so was the rest of the transaction that wrote it: on Ember the triggers of an auth table run after that write, in the organization's shard. The next auth write of the test delivers the row again, as it is then: change it or delete it, or that write fails too)`;
        e.message += note;
        notes.set(e, note);
        throw e;
      }
    },
    rollback: () => {
      if (!this.writing) return;
      this.writing = false;
      this.auth.rollback();
    },
  };

  /** Ends the auth transaction that is open, and gives the shards what they do not have yet; answers the first that refused it. */
  private deliver(): { error: unknown; shard: string } | undefined {
    let failed: { error: unknown; shard: string } | undefined;
    const stuck = new Set<string>();
    for (const d of this.auth.commit()) {
      // In order: what comes after one that a shard refused waits with it.
      if (stuck.has(d.shard)) continue;
      try {
        this.harness()[APPLY_ROWS](d.shard, "auth", d.rows);
        d.done();
      } catch (error) {
        stuck.add(d.shard);
        failed ??= { error, shard: d.shard };
      }
    }
    const { user, alone, session } = this.auth.written();
    const { triggers, profileSync } = this.app();
    if (alone && triggers?.tables["auth:user"]?.length) {
      this.say("alone", 'a user was written who is in no organization, so the app\'s triggers on "auth:user" did not run. Ember copies a user to the shard of each organization that they are a member of, in production too, and the triggers run there: for this user when they become a member');
    }
    if (user && profileSync) this.say("sync", "a user was written, and users:sync does not run in a test, as it does in production after such a write. A test that needs what it writes calls it: t.mutation(internal.users.sync, { ... })");
    if (session && this.auth.events) this.say("events", "a session was created or deleted, and session events (ember.replicate.events.session) are not sent in a test. A test that needs what their function does calls it: t.mutation(internal.<module>.<fn>, { ... })");
    return failed;
  }

  private say(what: string, message: string): void {
    if (this.told.has(what)) return;
    this.told.add(what);
    console.warn(`convexTest: ${message}. (Said once.)`);
  }

  /** What Better Auth wrote for a command or for `ctx.authAdmin`: nobody waits for the shards, so a refusal is told. */
  private readonly delivered = (): void => {
    if (this.closed) return;
    this.auth.begin();
    const failed = this.deliver();
    if (failed) console.error(`convexTest: ${failed.shard} refused the rows of an auth write (in a trigger, or the copy): they wait, and go again with the next auth write`, failed.error);
  };

  /** When the commands of a shard are due (null: none waits). */
  commandsAt(shard: string): number | null {
    return this.auth.commandsAt(this.harness()[SHARD](shard).driver);
  }

  /** Sends the commands of a shard that are due. Rejects when the app's Better Auth does not start. */
  send(shard: string): Promise<void> {
    return this.harness()[ALONE]("the commands of ctx.authCommands", async () => {
      if (this.closed) return;
      const { driver, queue } = this.harness()[SHARD](shard);
      const onComplete = (fn: string, args: unknown) => queue([{ id: makeId("job", Date.now(), Math.random), fn, args, kind: "mutation", runAt: Date.now() }]);
      await this.auth.send({ shard, driver, onComplete, deliver: this.delivered });
    });
  }

  /** `ctx.authAdmin` of an action in `shard`: each call alone. One that answers at its limit of time is not over yet, and what it writes after that stays, as in production. */
  admin(shard: string, run: AuthRun | undefined): AuthAdminHost {
    const { host, ended } = this.auth.admin(shard, run);
    const alone = (fn: () => Promise<unknown>, after?: () => void): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const work = this.harness()[ALONE]("ctx.authAdmin", async () => {
          if (this.closed) throw closedError();
          try {
            const value = await fn();
            after?.();
            resolve(value);
          } catch (e) {
            reject(this.closed ? closedError() : (e as Error));
            const stuck = realSetTimeout(() => {
              if (!this.closed) this.say("stuck", "a call of ctx.authAdmin answered Unavailable, and a hook of the app's Better Auth that it began still runs. The next call of the test waits for its end, and a hook that waits for a timer ends when the test's clock gets there: vi.runAllTimers(), or vi.advanceTimersByTime(ms)");
            }, STUCK_MS);
            await ended();
            realClearTimeout(stuck);
            after?.();
          }
        });
        this.track(work.catch(reject));
      });
    return {
      read: (...a) => alone(() => host.read(...a)),
      write: (...a) => alone(() => host.write(...a), this.delivered),
    };
  }

  /** `withIdentity({ subject, sessionId })` of a session that the test wrote: with the claims of Ember's token, under the given ones. */
  async identity(i: Identity): Promise<Identity> {
    if (this.closed) throw closedError();
    const session = i.claims?.sessionId;
    const claims = typeof session === "string" ? await this.auth.claims(i.subject, session) : null;
    return claims ? { ...i, claims: { ...claims, ...i.claims } } : i;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.auth.close();
  }
}
