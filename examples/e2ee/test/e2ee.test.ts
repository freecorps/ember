// The encrypted org end to end, on workerd with the app's real Worker: Better Auth accounts and organizations (Auth
// DO), the org's Shard DO with its own SQLite, R2, the email component and the ephemeral pairing channel. Every client
// is an `EmberClient` with the E2EE plugin driven by `web/src/secure.ts` (what the page runs). After each flow, the
// server's own storage is read directly (`runInDurableObject`): no plaintext of an encrypted field, ever, and no extra
// DO row on the common write path.
import { createExecutionContext, env, SELF } from "cloudflare:test";
import { decodeJson, encodeJson, EmberClient } from "@freecorps/ember-client";
import { e2eeMeta } from "@freecorps/ember-e2ee/client";
import { runClientMigration, type E2eeMigrationTransport } from "@freecorps/ember-e2ee/migrations";
import { afterEach, describe, expect, it } from "vitest";
import { api } from "../ember/_generated/api";
import { e2eeManifest } from "../ember/_generated/e2ee";
import { plain, type Doc, type Note } from "../web/src/secure.ts";
import worker from "./worker.ts";
import { BASE, device, dump, inspect, organization, PASSPHRASE, signUp, sql, type Account } from "./world.ts";

const MiB = 1024 * 1024;
const open: EmberClient[] = [];
afterEach(() => {
  for (const c of open.splice(0)) c.close();
});
const dev = (who: Account) => {
  const d = device(who);
  open.push(d.client);
  return d;
};

/** Ana (owner, chain admin) and Bob (member) in an encrypted org; notes start in clear (the policy encrypts `docs` only). */
async function encryptedOrg(o: { guests?: number } = {}) {
  const [ana, bob, ...guests] = await Promise.all([signUp("ana"), signUp("bob"), ...Array.from({ length: o.guests ?? 0 }, (_, i) => signUp(`guest${i}`))]);
  const orgId = await organization(ana, [bob, ...guests]);
  const a = dev(ana);
  const b = dev(bob);
  const kit = await a.me.onboard({ passphrase: PASSPHRASE, deviceName: "Ana's laptop" });
  await b.me.onboard({ passphrase: PASSPHRASE, deviceName: "Bob's laptop" });
  const g = guests.map((x) => dev(x));
  for (const x of g) await x.me.onboard({ passphrase: PASSPHRASE });
  await a.me.createOrg(orgId, { modules: ["docs"] });
  await a.me.addMember(orgId, bob.id);
  // Guests: in the org's chain (grants can target them), but no keybox: they read only what is shared with them.
  for (const x of guests) await a.me.addMember(orgId, x.id, { keys: false });
  await a.me.openOrg(orgId);
  await b.me.openOrg(orgId, { creatorUserId: ana.id });
  return { orgId, shard: `org:${orgId}` as const, ana, bob, guests, a, b, g, kit };
}

const marker = (s: string) => `${s}-${crypto.randomUUID().slice(0, 8)}`;
const counts = async (shard: string) => {
  const rows = await sql<{ name: string }>(shard, `SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'e2ee$%'`);
  const out: Record<string, number> = {};
  for (const { name } of rows) out[name] = (await sql<{ n: number }>(shard, `SELECT count(*) AS n FROM "${name}"`))[0]!.n;
  return out;
};

describe("an encrypted org on workerd", () => {
  it("org creation and sigchain, unlock on a new device (passphrase and Recovery Key), encrypted documents", async () => {
    const w = await encryptedOrg();
    // The chain both members verified: ana admin, both members, epoch 1 of the org scope, the signed policy.
    const org = w.b.me.org!;
    expect(org.state.admins.has(w.ana.id)).toBe(true);
    expect([...org.state.members.keys()].sort()).toEqual([w.ana.id, w.bob.id].sort());
    expect(org.state.scopes.get(w.shard)!.epoch).toBe(1);
    expect(org.effectivePolicy).toMatchObject({ enabled: true, modules: ["docs"], suite: "classic" });

    // Ana writes in clear; the plugin seals { title, body } bound to the generated id.
    const title = marker("Q3-board-minutes");
    const body = marker("acquisition-target-is-Globex");
    const id = (await w.a.client.mutation(plain(api.docs.add), { title, body }, { shard: w.shard }));
    const seen = (await w.b.client.query(api.docs.list, {}, { shard: w.shard })) as unknown as Doc[];
    expect(seen.map((d) => [d._id, d.title, d.body])).toEqual([[id, title, body]]);
    expect(e2eeMeta(seen[0])).toMatchObject({ encrypted: true, mode: "e2ee", scope: w.shard, epoch: 1 });

    // The server's database: the row holds `_e2ee` and no column for title or body; neither text appears anywhere.
    const [row] = await sql<Record<string, unknown>>(w.shard, `SELECT * FROM "docs" WHERE "_id" = ?`, id);
    expect(row).toHaveProperty("_e2ee");
    expect(Object.keys(row!)).not.toContain("title");
    expect(Object.keys(row!)).not.toContain("body");
    const db = await dump(w.shard);
    expect(db).not.toContain(title);
    expect(db).not.toContain(body);

    // A new device of ana's: nothing local, the vault unlocked with the passphrase, checked against her chain.
    const laptop2 = dev(w.ana);
    await laptop2.me.unlock({ passphrase: PASSPHRASE });
    await laptop2.me.openOrg(w.orgId, { creatorUserId: w.ana.id });
    expect(((await laptop2.client.query(api.docs.get, { id }, { shard: w.shard })) as unknown as Doc).title).toBe(title);
    // And with the Recovery Key instead (the kit shown once at onboarding); a wrong passphrase fails.
    const laptop3 = dev(w.ana);
    await expect(laptop3.me.unlock({ passphrase: "not the passphrase" })).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
    await laptop3.me.unlock({ recoveryKey: w.kit.recoveryKey });
    await laptop3.me.openOrg(w.orgId);
    expect(((await laptop3.client.query(api.docs.get, { id }, { shard: w.shard })) as unknown as Doc).body).toBe(body);

    // lock(): keys zeroized, the decrypted cache purged; the next read is E2eeLocked, never plaintext.
    laptop3.me.lock();
    await expect(laptop3.client.query(api.docs.get, { id }, { shard: w.shard })).rejects.toMatchObject({ code: "E2eeLocked" });
  });

  it("0 extra DO rows on the common path: an encrypted write costs what a write in clear costs, and no e2ee row", async () => {
    const w = await encryptedOrg();
    const c0 = await counts(w.shard);
    // The same table ("optional" notes), the same fields: one note in clear, then (policy encrypts notes) one sealed.
    const i0 = await inspect(w.shard);
    await w.a.client.mutation(plain(api.notes.add), { folder: "inbox", text: "a note in clear" }, { shard: w.shard });
    const i1 = await inspect(w.shard);
    await w.a.me.setPolicy(w.orgId, "all");
    await w.a.me.refreshOrg();
    const i2 = await inspect(w.shard);
    const sealedId = (await w.a.client.mutation(plain(api.notes.add), { folder: "inbox", text: "a sealed note" }, { shard: w.shard }));
    const i3 = await inspect(w.shard);
    const plainRows = i1.rows.written - i0.rows.written;
    const sealedRows = i3.rows.written - i2.rows.written;
    // In clear: the document, its index entry and its full-text row(s). Sealed: no full-text row (the server cannot
    // index what it cannot read) and nothing else: the DEK travels inside `_e2ee.wk`.
    expect(sealedRows).toBeLessThanOrEqual(plainRows);
    // Encrypted documents add no row to the component's tables (no per-document key, grant or keybox).
    const c1 = await counts(w.shard);
    const delta = Object.fromEntries(Object.entries(c1).filter(([k, v]) => v !== c0[k]).map(([k, v]) => [k, v - (c0[k] ?? 0)]));
    // The only e2ee rows added came from the policy link (`set_policy`), not from either write.
    expect(delta).toEqual({ e2ee$org_sigchain: 1 });
    const [sealed] = await sql<Record<string, unknown>>(w.shard, `SELECT "text", "_e2ee" FROM "notes" WHERE "_id" = ?`, sealedId);
    expect(sealed!.text ?? null).toBeNull();
    expect(sealed!._e2ee).toBeTruthy();
  });

  it("encrypted files in R2 (EMBERF2): upload, whole and range reads; nothing in clear in the bucket", async () => {
    const w = await encryptedOrg();
    const secret = marker("PAYROLL-2026");
    const content = new Uint8Array(2 * MiB + 777);
    const m = new TextEncoder().encode(secret);
    for (let i = 0; i < content.length; i++) content[i] = i % 4096 < m.length ? m[i % 4096]! : (i * 31) & 0xff;
    const ref = await w.a.me.uploadFile(content, { name: "payroll.xlsx", type: "application/vnd.ms-excel", fetch: fetchSelf as typeof fetch });
    const id = (await w.a.client.mutation(plain(api.docs.add), { title: "Payroll", body: "see attachment", file: ref }, { shard: w.shard }));
    // The file id is bound in `_e2ee.files` (refcount, GC) while its key, name and type stay inside the envelope.
    expect((await sql(w.shard, `SELECT refcount FROM _files WHERE id = ?`, ref.id))[0]).toMatchObject({ refcount: 1 });
    const objects = (await env.EMBER_FILES.list()).objects;
    for (const o of objects) {
      const raw = new TextDecoder("latin1").decode(new Uint8Array(await (await env.EMBER_FILES.get(o.key))!.arrayBuffer()));
      expect(raw).not.toContain(secret);
      expect(raw).not.toContain("payroll.xlsx");
    }
    // Bob reads the document, then the file, whole (every chunk + SHA-256) and by range (only the chunks covered).
    const doc = (await w.b.client.query(api.docs.get, { id }, { shard: w.shard })) as unknown as Doc;
    expect(doc.file).toMatchObject({ name: "payroll.xlsx", size: content.length });
    const selfFetch = ((u: RequestInfo | URL, i?: RequestInit) => fetchSelf(u, i)) as typeof fetch;
    const whole = await w.b.me.readFile(doc.file!, { fetch: selfFetch });
    expect(whole.length).toBe(content.length);
    expect(whole.every((x, i) => x === content[i])).toBe(true);
    const s = MiB - 50;
    expect(await w.b.me.readRange(doc.file!, s, s + 100, { fetch: selfFetch })).toEqual(content.slice(s, s + 100));
  });

  it("O(1) sharing: one grant row, no object re-uploaded; a guest without the org key opens the document and its file", async () => {
    const w = await encryptedOrg({ guests: 1 });
    const [guest] = w.g;
    const content = new TextEncoder().encode(marker("contract-draft").repeat(5000));
    const ref = await w.a.me.uploadFile(content, { name: "contract.pdf", type: "application/pdf", fetch: fetchSelf as typeof fetch });
    const id = (await w.a.client.mutation(plain(api.docs.add), { title: "Contract", body: "for the guest", file: ref }, { shard: w.shard }));
    // The guest is in the chain but holds no key of the org scope: the document does not open for them.
    await guest!.me.openOrg(w.orgId, { creatorUserId: w.ana.id });
    await expect(guest!.client.query(api.docs.get, { id }, { shard: w.shard })).rejects.toMatchObject({ code: "E2eeKeyMissing" });

    const before = { grants: (await counts(w.shard))["e2ee$e2ee_grants"] ?? 0, objects: (await env.EMBER_FILES.list()).objects.length, files: (await sql<{ n: number }>(w.shard, `SELECT count(*) AS n FROM _files`))[0]!.n };
    const i0 = await inspect(w.shard);
    const doc = (await w.a.client.query(api.docs.get, { id }, { shard: w.shard })) as unknown as Doc;
    await w.a.me.share(doc, w.guests[0]!.id);
    const i1 = await inspect(w.shard);
    expect((await counts(w.shard))["e2ee$e2ee_grants"]).toBe(before.grants + 1);
    expect((await env.EMBER_FILES.list()).objects.length).toBe(before.objects);
    expect((await sql<{ n: number }>(w.shard, `SELECT count(*) AS n FROM _files`))[0]!.n).toBe(before.files);
    // The grant's whole cost in DO rows (the grant, its index entries, the item's grantsVersion), whatever the file's size.
    expect(i1.rows.written - i0.rows.written).toBeLessThanOrEqual(6);

    const shared = await guest!.me.openShared(id, w.ana.id);
    expect(shared).toMatchObject({ title: "Contract", body: "for the guest" });
    const selfFetch = ((u: RequestInfo | URL, i?: RequestInit) => fetchSelf(u, i)) as typeof fetch;
    const bytes = await guest!.me.readFile(shared.file!, { fetch: selfFetch });
    expect(bytes.length).toBe(content.length);
  });

  it("zero-access email intake: sealed to the org's public key before anything is stored; members open it", async () => {
    const w = await encryptedOrg();
    const mailbox = `support-${crypto.randomUUID().slice(0, 6)}`;
    const address = `${mailbox}@acme.test`;
    await w.a.me.connectMailbox(mailbox, address);
    // Bob (a member, not an admin) cannot connect a mailbox.
    await expect(w.b.me.connectMailbox(`x-${mailbox}`, `x-${address}`)).rejects.toThrow();

    const subject = marker("Merger-term-sheet");
    const text = marker("valuation-is-4.2B");
    const raw = [
      "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=globex.test; dmarc=pass header.from=globex.test; spf=pass",
      "From: Hank <hank@globex.test>",
      `To: ${address}`,
      `Subject: ${subject}`,
      `Message-ID: <${crypto.randomUUID()}@globex.test>`,
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="xx"',
      "",
      "--xx",
      "Content-Type: text/plain; charset=utf-8",
      "",
      text,
      "--xx",
      'Content-Type: application/pdf; name="terms.pdf"',
      'Content-Disposition: attachment; filename="terms.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      btoa(`%PDF-1.4 ${text}`),
      "--xx--",
      "",
    ].join("\r\n");
    const bytes = new TextEncoder().encode(raw);
    let rejected: string | null = null;
    const msg = { from: "hank@globex.test", to: address, headers: new Headers(), raw: new Response(bytes).body!, rawSize: bytes.length, setReject: (r: string) => void (rejected = r), forward: async () => ({}), reply: async () => ({}) };
    await worker.email!(msg as never, env as never, createExecutionContext());
    expect(rejected).toBeNull();

    // The component's shard (global:main) and the bucket hold no byte of the content.
    const db = await dump("global:main");
    expect(db).not.toContain(subject);
    expect(db).not.toContain(text);
    expect(db).toContain("hank@globex.test"); // routing metadata stays in clear (by design)
    for (const o of (await env.EMBER_FILES.list()).objects) {
      const blob = new TextDecoder("latin1").decode(new Uint8Array(await (await env.EMBER_FILES.get(o.key))!.arrayBuffer()));
      expect(blob).not.toContain(text);
    }
    // A member opens it with the org scope's private key: zero-access provenance, never "member".
    const inbox = await w.b.me.inbox(mailbox);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ subject, provenance: "zero-access" });
    expect(inbox[0]!.text).toContain(text);
    expect(inbox[0]!.attachments.map((x) => x.filename)).toEqual(["terms.pdf"]);
  });

  it("mixed search and the .e2ee() toggle: notes in clear, then encrypted by policy, then the old ones migrated", async () => {
    const w = await encryptedOrg();
    const word = `kiwi${crypto.randomUUID().slice(0, 6)}`;
    // Notes in clear (the signed policy leaves module `notes` in clear): the server's FTS finds them.
    for (const t of [`${word} in clear one`, `${word} in clear two`]) await w.a.client.mutation(plain(api.notes.add), { folder: "inbox", text: t }, { shard: w.shard });
    expect(((await w.b.client.query(api.notes.search, { text: word, folder: "inbox" }, { shard: w.shard })) as unknown as Note[]).length).toBe(2);
    // ON: the admin signs a stronger policy; every client then seals new notes.
    await w.a.me.setPolicy(w.orgId, "all");
    await w.a.me.refreshOrg();
    await w.b.me.refreshOrg();
    const sealedId = (await w.b.client.mutation(plain(api.notes.add), { folder: "inbox", text: `${word} sealed by bob` }, { shard: w.shard }));
    // Members read the three; the server's index only ever had the two in clear (it never saw the sealed text).
    const all = (await w.a.client.query(api.notes.list, { folder: "inbox" }, { shard: w.shard })) as unknown as Note[];
    expect(all.map((n) => n.text).sort()).toEqual([`${word} in clear one`, `${word} in clear two`, `${word} sealed by bob`].sort());
    expect(all.map((n) => e2eeMeta(n)?.encrypted ?? false).sort()).toEqual([false, false, true]);
    expect(((await w.a.client.query(api.notes.search, { text: word, folder: "inbox" }, { shard: w.shard })) as unknown as Note[]).map((n) => n._id)).not.toContain(sealedId);
    expect(await dump(w.shard)).not.toContain("sealed by bob");

    // The old notes in clear move to encrypted: the client runner (`ember e2ee migrate --direction encrypt
    // --key-file`), sealing each into `scope-aes-gcm` with the admin's keys on the admin's machine. Its functions are
    // internal: the CLI reaches them through the admin runner (`POST /api/_ember/run`, the deploy's admin token) as
    // the signed-in operator; the transport carries envelopes, never a key.
    const run = async (fn: string, args: Record<string, unknown>) => {
      const res = await SELF.fetch(`${BASE}/api/_ember/run`, { method: "POST", headers: { authorization: "Bearer admin-secret", "content-type": "application/json" }, body: encodeJson({ fn, args, shard: w.shard, as: { subject: w.ana.id } }) });
      const body = decodeJson(await res.text()) as { ok: boolean; value?: unknown; error?: { code: string; message: string } };
      if (!body.ok) throw Object.assign(new Error(`${fn}: ${body.error?.code}: ${body.error?.message}`), body.error);
      return body.value;
    };
    const transport: E2eeMigrationTransport = { query: run, mutation: run, action: run };
    const st = await runClientMigration({
      transport,
      module: "e2eeMigrate",
      manifest: e2eeManifest,
      table: "notes",
      direction: "encrypt",
      shard: w.shard,
      keyring: w.a.me.e2ee.keyring,
      org: w.a.me.org!,
      refreshOrg: () => w.a.me.verifyOrg(w.orgId),
      // This install has no Key Transparency log: the signed `legacy_import` is not waited on by a witness.
      legacy: { signer: w.a.me.signer, kt: false },
    });
    expect(st).toMatchObject({ state: "done", changed: 2 });
    expect((await sql<{ n: number }>(w.shard, `SELECT count(*) AS n FROM "notes" WHERE "_e2ee" IS NULL`))[0]!.n).toBe(0);
    // Every note encrypted now: the server's index finds none of them; members still read them all, the migrated ones
    // marked as imported content (the server held them in clear: their author is not verified).
    expect(await w.a.client.query(api.notes.search, { text: word, folder: "inbox" }, { shard: w.shard })).toEqual([]);
    const after = (await w.b.client.query(api.notes.list, { folder: "inbox" }, { shard: w.shard })) as unknown as Note[];
    expect(after.map((n) => n.text).sort()).toEqual(all.map((n) => n.text).sort());
    expect(after.every((n) => e2eeMeta(n)?.encrypted === true)).toBe(true);
    expect(after.filter((n) => n._id !== sealedId).map((n) => e2eeMeta(n)?.provenance)).toEqual(["legacy-import", "legacy-import"]);
  });

  it("device pairing (QR + SAS over the shard's ephemeral channel): the new device gets the Master Key, nothing stored", async () => {
    const w = await encryptedOrg();
    const id = (await w.a.client.mutation(plain(api.docs.add), { title: "for the phone", body: "paired" }, { shard: w.shard }));
    const phone = dev(w.ana);
    const shard = w.shard;
    // Both sockets on the org shard (the channel lives there); nothing of the pairing is written to its SQLite.
    for (const c of [phone.client, w.a.client]) await c.query(api.e2ee.orgLinks, {}, { shard });
    const before = await inspect(shard);
    const n = phone.me.startPairing({ deviceName: "Ana's phone" });
    const e = await w.a.me.joinPairing(n.qr, { askIntervalMs: 50 });
    const [sasN, sasE] = await Promise.all([n.sas, e.sas]);
    expect(sasN).toEqual(sasE); // the user compares the 6 digits / emoji on both screens
    n.confirm(true);
    e.confirm(true);
    const [paired] = await Promise.all([n.result, e.result]);
    expect(paired.status).toBe("complete");
    const after = await inspect(shard);
    expect(after.rows.written).toBe(before.rows.written);
    const chain = await phone.me.userChain(w.ana.id);
    expect([...chain.state.devices.values()].map((d) => d.name).sort()).toEqual(["Ana's laptop", "Ana's phone"]);
    phone.me.adoptUmk(paired.umk, chain.state, paired.device);
    await phone.me.openOrg(w.orgId);
    expect(((await phone.client.query(api.docs.get, { id }, { shard: w.shard })) as unknown as Doc).body).toBe("paired");
  });
});

/** The Worker under test as a `fetch` (file downloads go through it). */
const fetchSelf = (input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(String(input instanceof Request ? input.url : input), init as never);
