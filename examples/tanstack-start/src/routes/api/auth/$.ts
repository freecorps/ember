import { createFileRoute } from "@tanstack/react-router";
import { handler } from "../../../lib/auth-server";

export const Route = createFileRoute("/api/auth/$")({
  server: { handlers: { ANY: ({ request }) => handler(request) } },
});
