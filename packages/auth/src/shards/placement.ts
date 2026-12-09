/**
 * Placement on N Auth shards (docs/design/auth-sharding.md §2.2–§2.3, #217 c1): the bucket of every row Better Auth
 * creates, the tagged id generator that reads it, and the tagged session id and token. Installed only under the
 * `testShards` flag with N > 1 (`flag.ts`); at N = 1 none of this exists (§2.2).
 *
 * Better Auth calls the id generator as `fn({ model })` only (`@better-auth/core` `db/adapter/get-id-field.mjs`), so
 * the adapter sets the row's bucket in an `AsyncLocalStorage` scope around each create (`aroundCreate`) and the
 * generator reads it. A call outside such a scope (§2.2's table: a synthetic user never stored) takes a random bucket
 * of this shard.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { apiKeySuffix, AUTH_NOT_ROUTABLE, bucketOfTag, keepHighBits, notRoutable, place, randomBucketOf, taggedRandom, type PlaceKey } from "../routing.ts";

/** What the Auth DO's options install at N > 1 (`ResolveOptions.shards`). */
export interface ShardHooks {
  /** `advanced.database.generateId`: a tagged id in the bucket the adapter's create scope set. */
  generateId(o: { model: string }): string;
  /**
   * Run by the adapter around each create: sets the row's bucket for `generateId`, and runs the create with `data`,
   * whose id, when Better Auth gave one, is checked against that bucket (see `createPlacement`).
   */
  aroundCreate<R>(model: string, data: Record<string, unknown>, run: (data: Record<string, unknown>) => Promise<R>): Promise<R>;
  /** The session create hook (§2.2): a new session's id and token, both in its user's bucket. */
  sessionIds(userId: unknown): { id: string; token: string };
  /** The magic-link plugin's `generateToken` (§2.2): a token tagged with this shard. */
  magicLinkToken(): string;
  /** An API key's suffix (§2.2, D-71): its owner's bucket (a user or an organization id), or this shard's without one. */
  apiKeySuffix(owner: unknown): string;
  /**
   * #217 c4a-9 (D-82): why a `member` or `teamMember` row for `userId` in `organizationId` cannot be written yet, or
   * undefined. Refused while the user is homed on another shard than the organization (each by its id's tag, a legacy
   * id on shard 0) and this shard's schema still has those rows reference the user table: the home's `refAdd` and the
   * N > 1 DDL (§6.2) land with c5a, which removes this. Called by the organization hooks before any write, and by
   * `aroundCreate` for every `member` and `teamMember` create, whatever path writes it (review B-2 on #381).
   */
  refUser?(userId: unknown, organizationId: unknown, models: readonly string[]): Promise<string | undefined>;
  /**
   * `refUser` for an organization this shard is about to create (its id takes a bucket of this shard): the creator's
   * member row, checked by `beforeCreateOrganization` before the organization row is written (review B-4 on #381).
   */
  refUserHere?(userId: unknown, models: readonly string[]): Promise<string | undefined>;
}

/** Whether a row of one of `models` references the user table in this shard's schema (true when it cannot tell). */
export type ReferencesUser = (models: readonly string[]) => Promise<boolean>;

/**
 * `ReferencesUser` from the shard's own schema: each model's table (Better Auth's `tables`, so a renamed model keeps
 * the check) read once from `sqlite_master` per instance: the schema only changes at boot, before any request. A model
 * the schema lacks has no row; a table that is missing, or a read that fails, answers true: refused (fail closed).
 */
export function schemaReferencesUser(o: { tables: () => Promise<Record<string, { modelName: string } | undefined>>; tableSql: (table: string) => unknown }): ReferencesUser {
  const known = new Map<string, boolean>();
  return async (models) => {
    try {
      const tables = await o.tables();
      const user = tables.user?.modelName;
      if (!user) return true;
      const ref = new RegExp(`\\sREFERENCES\\s+"${user.replace(/[.*+?^${}()|[\]\\"]/g, "\\$&")}"\\s*\\(`, "i");
      for (const model of models) {
        // A model Better Auth's schema lacks (teams off) has no row to write.
        const table = tables[model]?.modelName;
        if (!table) continue;
        let refs = known.get(model);
        if (refs === undefined) {
          const sql = o.tableSql(table);
          if (typeof sql !== "string") return true;
          refs = ref.test(sql);
          known.set(model, refs);
        }
        if (refs) return true;
      }
      return false;
    } catch (e) {
      console.error("ember: auth could not read whether the member tables reference the user table (#217 c4a-9): refused", e);
      return true;
    }
  };
}

/** Models whose rows are placed by the user's bucket (§2.3, §4.1's placement field `userId`). */
const BY_USER = new Set(["session", "account", "twoFactor", "passkey", "walletAddress"]);
/** Models placed by their organization's bucket (`organizationId`). */
const BY_ORG = new Set(["member", "invitation", "team", "organizationRole"]);
/** Models placed by `referenceId` (a user or an organization id, tagged either way). */
const BY_REFERENCE = new Set(["apikey", "subscription"]);
/** Models that stay on the shard that creates them, in its own bucket (§2.3: `jwks`, `verification`). */
const LOCAL = new Set(["jwks", "verification"]);

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/**
 * The placement of N shards, as shard `self` (null: this object is none of the N, and nothing may be created here).
 * `placeKey`: `K_place` (the caller imports it once).
 */
export function createPlacement(o: {
  n: number;
  self: number | null;
  placeKey: () => Promise<PlaceKey>;
  /**
   * The re-run's pinned ids (#217 c3b, §4.2, RB3-11): the id of the n-th `model` drawn in a run of a transaction, the
   * same on every run of it (the router's `pin`). Absent: every id is drawn afresh.
   */
  pin?: (model: string, v: number, draw: () => string) => string;
  /** This shard's schema (`schemaReferencesUser`), for `refUser`; absent: no refusal. */
  referencesUser?: ReferencesUser;
  /**
   * Records a refusal in the running request (the router's `fail`): its transaction rolls back and the request answers
   * the refusal's code, whatever Better Auth makes of the error thrown. Absent: the error is only thrown.
   */
  fail?: (e: Error) => Error;
}): ShardHooks {
  const { n } = o;
  // One scope per create, around the factory's create only: what `generateId` reads is that row's bucket.
  const scope = new AsyncLocalStorage<number>();
  const self = (): number => {
    if (o.self === null) throw new Error("auth: this Auth DO is not one of the Auth shards (its name is not the instance's): it creates nothing");
    return o.self;
  };
  /** The bucket of a row whose owner is `value` (§2.2): its tag's, or bucket 0 (shard 0 at every N) for a legacy id. */
  const ofOwner = (value: unknown): number => bucketOfTag(value) ?? 0;
  /** A key-placed bucket on this shard, with the key's high bits (§2.3: `(v_k − v_k mod N) + X`). */
  const keyed = async (key: string): Promise<number> => keepHighBits(await place(await o.placeKey(), key), self(), n);
  /**
   * A tagged id in bucket `v`, pinned per (request, transaction, model, ordinal) inside a transaction (§4.2). `pin`'s
   * contract: it calls `draw` lazily, only when it holds no id for the key (or the held one names another bucket), and
   * at most once per call; a `pin` that drew eagerly would hand every run a fresh id and break RB3-11 (`shard-rerun`
   * test "pinned ids").
   */
  const drawn = (model: string, v: number): string => (o.pin ? o.pin(model, v, () => taggedRandom(v)) : taggedRandom(v));

  /** §2.3: the row's bucket. */
  async function bucketOf(model: string, data: Record<string, unknown>): Promise<number> {
    if (model === "user") {
      // An anonymous user: a random bucket of the shard the request was sent to.
      if (data.isAnonymous === true) return randomBucketOf(self(), n);
      // The flow's first unique key: the phone number of a phone sign-up (its email is a generated one), else the email.
      const phone = str(data.phoneNumber);
      if (phone) return keyed("phone:" + phone);
      const email = str(data.email);
      return email ? keyed("email:" + email.toLowerCase()) : randomBucketOf(self(), n);
    }
    if (model === "organization") {
      // `(v_slug − v_slug mod N) + H`: the creator's home is the shard that runs `/organization/create` (§3.2).
      const slug = str(data.slug);
      return slug ? keyed("slug:" + slug) : randomBucketOf(self(), n);
    }
    // `place("rl:" + key)` (§2.3, D-c9), on this shard: once c4 routes `consume` to `place mod N`, this is `place`
    // itself; until then the row's tag still names the shard that holds it.
    if (model === "rateLimit") return keyed("rl:" + String(data.key ?? ""));
    if (LOCAL.has(model)) return self();
    if (BY_USER.has(model)) return ofOwner(data.userId);
    if (BY_ORG.has(model)) return ofOwner(data.organizationId);
    if (model === "teamMember") return ofOwner(data.teamId);
    if (BY_REFERENCE.has(model)) return ofOwner(data.referenceId);
    if (model === "ssoProvider") return ofOwner(data.organizationId ?? data.userId);
    // Another plugin's model: the owner rule's fields in order (§2.3), else this shard.
    const owner = data.organizationId ?? data.referenceId ?? data.userId;
    return owner !== undefined && owner !== null ? ofOwner(owner) : randomBucketOf(self(), n);
  }

  /**
   * A create that carries its own id (`forceAllowId`). A `verification` row keeps it: Better Auth derives one id per
   * identifier there, its one-row-per-identifier guard (`db/verification.mjs`), and the row is local. An invitation's
   * id was drawn by Better Auth before the create, outside the scope (`organization/adapter.mjs`): it is drawn again in
   * the invitation's bucket. A legacy (untagged) id is kept on shard 0, where legacy ids route (§2.2, c1-5): an
   * import of existing rows (`importAuthTables`) keeps its ids there. Any other id must already be in the row's bucket
   * (Ember's session hook sets the session's so); one that is not, such as an app hook's own id on another shard or a
   * tagged id naming another bucket, is refused: its row would route to another shard.
   */
  function withId(model: string, data: Record<string, unknown>, v: number): Record<string, unknown> {
    const id = data.id;
    if (id === undefined || id === null || model === "verification" || bucketOfTag(id) === v) return data;
    if (model === "invitation") return { ...data, id: drawn("invitation", v) };
    if (bucketOfTag(id) === undefined && self() === 0) return data;
    throw new Error(`auth: a ${model} row created with its own id on Auth shards: only Ember draws ids there (the row's bucket is ${v}, #217 c1)`);
  }

  const refusal = async (userId: unknown, at: number, models: readonly string[]): Promise<string | undefined> => {
    const home = ofOwner(userId) % n;
    if (home === at || !(await o.referencesUser!(models))) return undefined;
    return `a ${models.join(" or ")} row for a user homed on Auth shard ${home} in an organization on shard ${at} needs the home's refAdd and the N > 1 DDL (§6.2), which land with #217 c5a`;
  };
  const refUser = o.referencesUser ? (userId: unknown, organizationId: unknown, models: readonly string[]) => refusal(userId, ofOwner(organizationId) % n, models) : undefined;

  return {
    generateId({ model }) {
      return drawn(model, scope.getStore() ?? randomBucketOf(self(), n));
    },
    async aroundCreate(model, data, run) {
      // c4a-9's backstop (review B-2 on #381): a member or team member row reaches the adapter on paths the
      // organization hooks never see (SSO's organization provisioning, `adapter.create` from a plugin, an app hook that
      // rewrote the row after the check). Refused here, before the insert, as the hooks refuse it. A team's id carries
      // its organization's bucket (`team` is placed by `organizationId`).
      if (refUser && (model === "member" || model === "teamMember")) {
        const why = await refUser(data.userId, model === "member" ? data.organizationId : data.teamId, [model]);
        if (why !== undefined) {
          console.error(`ember: auth ${AUTH_NOT_ROUTABLE}: ${why}`);
          const e = notRoutable(why);
          throw o.fail ? o.fail(e) : e;
        }
      }
      const v = await bucketOf(model, data);
      return scope.run(v, () => run(withId(model, data, v)));
    },
    sessionIds(userId) {
      const v = ofOwner(userId);
      return { id: drawn("session", v), token: drawn("session.token", v) };
    },
    magicLinkToken: () => taggedRandom(self()),
    apiKeySuffix: (owner) => apiKeySuffix(owner === undefined || owner === null ? randomBucketOf(self(), n) : ofOwner(owner)),
    ...(refUser ? { refUser, refUserHere: (userId: unknown, models: readonly string[]) => refusal(userId, self(), models) } : {}),
  };
}
