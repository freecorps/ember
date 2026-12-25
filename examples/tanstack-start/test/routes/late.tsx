import { Await, createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { Suspense } from "react";
import { emberAuthReactStart } from "@freecorps/ember-auth/react-start";

// A token asked for while the page is already on its way. (An `emberAuthReactStart` of its own: the root's is asked before.)
const late = createServerFn({ method: "GET" }).handler(async () => {
  await new Promise((r) => setTimeout(r, 300));
  const { getToken } = emberAuthReactStart({ url: import.meta.env.VITE_EMBER_URL });
  return (await getToken()) ? "got one" : "nobody";
});
export const Route = createFileRoute("/late")({
  loader: () => ({ late: late() }),
  component: function Late() {
    return (
      <Suspense fallback="wait">
        <Await promise={Route.useLoaderData().late}>{(got) => <p>{got}</p>}</Await>
      </Suspense>
    );
  },
});
