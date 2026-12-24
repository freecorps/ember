import { ConvexProvider, ConvexReactClient, useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { ConvexError, v, type Infer } from "convex/values";
import { useState } from "react";
import { api } from "../../../packages/backend/convex/_generated/api";

const draft = v.object({ text: v.string(), rank: v.number() });
type Draft = Infer<typeof draft>;
type Notes = FunctionReturnType<typeof api.notes.list>;

function Screen({ first }: { first: Draft }) {
  const notes: Notes | undefined = useQuery(api.notes.list, { list: "phone" });
  const add = useMutation(api.notes.add);
  const [failed, setFailed] = useState("");
  const press = (d: Draft) => add({ list: "phone", ...d }).catch((e: unknown) => setFailed(e instanceof ConvexError ? "refused" : "failed"));
  return (
    <>
      <p data-testid="phone">{notes?.map((n) => n.text).join(",") ?? "loading"}</p>
      <p data-testid="failed">{failed}</p>
      <button type="button" onClick={() => void press(first)}>
        note
      </button>
      <button type="button" onClick={() => void press({ text: "y".repeat(99), rank: 1 })}>
        too long
      </button>
    </>
  );
}

export function createApp(url: string) {
  const convex = new ConvexReactClient(url, { unsavedChangesWarning: false });
  const App = () => (
    <ConvexProvider client={convex}>
      <Screen first={{ text: "from the phone", rank: 1 }} />
    </ConvexProvider>
  );
  return { convex, App };
}
