/**
 * The E2EE client plugin's test world (Node and workerd): an org `acme` (admin `ana`) with its org scope and a mailbox
 * scope, verified like a client does; the scope secrets to fill a keyring with; a manifest as codegen would emit it;
 * and a FakeEmberServer app over those tables (an id-preserving insert, as `ctx.db.insert(t, doc, { id })`).
 */
import type { E2eeClientManifest } from "@freecorps/ember-server";
import { EmberClient, anyApi, type ClientPlugin, type FunctionReference } from "@freecorps/ember-client";
import { FakeEmberServer } from "@freecorps/ember-client/testing";
import { generateSigningKeyPair, getCryptoProvider, type CryptoProvider } from "../src/crypto/index.ts";
import type { E2eeClient } from "../src/client-plugin.ts";
import { E2eeKeyring, newScopeSecret, scopePublicKey, type ScopeRef } from "../src/keys.ts";
import { linkRef, signLink, signingKeyId, verifyOrgSigchain, type OrgEvent, type SignedLink } from "../src/sigchain.ts";
import { append, makeOrg, makeUser, memberKey, orgEvent, pub, signer, type TestUser } from "./chains.ts";

export const SHARD = "org:acme";
/** Storage ids (`_storage_<ULID>`): only these go in `_e2ee.files` (FILE_A sorts before FILE_B). */
export const FILE_A = "_storage_01HZY3Q8W5V6X7Y8Z9A0B1C2DA";
export const FILE_B = "_storage_01HZY3Q8W5V6X7Y8Z9A0B1C2DB";

export const manifest: E2eeClientManifest = {
  tables: {
    messages: {
      prefix: "msg",
      mode: "required",
      scope: { kind: "mailbox", field: "mailboxId" },
      fields: ["subject", "body", "attachments"],
      wkms: ["scope-aes-gcm"],
      files: { attachments: { kind: "array", item: { kind: "file" } } },
    },
    notes: { prefix: "note", mode: "optional", scope: "org", fields: ["text"], wkms: ["scope-aes-gcm"] },
    inbound: { prefix: "inb", mode: "required", scope: "org", fields: ["body"], wkms: ["scope-aes-gcm", "hpke-x25519"] },
  },
  functions: {
    "messages:send": { table: "messages", fields: ["subject", "body", "attachments"], id: "id" },
    "messages:edit": { table: "messages", fields: ["subject", "body", "attachments"], id: "id" },
    "notes:add": { table: "notes", fields: ["text"], id: "id" },
  },
  // As codegen emits it: the queries whose return type names a "required" table (with every .e2ee() table it names).
  queries: { "messages:list": ["messages"], "messages:page": ["messages"] },
};

export type Msg = { _id: string; mailboxId: string; folder: string; subject: string; body: string; attachments?: string[] };
export type Note = { _id: string; text: string };
export const api = anyApi as unknown as {
  messages: {
    list: FunctionReference<"query", "public", { mailboxId: string }, Msg[]>;
    page: FunctionReference<"query", "public", { mailboxId: string; paginationOpts: { numItems: number; cursor: string | null } }, { page: Msg[]; isDone: boolean; continueCursor: string }>;
    send: FunctionReference<"mutation", "public", { id?: string; mailboxId: string; folder: string; subject: string; body: string; attachments?: string[] }, string>;
    edit: FunctionReference<"mutation", "public", { id: string; mailboxId: string; folder: string; subject: string; body: string }, null>;
    move: FunctionReference<"mutation", "public", { id: string; folder: string }, null>;
  };
  notes: {
    list: FunctionReference<"query", "public", Record<string, never>, Note[]>;
    add: FunctionReference<"mutation", "public", { id?: string; text: string }, string>;
  };
  inbound: { list: FunctionReference<"query", "public", Record<string, never>, { _id: string; body: string }[]> };
};

/** The org (`acme` unless `orgId`), its keys and a fresh verification. `extra` events are appended (admin-signed) before verifying. */
export function world(o: { user?: TestUser; orgId?: string } = {}) {
  const ana = o.user ?? makeUser("ana");
  const orgId = o.orgId ?? "acme";
  const org = makeOrg(orgId, ana);
  orgEvent(org, ana, memberKey(ana));
  const secrets = new Map<string, Uint8Array>();
  const ref = (scope: string, epoch = 1): ScopeRef => ({ orgId, chainGen: 1, scope, epoch });
  const add = (scope: string, event: (pk: ReturnType<typeof scopePublicKey>) => OrgEvent) => {
    const s = newScopeSecret();
    secrets.set(scope, s);
    orgEvent(org, ana, event(scopePublicKey(s, "x25519", ref(scope))));
  };
  add(`org:${orgId}`, (publicKey) => ({ type: "rotate_org_epoch", epoch: 1, publicKey }));
  add("mailbox:mbx_1", (publicKey) => ({ type: "create_scope", scope: "mailbox:mbx_1", epoch: 1, publicKey, corporate: false }));
  add("mailbox:mbx_2", (publicKey) => ({ type: "create_scope", scope: "mailbox:mbx_2", epoch: 1, publicKey, corporate: false }));
  const verify = () => verifyOrgSigchain(org.chain, { orgId, creatorMasterKey: pub(ana.master) });
  const fill = (k: E2eeKeyring) => {
    for (const [scope, s] of secrets) k.addScope(ref(scope), s, "x25519");
    return k;
  };
  return { ana, org, secrets, ref, verify, fill, event: (e: OrgEvent) => orgEvent(org, ana, e) };
}

/** The org acme (`w`) after a reset: what unlocks its generation 2, as ana, with the scopes `names` under new keys. */
export function resetOrg(w: ReturnType<typeof world>, names: string[]): (e2ee: E2eeClient) => void {
  const [ana, root] = [w.ana, generateSigningKeyPair("classic")];
  const chain: SignedLink[] = [
    signLink({ chain: "org", entity: "acme", chainGen: 2, seq: 1, prevHash: null, time: 1, event: { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root), creatorUserId: "ana", creatorMasterKey: pub(ana.master), replaces: linkRef(w.org.chain.at(-1)!, "org"), approvers: [] }, signers: [signer(root), signer(ana.master)] }),
  ];
  append(chain, "org", "acme", memberKey(ana), [signer(ana.master)]);
  const keys = names.map((scope) => {
    const [secret, ref] = [newScopeSecret(), { orgId: "acme", chainGen: 2, scope, epoch: 1 }];
    const publicKey = scopePublicKey(secret, "x25519", ref);
    append(chain, "org", "acme", scope === "org:acme" ? { type: "rotate_org_epoch", epoch: 1, publicKey } : { type: "create_scope", scope, epoch: 1, publicKey, corporate: false }, [signer(ana.master)]);
    return [ref, secret] as const;
  });
  const org = verifyOrgSigchain(chain, { orgId: "acme", pin: w.verify().pin, previous: w.org.chain, acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(root)), verifiedBy: "user-confirmation" } });
  return (e2ee) => {
    for (const [ref, secret] of keys) e2ee.keyring.addScope(ref, secret, "x25519");
    e2ee.unlock({ userId: "ana", org });
  };
}

/** The app on a fake server: messages (required, per mailbox), notes (optional, org scope), inbound (zero-access ok). */
export function server() {
  return new FakeEmberServer({
    queries: {
      "messages:list": (db, { mailboxId }) => db.where("messages", "mailboxId", mailboxId),
      "messages:page": (db, { mailboxId, paginationOpts }) => {
        const rows = db.where<Msg>("messages", "mailboxId", mailboxId);
        const from = paginationOpts.cursor === null ? 0 : Number(paginationOpts.cursor);
        const page = rows.slice(from, from + paginationOpts.numItems);
        return { page, isDone: from + page.length >= rows.length, continueCursor: String(from + page.length) };
      },
      "notes:list": (db) => db.all("notes"),
      "inbound:list": (db) => db.all("inbound"),
    },
    mutations: {
      "messages:send": (db, { id, ...doc }) => db.insert("messages", { _id: id, ...doc }),
      "messages:edit": (db, { id, ...doc }) => db.patch("messages", id, doc),
      "messages:move": (db, { id, folder }) => db.patch("messages", id, { folder }),
      "notes:add": (db, { id, ...doc }) => db.insert("notes", { _id: id, ...doc }),
      // What a malicious (or buggy) server can do to its own rows.
      "evil:set": (db, { table, id, fields }) => db.patch(table, id, fields),
      "evil:insert": (db, { table, doc }) => db.insert(table, doc),
    },
  });
}

export function client(s: FakeEmberServer, plugins: ClientPlugin[] = [], extra: Record<string, unknown> = {}) {
  return new EmberClient({
    url: "https://ember.test",
    WebSocket: s.WebSocket,
    fetch: s.fetch,
    connectivity: null,
    defaultShard: SHARD,
    backoff: { initialMs: 5, maxMs: 20 },
    heartbeat: false,
    httpFirst: false,
    plugins,
    ...extra,
  });
}

/**
 * A provider that counts decryptions and can hold them (to land a `lock()` in the middle of one); `hold({ seals: true
 * })` holds encryptions (seals) too. A held operation goes on by itself after 5 s, so a test that fails before its
 * `release()` reports its own assertion instead of hanging until the global timeout.
 */
export function gatedProvider() {
  const base: CryptoProvider = getCryptoProvider();
  let held: Array<() => void> | null = null;
  let seals = false;
  const wait = () =>
    new Promise<void>((r) => {
      held!.push(r);
      setTimeout(r, 5000);
    });
  const p = {
    decrypts: 0,
    encrypts: 0,
    hold(o: { seals?: boolean } = {}) {
      held = [];
      seals = o.seals === true;
    },
    release() {
      const h = held ?? [];
      held = null;
      for (const r of h) r();
    },
    get waiting() {
      return held?.length ?? 0;
    },
    provider: {
      name: "gated",
      aesGcmEncrypt: async (k, iv, pt, aad) => {
        p.encrypts++;
        if (held && seals) await wait();
        return base.aesGcmEncrypt(k, iv, pt, aad);
      },
      aesGcmDecrypt: async (k, iv, ct, aad) => {
        p.decrypts++;
        if (held) await wait();
        return base.aesGcmDecrypt(k, iv, ct, aad);
      },
    } satisfies CryptoProvider,
  };
  return p;
}

/** Waits for `cond` (awaited: an async predicate is polled until it resolves truthy, never taken as a truthy promise). */
export const until = async (cond: () => unknown, timeout = 3000) => {
  const end = Date.now() + timeout;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error("condition not met");
    await new Promise((r) => setTimeout(r, 2));
  }
};
export const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
