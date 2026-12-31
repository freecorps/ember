// The last step of `ember destroy`: the bucket with the copies of the `.replicated()` tables (#375), which R2 deletes only
// when it is empty. What is deleted here is gone for good, and the name does not say whose it is:
// `ember-<project>-<env>-replicas` is also the files bucket of an environment `<env>-replicas` (and of the environment
// `replicas` of a project `<project>-<env>`). So nothing is deleted before all of this holds, and one doubt keeps the bucket:
//
// - the environment's own Worker is gone (nothing publishes), and nothing in ember.json, in the account or in its registry
//   says that an environment of that other name exists or existed (`doubt`; asked again before each delete);
// - every key on every page of the bucket's list is one that the runtime writes there (`isReplicaKey`, the server package).
//
// Then only the keys that were read are named in the deletes, never "everything": an object that came meanwhile stays, and
// R2 refuses to delete the bucket with it. A run that stops in between is taken up by the next one, which checks all again.
//
// What cannot be closed: R2 has no delete under a condition, so a deploy that falls between the last question and the end of a
// delete (`WITHIN_MS` for each, and mostly a few requests) is not seen.

import { isReplicaKey, REPLICA_HEAD_KEY } from "@freecorps/ember-server";
import type { Project } from "./config.ts";
import { listed, type CfClient, type CfResponse } from "./deploy/cf.ts";
import { filesQueueName } from "./deploy/files.ts";
import { replicasBucketName } from "./deploy/replicas.ts";
import type { RegistryExec } from "./directory-registry.ts";

/** Keys on one page of R2's list, and in one delete: the most that the API takes. */
const PAGE = 1_000;
/** Between two pages, and between two deletes: with the four questions of `doubt` before each, 750 requests in 5 minutes of the 1,200 that the API takes. */
const PACE_MS = 2_000;
/** For the questions of `doubt` together, and for one delete with the times it is sent again: a longer wait (a `retry-after`) makes the answers old. */
const WITHIN_MS = 30_000;

export interface ReplicasBucketOptions {
  client: CfClient;
  project: Project;
  env: string;
  worker: string;
  /** `none`: the account has no registry; `unknown`: it could not be opened. */
  registry: RegistryExec | "none" | "unknown";
  log: (line: string) => void;
}

/** Why the bucket may not be the destroyed environment's alone; `next`: what to do then. */
type Doubt = { why: string; next?: string };

/** Empties and deletes the bucket. `gone`: it is deleted now (false: there was none, or it was kept); `warning`: why it was kept. */
export async function deleteReplicasBucket(o: ReplicasBucketOptions): Promise<{ gone: boolean; warning?: string }> {
  const { client, log } = o;
  const bucket = replicasBucketName(o.project.config.project, o.env);
  const path = `/r2/buckets/${bucket}`;
  let deleted = 0;
  let asked = false;
  const kept = (why: string, next: string) => ({ gone: false, warning: `bucket ${bucket} was kept (${why}; ${asked ? `${count(deleted)} known to be deleted` : "nothing in it was deleted"}): ${next}` });
  const look = ({ why, next }: Doubt) => kept(why, next ?? "look at what it holds; if nobody needs that, empty it, then delete it");
  /** A delete was refused, or had no answer. To run again is right only while the environment is still gone: that is asked once more. */
  const again = async (why: string) => {
    const now = await doubt(o, bucket).catch(() => "unknown" as const);
    if (now === "unknown") return kept(why, unlessBack(o.env));
    return now ? look(now) : kept(why, `run \`ember destroy --env ${o.env} --yes\` again to go on, or empty it, then delete it`);
  };
  try {
    const there = await client.request("GET", path);
    if (there.status === 404) return { gone: false };
    if (!there.success) return look({ why: `it could not be read: ${told(there)}` });
    const owner = await doubt(o, bucket);
    if (owner) return look(owner);
    const read = await readKeys(client, path);
    if ("why" in read) return look(read);
    if (read.keys.length) log(`  emptying bucket ${bucket}: ${count(read.keys.length)}, all copies of .replicated() tables`);
    let refused = "";
    for (let i = 0; i < read.keys.length; i += PAGE) {
      if (i) await client.sleep(PACE_MS);
      const now = await doubt(o, bucket);
      if (now) return look(now);
      const keys = read.keys.slice(i, i + PAGE);
      asked = true;
      const r = await client.request("DELETE", `${path}/objects`, keys, { withinMs: WITHIN_MS });
      // 200 without `success`: one error for each key that was not deleted, such as one that is gone (a delete sent again
      // after a lost answer). Whether any is left is for R2 to say, when the bucket itself is deleted.
      if (!r.success && (r.status !== 200 || !r.errors.length || r.errors.some((e) => !e.code))) return await again(`R2 refused to delete objects: ${told(r)}`);
      if (!r.success) refused = `; of the objects: ${told(r)}`;
      deleted += Math.max(0, keys.length - r.errors.length);
    }
    // (Also an empty one: it may be the files bucket of an environment that has no file yet.)
    const now = await doubt(o, bucket);
    if (now) return look(now);
    const b = await client.request("DELETE", path, undefined, { withinMs: WITHIN_MS });
    if (b.success) return { gone: true };
    return b.status === 404 ? { gone: false } : await again(`${told(b)}${refused}`);
  } catch (e) {
    const why = (e as Error).message;
    return asked ? again(why) : look({ why });
  }
}

const count = (n: number): string => `${n} object${n === 1 ? "" : "s"}`;
const told = (r: CfResponse): string => [...new Set(r.errors.map((e) => e.message))].slice(0, 3).join("; ") || String(r.status);

/** What speaks against this bucket being the destroyed environment's alone; null: nothing does. A question without an answer does. */
async function doubt(o: ReplicasBucketOptions, bucket: string): Promise<Doubt | null> {
  for (let i = 0; i < 2; i++) {
    const since = Date.now();
    const why = await ask(o, bucket);
    // (After a long wait for the last answer, the first one may no longer hold.)
    if (why || Date.now() - since <= WITHIN_MS) return why;
  }
  return { why: "the questions about whose it is took too long, twice", next: unlessBack(o.env) };
}

/** What to do when it could not be asked whether the environment is there again. */
const unlessBack = (env: string): string => `look whether the environment was deployed again. If it was, leave the bucket as it is; if not, run \`ember destroy --env ${env} --yes\` again to go on`;

async function ask(o: ReplicasBucketOptions, bucket: string): Promise<Doubt | null> {
  const { project } = o.project.config;
  const other = `${o.env}-replicas`;
  if (Object.hasOwn(o.project.config.environments, other)) return { why: `ember.json has an environment ${JSON.stringify(other)}, whose files bucket has the same name` };
  // The other environment's Worker is called as the bucket.
  const workers: ReadonlyArray<readonly [name: string, there: Doubt]> = [
    [o.worker, { why: `the Worker ${o.worker} is there again`, next: "the environment was deployed again and uses it, so leave it as it is" }],
    [bucket, { why: `a Worker ${bucket} exists, and the files bucket of its environment has the same name` }],
  ];
  for (const [name, there] of workers) {
    const s = await o.client.request("GET", `/workers/scripts/${name}/settings`);
    if (s.success) return there;
    if (s.status !== 404 && !s.errors.some((e) => e.code === 10007)) return { why: `whether a Worker ${name} exists could not be read: ${told(s)}` };
  }
  const queue = filesQueueName(project, other);
  const asked = `/queues?name=${encodeURIComponent(queue)}&per_page=100`;
  const queues = listed(await o.client.call<Array<{ queue_name: string }>>("GET", asked), `GET ${asked}`);
  if (queues.some((q) => q.queue_name === queue)) return { why: `the queue ${queue} exists, so this is the files bucket of an environment` };
  if (o.registry === "unknown") return { why: "the account registry could not be opened, so whether another environment has a bucket of this name is not known" };
  if (o.registry !== "none") {
    const [row] = await o.registry("SELECT project, env FROM environments WHERE worker = ?", bucket);
    if (row) {
      return {
        why: `the account registry records the environment ${JSON.stringify(row.env)} of project ${JSON.stringify(row.project)}, whose files bucket has the same name`,
        next: "that record stays when an environment is destroyed, so another run changes nothing. Look at what the bucket holds; if nobody needs that, empty and delete it yourself, in the Cloudflare dashboard, and this warning is over",
      };
    }
  }
  return null;
}

/** Every key of the bucket, the head first (so none is left that names deleted objects); or why it cannot be emptied. Names no key. */
async function readKeys(client: CfClient, path: string): Promise<{ keys: string[] } | { why: string }> {
  const keys = new Set<string>();
  const cursors = new Set<string>();
  for (let page = 1, from = ""; ; page++) {
    if (page > 1) await client.sleep(PACE_MS);
    const r = await client.request<Array<{ key?: unknown } | null>>("GET", `${path}/objects?per_page=${PAGE}${from}`);
    const unread = (why: string) => ({ why: `page ${page} of the list of its objects could not be read: ${why}` });
    if (!r.success) return unread(told(r));
    if (!Array.isArray(r.result)) return unread("the answer has no list");
    const names = r.result.map((x) => x?.key);
    if (!names.every((k): k is string => typeof k === "string" && k !== "")) return unread("an object without a key");
    const foreign = names.filter((k) => !isReplicaKey(k)).length;
    if (foreign) return { why: `${foreign} of the first ${count(keys.size + names.length)} in it ${foreign === 1 ? "is" : "are"} not what the .replicated() tables write, and may be somebody's files` };
    for (const k of names) {
      if (keys.has(k)) return unread("it has a key of a page before it");
      keys.add(k);
    }
    // `result_info` and all in it are optional in Cloudflare's reference: the list ends where the answer says so, or with an empty page.
    const { cursor, is_truncated: more } = r.resultInfo ?? {};
    if (more === false || (more === undefined && !names.length && !cursor)) return { keys: [...keys].sort((a, b) => Number(b === REPLICA_HEAD_KEY) - Number(a === REPLICA_HEAD_KEY)) };
    if (cursor ? cursors.has(cursor) : !names.length) return unread("it does not lead to the next one");
    if (cursor) cursors.add(cursor);
    from = cursor ? `&cursor=${encodeURIComponent(cursor)}` : `&start_after=${encodeURIComponent(names.at(-1)!)}`;
  }
}
