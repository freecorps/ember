// Crypto micro-benchmark (docs/design/e2ee.md §12.2 item 2; not run in CI). Node/V8 and Bun, the same file:
//
//   node --conditions=@freecorps/ember-source --experimental-transform-types --no-warnings packages/e2ee/bench/crypto.ts
//   bun --conditions=@freecorps/ember-source packages/e2ee/bench/crypto.ts
//
// What it measures, with the library's own entry points (no shortcut around their checks):
//   1. the full envelope (`sealEnvelope` / `openEnvelope`, scope-aes-gcm: fresh DEK, AAD, key commitment, DEK wrap)
//      at 256 B, 4 KiB, 64 KiB and 1 MiB of payload, and an EMBERF2 file in 1 MiB chunks (MB/s);
//   2. HPKE-X25519 vs X-Wing (X25519 + ML-KEM-768): a 32-byte DEK sealed / opened, and the zero-access envelope
//      (`sealToPublicKey` + `openEnvelope`), with the bytes each adds;
//   3. Ed25519 vs Ed25519 + ML-DSA-65: sign / verify, and an org sigchain of 10 and 100 links verified;
//   4. scrypt at the default unlock parameters (N = 2^17, r = 8, p = 1) and the blind index HMAC;
//   5. Key Transparency: inclusion and consistency proofs at 1k, 10k and 100k leaves (bench/kt.ts's table).
// The dev laptop is modest: run it under the heavy lock (AGENTS.md). Env: `KT=0` skips section 5.
import { openEnvelope, sealEnvelope } from "../src/envelope-crypto.ts";
import { sealToPublicKey } from "../src/seal.ts";
import { blindIndex, deriveScryptKey, generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC, HPKE_PQ_HYBRID, hpkeOpen, hpkeSeal, newScryptParams, randomBytes, sign, verify, type SignatureSuite } from "../src/crypto/index.ts";
import { fileRef, openFileBytes, sealFileBytes } from "../src/files.ts";
import { nextPosition, linkRef, signLink, verifyOrgSigchain, type LinkSigner, type OrgEvent, type SignedLink } from "../src/sigchain.ts";
import { ktTable } from "./kt.ts";

const runtime = typeof (globalThis as { Bun?: { version: string } }).Bun !== "undefined" ? `Bun ${(globalThis as unknown as { Bun: { version: string } }).Bun.version}` : `Node ${process.version}`;
const KiB = 1024;
const MiB = 1024 * KiB;

/** Runs `fn` until `ms` passed (at least `min` times, after `warm` warm-up calls): median and p99 in µs. */
async function bench(fn: () => unknown, o: { ms?: number; min?: number; warm?: number } = {}): Promise<{ n: number; p50: number; p99: number; mean: number }> {
  for (let i = 0; i < (o.warm ?? 3); i++) await fn();
  const xs: number[] = [];
  const end = performance.now() + (o.ms ?? 400);
  while (xs.length < (o.min ?? 5) || performance.now() < end) {
    const t = performance.now();
    await fn();
    xs.push((performance.now() - t) * 1000);
  }
  xs.sort((a, b) => a - b);
  return { n: xs.length, p50: xs[Math.floor(xs.length / 2)]!, p99: xs[Math.min(xs.length - 1, Math.floor(xs.length * 0.99))]!, mean: xs.reduce((a, x) => a + x, 0) / xs.length };
}
const us = (x: number) => (x >= 1000 ? `${(x / 1000).toFixed(2)} ms` : `${x.toFixed(1)} µs`);
const mbs = (bytes: number, micros: number) => `${(bytes / MiB / (micros / 1e6)).toFixed(0)} MB/s`;
const out: string[] = [];
const say = (s = "") => {
  out.push(s);
  console.log(s);
};

say(`# @freecorps/ember-e2ee crypto micro-benchmark (${runtime}, ${process.platform}/${process.arch})`);

// ------------------------------------------------------------------------------------------------ 1. envelopes

{
  const scopeKey = randomBytes(32);
  const key = { wkm: "scope-aes-gcm", scopeKey } as const;
  const doc = { shard: "org:acme", table: "docs", docId: "docs_01JD3Q8W5V6X7Y8Z9A0B1C2D3E" };
  say("\n## 1. Envelope (scope-aes-gcm: DEK + AAD + kc + wrap), full seal / open\n");
  say("| payload | envelope overhead | seal p50 (p99) | open p50 (p99) | seal MB/s | open MB/s |");
  say("|---:|---:|---:|---:|---:|---:|");
  for (const size of [256, 4 * KiB, 64 * KiB, MiB]) {
    const fields = { body: "x".repeat(size) };
    const sealed = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key, fields });
    const overhead = sealed.wk.length + sealed.iv.length + sealed.kc.length + (sealed.ct.length - size);
    const s = await bench(() => sealEnvelope({ doc, scope: "org:acme", epoch: 1, key, fields }), { ms: size >= MiB ? 1500 : 400 });
    const o = await bench(() => openEnvelope({ doc, envelope: sealed, key }), { ms: size >= MiB ? 1500 : 400 });
    say(`| ${size >= MiB ? `${size / MiB} MiB` : size >= KiB ? `${size / KiB} KiB` : `${size} B`} | ${overhead} B | ${us(s.p50)} (${us(s.p99)}) | ${us(o.p50)} (${us(o.p99)}) | ${mbs(size, s.p50)} | ${mbs(size, o.p50)} |`);
  }
  // Files: EMBERF2, 1 MiB chunks (one AES-GCM per chunk, the header and the object's SHA-256).
  const bytes = randomBytes(16 * MiB);
  const s = await bench(() => sealFileBytes(bytes), { ms: 2500, min: 3, warm: 1 });
  const sealedFile = await sealFileBytes(bytes);
  const ref = fileRef(sealedFile.file, { storageId: "_storage_01HZY3Q8W5V6X7Y8Z9A0B1C2DA", sha256: sealedFile.sha256 });
  const o = await bench(() => openFileBytes(sealedFile.sealed, ref), { ms: 2500, min: 3, warm: 1 });
  say(`\nFile EMBERF2, 16 MiB in 1 MiB chunks: seal ${us(s.p50)} (${mbs(16 * MiB, s.p50)}), open + SHA-256 ${us(o.p50)} (${mbs(16 * MiB, o.p50)}); +${sealedFile.sealed.length - bytes.length} B (68-byte header + 16 B per chunk)`);
}

// ------------------------------------------------------------------------------------------------ 2. KEM / key wrapping

{
  say("\n## 2. KEM / key wrapping: HPKE-X25519 vs X-Wing (X25519 + ML-KEM-768)\n");
  say("| suite | keygen p50 | seal 32 B p50 (p99) | open p50 (p99) | bytes added (enc + tag) | public key | zero-access envelope seal / open p50 | `wk` |");
  say("|---|---:|---:|---:|---:|---:|---:|---:|");
  const dek = randomBytes(32);
  for (const [name, suite, wkm] of [["HPKE-X25519 (classic)", HPKE_CLASSIC, "hpke-x25519"], ["X-Wing (pq-hybrid)", HPKE_PQ_HYBRID, "hpke-x25519-mlkem768"]] as const) {
    const kp = generateHpkeKeyPair(suite);
    const kg = await bench(() => generateHpkeKeyPair(suite));
    const sealed = await hpkeSeal(suite, kp.publicKey, dek, { info: new Uint8Array(8), aad: new Uint8Array(16) });
    const s = await bench(() => hpkeSeal(suite, kp.publicKey, dek, { info: new Uint8Array(8), aad: new Uint8Array(16) }));
    const o = await bench(() => hpkeOpen(suite, kp.secretKey, sealed.enc, sealed.ct, { info: new Uint8Array(8), aad: new Uint8Array(16) }));
    const doc = { shard: "org:acme", table: "inbound", docId: "inb_01JD3Q8W5V6X7Y8Z9A0B1C2D3E" };
    const fields = { body: "x".repeat(1024) };
    const env = await sealToPublicKey({ doc, scope: "org:acme", epoch: 1, wkm, publicKey: kp.publicKey, fields });
    const zs = await bench(() => sealToPublicKey({ doc, scope: "org:acme", epoch: 1, wkm, publicKey: kp.publicKey, fields }));
    const zo = await bench(() => openEnvelope({ doc, envelope: env, key: { wkm, secretKey: kp.secretKey }, expect: { wkm } }));
    say(`| ${name} | ${us(kg.p50)} | ${us(s.p50)} (${us(s.p99)}) | ${us(o.p50)} (${us(o.p99)}) | ${sealed.enc.length + sealed.ct.length - dek.length} B | ${kp.publicKey.length} B | ${us(zs.p50)} / ${us(zo.p50)} | ${env.wk.length} B |`);
  }
  say("\nThe common path (`scope-aes-gcm`, section 1) uses neither: the DEK is wrapped under the Scope Key (80 B, same in both suites). HPKE runs for keyboxes, grants and zero-access writes only.");
}

// ------------------------------------------------------------------------------------------------ 3. signatures and sigchains

/** An org chain of `n` links: org_init, the creator's member key, epoch 1, then members added by the admin. */
function orgChain(n: number, suite: SignatureSuite): SignedLink[] {
  const kem = suite === "pq-hybrid" ? HPKE_PQ_HYBRID : HPKE_CLASSIC;
  const kemName = suite === "pq-hybrid" ? "x-wing" : "x25519";
  const root = generateSigningKeyPair(suite);
  const admin = generateSigningKeyPair(suite);
  const s = (k: { secretKey: Uint8Array }): LinkSigner => ({ suite, secretKey: k.secretKey });
  const links: SignedLink[] = [];
  const add = (event: OrgEvent, signers: LinkSigner[]) => {
    const at = nextPosition(links.length ? linkRef(links.at(-1)!, "org") : null);
    links.push(signLink({ chain: "org", entity: "acme", chainGen: at.chainGen, seq: at.seq, prevHash: at.prevHash, time: 1_700_000_000_000 + links.length, event, signers }));
  };
  const member = (userId: string, master: { publicKey: Uint8Array }): OrgEvent => ({ type: "add_member_key", userId, userKey: { kem: kemName, publicKey: generateHpkeKeyPair(kem).publicKey }, keyVersion: 1, masterKey: { suite, publicKey: master.publicKey } });
  add({ type: "org_init", orgId: "acme", orgRootKey: { suite, publicKey: root.publicKey }, creatorUserId: "ana", creatorMasterKey: { suite, publicKey: admin.publicKey } }, [s(root), s(admin)]);
  add(member("ana", admin), [s(admin)]);
  add({ type: "rotate_org_epoch", epoch: 1, publicKey: { kem: kemName, publicKey: generateHpkeKeyPair(kem).publicKey } }, [s(admin)]);
  for (let i = links.length; i < n; i++) add(member(`user${i}`, generateSigningKeyPair(suite)), [s(admin)]);
  return links;
}

{
  say("\n## 3. Signatures: Ed25519 vs Ed25519 + ML-DSA-65 (both verified)\n");
  say("| suite | keygen p50 | sign p50 (p99) | verify p50 (p99) | signature | public key | org sigchain verify, 10 links | 100 links |");
  say("|---|---:|---:|---:|---:|---:|---:|---:|");
  const msg = randomBytes(200);
  for (const suite of ["classic", "pq-hybrid"] as const) {
    const kp = generateSigningKeyPair(suite);
    const kg = await bench(() => generateSigningKeyPair(suite));
    const sig = sign(suite, kp.secretKey, "ember-bench", msg);
    const s = await bench(() => sign(suite, kp.secretKey, "ember-bench", msg));
    const v = await bench(() => verify(suite, kp.publicKey, "ember-bench", msg, sig));
    const c10 = orgChain(10, suite);
    const c100 = orgChain(100, suite);
    const v10 = await bench(() => verifyOrgSigchain(c10, { orgId: "acme" }), { min: 5 });
    const v100 = await bench(() => verifyOrgSigchain(c100, { orgId: "acme" }), { min: 3, ms: 1500, warm: 1 });
    say(`| ${suite === "classic" ? "Ed25519 (classic)" : "Ed25519 + ML-DSA-65 (pq-hybrid)"} | ${us(kg.p50)} | ${us(s.p50)} (${us(s.p99)}) | ${us(v.p50)} (${us(v.p99)}) | ${sig.length} B | ${kp.publicKey.length} B | ${us(v10.p50)} | ${us(v100.p50)} |`);
  }
}

// ------------------------------------------------------------------------------------------------ 4. scrypt and blind indexes

{
  say("\n## 4. KDF and blind index\n");
  const params = newScryptParams();
  const sc = await bench(() => deriveScryptKey("correct horse battery staple", params), { ms: 3000, min: 3, warm: 1 });
  const floor = newScryptParams({ N: 2 ** 16 });
  const sf = await bench(() => deriveScryptKey("correct horse battery staple", floor), { ms: 2000, min: 3, warm: 1 });
  const scopeKey = randomBytes(32);
  const bi = await bench(() => blindIndex(scopeKey, "contacts", "email", "ana@example.com", "email"));
  const bx = await bench(() => blindIndex(scopeKey, "contacts", "email", "ana@example.com", "exact"));
  say("| operation | p50 (p99) |");
  say("|---|---:|");
  say(`| scrypt unlock, default N = 2^17, r = 8, p = 1 (128 MiB) | ${us(sc.p50)} (${us(sc.p99)}) |`);
  say(`| scrypt at the floor, N = 2^16 (64 MiB) | ${us(sf.p50)} (${us(sf.p99)}) |`);
  say(`| blindIndex (HKDF key + HMAC-SHA256), \`exact\` | ${us(bx.p50)} (${us(bx.p99)}) |`);
  say(`| blindIndex, \`email\` normalization | ${us(bi.p50)} (${us(bi.p99)}) |`);
}

// ------------------------------------------------------------------------------------------------ 5. Key Transparency

if (process.env.KT !== "0") {
  say("\n## 5. Key Transparency (bench/kt.ts)\n");
  for (const r of ktTable([1000, 10000, 100000])) say(r);
}
