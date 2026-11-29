/**
 * Device pairing by QR and SAS (docs/design/e2ee.md §6.1.4, PR 4), in Node and workerd.
 * - The honest path runs over the real client (`EmberClient` channels) and `FakeEmberServer({ ephemeral })` with the
 *   app's `pairingChannel()` rules: the new device gets the Master Key, the unlocked one appends the co-signed
 *   `add_device`, nothing secret crosses the relay in clear.
 * - The attacks run over a hub the test routes (the relay is the attacker): a server substituting its own keys
 *   (caught by the QR commitment and the key confirmation), a MITM who also saw the QR (two different SAS), replays,
 *   expiry, the attempt limit, a Master Key that is not the user's.
 */
import { EmberClient } from "@freecorps/ember-client";
import { FakeEmberServer } from "@freecorps/ember-client/testing";
import { checkChannelValue, type Identity } from "@freecorps/ember-server";
import { bytesToBase64 } from "@freecorps/ember-values";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeLabeled, encodeLabeled, SUITES, type Kind } from "../src/codec.ts";
import { utf8 } from "../src/crypto/bytes.ts";
import { concat, generateHpkeKeyPair, hex, hkdfExpand, hkdfExtract, randomBytes, setupBaseS, sha256 } from "../src/crypto/index.ts";
import { setupEncryptedAccount } from "../src/custody/index.ts";
import { base64url, fromBase64url } from "../src/grants.ts";
import { hpkeSuiteOf, kemForSuite } from "../src/keys.ts";
import { joinPairing, PAIRING_CHANNEL_PREFIX, pairingChannel, startPairing, type PairingChannelLike, type PairingSession, type PairingTransport } from "../src/pairing.ts";
import { linkRef, verifyUserSigchain, type SignedLink } from "../src/sigchain.ts";
import { errorOf } from "./custody-helpers.ts";

const open: Array<{ close(): void }> = [];
afterEach(() => {
  for (const x of open.splice(0)) x.close();
});
/** Registers a session so `afterEach` cancels it even when an assertion fails first (no timer outlives the test). */
function track<S extends PairingSession<unknown>>(s: S): S {
  open.push({ close: () => s.cancel() });
  return s;
}

const verify = (links: SignedLink[], userId = "ana") => verifyUserSigchain(links, { userId, verificationMode: "tofu-alert" });

/** The user's account and chain, as the directory serves it (`chain` grows when a link is appended). */
async function user(suite: "classic" | "pq-hybrid" = "classic", userId = "ana") {
  const a = await setupEncryptedAccount({ userId, suite, now: 1 });
  const chain = [...a.links];
  const append = async (link: SignedLink) => {
    verify([...chain, link], userId); // the directory would refuse anything that does not extend the chain
    chain.push(link);
    return linkRef(link, "user");
  };
  return { a, chain, append, state: () => verify(chain, userId).state };
}

// ------------------------------------------------------------------------------------------ real client

function fakeServer() {
  const def = pairingChannel();
  return new FakeEmberServer({
    ephemeral: {
      authorize: (identity, name) => name.startsWith(PAIRING_CHANNEL_PREFIX) && def.authorize(identity as Identity | null, { name, param: name.slice(PAIRING_CHANNEL_PREFIX.length), shard: "global:main" }),
      payload: (data) => (checkChannelValue(def, "payload", data) ? "invalid_payload" : undefined),
    },
  });
}

function client(server: FakeEmberServer, subject: string) {
  const c = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: "global:main", backoff: { initialMs: 5, maxMs: 10 }, auth: () => `user:${subject}` });
  open.push(c);
  return c;
}

const frames = (server: FakeEmberServer) => JSON.stringify(server.history.flatMap((ws) => ws.sent).filter((m) => typeof m === "object" && m.t === "pub"));

describe("pairing over the ephemeral channel (EmberClient + FakeEmberServer)", () => {
  it.each(["classic", "pq-hybrid"] as const)("%s: same SAS on both screens, the Master Key arrives, add_device co-signed and appended; nothing secret on the wire", async (suite) => {
    const u = await user(suite);
    const server = fakeServer();
    const n = track(startPairing({ transport: client(server, "ana"), userId: "ana", suite, device: { name: "New phone" }, verifiedUser: u.state }));
    const e = track(joinPairing({ transport: client(server, "ana"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 20 }));
    const [sn, se] = await Promise.all([n.sas, e.sas]);
    expect(sn).toEqual(se);
    expect(sn.digits).toMatch(/^[0-9]{6}$/);
    expect(sn.emoji).toHaveLength(6);
    n.confirm(true);
    e.confirm(true);
    const [got, added] = await Promise.all([n.result, e.result]);
    expect(got.umk).toEqual(u.a.umk);
    expect(added.deviceId).toBe(got.device.deviceId);
    expect(added.deviceName).toBe("New phone");
    const after = verify(u.chain).state;
    const dev = after.devices.get(got.device.deviceId)!;
    expect(dev.revoked).toBe(false);
    expect(dev.signingKey.publicKey).toEqual(got.device.signing.publicKey);
    expect(dev.encKey?.publicKey).toEqual(got.device.enc.publicKey);
    expect(got.head).toEqual(linkRef(added.link, "user"));
    expect(n.state()).toBe("done");
    // What crossed the relay: never the Master Key, the device's secrets nor the QR secret.
    const wire = frames(server);
    const qrSecret = n.qr.split(":")[5]!;
    for (const s of [hex(u.a.umk), base64url(u.a.umk), bytesToBase64(u.a.umk), base64url(got.device.signing.secretKey), qrSecret]) expect(wire.includes(s)).toBe(false);
    if (suite === "pq-hybrid") expect(wire).toContain('"n":2'); // the hello is fragmented under the 4096-char payload cap
  });

  it("one user says the codes differ: both sides stop with `sas`, and the Master Key never left", async () => {
    const u = await user();
    const server = fakeServer();
    const n = track(startPairing({ transport: client(server, "ana"), userId: "ana", suite: "classic", verifiedUser: u.state }));
    const e = track(joinPairing({ transport: client(server, "ana"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 20 }));
    await Promise.all([n.sas, e.sas]);
    e.confirm(true);
    n.confirm(false);
    expect(await errorOf(n.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "sas" } });
    expect(await errorOf(e.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "sas" } });
    expect(frames(server)).not.toContain('"k":"xfer"');
    expect(u.chain).toHaveLength(2);
  });

  it("another user cannot join the session's channel (pairingChannel's authorize)", async () => {
    const u = await user();
    const server = fakeServer();
    const n = track(startPairing({ transport: client(server, "ana"), userId: "ana", suite: "classic", verifiedUser: u.state, ttlMs: 300 }));
    const mallory = client(server, "mallory");
    const ch = mallory.channel(`${PAIRING_CHANNEL_PREFIX}ana:${n.qr.split(":")[2]}`, {});
    await vi.waitFor(() => expect(ch.status()).toBe("refused"), { timeout: 2000, interval: 5 });
    expect(await errorOf(n.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "expired" } });
  });
});

// ----------------------------------------------------------------------------------- the attacker's hub

type Frame = { p: 1; s: string; k: string; i: number; n: number; d: string; to?: string };
type Ep = { id: string; user: string; listeners: Set<(m: { data: unknown; from: string; user: string | null }) => void>; ch: PairingChannelLike };

/** Channels whose relay the test controls: `route(from, to, frame)` returns the frame to deliver (or null to drop). */
class Hub {
  readonly eps: Ep[] = [];
  readonly log: { from: string; frame: Frame }[] = [];
  route: (from: Ep, to: Ep, f: Frame) => Frame | null = (_a, _b, f) => f;
  endpoint(user: string, id = `m${this.eps.length + 1}`): PairingTransport & { ep: () => Ep } {
    let ep: Ep | undefined;
    const hub = this;
    return {
      ep: () => ep!,
      channel(): PairingChannelLike {
        const listeners = new Set<(m: { data: unknown; from: string; user: string | null }) => void>();
        const ch: PairingChannelLike = {
          publish(data) {
            hub.log.push({ from: id, frame: data as Frame });
            for (const to of hub.eps) {
              if (to === ep) continue;
              const f = hub.route(ep!, to, data as Frame);
              if (f) setTimeout(() => to.listeners.forEach((l) => l({ data: f, from: id, user })), 0);
            }
            return true;
          },
          subscribe: (l) => (listeners.add(l), () => listeners.delete(l)),
          onChange: () => () => {},
          status: () => "joined",
          self: () => id,
          leave: () => {
            const at = hub.eps.indexOf(ep!);
            if (at >= 0) hub.eps.splice(at, 1);
          },
        };
        ep = { id, user, listeners, ch };
        hub.eps.push(ep);
        return ch;
      },
    };
  }
  /** Sends raw frames as `from` (the attacker's own socket). */
  inject(from: string, user: string, f: Frame, to?: Ep) {
    for (const ep of to ? [to] : this.eps) if (ep.id !== from) setTimeout(() => ep.listeners.forEach((l) => l({ data: f, from, user })), 0);
  }
}

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));


/** The wire format, as an attacker who read the source writes it (`src/pairing.ts`). */
const PL = (s: string) => `ember-e2ee:v1:pair:${s}`;
const HELLO: Kind = {
  struct: [
    ["userId", "id"],
    ["pid", "str"],
    ["suite", { enum: SUITES }],
    ["expiresAt", "u64"],
    ["kemPublicKey", "bytes"],
    ["rCommit", "hash"],
    ["device", { struct: [["deviceId", "id"], ["name", { opt: "str" }], ["signingKey", "sigKey"], ["encKey", "kemKey"]] }],
  ],
};
const KEM: Kind = { struct: [["pid", "str"], ["enc", "bytes"]] };
/** The pre-release `kem`, with the free 32-byte nonce the grinding attack varied. */
const KEM_WITH_NONCE: Kind = { struct: [["pid", "str"], ["enc", "bytes"], ["nonce", "hash"]] };
const QRK: Kind = { struct: [["userId", "id"], ["pid", "str"], ["suite", { enum: SUITES }], ["expiresAt", "u64"], ["commit", "hash"]] };
const TRANSCRIPT: Kind = { struct: [["qr", QRK], ["hello", "bytes"], ["kem", "bytes"], ["r", "hash"]] };
const REVEAL: Kind = { struct: [["pid", "str"], ["r", "hash"]] };
const frameOf = (pid: string, k: string, bytes: Uint8Array): Frame => ({ p: 1, s: pid, k, i: 0, n: 1, d: base64url(bytes) });
const bytesOf = (f: Frame) => fromBase64url(f.d);
const digitsOf = (b: Uint8Array) => String((((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0) % 1_000_000).padStart(6, "0");
const qrParts = (qr: string) => {
  const [, , pid, exp, , secret, commit] = qr.split(":");
  return { pid: pid!, expiresAt: Number(exp), qrSecret: fromBase64url(secret!), commit: fromBase64url(commit!) };
};

describe("pairing attacks (the relay is the attacker)", () => {
  it("a server that swaps in its own hello is refused by the QR commitment (no SAS), and stops after the attempt limit", async () => {
    const u = await user();
    const hub = new Hub();
    const n = track(startPairing({ transport: hub.endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state }));
    // The relay never delivers N's hello; it gives E hellos of its own (here: N's with one byte changed).
    hub.route = (_from, _to, f) => (f.k === "hello" ? null : f);
    const e = track(joinPairing({ transport: hub.endpoint("ana"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10, maxAttempts: 3 }));
    await settle();
    const real = hub.log.find((x) => x.frame.k === "hello")!.frame;
    const forged = { ...real, d: real.d.slice(0, 40) + (real.d[40] === "A" ? "B" : "A") + real.d.slice(41) };
    for (let i = 0; i < 3; i++) hub.inject("relay", "ana", forged, hub.eps.find((x) => x.id === "m2"));
    expect(await errorOf(e.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "attempts" } });
    expect(await errorOf(e.sas)).toMatchObject({ code: "E2eePairingFailed" });
    expect(hub.log.some((x) => x.frame.k === "kem")).toBe(false);
  });

  it("a server that swaps in its own KEM message: N's SAS differs from E's", async () => {
    const u = await user();
    const hub = new Hub();
    const n = track(startPairing({ transport: hub.endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state, maxAttempts: 5 }));
    // The relay drops E's kem and gives N one of its own, made from N's hello but without the QR secret.
    let eKem: Frame | null = null;
    hub.route = (_from, _to, f) => (f.k === "kem" ? ((eKem = f), null) : f);
    const e = track(joinPairing({ transport: hub.endpoint("ana"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10 }));
    await vi.waitFor(() => expect(eKem).not.toBeNull(), { timeout: 2000, interval: 5 });
    // The relay's own kem for N's hello: it knows N's public key (from the hello) but not the QR secret.
    const other = track(startPairing({ transport: new Hub().endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state }));
    const qrNoSecret = n.qr.split(":");
    qrNoSecret[5] = other.qr.split(":")[5]!; // a QR secret the relay made up
    const relayHub = new Hub();
    const relayE = track(joinPairing({ transport: relayHub.endpoint("ana"), userId: "ana", qr: qrNoSecret.join(":"), umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10 }));
    // Feed the relay's E the real hello, and N the relay's kem.
    for (const h of hub.log.filter((x) => x.frame.k === "hello")) relayHub.inject("n", "ana", h.frame);
    await vi.waitFor(() => expect(relayHub.log.some((x) => x.frame.k === "kem")).toBe(true), { timeout: 2000, interval: 5 });
    const relayKem = relayHub.log.find((x) => x.frame.k === "kem")!.frame;
    hub.route = (_f, _t, f) => (f.k === "kem" ? null : f);
    hub.inject("relay", "ana", relayKem, hub.eps.find((x) => x.id === "m1"));
    const sn = await n.sas;
    const se = await e.sas; // N's reveal reaches E: E's code comes from its own kem
    expect(sn).not.toEqual(se);
    for (const r of hub.log.filter((x) => x.frame.k === "reveal")) relayHub.inject("n", "ana", r.frame);
    expect(await relayE.sas).not.toEqual(se);
  });

  it("S1: a relay that also saw the QR cannot grind the SAS (commit-then-reveal: one try per session)", async () => {
    const u = await user();
    const hub = new Hub();
    // The relay holds E's kem and N's reveal; everything else passes.
    let eKem: Frame | null = null;
    let reveal: Frame | null = null;
    hub.route = (_from, _to, f) => (f.k === "kem" ? ((eKem = f), null) : f.k === "reveal" ? ((reveal = f), null) : f);
    const n = track(startPairing({ transport: hub.endpoint("ana", "N"), userId: "ana", suite: "classic", verifiedUser: u.state, maxAttempts: 50 }));
    const e = track(joinPairing({ transport: hub.endpoint("ana", "E"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10, maxAttempts: 50 }));
    await vi.waitFor(() => expect(eKem).not.toBeNull(), { timeout: 2000, interval: 5 });
    const nEp = hub.eps.find((x) => x.id === "N")!;
    const eEp = hub.eps.find((x) => x.id === "E")!;
    // E has sent its kem but shows no code yet: there is nothing to read off its screen before the attacker commits.
    let eShown = false;
    void e.sas.then(() => (eShown = true), () => undefined);
    await settle();
    expect(eShown).toBe(false);

    // What the attacker knows: the QR (a photo) and N's hello (relayed).
    const q = qrParts(n.qr);
    const helloBytes = bytesOf(hub.log.find((x) => x.from === "N" && x.frame.k === "hello")!.frame);
    expect(sha256(helloBytes)).toEqual(q.commit);
    const h = decodeLabeled(PL("hello"), HELLO, helloBytes) as { kemPublicKey: Uint8Array };
    const encapsulate = () => {
      const { enc, context } = setupBaseS(hpkeSuiteOf(kemForSuite("classic")), h.kemPublicKey, { info: sha256(concat(utf8(PL("hello-info")), Uint8Array.of(0), helloBytes)) });
      const exported = context.export(utf8(PL("secret")), 32);
      context.destroy();
      return { enc, exported };
    };

    // The pre-release grinding knob is gone: a kem with a free nonce does not even parse, so it binds nothing.
    const one = encapsulate();
    for (let i = 0; i < 5; i++) {
      const nonce = randomBytes(32);
      hub.inject("relay", "ana", frameOf(q.pid, "kem", encodeLabeled(PL("kem"), KEM_WITH_NONCE, { pid: q.pid, enc: one.enc, nonce })), nEp);
    }
    await settle();
    expect(n.state()).toBe("waiting");
    expect(reveal).toBeNull();

    // So the attacker commits to ONE kem of its own; only then does N reveal r_N.
    const kemMsg = encodeLabeled(PL("kem"), KEM, { pid: q.pid, enc: one.enc });
    hub.inject("relay", "ana", frameOf(q.pid, "kem", kemMsg), nEp);
    const sn = await n.sas;
    await vi.waitFor(() => expect(reveal).not.toBeNull(), { timeout: 2000, interval: 5 });
    const r = (decodeLabeled(PL("reveal"), REVEAL, bytesOf(reveal!)) as { r: Uint8Array }).r;
    // The attacker now knows N's whole key schedule (it is N's peer)...
    const t = sha256(encodeLabeled(PL("transcript"), TRANSCRIPT, { qr: { userId: "ana", pid: q.pid, suite: "classic", expiresAt: q.expiresAt, commit: q.commit }, hello: helloBytes, kem: kemMsg, r }));
    const prk = hkdfExtract(q.qrSecret, one.exported);
    expect(digitsOf(hkdfExpand(prk, concat(utf8(PL("sas")), Uint8Array.of(0), t), 10))).toBe(sn.digits);
    // ...but cannot move it any more: N ignores a second kem from its peer, and tells any other socket the QR is used.
    for (let i = 0; i < 5; i++) hub.inject("relay", "ana", frameOf(q.pid, "kem", encodeLabeled(PL("kem"), KEM, { pid: q.pid, enc: encapsulate().enc })), nEp);
    await settle();
    expect(n.state()).toBe("comparing");
    expect(await n.sas).toBe(sn);
    // Nor E's: a reveal that does not open the hello's commitment is refused, and E's code is fixed by its own kem and
    // the committed r_N (the attacker may only forward it).
    hub.inject("N", "ana", frameOf(q.pid, "reveal", encodeLabeled(PL("reveal"), REVEAL, { pid: q.pid, r: randomBytes(32) })), eEp);
    await settle();
    expect(eShown).toBe(false);
    hub.inject("N", "ana", reveal!, eEp);
    const se = await e.sas;
    // One try at 10⁻⁶ for the digits (and 2⁻³⁶ for the emoji): both differ, except with negligible probability.
    expect(sn).not.toEqual(se);
    // The users see two codes and stop: the session is spent.
    hub.route = (_f, _t, f) => f;
    n.confirm(false);
    expect(await errorOf(n.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "sas" } });
    expect(hub.log.some((x) => x.frame.k === "xfer")).toBe(false);
  });

  it("a MITM who also saw the QR: two different SAS; if N's user confirms anyway, a foreign Master Key is refused (identity)", async () => {
    const u = await user();
    const attacker = await user("classic", "ana"); // the attacker's own "ana" identity (a chain the server could forge)
    const hub = new Hub();
    const n = track(startPairing({ transport: hub.endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state }));
    // Partition: N talks only to the attacker's E' (m2); the real E (m3) only gets N's hello and reveal, relayed.
    const aT = hub.endpoint("ana");
    const eT = hub.endpoint("ana");
    hub.route = (from, to, f) => {
      const ids = [from.id, to.id].sort().join("-");
      if (ids === "m1-m2") return f; // N <-> attacker
      if (from.id === "m1" && to.id === "m3" && (f.k === "hello" || f.k === "reveal")) return f; // relayed to the real E
      return null;
    };
    const ePrime = track(joinPairing({ transport: aT, userId: "ana", qr: n.qr, umk: attacker.a.umk, state: attacker.state(), append: attacker.append, askIntervalMs: 10 }));
    const e = track(joinPairing({ transport: eT, userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10 }));
    const [sn, sPrime, se] = await Promise.all([n.sas, ePrime.sas, e.sas]);
    expect(sn).toEqual(sPrime); // N and the attacker share keys...
    expect(sn).not.toEqual(se); // ...but N's screen and the real E's differ: the users see it.
    // N's user confirms anyway; the attacker's E' confirms and sends its Master Key: not the user's chain's.
    n.confirm(true);
    ePrime.confirm(true);
    expect(await errorOf(n.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "identity" } });
  });

  it("noise is not an attack: frames from another socket of the user, a repeated kem from the peer, a repeated co-signature", async () => {
    const u = await user();
    const hub = new Hub();
    let appends = 0;
    const append = async (link: SignedLink) => (appends++, u.append(link));
    let cosigs = 0;
    hub.route = (_from, to, f) => {
      // The relay delivers every co-signature frame twice, the second right behind the first.
      if (f.k === "cosig" && to.id === "E" && cosigs++ === 0) setTimeout(() => hub.inject("N", "ana", f, to), 0);
      return f;
    };
    const n = track(startPairing({ transport: hub.endpoint("ana", "N"), userId: "ana", suite: "classic", verifiedUser: u.state, maxAttempts: 2 }));
    const e = track(joinPairing({ transport: hub.endpoint("ana", "E"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append, askIntervalMs: 10, maxAttempts: 2 }));
    await Promise.all([n.sas, e.sas]);
    const pid = qrParts(n.qr).pid;
    const nEp = hub.eps.find((x) => x.id === "N")!;
    const eEp = hub.eps.find((x) => x.id === "E")!;
    // A third socket of the same user sends garbage of every kind to both: ignored (never a strike).
    for (const k of ["xfer", "done", "ok", "cosig", "reveal", "hello"]) for (let i = 0; i < 3; i++) for (const to of [nEp, eEp]) hub.inject("other-tab", "ana", frameOf(pid, k, randomBytes(40)), to);
    // The peer's own kem, delivered again: ignored.
    const eKem = hub.log.find((x) => x.from === "E" && x.frame.k === "kem")!.frame;
    for (let i = 0; i < 3; i++) hub.inject("E", "ana", eKem, nEp);
    await settle();
    expect([n.state(), e.state()]).toEqual(["comparing", "comparing"]);
    n.confirm(true);
    e.confirm(true);
    const [got, added] = await Promise.all([n.result, e.result]);
    expect(got.umk).toEqual(u.a.umk);
    expect(added.deviceId).toBe(got.device.deviceId);
    expect(cosigs).toBeGreaterThanOrEqual(1);
    await settle();
    expect(appends).toBe(1); // the repeated co-signature never reached a second append
    expect(u.chain).toHaveLength(3);
  });

  it("a hello that matches the QR but carries device keys of another suite is a strike, not the end of the session", async () => {
    const u = await user();
    const hub = new Hub();
    const pid = base64url(randomBytes(16));
    const expiresAt = Date.now() + 60_000;
    const kem = generateHpkeKeyPair(hpkeSuiteOf("x25519"));
    const xwing = generateHpkeKeyPair(hpkeSuiteOf("x-wing"));
    const hello = encodeLabeled(PL("hello"), HELLO, {
      userId: "ana",
      pid,
      suite: "classic",
      expiresAt,
      kemPublicKey: kem.publicKey,
      rCommit: randomBytes(32),
      device: { deviceId: "dev-x", signingKey: u.state().masterKey, encKey: { kem: "x-wing", publicKey: xwing.publicKey } },
    });
    const qr = `ember-pair:1:${pid}:${expiresAt}:c:${base64url(randomBytes(32))}:${base64url(sha256(hello))}:ana`;
    const e = track(joinPairing({ transport: hub.endpoint("ana", "E"), userId: "ana", qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10, maxAttempts: 3 }));
    const eEp = hub.eps.find((x) => x.id === "E")!;
    hub.inject("N", "ana", frameOf(pid, "hello", hello), eEp);
    await settle();
    expect(e.state()).toBe("waiting");
    for (let i = 0; i < 2; i++) hub.inject("N", "ana", frameOf(pid, "hello", hello), eEp);
    expect(await errorOf(e.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "attempts" } });
  });

  it("a `done` that never arrives: the new device finds its exact link in the verified chain; without the append, it expires", async () => {
    const u = await user();
    const hub = new Hub();
    hub.route = (_f, _t, f) => (f.k === "done" ? null : f);
    const n = track(startPairing({ transport: hub.endpoint("ana", "N"), userId: "ana", suite: "classic", verifiedUser: u.state, sessionTtlMs: 800 }));
    const e = track(joinPairing({ transport: hub.endpoint("ana", "E"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10 }));
    await Promise.all([n.sas, e.sas]);
    n.confirm(true);
    e.confirm(true);
    const added = await e.result;
    const got = await n.result;
    expect(got.umk).toEqual(u.a.umk);
    expect(got.head).toEqual(linkRef(added.link, "user"));
    expect(u.chain).toHaveLength(3);

    // The co-signature never reaches E (nothing appended): at the deadline the chain does not hold the link.
    const u2 = await user();
    const hub2 = new Hub();
    hub2.route = (_f, _t, f) => (f.k === "cosig" ? null : f);
    const n2 = track(startPairing({ transport: hub2.endpoint("ana", "N"), userId: "ana", suite: "classic", verifiedUser: u2.state, sessionTtlMs: 300 }));
    const e2 = track(joinPairing({ transport: hub2.endpoint("ana", "E"), userId: "ana", qr: n2.qr, umk: u2.a.umk, state: u2.state(), append: u2.append, askIntervalMs: 10, sessionTtlMs: 5_000 }));
    await Promise.all([n2.sas, e2.sas]);
    n2.confirm(true);
    e2.confirm(true);
    expect(await errorOf(n2.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "expired" } });
    expect(u2.chain).toHaveLength(2);
  });

  it("expiry (with the documented clock skew), single use, replayed KEM messages and the attempt limit", async () => {
    const u = await user();
    // An expired QR is refused at scan.
    const late = track(startPairing({ transport: new Hub().endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state, now: () => 0, ttlMs: 10 }));
    expect(await errorOf(() => joinPairing({ transport: new Hub().endpoint("ana"), userId: "ana", qr: late.qr, umk: u.a.umk, state: u.state(), append: u.append }))).toMatchObject({ code: "E2eePairingFailed", data: { reason: "expired" } });
    // E's clock ahead of N's: tolerated up to `clockSkewMs` (default 30 s), refused beyond.
    const t0 = Date.now();
    const skewed = track(startPairing({ transport: new Hub().endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state, now: () => t0, ttlMs: 5_000 }));
    track(joinPairing({ transport: new Hub().endpoint("ana"), userId: "ana", qr: skewed.qr, umk: u.a.umk, state: u.state(), append: u.append, now: () => t0 + 25_000 }));
    expect(await errorOf(() => joinPairing({ transport: new Hub().endpoint("ana"), userId: "ana", qr: skewed.qr, umk: u.a.umk, state: u.state(), append: u.append, now: () => t0 + 40_000 }))).toMatchObject({ code: "E2eePairingFailed", data: { reason: "expired" } });
    expect(await errorOf(() => joinPairing({ transport: new Hub().endpoint("ana"), userId: "ana", qr: skewed.qr, umk: u.a.umk, state: u.state(), append: u.append, now: () => t0 + 6_000, clockSkewMs: 0 }))).toMatchObject({ code: "E2eePairingFailed", data: { reason: "expired" } });
    // A QR nobody scans: the session ends at its expiry.
    const idle = track(startPairing({ transport: new Hub().endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state, ttlMs: 30 }));
    expect(await errorOf(idle.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "expired" } });

    // Single use: once bound to one scanner, a second one is told "used".
    const hub = new Hub();
    const n = track(startPairing({ transport: hub.endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state }));
    const e1 = track(joinPairing({ transport: hub.endpoint("ana"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10 }));
    await e1.sas;
    const e2 = track(joinPairing({ transport: hub.endpoint("ana"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10 }));
    expect(await errorOf(e2.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "used" } });
    const recorded = hub.log.filter((x) => x.frame.k === "kem").map((x) => x.frame);
    e1.cancel();
    expect(await errorOf(n.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "aborted" } });

    // A recorded KEM message replayed into a new session (its pid rewritten too): never authenticates; the limit ends it.
    const hub2 = new Hub();
    const n2 = track(startPairing({ transport: hub2.endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state, maxAttempts: 3 }));
    const pid2 = n2.qr.split(":")[2]!;
    for (let i = 0; i < 3; i++) hub2.inject("replayer", "ana", { ...recorded[0]!, s: pid2 });
    expect(await errorOf(n2.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "attempts" } });
  });

  it("a QR of another user is refused at scan; a QR is strictly parsed", async () => {
    const u = await user();
    const bob = track(startPairing({ transport: new Hub().endpoint("bob"), userId: "bob", suite: "classic", verifiedUser: u.state }));
    expect(await errorOf(() => joinPairing({ transport: new Hub().endpoint("ana"), userId: "ana", qr: bob.qr, umk: u.a.umk, state: u.state(), append: u.append }))).toMatchObject({ code: "E2eePairingFailed", data: { reason: "identity" } });
    for (const qr of ["", "ember-pair:2:x", "ember-pair:1:a:b:c:d:e:f", bob.qr.replace(":c:", ":x:")]) expect(await errorOf(() => joinPairing({ transport: new Hub().endpoint("ana"), userId: "ana", qr, umk: u.a.umk, state: u.state(), append: u.append }))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "qr" } });
  });
});
