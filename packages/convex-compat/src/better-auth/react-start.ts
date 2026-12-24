// `@convex-dev/better-auth/react-start` (0.13.1) over @freecorps/ember-auth/react-start. README, "Better Auth".
import { emberAuthReactStart } from "@freecorps/ember-auth/react-start";
import { ConvexHttpClient } from "../http-client.ts";
import type { CallableHere, FunctionReference, FunctionReturnType, OptionalRestArgs } from "../types.ts";

/** The origin of an address of Ember's: a token never goes to the Convex deployment that a setting still names. */
function emberUrl(name: "convexUrl" | "convexSiteUrl", url: string): string {
  if (!url) throw new Error(`convexBetterAuthReactStart: \`${name}\` is not set. On Ember it is the address of the app's Worker, the same for both`);
  // By the host, as a request goes: a path, a port, capitals or the root's dot make no other address of it.
  let at: URL | undefined;
  try {
    at = new URL(url);
  } catch {
    // Refused below.
  }
  if (at && /(^|\.)convex\.(cloud|site)\.?$/.test(at.hostname)) throw new Error(`convexBetterAuthReactStart: \`${name}\` is an address of Convex: set it to the address of the Ember app`);
  if (!at || !/^https?:$/.test(at.protocol) || at.username || at.password || at.pathname !== "/" || at.search || at.hash) throw new Error(`convexBetterAuthReactStart: \`${name}\` is not an address with no path, such as https://api.example.com: set it to the address of the Ember app`);
  return at.origin;
}

/**
 * The server's side of Better Auth in a TanStack Start app. The app's `src/start.ts` has to have `keepTokenPrivate` of
 * `@freecorps/ember-auth/react-start` among its request middleware: without it a call for a visitor who is signed in is
 * an error in development.
 */
export function convexBetterAuthReactStart(options: {
  /** The address of the Ember app. */
  convexUrl: string;
  /** The same address: Ember answers functions and `/api/auth/*` at one. */
  convexSiteUrl: string;
  basePath?: string;
  /** No effect: Ember finds the session's cookie by itself. */
  cookiePrefix?: string;
  /** No effect: Ember keeps no token in a cookie, and each page asks for its own once. */
  jwtCache?: { enabled: boolean; expirationToleranceSeconds?: number; isAuthError: (error: unknown) => boolean };
  /** Ember's: what sends the requests, such as a service binding (`(request) => env.EMBER.fetch(request)`). */
  fetch?: (request: Request) => Promise<Response>;
  /** Ember's: the shard of the functions that name none. Default `"global:main"`. */
  defaultShard?: string;
}) {
  const { basePath, fetch, defaultShard } = options;
  const convexUrl = emberUrl("convexUrl", options.convexUrl);
  const url = emberUrl("convexSiteUrl", options.convexSiteUrl);
  // (Or the token that one gave would go to the other.)
  if (url !== convexUrl) throw new Error("convexBetterAuthReactStart: `convexUrl` and `convexSiteUrl` are not the same address: Ember has one for both");
  const { getToken, handler } = emberAuthReactStart({ url, ...(basePath !== undefined && { basePath }), ...(fetch && { fetch }) });
  /** A client for one call, as the visitor of the page. */
  const client = async () => {
    const auth = await getToken();
    return new ConvexHttpClient(convexUrl, {
      ...(auth !== undefined && { auth }),
      ...(defaultShard !== undefined && { defaultShard }),
      ...(fetch && { fetch: ((input: RequestInfo | URL, init?: RequestInit) => fetch(new Request(input, init))) as typeof globalThis.fetch }),
    });
  };
  return {
    getToken,
    handler,
    async fetchAuthQuery<Query extends FunctionReference<"query">>(query: Query & CallableHere<Query>, ...args: OptionalRestArgs<Query>): Promise<FunctionReturnType<Query>> {
      return (await client()).query(query, ...args);
    },
    async fetchAuthMutation<Mutation extends FunctionReference<"mutation">>(mutation: Mutation & CallableHere<Mutation>, ...args: OptionalRestArgs<Mutation>): Promise<FunctionReturnType<Mutation>> {
      const convex = await client();
      return (convex.mutation.bind(convex) as (...call: unknown[]) => Promise<never>)(mutation, ...args);
    },
    async fetchAuthAction<Action extends FunctionReference<"action">>(action: Action & CallableHere<Action>, ...args: OptionalRestArgs<Action>): Promise<FunctionReturnType<Action>> {
      return (await client()).action(action, ...args);
    },
  };
}
