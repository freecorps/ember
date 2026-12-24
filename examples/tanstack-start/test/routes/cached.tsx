import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { setResponseHeaders } from "@tanstack/react-start/server";

// The two ways of TanStack Start's guide to have a page cached: a route's `headers`, and the response helpers, here
// after the root route has the visitor's token.
const cache = { "cache-control": "public, max-age=60, s-maxage=3600", "cdn-cache-control": "max-age=3600", "netlify-cdn-cache-control": "max-age=3600" };
const setCache = createServerFn({ method: "GET" }).handler(() => void setResponseHeaders(new Headers(cache)));
export const Route = createFileRoute("/cached")({
  validateSearch: (search: Record<string, unknown>): { late?: true } => (search.late === true ? { late: true } : {}),
  loaderDeps: ({ search }) => search,
  headers: () => cache,
  loader: async ({ deps }) => {
    if (deps.late) await setCache();
  },
  component: () => <p>Everybody's</p>,
});
