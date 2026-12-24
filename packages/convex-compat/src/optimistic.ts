// `convex/react`'s helpers for optimistic updates of paginated lists (1.52.0). Internal: `/react` exports them.
//
// Convex's lists are pages with an `id` each list has for itself. Ember's have none, and while a page is pinned, split
// or merged two subscriptions cover its range (packages/client/src/paginate.ts): the one on screen and the one about to
// take its place. So a change goes to every page that covers it.
import { compareValues } from "@freecorps/ember-values";
import type { OptimisticLocalStore, PaginatedQueryArgs, PaginatedQueryItem, PaginatedQueryReference } from "./types.ts";

type Item<Q extends PaginatedQueryReference> = PaginatedQueryItem<Q>;
type Args = { paginationOpts: { cursor: string | null; endCursor?: string | null } } & Record<string, unknown>;
type Page = { args: Args; value: { page: unknown[]; isDone: boolean; continueCursor: string } };

const without = ({ paginationOpts: _, ...args }: Args) => args;

/** The loaded pages of `query` whose arguments have those of `match`, one group per list (its arguments). */
function lists(store: OptimisticLocalStore, query: PaginatedQueryReference, match: object = {}): Page[][] {
  const groups: Page[][] = [];
  for (const q of store.getAllQueries(query) as unknown as Page[]) {
    if (!Array.isArray(q.value?.page) || !Object.entries(match).every(([k, x]) => compareValues(x, q.args[k]) === 0)) continue;
    const group = groups.find(([p]) => compareValues(without(p!.args), without(q.args)) === 0);
    if (group) group.push(q);
    else groups.push([q]);
  }
  return groups;
}

/** Applies `updateValue` to every row of every loaded page of the list with these arguments. */
export function optimisticallyUpdateValueInPaginatedQuery<Query extends PaginatedQueryReference>(
  localStore: OptimisticLocalStore,
  query: Query,
  args: PaginatedQueryArgs<Query>,
  updateValue: (currentValue: Item<Query>) => Item<Query>,
): void {
  for (const p of lists(localStore, query).flat()) if (compareValues(without(p.args), args) === 0) localStore.setQuery(query, p.args as never, { ...p.value, page: p.value.page.map((x) => updateValue(x as Item<Query>)) });
}

interface Insert<Query extends PaginatedQueryReference> {
  paginatedQuery: Query;
  /** Arguments that a list must have for the row to go in. */
  argsToMatch?: Partial<PaginatedQueryArgs<Query>>;
  localQueryStore: OptimisticLocalStore;
  item: Item<Query>;
}
const put = ({ localQueryStore, paginatedQuery, item }: Insert<PaginatedQueryReference>, p: Page, at: number) =>
  localQueryStore.setQuery(paginatedQuery, p.args as never, { ...p.value, page: [...p.value.page.slice(0, at), item, ...p.value.page.slice(at)] });

/** Puts `item` at the top of the first list that matches, whatever its order. Nothing while its first page loads. */
export function insertAtTop<Query extends PaginatedQueryReference>(options: Insert<Query>): void {
  const all = lists(options.localQueryStore, options.paginatedQuery, options.argsToMatch).map((l) => l.filter((p) => p.args.paginationOpts.cursor === null));
  for (const p of all.find((l) => l.length) ?? []) put(options, p, 0);
}

/** Puts `item` at the end of the first list that matches and whose last page is loaded, whatever its order. */
export function insertAtBottomIfLoaded<Query extends PaginatedQueryReference>(options: Insert<Query>): void {
  const all = lists(options.localQueryStore, options.paginatedQuery, options.argsToMatch).map((l) => l.filter((p) => p.value.isDone));
  for (const p of all.find((l) => l.length) ?? []) put(options, p, p.value.page.length);
}

/**
 * Puts `item` in its place in every list that matches. `sortOrder` and `sortKeyFromItem` must be the query's own order.
 * Nothing when the place is not loaded: before the first page or after the last one that is.
 */
export function insertAtPosition<Query extends PaginatedQueryReference>(options: Insert<Query> & { sortOrder: "asc" | "desc"; sortKeyFromItem: (element: Item<Query>) => unknown }): void {
  const { sortOrder, sortKeyFromItem, item } = options;
  const key = sortKeyFromItem(item);
  /** Below 0: `x` comes before `item`. */
  const order = (x: unknown) => compareValues(sortKeyFromItem(x as Item<Query>), key) * (sortOrder === "asc" ? 1 : -1);
  for (const pages of lists(options.localQueryStore, options.paginatedQuery, options.argsToMatch)) {
    /** The rows that follow `p`: the first one of the next page that has any. */
    const next = (p: Page, seen: Page[] = []): unknown[] =>
      pages
        .filter((q) => !seen.includes(q) && q.args.paginationOpts.cursor === (p.args.paginationOpts.endCursor ?? p.value.continueCursor))
        .flatMap((q) => (q.value.page.length ? [q.value.page[0]] : next(q, [...seen, p])));
    const into = pages.filter((p) => {
      const { page, isDone } = p.value;
      if (!page.length) return false;
      if (order(page[0]) > 0) return p.args.paginationOpts.cursor === null;
      if (order(page[page.length - 1]) >= 0) return true;
      const after = next(p);
      return isDone || (after.length > 0 && after.every((x) => order(x) > 0));
    });
    for (const p of into) {
      const at = p.value.page.findIndex((x) => order(x) >= 0);
      put(options, p, at < 0 ? p.value.page.length : at);
    }
  }
}
