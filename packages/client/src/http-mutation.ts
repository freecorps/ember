// A mutation over HTTP. A function and not a client method, so apps that do not use it do not bundle it.
import type { EmberClient, MutationReference, ShardOptions } from "./client.ts";
import { EmberError } from "./errors.ts";
import { getFunctionName, type ArgsAndOptions } from "./functions.ts";
import { copyArgs } from "./wire.ts";

/** The client, as far as this goes (its private members: this is its own code, out of the bundle of who does not use it). */
interface Host {
  readonly closed: boolean;
  readonly px: { mutationArgs?: unknown } | undefined;
  checkArgs(fn: string, args: Record<string, unknown>): void;
  shardOrWait(opts: ShardOptions | undefined, ref: MutationReference, args: unknown): string | Promise<string>;
  http(kind: "mutation", fn: string, args: Record<string, unknown>, shard: string): Promise<unknown>;
  out(kind: "mutation", fn: string, shard: string, value: unknown): unknown;
}

/**
 * Runs a mutation with one `POST /api/mutation`: for a script, a server or a page about to go, where a socket is not
 * worth opening. `client.mutation` is the one for an app's screens; this one has none of what the socket's queue gives:
 *
 * - It is sent once. The server cannot tell a second copy from a new call, so an answer that is lost (`network_error`,
 *   `bad_response`, or a shard that failed on the way) rejects with `outcome: "unknown"`: it may have run, and only the
 *   app can know whether to call again. With `outcome: "rejected"` nothing was written. The one case it is sent again
 *   by itself is a token refused before anything ran, with a newer token of the same identity.
 * - It is not stored nor queued offline, keeps no order with other calls (`await` the one before), and runs no
 *   optimistic update, the ones in the client's `optimisticUpdates` included.
 * - It refuses a client whose plugin transforms mutations (E2EE): their work is tied to the queue.
 */
export async function mutateOverHttp<M extends MutationReference>(client: EmberClient, ref: M, ...rest: ArgsAndOptions<M, ShardOptions>): Promise<M["_returnType"]> {
  const c = client as unknown as Host;
  const [given, opts] = rest as unknown as [Record<string, unknown> | undefined, ShardOptions | undefined];
  if (c.closed) throw new EmberError("closed", "client closed");
  if (c.px?.mutationArgs) throw new EmberError("bad_args", "mutateOverHttp: this client has a plugin that transforms mutations; use client.mutation");
  if (given !== undefined && (typeof given !== "object" || given === null || Array.isArray(given))) throw new EmberError("bad_args", "args must be an object");
  const fn = getFunctionName(ref);
  // As they are now: the call may wait for a token, and the object is the caller's.
  const args = copyArgs(given ?? {});
  c.checkArgs(fn, args);
  const shard = await c.shardOrWait(opts, ref, args);
  return (await c.out("mutation", fn, shard, await c.http("mutation", fn, args, shard))) as M["_returnType"];
}
