// `convexTest`'s `t.run` (#242): the callback, asynchronous as Convex's is, is one mutation. The harness opens a
// transaction on the shard's database, and it commits when the callback's Promise resolves and rolls back when it
// rejects. Until then every other call of the harness waits, as in convex-test: one connection has one transaction, so a
// call that went on would write inside it, and be undone with it.
import { AsyncLocalStorage } from "node:async_hooks";
import type { ActionStorage, AnyDataModel, AppClaims, AppStorage, Auth, AuthAdminHost, FileSigner, GenericDataModel, Job, MutationCtx, QueryCtx, SqlDriver, StoredFile } from "@freecorps/ember-server";
import type { SystemReader } from "./system-tables.ts";

/** The methods of `emberTest`'s harness that `convexTest` calls: not part of `EmberTest`'s API. */
export const RUN_HELD: unique symbol = Symbol("ember.testing.runHeld");
export const RUN_ACTION: unique symbol = Symbol("ember.testing.runAction");
export const CALL_APP: unique symbol = Symbol("ember.testing.callApp");
export const HELD_WAIT: unique symbol = Symbol("ember.testing.heldWait");
export const APPLY_ROWS: unique symbol = Symbol("ember.testing.applyRows");
export const ALONE: unique symbol = Symbol("ember.testing.alone");
export const SHARD: unique symbol = Symbol("ember.testing.shard");
export const DUE: unique symbol = Symbol("ember.testing.due");
/** The option of `emberTest` that `convexTest` gives it. */
export const AUTH_HOST: unique symbol = Symbol("ember.testing.authHost");

/** The option of `emberTest` that says that `convexTest` has opened the module-level env, and closes it. */
export const ENV_OPEN: unique symbol = Symbol("ember.testing.envOpen");
/** The option of `emberTest` that hears of the calls that actions make with their `ctx`. */
export const CTX_CALLS: unique symbol = Symbol("ember.testing.ctxCalls");

/** What `defineApp({ storage })` says of files. */
export type FileRules = Required<Pick<AppStorage, "fileIds" | "unreferenced" | "deleteInUse">>;
/** The option of `emberTest` that says it where the app does not. `told`: it made a difference: some content was stored twice, a file was kept, one that a document names was deleted. */
export const FILE_RULES: unique symbol = Symbol("ember.testing.fileRules");
export interface FileRulesDefault extends FileRules {
  told(rule: keyof FileRules): void;
  /** Of the app alone: `convexTest` says nothing of it. */
  knownUploads?: AppStorage["knownUploads"];
  /** The form of the URLs. */
  signer: FileSigner;
}

/** A job's run of an action, as the runtime's: `ctx.authAdmin` derives the ids of its writes from it. */
export interface AuthRun {
  job: string;
  writes: Map<string, number>;
}
/** What `emberTest` asks of the Better Auth of a `convexTest`. */
export interface AuthHost {
  /** The app's Auth shards. Throws when nobody knows, so that the command of who asks is refused. */
  shards(): number;
  /** A transaction of this shard committed: it may have written commands (`ctx.authCommands`). */
  committed(shard: string): void;
  /** `ctx.authAdmin` of an action in `shard`. */
  admin(shard: string, run: AuthRun | undefined): AuthAdminHost;
}

type WithSystem<C extends { db: unknown }> = Omit<C, "db"> & { db: C["db"] & { /** Convex's system tables. (An app's functions have none on Ember: `ctx.scheduler`, `ctx.storage`.) */ system: SystemReader } };
/**
 * `ctx.auth` that the app's own functions take: `t.run((ctx) => total(ctx))`, as in Convex. Neither `emberTest` nor `convexTest` is told the
 * claims of `ember/auth.config.ts`, nor whether its data model has `auth:user`.
 */
export type OfAnyApp<Ctx> = Omit<Ctx, "auth"> & { auth: Auth<AppClaims, AnyDataModel[string]["document"]> & Auth<AppClaims, never> };
export type HeldMutationCtx<DM extends GenericDataModel = AnyDataModel> = WithSystem<MutationCtx<DM>>;
export type HeldQueryCtx<DM extends GenericDataModel = AnyDataModel> = WithSystem<QueryCtx<DM>>;
/** The ctx of `t.run`'s callback: a mutation's, and what an action does to files as Convex's `t.run` has it. */
export type HeldRunCtx<DM extends GenericDataModel = AnyDataModel> = Omit<HeldMutationCtx<DM>, "storage"> & { storage: MutationCtx["storage"] & Pick<ActionStorage, "store"> & { get: (id: string) => Promise<StoredBlob | null> } };
/** A file as Convex's `ctx.storage.get` gives it, a `Blob` (`.text()`, `.type`), that has what Ember's `StoredFile` has too. */
export type StoredBlob = StoredFile & Omit<Blob, "arrayBuffer">;
/** `ctx.storage.get` of `t.run`. (An action of the app gets Ember's `StoredFile`, there as in production.) */
export const blobsOf = (get: ActionStorage["get"], getMetadata: MutationCtx["storage"]["getMetadata"]) => async (id: string): Promise<StoredBlob | null> => {
  const file = await get(id);
  if (!file) return null;
  // (Stored without a type, it has none, as in convex-test; `StoredFile` says `application/octet-stream`.)
  const blob = new Blob([await file.arrayBuffer()], { type: getMetadata(id)?.contentType ?? "" });
  return Object.assign(blob, { storageId: file.storageId, sha256: file.sha256, contentType: file.contentType, body: blob.stream(), blob: async () => blob });
};
/** `run`: `t.run`'s callback. `mutation`, `query`: a function given to `t.mutation`, `t.query`, whose answer is encoded as theirs is. */
export type HeldKind = "run" | "mutation" | "query";
/** Told, synchronously and before any other call goes on, that the run committed or rolled back. What `commit` throws, the run rejects with. */
export interface HeldEnd {
  commit(): void;
  rollback(): void;
}
export interface HeldRunner {
  [RUN_HELD](kind: HeldKind, fn: (ctx: never, args: never) => unknown, args: unknown, opts?: { shard?: string; end?: HeldEnd }): Promise<unknown>;
  [RUN_ACTION](fn: (ctx: never, args: never) => unknown, args: unknown, opts?: { shard?: string }): Promise<unknown>;
  /** A function of the app, called by the app itself from outside its functions (`onShard`): internal ones too, with no identity and no claim to check. */
  [CALL_APP](kind: "query" | "mutation", ref: unknown, args: unknown, shard: string): Promise<unknown>;
  /** Waits until no run is open (an error inside one: `HeldRuns.wait`). */
  [HELD_WAIT](what: string): Promise<void>;
  /** Runs `fn` alone, as a run is. */
  [ALONE]<T>(what: string, fn: () => Promise<T>): Promise<T>;
  /** A shard's database, and its queue of jobs. */
  [SHARD](shard: string): { driver: SqlDriver; queue(jobs: Job[]): void };
  /** The rows of `.due()` indexes. */
  [DUE]: {
    /** Whether a turn has rows at the current clock. */
    waits(): boolean;
    /** Runs the turns whose time came before `at` (the current clock or earlier): what a job due at `at` finds done. */
    before(at: number): Promise<void>;
  };
  /** Rows of a source of replica tables, applied to a shard in one transaction, its triggers included. */
  [APPLY_ROWS](shard: string, source: string, rows: ReadonlyArray<{ table: string; id: string | number; op: "upsert" | "delete"; doc?: Record<string, unknown> }>): void;
}

/** `transaction`: a shard's transaction is open for as long as it runs. Better Auth's work (commands, `ctx.authAdmin`) holds none. */
type Hold = { open: boolean; transaction: boolean; done: Promise<void> };

export class HeldRuns {
  private readonly inside = new AsyncLocalStorage<Hold>();
  private current: Hold | undefined;

  /** Whether the code that asks runs inside the callback of the run that is open. */
  get isInside(): boolean {
    return this.inside.getStore()?.open === true;
  }

  /**
   * What to wait for: the end of the run that is open, or undefined when none is. Another run may take its place as this
   * one ends, so a caller asks again: `for (let w; (w = held.wait("t.query")); ) await w;`.
   * A call that Better Auth's own work makes (`onShard` in a callback) is a part of what runs, and goes on.
   */
  wait(what: string): Promise<void> | undefined {
    if (!this.current) return undefined;
    if (this.isInside) {
      if (!this.current.transaction) return undefined;
      throw new Error(`${what} inside t.run's callback (or a function given to t.mutation or t.query): it is one transaction, which would wait for itself. Use its ctx (ctx.runMutation, ctx.runQuery), or make the call after it`);
    }
    return this.current.done;
  }

  /** Runs `fn` alone: after the run that is open, if any, and with every other call waiting for it. */
  async alone<T>(what: string, fn: () => Promise<T>, transaction = false): Promise<T> {
    // From inside Better Auth's own work: the commands that a mutation of `onShard` left wait for its end, on a timer that nobody
    // awaits there. A test's `t.run` would be awaited.
    if (transaction && this.isInside && !this.current?.transaction) throw new Error(`${what} inside a callback of the app's Better Auth: it would wait for itself. Call a function of the app with onShard(env, shard)`);
    for (let w; (w = this.wait(what) ?? this.current?.done); ) await w;
    let end!: () => void;
    const hold: Hold = { open: true, transaction, done: new Promise((resolve) => (end = resolve)) };
    this.current = hold;
    try {
      return await this.inside.run(hold, fn);
    } finally {
      hold.open = false;
      this.current = undefined;
      end();
    }
  }
}

/** Turns of the event loop without a word of the functions that run, before they are taken to wait for a timer. */
const QUIET_TURNS = 8;
/** The same while a call of a `ctx` is under way, which may itself wait for the clock. */
const HELD_TURNS = 200;

/**
 * What the actions that run do with their `ctx`, for `finishAllScheduledFunctions`, which moves the clock while they run. An action's
 * own deadline (`setTimeout(() => stop.abort(), 5 * 60_000)`) must not pass while it works. In convex-test it has ended by then: its calls take
 * no turn of the event loop, and some of these do.
 */
export class CtxCalls {
  private quiet = 0;
  private underWay = 0;
  /** A function started or ended, or one of its calls did. */
  heard(): void {
    this.quiet = 0;
  }
  /** After each turn of the event loop: whether what runs waits for a timer. */
  isIdle(): boolean {
    return ++this.quiet > (this.underWay ? HELD_TURNS : QUIET_TURNS);
  }
  /** `api`, whose calls are heard. */
  watched = <A extends object>(api: A): A =>
    new Proxy(api, {
      get: (target, name) => {
        const f: unknown = Reflect.get(target, name);
        return typeof f !== "function" ? f : (...args: unknown[]) => this.during(() => f.apply(target, args) as unknown);
      },
    });
  private during(call: () => unknown): unknown {
    this.heard();
    const r = call();
    if (!(r instanceof Promise)) return r;
    this.underWay++;
    return r.finally(() => {
      this.underWay--;
      this.heard();
    });
  }
}
