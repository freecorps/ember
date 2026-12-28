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
import { joinPairing, PAIRING_CHANNEL_PREFIX, pairedLinkInChain, pairingChannel, startPairing, type PairingChannelLike, type PairingSession, type PairingTransport } from "../src/pairing.ts";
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
    expect(got).toMatchObject({ status: "complete", head: linkRef(added.link, "user") });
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
  /** Frames handed to a listening endpoint (`to`: its id). */
  readonly delivered: { to: string; k: string }[] = [];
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
              if (f) setTimeout(() => hub.deliver(to, { data: f, from: id, user }), 0);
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
  deliver(to: Ep, m: { data: Frame; from: string; user: string | null }) {
    if (to.listeners.size > 0) this.delivered.push({ to: to.id, k: m.data.k });
    to.listeners.forEach((l) => l(m));
  }
  /** Sends raw frames as `from` (the attacker's own socket). */
  inject(from: string, user: string, f: Frame, to?: Ep) {
    for (const ep of to ? [to] : this.eps) if (ep.id !== from) setTimeout(() => this.deliver(ep, { data: f, from, user }), 0);
  }
}

const settle = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/** An `append` held pending until `release`: commit, reject (nothing appended), or commit and then throw (lost reply). */
function heldAppend(u: { append: (link: SignedLink) => Promise<ReturnType<typeof linkRef>> }) {
  let calls = 0;
  let release!: (m: "commit" | "reject" | "commit-then-throw") => void;
  const gate = new Promise<"commit" | "reject" | "commit-then-throw">((r) => (release = r));
  const append = async (link: SignedLink) => {
    calls++;
    const m = await gate;
    if (m === "reject") throw new Error("network down");
    const ref = await u.append(link);
    if (m === "commit-then-throw") throw new Error("reply lost");
    return ref;
  };
  return { append, calls: () => calls, release };
}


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
    const real = await vi.waitFor(() => hub.log.find((x) => x.frame.k === "hello")!.frame, { timeout: 2000, interval: 5 });
    const forged = { ...real, d: real.d.slice(0, 40) + (real.d[40] === "A" ? "B" : "A") + real.d.slice(41) };
    for (let i = 0; i < 3; i++) hub.inject("relay", "ana", forged, hub.eps.find((x) => x.id === "m2"));
    expect(await errorOf(e.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "attempts" } });
    expect(await errorOf(e.sas)).toMatchObject({ code: "E2eePairingFailed" });
    expect(hub.log.some((x) => x.frame.k === "kem")).toBe(false);
  });

  it("a hello that says all that the QR says, with other keys: one is refused before anything answers it, and the device's own goes on", async () => {
    const u = await user();
    const hub = new Hub();
    const n = track(startPairing({ transport: hub.endpoint("ana", "N"), userId: "ana", suite: "classic", verifiedUser: u.state }));
    let held = true;
    hub.route = (from, _to, f) => (held && from.id === "N" ? null : f);
    // (One strike of five: the limit has no part in it.)
    const e = track(joinPairing({ transport: hub.endpoint("ana", "E"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10, maxAttempts: 5 }));
    const { pid, expiresAt } = qrParts(n.qr);
    const theirs = await setupEncryptedAccount({ userId: "ana", suite: "classic", now: 1 });
    const kem = generateHpkeKeyPair(hpkeSuiteOf("x25519"));
    const forged = encodeLabeled(PL("hello"), HELLO, {
      userId: "ana",
      pid,
      suite: "classic",
      expiresAt,
      kemPublicKey: kem.publicKey,
      rCommit: randomBytes(32),
      device: { deviceId: theirs.device.deviceId, signingKey: { suite: theirs.device.signing.suite, publicKey: theirs.device.signing.publicKey }, encKey: { kem: theirs.device.enc.kem, publicKey: theirs.device.enc.publicKey } },
    });
    const eEp = hub.eps.find((x) => x.id === "E")!;
    hub.inject("relay", "ana", frameOf(pid, "hello", forged), eEp);
    await vi.waitFor(() => expect(hub.delivered.filter((x) => x.to === "E" && x.k === "hello")).toHaveLength(1), { timeout: 2000, interval: 5 });
    await settle();
    expect([e.state(), hub.log.some((x) => x.from === "E" && x.frame.k !== "ask")]).toEqual(["waiting", false]);
    held = false;
    const [sn, se] = await Promise.all([n.sas, e.sas]);
    expect(sn).toEqual(se);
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
    // N now addresses its reveal to the relay's socket: the relay readdresses it to E (`to` is no barrier to a relay).
    hub.route = (_f, to, f) => (f.k === "kem" ? null : f.k === "reveal" ? { ...f, to: to.id } : f);
    hub.inject("relay", "ana", relayKem, hub.eps.find((x) => x.id === "m1"));
    const sn = await n.sas;
    const se = await e.sas; // N's reveal reaches E: E's code comes from its own kem
    expect(sn).not.toEqual(se);
    for (const r of hub.log.filter((x) => x.frame.k === "reveal")) relayHub.inject("n", "ana", { ...r.frame, to: "m1" });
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
    hub.inject("N", "ana", { ...frameOf(q.pid, "reveal", encodeLabeled(PL("reveal"), REVEAL, { pid: q.pid, r: randomBytes(32) })), to: "E" }, eEp);
    await settle();
    expect(eShown).toBe(false);
    // N addressed its reveal to the relay's socket (its bound peer); E takes only one addressed to it: the relay
    // readdresses it (`to` routes between honest sockets; it is no barrier to a relay).
    expect(reveal!.to).toBe("relay");
    hub.inject("N", "ana", reveal!, eEp);
    await settle();
    expect(eShown).toBe(false);
    hub.inject("N", "ana", { ...reveal!, to: "E" }, eEp);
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
    const aT = hub.endpoint("ana", "m2");
    const eT = hub.endpoint("ana", "m3");
    hub.route = (from, to, f) => {
      const ids = [from.id, to.id].sort().join("-");
      if (ids === "m1-m2") return f; // N <-> attacker
      if (from.id === "m1" && to.id === "m3" && (f.k === "hello" || f.k === "reveal")) return { ...f, ...(f.to !== undefined ? { to: "m3" } : {}) }; // relayed to the real E (the relay readdresses it)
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
    // The first append is held pending, so the repeated co-signature surely reaches E while it is.
    const held = heldAppend(u);
    const append = held.append;
    const n = track(startPairing({ transport: hub.endpoint("ana", "N"), userId: "ana", suite: "classic", verifiedUser: u.state, maxAttempts: 2 }));
    const e = track(joinPairing({ transport: hub.endpoint("ana", "E"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append, askIntervalMs: 10, maxAttempts: 2 }));
    await Promise.all([n.sas, e.sas]);
    const pid = qrParts(n.qr).pid;
    const nEp = hub.eps.find((x) => x.id === "N")!;
    const eEp = hub.eps.find((x) => x.id === "E")!;
    const had = hub.delivered.length;
    // A third socket of the same user sends garbage of every kind to both: ignored (never a strike).
    for (const k of ["xfer", "done", "ok", "cosig", "reveal", "hello"]) for (let i = 0; i < 3; i++) for (const to of [nEp, eEp]) hub.inject("other-tab", "ana", frameOf(pid, k, randomBytes(40)), to);
    // The peer's own kem, delivered again: ignored.
    const eKem = hub.log.find((x) => x.from === "E" && x.frame.k === "kem")!.frame;
    for (let i = 0; i < 3; i++) hub.inject("E", "ana", eKem, nEp);
    await vi.waitFor(() => expect(hub.delivered.length).toBeGreaterThanOrEqual(had + 6 * 3 * 2 + 3), { timeout: 2000, interval: 5 });
    await settle();
    expect([n.state(), e.state()]).toEqual(["comparing", "comparing"]);
    n.confirm(true);
    e.confirm(true);
    await vi.waitFor(() => expect(held.calls()).toBe(1), { timeout: 2000, interval: 5 });
    // The relay delivers the co-signature again (twice) while the first append is pending: E is listening and gets it.
    const cosig = hub.log.find((x) => x.from === "N" && x.frame.k === "cosig")!.frame;
    const before = hub.delivered.filter((x) => x.to === "E" && x.k === "cosig").length;
    for (let i = 0; i < 2; i++) hub.inject("N", "ana", cosig, eEp);
    await vi.waitFor(() => expect(hub.delivered.filter((x) => x.to === "E" && x.k === "cosig").length).toBeGreaterThanOrEqual(before + 2), { timeout: 2000, interval: 5 });
    await settle();
    expect(hub.delivered.filter((x) => x.to === "E" && x.k === "cosig").length).toBe(before + 2);
    expect(e.state()).toBe("transferring");
    expect(held.calls()).toBe(1);
    held.release("commit");
    const [got, added] = await Promise.all([n.result, e.result]);
    expect(got.umk).toEqual(u.a.umk);
    expect(added.deviceId).toBe(got.device.deviceId);
    await settle();
    expect(held.calls()).toBe(1); // the repeated co-signature never reached a second append
    expect(u.chain).toHaveLength(3);
  });

  it("a co-signature that comes again is no strike: neither while the first is read, nor while its link is appended", async () => {
    for (const when of ["read", "appended"] as const) {
      const u = await user();
      const hub = new Hub();
      const held = heldAppend(u);
      const n = track(startPairing({ transport: hub.endpoint("ana", "N"), userId: "ana", suite: "classic", verifiedUser: u.state }));
      const e = track(joinPairing({ transport: hub.endpoint("ana", "E"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: held.append, askIntervalMs: 10, maxAttempts: 2 }));
      const eEp = hub.eps.find((x) => x.id === "E")!;
      const deliver = hub.deliver.bind(hub);
      let first: Parameters<Hub["deliver"]>[1] | undefined;
      hub.deliver = (to, m) => {
        deliver(to, m);
        if (to !== eEp || m.data.k !== "cosig" || first) return;
        first = m;
        // In the very turn of the first one, which is being decrypted.
        if (when === "read") for (let i = 0; i < 3; i++) deliver(to, m);
      };
      await Promise.all([n.sas, e.sas]);
      n.confirm(true);
      e.confirm(true);
      await vi.waitFor(() => expect(held.calls()).toBe(1), { timeout: 2000, interval: 5 });
      if (when === "appended") for (let i = 0; i < 3; i++) deliver(eEp, first!);
      expect(hub.delivered.filter((x) => x.to === "E" && x.k === "cosig")).toHaveLength(4);
      // (Past the limit, the session would say `attempts` once the app's mutation was refused.)
      held.release("reject");
      expect(await errorOf(e.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "append" } });
      expect(held.calls()).toBe(1);
    }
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

  it("a `done` that never arrives: the new device finds its exact link in the verified chain; without the append it never reports a failure it has not proven", async () => {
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
    expect(got).toMatchObject({ status: "complete", head: linkRef(added.link, "user") });
    expect(u.chain).toHaveLength(3);

    // The co-signature never reaches E (nothing appended), and E outlives N's reconciliation: N cannot tell a lost
    // co-signature from a slow append, so it ends `unknown` with the keys handed over; the chain later says "absent".
    // Each deadline leaves the handshake ample time under load (an N that expires BEFORE co-signing aborts instead,
    // which is right, but not this case).
    const u2 = await user();
    const hub2 = new Hub();
    hub2.route = (_f, _t, f) => (f.k === "cosig" ? null : f);
    const n2 = track(startPairing({ transport: hub2.endpoint("ana", "N"), userId: "ana", suite: "classic", verifiedUser: u2.state, sessionTtlMs: 1_200, reconcileMs: 200, reconcileIntervalMs: 20 }));
    const e2 = track(joinPairing({ transport: hub2.endpoint("ana", "E"), userId: "ana", qr: n2.qr, umk: u2.a.umk, state: u2.state(), append: u2.append, askIntervalMs: 10, sessionTtlMs: 10_000 }));
    await Promise.all([n2.sas, e2.sas]);
    n2.confirm(true);
    e2.confirm(true);
    const r2 = await n2.result;
    expect(r2.status).toBe("unknown");
    expect(r2.umk).toEqual(u2.a.umk); // handed over, not wiped
    expect(pairedLinkInChain(r2, u2.state())).toBeNull();
    expect(u2.chain).toHaveLength(2);

    // Same, but E's deadline comes first and E tells N (`abort`): an unauthenticated `abort` and a miss prove nothing
    // (an ambiguous append may still commit), so N still ends `unknown` with the keys, never a failure. N's own
    // deadline is far after E's, so only E's can end the session (`expired` for E whatever the load).
    const u3 = await user();
    const hub3 = new Hub();
    hub3.route = (_f, _t, f) => (f.k === "cosig" ? null : f);
    const n3 = track(startPairing({ transport: hub3.endpoint("ana", "N"), userId: "ana", suite: "classic", verifiedUser: u3.state, sessionTtlMs: 10_000, reconcileMs: 400, reconcileIntervalMs: 50 }));
    const e3 = track(joinPairing({ transport: hub3.endpoint("ana", "E"), userId: "ana", qr: n3.qr, umk: u3.a.umk, state: u3.state(), append: u3.append, askIntervalMs: 10, sessionTtlMs: 1_200 }));
    await Promise.all([n3.sas, e3.sas]);
    n3.confirm(true);
    e3.confirm(true);
    expect(await errorOf(e3.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "expired" } });
    const r3 = await n3.result;
    expect(r3.status).toBe("unknown");
    expect(r3.umk).toEqual(u3.a.umk);
    expect(pairedLinkInChain(r3, u3.state())).toBeNull();
    expect(u3.chain).toHaveLength(2);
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

describe("no phantom device: the endings once the link may be in the chain", () => {
  /** Both sides on a hub, confirmed; `append` held. */
  async function pair(o: { nTtl?: number; eTtl?: number; reconcileMs?: number; reconcileIntervalMs?: number; verifiedUser?: (u: Awaited<ReturnType<typeof user>>) => () => Promise<ReturnType<Awaited<ReturnType<typeof user>>["state"]>> | ReturnType<Awaited<ReturnType<typeof user>>["state"]>; drop?: string[] } = {}) {
    const u = await user();
    const hub = new Hub();
    hub.route = (_f, _t, f) => (o.drop?.includes(f.k) ? null : f);
    const held = heldAppend(u);
    const n = track(startPairing({ transport: hub.endpoint("ana", "N"), userId: "ana", suite: "classic", verifiedUser: o.verifiedUser ? o.verifiedUser(u) : u.state, sessionTtlMs: o.nTtl ?? 10_000, reconcileMs: o.reconcileMs ?? 3_000, reconcileIntervalMs: o.reconcileIntervalMs ?? 20 }));
    const e = track(joinPairing({ transport: hub.endpoint("ana", "E"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: held.append, askIntervalMs: 10, sessionTtlMs: o.eTtl ?? 10_000 }));
    await Promise.all([n.sas, e.sas]);
    n.confirm(true);
    e.confirm(true);
    await vi.waitFor(() => expect(held.calls()).toBe(1), { timeout: 2000, interval: 5 });
    const abortsFrom = (id: string) => hub.log.filter((x) => x.from === id && x.frame.k === "abort").length;
    return { u, hub, held, n, e, abortsFrom };
  }

  it("N addresses reveal, ok and cosig to its bound peer (never a broadcast)", async () => {
    const { hub, held, n, e } = await pair();
    held.release("commit");
    await Promise.all([n.result, e.result]);
    const mine = hub.log.filter((x) => x.from === "N" && ["reveal", "ok", "cosig"].includes(x.frame.k));
    expect(mine.map((x) => x.frame.k).sort()).toEqual(["cosig", "ok", "reveal"]);
    for (const x of mine) expect(x.frame.to).toBe("E");
  });

  it("E: cancel() during a pending append sends no abort and waits for its outcome (committed: success; refused: the cancel)", async () => {
    // Committed: E's result is the added device; `done` still goes out, N completes.
    {
      const { u, held, n, e, abortsFrom } = await pair();
      e.cancel();
      await settle();
      expect(abortsFrom("E")).toBe(0);
      expect(e.state()).toBe("transferring");
      held.release("commit");
      const added = await e.result;
      const got = await n.result;
      expect(got).toMatchObject({ status: "complete", head: linkRef(added.link, "user") });
      expect(u.chain).toHaveLength(3);
    }
    // Refused: E fails with the cancel (and only now tells N); N never takes a miss as absence: `unknown`, keys
    // handed over, and the chain says the device is not there.
    {
      const { u, held, n, e, abortsFrom } = await pair({ reconcileMs: 300 });
      e.cancel();
      await settle();
      expect(abortsFrom("E")).toBe(0);
      held.release("reject");
      expect(await errorOf(e.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "aborted" } });
      expect(abortsFrom("E")).toBe(1);
      const got = await n.result;
      expect(got.status).toBe("unknown");
      expect(pairedLinkInChain(got, u.state())).toBeNull();
      expect(u.chain).toHaveLength(2);
    }
  });

  it("E: its deadline during a pending append sends no abort; the append commits and E still reports the device", async () => {
    // E's session leaves the handshake ample time under load (an E that expires BEFORE its append fails, which is
    // right, but not this case); `pair` returns once the append started, so the deadline passes while it is pending.
    const { u, held, n, e, abortsFrom } = await pair({ eTtl: 1_200 });
    await settle(1_400); // E's deadline passed while the append is pending
    expect(abortsFrom("E")).toBe(0);
    expect(e.state()).toBe("transferring");
    held.release("commit");
    const added = await e.result;
    expect(await n.result).toMatchObject({ status: "complete", head: linkRef(added.link, "user") });
    expect(u.chain).toHaveLength(3);
  });

  it("N: `done` lost and a read that started before the commit: a miss is unknown, N reads again and completes", async () => {
    let reads = 0;
    const { u, held, n, e } = await pair({
      nTtl: 1_200, // ample for the handshake under load: the deadline must come after the co-signature
      drop: ["done"],
      verifiedUser: (uu) => () => (reads++, uu.state()),
    });
    await settle(1_400); // N's deadline: it reads the chain while the append is still pending (no link yet)
    const missed = reads;
    expect(missed).toBeGreaterThanOrEqual(2); // the xfer's read, then at least one reconciliation read that missed
    expect(n.state()).toBe("transferring"); // a miss is not an absence
    held.release("commit");
    const added = await e.result;
    const got = await n.result;
    expect(got).toMatchObject({ status: "complete", head: linkRef(added.link, "user") });
    expect(got.umk).toEqual(u.a.umk);
    expect(reads).toBeGreaterThan(missed);
  });

  it("N: the peer's abort after the co-signature is reconciled like the deadline (an append that committed but threw)", async () => {
    const { u, held, n, e } = await pair({ drop: ["done"] });
    held.release("commit-then-throw");
    expect(await errorOf(e.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "append" } });
    const got = await n.result; // the link IS in the chain: the keys are kept
    expect(got.status).toBe("complete");
    expect(u.state().devices.has(got.device.deviceId)).toBe(true);
  });

  it("N: an append that times out in the app but commits later (abort, then a read before the commit): never a failure", async () => {
    // The re-check's phantom-device case: E's app times its `append` out (E tells N `append`), the mutation commits
    // after N's first read following that abort. N keeps reading within `reconcileMs` and finds the link.
    const u = await user();
    const hub = new Hub();
    hub.route = (_f, _t, f) => (f.k === "done" ? null : f);
    const append = (link: SignedLink) => {
      setTimeout(() => void u.append(link), 150); // the mutation already left: it commits later
      return new Promise<never>((_r, reject) => setTimeout(() => reject(new Error("timeout")), 50));
    };
    const n = track(startPairing({ transport: hub.endpoint("ana", "N"), userId: "ana", suite: "classic", verifiedUser: u.state, sessionTtlMs: 10_000, reconcileMs: 2_000, reconcileIntervalMs: 20 }));
    const e = track(joinPairing({ transport: hub.endpoint("ana", "E"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append, askIntervalMs: 10 }));
    await Promise.all([n.sas, e.sas]);
    n.confirm(true);
    e.confirm(true);
    expect(await errorOf(e.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "append" } });
    const got = await n.result;
    expect(got.status).toBe("complete");
    expect(u.state().devices.has(got.device.deviceId)).toBe(true);
    expect(u.chain).toHaveLength(3);
  });

  it("N: a verifiedUser that never answers: result settles `unknown` within the window, keys handed over; cancel() after the co-signature too", async () => {
    let calls = 0;
    const { u, held, n, e } = await pair({
      nTtl: 1_200, // ample for the handshake under load: the deadline must come after the co-signature
      reconcileMs: 150,
      drop: ["done"],
      verifiedUser: (uu) => () => (calls++ === 0 ? uu.state() : new Promise<never>(() => undefined)),
    });
    held.release("commit");
    const added = await e.result;
    const t0 = Date.now();
    const r = await n.result;
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(r.status).toBe("unknown");
    expect(n.state()).toBe("done");
    expect(r.umk).toEqual(u.a.umk);
    expect(r.device.signing.secretKey.some((x) => x !== 0)).toBe(true); // handed over, not wiped
    // The caller reconciles later, against a chain read that answers.
    expect(pairedLinkInChain(r, u.state())).toEqual(linkRef(added.link, "user"));

    // cancel() on N once the co-signature left: `unknown` right away (never a failure), E's append still commits.
    const p2 = await pair({ drop: ["done"] });
    p2.n.cancel();
    const r2 = await p2.n.result;
    expect(r2.status).toBe("unknown");
    p2.held.release("commit");
    const added2 = await p2.e.result; // N's abort reached E while appending: it waited, and the link is in
    expect(pairedLinkInChain(r2, p2.u.state())).toEqual(linkRef(added2.link, "user"));
  });
});

describe("#203: deadlines across slow reads, option ranges, and no reconcile outliving the session", () => {
  it("options: durations and counts are positive safe integers (E2eeInvalidInput { pairing, range })", async () => {
    const u = await user();
    const base = { transport: new Hub().endpoint("ana"), userId: "ana", suite: "classic" as const, verifiedUser: u.state };
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      for (const k of ["ttlMs", "sessionTtlMs", "reconcileMs", "reconcileIntervalMs", "maxAttempts"] as const) {
        expect(await errorOf(() => startPairing({ ...base, [k]: bad })), `${k}=${bad}`).toMatchObject({ code: "E2eeInvalidInput", data: { what: "pairing", reason: "range" } });
      }
    }
    const n = track(startPairing(base));
    for (const k of ["sessionTtlMs", "maxAttempts", "askIntervalMs"] as const) {
      expect(await errorOf(() => joinPairing({ transport: new Hub().endpoint("ana"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, [k]: 0 })), k).toMatchObject({ code: "E2eeInvalidInput", data: { what: "pairing", reason: "range" } });
    }
  });

  it("N: a verifiedUser read that outlives the deadline (the clock passed it, the timer not yet) sends no co-signature and fails expired", async () => {
    const u = await user();
    const hub = new Hub();
    let clock = Date.now();
    let reads = 0;
    const verifiedUser = async () => {
      reads++;
      clock += 60_000; // the device slept through the deadline while the chain was read
      return u.state();
    };
    const n = track(startPairing({ transport: hub.endpoint("ana", "N"), userId: "ana", suite: "classic", verifiedUser, now: () => clock, sessionTtlMs: 10_000 }));
    const e = track(joinPairing({ transport: hub.endpoint("ana", "E"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10, now: () => clock }));
    await Promise.all([n.sas, e.sas]);
    n.confirm(true);
    e.confirm(true);
    expect(await errorOf(n.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "expired" } });
    expect(reads).toBe(1);
    expect(hub.log.filter((x) => x.from === "N" && x.frame.k === "cosig")).toHaveLength(0);
    // E is told and never appends; the chain is unchanged.
    expect(await errorOf(e.result)).toMatchObject({ code: "E2eePairingFailed" });
    expect(u.chain).toHaveLength(2);
  });

  it("E: past its deadline (by the clock) nothing goes out: no Master Key after the SAS, no append after the co-signature", async () => {
    const u = await user();
    const hub = new Hub();
    let clock = Date.now();
    const n = track(startPairing({ transport: hub.endpoint("ana", "N"), userId: "ana", suite: "classic", verifiedUser: u.state, sessionTtlMs: 10_000 }));
    const e = track(joinPairing({ transport: hub.endpoint("ana", "E"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10, now: () => clock, sessionTtlMs: 10_000 }));
    await Promise.all([n.sas, e.sas]);
    clock += 20_000; // E's session deadline passed (its timer has not fired yet)
    n.confirm(true);
    e.confirm(true);
    expect(await errorOf(e.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "expired" } });
    expect(hub.log.filter((x) => x.from === "E" && x.frame.k === "xfer")).toHaveLength(0);
    expect(await errorOf(n.result)).toMatchObject({ code: "E2eePairingFailed" });
    expect(u.chain).toHaveLength(2);
  });

  it("N: reconcile() is bounded by the clock and ends with the session; a hanging read is told to stop (signal) and never re-awaited", async () => {
    const u = await user();
    const hub = new Hub();
    hub.route = (_f, _t, f) => (f.k === "done" ? null : f);
    let clock = Date.now();
    const signals: AbortSignal[] = [];
    let reads = 0;
    // The xfer's read answers; every reconciliation read hangs (a stuck network) and records its signal.
    const verifiedUser = (o?: { signal?: AbortSignal }) => {
      reads++;
      if (reads === 1) return u.state();
      if (o?.signal) signals.push(o.signal);
      return new Promise<never>(() => undefined);
    };
    const held = heldAppend(u);
    const n = track(startPairing({ transport: hub.endpoint("ana", "N"), userId: "ana", suite: "classic", verifiedUser, now: () => clock, sessionTtlMs: 60_000, reconcileMs: 60_000, reconcileIntervalMs: 10 }));
    const e = track(joinPairing({ transport: hub.endpoint("ana", "E"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: held.append, askIntervalMs: 10 }));
    await Promise.all([n.sas, e.sas]);
    n.confirm(true);
    e.confirm(true);
    await vi.waitFor(() => expect(held.calls()).toBe(1), { timeout: 2000, interval: 5 });
    held.release("commit-then-throw"); // E tells N `append`: N reconciles (the link IS in the chain)
    await vi.waitFor(() => expect(signals.length).toBe(1), { timeout: 2000, interval: 5 });
    expect(signals[0]!.aborted).toBe(false);
    // The session ends (the user gives up): the hanging read is aborted, the result settles at once.
    n.cancel();
    const got = await n.result;
    expect(got.status).toBe("unknown"); // never proven absent: the keys are handed over
    expect(pairedLinkInChain(got, u.state())).not.toBeNull();
    expect(signals[0]!.aborted).toBe(true);
    const after = reads;
    await settle(100);
    expect(reads).toBe(after); // no read after the session ended

    // Bounded by the clock: with the window passed by `now()` (its timer far away), one missed read ends it.
    const u2 = await user();
    const hub2 = new Hub();
    hub2.route = (_f, _t, f) => (f.k === "done" ? null : f);
    let reads2 = 0;
    const n2 = track(
      startPairing({
        transport: hub2.endpoint("ana", "N"),
        userId: "ana",
        suite: "classic",
        verifiedUser: () => {
          if (++reads2 > 1) clock += 120_000;
          return u2.state();
        },
        now: () => clock,
        sessionTtlMs: 600_000,
        reconcileMs: 60_000,
        reconcileIntervalMs: 10,
      }),
    );
    const e2 = track(joinPairing({ transport: hub2.endpoint("ana", "E"), userId: "ana", qr: n2.qr, umk: u2.a.umk, state: u2.state(), append: () => Promise.reject(new Error("refused")), askIntervalMs: 10 }));
    await Promise.all([n2.sas, e2.sas]);
    n2.confirm(true);
    e2.confirm(true);
    const t0 = Date.now();
    const got2 = await n2.result;
    expect(got2.status).toBe("unknown");
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(reads2).toBe(2);
  });
});
