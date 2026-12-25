// The Better Auth component of a `convexTest` (`register` of `@freecorps/ember-auth/test`): an auth database of its own,
// which that package opens (nothing here knows Better Auth). Here: who may call it, its writes within the harness's one
// transaction at a time, and their delivery to the organizations' shards, which runs the app's triggers.
import { type AnyFunctionReference, getFunctionName, type Identity, type ReplicaTableSpec, type TriggersDefinition } from "@freecorps/ember-server";
import { APPLY_ROWS, type HeldEnd, type HeldRunner } from "./held-run.ts";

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
  begin(): void;
  commit(): AuthDelivery[];
  rollback(): void;
  userWithoutOrganization(): boolean;
  call(kind: "query" | "mutation", fn: string, args: unknown): unknown;
  claims(userId: string, sessionId: string): Promise<Record<string, unknown> | null>;
  close(): void;
}
export type OpenTestAuth = (o: { config: unknown; env: Record<string, unknown>; now: () => number }) => Promise<TestAuth>;

const closedError = () => new Error("emberTest: this harness is closed (t.close())");
type AnyCtx = { runQuery?(ref: unknown, args?: unknown): unknown; runMutation?(ref: unknown, args?: unknown): unknown };

export class AuthOfTest {
  private told = false;
  private closed = false;
  /** Whether the run that is open wrote. */
  private writing = false;

  constructor(
    readonly name: string,
    private readonly auth: TestAuth,
    private readonly harness: () => HeldRunner,
    private readonly triggers: () => TriggersDefinition | undefined,
  ) {}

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
      if (this.auth.userWithoutOrganization() && !this.told && this.triggers()?.tables["auth:user"]?.length) {
        this.told = true;
        console.warn('convexTest: a user was written who is in no organization, so the app\'s triggers on "auth:user" did not run. Ember copies a user to the shard of each organization that they are a member of, in production too, and the triggers run there: for this user when they become a member. (Said once.)');
      }
      if (failed) {
        const e = failed.error as Error;
        e.message += ` (in a trigger, or the copy, of ${failed.shard}. The auth row was kept, and so was the rest of the transaction that wrote it: on Ember the triggers of an auth table run after that write, in the organization's shard. The next auth write of the test delivers the row again, as it is then: change it or delete it, or that write fails too)`;
        throw e;
      }
    },
    rollback: () => {
      if (!this.writing) return;
      this.writing = false;
      this.auth.rollback();
    },
  };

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
