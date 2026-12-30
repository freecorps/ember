# The page, and tests with users

These files go with those of SKILL.md. They need the Vite proxy for `/api` and `/ws` (skill `ember-setup`): the sign-in cookie
belongs to the page's own origin.

```ts
// src/auth.ts
import { organizationClient } from "better-auth/client/plugins";
import { createAuthClient } from "better-auth/react";

// The page's own origin: /api/auth/* goes through the Vite proxy. A redirect must not carry a password elsewhere.
export const authClient = createAuthClient({
  plugins: [organizationClient()],
  fetchOptions: { redirect: "manual" },
});
```

```tsx
// src/main.tsx
import { EmberAuthProvider } from "@freecorps/ember-auth/react";
import { EmberClient } from "@freecorps/ember-client";
import { EmberProvider } from "@freecorps/ember-react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { authClient } from "./auth";

// No `auth` option: EmberAuthProvider gives the client its tokens.
const client = new EmberClient({ url: window.location.origin, defaultShard: "global:main" });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <EmberProvider client={client}>
      <EmberAuthProvider client={client} authClient={authClient}>
        <App />
      </EmberAuthProvider>
    </EmberProvider>
  </StrictMode>,
);
```

```tsx
// src/App.tsx
import { useClaim, useMutation, useQueryState } from "@freecorps/ember-react";
import { useState, type FormEvent } from "react";
import { api } from "../ember/_generated/api";
import { authClient } from "./auth";

const field = (e: FormEvent<HTMLFormElement>, name: string) => String(new FormData(e.currentTarget).get(name) ?? "");

export function App() {
  const { data: session, isPending } = authClient.useSession();
  // The organization of the token in use, which is what fromAuth("org") goes by. It follows the session a moment later.
  const org = useClaim("org").value;
  if (isPending) return <p>Loading</p>;
  if (!session) return <SignIn />;
  return (
    <>
      <p>
        {session.user.email} <button onClick={() => void authClient.signOut()}>Sign out</button>
      </p>
      <Organizations />
      {org ? <Tasks /> : <p>Create or choose an organization.</p>}
    </>
  );
}

function SignIn() {
  const [isNew, setIsNew] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const email = field(e, "email");
    const password = field(e, "password");
    // Better Auth's client does not throw: it answers { data, error }.
    const { error } = isNew
      ? await authClient.signUp.email({ email, password, name: email })
      : await authClient.signIn.email({ email, password });
    setError(error ? (error.message ?? "Could not sign in") : null);
  };
  return (
    <form onSubmit={submit}>
      <input name="email" type="email" required />
      <input name="password" type="password" minLength={8} required />
      <button>{isNew ? "Sign up" : "Sign in"}</button>
      <button type="button" onClick={() => setIsNew(!isNew)}>
        {isNew ? "I have an account" : "Create an account"}
      </button>
      {error ? <p role="alert">{error}</p> : null}
    </form>
  );
}

function Organizations() {
  const { data: organizations } = authClient.useListOrganizations();
  const { data: active } = authClient.useActiveOrganization();
  const create = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const name = field(e, "name");
    // The new organization becomes the active one.
    await authClient.organization.create({ name, slug: crypto.randomUUID() });
  };
  return (
    <>
      {organizations?.map((org) => (
        <button key={org.id} disabled={org.id === active?.id} onClick={() => void authClient.organization.setActive({ organizationId: org.id })}>
          {org.name}
        </button>
      ))}
      <form onSubmit={create}>
        <input name="name" placeholder="New organization" required />
        <button>Create</button>
      </form>
    </>
  );
}

function Tasks() {
  const tasks = useQueryState(api.tasks.list);
  const create = useMutation(api.tasks.create);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    await create({ title: field(e, "title") });
    form.reset();
  };
  if (tasks.status === "error") return <p role="alert">{tasks.error.message}</p>;
  if (tasks.status === "loading") return <p>Loading</p>;
  return (
    <>
      <form onSubmit={submit}>
        <input name="title" placeholder="New task" required />
        <button>Add</button>
      </form>
      <ul>
        {tasks.data.map((task) => (
          <li key={task._id}>{task.title}</li>
        ))}
      </ul>
    </>
  );
}
```

What happens, so that you do not write it yourself:

- **Sign in or out:** `EmberAuthProvider` gives the client the new token. Open queries run again as the new user, and nothing of the last one stays.
- **Another organization:** `setActive` changes the session, the provider fetches a new token, and `fromAuth("org")` queries move to the
  other shard: `loading`, then its rows. Do not reload the page or reset a cache.
- **After a new sign-in no organization is active.** Show the list, or call `setActive` with the only one.
- `organization.create` makes the new organization active, and so does accepting an invitation. After accepting one, call `refetch()` of
  `useListOrganizations()`: that list does not follow by itself, nor when somebody adds or removes the user elsewhere.
- `useClaim("org").value` is `unknown`: `typeof org === "string"` before you use it as an id or a `key`.
- **Better Auth's client does not throw.** Read `error` of what it returns. Ember's mutations do throw.
- Show or hide an admin's buttons by a query that returns the member's role. The page decides nothing: the function does.

## Test

`emberTest` has no `Auth` object. `withIdentity` is what the token says; `seedReplica` writes the rows that Better Auth would have copied.
It adds or changes by `id`; a member who leaves is `[{ id: "m1", delete: true }]`.

```ts
// test/tasks.test.ts
import { authReplicaTables } from "@freecorps/ember-auth";
import { emberTest, expectError } from "@freecorps/ember-testing";
import { expect, test } from "vitest";
import { api } from "../ember/_generated/api";
import authConfig from "../ember/auth.config";
import schema from "../ember/schema";
import * as tasks from "../ember/tasks";

test("members see their organization's tasks, and nobody else does", async () => {
  using t = emberTest({ schema, modules: { tasks }, replicas: authReplicaTables(authConfig) });
  // The rows that Better Auth would have sent to the organization's shard.
  await t.seedReplica("auth:member", [{ id: "m1", organizationId: "acme", userId: "ana", role: "member", createdAt: t.now() }], { shard: "org:acme" });
  const ana = t.withIdentity({ subject: "ana", claims: { org: "acme" } });
  const bob = t.withIdentity({ subject: "bob", claims: { org: "acme" } });

  const id = await ana.mutation(api.tasks.create, { title: "Water the plants" });
  expect(await ana.query(api.tasks.list)).toMatchObject([{ _id: id, orgId: "acme", createdBy: "ana" }]);
  await expectError(bob.query(api.tasks.list), api.tasks.list, "NotAMember");
  await expectError(ana.mutation(api.tasks.remove, { id }), api.tasks.remove, "NotAnAdmin");
});
```

- A signed-out caller: `t` itself, without `withIdentity`.
- A `sensitive` function whose session has ended: `t.withIdentity(identity, { session: null })`.
- Sign-up itself is not in `emberTest`. Try it against `ember dev`. The `origin` has to be one of `trustedOrigins`, and the token
  is good for some minutes:

```sh
B=http://127.0.0.1:8787; O="origin: http://localhost:5173"; J="content-type: application/json"
curl -s -c jar -H "$O" -H "$J" $B/api/auth/sign-up/email -d '{"email":"ana@example.com","password":"password-1","name":"Ana"}'
TOKEN=$(curl -s -b jar -H "$O" $B/api/auth/token | sed 's/.*"token":"\([^"]*\)".*/\1/')
npx ember run tasks:list '{}' --token "$TOKEN" --shard "org:$ORG"
rm jar
```

  A `fromAuth("org")` function needs both: `--shard`, since `ember run` does not read the token as a client does (else
  `WrongShard: ... not in global:main`), and a token with that organization in it. So create the organization before you take the token:

```sh
ORG=$(curl -s -b jar -c jar -H "$O" -H "$J" $B/api/auth/organization/create -d '{"name":"Acme","slug":"acme"}' |
  node -pe 'JSON.parse(require("fs").readFileSync(0)).id')
```
