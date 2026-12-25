import { EmberClient } from "@freecorps/ember-client";
import { EmberQueryClient } from "@freecorps/ember-react-query";
import { QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { setupRouterSsrQueryIntegration } from "@tanstack/react-router-ssr-query";
import { routeTree } from "./routeTree.gen";

/** Called for each page on the server, and once in the browser. */
export function getRouter() {
  const server = typeof window === "undefined";
  const ember = new EmberClient({
    url: import.meta.env.VITE_EMBER_URL ?? "http://localhost:8787",
    // The browser reads over the socket alone: Ember is on another origin, and its HTTP API answers only its own pages.
    ...(server ? { WebSocket: null } : { httpFirst: false }),
  });
  const queryClient = new QueryClient();
  // (Subscribes to what a component shows, once EmberAuthProvider has given the token: not `subscribeTo: "cached"`.)
  new EmberQueryClient(ember).connect(queryClient);
  const router = createRouter({ routeTree, context: { queryClient, ember }, scrollRestoration: true });
  setupRouterSsrQueryIntegration({ router, queryClient });
  return router;
}

declare module "@tanstack/react-router" {
  interface Register {
    router: ReturnType<typeof getRouter>;
  }
}
