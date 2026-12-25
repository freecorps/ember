/** The org and the calls of the migrations' tests on workerd (./worker.ts): the admin API `as` a user, as the CLI calls. */
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import { E2eeKeyring, newScopeSecret, scopePublicKey, sealForMembers } from "../../src/keys.ts";
import type { E2eeMigrationStatus, E2eeMigrationTransport } from "../../src/migrations.ts";
import { collectSigchainPages, signLink, verifyOrgSigchain, type SigchainPage, type SigchainPin } from "../../src/sigchain.ts";
import { append, makeOrg, makeUser, memberKey, signer } from "../chains.ts";

export const BASE = "http://localhost";
export const SHARD = "org:acme";
export const shardStub = () => env.SHARD.get(env.SHARD.idFromName(SHARD));

/** An app function through the admin function runner (`POST /api/_ember/run`, tagged JSON), as `who`. */
export async function run(fn: string, args: Record<string, unknown>, who = "ana"): Promise<any> {
  const res = await SELF.fetch(`${BASE}/api/_ember/run`, {
    method: "POST",
    headers: { authorization: "Bearer admin-secret", "content-type": "application/json" },
    body: encodeJson({ fn, args, shard: SHARD, as: { subject: who } }),
  });
  const body = decodeJson(await res.text()) as { ok: boolean; value?: unknown; error?: { code: string; message: string; data?: unknown } };
  if (!body.ok) throw Object.assign(new Error(`${fn}: ${body.error?.code}: ${body.error?.message}`), body.error);
  return body.value;
}
export const transport: E2eeMigrationTransport = { query: (fn, a) => run(fn, a), mutation: (fn, a) => run(fn, a), action: (fn, a) => run(fn, a) };
export const status = (direction: string, table = "notes") => run("mig:status", { table, direction }) as Promise<E2eeMigrationStatus>;
export const sql = <T = Record<string, unknown>>(statement: string, ...params: unknown[]) => runInDurableObject(shardStub(), (_i, state) => state.storage.sql.exec(statement, ...(params as never[])).toArray()) as Promise<T[]>;

/** Waits until `until` holds (the shard's alarm runs the scheduled steps on its own; nudged in case it idles). */
export async function poll(until: () => Promise<boolean>, timeoutMs = 120_000) {
  const end = Date.now() + timeoutMs;
  for (let i = 0; Date.now() < end; i++) {
    if (await until()) return;
    if (i % 20 === 19) await runDurableObjectAlarm(shardStub());
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("the migration did not get there");
}

// ------------------------------------------------------------------------------------------ the org

export const ana = makeUser("ana");
export const bob = makeUser("bob");
export const org = makeOrg("acme", ana);
export const secret = newScopeSecret();
export const ref = { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 1 };
let ready: Promise<void> | undefined;
/** The operator's pin (the chain as set up): the runner refuses an org verified on first contact. */
export let pin: SigchainPin | undefined;
export function setup() {
  return (ready ??= (async () => {
    append(org.chain, "org", "acme", memberKey(ana), [signer(ana.master)]);
    append(org.chain, "org", "acme", memberKey(bob), [signer(ana.master)]);
    append(org.chain, "org", "acme", { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret, "x25519", ref) }, [signer(ana.master)]);
    for (const link of org.chain) await run("chain:appendOrg", { link });
    pin = verifyOrgSigchain(org.chain, { orgId: "acme" }).pin;
    await run("chain:publish", { boxes: await sealForMembers(verifyOrgSigchain(org.chain, { orgId: "acme" }), { scope: "org:acme", epoch: 1, secret }) });
  })());
}
/** The chain as the server serves it, verified against the pin (a signed weakening policy change confirmed). */
export const serverOrg = async () => {
  const links = (await collectSigchainPages("org", (fromSeq) => run("mig:orgLinks", { fromSeq }) as Promise<SigchainPage | null>))!.links;
  const v = verifyOrgSigchain(links, { orgId: "acme", pin: pin! });
  const c = v.policyChange;
  return v.status === "policyChanged" && c ? verifyOrgSigchain(links, { orgId: "acme", pin: pin!, acceptPolicyChange: { chainGen: c.chainGen, seq: c.seq, hash: c.hash } }) : v;
};
/** A signed `set_policy` leaving `notes` in clear (what a `decrypt` needs), at the server's head. */
export const clearNotes = async () => {
  const head = (await serverOrg()).state;
  const event = { type: "set_policy", enabled: true, modules: ["mail"], suite: "classic", verificationMode: "tofu-alert", adminRecovery: false } as never;
  await run("chain:appendOrg", { link: signLink({ chain: "org", entity: "acme", chainGen: head.chainGen, seq: head.seq + 1, prevHash: head.head, time: Date.now(), event, signers: [signer(ana.master)] }) });
};
export const keyring = () => {
  const k = new E2eeKeyring();
  k.addScope(ref, secret, "x25519");
  return k;
};
