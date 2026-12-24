// `ConvexReactClient` (convex 1.52.0) over `EmberClient`. Internal: `/react` exports it.
import { EmberClient, watchAuth, type EmberClientOptions, type OptimisticLocalStore as EmberStore, type QuerySnapshot, type WebSocketConstructor } from "@freecorps/ember-client";
import { unverifiedJwtPayload } from "@freecorps/ember-values";
import { loggerOf, type Logger } from "./logger.ts";
import { refHere, storeOf } from "./refs.ts";
import type { ArgsAndOptions, CallableHere, FunctionArgs, FunctionReference, FunctionReturnType, OptimisticUpdate, OptionalRestArgs } from "./types.ts";

export type AuthTokenFetcher = (args: { forceRefreshToken: boolean }) => Promise<string | null | undefined>;

export interface ConvexReactClientOptions {
  /** Asks before the page goes while a mutation or an action has no answer. Default true in a browser. */
  unsavedChangesWarning?: boolean;
  webSocketConstructor?: typeof WebSocket;
  verbose?: boolean;
  /** `false`: nothing is logged. */
  logger?: Logger | boolean;
  /** How long before it expires the token is renewed. Default 10. */
  authRefreshTokenLeewaySeconds?: number;
  /** Nothing is sent before `setAuth` gave a token. */
  expectAuth?: boolean;
  /** No effect: an Ember address has no form to check. */
  skipConvexDeploymentUrlCheck?: boolean;
  /** No effect: the first token is always used until it is about to expire. */
  initialAuthTokenReuse?: boolean;
  /** Not supported: throws. */
  reportDebugInfoToConvex?: never;
  /** Not supported: throws. `ember: { onError }` hears of every error that is no call's. */
  onServerDisconnectError?: never;
  /** `EmberClient`'s own options. `defaultShard` is `"global:main"` unless given here. */
  ember?: Omit<EmberClientOptions, "url" | "auth">;
}

type Source = (opts?: { fresh?: boolean }) => Promise<string | null>;

/** `EmberClient`'s calls as these use them: a reference that `refHere` passed, and what the caller's types checked. */
interface Calls {
  watchQuery<T>(ref: unknown, args: unknown): { subscribe(listener: () => void): () => void; getSnapshot(): QuerySnapshot<T> };
  subscribe<T>(ref: unknown, args: unknown, options: undefined, listener: (snapshot: QuerySnapshot<T>) => void): () => void;
  mutation<T>(ref: unknown, args: unknown, options: unknown): Promise<T>;
  action<T>(ref: unknown, args: unknown): Promise<T>;
}

export interface MutationOptions<Args = Record<string, unknown>> {
  optimisticUpdate?: OptimisticUpdate<Args> | undefined;
}

export interface Watch<T> {
  /** Calls back when the result changes. Returns the function that stops it. */
  onUpdate(callback: () => void): () => void;
  /** The result, `undefined` while there is none. Throws the query's error. */
  localQueryResult(): T | undefined;
}

export type ConnectionState = {
  hasInflightRequests: boolean;
  isWebSocketConnected: boolean;
  timeOfOldestInflightRequest: Date | null;
  hasEverConnected: boolean;
  /** How many times a socket opened. An app that uses several shards has one for each. */
  connectionCount: number;
  /** Failed attempts since a socket last opened. */
  connectionRetries: number;
  inflightMutations: number;
  inflightActions: number;
};

/** Tokens asked for by force one after the other, all refused: signed out, as on Convex. */
const MAX_FORCED = 3;
/** A refusal this long after the last one is another matter. */
const FORGET_MS = 60_000;
/** A token this new is given again: the refusal is of the one before it (each shard's socket has its own). */
const JUST_FORCED_MS = 1_000;

export class ConvexReactClient {
  /** The Ember client underneath: for what Convex has no name for (`{ shard }`, channels, files). */
  readonly ember: EmberClient;
  readonly logger: Logger;
  /** @internal The shard of a function that names none. */
  readonly defaultShard: string;
  /** @internal */
  readonly fetch: typeof globalThis.fetch | undefined;
  private readonly calls: Calls;
  private readonly leeway: number;
  private stopAuth: (() => void) | undefined;
  /** `expectAuth`: what the calls made before `setAuth` wait for. */
  private firstToken: ((source: Source) => void) | undefined;
  private readonly inflight = new Set<{ at: Date; action: boolean }>();
  private readonly watchers = new Set<(state: ConnectionState) => void>();
  private readonly sockets = { open: new Set<string>(), waiting: new Set<string>(), count: 0, retries: 0 };
  private state: ConnectionState | undefined;

  constructor(
    readonly url: string,
    options: ConvexReactClientOptions = {},
  ) {
    if (typeof url !== "string" || !url.includes("://")) throw new Error(`ConvexReactClient: not an absolute URL: ${url}`);
    for (const name of ["reportDebugInfoToConvex", "onServerDisconnectError", "baseClient"]) if ((options as Record<string, unknown>)[name]) throw new Error(`ConvexReactClient: ${name} is not supported on Ember`);
    this.logger = loggerOf(options.logger, options.verbose);
    const first = new Promise<Source>((resolve) => options.expectAuth && (this.firstToken = resolve));
    this.leeway = (options.authRefreshTokenLeewaySeconds ?? 10) * 1000;
    const WebSocket = options.webSocketConstructor as WebSocketConstructor | undefined;
    this.defaultShard = options.ember?.defaultShard ?? "global:main";
    this.fetch = options.ember?.fetch;
    this.ember = new EmberClient({
      refreshAuthBeforeExpiryMs: this.leeway,
      retryRefusedAuth: true,
      onError: (e) => this.logger.error(`[EMBER] ${e.code}: ${e.message}`),
      ...(WebSocket && { WebSocket }),
      ...(options.expectAuth && { auth: async (opts) => (await first)(opts) }),
      ...options.ember,
      defaultShard: this.defaultShard,
      url,
    });
    this.calls = this.ember as unknown as Calls;
    this.ember.onConnectionStateChange(() => this.socketsMoved());
    if (options.unsavedChangesWarning !== false) {
      if (typeof window !== "undefined" && window.addEventListener) {
        window.addEventListener("beforeunload", (e) => {
          if (!this.inflight.size) return;
          e.preventDefault();
          e.returnValue = true;
        });
      } else if (options.unsavedChangesWarning) throw new Error("ConvexReactClient: unsavedChangesWarning needs window.addEventListener");
    }
  }

  // ------------------------------------------------------------------------------------------------ auth

  /**
   * `fetchToken` gives the tokens from now on; `onChange` hears when the client is signed in (a token is in use) and
   * when it is not (no token, or the server refused one and the next). README, "Differences": `true` comes before the
   * server has seen the token.
   */
  setAuth(fetchToken: AuthTokenFetcher, onChange: (isAuthenticated: boolean) => void = () => {}, onRefreshChange: (isRefreshing: boolean) => void = () => {}): void {
    if (typeof fetchToken === "string") throw new Error("ConvexReactClient.setAuth takes an async function that gives the token, not the token");
    this.stopAuth?.();
    const auth = watchAuth(this.ember);
    let current = true;
    /** The last answer: used again until it is about to expire. Null: there is none, and it is not asked for again. */
    let held: string | null | undefined;
    let forced = 0;
    let forcedAt = -Infinity;
    let signedIn: boolean | undefined;
    let refreshing = false;
    const tell = (now: boolean, busy: boolean) => {
      if (refreshing !== busy) onRefreshChange((refreshing = busy));
      if (signedIn !== now) onChange((signedIn = now));
    };
    /** Signed out for good, as on Convex: the open sockets go on without a token, until the next `setAuth`. */
    const signOut = () => {
      if (!current) return;
      const had = held || signedIn;
      held = null;
      this.stopAuth?.();
      tell(false, false);
      if (had) this.ember.clearAuth();
    };
    const source: Source = async (opts) => {
      // A refusal shows as `refreshing` once the call that asks for the next token returned.
      await null;
      const before = held;
      if (opts?.fresh) {
        const now = Date.now();
        if (before && now - forcedAt < JUST_FORCED_MS) return before;
        forced = now - forcedAt > FORGET_MS ? 1 : forced + 1;
        forcedAt = now;
        const token = forced > MAX_FORCED ? null : await fetchToken({ forceRefreshToken: true }).catch((e: unknown) => this.logger.error(e));
        if (token && token !== before) return (held = token);
        signOut();
        return null;
      }
      const renew = auth.getSnapshot().refreshing;
      if (before === null || (before && !renew && !this.expires(before))) return before;
      return (held = (before === undefined && (await fetchToken({ forceRefreshToken: false }))) || (await fetchToken({ forceRefreshToken: true })) || null);
    };
    const moved = () => {
      const { status, refreshing: busy } = auth.getSnapshot();
      if (!current || status === "loading") return;
      if (status === "authenticated") tell(true, busy);
      else signOut();
    };
    if (this.firstToken) {
      // What was called before now waits for this very source.
      this.firstToken(source);
      this.firstToken = undefined;
    } else this.ember.setAuth(source);
    const off = auth.subscribe(moved);
    this.stopAuth = () => {
      if (!current) return;
      current = false;
      if (refreshing) onRefreshChange((refreshing = false));
      off();
    };
    moved();
  }

  clearAuth(): void {
    this.stopAuth?.();
    this.firstToken?.(async () => null);
    this.firstToken = undefined;
    this.ember.clearAuth();
  }

  private expires(token: string): boolean {
    const exp = unverifiedJwtPayload(token)?.exp;
    return typeof exp === "number" && exp * 1000 - this.leeway <= Date.now();
  }

  // ------------------------------------------------------------------------------------------------ calls

  watchQuery<Query extends FunctionReference<"query">>(query: Query & CallableHere<Query>, ...args: OptionalRestArgs<Query>): Watch<FunctionReturnType<Query>> {
    const { subscribe, getSnapshot } = this.calls.watchQuery<FunctionReturnType<Query>>(refHere(this, query), args[0] ?? {});
    return {
      onUpdate: (callback) => subscribe(() => callback()),
      localQueryResult: () => {
        const { error, value } = getSnapshot();
        if (error) throw error;
        return value;
      },
    };
  }

  /** The result that a subscription of the same query has, or the first one that comes. */
  async query<Query extends FunctionReference<"query">>(query: Query & CallableHere<Query>, ...args: OptionalRestArgs<Query>): Promise<FunctionReturnType<Query>> {
    return new Promise((resolve, reject) => {
      let done = false;
      const off = this.calls.subscribe<FunctionReturnType<Query>>(refHere(this, query), args[0] ?? {}, undefined, ({ status, value, error }) => {
        if (status === "loading" || done) return;
        done = true;
        // Not inside its own first call back, where `off` is not there yet.
        queueMicrotask(() => off());
        if (error) reject(error);
        else resolve(value as FunctionReturnType<Query>);
      });
    });
  }

  /** Subscribes to a query for a while (5 s), so that a component that needs it soon finds the result. */
  prewarmQuery<Query extends FunctionReference<"query">>(options: { query: Query & CallableHere<Query>; args: FunctionArgs<Query>; extendSubscriptionFor?: number }): void {
    setTimeout(this.calls.watchQuery(refHere(this, options.query), options.args ?? {}).subscribe(() => {}), options.extendSubscriptionFor ?? 5_000);
  }

  mutation<Mutation extends FunctionReference<"mutation">>(mutation: Mutation & CallableHere<Mutation>, ...rest: ArgsAndOptions<Mutation, MutationOptions<FunctionArgs<Mutation>>>): Promise<FunctionReturnType<Mutation>> {
    const [args, options] = rest;
    const update = options?.optimisticUpdate;
    const optimisticUpdate =
      update &&
      ((store: EmberStore, a: FunctionArgs<Mutation>) => {
        if ((update(storeOf(this, store), a) as unknown) instanceof Promise) this.logger.warn("Optimistic update handler returned a Promise. Optimistic updates should be synchronous.");
      });
    return this.track(false, this.calls.mutation(refHere(this, mutation), args, { optimisticUpdate }));
  }

  action<Action extends FunctionReference<"action">>(action: Action & CallableHere<Action>, ...args: OptionalRestArgs<Action>): Promise<FunctionReturnType<Action>> {
    return this.track(true, this.calls.action(refHere(this, action), args[0]));
  }

  private track<T>(action: boolean, call: Promise<T>): Promise<T> {
    const request = { at: new Date(), action };
    this.inflight.add(request);
    this.moved();
    const done = () => {
      this.inflight.delete(request);
      this.moved();
    };
    call.then(done, done);
    return call;
  }

  // ------------------------------------------------------------------------------------------------ connection

  /** The same object until something of it changes. */
  connectionState(): ConnectionState {
    const all = [...this.inflight];
    const { open, count, retries } = this.sockets;
    const actions = all.filter((r) => r.action).length;
    return (this.state ??= {
      hasInflightRequests: all.length > 0,
      isWebSocketConnected: open.size > 0,
      timeOfOldestInflightRequest: all[0]?.at ?? null,
      hasEverConnected: count > 0,
      connectionCount: count,
      connectionRetries: retries,
      inflightMutations: all.length - actions,
      inflightActions: actions,
    });
  }

  subscribeToConnectionState(callback: (state: ConnectionState) => void): () => void {
    const watcher = (state: ConnectionState) => callback(state);
    this.watchers.add(watcher);
    return () => void this.watchers.delete(watcher);
  }

  private socketsMoved(): void {
    const { open, waiting } = this.sockets;
    const now = Object.entries(this.ember.connectionState().shards);
    const enter = (seen: Set<string>, state: string, entered: () => void) => {
      for (const [shard, s] of now) if (s === state && !seen.has(shard)) entered();
      seen.clear();
      for (const [shard, s] of now) if (s === state) seen.add(shard);
    };
    enter(waiting, "waiting", () => this.sockets.retries++);
    enter(open, "open", () => ((this.sockets.count++, (this.sockets.retries = 0))));
    this.moved();
  }

  private moved(): void {
    const before = JSON.stringify(this.state);
    this.state = undefined;
    const state = this.connectionState();
    if (before !== JSON.stringify(state)) for (const w of [...this.watchers]) w(state);
  }

  async close(): Promise<void> {
    this.stopAuth?.();
    this.firstToken?.(async () => null);
    this.firstToken = undefined;
    this.ember.close();
  }
}
