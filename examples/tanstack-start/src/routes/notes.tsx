import { useEmberClient } from "@freecorps/ember-react";
import { emberQuery } from "@freecorps/ember-react-query";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, redirect } from "@tanstack/react-router";
import type { FormEvent } from "react";
import { api } from "../../ember/_generated/api";
import { authClient } from "../lib/auth-client";

export const Route = createFileRoute("/notes")({
  beforeLoad: ({ context }) => {
    if (!context.token) throw redirect({ to: "/" });
  },
  loader: ({ context }) => context.queryClient.ensureQueryData(emberQuery(api.notes.mine)),
  component: Notes,
});

function Notes() {
  const ember = useEmberClient();
  // From the server's page at first, then live.
  const { data: notes } = useQuery(emberQuery(api.notes.mine));
  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    void ember.mutation(api.notes.add, { text: String(new FormData(form).get("text")) });
    form.reset();
  };
  const leave = async () => {
    await authClient.signOut();
    window.location.assign("/");
  };
  return (
    <main>
      <h1>Your notes</h1>
      <ul>
        {(notes ?? []).map((n) => (
          <li key={n._id}>{n.text}</li>
        ))}
      </ul>
      <form onSubmit={add}>
        <input name="text" placeholder="A note" required />
        <button type="submit">Add</button>
      </form>
      <button onClick={leave}>Sign out</button>
    </main>
  );
}
