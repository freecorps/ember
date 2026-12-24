import { createFileRoute, Link } from "@tanstack/react-router";
import { useState, type FormEvent } from "react";
import { authClient } from "../lib/auth-client";

export const Route = createFileRoute("/")({ component: SignIn });

function SignIn() {
  const { data } = authClient.useSession();
  const [error, setError] = useState("");
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email"));
    const password = String(form.get("password"));
    const answer = form.get("new") ? await authClient.signUp.email({ email, password, name: email }) : await authClient.signIn.email({ email, password });
    if (answer.error) setError(answer.error.message ?? "Could not sign in");
    // A page load, so that the server renders the notes.
    else window.location.assign("/notes");
  };
  return (
    <main>
      <h1>Notes</h1>
      {data ? <Link to="/notes">Your notes</Link> : null}
      <form onSubmit={submit}>
        <input name="email" type="email" placeholder="Email" required />
        <input name="password" type="password" placeholder="Password" minLength={8} required />
        <label>
          <input name="new" type="checkbox" /> New here
        </label>
        <button type="submit">Go in</button>
        <p role="alert">{error}</p>
      </form>
    </main>
  );
}
