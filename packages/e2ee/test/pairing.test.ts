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
import { hex } from "../src/crypto/index.ts";
import { setupEncryptedAccount } from "../src/custody/index.ts";
import { base64url } from "../src/grants.ts";
import { joinPairing, PAIRING_CHANNEL_PREFIX, pairingChannel, startPairing, type PairingChannelLike, type PairingTransport } from "../src/pairing.ts";
import { linkRef, verifyUserSigchain, type SignedLink } from "../src/sigchain.ts";
import { errorOf } from "./custody-helpers.ts";

const open: Array<{ close(): void }> = [];
afterEach(() => {
  for (const x of open.splice(0)) x.close();
});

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
    const n = startPairing({ transport: client(server, "ana"), userId: "ana", suite, device: { name: "New phone" }, verifiedUser: u.state });
    const e = joinPairing({ transport: client(server, "ana"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 20 });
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
    const n = startPairing({ transport: client(server, "ana"), userId: "ana", suite: "classic", verifiedUser: u.state });
    const e = joinPairing({ transport: client(server, "ana"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 20 });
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
    const n = startPairing({ transport: client(server, "ana"), userId: "ana", suite: "classic", verifiedUser: u.state, ttlMs: 300 });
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
            hub.eps.splice(hub.eps.indexOf(ep!), 1);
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

describe("pairing attacks (the relay is the attacker)", () => {
  it("a server that swaps in its own hello is refused by the QR commitment (no SAS), and stops after the attempt limit", async () => {
    const u = await user();
    const hub = new Hub();
    const n = startPairing({ transport: hub.endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state });
    // The relay never delivers N's hello; it gives E hellos of its own (here: N's with one byte changed).
    hub.route = (_from, _to, f) => (f.k === "hello" ? null : f);
    const e = joinPairing({ transport: hub.endpoint("ana"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10, maxAttempts: 3 });
    await settle();
    const real = hub.log.find((x) => x.frame.k === "hello")!.frame;
    const forged = { ...real, d: real.d.slice(0, 40) + (real.d[40] === "A" ? "B" : "A") + real.d.slice(41) };
    for (let i = 0; i < 3; i++) hub.inject("relay", "ana", forged, hub.eps.find((x) => x.id === "m2"));
    expect(await errorOf(e.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "attempts" } });
    expect(await errorOf(e.sas)).toMatchObject({ code: "E2eePairingFailed" });
    expect(hub.log.some((x) => x.frame.k === "kem")).toBe(false);
    n.cancel();
  });

  it("a server that swaps in its own KEM message: N's SAS differs from E's, and its transfer never authenticates", async () => {
    const u = await user();
    const hub = new Hub();
    const n = startPairing({ transport: hub.endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state, maxAttempts: 5 });
    // The relay drops E's kem and gives N one of its own, made from N's hello but without the QR secret.
    let eKem: Frame | null = null;
    hub.route = (_from, _to, f) => (f.k === "kem" ? ((eKem = f), null) : f);
    const e = joinPairing({ transport: hub.endpoint("ana"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10 });
    const se = await e.sas;
    await settle();
    expect(eKem).not.toBeNull();
    // The relay's own kem for N's hello: it knows N's public key (from the hello) but not the QR secret.
    const other = startPairing({ transport: new Hub().endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state });
    const qrNoSecret = n.qr.split(":");
    qrNoSecret[5] = other.qr.split(":")[5]!; // a QR secret the relay made up
    const relayHub = new Hub();
    const relayE = joinPairing({ transport: relayHub.endpoint("ana"), userId: "ana", qr: qrNoSecret.join(":"), umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10 });
    // Feed the relay's E the real hello, and N the relay's kem.
    for (const h of hub.log.filter((x) => x.frame.k === "hello")) relayHub.inject("n", "ana", h.frame);
    await settle(50);
    const relayKem = relayHub.log.find((x) => x.frame.k === "kem")!.frame;
    hub.route = (_f, _t, f) => f;
    hub.inject("relay", "ana", relayKem, hub.eps.find((x) => x.id === "m1"));
    const sn = await n.sas;
    expect(sn.digits).not.toBe(se.digits);
    expect(await relayE.sas).not.toEqual(se);
    other.cancel();
    relayE.cancel();
    e.cancel();
    n.cancel();
  });

  it("a MITM who also saw the QR: two different SAS; if N's user confirms anyway, a foreign Master Key is refused (identity)", async () => {
    const u = await user();
    const attacker = await user("classic", "ana"); // the attacker's own "ana" identity (a chain the server could forge)
    const hub = new Hub();
    const n = startPairing({ transport: hub.endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state });
    // Partition: N talks only to the attacker's E' (m2); the real E (m3) only gets N's hello, relayed.
    const aT = hub.endpoint("ana");
    const eT = hub.endpoint("ana");
    hub.route = (from, to, f) => {
      const ids = [from.id, to.id].sort().join("-");
      if (ids === "m1-m2") return f; // N <-> attacker
      if (from.id === "m1" && to.id === "m3" && f.k === "hello") return f; // the real hello reaches E
      return null;
    };
    const ePrime = joinPairing({ transport: aT, userId: "ana", qr: n.qr, umk: attacker.a.umk, state: attacker.state(), append: attacker.append, askIntervalMs: 10 });
    const e = joinPairing({ transport: eT, userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10 });
    const [sn, sPrime, se] = await Promise.all([n.sas, ePrime.sas, e.sas]);
    expect(sn).toEqual(sPrime); // N and the attacker share keys...
    expect(sn.digits).not.toBe(se.digits); // ...but N's screen and the real E's differ: the users see it.
    // N's user confirms anyway; the attacker's E' confirms and sends its Master Key: not the user's chain's.
    n.confirm(true);
    ePrime.confirm(true);
    expect(await errorOf(n.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "identity" } });
    e.cancel();
  });

  it("expiry, single use, replayed KEM messages and the attempt limit", async () => {
    const u = await user();
    // An expired QR is refused at scan.
    const late = startPairing({ transport: new Hub().endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state, now: () => 0, ttlMs: 10 });
    expect(await errorOf(() => joinPairing({ transport: new Hub().endpoint("ana"), userId: "ana", qr: late.qr, umk: u.a.umk, state: u.state(), append: u.append }))).toMatchObject({ code: "E2eePairingFailed", data: { reason: "expired" } });
    late.cancel();
    // A QR nobody scans: the session ends at its expiry.
    const idle = startPairing({ transport: new Hub().endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state, ttlMs: 30 });
    expect(await errorOf(idle.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "expired" } });

    // Single use: once bound to one scanner, a second one is told "used".
    const hub = new Hub();
    const n = startPairing({ transport: hub.endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state });
    const e1 = joinPairing({ transport: hub.endpoint("ana"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10 });
    await e1.sas;
    const e2 = joinPairing({ transport: hub.endpoint("ana"), userId: "ana", qr: n.qr, umk: u.a.umk, state: u.state(), append: u.append, askIntervalMs: 10 });
    expect(await errorOf(e2.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "used" } });
    const recorded = hub.log.filter((x) => x.frame.k === "kem").map((x) => x.frame);
    e1.cancel();
    expect(await errorOf(n.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "aborted" } });

    // A recorded KEM message replayed into a new session (its pid rewritten too): never authenticates; the limit ends it.
    const hub2 = new Hub();
    const n2 = startPairing({ transport: hub2.endpoint("ana"), userId: "ana", suite: "classic", verifiedUser: u.state, maxAttempts: 3 });
    const pid2 = n2.qr.split(":")[2]!;
    for (let i = 0; i < 3; i++) hub2.inject("replayer", "ana", { ...recorded[0]!, s: pid2 });
    expect(await errorOf(n2.result)).toMatchObject({ code: "E2eePairingFailed", data: { reason: "attempts" } });
  });

  it("a QR of another user is refused at scan; a QR is strictly parsed", async () => {
    const u = await user();
    const bob = startPairing({ transport: new Hub().endpoint("bob"), userId: "bob", suite: "classic", verifiedUser: u.state });
    expect(await errorOf(() => joinPairing({ transport: new Hub().endpoint("ana"), userId: "ana", qr: bob.qr, umk: u.a.umk, state: u.state(), append: u.append }))).toMatchObject({ code: "E2eePairingFailed", data: { reason: "identity" } });
    bob.cancel();
    for (const qr of ["", "ember-pair:2:x", "ember-pair:1:a:b:c:d:e:f", bob.qr.replace(":c:", ":x:")]) expect(await errorOf(() => joinPairing({ transport: new Hub().endpoint("ana"), userId: "ana", qr, umk: u.a.umk, state: u.state(), append: u.append }))).toMatchObject({ code: "E2eeInvalidInput", data: { what: "qr" } });
  });
});
