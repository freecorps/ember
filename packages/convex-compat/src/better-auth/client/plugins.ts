// `@convex-dev/better-auth/client/plugins` (0.13.1). README, "Better Auth".

type FetchOptions = { throw?: false; headers?: HeadersInit; [option: string]: unknown };
type Answer = { data: { token: string }; error: null } | { data: null; error: { status: number; statusText: string; code?: string; message?: string } };

/** A plugin for `createAuthClient`: `authClient.convex.token()` gives the session's token for Ember. */
export const convexClient = () => ({
  id: "convex" as const,
  getActions: ($fetch: (path: string, options: { method: "GET"; query?: Record<string, unknown>; redirect?: RequestRedirect }) => Promise<unknown>) => ({
    convex: {
      token: ({ query, fetchOptions }: { query?: Record<string, unknown>; fetchOptions?: FetchOptions } = {}, options?: FetchOptions) =>
        $fetch("/token", { redirect: "manual", ...fetchOptions, ...options, method: "GET", ...(query && { query }) }) as Promise<Answer>,
    },
  }),
});
