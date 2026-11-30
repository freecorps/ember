// The browser test's page: the app's own client modules (web/src/auth.ts, web/src/secure.ts) on a same-origin
// EmberClient with the E2EE plugin, and the local search index in a module Worker (sqlite-wasm `:memory:`). The test
// drives it through `globalThis.t`.
import { EmberClient } from "@freecorps/ember-client";
import { e2eeMeta } from "@freecorps/ember-e2ee/client";
import { memoryFtsWorker } from "@freecorps/ember-e2ee/search";
import { api } from "../../ember/_generated/api";
import { createAuth } from "../../web/src/auth.ts";
import { createE2ee, plain, SecureSession, type Doc, type Note } from "../../web/src/secure.ts";

const PASSWORD = "correct horse battery staple";
const auth = createAuth({ baseUrl: location.origin, storage: localStorage });
const e2ee = createE2ee();
const client = new EmberClient({ url: location.origin, defaultShard: "global:main", auth: () => auth.fetchToken(), plugins: [e2ee.plugin] });
auth.subscribe(() => client.setAuth(() => auth.fetchToken()));
const fts = memoryFtsWorker(new Worker("./search-worker.js", { type: "module" }));
let me: SecureSession | null = null;
let search: ReturnType<SecureSession["notesSearch"]> | null = null;
const session = async () => {
  const s = await auth.request<{ user: { id: string } }>("/get-session");
  // The scrypt floor (N = 2^16) keeps the test short; the app's default is 2^17.
  me = new SecureSession(client, e2ee, s.user.id, { scrypt: { N: 2 ** 16 } });
  return s.user.id;
};
const need = () => me ?? (() => { throw new Error("no session"); })();
const codeOf = (e: unknown) => (e as { code?: string }).code ?? String(e);

/** Every key and value this origin persisted (Web Storage, IndexedDB names), as text. */
async function persisted(): Promise<string> {
  const out: string[] = [];
  for (const s of [localStorage, sessionStorage]) for (let i = 0; i < s.length; i++) out.push(`${s.key(i)}=${s.getItem(s.key(i)!)}`);
  for (const db of (await indexedDB.databases?.()) ?? []) out.push(`idb:${db.name}`);
  return out.join("\n");
}

(globalThis as unknown as { t: unknown }).t = {
  signUp: async (email: string) => (await auth.signUp({ email, password: PASSWORD, name: email.split("@")[0]! }), session()),
  signIn: async (email: string) => (await auth.signIn({ email, password: PASSWORD }), session()),
  onboard: async (passphrase: string) => (await need().onboard({ passphrase, deviceName: "Chromium" })).recoveryKit.words.length,
  unlock: async (passphrase: string) => need().unlock({ passphrase }).then(() => "ok", codeOf),
  createOrg: async () => {
    const org = await auth.request<{ id: string }>("/organization/create", { name: "Acme", slug: `acme-${Date.now()}` });
    await need().waitForOrg(org.id);
    await need().createOrg(org.id, { modules: ["docs"] });
    await need().openOrg(org.id);
    return org.id;
  },
  openOrg: async (orgId: string) => (await need().openOrg(orgId), "ok"),
  addDoc: (title: string, body: string) => client.mutation(plain(api.docs.add), { title, body }, { shard: need().shard }),
  docs: async () => {
    try {
      const docs = (await client.query(api.docs.list, {}, { shard: need().shard })) as unknown as Doc[];
      return docs.map((d) => ({ title: d.title, body: d.body, encrypted: e2eeMeta(d)?.encrypted === true }));
    } catch (e) {
      return codeOf(e);
    }
  },
  /** The same query over plain HTTP, without the plugin: what the server actually returns. */
  rawDocs: async () => {
    const token = await auth.fetchToken();
    const res = await fetch("/api/query", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ fn: "docs:list", args: {}, shard: need().shard }) });
    return res.text();
  },
  addNote: (text: string) => client.mutation(plain(api.notes.add), { folder: "inbox", text }, { shard: need().shard }),
  encryptNotes: async () => {
    await need().setPolicy(need().orgId!, "all");
    await need().refreshOrg();
  },
  notes: async () => ((await client.query(api.notes.list, { folder: "inbox" }, { shard: need().shard })) as unknown as Note[]).map((n) => ({ text: n.text, encrypted: e2eeMeta(n)?.encrypted === true })),
  search: async (q: string) => {
    search ??= need().notesSearch(fts, "inbox");
    const status = await search.backfill();
    const r = await search.search(q);
    return { indexed: status.indexedCount, hits: r.hits.map((h) => ({ text: String((h.doc as Note).text), encrypted: h.encrypted, sources: [...h.sources].sort() })), serverError: r.serverError ?? null };
  },
  lock: () => {
    need().lock();
    search = null;
  },
  persisted,
};
