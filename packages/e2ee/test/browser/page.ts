// A test page for the E2EE client plugin in a real browser: an EmberClient (plugins: [e2ee.plugin]) against an
// in-page FakeEmberServer seeded with the test's rows (envelopes sealed in Node), the browser's WebCrypto, and
// `e2eeMultiTab` over the browser's BroadcastChannel. The test drives it through `window.t` (page.evaluate); values
// cross as Ember's tagged JSON (`encodeJson`), so `Uint8Array`s survive.
import { EmberClient, decodeJson, encodeJson, unsafeRef, watchPaginatedQuery, type QuerySnapshot } from "@freecorps/ember-client";
import { FakeEmberServer } from "@freecorps/ember-client/testing";
import { e2eeClient, type E2eeClient } from "@freecorps/ember-e2ee/client";
import { e2eeMultiTab } from "@freecorps/ember-e2ee/multitab";
import { verifyOrgSigchain, type SignedLink, type SignatureKey } from "@freecorps/ember-e2ee/sigchain";
import { getCryptoProvider, type CryptoProvider } from "@freecorps/ember-e2ee/crypto";
import type { E2eeClientManifest } from "@freecorps/ember-server";

type Start = { name: string; manifest: E2eeClientManifest; links: SignedLink[]; creator: SignatureKey; rows: Record<string, unknown>[] };

const base: CryptoProvider = getCryptoProvider();
let held: Array<() => void> | null = null;
const gated: CryptoProvider = {
  name: "gated",
  aesGcmEncrypt: (k, iv, pt, aad) => base.aesGcmEncrypt(k, iv, pt, aad),
  aesGcmDecrypt: async (k, iv, ct, aad) => {
    if (held) await new Promise<void>((r) => held!.push(r));
    return base.aesGcmDecrypt(k, iv, ct, aad);
  },
};

const t = {
  server: null as FakeEmberServer | null,
  client: null as EmberClient | null,
  e2ee: null as E2eeClient | null,
  snaps: [] as QuerySnapshot<Array<{ subject?: string }>>[],
  start(encoded: string) {
    const o = decodeJson(encoded) as Start;
    const org = () => verifyOrgSigchain(o.links, { orgId: "acme", creatorMasterKey: o.creator });
    const server = new FakeEmberServer({
      queries: {
        "messages:list": (db, { mailboxId }) => db.where("messages", "mailboxId", mailboxId),
        "messages:page": (db, { mailboxId, paginationOpts }) => {
          const rows = db.where("messages", "mailboxId", mailboxId);
          const from = paginationOpts.cursor === null ? 0 : Number(paginationOpts.cursor);
          const page = rows.slice(from, from + paginationOpts.numItems);
          return { page, isDone: from + page.length >= rows.length, continueCursor: String(from + page.length) };
        },
      },
      mutations: {
        "messages:send": (db, { id, ...doc }) => db.insert("messages", { _id: id, ...doc }),
        "evil:set": (db, { id, fields }) => db.patch("messages", id, fields),
        seed: (db, { rows }) => {
          for (const r of rows) db.insert("messages", r);
        },
      },
    });
    server.mutateDirect("org:acme", "seed", { rows: o.rows });
    t.server = server;
    const e2ee = e2eeClient({ manifest: o.manifest, provider: gated });
    t.e2ee = e2ee;
    t.client = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, defaultShard: "org:acme", heartbeat: false, httpFirst: false, plugins: [e2ee.plugin] });
    e2eeMultiTab(e2ee, { name: o.name, identity: () => ({ userId: "ana", org: org() }) });
    t.client.subscribe(unsafeRef<"query">("messages:list"), { mailboxId: "mbx_1" }, {}, (s) => t.snaps.push(s as QuerySnapshot<Array<{ subject?: string }>>));
    (t as { org?: typeof org }).org = org;
  },
  /** Fills the keyring (what custody would) and unlocks. */
  unlock(encodedSecrets: string) {
    const secrets = decodeJson(encodedSecrets) as Array<[string, Uint8Array]>;
    for (const [scope, s] of secrets) t.e2ee!.keyring.addScope({ orgId: "acme", chainGen: 1, scope, epoch: 1 }, s, "x25519");
    t.e2ee!.unlock({ userId: "ana", org: (t as unknown as { org: () => ReturnType<typeof verifyOrgSigchain> }).org() });
  },
  last() {
    const s = t.snaps.at(-1);
    return s ? { status: s.status, subjects: s.value?.map((m) => m.subject ?? null) ?? null, code: (s.error as { code?: string } | undefined)?.code ?? null } : null;
  },
  locked: () => t.e2ee!.locked,
  keys: () => t.e2ee!.keyring.size,
  lock: () => t.e2ee!.lock(),
  signOut: () => t.client!.setAuth(undefined),
  async send(subject: string) {
    return t.client!.mutation(unsafeRef<"mutation">("messages:send"), { mailboxId: "mbx_1", folder: "inbox", subject, body: `body ${subject}` });
  },
  /** An optimistic insert: what the first snapshot after the call showed, and what the server stored. */
  async optimistic(subject: string) {
    const from = t.snaps.length;
    const p = t.client!.mutation(unsafeRef<"mutation">("messages:send"), { mailboxId: "mbx_1", folder: "inbox", subject, body: "b" }, {
      optimisticUpdate: (store, args) =>
        store.updateQuery(unsafeRef<"query">("messages:list"), { mailboxId: "mbx_1" }, (cur: unknown) => [...(cur as unknown[]), { ...(args as object), _id: (args as { id: string }).id }]),
    });
    const first = t.snaps[from];
    const id = (await p) as string;
    const stored = t.server!.rows("org:acme", "messages").find((r) => r._id === id)!;
    return { optimistic: first?.optimistic, shown: first?.value?.at(-1)?.subject, storedSubject: stored.subject ?? null, sealed: !!stored._e2ee };
  },
  /** A metadata patch of one row (rowdiff), then two pages of `paginate()`: the subjects decoded. */
  async patchAndPaginate(id: string) {
    t.server!.mutateDirect("org:acme", "evil:set", { id, fields: { folder: "archive" } });
    const h = watchPaginatedQuery<{ subject: string }>(t.client!, unsafeRef<"query">("messages:page"), { mailboxId: "mbx_1" }, { initialNumItems: 2 });
    const off = h.subscribe(() => {});
    while (h.getSnapshot().results.length < 2) await new Promise((r) => setTimeout(r, 2));
    h.loadMore(2);
    while (h.getSnapshot().results.length < 4) await new Promise((r) => setTimeout(r, 2));
    off();
    return h.getSnapshot().results.map((m) => m.subject);
  },
  /** The server flips one byte of `ct`, keeping docId and iv. */
  tamper(id: string) {
    const row = t.server!.rows("org:acme", "messages").find((r) => r._id === id)!;
    const env = row._e2ee as { ct: Uint8Array };
    const ct = new Uint8Array(env.ct);
    ct[3]! ^= 1;
    t.server!.mutateDirect("org:acme", "evil:set", { id, fields: { _e2ee: { ...env, ct } } });
  },
  restore(id: string, encodedEnv: string) {
    t.server!.mutateDirect("org:acme", "evil:set", { id, fields: { _e2ee: decodeJson(encodedEnv) } });
  },
  /** A decryption held in flight, a lock(), the release: the outcome code (never plaintext). */
  async inflight(encodedRows: string) {
    held = [];
    const p = Promise.resolve(t.e2ee!.decode(decodeJson(encodedRows), { kind: "query", fn: "messages:list", shard: "org:acme" }));
    for (let i = 0; !held.length; i++) {
      if (i > 2000) throw new Error("no decryption started (a cache hit?)");
      await new Promise((r) => setTimeout(r, 1));
    }
    t.e2ee!.lock();
    const h = held;
    held = null;
    for (const r of h) r();
    try {
      const v = await p;
      return { ok: JSON.stringify(encodeJson(v)) };
    } catch (e) {
      return { code: (e as { code?: string }).code, reason: (e as { data?: { reason?: string } }).data?.reason };
    }
  },
  /** Everything the page keeps outside RAM: Web Storage and IndexedDB databases. */
  async storage() {
    const dump = (s: Storage) => Array.from({ length: s.length }, (_, i) => [s.key(i), s.getItem(s.key(i)!)]);
    const dbs = (await indexedDB.databases?.()) ?? [];
    return { local: dump(localStorage), session: dump(sessionStorage), idb: dbs.map((d) => d.name) };
  },
};

(globalThis as unknown as { t: typeof t }).t = t;
