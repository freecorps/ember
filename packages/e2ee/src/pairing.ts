/**
 * Device-to-device pairing (docs/design/e2ee.md §6.1.4): a NEW device gets the User Master Key from a device that is
 * already unlocked, by QR code and a short authentication string (SAS), over the shard's ephemeral channels
 * (feature `ephemeral`: messages broadcast in memory, no row in SQLite, no version). The server only relays; it never
 * sees a key, and a server that tampers with the messages is caught (the QR, the key confirmation or the SAS).
 *
 * ## Protocol (v1)
 * Both devices are signed in as the same user; the channel `e2ee-pair:<userId>:<pairingId>` lets in only that user's
 * sockets (`pairingChannel()` in `defineApp({ channels })`).
 * 1. N (new device) draws an ephemeral KEM key pair (X25519, or X-Wing with `pq-hybrid`), a 32-byte random `r_N`, a
 *    32-byte QR secret and its own device keys, and shows the QR:
 *    `ember-pair:1:<pairingId>:<expiresAt>:<suite>:<qrSecret>:<commit>:<user>` with `commit = SHA-256(hello)`, where
 *    `hello` is the canonical encoding of `(userId, pairingId, suite, expiresAt, kemPublicKey, rCommit, device keys)`
 *    and `rCommit = SHA-256(label ‖ r_N)`. The QR (an authentic, out-of-band channel) binds N's keys and `rCommit`; it
 *    never travels through the server.
 * 2. E (unlocked device) scans it, joins the channel and asks; N answers with `hello`; E checks it against `commit`
 *    (constant time) and encapsulates to N's KEM key (RFC 9180 HPKE base mode, info = `SHA-256(label ‖ hello)`), and
 *    sends `kem = (pairingId, enc)`: nothing else, no free bytes.
 * 3. N binds the FIRST `kem` that opens (one per session) and only then reveals `r_N` (`reveal`); E checks it against
 *    `rCommit` (constant time). Both derive, from the HPKE exporter secret and the QR secret, over the WHOLE transcript
 *    `T = SHA-256(qr ‖ hello ‖ kem ‖ r_N)`: `prk = HKDF-Extract(salt = qrSecret, exported)`, then two directional
 *    AES-256-GCM keys, a confirmation key and the SAS (6 digits and 6 emoji), each `HKDF-Expand(prk, label ‖ T)`. Both
 *    screens show the SAS.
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
 * - Someone who also saw the QR (a photo over the shoulder) and MITMs (it holds E's `kem` and gives N one of its own):
 *   E encapsulated to N's real key, so the attacker cannot learn E's secret, and it must fix its `kem` before it knows
 *   `r_N` (commit-then-reveal), while E's SAS only exists once `r_N` is out. It cannot grind N's code. What it gets is
 *   ONE try per time E reads the QR (each `joinPairing` draws a fresh encapsulation, so a fresh E code) at making the
 *   two 6-digit codes agree (10⁻⁶ ≈ 2⁻²⁰; 2⁻³⁶ for the emoji): a relay that fixed N on its own `kem` gets a new try
 *   every time E reads the SAME QR again, until `expiresAt + clockSkewMs`. So an app must NOT call `joinPairing` again
 *   in silence with the same QR after an error: ask the user to start over on the new device (a new QR). Before v1
 *   shipped, `kem` carried a free nonce and the SAS covered no reveal, so such an attacker could vary the nonce until
 *   N's digits matched E's (about 10⁶ HKDF calls, under a second): that is why the reveal exists. Users who see two
 *   different codes stop (`sas`).
 * - A brand-new device has no pin: it checks the Master Key against the chain the SERVER serves (trust on first use).
 *   Against a server that also saw the QR and forges a whole chain for the user, the SAS comparison is the only
 *   authentication of the other device; a mismatch the user confirms anyway is not caught (the fingerprint of the
 *   chain, `rootKeyId`, can be compared later, as for any first contact).
 * - Replay: a QR expires (`ttlMs`, default 2 minutes), its session runs once (a second asker is told `used`), and
 *   after `maxAttempts` messages that do not authenticate, it stops (`attempts`). A recorded `kem` does not fit a new
 *   QR (new nonce, KEM key and QR secret).
 * Every failure is `E2eePairingFailed { reason }`, never anything secret. Keys, the QR secret and every derived key are
 * zeroized when the session ends.
 *
 * ## Ending once the link may be in the chain (no phantom device)
 * From the moment N's co-signature leaves, E's `append` may commit the link whatever happens to the channel, so
 * neither side reports a failure it has not reconciled:
 * - E: once `append` resolves, the result is the added device, whatever happens to `done` (a `done` that cannot be
 *   prepared or sent, a later cancel or deadline). While `append` is pending, `cancel()`, the deadline, a peer's
 *   `abort` or the attempt limit wait for its outcome and never send `abort` as if the link were refused: the session
 *   resolves (committed) or fails with the requested reason (refused). The Master Key copy is wiped when the link is
 *   handed to `append`. The app's `append` must time out on its own: nothing here bounds it (an `append` that never
 *   settles keeps E's session, not the Master Key, open).
 * - N: after the co-signature, `done` completes it. At the deadline, or on the peer's `abort`, N reconciles: it
 *   re-reads the verified chain (`verifiedUser`, every read bounded by the `reconcileMs` window) until it finds the
 *   exact link (`complete`). A miss is never taken as proof of absence, not even after the peer's `abort`: E's
 *   `append` may have failed ambiguously (the app's timeout, a dropped connection) and still commit, a replica may lag,
 *   and the `abort` itself is not authenticated. So once its co-signature left, N never fails: when the window ends
 *   without finding the link, or on `cancel()` / any other failure, `result` resolves `{ status: "unknown" }` with the
 *   Master Key, the device keys and the link handed to the caller (session secrets wiped): keep them until
 *   `pairedLinkInChain(result, verifiedState)` on a later verified state says whether the device is in the chain
 *   (a `null` there means absent only against an honest server whose read follows the commit).
 * - E: an `append` that rejects ends E with `append` (or the requested ending): "not confirmed", not "refused", when
 *   the app's `append` rejects on a timeout or a dropped connection. Make it reject only on a definitive refusal when
 *   possible, and have the UI check the device list after an `append` failure.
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
import { linkBody, linkRef, linkSignedBy, parseSigchainLink, signLinkBody, type ChainRef, type SignedLink, type UserChainState } from "./sigchain.ts";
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
  /**
   * How far the scanning device's clock may run ahead of the new device's: it refuses a QR only when its own clock is
   * past `expiresAt + clockSkewMs` (the new device enforces its own expiry with its own clock, exactly).
   */
  clockSkewMs: 30_000,
  /** How long the new device keeps re-reading the chain once the link may have been appended (see the module comment). */
  reconcileMs: 15_000,
  /** The pause between two of those reads. */
  reconcileIntervalMs: 1_000,
});
export const PAIRING_CHANNEL_PREFIX = "e2ee-pair:";
const QR_PREFIX = "ember-pair:1:";
const PID = /^[A-Za-z0-9_-]{22}$/;
const FRAGMENT_CHARS = 3000;
const MAX_FRAGMENTS = 4;
const KINDS = ["ask", "hello", "kem", "reveal", "ok", "xfer", "cosig", "done", "abort"] as const;
type MsgKind = (typeof KINDS)[number];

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
const REVEAL: Kind = { struct: [["pid", "str"], ["r", "hash"]] };
const QR: Kind = { struct: [["userId", "id"], ["pid", "str"], ["suite", { enum: SUITES }], ["expiresAt", "u64"], ["commit", "hash"]] };
const TRANSCRIPT: Kind = { struct: [["qr", QR], ["hello", "bytes"], ["kem", "bytes"], ["r", "hash"]] };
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
  private readonly idleWaiters: (() => void)[] = [];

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

  /** Calls `cb` once everything queued so far was published (right away when nothing is queued). */
  whenIdle(cb: () => void): void {
    if (this.idle()) return cb();
    this.idleWaiters.push(cb);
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
    for (const cb of this.idleWaiters.splice(0)) cb();
  }

  close(): void {
    this.idleWaiters.length = 0;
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
/** N's commitment to `r_N`, in the hello (so in the QR). */
const rCommitOf = (r: Uint8Array): Bytes => sha256(concat(utf8(L("r-commit")), Uint8Array.of(0), r));
const transcriptOf = (q: QrData, hello: Uint8Array, kem: Uint8Array, r: Uint8Array): Bytes => sha256(enc("transcript", TRANSCRIPT, { qr: qrFields(q), hello, kem, r }));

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

/** What the new device ends with when the link is known to be in the chain. */
export type PairedDevice = {
  status: "complete";
  umk: Bytes;
  device: DeviceSecrets;
  /** The `add_device` link the other device appended, and the head it returned. */
  link: SignedLink;
  head: ChainRef;
};
/**
 * The co-signature left but whether the link reached the chain could not be told (no `done`, the chain re-read until
 * `reconcileMs` without finding it, or the session ended): the device may be in the chain. Keep `umk` and `device`
 * (zeroize them yourself if you drop them) until `pairedLinkInChain(this, verifiedState)` answers: a `ChainRef` is a
 * paired device; null on a chain read after the other device's session ended means it never was.
 */
export type PairingUnknown = { status: "unknown"; umk: Bytes; device: DeviceSecrets; link: SignedLink };
export type PairingOutcome = PairedDevice | PairingUnknown;

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && constantTimeEqual(a, b);

/**
 * Whether a VERIFIED chain holds exactly this pairing's `add_device` (this device, these keys, at that position: only
 * this device's key could co-sign it): its ref, or null.
 */
export function pairedLinkInChain(r: { link: SignedLink; device: DeviceSecrets }, s: UserChainState): ChainRef | null {
  try {
    const p = parseSigchainLink(r.link, "user");
    const d = r.device;
    const dev = s.devices.get(d.deviceId);
    if (!dev || dev.revoked || s.chainGen !== p.chainGen || dev.addedSeq !== p.seq) return null;
    if (dev.signingKey.suite !== d.signing.suite || !sameBytes(dev.signingKey.publicKey, d.signing.publicKey)) return null;
    if (dev.encKey?.kem !== d.enc.kem || !sameBytes(dev.encKey.publicKey, d.enc.publicKey)) return null;
    return linkRef(r.link, "user");
  } catch {
    return null;
  }
}

/** An optional duration or count: absent, or a positive safe integer. */
const positiveMs = (x: unknown): boolean => x === undefined || (Number.isSafeInteger(x) && (x as number) > 0);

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
  /** The current deadline (ms, on `now()`), or null before the first. */
  private deadlineAt: number | null = null;
  private resolveSas!: (s: PairingSas) => void;
  private rejectSas!: (e: unknown) => void;
  private resolveResult!: (r: R) => void;
  private rejectResult!: (e: unknown) => void;

  constructor(o: Common) {
    if (!positiveMs(o.sessionTtlMs) || !positiveMs(o.maxAttempts)) throw invalidInput("pairing", "range");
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
    this.deadlineAt = at;
    this.timer = setTimeout(() => this.onExpire(), Math.max(0, at - this.now()));
  }

  /**
   * Whether the current deadline has passed by the clock, whatever the timer says: checked after every await that
   * may outlive it (a slow `verifiedUser`, an encryption) before anything else goes out.
   */
  protected expired(): boolean {
    return this.deadlineAt !== null && this.now() >= this.deadlineAt;
  }

  /** The current deadline passed. */
  protected onExpire(): void {
    this.fail("expired", true);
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

  protected ended(): boolean {
    return this.st === "failed" || this.st === "done";
  }

  protected finish(r: R): void {
    if (this.ended()) return;
    this.st = "done";
    this.cleanup();
    this.resolveResult(r);
  }

  protected fail(reason: E2eePairingReason, tell: boolean): void {
    if (this.ended()) return;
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
   * and the `add_device` must sit right after its head. Also read again (bounded) to reconcile a co-signed link the
   * other device never confirmed (`done`): the pairing still completes if that exact link is in the chain. `signal`
   * aborts when the session ends (a read still in flight is no longer awaited).
   */
  verifiedUser: (o?: { signal?: AbortSignal }) => Promise<UserChainState> | UserChainState;
  ttlMs?: number;
  /** The reconciliation window (`PAIRING_DEFAULTS.reconcileMs`) and the pause between its reads. */
  reconcileMs?: number;
  reconcileIntervalMs?: number;
};

class NewDevice extends Side<PairingOutcome> {
  readonly qr: string;
  readonly expiresAt: number;
  private readonly q: QrData;
  private readonly hello: Bytes;
  private readonly kem: { publicKey: Bytes; secretKey: Bytes };
  /** `r_N`: committed in the hello, revealed once a `kem` is bound. */
  private readonly r: Bytes;
  private device: DeviceSecrets | null;
  private bound: string | null = null;
  /** The Master Key while the chain is checked (owned by the session: a cancel or the deadline wipes it). */
  private pendingUmk: Bytes | null = null;
  private umk: Bytes | null = null;
  private body: Bytes | null = null;
  private masterSig: Bytes | null = null;
  private cosig: Bytes | null = null;
  private cosigSent = false;
  private reconciling = false;
  /** The peer's `abort` after the co-signature (its `append` settled): the reason, or null. */
  private peerEnded: E2eePairingReason | null = null;
  private wake: (() => void) | null = null;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** Aborted when the session ends: ends a `reconcile()` in flight and tells `verifiedUser` to stop. */
  private readonly ending = new AbortController();

  constructor(private readonly o: StartPairingInput) {
    super(o);
    if (o.suite !== "classic" && o.suite !== "pq-hybrid") throw invalidInput("pairing", "suite");
    if (typeof o.verifiedUser !== "function") throw invalidInput("pairing", "type");
    if (!positiveMs(o.ttlMs) || !positiveMs(o.reconcileMs) || !positiveMs(o.reconcileIntervalMs)) throw invalidInput("pairing", "range");
    const pid = base64url(randomBytes(16));
    this.expiresAt = this.now() + (o.ttlMs ?? PAIRING_DEFAULTS.ttlMs);
    this.kem = generateHpkeKeyPair(hpkeSuiteOf(kemForSuite(o.suite)));
    this.r = randomBytes(32);
    this.device = newDevice(o.suite, o.device ?? {});
    const d = this.device;
    this.hello = enc("hello", HELLO, {
      userId: o.userId,
      pid,
      suite: o.suite,
      expiresAt: this.expiresAt,
      kemPublicKey: this.kem.publicKey,
      rCommit: rCommitOf(this.r),
      device: { deviceId: d.deviceId, name: d.name, signingKey: { suite: d.signing.suite, publicKey: d.signing.publicKey }, encKey: { kem: d.enc.kem, publicKey: d.enc.publicKey } },
    });
    this.q = { userId: o.userId, pid, suite: o.suite, expiresAt: this.expiresAt, qrSecret: randomBytes(32), commit: sha256(this.hello) };
    this.qr = encodeQr(this.q);
    this.wire = new Wire(o.transport, pairingChannelName(o.userId, pid), o.shard, pid, (k, b, from, user) => this.on(k, b, from, user));
    this.deadline(this.expiresAt);
  }

  private on(k: MsgKind, b: Bytes, from: string, user: string | null): void {
    if (this.ended()) return;
    if (user !== this.o.userId) return; // only the user's own sockets are let in; anything else is noise
    if (k === "abort") {
      if (from !== this.bound) return;
      const reason = this.abortReason(b);
      // After the co-signature, the peer's abort is like the deadline: the chain decides (see the module comment).
      if (this.mayBeCommitted()) {
        this.peerEnded = reason;
        this.wake?.();
        return void this.reconcile();
      }
      return this.fail(reason, false);
    }
    if (k === "ask") {
      // Once bound to one scanner, any other asker is told this QR is used (single use).
      if (this.bound !== null && from !== this.bound) return void this.wire.send("abort", enc("abort", ABORT, { reason: "used" }), from);
      return void this.wire.send("hello", this.hello);
    }
    if (k === "kem") return this.onKem(b, from);
    // Anything else from a socket that is not the peer could never authenticate: ignored, not counted (another
    // socket of the same user must not be able to end the session).
    if (from !== this.bound) return;
    if (k === "xfer") return void this.onXfer(b);
    if (k === "done") return this.onDone(b);
    this.strike();
  }

  private abortReason(b: Bytes): E2eePairingReason {
    try {
      const r = dec<{ reason: E2eePairingReason }>("abort", ABORT, b).reason;
      return r === "sas" ? "sas" : r === "identity" ? "identity" : r === "append" ? "append" : "aborted";
    } catch {
      return "aborted";
    }
  }

  private onKem(b: Bytes, from: string): void {
    if (this.bound !== null) {
      // A repeat from the peer is ignored (not an attack on the session); any other sender is told the QR is used.
      if (from !== this.bound) this.wire.send("abort", enc("abort", ABORT, { reason: "used" }), from);
      return;
    }
    if (this.now() > this.expiresAt) return this.fail("expired", true);
    let exported: Bytes;
    try {
      const m = dec<{ pid: string; enc: Bytes }>("kem", KEM, b);
      if (m.pid !== this.q.pid) throw pairingFailed("protocol");
      const ctx = setupBaseR(hpkeSuiteOf(kemForSuite(this.q.suite)), m.enc, this.kem.secretKey, { info: helloInfo(this.hello) });
      try {
        exported = ctx.export(utf8(L("secret")), 32);
      } finally {
        ctx.destroy();
      }
    } catch {
      return this.strike();
    }
    // The FIRST kem that opens is the session's, for good: only now does r_N go out, so whoever sent it chose it
    // without knowing r_N, and no later kem can move the SAS (commit-then-reveal: one try per session).
    this.bound = from;
    const s = schedule(exported, this.q.qrSecret, transcriptOf(this.q, this.hello, b, this.r));
    zeroize(exported, this.kem.secretKey, this.q.qrSecret);
    this.deadline(this.now() + (this.o.sessionTtlMs ?? PAIRING_DEFAULTS.sessionTtlMs));
    this.wire.send("reveal", enc("reveal", REVEAL, { pid: this.q.pid, r: this.r }), from);
    this.showSas(s);
  }

  protected onConfirmed(): void {
    // The user saw the same code on both screens: tell E (key confirmation), and wait for the Master Key.
    this.wire.send("ok", okMac(this.session!), this.bound!);
  }

  private async onXfer(b: Bytes): Promise<void> {
    if (this.st !== "confirmed" || !this.session || this.umk || this.pendingUmk) return this.strike();
    let x: { umk: Bytes; body: Bytes; masterSig: Bytes };
    try {
      const plain = await aesGcmDecrypt(this.session.e2n, iv(1), b, aadOf(this.session, "xfer"));
      x = dec("xfer", XFER, plain);
      zeroize(plain);
    } catch {
      return this.strike();
    }
    if (this.st !== "confirmed" || this.pendingUmk) return zeroize(x.umk);
    this.st = "transferring";
    // Session-owned from here: a cancel or the deadline while the chain is fetched wipes it (zeroizeOwn).
    this.pendingUmk = x.umk;
    let id: UnlockedIdentity | null = null;
    try {
      const state = await this.o.verifiedUser({ signal: this.ending.signal });
      if (this.st !== "transferring") return; // ended meanwhile: the key was wiped with the session
      // A read that outlived the deadline: nothing more goes out (the timer may not have fired yet).
      if (this.expired()) return this.onExpire();
      id = identityFor(x.umk, state);
      if (!id) return this.fail("identity", true);
      const d = this.device!;
      const sig = signLinkBody("user", x.body, { suite: d.signing.suite, secretKey: d.signing.secretKey });
      const link: SignedLink = { body: x.body, sigs: [x.masterSig, sig] };
      if (!this.isOwnAddDevice(link, state)) return this.fail("protocol", true);
      this.umk = x.umk;
      this.pendingUmk = null;
      this.body = x.body;
      this.masterSig = x.masterSig;
      this.cosig = sig;
      const ct = await aesGcmEncrypt(this.session.n2e, iv(1), enc("cosig", COSIG, { sig }), aadOf(this.session, "cosig"));
      if (this.st !== "transferring") return;
      // Past the deadline the co-signature never leaves: nothing can be committed, the session fails (and wipes).
      if (this.expired()) return this.onExpire();
      this.wire.send("cosig", ct, this.bound!);
      // Sent only once every fragment left the queue (the transport accepted it): a co-signature still queued when
      // the session ends never reached E, so nothing can be committed and the session may fail (pair again).
      this.wire.whenIdle(() => {
        if (this.st === "transferring") this.cosigSent = true;
      });
    } catch {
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
      if (e.deviceId !== d.deviceId || e.signingKey.suite !== d.signing.suite || !sameBytes(e.signingKey.publicKey, d.signing.publicKey)) return false;
      if (!e.encKey || e.encKey.kem !== d.enc.kem || !sameBytes(e.encKey.publicKey, d.enc.publicKey)) return false;
      return linkSignedBy(p, [s.masterKey, { suite: d.signing.suite, publicKey: d.signing.publicKey }]);
    } catch {
      return false;
    }
  }

  private onDone(b: Bytes): void {
    void (async () => {
      if (this.st !== "transferring" || !this.session || !this.umk || !this.body || !this.cosigSent) return this.strike();
      let head: ChainRef;
      try {
        const plain = await aesGcmDecrypt(this.session.e2n, iv(2), b, aadOf(this.session, "done"));
        head = dec<ChainRef>("done", DONE, plain);
      } catch {
        return this.strike();
      }
      this.complete(head);
    })();
  }

  private complete(head: ChainRef): void {
    if (this.st !== "transferring" || !this.umk || !this.body) return;
    const link = this.signedLink();
    const umk = this.umk;
    const device = this.device!;
    this.umk = null;
    this.device = null;
    this.finish({ status: "complete", umk, device, link, head });
  }

  private signedLink(): SignedLink {
    return { body: this.body!, sigs: [this.masterSig!, this.cosig!] };
  }

  /** The co-signature left: E may have appended the link (whatever happens to the channel now). */
  private mayBeCommitted(): boolean {
    return this.st === "transferring" && this.cosigSent && this.umk !== null && this.body !== null && this.device !== null;
  }

  /** Ends with the keys handed over and the outcome left to the caller (`pairedLinkInChain`). */
  private settleUnknown(): void {
    if (!this.mayBeCommitted()) return;
    const link = this.signedLink();
    const umk = this.umk!;
    const device = this.device!;
    this.umk = null;
    this.device = null;
    this.finish({ status: "unknown", umk, device, link });
  }

  /** Once the link may be committed, no failure is reported: `unknown` instead (absence is never proven here). */
  protected override fail(reason: E2eePairingReason, tell: boolean): void {
    if (this.mayBeCommitted()) {
      if (tell) {
        try {
          this.wire.send("abort", enc("abort", ABORT, { reason }), this.bound ?? undefined);
        } catch {
          // best effort
        }
      }
      return this.settleUnknown();
    }
    super.fail(reason, tell);
  }

  /** The deadline after the co-signature went out but before `done`: reconcile against the chain, never append again. */
  protected override onExpire(): void {
    if (!this.mayBeCommitted()) return this.fail("expired", true);
    void this.reconcile();
  }

  private later(ms: number, f: () => void): ReturnType<typeof setTimeout> {
    const t = setTimeout(() => {
      this.timers.delete(t);
      f();
    }, Math.max(0, ms));
    this.timers.add(t);
    return t;
  }

  /**
   * Re-reads the verified chain until it holds this pairing's link (`complete`) or `reconcileMs` passes (`unknown`).
   * A miss is never absence (see the module comment). Every read is bounded by the window; the peer's `abort` only
   * triggers a read right away.
   */
  private async reconcile(): Promise<void> {
    if (this.reconciling || !this.mayBeCommitted() || this.ending.signal.aborted) return;
    this.reconciling = true;
    const ms = this.o.reconcileMs ?? PAIRING_DEFAULTS.reconcileMs;
    const every = this.o.reconcileIntervalMs ?? PAIRING_DEFAULTS.reconcileIntervalMs;
    const until = this.now() + ms;
    let over = false;
    let endWindow!: () => void;
    const end = new Promise<null>((r) => (endWindow = () => r(null)));
    // The window ends at `reconcileMs`, or as soon as the session ends (`zeroizeOwn` aborts `ending`): the loop below
    // never outlives the session, even while a `verifiedUser` read hangs.
    const stop = () => {
      over = true;
      endWindow();
    };
    this.ending.signal.addEventListener("abort", stop, { once: true });
    const windowTimer = this.later(ms, stop);
    const probe = { link: this.signedLink(), device: this.device! };
    const read = async (): Promise<ChainRef | false | null> => {
      try {
        return pairedLinkInChain(probe, await this.o.verifiedUser({ signal: this.ending.signal })) ?? false;
      } catch {
        return null; // a failed read tells nothing
      }
    };
    try {
      await this.reconcileLoop(read, end, every, until, () => over);
    } finally {
      // An early exit (found, or no longer committable) leaves no timer of its window running.
      this.ending.signal.removeEventListener("abort", stop);
      clearTimeout(windowTimer);
      this.timers.delete(windowTimer);
    }
  }

  private async reconcileLoop(read: () => Promise<ChainRef | false | null>, end: Promise<null>, every: number, until: number, isOver: () => boolean): Promise<void> {
    while (!isOver() && this.now() < until && this.mayBeCommitted()) {
      const afterPeer = this.peerEnded !== null; // fixed BEFORE the read starts
      const found = await Promise.race([read(), end]);
      if (!this.mayBeCommitted()) return; // `done` arrived, or the session ended meanwhile
      if (found) return this.complete(found);
      if (isOver()) break;
      if (!afterPeer && this.peerEnded !== null) continue; // the peer ended during that read: read again now
      await Promise.race([
        end,
        new Promise<void>((r) => {
          this.wake = r;
          this.later(every, r);
        }),
      ]);
      this.wake = null;
    }
    this.settleUnknown();
  }

  protected zeroizeOwn(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.ending.abort();
    this.wake?.();
    this.wake = null;
    zeroize(this.kem.secretKey, this.q.qrSecret, this.r, this.umk ?? undefined, this.pendingUmk ?? undefined);
    zeroizeDevice(this.device);
    this.device = null;
    this.umk = null;
    this.pendingUmk = null;
  }
}

/**
 * The new device's side: shows `qr` (and `expiresAt`), then the SAS once the other device scanned it; `confirm(true)`
 * when the user says both screens match. `result`: `{ status: "complete" }` with the Master Key, this device's keys
 * (keep both in a local slot) and the `add_device` link the other device appended; or `{ status: "unknown" }` when
 * the link may be in the chain but that could not be confirmed (see the module comment: reconcile with
 * `pairedLinkInChain`, never pair again in its place).
 */
export function startPairing(o: StartPairingInput): PairingSession<PairingOutcome> & { readonly qr: string; readonly expiresAt: number } {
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
  /** Tolerance for this device's clock running ahead of the new device's (`PAIRING_DEFAULTS.clockSkewMs`). */
  clockSkewMs?: number;
};

/** What the unlocked device ends with: the link it appended for the new device. */
export type PairingAdded = { link: SignedLink; head: ChainRef; deviceId: string; deviceName?: string };

type HelloData = { userId: string; pid: string; suite: SignatureSuite; expiresAt: number; kemPublicKey: Bytes; rCommit: Bytes; device: { deviceId: string; name?: string; signingKey: { suite: SignatureSuite; publicKey: Bytes }; encKey: { kem: "x25519" | "x-wing"; publicKey: Bytes } } };

class UnlockedDevice extends Side<PairingAdded> {
  private readonly q: QrData;
  private id: UnlockedIdentity | null;
  /** This side's own copy of the Master Key (the caller may wipe theirs), zeroized at the end. */
  private readonly umk: Bytes;
  private hello: HelloData | null = null;
  private helloBytes: Bytes | null = null;
  /** The kem sent (fixed) and its exporter secret, until N's reveal. */
  private kemMsg: Bytes | null = null;
  private exported: Bytes | null = null;
  private okSeen = false;
  private body: Bytes | null = null;
  private masterSig: Bytes | null = null;
  private cosigBusy = false;
  /** The link is in the app's `append`: no ending until it settles. */
  private appending = false;
  /** An ending that arrived while `append` was pending (applied once it is refused). */
  private endRequested: { reason: E2eePairingReason; tell: boolean } | null = null;
  /** Appended, waiting for `done` to leave the queue. */
  private lingering: PairingAdded | null = null;
  private asker: ReturnType<typeof setInterval> | null = null;
  private bound: string | null = null;

  constructor(private readonly o: JoinPairingInput) {
    super(o);
    this.q = parseQr(o.qr);
    if (this.q.userId !== o.userId) throw pairingFailed("identity");
    const skew = o.clockSkewMs ?? PAIRING_DEFAULTS.clockSkewMs;
    if (!Number.isSafeInteger(skew) || skew < 0 || !positiveMs(o.askIntervalMs)) throw invalidInput("pairing", "range");
    if (this.now() > this.q.expiresAt + skew) throw pairingFailed("expired");
    if (this.q.suite !== o.state.masterKey.suite) throw pairingFailed("identity");
    this.id = identityFor(o.umk, o.state);
    if (!this.id) throw invalidInput("key", "mismatch");
    this.umk = new Uint8Array(o.umk);
    this.wire = new Wire(o.transport, pairingChannelName(o.userId, this.q.pid), o.shard, this.q.pid, (k, b, from, user, to) => this.on(k, b, from, user, to));
    this.deadline(this.q.expiresAt + skew);
    const ask = () => {
      if (this.st === "waiting" && !this.hello && this.wire.idle()) this.wire.send("ask", new Uint8Array(0));
    };
    ask();
    this.asker = setInterval(ask, o.askIntervalMs ?? PAIRING_DEFAULTS.askIntervalMs);
  }

  private on(k: MsgKind, b: Bytes, from: string, user: string | null, to: string | undefined): void {
    if (this.ended()) return;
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
        this.fail(reason, false); // appended already, or appending: see `fail`
      }
      return;
    }
    if (k === "hello") return this.onHello(b, from);
    if (from !== this.bound) return;
    // N addresses its reveal to the socket whose kem it bound: one addressed elsewhere is not this session's.
    if (k === "reveal") return to === me && me !== null ? this.onReveal(b) : undefined;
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
    if (h.device.signingKey.suite !== this.q.suite || h.device.encKey.kem !== kemForSuite(this.q.suite)) return this.strike();
    // The hello matches the QR, so a KEM key that does not set up is the new device's fault: the session cannot go on.
    let kemEnc: Bytes;
    let exported: Bytes;
    try {
      const { enc: e, context } = setupBaseS(hpkeSuiteOf(kemForSuite(this.q.suite)), h.kemPublicKey, { info: helloInfo(b) });
      try {
        exported = context.export(utf8(L("secret")), 32);
      } finally {
        context.destroy();
      }
      kemEnc = e;
    } catch {
      return this.fail("protocol", true);
    }
    this.hello = h;
    this.helloBytes = new Uint8Array(b);
    this.bound = from;
    if (this.asker) clearInterval(this.asker);
    this.asker = null;
    this.deadline(this.now() + (this.o.sessionTtlMs ?? PAIRING_DEFAULTS.sessionTtlMs));
    // `kem` has no free field: what is sent is fixed by the HPKE encapsulation alone. The SAS waits for N's reveal.
    this.kemMsg = enc("kem", KEM, { pid: this.q.pid, enc: kemEnc });
    this.exported = exported;
    this.wire.send("kem", this.kemMsg);
  }

  private onReveal(b: Bytes): void {
    if (this.session) return; // a repeat: the SAS is fixed
    if (this.expired()) return this.onExpire();
    if (!this.hello || !this.helloBytes || !this.kemMsg || !this.exported) return this.strike();
    let r: Bytes;
    try {
      const m = dec<{ pid: string; r: Bytes }>("reveal", REVEAL, b);
      if (m.pid !== this.q.pid) return this.strike();
      r = m.r;
    } catch {
      return this.strike();
    }
    if (!constantTimeEqual(rCommitOf(r), this.hello.rCommit)) return this.strike();
    const s = schedule(this.exported, this.q.qrSecret, transcriptOf(this.q, this.helloBytes, this.kemMsg, r));
    zeroize(this.exported, this.q.qrSecret);
    this.exported = null;
    this.showSas(s);
  }

  private onOk(b: Bytes): void {
    if (this.expired()) return this.onExpire();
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
      if (this.st !== "transferring") return; // cancelled while encrypting: nothing goes out
      // Past the deadline the Master Key never leaves.
      if (this.expired()) return this.onExpire();
      this.wire.send("xfer", ct);
    } finally {
      zeroize(plain);
    }
  }

  private async onCosig(b: Bytes): Promise<void> {
    // One co-signature, once: a repeat delivered while the first is decrypted or appended (or after) is ignored.
    if (this.cosigBusy || this.lingering) return;
    if (this.st !== "transferring" || !this.session || !this.body || !this.masterSig || !this.hello) return this.strike();
    this.cosigBusy = true;
    let sig: Bytes;
    try {
      const plain = await aesGcmDecrypt(this.session.n2e, iv(1), b, aadOf(this.session, "cosig"));
      sig = dec<{ sig: Bytes }>("cosig", COSIG, plain).sig;
    } catch {
      this.cosigBusy = false;
      return this.strike();
    }
    if (this.st !== "transferring" || !this.session) {
      // Ended while decrypting: never appended (and not busy any more).
      this.cosigBusy = false;
      return;
    }
    // Past the deadline nothing is appended (the new device then fails or reconciles: no link to find).
    if (this.expired()) {
      this.cosigBusy = false;
      return this.onExpire();
    }
    const link: SignedLink = { body: this.body, sigs: [this.masterSig, sig] };
    try {
      if (!linkSignedBy(parseSigchainLink(link, "user"), [this.o.state.masterKey, this.hello.device.signingKey])) {
        this.cosigBusy = false;
        return this.strike();
      }
    } catch {
      this.cosigBusy = false;
      return this.strike();
    }
    // The Master Key's work is done (the xfer left): wipe it before the app's mutation runs.
    zeroize(this.umk);
    zeroizeIdentity(this.id);
    this.id = null;
    this.appending = true;
    let head: ChainRef;
    try {
      const h = await this.o.append(link);
      head = { chainGen: h.chainGen, seq: h.seq, hash: new Uint8Array(h.hash) };
    } catch {
      this.appending = false;
      const end = this.endRequested;
      return this.fail(end?.reason ?? "append", end?.tell ?? true);
    }
    this.appending = false;
    // Appended: the result is this, whatever happens to `done` (or to the session) from here on.
    const r: PairingAdded = { link, head, deviceId: this.hello.device.deviceId, ...(this.hello.device.name !== undefined ? { deviceName: this.hello.device.name } : {}) };
    this.lingering = r;
    if (!this.session) return this.finish(r);
    let ct: Bytes | null = null;
    try {
      ct = await aesGcmEncrypt(this.session.e2n, iv(2), enc("done", DONE, head), aadOf(this.session, "done"));
    } catch {
      ct = null; // the new device reconciles against the chain
    }
    if (this.ended()) return;
    if (!ct) return this.finish(r);
    try {
      this.wire.send("done", ct, this.bound ?? undefined);
    } catch {
      return this.finish(r);
    }
    // An ending asked for while appending: `done` went out (best effort), and the session ends now. Otherwise it
    // waits for `done` to actually leave (a frame still queued when the channel closes is lost) until the deadline; a
    // new device that misses it finds its link in the chain.
    if (this.endRequested) return this.finish(r);
    this.wire.whenIdle(() => this.finish(r));
  }

  /**
   * Appended already: every ending is the success. Appending: the ending waits for `append`'s outcome, and nothing
   * tells N the link was refused before it is.
   */
  protected override fail(reason: E2eePairingReason, tell: boolean): void {
    if (this.lingering) return this.finish(this.lingering);
    if (this.appending) {
      this.endRequested ??= { reason, tell };
      return;
    }
    super.fail(reason, tell);
  }

  protected zeroizeOwn(): void {
    if (this.asker) clearInterval(this.asker);
    this.asker = null;
    zeroize(this.q.qrSecret, this.umk, this.exported ?? undefined);
    this.exported = null;
    zeroizeIdentity(this.id);
    this.id = null;
  }
}

/**
 * The unlocked device's side: from the scanned `qr`, joins the session, shows the SAS; `confirm(true)` when the user
 * says both screens match. Nothing secret leaves before both users confirmed. `result`: the appended `add_device`.
 * A QR of another user or suite, or already expired (beyond `clockSkewMs`), throws `E2eePairingFailed` right away.
 */
export function joinPairing(o: JoinPairingInput): PairingSession<PairingAdded> {
  return new UnlockedDevice(o);
}
