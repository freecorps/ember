// A Worker that Ember was never deployed to (#582). `wrangler secret put <NAME> --name ember-<project>-<env>` before the
// environment's first deploy makes one, with the secret alone. The deploy takes it for no Worker at all, so the environment
// starts as a new one, and its upload keeps the secret.
//
// An old environment taken for a new one would get an empty shard catalog over its live one, so every doubt says "old".
import { staleRegistry } from "../directory-instance.ts";
import type { RegistryExec } from "../directory-registry.ts";
import { activeVersionBindings, type VersionReader } from "./partitions.ts";
import type { CurrentState } from "./plan.ts";

/** Bindings of every version `ember deploy` ever uploaded, and secrets that only it sends. */
const EMBER_BINDINGS = /^(?:EMBER_PROJECT|EMBER_ENV|SHARD|SYSTEM|EMBER_INSTANCE_ID|EMBER_DIR_\w+)$/;

export type BareWorker =
  | { bare: true }
  /** `doubt`: nothing on the Worker shows Ember, and this is why it may have been there all the same. */
  | { bare: false; doubt?: string };

/** Whether `current`, a Worker that exists, is one that Ember was never deployed to. */
export async function bareWorker(o: { current: CurrentState; worker: string; project: string; env: string; exec: RegistryExec; readVersion: VersionReader }): Promise<BareWorker> {
  const { current, project, env } = o;
  if (current.provisionedClasses.length || current.shardNamespace) return { bare: false };
  try {
    if (await staleRegistry(o.exec, project, env)) return { bare: false };
    const { names } = await activeVersionBindings(o.readVersion, o.worker, current.activeVersions.map((v) => v.version_id));
    if ([...names, ...(current.secrets ?? [])].some((n) => EMBER_BINDINGS.test(n))) return { bare: false };
    // (Rolled back to before Ember, or destroyed, which keeps the history, and made again by the secret.)
    if ((await o.exec("SELECT 1 AS x FROM deployments WHERE project = ? AND env = ? LIMIT 1", project, env)).length) return { bare: false, doubt: "the registry has a deployment of it" };
  } catch (e) {
    return { bare: false, doubt: (e as Error).message };
  }
  if (current.namespacesCut) return { bare: false, doubt: "the account's list of Durable Object namespaces is longer than one answer" };
  return { bare: true };
}
