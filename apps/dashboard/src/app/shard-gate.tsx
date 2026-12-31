// Before a page opens a shard: does the project's catalog list it? (#1156) Reading a shard that was never used makes it, with a row in the
// catalog that stays, so a name with a typo asks first (`/api/shards/exists`, which makes nothing). The catalog can miss a shard that
// exists, so the page says no more than what it said, and each answer has a way on.

import { useEffect, useState, type ReactNode } from "react";
import { api, ApiError, openUnlisted, path } from "./api.ts";
import { useApi } from "./hooks.ts";
import { Loading, Mono, Problem } from "./ui.tsx";

interface Lookup {
  /** Whether the app declares the shard's kind. */
  declared: boolean;
  /** Whether the catalog lists it; null: it cannot say. */
  exists: boolean | null;
}
/** `open`: the catalog lists it, or the runtime is older than the question. `new`: not listed. `undeclared`: nor is its kind declared. */
export type ShardState = "open" | "new" | "undeclared" | "unknown";

/** The shards that the catalog lists, or that this tab was told to open: asked once. */
const opened = new Set<string>();
const idOf = (s: { project: string; env: string; shard: string }) => `${s.project}/${s.env}/${s.shard}`;
const known = (s: { project: string; env: string; shard: string }) => s.shard === "global:main" || opened.has(idOf(s));

/** What the lookup said; null: an error to show as it is (a name that is none). */
export function shardState(data: Lookup | null, error: ApiError | null): ShardState | null {
  if (error) return error.code === "runtime_outdated" ? "open" : error.code === "bad_shard" ? null : "unknown";
  if (!data || data.exists === null) return "unknown";
  return data.exists ? "open" : data.declared ? "new" : "undeclared";
}

/** The same question outside a page (the function runner). A name that is none is `open`: the run says what is wrong with it. */
export async function askShard(s: { project: string; env: string; shard: string }): Promise<ShardState> {
  if (known(s)) return "open";
  const state = await api.get<Lookup>(path("/api/shards/exists", s)).then(
    (d) => shardState(d, null),
    (e: unknown) => shardState(null, e instanceof ApiError ? e : new ApiError(0, "error", String(e))),
  );
  if (state === "open") opened.add(idOf(s));
  return state ?? "open";
}
/** The user said to open it: its requests say so too, since the project would refuse one of an undeclared kind. */
export const markOpened = (s: { project: string; env: string; shard: string }) => {
  opened.add(idOf(s));
  openUnlisted(s);
};

/** What is known of a shard that is not `open`, in a page or before a run. */
export function ShardUnlisted({ shard, state }: { shard: string; state: Exclude<ShardState, "open"> }) {
  const kind = shard.slice(0, shard.indexOf(":"));
  return (
    <p>
      {state === "unknown" ? "The shard catalog cannot say: it did not answer, or it lost rows once (a restore of global:main to an earlier time does that). " : null}
      {state === "undeclared" ? <>The app does not declare its kind <Mono>{kind}</Mono> either, so this is most likely a typo. </> : null}
      If the shard does not exist, opening it creates it: an empty shard, and its entry in the catalog, which stays.
    </p>
  );
}
export const unlistedTitle = (shard: string, state: Exclude<ShardState, "open">) => (state === "unknown" ? `${shard} may not exist` : `The shard catalog does not list ${shard}`);

export function ShardGate({ project, env, shard, children }: { project: string; env: string; shard: string; children: ReactNode }) {
  const scope = { project, env, shard };
  const [, render] = useState(0);
  const skip = known(scope);
  const look = useApi<Lookup>(skip ? null : path("/api/shards/exists", scope));
  const state = skip ? "open" : look.loading ? "asking" : shardState(look.data, look.error);
  useEffect(() => {
    if (state === "open") opened.add(idOf({ project, env, shard }));
  }, [state, project, env, shard]);
  if (state === "open") return children;
  if (state === "asking") return <Loading lines={4} />;
  if (state === null) return <Problem error={look.error!} />;
  const open = () => {
    markOpened(scope);
    render((n) => n + 1);
  };
  return (
    <div className="notice warn" role="alert">
      <strong>{unlistedTitle(shard, state)}</strong>
      <ShardUnlisted shard={shard} state={state} />
      <p>
        <button type="button" onClick={open}>
          {state === "new" ? "Open it" : "Open it anyway"}
        </button>{" "}
        {state === "unknown" && (
          <button type="button" onClick={look.reload}>
            Check again
          </button>
        )}
      </p>
    </div>
  );
}
