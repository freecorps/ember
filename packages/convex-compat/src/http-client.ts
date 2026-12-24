// `ConvexHttpClient` (convex 1.52.0) over `EmberClient` without a socket. Internal: `/browser` exports it.
import { EmberClient, mutateOverHttp } from "@freecorps/ember-client";
import { wire } from "./copy.ts";
import { loggerOf, type Logger } from "./logger.ts";
import { refHere } from "./refs.ts";
import type { ArgsAndOptions, CallableHere, FunctionReference, FunctionReturnType, OptionalRestArgs } from "./types.ts";

export type HttpMutationOptions = {
  /** Sends this mutation now, not after the ones before it. */
  skipQueue: boolean;
};

type Call = (...args: unknown[]) => Promise<never>;

/**
 * One request per call: for a server, a script, or a page's first render. It holds one user's token, so a server makes
 * one for each request.
 */
export class ConvexHttpClient {
  /** @internal */
  readonly defaultShard: string;
  private client: EmberClient;
  private readonly make: (token: string | undefined) => EmberClient;
  /** The mutations run one at a time, in the order of the calls. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly url: string,
    options: {
      /** No effect: an Ember address has no form to check. */
      skipConvexDeploymentUrlCheck?: boolean;
      logger?: Logger | boolean;
      auth?: string;
      fetch?: typeof globalThis.fetch;
      /** The shard of the functions that name none. Default `"global:main"`. */
      defaultShard?: string;
    } = {},
  ) {
    if (typeof options === "boolean") throw new Error("ConvexHttpClient takes an options object as its second argument, not a boolean");
    if (typeof url !== "string" || !url.includes("://")) throw new Error(`ConvexHttpClient: not an absolute URL: ${url}`);
    const logger = loggerOf(options.logger);
    this.defaultShard = options.defaultShard ?? "global:main";
    this.make = (token) =>
      new EmberClient({
        url,
        defaultShard: this.defaultShard,
        WebSocket: null,
        connectivity: null,
        // The token is the caller's to renew: it is sent as it is, whatever its `exp`.
        refreshAuthBeforeExpiryMs: false,
        onError: (e) => logger.error(`[EMBER] ${e.code}: ${e.message}`),
        // A redirect is no answer of Ember's: followed, it would take the arguments (and the token) to another address.
        fetch: (input, init) => (options.fetch ?? fetch)(input, { ...init, redirect: "manual" }),
        ...(token !== undefined && { auth: () => token }),
      });
    this.client = this.make(options.auth);
  }

  /** The Ember client of the current token. */
  get ember(): EmberClient {
    return this.client;
  }

  /** @deprecated Use `url`. */
  backendUrl(): string {
    return `${this.url}/api`;
  }

  /** The calls from now on carry `value`. (The ones before keep who they were made as, the queued mutations too.) */
  setAuth(value: string): void {
    this.client = this.make(value);
  }

  clearAuth(): void {
    this.client = this.make(undefined);
  }

  /** Not supported on Ember: each query reads the latest state. Throws. */
  consistentQuery(..._: never[]): never {
    throw new Error("ConvexHttpClient.consistentQuery is not supported on Ember: use query, which reads the latest state");
  }

  async query<Query extends FunctionReference<"query">>(query: Query & CallableHere<Query>, ...args: OptionalRestArgs<Query>): Promise<FunctionReturnType<Query>> {
    return (this.client.query.bind(this.client) as Call)(refHere(this, query), wire(args[0]));
  }

  /** Sent once: `outcome` of the error says whether it may have run (`mutateOverHttp` of @freecorps/ember-client). */
  async mutation<Mutation extends FunctionReference<"mutation">>(mutation: Mutation & CallableHere<Mutation>, ...rest: ArgsAndOptions<Mutation, HttpMutationOptions>): Promise<FunctionReturnType<Mutation>> {
    const args = wire(rest[0]);
    const options = rest[1];
    const { client } = this;
    const run = () => (mutateOverHttp as Call)(client, refHere(this, mutation), args);
    if (options?.skipQueue) return run();
    const mine = this.queue.then(run);
    this.queue = mine.catch(() => {});
    return mine;
  }

  async action<Action extends FunctionReference<"action">>(action: Action & CallableHere<Action>, ...args: OptionalRestArgs<Action>): Promise<FunctionReturnType<Action>> {
    return (this.client.action.bind(this.client) as Call)(refHere(this, action), wire(args[0]));
  }
}
