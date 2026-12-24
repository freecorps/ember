// `ConvexReactClient` (convex 1.52.0) over `EmberClient`. Internal: `/react` exports it.
import { EmberClient, unsafeRef, watchAuth, type EmberClientOptions, type HydratedQuery, type OptimisticLocalStore as EmberStore, type QuerySnapshot, type WebSocketConstructor } from "@freecorps/ember-client";
import { unverifiedJwtPayload } from "@freecorps/ember-values";
import { base, own, wire } from "./copy.ts";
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
  subscribe<T>(ref: unknown, args: unknown, options: { shard?: string } | undefined, listener: (snapshot: QuerySnapshot<T>) => void): () => void;
  mutation<T>(ref: unknown, args: unknown, options: unknown): Promise<T>;
  action<T>(ref: unknown, args: unknown): Promise<T>;
}

/** What Convex does otherwise inside its client: Ember's own methods, taken over by `convexWays`. */
interface Inside {
  lastAccepted: string | null | undefined;
  authWatchers: Set<() => void> | undefined;
  readonly hydrated: ReadonlyMap<string, { snapshot: QuerySnapshot }>;
  readonly hydrationOwners: WeakMap<object, unknown>;
  view(sub: unknown): { value: unknown } | null;
  hydrate(...entries: HydratedQuery[]): Promise<unknown> | undefined;
  post(kind: string, ...rest: unknown[]): Promise<unknown>;
}

/** The app gets copies of the results (`own`), and an action goes out once `connected` says so. */
function convexWays(client: EmberClient, connected: () => Promise<void> | undefined): Inside {
  const c = client as unknown as Inside;
  const { view, hydrate, post } = c;
  c.view = (sub) => {
    const b = view.call(c, sub);
    return b && { value: own(b.value) };
  };
  // A value that comes from the app (a server render, TanStack's cache) stays the app's. (The same entry again is the
  // same one for Ember too.)
  const entries = new WeakMap<object, HydratedQuery>();
  c.hydrate = (...all) => {
    const done = hydrate.apply(
      c,
      all.map((h) => {
        let mine = entries.get(h);
        if (!mine) {
          entries.set(h, (mine = { ...h, value: base(h.value) }));
          const owner = c.hydrationOwners.get(h);
          if (owner) c.hydrationOwners.set(mine, owner);
        }
        return mine;
      }),
    );
    for (const e of c.hydrated.values()) e.snapshot = own(e.snapshot.value) === e.snapshot.value ? e.snapshot : Object.freeze({ ...e.snapshot, value: own(e.snapshot.value) });
    return done;
  };
  // (Who called it is known by now, and looked at again before it goes.)
  c.post = async (kind, ...rest) => {
    if (kind === "action") await connected();
    return post.call(c, kind, ...rest);
  };
  return c;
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
/** For `who`, which is the same for every function that names its shard. */
const ANY = unsafeRef<"query">("a:b");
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
  private readonly inside: Inside;
  private closed = false;
  /** The actions that wait for the connection. */
  private readonly offline = new Set<() => void>();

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
    this.inside = convexWays(this.ember, () => (this.connected() ? undefined : new Promise((go) => this.offline.add(go))));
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

  /** @internal Called at each step of the sign-in: the token may be known since, well before a socket answered it. */
  readonly onToken = (moved: () => void): (() => void) => {
    const all = (this.inside.authWatchers ??= new Set());
    all.add(moved);
    return () => void all.delete(moved);
  };

  /** @internal Whom the token in use is of: `"anon"`, or `"?"` while a new source has not answered. */
  who(): string {
    return this.ember.identityScope(ANY).split("\0").slice(1, -1).join();
  }

  private alive(): void {
    if (this.closed) throw new Error("ConvexReactClient has already been closed.");
  }

  // ------------------------------------------------------------------------------------------------ auth

  /**
   * `fetchToken` gives the tokens from now on; `onChange` hears when the client is signed in (a token is in use) and
   * when it is not (no token, or the server refused one and the next). README, "Differences": `true` comes before the
   * server has seen the token.
   */
  setAuth(fetchToken: AuthTokenFetcher, onChange: (isAuthenticated: boolean) => void = () => {}, onRefreshChange: (isRefreshing: boolean) => void = () => {}): void {
    if (typeof fetchToken === "string") throw new Error("ConvexReactClient.setAuth takes an async function that gives the token, not the token");
    this.alive();
    this.stopAuth?.();
    const auth = watchAuth(this.ember);
    let current = true;
    /** The last answer: used again until it is about to expire. Null: there is none, and it is not asked for again. */
    let held: string | null | undefined;
    let forced = 0;
    let forcedAt = -Infinity;
    /** Asked for another token, the app gave the same one. */
    let same = false;
    const take = (token: string | null) => {
      same = token === held;
      return (held = token);
    };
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
        // Refused, but not before it was accepted: it was good, and has been revoked or has expired since.
        forced = before && before === this.inside.lastAccepted ? 1 : forced + 1;
        forcedAt = now;
        const token = forced > MAX_FORCED ? null : await fetchToken({ forceRefreshToken: true }).catch((e: unknown) => this.logger.error(e));
        if (token && token !== before) return take(token);
        signOut();
        return null;
      }
      const renew = auth.getSnapshot().refreshing;
      if (before === null || (before && !renew && !this.expires(before))) return before;
      return take((before === undefined && (await fetchToken({ forceRefreshToken: false }))) || (await fetchToken({ forceRefreshToken: true })) || null);
    };
    const moved = () => {
      const { status, refreshing: busy } = auth.getSnapshot();
      if (!current || status === "loading") return;
      // (A shard that keeps refusing what the others take is given up alone: `source` ends the session when no shard
      // takes the tokens.)
      if (status === "authenticated" || (held && !same)) tell(true, busy);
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
    this.alive();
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
    if ((args as unknown[])[1]) throw new Error("ConvexReactClient.watchQuery takes no options on Ember (`journal`)");
    const { subscribe, getSnapshot } = this.calls.watchQuery<FunctionReturnType<Query>>(refHere(this, query), wire(args[0] ?? {}));
    return {
      onUpdate: (callback) => {
        this.alive();
        return subscribe(() => callback());
      },
      localQueryResult: () => {
        if (this.closed) return undefined;
        const { error, value } = getSnapshot();
        if (error) throw error;
        return value;
      },
    };
  }

  /** The result that a subscription of the same query has, or the first one that comes. */
  async query<Query extends FunctionReference<"query">>(query: Query & CallableHere<Query>, ...args: OptionalRestArgs<Query>): Promise<FunctionReturnType<Query>> {
    this.alive();
    return this.first(refHere(this, query), wire(args[0] ?? {}));
  }

  /** @internal The result that a subscription has, or the first one that comes. */
  first<T>(ref: unknown, args: unknown, options?: { shard: string }): Promise<T> {
    return new Promise((resolve, reject) => {
      let done = false;
      const off = this.calls.subscribe<T>(ref, args, options, ({ status, value, error }) => {
        if (status === "loading" || done) return;
        done = true;
        // Not inside its own first call back, where `off` is not there yet.
        queueMicrotask(() => off());
        if (error) reject(error);
        else resolve(value as T);
      });
    });
  }

  /** Subscribes to a query for a while (5 s), so that a component that needs it soon finds the result. */
  prewarmQuery<Query extends FunctionReference<"query">>(options: { query: Query & CallableHere<Query>; args: FunctionArgs<Query>; extendSubscriptionFor?: number }): void {
    this.alive();
    setTimeout(this.calls.watchQuery(refHere(this, options.query), wire(options.args ?? {})).subscribe(() => {}), options.extendSubscriptionFor ?? 5_000);
  }

  mutation<Mutation extends FunctionReference<"mutation">>(mutation: Mutation & CallableHere<Mutation>, ...rest: ArgsAndOptions<Mutation, MutationOptions<FunctionArgs<Mutation>>>): Promise<FunctionReturnType<Mutation>> {
    this.alive();
    const [args, options] = rest;
    const update = options?.optimisticUpdate;
    let ran = false;
    let thrown: unknown;
    const optimisticUpdate =
      update &&
      ((store: EmberStore) => {
        try {
          if ((update(storeOf(this, store), args ?? ({} as FunctionArgs<Mutation>)) as unknown) instanceof Promise) this.logger.warn("Optimistic update handler returned a Promise. Optimistic updates should be synchronous.");
        } catch (e) {
          if (ran) throw e;
          thrown = e || new Error(String(e));
        }
        ran = true;
      });
    const ref = refHere(this, mutation);
    return this.track(
      false,
      // (What it cannot take rejects the call, as what the server refuses.)
      (async () => this.calls.mutation(ref, wire(args), { optimisticUpdate, veto: () => thrown }))() as Promise<FunctionReturnType<Mutation>>,
    );
  }

  action<Action extends FunctionReference<"action">>(action: Action & CallableHere<Action>, ...args: OptionalRestArgs<Action>): Promise<FunctionReturnType<Action>> {
    this.alive();
    const ref = refHere(this, action);
    return this.track(true, (async () => this.calls.action(ref, wire(args[0])))() as Promise<FunctionReturnType<Action>>);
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
    this.alive();
    return this.stateNow();
  }

  private stateNow(): ConnectionState {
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
    this.alive();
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
    if (this.connected()) this.send();
    this.moved();
  }

  /** An action goes over HTTP, but not into a network that is not there: no socket is open, and one is needed. */
  private connected(): boolean {
    const { online, connected } = this.ember.connectionState();
    return this.closed || (online && (connected || this.sockets.open.size > 0));
  }

  private send(): void {
    for (const go of this.offline) go();
    this.offline.clear();
  }

  private moved(): void {
    const before = JSON.stringify(this.state);
    this.state = undefined;
    const state = this.stateNow();
    if (before !== JSON.stringify(state)) for (const w of [...this.watchers]) w(state);
  }

  async close(): Promise<void> {
    this.stopAuth?.();
    this.firstToken?.(async () => null);
    this.firstToken = undefined;
    this.closed = true;
    this.ember.close();
    this.send();
  }
}
