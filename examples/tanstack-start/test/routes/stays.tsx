import { emberQuery } from "@freecorps/ember-react-query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { useState } from "react";
import { api } from "../../ember/_generated/api";
import { authClient } from "../lib/auth-client";

// A page that stays when its visitor signs out: no reload, no navigation.
export const Route = createFileRoute("/stays")({
  loader: ({ context }) => (context.token ? context.queryClient.ensureQueryData(emberQuery(api.notes.mine)) : null),
  component: function Stays() {
    const { data } = useQuery({ ...emberQuery(api.notes.mine), retry: false });
    const queries = useQueryClient();
    const [cache, look] = useState("");
    return (
      <>
        <ul>{data?.map((n) => <li key={n._id}>{n.text}</li>)}</ul>
        <button onClick={() => void authClient.signOut()}>Sign out</button>
        <button onClick={() => look(JSON.stringify(queries.getQueryCache().getAll().map((q) => q.state.data ?? null)))}>Look</button>
        <output>{cache}</output>
      </>
    );
  },
});
