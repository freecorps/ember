// Before a page opens a shard: does it exist? (#1156) Reading a shard that was never used makes it, with a row in the shard catalog that
// stays, so a name with a typo asks first. The answer is the catalog's (`/api/shards/exists`), which makes nothing.

import { useEffect, useState, type ReactNode } from "react";
import { api, ApiError, path } from "./api.ts";
import { useApi } from "./hooks.ts";
import { Loading, Mono, Problem } from "./ui.tsx";

interface Lookup {
  /** Whether the app declares the shard's kind. */
  declared: boolean;
  /** Whether the catalog has it; null: it could not say. */
  exists: boolean | null;
}
/** `open`: it exists, or the runtime is older than the question. */
export type ShardState = "open" | "new" | "undeclared" | "unknown";

/** The shards that this tab knows to exist, or was told to open: asked once. */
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
export const markOpened = (s: { project: string; env: string; shard: string }) => void opened.add(idOf(s));

export function ShardGate({ project, env, shard, children }: { project: string; env: string; shard: string; children: ReactNode }) {
  const scope = { project, env, shard };
  const [, render] = useState(0);
  const skip = known(scope);
  const look = useApi<Lookup>(skip ? null : path("/api/shards/exists", scope));
  const state = skip ? "open" : look.loading ? "asking" : shardState(look.data, look.error);
  useEffect(() => {
    if (state === "open") markOpened({ project, env, shard });
  }, [state, project, env, shard]);
  if (state === "open") return children;
  if (state === "asking") return <Loading lines={4} />;
  if (state === null) return <Problem error={look.error!} />;
  const open = () => {
    markOpened(scope);
    render((n) => n + 1);
  };
  if (state === "undeclared")
    return (
      <div className="notice warn" role="alert">
        <strong>There is no shard {shard}</strong>
        <p>
          The app declares no shard kind <Mono>{shard.slice(0, shard.indexOf(":"))}</Mono>, and the shard catalog has no shard of that name.
        </p>
      </div>
    );
  return (
    <div className="notice warn" role="alert">
      <strong>{state === "new" ? `${shard} does not exist yet` : `Could not check whether ${shard} exists`}</strong>
      <p>
        {state === "new" ? "The shard catalog has no shard of that name. " : "The shard catalog did not say. If there is no shard of that name, "}
        {state === "new" ? "Opening it creates it" : "opening it creates it"}: an empty shard, and its entry in the catalog, which stays.
      </p>
      <p>
        <button type="button" onClick={open}>
          {state === "new" ? "Create and open it" : "Open it anyway"}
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
