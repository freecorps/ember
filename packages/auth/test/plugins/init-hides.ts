/**
 * #507 (`init-hides.test.ts`): a third-party plugin whose `init` hides fields the app declares (`returned: false`), by a
 * write in place or in the options it returns. The app's shards are a stand-in that records every call and fails it: what is
 * in one has left the Auth DO, and the rows wait there to be sent again.
 */
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { organization } from "better-auth/plugins";
import { authOutbox } from "@freecorps/ember-runtime";
import { authReplicaSpec } from "../../src/codegen.ts";
import { withTestShards } from "../../src/shards/flag.ts";
import { emberAuthLazy } from "../../src/lazy.ts";
import { emberAuth } from "../../src/worker.ts";
import { ORIGIN } from "./auth.config.ts";

export const HIDES_SHARDS = 4;
export const HIDES_PLACE_KEY = "7c".repeat(32);
/** What the plugin's `init` does, read as it runs: a new instance of the object takes a new value. */
export const plugin: { hides: "nothing" | "in place" | "returned" | "in place, then fails"; wait?: Promise<void> | undefined } = { hides: "nothing" };
/** A write in place stays in the app's config, which every object of the isolate shares: put back, as a new isolate would. */
export const freshConfig = () => shown.forEach((f) => void delete f.returned);

/** App shards that record every call in `sent`, as JSON, and fail it (with `answers.on`: run it, as a mutation is answered). */
function unreachableShards(sent: string[], answers: { on: boolean }) {
  const call = (name: string, method: string | symbol) => async (...args: unknown[]) => {
    sent.push(JSON.stringify([name, method, args]));
    if (answers.on) return { ok: true };
    throw new Error("test: no app shard here");
  };
  const get = (name: string) => new Proxy({}, { get: (_t, method) => (method === "then" ? undefined : call(name, method)) });
  return { idFromName: (name: string) => name, get, getByName: get };
}

type Field = { type: "string"; required: false; returned?: boolean };
const shown: Field[] = [];
/** `lazy`: through `emberAuthLazy`, as the generated Worker entry builds it. `fieldsOf`: the field objects of the app built n-th. */
type Consumers = { sync?: boolean; replicas?: boolean; lazy?: boolean; fieldsOf?: number };
/** How long a send, and the alarm's wait for `init`, may take. */
export const TIMEOUT_MS = 400;

function build(binding: string, shards: number, consumers: Consumers, config: "shows" | "hides") {
  const field = (): Field => ({ type: "string", required: false, ...(config === "hides" ? { returned: false } : {}) });
  const [note, badge] = consumers.fieldsOf === undefined ? [field(), field()] : (shown.slice(2 * consumers.fieldsOf, 2 * consumers.fieldsOf + 2) as [Field, Field]);
  if (config === "shows" && consumers.fieldsOf === undefined) shown.push(note, badge);
  const hider: BetterAuthPlugin = {
    id: "test-init-hides",
    init: (async (ctx) => {
      const hides = plugin.hides;
      await plugin.wait;
      if (hides === "nothing") return;
      const org = (ctx.getPlugin as (id: string) => BetterAuthPlugin | null)("organization")!;
      (org.schema as unknown as Record<string, { fields: Record<string, Field> }>).member!.fields.badge!.returned = false;
      if (hides !== "returned") ctx.options.user!.additionalFields!.note!.returned = false;
      if (hides === "in place") return;
      if (hides === "in place, then fails") throw new Error("test: init failed");
      return { options: { user: { additionalFields: { note: { type: "string", returned: false } } } } as Partial<BetterAuthOptions> };
    }) as NonNullable<BetterAuthPlugin["init"]>,
  };
  const options = {
    emailAndPassword: { enabled: true },
    baseURL: ORIGIN,
    trustedOrigins: [ORIGIN],
    rateLimit: { enabled: false },
    user: { additionalFields: { note } },
    plugins: [organization({ schema: { member: { additionalFields: { badge } } } }), hider],
    ember: consumers.replicas ? { replicate: { organization: true } } : {},
  };
  const project = "plug-init-hides";
  const outbox = authOutbox({
    shard: "global:main",
    fn: "users:sync",
    journalGraceMs: 0,
    backoffBaseMs: 200,
    backoffMaxMs: 500,
    sendTimeoutMs: TIMEOUT_MS,
    ...(consumers.replicas ? { replicate: authReplicaSpec(options as never, { project })!, replication: { backoffBaseMs: 200, backoffMaxMs: 500 } } : {}),
  });
  const settings = { project, binding, ...(consumers.sync ? { onUserChange: outbox.onUserChange } : {}) };
  const all = shards > 1 ? withTestShards(settings, { shards, placeKey: HIDES_PLACE_KEY }) : settings;
  const auth = consumers.lazy ? emberAuthLazy(async () => ({ default: options }), all, () => import("../../src/worker.ts")) : emberAuth(options as never, all);
  const Base = outbox.wrap(auth.Auth) as unknown as new (ctx: DurableObjectState, env: object) => DurableObject;
  const sent: string[] = [];
  const answers = { on: false };
  const SHARD = unreachableShards(sent, answers);
  const Auth: typeof Base = class extends Base {
    constructor(ctx: DurableObjectState, env: object) {
      super(ctx, { ...env, SHARD });
    }
  };
  return { auth, Auth, binding, shards, sent, answers };
}

export const hides = {
  sync: build("AUTH_HIDES_SYNC", 1, { sync: true }, "shows"),
  replicas: build("AUTH_HIDES_REPLICAS", 1, { replicas: true, lazy: true }, "shows"),
  four: build("AUTH_HIDES_FOUR", HIDES_SHARDS, { sync: true, replicas: true }, "shows"),
  neither: build("AUTH_HIDES_NEITHER", 1, {}, "shows"),
  config: build("AUTH_HIDES_CONFIG", 1, { sync: true, replicas: true }, "hides"),
};
/** Other classes over the objects above, as the next deploy brings one: the config hides the fields, or the same config objects again. */
export const deploys = {
  syncFixed: build("AUTH_HIDES_SYNC", 1, { sync: true }, "hides"),
  replicasFixed: build("AUTH_HIDES_REPLICAS", 1, { replicas: true, lazy: true }, "hides"),
  fourFixed: build("AUTH_HIDES_FOUR", HIDES_SHARDS, { sync: true, replicas: true }, "hides"),
  replicasAgain: build("AUTH_HIDES_REPLICAS", 1, { replicas: true, fieldsOf: 1 }, "shows"),
};
export const HidesSyncAuth = hides.sync.Auth;
export const HidesReplicasAuth = hides.replicas.Auth;
export const HidesFourAuth = hides.four.Auth;
export const HidesNeitherAuth = hides.neither.Auth;
export const HidesConfigAuth = hides.config.Auth;
