// The encrypted org in one page: sign in (Better Auth), set up or unlock encryption, create or open an org, then
// encrypted documents and mixed, searchable notes. Every key lives in `SecureSession` (memory only); the hooks below
// read plaintext because the client plugin decrypts what the server sends.
import { useQuery } from "@freecorps/ember-react";
import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import { api } from "../../ember/_generated/api";
import { auth, client, e2ee, fts, pins, scrypt } from "./ember";
import { badge, plain, SecureSession, type Doc, type Note } from "./secure";

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
/**
 * The org root key id an invite link carries (`#org=<id>&root=<hex>`, shared out of band by the creator): the anchor
 * a member's first contact with the org's chain is checked against. Undefined for another org, or none given.
 */
function rootFromLink(orgId: string): Uint8Array | undefined {
  const p = new URLSearchParams(window.location.hash.slice(1));
  const root = p.get("root");
  if (p.get("org") !== orgId || !root || !/^[0-9a-f]{64}$/.test(root)) return undefined;
  return Uint8Array.from(root.match(/../g)!, (h) => parseInt(h, 16));
}

type Hit = { id: string; text: string; encrypted: boolean };

export function App() {
  const signedIn = useSyncExternalStore(auth.subscribe, () => auth.signedIn);
  const [me, setMe] = useState<SecureSession | null>(null);
  const [orgId, setOrgId] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState("");
  // The session mutates in place (unlocked, org opened): a counter re-renders after each step.
  const [, rerender] = useState(0);
  useEffect(() => {
    if (!signedIn) {
      me?.lock();
      setMe(null);
      setOrgId(null);
      return;
    }
    // A stored session the server ended answers `null` (or 401): signed out, never "Loading…" forever. A response
    // that lands after sign-out (or a newer sign-in) changes nothing.
    let live = true;
    auth.request<{ user: { id: string } } | null>("/get-session").then(
      (s) => {
        if (!live) return;
        if (s?.user?.id) setMe(new SecureSession(client, e2ee, s.user.id, { runner: scrypt, pins }));
        else void auth.signOut();
      },
      (x: unknown) => {
        if (live && (x as { status?: number }).status === 401) void auth.signOut();
        else if (live) setSessionError((x as Error).message);
      },
    );
    return () => {
      live = false;
    };
  }, [signedIn]);

  if (!signedIn) return <SignIn />;
  if (!me)
    return sessionError ? (
      <p className="error">
        {sessionError} <button onClick={() => void auth.signOut()}>Sign out</button>
      </p>
    ) : (
      <p>Loading…</p>
    );
  return (
    <main>
      <header>
        <strong>Ember E2EE</strong>
        <button onClick={() => (me.lock(), setOrgId(null), setMe(new SecureSession(client, e2ee, me.userId, { runner: scrypt, pins })))}>Lock</button>
        <button onClick={() => void auth.signOut()}>Sign out</button>
      </header>
      {!me.identity ? <Unlock me={me} onDone={() => rerender((n) => n + 1)} /> : !orgId ? <Orgs me={me} onOpen={setOrgId} /> : <Org me={me} orgId={orgId} />}
    </main>
  );
}

function SignIn() {
  const [error, setError] = useState("");
  const submit = (up: boolean) => async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget.form ?? e.currentTarget);
    const email = String(f.get("email"));
    const password = String(f.get("password"));
    try {
      await (up ? auth.signUp({ email, password, name: email.split("@")[0]! }) : auth.signIn({ email, password }));
    } catch (x) {
      setError((x as Error).message);
    }
  };
  return (
    <form onSubmit={submit(false)}>
      <h1>Sign in</h1>
      <input name="email" type="email" placeholder="email" required />
      <input name="password" type="password" placeholder="password" required minLength={8} />
      <button type="submit">Sign in</button>
      <button type="button" onClick={(e) => void submit(true)(e as never)}>Create account</button>
      {error && <p className="error">{error}</p>}
    </form>
  );
}

/** First device: set up (shows the Recovery Key once). Any later session: unlock with the passphrase. */
function Unlock({ me, onDone }: { me: SecureSession; onDone: () => void }) {
  const [hasAccount, setHasAccount] = useState<boolean | null>(null);
  const [kit, setKit] = useState<string | null>(null);
  const [error, setError] = useState("");
  // Only "the directory has no chain" offers a setup: a network error or a chain that fails verification (a pin
  // mismatch: a rolled-back or forged chain) is shown as an error, never as "set up encryption" again.
  useEffect(
    () =>
      void me.userChain(me.userId).then(
        () => setHasAccount(true),
        (x: unknown) => ((x as { code?: string }).code === "NoEncryptedAccount" ? setHasAccount(false) : setError((x as { code?: string }).code ?? (x as Error).message)),
      ),
    [me],
  );
  const go = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const passphrase = String(new FormData(e.currentTarget).get("passphrase"));
    try {
      if (hasAccount) await me.unlock({ passphrase });
      else setKit((await me.onboard({ passphrase, deviceName: navigator.userAgent.slice(0, 60) })).recoveryKit.words.join(" "));
      if (hasAccount) onDone();
    } catch (x) {
      setError((x as { code?: string }).code ?? (x as Error).message);
    }
  };
  if (kit)
    return (
      <section>
        <h2>Your Recovery Key</h2>
        <p>Write it down: it is the only way back in if you forget the passphrase. It is not shown again.</p>
        <code>{kit}</code>
        <button onClick={onDone}>I saved it</button>
      </section>
    );
  if (hasAccount === null) return error ? <p className="error">{error}</p> : <p>Checking your account…</p>;
  return (
    <form onSubmit={go}>
      <h2>{hasAccount ? "Unlock" : "Set up encryption"}</h2>
      <input name="passphrase" type="password" placeholder="passphrase" required minLength={12} />
      <button type="submit">{hasAccount ? "Unlock" : "Create my keys"}</button>
      {error && <p className="error">{error}</p>}
    </form>
  );
}

function Orgs({ me, onOpen }: { me: SecureSession; onOpen: (id: string) => void }) {
  const [orgs, setOrgs] = useState<{ id: string; name: string }[]>([]);
  const [error, setError] = useState("");
  useEffect(() => void auth.request<{ id: string; name: string }[]>("/organization/list").then(setOrgs, () => undefined), []);
  const open = async (id: string) => {
    try {
      // First contact with an org's chain is anchored: the root key id of an invite link, else its creator (the
      // owner), whose verified user chain must hold the Master Identity Key `org_init` names. Later: this device's pin.
      const root = rootFromLink(id);
      const owner = root ? undefined : (await auth.request<{ members?: { userId: string; role: string }[] }>(`/organization/get-full-organization?organizationId=${encodeURIComponent(id)}`))?.members?.find((m) => m.role === "owner")?.userId;
      await me.openOrg(id, root ? { expectRootKeyId: root } : owner ? { creatorUserId: owner } : {});
      onOpen(id);
    } catch (x) {
      setError((x as { code?: string }).code ?? (x as Error).message);
    }
  };
  const create = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const name = String(new FormData(e.currentTarget).get("name"));
    try {
      const org = await auth.request<{ id: string }>("/organization/create", { name, slug: `${name.toLowerCase().replace(/\W+/g, "-")}-${Date.now()}` });
      await me.waitForOrg(org.id);
      // Notes start in clear (the signed policy encrypts `docs` only); "Encrypt notes" below turns them on.
      // (Its root key id goes in the invite link, which the org's view shows: `Org` below.)
      await me.createOrg(org.id, { modules: ["docs"] });
      await open(org.id);
    } catch (x) {
      setError((x as { code?: string }).code ?? (x as Error).message);
    }
  };
  return (
    <section>
      <h2>Organizations</h2>
      <ul>
        {orgs.map((o) => (
          <li key={o.id}>
            <button onClick={() => void open(o.id)}>{o.name}</button>
          </li>
        ))}
      </ul>
      <form onSubmit={create}>
        <input name="name" placeholder="new encrypted org" required />
        <button type="submit">Create</button>
      </form>
      {error && <p className="error">{error}</p>}
    </section>
  );
}

function Org({ me, orgId }: { me: SecureSession; orgId: string }) {
  const shard = me.shard;
  const docs = useQuery(api.docs.list, {}, { shard }) as unknown as Doc[] | undefined;
  const notes = useQuery(api.notes.list, { folder: "inbox" }, { shard }) as unknown as Note[] | undefined;
  // The local index runs in a Worker (sqlite-wasm): started with the view, terminated when it goes (a lock, another
  // org, StrictMode's second mount), never left running.
  const [search, setSearch] = useState<ReturnType<SecureSession["notesSearch"]> | null>(null);
  useEffect(() => {
    const s = me.notesSearch(fts(), "inbox");
    setSearch(s);
    return () => {
      setSearch(null);
      s.close();
    };
  }, [me, shard]);
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [policy, setPolicy] = useState(me.org?.effectivePolicy.modules);
  // The invite link members open the org with: its root key id, from the verified chain (what `createOrg` returned),
  // so their first contact is checked against it. Shown for as long as the org is open, to its creator and members.
  const root = me.org?.pin.rootKeyId;
  const addDoc = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    e.currentTarget.reset();
    await client.mutation(plain(api.docs.add), { title: String(f.get("title")), body: String(f.get("body")) }, { shard });
  };
  const addNote = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    e.currentTarget.reset();
    await client.mutation(plain(api.notes.add), { folder: "inbox", text: String(f.get("text")) }, { shard });
  };
  const find = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!search) return;
    await search.backfill();
    const r = await search.search(String(new FormData(e.currentTarget).get("q")));
    setHits(r.hits.map((h) => ({ id: h.id, text: String((h.doc as Note).text), encrypted: h.encrypted })));
  };
  const encryptNotes = async () => {
    await me.setPolicy(orgId, "all");
    setPolicy((await me.refreshOrg()).effectivePolicy.modules);
  };
  return (
    <>
      {root && (
        <p>
          Invite link (share it out of band): <code>{`${window.location.origin}/#org=${orgId}&root=${hex(root)}`}</code>
        </p>
      )}
      <section>
        <h2>Documents (always encrypted)</h2>
        <form onSubmit={addDoc}>
          <input name="title" placeholder="title" required />
          <input name="body" placeholder="body" required />
          <button type="submit">Add</button>
        </form>
        <ul>
          {docs?.map((d) => (
            <li key={d._id}>
              <strong>{d.title}</strong> {d.body} <small>{badge(d)}</small>
            </li>
          ))}
        </ul>
      </section>
      <section>
        <h2>Notes (mixed)</h2>
        <p>
          Policy: {policy === "all" ? "every module encrypted" : `encrypted: ${(policy ?? []).join(", ")}`}{" "}
          {policy !== "all" && <button onClick={() => void encryptNotes()}>Encrypt notes</button>}
        </p>
        <form onSubmit={addNote}>
          <input name="text" placeholder="a note" required />
          <button type="submit">Add</button>
        </form>
        <ul>
          {notes?.map((n) => (
            <li key={n._id}>
              {n.text} <small>{badge(n)}</small>
            </li>
          ))}
        </ul>
        <form onSubmit={find}>
          <input name="q" placeholder="search every note" required />
          <button type="submit">Search</button>
        </form>
        {hits && (
          <ul>
            {hits.map((h) => (
              <li key={h.id}>
                {h.text} <small>{h.encrypted ? "found locally (encrypted)" : "in clear"}</small>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
