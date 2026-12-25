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
import { apiKeySuffix, bucketOfTag, keepHighBits, notRoutable, place, randomBucketOf, taggedRandom, type PlaceKey } from "../routing.ts";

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
   * §6.2 (#217 c5a1): registers this shard with `userId`'s home before a row naming the user commits here (the router's
   * `refAdd`): Better Auth's organization hooks call it outside any transaction, before the endpoint's first write.
   * `organizationId`: the organization the row belongs to (null: one this shard is creating, placed here); only its
   * shard registers (a row written elsewhere is registered by the shard that commits it). Absent: no registration from
   * the hooks (the router's own check before each create still registers).
   */
  refAdd?(userId: string, organizationId: unknown): Promise<void>;
  /**
   * #235: runs `fn`, whose create carries `id`, drawn by the app shard that issued the command (`rowId`). A root's (a
   * user, an organization) is kept when its bucket is this shard's, whatever its key's bucket; any other row's when it is
   * its owner's, as for a create without a command. Refused (`AuthNotRoutable`) otherwise, never drawn again.
   */
  carrying<R>(id: string, fn: () => Promise<R>): Promise<R>;
  /** #412: Better Auth's `internalAdapter.deleteUser` (`own`, this shard's), for a user homed here or elsewhere (the router's). */
  deleteUser?(userId: string, own: (id: string) => Promise<unknown>): Promise<void>;
}

/** Models whose rows are placed by the user's bucket (§2.3, §4.1's placement field `userId`). */
const BY_USER = new Set(["session", "account", "twoFactor", "passkey", "walletAddress"]);
/** Models placed by their organization's bucket (`organizationId`). */
const BY_ORG = new Set(["member", "invitation", "team", "organizationRole"]);
/** Models placed by `referenceId` (a user or an organization id, tagged either way). */
const BY_REFERENCE = new Set(["apikey", "subscription"]);
/** Models that stay on the shard that creates them, in its own bucket (§2.3: `jwks`, `verification`). */
const LOCAL = new Set(["jwks", "verification"]);
/** Models whose rows are the roots their references are placed by. */
const ROOTS = new Set(["user", "organization"]);

/** The bucket of a row whose owner is `value` (§2.2): its tag's, or bucket 0 (shard 0 at every N) for a legacy id. */
const ofOwner = (value: unknown): number => bucketOfTag(value) ?? 0;
/** §2.3: the bucket of a row that goes where its owner is; undefined: a root, a row of the shard that writes it, or one without an owner. */
export function ownerBucket(model: string, data: Record<string, unknown>): number | undefined {
  if (ROOTS.has(model) || LOCAL.has(model) || model === "rateLimit") return undefined;
  if (BY_USER.has(model)) return ofOwner(data.userId);
  if (BY_ORG.has(model)) return ofOwner(data.organizationId);
  if (model === "teamMember") return ofOwner(data.teamId);
  if (BY_REFERENCE.has(model)) return ofOwner(data.referenceId);
  if (model === "ssoProvider") return ofOwner(data.organizationId ?? data.userId);
  // Another plugin's model: the owner rule's fields in order (§2.3).
  const owner = data.organizationId ?? data.referenceId ?? data.userId;
  return owner !== undefined && owner !== null ? ofOwner(owner) : undefined;
}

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
  /** §6.2: the router's `refAdd` (the organization hooks' registration, `ShardHooks.refAdd`). */
  refAdd?: (userId: string) => Promise<void>;
  /** #412: the router's `deleteUser` (`ShardHooks.deleteUser`). */
  deleteUser?: ShardHooks["deleteUser"];
}): ShardHooks {
  const { n } = o;
  // One scope per create, around the factory's create only: what `generateId` reads is that row's bucket.
  const scope = new AsyncLocalStorage<number>();
  const carried = new AsyncLocalStorage<string>();
  const self = (): number => {
    if (o.self === null) throw new Error("auth: this Auth DO is not one of the Auth shards (its name is not the instance's): it creates nothing");
    return o.self;
  };
  /** A key-placed bucket on this shard, with the key's high bits (§2.3: `(v_k − v_k mod N) + X`). */
  const keyed = async (key: string): Promise<number> => keepHighBits(await place(await o.placeKey(), key), self(), n);
  /**
   * A tagged id in bucket `v`, pinned per (request, transaction, model, ordinal) inside a transaction (§4.2). `pin`'s
   * contract: it calls `draw` lazily, only when it holds no id for the key (or the held one names another bucket), and
   * at most once per call; a `pin` that drew eagerly would hand every run a fresh id and break RB3-11 (`shard-rerun`
   * test "pinned ids").
   */
  const drawn = (model: string, v: number): string => (o.pin ? o.pin(model, v, () => taggedRandom(v)) : taggedRandom(v));

  /** §2.3: the row's bucket (synchronous when no HMAC `place()` is needed, avoiding an async tick on session/account/member creates). */
  function bucketOf(model: string, data: Record<string, unknown>): number | Promise<number> {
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
    return ownerBucket(model, data) ?? randomBucketOf(self(), n);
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
    if (id === carried.getStore()) {
      const b = bucketOfTag(id);
      if (ROOTS.has(model) && b !== undefined && b % n === self()) return data;
      throw notRoutable(`a ${model} created by command under an id of another bucket than its row's (${v}) on Auth shard ${self()}`);
    }
    if (model === "invitation") return { ...data, id: drawn("invitation", v) };
    if (bucketOfTag(id) === undefined && self() === 0) return data;
    throw new Error(`auth: a ${model} row created with its own id on Auth shards: only Ember draws ids there (the row's bucket is ${v}, #217 c1)`);
  }

  return {
    generateId({ model }) {
      return drawn(model, scope.getStore() ?? randomBucketOf(self(), n));
    },
    aroundCreate(model, data, run) {
      let v: number | Promise<number>;
      try {
        v = bucketOf(model, data);
      } catch (e) {
        return Promise.reject(e);
      }
      if (typeof v === "number") {
        try {
          const next = withId(model, data, v);
          return scope.run(v, () => run(next));
        } catch (e) {
          return Promise.reject(e);
        }
      }
      return v.then((b) => scope.run(b, () => run(withId(model, data, b))));
    },
    sessionIds(userId) {
      const v = ofOwner(userId);
      return { id: drawn("session", v), token: drawn("session.token", v) };
    },
    carrying: (id, fn) => carried.run(id, fn),
    magicLinkToken: () => taggedRandom(self()),
    apiKeySuffix: (owner) => apiKeySuffix(owner === undefined || owner === null ? randomBucketOf(self(), n) : ofOwner(owner)),
    ...(o.deleteUser ? { deleteUser: o.deleteUser } : {}),
    ...(o.refAdd ? { refAdd: (userId: string, organizationId: unknown) => (organizationId === null || ofOwner(organizationId) % n === self() ? o.refAdd!(userId) : Promise.resolve()) } : {}),
  };
}
