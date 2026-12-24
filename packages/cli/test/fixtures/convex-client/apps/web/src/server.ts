import { ConvexHttpClient } from "convex/browser";
import { api } from "@notes/backend/convex/_generated/api";

/** What a script or a server route does. */
export async function seed() {
  const http = new ConvexHttpClient(import.meta.env.VITE_CONVEX_URL);
  for (const [i, text] of ["first", "second", "third"].entries()) await http.mutation(api.notes.add, { list: "inbox", text, rank: i + 1 });
  return { shouted: await http.action(api.notes.shout, { text: "ok" }), notes: await http.query(api.notes.list, { list: "inbox" }) };
}
