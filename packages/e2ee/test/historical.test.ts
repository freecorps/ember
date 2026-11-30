/**
 * Reading history after an org reset (#195), on the client (Node and workerd): `E2eeClient`'s opt-in
 * `historicalGenerations` opens a document sealed under an OLDER generation's keys (loaded with
 * `loadHistoricalKeyboxes`), marks it `"legacy-import"` (never `"member"`), and never seals with them.
 */
import { describe, expect, it } from "vitest";
import type { QuerySnapshot } from "@freecorps/ember-client";
import { e2eeClient, e2eeMeta } from "../src/client-plugin.ts";
import { generateSigningKeyPair } from "../src/crypto/index.ts";
import { openEnvelope } from "../src/envelope-crypto.ts";
import type { E2eeEnvelope } from "../src/envelope.ts";
import { E2eeKeyring, newScopeSecret, scopePublicKey } from "../src/keys.ts";
import { linkRef, signingKeyId, signLink, verifyOrgSigchain, type SignedLink } from "../src/sigchain.ts";
import { append, memberKey, pub, signer } from "./chains.ts";
import { api, client, manifest, server, SHARD, until, world, type Msg } from "./client-world.ts";

function collect<T>() {
  const seen: QuerySnapshot<T>[] = [];
  return { seen, cb: (s: QuerySnapshot<T>) => seen.push(s), last: () => seen[seen.length - 1] };
}

/** Generation 1 (client-world's org), a message sealed in it, then a reset to generation 2 with fresh scope secrets. */
async function resetWorld() {
  const w = world();
  const s = server();
  const v1 = w.verify();
  {
    const old = e2eeClient({ manifest });
    w.fill(old.keyring);
    old.unlock({ userId: "ana", org: v1 });
    const c = client(s, [old.plugin]);
    await c.mutation(api.messages.send, { id: "msg_OLD", mailboxId: "mbx_1", folder: "inbox", subject: "before the reset", body: "history" });
    old.lock();
    c.close();
  }
  const root2 = generateSigningKeyPair("classic");
  const gen2: SignedLink[] = [];
  const reset = signLink({
    chain: "org",
    entity: "acme",
    chainGen: 2,
    seq: 1,
    prevHash: null,
    time: 1,
    event: { type: "recovery_reset", orgId: "acme", orgRootKey: pub(root2), creatorUserId: "ana", creatorMasterKey: pub(w.ana.master), replaces: linkRef(w.org.chain[w.org.chain.length - 1]!, "org"), approvers: [] },
    signers: [signer(root2), signer(w.ana.master)],
  });
  gen2.push(reset);
  append(gen2, "org", "acme", memberKey(w.ana), [signer(w.ana.master)]);
  const secrets2 = new Map<string, Uint8Array>();
  const ref2 = (scope: string) => ({ orgId: "acme", chainGen: 2, scope, epoch: 1 });
  for (const scope of ["org:acme", "mailbox:mbx_1"]) {
    const sec = newScopeSecret();
    secrets2.set(scope, sec);
    const publicKey = scopePublicKey(sec, "x25519", ref2(scope));
    append(gen2, "org", "acme", scope === "org:acme" ? { type: "rotate_org_epoch", epoch: 1, publicKey } : { type: "create_scope", scope, epoch: 1, publicKey, corporate: false }, [signer(w.ana.master)]);
  }
  const v2 = verifyOrgSigchain(gen2, { orgId: "acme", pin: v1.pin, acceptReset: { chainGen: 2, rootKeyId: signingKeyId(pub(root2)), verifiedBy: "user-confirmation" }, previous: w.org.chain });
  /** Generation 2's secrets, plus generation 1's when `history` (what `loadHistoricalKeyboxes` adds). */
  const keyring = (history: boolean) => {
    const k = new E2eeKeyring();
    for (const [scope, sec] of secrets2) k.addScope(ref2(scope), sec, "x25519");
    if (history) w.fill(k);
    return k;
  };
  return { w, s, v2, keyring, ref2 };
}

describe("historicalGenerations: read history after an org reset", () => {
  it("off (default): a document of generation 1 does not open under generation 2 (its epoch 1 is another key)", async () => {
    const { s, v2, keyring } = await resetWorld();
    const e2ee = e2eeClient({ manifest, keyring: keyring(true) });
    e2ee.unlock({ userId: "ana", org: v2 });
    const c = client(s, [e2ee.plugin]);
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await until(() => a.last()?.error);
    expect(a.last()!.error).toMatchObject({ code: "E2eeDecryptFailed" });
    c.close();
  });

  it("on: opened with generation 1's key, marked legacy-import (never member); new writes seal under generation 2 only", async () => {
    const { s, v2, keyring, ref2 } = await resetWorld();
    const k = keyring(true);
    const e2ee = e2eeClient({ manifest, keyring: k, historicalGenerations: true });
    e2ee.unlock({ userId: "ana", org: v2 });
    const c = client(s, [e2ee.plugin]);
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await until(() => a.last()?.value?.length === 1);
    const old = a.last()!.value![0]!;
    expect(old.subject).toBe("before the reset");
    expect(e2eeMeta(old)).toMatchObject({ provenance: "legacy-import", verified: false, epoch: 1 });
    // A new message: sealed under generation 2's epoch 1 (generation 1's key cannot open it).
    await c.mutation(api.messages.send, { id: "msg_NEW", mailboxId: "mbx_1", folder: "inbox", subject: "after", body: "now" });
    await until(() => a.last()?.value?.length === 2);
    const stored = s.rows(SHARD, "messages").find((r) => r._id === "msg_NEW") as { _e2ee: E2eeEnvelope };
    const doc = { shard: "org:acme", table: "messages", docId: "msg_NEW" };
    expect((await openEnvelope({ doc, envelope: stored._e2ee, key: k.resolver({ orgId: "acme", chainGen: 2 }) })).fields.subject).toBe("after");
    await expect(openEnvelope({ doc, envelope: stored._e2ee, key: k.resolver({ orgId: "acme", chainGen: 1 }) })).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
    expect(k.sealKey(v2, "mailbox:mbx_1")).toBeDefined();
    expect(ref2("mailbox:mbx_1").chainGen).toBe(2);
    c.close();
  });

  it("on, without generation 1's secrets: the first error stands (nothing opens a forged or foreign document)", async () => {
    const { s, v2, keyring } = await resetWorld();
    const e2ee = e2eeClient({ manifest, keyring: keyring(false), historicalGenerations: true });
    e2ee.unlock({ userId: "ana", org: v2 });
    const c = client(s, [e2ee.plugin]);
    const a = collect<Msg[]>();
    c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, a.cb);
    await until(() => a.last()?.error);
    expect(a.last()!.error).toMatchObject({ code: "E2eeDecryptFailed" });
    c.close();
  });
});
