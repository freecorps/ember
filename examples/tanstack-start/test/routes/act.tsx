import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";

// A server function that changes something: another site must not be able to call it with the visitor's cookie.
const act = createServerFn({ method: "POST" }).handler(() => {
  const all = globalThis as { acted?: number };
  all.acted = (all.acted ?? 0) + 1;
});
export const Route = createFileRoute("/act")({ component: () => <p id="url">{act.url}</p> });
