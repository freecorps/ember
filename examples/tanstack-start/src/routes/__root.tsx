import { EmberAuthProvider } from "@freecorps/ember-auth/react";
import type { EmberClient } from "@freecorps/ember-client";
import { EmberProvider } from "@freecorps/ember-react";
import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, HeadContent, Outlet, Scripts, useRouteContext } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { authClient } from "../lib/auth-client";
import { getToken } from "../lib/auth-server";

const getAuth = createServerFn({ method: "GET" }).handler(async () => (await getToken()) ?? null);

export const Route = createRootRouteWithContext<{ queryClient: QueryClient; ember: EmberClient }>()({
  head: () => ({ meta: [{ charSet: "utf-8" }, { title: "Notes" }] }),
  beforeLoad: async ({ context }) => {
    const token = await getAuth();
    // On the server the loaders below read as the visitor. (In the browser, EmberAuthProvider gives the tokens.)
    if (token && typeof window === "undefined") context.ember.setAuth(() => token);
    return { token };
  },
  component: Root,
});

function Root() {
  const { ember, token } = useRouteContext({ from: Route.id });
  return (
    <html lang="en">
      <head>
        <HeadContent />
      </head>
      <body>
        <EmberProvider client={ember}>
          <EmberAuthProvider client={ember} authClient={authClient} initialToken={token}>
            <Outlet />
          </EmberAuthProvider>
        </EmberProvider>
        <Scripts />
      </body>
    </html>
  );
}
