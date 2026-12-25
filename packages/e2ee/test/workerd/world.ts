/**
 * An org on the real Worker (Better Auth DO + org Shard DO) for the workerd suites that only need the honest path
 * (files.test.ts, blobs.test.ts): ana (owner) and bob (member) with published user chains, the org chain (org_init, member keys,
 * epoch 1, policy) and the keyboxes of epoch 1. attacks.test.ts keeps its own copy (it also builds eve and the pin).
 */
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import type { WebSocketLike } from "@freecorps/ember-client";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { generateSigningKeyPair } from "../../src/crypto/index.ts";
import { newScopeSecret, scopePublicKey, sealForMembers } from "../../src/keys.ts";
import { verifyOrgSigchain, type SignedLink, type VerifiedOrgChain } from "../../src/sigchain.ts";
import { append, makeUser, memberKey, pub, signer, type TestUser } from "../chains.ts";

export const BASE = "http://localhost:8787";
const authStub = () => env.AUTH.get(env.AUTH.idFromName("auth")) as unknown as { replicaStatus(): Promise<{ journal: number; targets: { pending: number; snapshot: number; dead: number }[] }> };
export const shardStub = (s: string) => env.SHARD.get(env.SHARD.idFromName(s));

async function authCall(path: string, o: { token?: string; body?: unknown } = {}) {
  const res = await SELF.fetch(`${BASE}/api/auth${path}`, {
    method: o.body === undefined ? "GET" : "POST",
    headers: { origin: BASE, ...(o.body !== undefined ? { "content-type": "application/json" } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const json = (await res.json().catch(() => null)) as Record<string, any> | null;
  if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return { json: json!, token: res.headers.get("set-auth-token") };
}

let n = 0;
export type Account = { id: string; email: string; token: string; jwt: () => Promise<string> };
async function signUp(name: string): Promise<Account> {
  const email = `${name}-${Date.now()}-${n++}@example.test`;
  const r = await authCall("/sign-up/email", { body: { email, password: "correct horse battery staple", name } });
  const token = r.token!;
  return { id: r.json.user.id as string, email, token, jwt: async () => (await authCall("/token", { token })).json.token as string };
}

async function join(owner: Account, orgId: string, user: Account, role = "member") {
  await authCall("/organization/invite-member", { token: owner.token, body: { email: user.email, role, organizationId: orgId } });
  await runInDurableObject(authStub() as never, (_i, state: DurableObjectState) => void state.storage.sql.exec(`UPDATE "user" SET emailVerified = 1 WHERE id = ?`, user.id));
  const inv = (await authCall("/organization/list-user-invitations", { token: user.token })).json as unknown as Array<{ id: string; organizationId: string }>;
  await authCall("/organization/accept-invitation", { token: user.token, body: { invitationId: inv.find((i) => i.organizationId === orgId)!.id } });
}

async function settle() {
  // A deadline, not a number of rounds: a loaded CI runner drains the journal slower.
  let last: unknown;
  for (const end = Date.now() + 30_000; Date.now() < end; ) {
    await runDurableObjectAlarm(authStub() as never);
    const s = await authStub().replicaStatus();
    last = s;
    if (s.journal === 0 && s.targets.every((t) => t.pending === 0 && t.snapshot === 0 && t.dead === 0)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`replication did not settle: ${JSON.stringify(last)}`);
}

/** An app function over HTTP (tagged JSON: bytes survive), as `who`. */
export async function call(kind: "query" | "mutation", fn: string, args: Record<string, unknown>, shard: string, who?: Account): Promise<any> {
  const bearer = who ? await who.jwt() : undefined;
  const res = await SELF.fetch(`${BASE}/api/${kind}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(bearer !== undefined ? { authorization: `Bearer ${bearer}` } : {}) },
    body: encodeJson({ fn, args, shard }),
  });
  const body = decodeJson(await res.text()) as { ok: boolean; value?: unknown; error?: { code: string; data?: unknown } };
  if (!body.ok) throw Object.assign(new Error(`${fn}: ${JSON.stringify(body.error)}`), body.error);
  return body.value;
}

/** Runs SQL in a shard's own SQLite. */
export const sql = <T = Record<string, unknown>>(shard: string, statement: string, ...params: unknown[]) =>
  runInDurableObject(shardStub(shard), (_i, state) => state.storage.sql.exec(statement, ...(params as never[])).toArray()) as Promise<T[]>;

/** The Worker's WebSocket upgrade, as an `EmberClient` opens it. */
export class SelfWebSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((ev: any) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: any) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;
  private ws: WebSocket | null = null;
  constructor(url: string) {
    SELF.fetch(url.replace(/^ws/, "http"), { headers: { Upgrade: "websocket" } }).then(
      (res) => {
        const ws = res.webSocket;
        if (!ws || this.readyState !== 0) return this.closed(1006);
        ws.accept();
        this.ws = ws;
        this.readyState = 1;
        ws.addEventListener("message", (e) => this.onmessage?.({ data: e.data }));
        ws.addEventListener("close", (e) => this.closed(e.code));
        this.onopen?.({});
      },
      () => this.closed(1006),
    );
  }
  private closed(code: number): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code });
  }
  send(data: string): void {
    this.ws!.send(data);
  }
  close(code = 1000, reason = ""): void {
    this.readyState = 3;
    try {
      this.ws?.close(code, reason);
    } catch {
      /* already closed */
    }
  }
}

export type World = { orgId: string; shard: string; anaA: Account; bobA: Account; ana: TestUser; bob: TestUser; secret: Uint8Array; verified: (who: Account) => Promise<VerifiedOrgChain> };

export async function world(): Promise<World> {
  const [anaA, bobA] = [await signUp("ana"), await signUp("bob")];
  const org = (await authCall("/organization/create", { token: anaA.token, body: { name: "Acme", slug: `acme-${Date.now()}-${n++}` } })).json as { id: string };
  await join(anaA, org.id, bobA);
  await settle();
  const shard = `org:${org.id}`;
  const ana = makeUser(anaA.id);
  const bob = makeUser(bobA.id);
  for (const [u, a] of [[ana, anaA], [bob, bobA]] as const) for (const l of u.chain) await call("mutation", "chain:appendUser", { link: l }, "global:main", a);
  const root = generateSigningKeyPair("classic");
  const orgChain: SignedLink[] = [];
  append(orgChain, "org", org.id, { type: "org_init", orgId: org.id, orgRootKey: pub(root), creatorUserId: ana.id, creatorMasterKey: pub(ana.master) }, [signer(root), signer(ana.master)]);
  append(orgChain, "org", org.id, memberKey(ana), [signer(ana.master)]);
  append(orgChain, "org", org.id, memberKey(bob), [signer(ana.master)]);
  const secret = newScopeSecret();
  append(orgChain, "org", org.id, { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret, "x25519", { orgId: org.id, chainGen: 1, scope: `org:${org.id}`, epoch: 1 }) }, [signer(ana.master)]);
  append(orgChain, "org", org.id, { type: "set_policy", enabled: true, modules: "all", suite: "classic", verificationMode: "tofu-alert", adminRecovery: false }, [signer(ana.master)]);
  for (const l of orgChain) await call("mutation", "chain:appendOrg", { link: l }, shard, anaA);
  const verified = async (who: Account) => {
    const served = (await call("query", "chain:orgLinks", {}, shard, who)) as { links: SignedLink[] };
    return verifyOrgSigchain(served.links, { orgId: org.id, creatorMasterKey: pub(ana.master) });
  };
  await call("mutation", "keys:publish", { boxes: await sealForMembers(await verified(anaA), { scope: `org:${org.id}`, epoch: 1, secret }) }, shard, anaA);
  return { orgId: org.id, shard, anaA, bobA, ana, bob, secret, verified };
}
