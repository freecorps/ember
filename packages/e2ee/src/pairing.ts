/**
 * Device-to-device pairing (docs/design/e2ee.md §6.1.4): a NEW device gets the User Master Key from a device that is
 * already unlocked, by QR code and a short authentication string (SAS), over the shard's ephemeral channels
 * (feature `ephemeral`: messages broadcast in memory, no row in SQLite, no version). The server only relays; it never
 * sees a key, and a server that tampers with the messages is caught (the QR, the key confirmation or the SAS).
 *
 * ## Protocol (v1)
 * Both devices are signed in as the same user; the channel `e2ee-pair:<userId>:<pairingId>` lets in only that user's
 * sockets (`pairingChannel()` in `defineApp({ channels })`).
 * 1. N (new device) draws an ephemeral KEM key pair (X25519, or X-Wing with `pq-hybrid`), a nonce, a 32-byte QR secret
 *    and its own device keys, and shows the QR: `ember-pair:1:<pairingId>:<expiresAt>:<suite>:<qrSecret>:<commit>:<user>`
 *    with `commit = SHA-256(hello)`, where `hello` is the canonical encoding of `(userId, pairingId, suite, expiresAt,
 *    kemPublicKey, nonceN, device keys)`. The QR (an authentic, out-of-band channel) binds N's keys; it never travels
 *    through the server.
 * 2. E (unlocked device) scans it, joins the channel and asks; N answers with `hello`; E checks it against `commit`
 *    (constant time) and encapsulates to N's KEM key (RFC 9180 HPKE base mode, info = `SHA-256(label ‖ hello)`), and
 *    sends `kem = (enc, nonceE)`.
 * 3. Both derive, from the HPKE exporter secret and the QR secret, over the WHOLE transcript `T = SHA-256(qr ‖ hello ‖
 *    kem)`: `prk = HKDF-Extract(salt = qrSecret, exported)`, then two directional AES-256-GCM keys, a confirmation key
 *    and the SAS (6 digits and 6 emoji), each `HKDF-Expand(prk, label ‖ T)`. Both screens show the SAS.
 * 4. The users compare. N's user confirms: N sends `ok = HMAC(confirmKey, "…:ok" ‖ T)`. E sends nothing secret until its
 *    OWN user confirmed AND a valid `ok` arrived. Then E signs `add_device` for N's keys at the head of the user's
 *    verified sigchain with the Master Identity Key and sends, encrypted to N, the Master Key and that link body.
 * 5. N checks that the Master Key derives the keys of the user's verified sigchain (`umkMatchesChain`) and that the
 *    body is exactly the `add_device` of its own keys right after the head, co-signs it with its device key (PR 3
 *    requires that proof of possession) and sends the signature back, encrypted; E appends the link (`append`, the
 *    app's mutation) and confirms with `done`.
 *
 * ## What an attacker gets
 * - The server (relay) without the QR: it cannot pass E's `commit` check with another `hello`, and a `kem` of its own
 *   makes N derive keys without the QR secret, so its `ok` / `xfer` never authenticate.
 * - Someone who also saw the QR (a photo over the shoulder) and MITMs: E encapsulated to N's real key, so the attacker
 *   cannot learn E's secret; whatever `kem` it gives N yields another SAS on N's screen than on E's. The users see two
 *   different codes and nothing is sent (`sas`).
 * - Replay: a QR expires (`ttlMs`, default 2 minutes), its session runs once (a second asker is told `used`), and
 *   after `maxAttempts` messages that do not authenticate, it stops (`attempts`). A recorded `kem` does not fit a new
 *   QR (new nonce, KEM key and QR secret).
 * Every failure is `E2eePairingFailed { reason }`, never anything secret. Keys, the QR secret and every derived key are
 * zeroized when the session ends.
 */
import { v } from "@freecorps/ember-values";
import type { ChannelDefinition } from "@freecorps/ember-server";
import { codecGuard, decodeLabeled, encodeLabeled, SUITES, type Kind } from "./codec.ts";
import { aesGcmDecrypt, aesGcmEncrypt } from "./crypto/aes.ts";
import { concat, constantTimeEqual, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import type { SignatureSuite } from "./crypto/ed25519.ts";
import { hkdfExpand, hkdfExtract, hmacSha256, sha256 } from "./crypto/hkdf.ts";
import { generateHpkeKeyPair, setupBaseR, setupBaseS } from "./crypto/hpke.ts";
import { randomBytes } from "./crypto/provider.ts";
import { invalidInput, pairingFailed, type E2eePairingReason } from "./errors.ts";
import { base64url, fromBase64url } from "./grants.ts";
import { hpkeSuiteOf, kemForSuite } from "./keys.ts";
import { linkBody, linkSignedBy, parseSigchainLink, signLinkBody, type ChainRef, type SignedLink, type UserChainState } from "./sigchain.ts";
import { identityFor, newDevice, zeroizeDevice, zeroizeIdentity, type DeviceSecrets, type UnlockedIdentity } from "./custody/identity.ts";

// ------------------------------------------------------------------------------------------------ constants

export const PAIRING_DEFAULTS = Object.freeze({
  /** How long a QR can be scanned. */
  ttlMs: 120_000,
  /** How long the session lasts once the KEM step happened (comparing the SAS, the transfer). */
  sessionTtlMs: 180_000,
  /** Messages that do not authenticate before the session stops. */
  maxAttempts: 3,
  /** How often the scanning device asks for `hello` until it comes. */
  askIntervalMs: 1_000,
});
export const PAIRING_CHANNEL_PREFIX = "e2ee-pair:";
const QR_PREFIX = "ember-pair:1:";
const PID = /^[A-Za-z0-9_-]{22}$/;
const FRAGMENT_CHARS = 3000;
const MAX_FRAGMENTS = 4;
const KINDS = ["ask", "hello", "kem", "ok", "xfer", "cosig", "done", "abort"] as const;
type MsgKind = (typeof KINDS)[number];

const HELLO: Kind = {
  struct: [
    ["userId", "id"],
    ["pid", "str"],
    ["suite", { enum: SUITES }],
    ["expiresAt", "u64"],
    ["kemPublicKey", "bytes"],
    ["nonce", "hash"],
    ["device", { struct: [["deviceId", "id"], ["name", { opt: "str" }], ["signingKey", "sigKey"], ["encKey", "kemKey"]] }],
  ],
};
const KEM: Kind = { struct: [["pid", "str"], ["enc", "bytes"], ["nonce", "hash"]] };
const QR: Kind = { struct: [["userId", "id"], ["pid", "str"], ["suite", { enum: SUITES }], ["expiresAt", "u64"], ["commit", "hash"]] };
const TRANSCRIPT: Kind = { struct: [["qr", QR], ["hello", "bytes"], ["kem", "bytes"]] };
const XFER: Kind = { struct: [["umk", "hash"], ["body", "bytes"], ["masterSig", "bytes"]] };
const COSIG: Kind = { struct: [["sig", "bytes"]] };
const DONE: Kind = { struct: [["chainGen", "u64"], ["seq", "u64"], ["hash", "hash"]] };
const ABORT: Kind = { struct: [["reason", { enum: ["sas", "used", "attempts", "identity", "expired", "aborted", "protocol", "append"] }]] };

const L = (s: string) => `ember-e2ee:v1:pair:${s}`;
const enc = (label: string, kind: Kind, value: unknown): Bytes => codecGuard(() => encodeLabeled(L(label), kind, value), () => pairingFailed("protocol"));
const dec = <T>(label: string, kind: Kind, bytes: Uint8Array): T => codecGuard(() => decodeLabeled(L(label), kind, bytes) as T, () => pairingFailed("protocol"));

/** The SAS both screens show: compare either the digits or the emoji. */
export type PairingSas = { digits: string; emoji: string[] };

/** 64 emoji (6 bits each), no variation selectors. */
const EMOJI = [
  "🐶", "🐱", "🐭", "🐹", "🐰", "🦊", "🐻", "🐼", "🐨", "🐯", "🦁", "🐮", "🐷", "🐸", "🐵", "🐔",
  "🐧", "🐦", "🦆", "🦉", "🐴", "🦄", "🐝", "🦋", "🐌", "🐞", "🐢", "🐍", "🐙", "🦀", "🐬", "🐳",
  "🌵", "🌲", "🌻", "🌹", "🍄", "🌙", "🌟", "🔥", "🌈", "💧", "🍎", "🍌", "🍇", "🍓", "🍒", "🍍",
  "🥕", "🌽", "🍕", "🍔", "🍩", "🍪", "🎂", "🚗", "🚲", "🚀", "🎈", "🎁", "🔑", "🔔", "🎸", "📚",
] as const;
export const PAIRING_EMOJI: readonly string[] = Object.freeze([...EMOJI]);

function sasOf(b: Uint8Array): PairingSas {
  const n = ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0;
  const digits = String(n % 1_000_000).padStart(6, "0");
  let bits = 0n;
  for (const x of b.subarray(4, 9)) bits = (bits << 8n) | BigInt(x);
  const emoji: string[] = [];
  for (let i = 0; i < 6; i++) emoji.push(EMOJI[Number((bits >> BigInt(34 - i * 6)) & 63n)]!);
  return { digits, emoji };
}

// ------------------------------------------------------------------------------------------- the channel

/** The channel of a pairing session. */
export const pairingChannelName = (userId: string, pairingId: string): string => `${PAIRING_CHANNEL_PREFIX}${userId}:${pairingId}`;

const vFrame = v.object({ p: v.literal(1), s: v.string().max(22), k: v.string().max(8), i: v.number(), n: v.number(), d: v.string().max(FRAGMENT_CHARS), to: v.optional(v.string().max(64)) });

/**
 * The channel definition of pairing sessions, for `defineApp({ channels: { "e2ee-pair:*": pairingChannel() } })`:
 * only a signed-in user, only into their own sessions (`e2ee-pair:<their id>:<pairingId>`), only pairing frames.
 */
export function pairingChannel(): ChannelDefinition {
  return {
    authorize: (identity, { param }) => {
      if (!identity) return false;
      const at = param.lastIndexOf(":");
      return at > 0 && param.slice(0, at) === identity.subject && PID.test(param.slice(at + 1));
    },
    payload: vFrame,
  };
}

/** What a pairing needs of an ephemeral channel (an `EmberClient` channel is one). */
export interface PairingChannelLike {
  publish(data: unknown): boolean;
  subscribe(listener: (message: { readonly data: unknown; readonly from: string; readonly user: string | null }) => void): () => void;
  onChange(listener: () => void): () => void;
  status(): string;
  self(): string | null;
  leave(): void;
}
/** Opens the channel: `EmberClient` fits (`client.channel(name, { shard })`). */
export interface PairingTransport {
  channel(name: string, options: { shard?: string }): PairingChannelLike;
}

type Frame = { p: 1; s: string; k: MsgKind; i: number; n: number; d: string; to?: string };

/** The framing over one channel: fragments out (with a queue while not joined), reassembly in. */
class Wire {
  private readonly ch: PairingChannelLike;
  private readonly out: Frame[] = [];
  private readonly parts = new Map<string, { n: number; got: Map<number, string> }>();
  private readonly offs: (() => void)[] = [];

  constructor(t: PairingTransport, name: string, shard: string | undefined, private readonly pid: string, onMessage: (k: MsgKind, bytes: Bytes, from: string, user: string | null, to: string | undefined) => void) {
    this.ch = t.channel(name, shard !== undefined ? { shard } : {});
    this.offs.push(
      this.ch.subscribe((m) => {
        const f = m.data as Partial<Frame>;
        if (typeof f !== "object" || f === null || f.p !== 1 || f.s !== pid || !(KINDS as readonly string[]).includes(f.k as string)) return;
        if (!Number.isInteger(f.n) || !Number.isInteger(f.i) || f.n! < 1 || f.n! > MAX_FRAGMENTS || f.i! < 0 || f.i! >= f.n! || typeof f.d !== "string" || f.d.length > FRAGMENT_CHARS) return;
        const key = `${m.from}|${f.k}`;
        let e = this.parts.get(key);
        if (!e || e.n !== f.n) this.parts.set(key, (e = { n: f.n!, got: new Map() }));
        e.got.set(f.i!, f.d);
        if (e.got.size < e.n) return;
        this.parts.delete(key);
        let joined = "";
        for (let i = 0; i < e.n; i++) joined += e.got.get(i)!;
        let bytes: Bytes;
        try {
          bytes = fromBase64url(joined);
        } catch {
          return;
        }
        onMessage(f.k as MsgKind, bytes, m.from, m.user, f.to);
      }),
      this.ch.onChange(() => this.flush()),
    );
  }

  self(): string | null {
    try {
      return this.ch.self();
    } catch {
      return null;
    }
  }

  send(k: MsgKind, bytes: Uint8Array, to?: string): void {
    const d = base64url(bytes);
    const n = Math.max(1, Math.ceil(d.length / FRAGMENT_CHARS));
    if (n > MAX_FRAGMENTS) throw pairingFailed("protocol");
    for (let i = 0; i < n; i++) this.out.push({ p: 1, s: this.pid, k, i, n, d: d.slice(i * FRAGMENT_CHARS, (i + 1) * FRAGMENT_CHARS), ...(to !== undefined ? { to } : {}) });
    this.flush();
  }

  /** Nothing queued (still waiting to be joined). */
  idle(): boolean {
    return this.out.length === 0;
  }

  flush(): void {
    while (this.out.length > 0) {
      let ok = false;
      try {
        ok = this.ch.publish(this.out[0]);
      } catch {
        ok = false;
      }
      if (!ok) return;
      this.out.shift();
    }
  }

  close(): void {
    for (const off of this.offs.splice(0)) {
      try {
        off();
      } catch {
        // nothing
      }
    }
    try {
      this.ch.leave();
    } catch {
      // nothing
    }
  }
}

// ------------------------------------------------------------------------------------------ key schedule

type Session = { e2n: Bytes; n2e: Bytes; confirm: Bytes; sas: PairingSas; t: Bytes };

const helloInfo = (hello: Uint8Array): Bytes => sha256(concat(utf8(L("hello-info")), Uint8Array.of(0), hello));

function schedule(exported: Uint8Array, qrSecret: Uint8Array, t: Uint8Array): Session {
  const prk = hkdfExtract(qrSecret, exported);
  try {
    const x = (label: string, n: number) => hkdfExpand(prk, concat(utf8(L(label)), Uint8Array.of(0), t), n);
    const sasBytes = x("sas", 10);
    const sas = sasOf(sasBytes);
    zeroize(sasBytes);
    return { e2n: x("e2n", 32), n2e: x("n2e", 32), confirm: x("confirm", 32), sas, t: new Uint8Array(t) };
  } finally {
    zeroize(prk);
  }
}

const zeroizeSession = (s: Session | undefined) => {
  if (s) zeroize(s.e2n, s.n2e, s.confirm);
};

const okMac = (s: Session): Bytes => hmacSha256(s.confirm, concat(utf8(L("ok")), Uint8Array.of(0), s.t));
const iv = (n: number): Bytes => {
  const b = new Uint8Array(12);
  b[11] = n;
  return b;
};
const aadOf = (s: Session, what: string): Bytes => concat(s.t, Uint8Array.of(0), utf8(L(what)));

// -------------------------------------------------------------------------------------------------- QR

/** What a QR says (parsed, not yet authenticated: `hello` must match `commit`). */
type QrData = { userId: string; pid: string; suite: SignatureSuite; expiresAt: number; qrSecret: Bytes; commit: Bytes };

function encodeQr(q: QrData): string {
  return `${QR_PREFIX}${q.pid}:${q.expiresAt}:${q.suite === "pq-hybrid" ? "p" : "c"}:${base64url(q.qrSecret)}:${base64url(q.commit)}:${encodeURIComponent(q.userId)}`;
}

function parseQr(qr: string): QrData {
  if (typeof qr !== "string" || !qr.startsWith(QR_PREFIX)) throw invalidInput("qr", "format");
  const parts = qr.slice(QR_PREFIX.length).split(":");
  if (parts.length !== 6) throw invalidInput("qr", "format");
  const [pid, exp, suite, secret, commit, user] = parts as [string, string, string, string, string, string];
  if (!PID.test(pid) || !/^[1-9][0-9]{0,15}$/.test(exp) || (suite !== "c" && suite !== "p")) throw invalidInput("qr", "format");
  let userId: string;
  try {
    userId = decodeURIComponent(user);
  } catch {
    throw invalidInput("qr", "format");
  }
  let qrSecret: Bytes;
  let c: Bytes;
  try {
    qrSecret = fromBase64url(secret);
    c = fromBase64url(commit);
  } catch {
    throw invalidInput("qr", "format");
  }
  const expiresAt = Number(exp);
  if (qrSecret.length !== 32 || c.length !== 32 || userId.length === 0 || !Number.isSafeInteger(expiresAt)) throw invalidInput("qr", "format");
  return { userId, pid, suite: suite === "p" ? "pq-hybrid" : "classic", expiresAt, qrSecret, commit: c };
}

const qrFields = (q: QrData) => ({ userId: q.userId, pid: q.pid, suite: q.suite, expiresAt: q.expiresAt, commit: q.commit });

// ------------------------------------------------------------------------------------------- the handles

/** Where a session is. */
export type PairingState = "waiting" | "comparing" | "confirmed" | "transferring" | "done" | "failed";

export interface PairingSession<R> {
  /** Resolves when both sides derived the keys: show it, and ask the user whether the other screen shows the same. */
  readonly sas: Promise<PairingSas>;
  /** The user's answer: `true` (the codes match) lets the session go on; `false` stops it (`sas`) on both sides. */
  confirm(match: boolean): void;
  /** Stops the session (`aborted`). */
  cancel(): void;
  readonly result: Promise<R>;
  state(): PairingState;
}

type Common = {
  transport: PairingTransport;
  /** The shard whose sockets carry the channel (default: the client's default shard). Both devices use the same. */
  shard?: string;
  /** The signed-in user (both devices). */
  userId: string;
  now?: () => number;
  sessionTtlMs?: number;
  maxAttempts?: number;
};

/** What the new device ends with. */
export type PairedDevice = {
  umk: Bytes;
  device: DeviceSecrets;
  /** The `add_device` link the other device appended, and the head it returned. */
  link: SignedLink;
  head: ChainRef;
};

/** The base of both sides: deadlines, attempts, the promises, cleanup. */
abstract class Side<R> implements PairingSession<R> {
  readonly sas: Promise<PairingSas>;
  readonly result: Promise<R>;
  protected st: PairingState = "waiting";
  protected wire!: Wire;
  protected session: Session | undefined;
  protected localOk = false;
  private attempts = 0;
  private readonly maxAttempts: number;
  protected readonly now: () => number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private resolveSas!: (s: PairingSas) => void;
  private rejectSas!: (e: unknown) => void;
  private resolveResult!: (r: R) => void;
  private rejectResult!: (e: unknown) => void;

  constructor(o: Common) {
    this.now = o.now ?? Date.now;
    this.maxAttempts = o.maxAttempts ?? PAIRING_DEFAULTS.maxAttempts;
    this.sas = new Promise<PairingSas>((res, rej) => {
      this.resolveSas = res;
      this.rejectSas = rej;
    });
    this.result = new Promise<R>((res, rej) => {
      this.resolveResult = res;
      this.rejectResult = rej;
    });
    // A caller that only awaits `result` never sees an unhandled rejection of `sas` (and vice versa).
    this.sas.catch(() => undefined);
    this.result.catch(() => undefined);
  }

  state(): PairingState {
    return this.st;
  }

  protected deadline(at: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.fail("expired", true), Math.max(0, at - this.now()));
  }

  protected showSas(s: Session): void {
    this.session = s;
    this.st = "comparing";
    this.resolveSas(s.sas);
  }

  /** A message that did not authenticate (or was malformed): counted; past the limit the session stops. */
  protected strike(): void {
    if (++this.attempts >= this.maxAttempts) this.fail("attempts", true);
  }

  protected finish(r: R): void {
    if (this.st === "failed" || this.st === "done") return;
    this.st = "done";
    this.cleanup();
    this.resolveResult(r);
  }

  protected fail(reason: E2eePairingReason, tell: boolean): void {
    if (this.st === "failed" || this.st === "done") return;
    if (tell) {
      try {
        this.wire.send("abort", enc("abort", ABORT, { reason }));
      } catch {
        // best effort
      }
    }
    this.st = "failed";
    this.cleanup();
    const e = pairingFailed(reason);
    this.rejectSas(e);
    this.rejectResult(e);
  }

  confirm(match: boolean): void {
    if (this.st !== "comparing") return;
    if (match !== true) return this.fail("sas", true);
    this.localOk = true;
    this.st = "confirmed";
    this.onConfirmed();
  }

  cancel(): void {
    this.fail("aborted", true);
  }

  protected abstract onConfirmed(): void;
  protected abstract zeroizeOwn(): void;

  private cleanup(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    zeroizeSession(this.session);
    this.zeroizeOwn();
    this.wire?.close();
  }
}

// ----------------------------------------------------------------------------------------- new device (N)

export type StartPairingInput = Common & {
  /** The user's suite (their sigchain's Master Identity Key suite): the KEM and device keys follow it. */
  suite: SignatureSuite;
  device?: { deviceId?: string; name?: string };
  /**
   * The user's VERIFIED sigchain state, fetched fresh when the Master Key arrives: it must derive that chain's keys,
   * and the `add_device` must sit right after its head.
   */
  verifiedUser: () => Promise<UserChainState> | UserChainState;
  ttlMs?: number;
};

class NewDevice extends Side<PairedDevice> {
  readonly qr: string;
  readonly expiresAt: number;
  private readonly q: QrData;
  private readonly hello: Bytes;
  private readonly kem: { publicKey: Bytes; secretKey: Bytes };
  private device: DeviceSecrets | null;
  private bound: string | null = null;
  private umk: Bytes | null = null;
  private body: Bytes | null = null;
  private masterSig: Bytes | null = null;
  private cosig: Bytes | null = null;

  constructor(private readonly o: StartPairingInput) {
    super(o);
    if (o.suite !== "classic" && o.suite !== "pq-hybrid") throw invalidInput("pairing", "suite");
    if (typeof o.verifiedUser !== "function") throw invalidInput("pairing", "type");
    const pid = base64url(randomBytes(16));
    this.expiresAt = this.now() + (o.ttlMs ?? PAIRING_DEFAULTS.ttlMs);
    this.kem = generateHpkeKeyPair(hpkeSuiteOf(kemForSuite(o.suite)));
    this.device = newDevice(o.suite, o.device ?? {});
    const d = this.device;
    this.hello = enc("hello", HELLO, {
      userId: o.userId,
      pid,
      suite: o.suite,
      expiresAt: this.expiresAt,
      kemPublicKey: this.kem.publicKey,
      nonce: randomBytes(32),
      device: { deviceId: d.deviceId, name: d.name, signingKey: { suite: d.signing.suite, publicKey: d.signing.publicKey }, encKey: { kem: d.enc.kem, publicKey: d.enc.publicKey } },
    });
    this.q = { userId: o.userId, pid, suite: o.suite, expiresAt: this.expiresAt, qrSecret: randomBytes(32), commit: sha256(this.hello) };
    this.qr = encodeQr(this.q);
    this.wire = new Wire(o.transport, pairingChannelName(o.userId, pid), o.shard, pid, (k, b, from, user, to) => this.on(k, b, from, user, to));
    this.deadline(this.expiresAt);
  }

  private on(k: MsgKind, b: Bytes, from: string, user: string | null, to: string | undefined): void {
    if (this.st === "failed" || this.st === "done") return;
    if (user !== this.o.userId) return; // only the user's own sockets are let in; anything else is noise
    if (k === "abort") {
      if (from === this.bound) this.fail(this.abortReason(b), false);
      return;
    }
    if (k === "ask") {
      // Once bound to one scanner, any other asker is told this QR is used (single use).
      if (this.bound !== null && from !== this.bound) return void this.wire.send("abort", enc("abort", ABORT, { reason: "used" }), from);
      return void this.wire.send("hello", this.hello);
    }
    if (k === "kem") return this.onKem(b, from);
    if (from !== this.bound) return this.strike();
    if (k === "xfer") return void this.onXfer(b);
    if (k === "done") return this.onDone(b);
    this.strike();
  }

  private abortReason(b: Bytes): E2eePairingReason {
    try {
      const r = dec<{ reason: E2eePairingReason }>("abort", ABORT, b).reason;
      return r === "sas" ? "sas" : r === "identity" ? "identity" : "aborted";
    } catch {
      return "aborted";
    }
  }

  private onKem(b: Bytes, from: string): void {
    if (this.bound !== null) return void (from === this.bound ? this.strike() : this.wire.send("abort", enc("abort", ABORT, { reason: "used" }), from));
    if (this.now() > this.expiresAt) return this.fail("expired", true);
    let exported: Bytes;
    try {
      const m = dec<{ pid: string; enc: Bytes; nonce: Bytes }>("kem", KEM, b);
      if (m.pid !== this.q.pid) throw pairingFailed("protocol");
      const ctx = setupBaseR(hpkeSuiteOf(kemForSuite(this.q.suite)), m.enc, this.kem.secretKey, { info: helloInfo(this.hello) });
      exported = ctx.export(utf8(L("secret")), 32);
      ctx.destroy();
    } catch {
      return this.strike();
    }
    this.bound = from;
    const t = sha256(enc("transcript", TRANSCRIPT, { qr: qrFields(this.q), hello: this.hello, kem: b }));
    const s = schedule(exported, this.q.qrSecret, t);
    zeroize(exported, this.kem.secretKey, this.q.qrSecret);
    this.deadline(this.now() + (this.o.sessionTtlMs ?? PAIRING_DEFAULTS.sessionTtlMs));
    this.showSas(s);
  }

  protected onConfirmed(): void {
    // The user saw the same code on both screens: tell E (key confirmation), and wait for the Master Key.
    this.wire.send("ok", okMac(this.session!));
  }

  private async onXfer(b: Bytes): Promise<void> {
    if (this.st !== "confirmed" || !this.session || this.umk) return this.strike();
    let x: { umk: Bytes; body: Bytes; masterSig: Bytes };
    try {
      const plain = await aesGcmDecrypt(this.session.e2n, iv(1), b, aadOf(this.session, "xfer"));
      x = dec("xfer", XFER, plain);
      zeroize(plain);
    } catch {
      return this.strike();
    }
    if (this.st !== "confirmed") return zeroize(x.umk);
    this.st = "transferring";
    let id: UnlockedIdentity | null = null;
    try {
      const state = await this.o.verifiedUser();
      id = identityFor(x.umk, state);
      if (!id) {
        zeroize(x.umk);
        return this.fail("identity", true);
      }
      const d = this.device!;
      const sig = signLinkBody("user", x.body, { suite: d.signing.suite, secretKey: d.signing.secretKey });
      const link: SignedLink = { body: x.body, sigs: [x.masterSig, sig] };
      if (!this.isOwnAddDevice(link, state)) {
        zeroize(x.umk);
        return this.fail("protocol", true);
      }
      this.umk = x.umk;
      this.body = x.body;
      this.masterSig = x.masterSig;
      this.cosig = sig;
      const ct = await aesGcmEncrypt(this.session.n2e, iv(1), enc("cosig", COSIG, { sig }), aadOf(this.session, "cosig"));
      this.wire.send("cosig", ct);
    } catch {
      zeroize(x.umk);
      this.fail("protocol", true);
    } finally {
      zeroizeIdentity(id);
    }
  }

  /** The link is exactly the `add_device` of this device's keys, right after the verified head, signed by the master and this device. */
  private isOwnAddDevice(link: SignedLink, s: UserChainState): boolean {
    try {
      const p = parseSigchainLink(link, "user");
      const e = p.event;
      const d = this.device!;
      if (p.entity !== this.o.userId || e.type !== "add_device" || p.chainGen !== s.chainGen || p.seq !== s.seq + 1 || !p.prevHash || !constantTimeEqual(p.prevHash, s.head)) return false;
      const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && constantTimeEqual(a, b);
      if (e.deviceId !== d.deviceId || e.signingKey.suite !== d.signing.suite || !same(e.signingKey.publicKey, d.signing.publicKey)) return false;
      if (!e.encKey || e.encKey.kem !== d.enc.kem || !same(e.encKey.publicKey, d.enc.publicKey)) return false;
      return linkSignedBy(p, [s.masterKey, { suite: d.signing.suite, publicKey: d.signing.publicKey }]);
    } catch {
      return false;
    }
  }

  private onDone(b: Bytes): void {
    void (async () => {
      if (this.st !== "transferring" || !this.session || !this.umk || !this.body) return this.strike();
      let head: ChainRef;
      try {
        const plain = await aesGcmDecrypt(this.session.e2n, iv(2), b, aadOf(this.session, "done"));
        head = dec<ChainRef>("done", DONE, plain);
      } catch {
        return this.strike();
      }
      const link: SignedLink = { body: this.body, sigs: [this.masterSig!, this.cosig!] };
      const umk = this.umk;
      const device = this.device!;
      this.umk = null;
      this.device = null;
      this.finish({ umk, device, link, head });
    })();
  }

  protected zeroizeOwn(): void {
    zeroize(this.kem.secretKey, this.q.qrSecret, this.umk ?? undefined);
    zeroizeDevice(this.device);
    this.device = null;
    this.umk = null;
  }
}

/**
 * The new device's side: shows `qr` (and `expiresAt`), then the SAS once the other device scanned it; `confirm(true)`
 * when the user says both screens match. `result`: the Master Key, this device's keys (keep both in a local slot)
 * and the `add_device` link the other device appended.
 */
export function startPairing(o: StartPairingInput): PairingSession<PairedDevice> & { readonly qr: string; readonly expiresAt: number } {
  return new NewDevice(o);
}

// ----------------------------------------------------------------------------------- unlocked device (E)

export type JoinPairingInput = Common & {
  /** What the camera read. */
  qr: string;
  /** This device's unlocked Master Key (copied; the caller keeps its own). */
  umk: Uint8Array;
  /** The user's VERIFIED sigchain state: its head is where the `add_device` goes, its keys what `umk` must derive. */
  state: UserChainState;
  /** Appends the co-signed link (the app's mutation, `E2ee.appendUserLink`); returns the new head. */
  append: (link: SignedLink) => Promise<ChainRef> | ChainRef;
  askIntervalMs?: number;
};

/** What the unlocked device ends with: the link it appended for the new device. */
export type PairingAdded = { link: SignedLink; head: ChainRef; deviceId: string; deviceName?: string };

type HelloData = { userId: string; pid: string; suite: SignatureSuite; expiresAt: number; kemPublicKey: Bytes; nonce: Bytes; device: { deviceId: string; name?: string; signingKey: { suite: SignatureSuite; publicKey: Bytes }; encKey: { kem: "x25519" | "x-wing"; publicKey: Bytes } } };

class UnlockedDevice extends Side<PairingAdded> {
  private readonly q: QrData;
  private id: UnlockedIdentity | null;
  /** This side's own copy of the Master Key (the caller may wipe theirs), zeroized at the end. */
  private readonly umk: Bytes;
  private hello: HelloData | null = null;
  private okSeen = false;
  private body: Bytes | null = null;
  private masterSig: Bytes | null = null;
  private asker: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly o: JoinPairingInput) {
    super(o);
    this.q = parseQr(o.qr);
    if (this.q.userId !== o.userId) throw pairingFailed("identity");
    if (this.now() > this.q.expiresAt) throw pairingFailed("expired");
    if (this.q.suite !== o.state.masterKey.suite) throw pairingFailed("identity");
    this.id = identityFor(o.umk, o.state);
    if (!this.id) throw invalidInput("key", "mismatch");
    this.umk = new Uint8Array(o.umk);
    this.wire = new Wire(o.transport, pairingChannelName(o.userId, this.q.pid), o.shard, this.q.pid, (k, b, from, user, to) => this.on(k, b, from, user, to));
    this.deadline(this.q.expiresAt);
    const ask = () => {
      if (this.st === "waiting" && !this.hello && this.wire.idle()) this.wire.send("ask", new Uint8Array(0));
    };
    ask();
    this.asker = setInterval(ask, o.askIntervalMs ?? PAIRING_DEFAULTS.askIntervalMs);
  }

  private bound: string | null = null;

  private on(k: MsgKind, b: Bytes, from: string, user: string | null, to: string | undefined): void {
    if (this.st === "failed" || this.st === "done") return;
    if (user !== this.o.userId) return;
    const me = this.wire.self();
    if (k === "abort") {
      // An abort addressed to another socket is not ours; one from the peer (or addressed to us) ends the session.
      if (to !== undefined ? to === me : from === this.bound) {
        let reason: E2eePairingReason = "aborted";
        try {
          const r = dec<{ reason: string }>("abort", ABORT, b).reason;
          reason = r === "used" ? "used" : r === "sas" ? "sas" : r === "identity" ? "identity" : "aborted";
        } catch {
          // stays "aborted"
        }
        this.fail(reason, false);
      }
      return;
    }
    if (k === "hello") return this.onHello(b, from);
    if (from !== this.bound) return;
    if (k === "ok") return this.onOk(b);
    if (k === "cosig") return void this.onCosig(b);
    this.strike();
  }

  private onHello(b: Bytes, from: string): void {
    if (this.hello) return;
    // The QR binds the hello: anything else (the server's own keys) is refused here.
    if (!constantTimeEqual(sha256(b), this.q.commit)) return this.strike();
    let h: HelloData;
    try {
      h = dec<HelloData>("hello", HELLO, b);
    } catch {
      return this.strike();
    }
    if (h.userId !== this.q.userId || h.pid !== this.q.pid || h.suite !== this.q.suite || h.expiresAt !== this.q.expiresAt) return this.strike();
    if (h.device.signingKey.suite !== this.q.suite || h.device.encKey.kem !== kemForSuite(this.q.suite)) return this.fail("protocol", true);
    this.hello = h;
    this.bound = from;
    if (this.asker) clearInterval(this.asker);
    this.asker = null;
    this.deadline(this.now() + (this.o.sessionTtlMs ?? PAIRING_DEFAULTS.sessionTtlMs));
    const { enc: kemEnc, context } = setupBaseS(hpkeSuiteOf(kemForSuite(this.q.suite)), h.kemPublicKey, { info: helloInfo(b) });
    const exported = context.export(utf8(L("secret")), 32);
    context.destroy();
    const kemMsg = enc("kem", KEM, { pid: this.q.pid, enc: kemEnc, nonce: randomBytes(32) });
    const t = sha256(enc("transcript", TRANSCRIPT, { qr: qrFields(this.q), hello: b, kem: kemMsg }));
    const s = schedule(exported, this.q.qrSecret, t);
    zeroize(exported, this.q.qrSecret);
    this.wire.send("kem", kemMsg);
    this.showSas(s);
  }

  private onOk(b: Bytes): void {
    if (!this.session || this.okSeen) return this.strike();
    if (b.length !== 32 || !constantTimeEqual(b, okMac(this.session))) return this.strike();
    this.okSeen = true;
    void this.maybeSend();
  }

  protected onConfirmed(): void {
    void this.maybeSend();
  }

  /** Only when BOTH users confirmed (this one locally, the other by its `ok`): the Master Key goes out. */
  private async maybeSend(): Promise<void> {
    if (!this.localOk || !this.okSeen || this.body || this.st !== "confirmed" || !this.session || !this.hello || !this.id) return;
    try {
      await this.send();
    } catch {
      this.fail("protocol", true);
    }
  }

  private async send(): Promise<void> {
    const s = this.o.state;
    const session = this.session!;
    const id = this.id!;
    const h = this.hello!;
    const dev = h.device;
    const body = linkBody({
      chain: "user",
      entity: this.o.userId,
      chainGen: s.chainGen,
      seq: s.seq + 1,
      prevHash: s.head,
      time: this.now(),
      event: { type: "add_device", deviceId: dev.deviceId, signingKey: dev.signingKey, encKey: dev.encKey, ...(dev.name !== undefined ? { name: dev.name } : {}) },
      signers: [s.masterKey, dev.signingKey],
    });
    const masterSig = signLinkBody("user", body, { suite: id.master.suite, secretKey: id.master.secretKey });
    this.body = body;
    this.masterSig = masterSig;
    this.st = "transferring";
    const plain = enc("xfer", XFER, { umk: this.umk, body, masterSig });
    try {
      const ct = await aesGcmEncrypt(session.e2n, iv(1), plain, aadOf(session, "xfer"));
      this.wire.send("xfer", ct);
    } finally {
      zeroize(plain);
    }
  }

  private async onCosig(b: Bytes): Promise<void> {
    if (this.st !== "transferring" || !this.session || !this.body || !this.masterSig || !this.hello) return this.strike();
    let sig: Bytes;
    try {
      const plain = await aesGcmDecrypt(this.session.n2e, iv(1), b, aadOf(this.session, "cosig"));
      sig = dec<{ sig: Bytes }>("cosig", COSIG, plain).sig;
    } catch {
      return this.strike();
    }
    const link: SignedLink = { body: this.body, sigs: [this.masterSig, sig] };
    try {
      if (!linkSignedBy(parseSigchainLink(link, "user"), [this.o.state.masterKey, this.hello.device.signingKey])) return this.strike();
    } catch {
      return this.strike();
    }
    let head: ChainRef;
    try {
      head = await this.o.append(link);
      const ref = { chainGen: head.chainGen, seq: head.seq, hash: new Uint8Array(head.hash) };
      const ct = await aesGcmEncrypt(this.session.e2n, iv(2), enc("done", DONE, ref), aadOf(this.session, "done"));
      this.wire.send("done", ct);
      head = ref;
    } catch {
      return this.fail("append", true);
    }
    this.finish({ link, head, deviceId: this.hello.device.deviceId, ...(this.hello.device.name !== undefined ? { deviceName: this.hello.device.name } : {}) });
  }

  protected zeroizeOwn(): void {
    if (this.asker) clearInterval(this.asker);
    this.asker = null;
    zeroize(this.q.qrSecret, this.umk);
    zeroizeIdentity(this.id);
    this.id = null;
  }
}

/**
 * The unlocked device's side: from the scanned `qr`, joins the session, shows the SAS; `confirm(true)` when the user
 * says both screens match. Nothing secret leaves before both users confirmed. `result`: the appended `add_device`.
 * A QR of another user or suite, or already expired, throws `E2eePairingFailed` right away.
 */
export function joinPairing(o: JoinPairingInput): PairingSession<PairingAdded> {
  return new UnlockedDevice(o);
}
