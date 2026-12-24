import { convexQuery, useConvexMutation } from "@convex-dev/react-query";
import { useMutation, useQuery, useSuspenseQuery, type QueryClient } from "@tanstack/react-query";
import { api } from "@notes/backend/convex/_generated/api";
import { short } from "@notes/backend/convex/limits";

export const Route = {
  loader: async ({ context }: { context: { queryClient: QueryClient } }) => {
    await context.queryClient.ensureQueryData(convexQuery(api.notes.list, { list: "inbox" }));
  },
};

export function Notes({ other }: { other?: string }) {
  const { data } = useSuspenseQuery(convexQuery(api.notes.list, { list: "inbox" }));
  const second = useQuery(convexQuery(api.notes.list, other === undefined ? "skip" : { list: other }));
  const { mutate } = useMutation({ mutationFn: useConvexMutation(api.notes.add) });
  return (
    <section>
      <ul data-testid="suspense">{data.map((n) => short(n.text)).join(",")}</ul>
      <p data-testid="second">{second.data ? second.data.length : second.status}</p>
      <button type="button" onClick={() => mutate({ list: "inbox", text: "by React Query", rank: 9 })}>
        rq
      </button>
    </section>
  );
}
