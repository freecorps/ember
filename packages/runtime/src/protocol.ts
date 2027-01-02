/**
 * WS protocol v1 (docs/design/contracts.md). JSON text frames; "ping"/"pong"
 * literals are handled by the hibernation auto-response and never reach here.
 *
 * The decoder is strict: unknown frame types, unknown keys, wrong types and
 * oversized frames are rejected with a ProtocolError.
 */
import type { RowDiff, ValueDiff } from "@freecorps/ember-values";
import { parse, stringify } from "./wire.ts";

export const PROTOCOL_VERSION = 1;
export const MAX_FRAME_BYTES = 1 << 20;
/** Most mids one `ack` frame carries. */
export const MAX_ACK_MIDS = 256;
/** Most messages one batch frame (feature "batch": a JSON array of messages) carries. */
export const MAX_BATCH_MESSAGES = 512;
/**
 * Optional protocol features (v1.1–v1.2), negotiated in `hello{features}` and confirmed in `ready{features}`:
 * - "rowdiff": `patch` changes may carry `diff` (per-row changes of an array of docs) instead of `value`.
 * - "vdiff": `patch` changes may carry `vdiff` (a value diff: row diffs of the arrays of docs inside an object, and
 *   only the other fields that changed) instead of `value`, for a value that is an object holding arrays of docs.
 * - "ident": full `snap`s carry `ik`, a tag of the identity they were computed under; the client echoes the tag of
 *   the value it holds in `resume.ik` (the shard keeps no per-snapshot identity row).
 * - "query" (v1.2): one-shot `q` requests answered with `qres`, without registering a subscription.
 * - "ack" (v1.2): the client sends `{t:"ack", mids}` once it has settled those mutations' `mres` (removed them from its
 *   pending storage); the shard then never writes a dedup row for them (their outcomes ride in the change-log row).
 * - "batch" (v1.3): once `ready` confirms it, either side may send a frame that is a JSON array of messages (at most
 *   MAX_BATCH_MESSAGES, never `hello`), handled in order as if sent one by one: one frame (and one Durable Object event)
 *   carries every message a side produced in the same turn.
 * - "qbatch" (v1.4): the deployment serves `POST /api/query/batch` (several queries of one shard in one request and one
 *   shard RPC); nothing changes on the socket. The client batches its `httpFirst` fetches, and the HTTP queries of one
 *   turn (`query()`, `fetchForHydration`), once a `ready` confirmed it (before any, it tries the batch once and falls
 *   back to `POST /api/query` per query when the runtime refuses it).
 * - "zframe" (v1.5): after `ready`, a server frame larger than 2 KiB (ZFRAME_MIN_CHARS) may go as a binary message: the
 *   frame's UTF-8 text compressed with raw DEFLATE (`DecompressionStream("deflate-raw")` decodes it). Server → client
 *   only; frames keep their order. A client announces it only where it can decode it.
 * - "ephemeral" (v1.6): channels (`join`/`leave`/`pub` → `joined`/`members`/`msg`/`left`): rooms of sockets on the
 *   shard, broadcast in memory (no row, no version), authorized by the app's `defineApp({ channels })` (ephemeral.ts).
 * Unknown features are ignored (not echoed), so newer clients work with older servers.
 */
export const SERVER_FEATURES = ["rowdiff", "vdiff", "ident", "query", "ack", "batch", "qbatch", "zframe", "ephemeral", "rum"] as const;
export type Feature = (typeof SERVER_FEATURES)[number];

export type Id = string | number;

export type ClientMessage =
  | { t: "hello"; clientId: string; token?: string; protocol: 1; features?: string[] }
  | { t: "sub"; qid: Id; fn: string; args: Record<string, unknown>; resume?: { version: number; epoch: string; ik?: string } }
  | { t: "q"; qid: Id; fn: string; args: Record<string, unknown> }
  | { t: "unsub"; qid: Id }
  /** Feature "ack": these mutations' `mres` were settled; the shard may forget their outcomes. */
  | { t: "ack"; mids: Id[] }
  | { t: "mut"; mid: Id; fn: string; args: Record<string, unknown> }
  /** `token: null` signs the socket out (anonymous); its subscriptions are re-evaluated. */
  | { t: "auth"; token: string | null }
  /**
   * Feature "ephemeral": join a channel (again: update the member state; without `state`, keep it). `ref` (a
   * non-negative integer the sender picks): the answer to this frame (`joined`, `left` or `err`) carries it.
   */
  | { t: "join"; ch: string; state?: unknown; ref?: number }
  | { t: "leave"; ch: string }
  /**
   * Feature "ephemeral": broadcast `data` to the channel's other members. With `ref`, the sender hears how it went:
   * `published {ch, ref}` once it went out, or the refusal (`err`) with that `ref` (the `multiTab` leader relays it to
   * the other tabs only then).
   */
  | { t: "pub"; ch: string; data: unknown; ref?: number };

/** A channel member (feature "ephemeral"): one per socket; `user` is its identity's subject (null: anonymous). */
export type ChannelMember = { id: string; user: string | null; state?: unknown };

export type ServerMessage =
  /** `features`: the subset of the hello's features this server speaks (omitted when none). */
  | { t: "ready"; shard: string; version: number; epoch: string; features?: Feature[]; colo?: string }
  /** Feature "rum": the colo this shard runs in, once learned after `ready` (colo.ts `ColoCache`). */
  | { t: "colo"; colo: string }
  /** `unchanged: true` (value omitted) answers a successful `resume`. Proposed v1 extension. */
  /** `ik` (feature "ident"): identity tag of the value, echoed by the client in `resume.ik`. */
  | { t: "snap"; qid: Id; version: number; value: unknown; ik?: string }
  | { t: "snap"; qid: Id; version: number; unchanged: true }
  /** `mids`: this socket's mutations whose effects are in `version` (their `mres` follows). */
  | { t: "patch"; version: number; changes: PatchChange[]; mids: Id[] }
  | { t: "qres"; qid: Id; ok: true; value: unknown; version: number }
  | { t: "qres"; qid: Id; ok: false; error: WireError }
  | { t: "mres"; mid: Id; ok: true; value: unknown; version: number }
  | { t: "mres"; mid: Id; ok: false; error: WireError }
  /** `ch` (feature "ephemeral"): a refused `pub`, or an update of a channel the socket stays in (`ref`: the frame's). */
  /** `revoked` (#217 b4): a `hello` or `auth` token refused by a revocation (`revokeSockets`), not as invalid. */
  /** `retryAfterMs`: the Worker ends the socket with this, and would refuse another one before then (`shard_rate_limited` of `admitShard`). */
  | { t: "err"; code: string; message: string; data?: unknown; kind?: "app"; qid?: Id; ch?: string; ref?: number; revoked?: true; offered?: true; retryAfterMs?: number }
  /**
   * `revoked` (#217 b4): a revocation (`revokeSockets`), not the token's expiry, caused it: a client asks its fetcher for
   * a fresh token (`AuthTokenFetcher({ fresh: true })`), since a refresh may hand back one issued before the revocation.
   */
  | { t: "authExpired"; revoked?: true }
  /** Feature "ephemeral": the answer to `join` (every member, the socket's own `self` included). */
  | { t: "joined"; ch: string; self: string; members: ChannelMember[]; ref?: number }
  /** Feature "ephemeral": members that joined (or changed state or user) and members that left. */
  | { t: "members"; ch: string; join?: ChannelMember[]; leave?: string[] }
  | { t: "msg"; ch: string; from: string; user: string | null; data: unknown }
  /** Feature "ephemeral": the socket is not in the channel (a refused join, or taken out: authorization). */
  | { t: "left"; ch: string; code: string; message: string; ref?: number }
  /** Feature "ephemeral": a `pub` with `ref` went out to the other members. */
  | { t: "published"; ch: string; ref: number };

/**
 * A query's new value, or (feature "rowdiff") the per-row diff from the value the socket last received, or (feature
 * "vdiff") the value diff from it.
 */
export type PatchChange =
  | { qid: Id; value: unknown; diff?: undefined; vdiff?: undefined }
  | { qid: Id; diff: RowDiff; value?: undefined; vdiff?: undefined }
  | { qid: Id; vdiff: ValueDiff; value?: undefined; diff?: undefined };

export class ProtocolError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ProtocolError";
  }
}

const bad = (msg: string): never => {
  throw new ProtocolError("bad_frame", msg);
};

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Uint8Array);
}

function onlyKeys(o: Record<string, unknown>, required: string[], optional: string[] = []) {
  for (const k of required) if (!(k in o)) bad(`missing field "${k}"`);
  for (const k of Object.keys(o)) {
    if (!required.includes(k) && !optional.includes(k)) bad(`unknown field "${k}"`);
  }
}

function str(v: unknown, field: string, max: number): string {
  if (typeof v !== "string" || v.length === 0 || v.length > max) bad(`"${field}" must be a non-empty string of at most ${max} chars`);
  return v as string;
}

function id(v: unknown, field: string): Id {
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v) || v < 0) bad(`"${field}" must be a non-negative integer or string`);
    return v;
  }
  return str(v, field, 128);
}

function ref(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) bad(`"ref" must be a non-negative integer`);
  return v as number;
}

function args(v: unknown): Record<string, unknown> {
  if (!isPlainObject(v)) bad(`"args" must be an object`);
  return v as Record<string, unknown>;
}

export function decodeClientMessage(raw: string | ArrayBuffer): ClientMessage {
  return decodeClientValue(parseFrame(raw));
}

function parseFrame(raw: string | ArrayBuffer): unknown {
  if (typeof raw !== "string") throw new ProtocolError("bad_frame", "binary frames are not supported in protocol v1");
  if (raw.length > MAX_FRAME_BYTES) throw new ProtocolError("frame_too_large", `frame exceeds ${MAX_FRAME_BYTES} bytes`);
  try {
    return parse(raw);
  } catch {
    return bad("invalid JSON");
  }
}

/**
 * A frame's messages: one, or (feature "batch") the elements of a JSON array, each decoded on its own: an invalid
 * element is its ProtocolError, in place, and the others still run. A batch with `hello` in it is refused whole.
 */
export function decodeClientFrame(raw: string | ArrayBuffer): Array<ClientMessage | ProtocolError> {
  const m = parseFrame(raw);
  if (!Array.isArray(m)) return [decodeClientValue(m)];
  if (m.length === 0 || m.length > MAX_BATCH_MESSAGES) bad(`a batch frame carries 1 to ${MAX_BATCH_MESSAGES} messages`);
  return m.map((x) => {
    if (isPlainObject(x) && x.t === "hello") return new ProtocolError("bad_frame", "hello cannot be batched");
    try {
      return decodeClientValue(x);
    } catch (e) {
      if (e instanceof ProtocolError) return e;
      throw e;
    }
  });
}

function decodeClientValue(m: unknown): ClientMessage {
  if (!isPlainObject(m)) return bad("frame must be a JSON object");
  switch (m.t) {
    case "hello": {
      onlyKeys(m, ["t", "clientId", "protocol"], ["token", "features"]);
      if (m.protocol !== PROTOCOL_VERSION) throw new ProtocolError("unsupported_protocol", `protocol must be ${PROTOCOL_VERSION}`);
      const out: ClientMessage = { t: "hello", clientId: str(m.clientId, "clientId", 128), protocol: 1 };
      if (m.token !== undefined) out.token = str(m.token, "token", 16384);
      if (m.features !== undefined) {
        if (!Array.isArray(m.features) || m.features.length > 32) bad(`"features" must be an array of at most 32 strings`);
        out.features = (m.features as unknown[]).map((f) => str(f, "features[]", 64));
      }
      return out;
    }
    case "sub": {
      onlyKeys(m, ["t", "qid", "fn", "args"], ["resume"]);
      const out: ClientMessage = { t: "sub", qid: id(m.qid, "qid"), fn: str(m.fn, "fn", 256), args: args(m.args) };
      if (m.resume !== undefined) {
        const r = m.resume;
        if (!isPlainObject(r)) return bad(`"resume" must be an object`);
        onlyKeys(r, ["version", "epoch"], ["ik"]);
        if (typeof r.version !== "number" || !Number.isSafeInteger(r.version) || r.version < 0) bad(`"resume.version" must be a non-negative integer`);
        out.resume = { version: r.version as number, epoch: str(r.epoch, "resume.epoch", 128), ...(r.ik !== undefined ? { ik: str(r.ik, "resume.ik", 64) } : {}) };
      }
      return out;
    }
    case "q":
      onlyKeys(m, ["t", "qid", "fn", "args"]);
      return { t: "q", qid: id(m.qid, "qid"), fn: str(m.fn, "fn", 256), args: args(m.args) };
    case "unsub":
      onlyKeys(m, ["t", "qid"]);
      return { t: "unsub", qid: id(m.qid, "qid") };
    case "ack": {
      onlyKeys(m, ["t", "mids"]);
      if (!Array.isArray(m.mids) || m.mids.length === 0 || m.mids.length > MAX_ACK_MIDS) bad(`"mids" must be an array of 1 to ${MAX_ACK_MIDS} ids`);
      return { t: "ack", mids: (m.mids as unknown[]).map((x) => id(x, "mids[]")) };
    }
    case "mut":
      onlyKeys(m, ["t", "mid", "fn", "args"]);
      return { t: "mut", mid: id(m.mid, "mid"), fn: str(m.fn, "fn", 256), args: args(m.args) };
    case "auth":
      onlyKeys(m, ["t", "token"]);
      return { t: "auth", token: m.token === null ? null : str(m.token, "token", 16384) };
    case "join": {
      onlyKeys(m, ["t", "ch"], ["state", "ref"]);
      const out: ClientMessage = { t: "join", ch: str(m.ch, "ch", 128) };
      if ("state" in m) out.state = m.state;
      if (m.ref !== undefined) out.ref = ref(m.ref);
      return out;
    }
    case "leave":
      onlyKeys(m, ["t", "ch"]);
      return { t: "leave", ch: str(m.ch, "ch", 128) };
    case "pub": {
      onlyKeys(m, ["t", "ch", "data"], ["ref"]);
      const out: ClientMessage = { t: "pub", ch: str(m.ch, "ch", 128), data: m.data };
      if (m.ref !== undefined) out.ref = ref(m.ref);
      return out;
    }
    default:
      return bad(`unknown frame type ${JSON.stringify(m.t)}`);
  }
}

export function encodeServerMessage(m: ServerMessage): string {
  return stringify(m);
}

/** Used by tests and the future client: inverse of encodeServerMessage. */
export function decodeServerMessage(raw: string): ServerMessage {
  const m = parse(raw);
  if (!isPlainObject(m) || typeof m.t !== "string") throw new ProtocolError("bad_frame", "not a server frame");
  return m as ServerMessage;
}

export function encodeClientMessage(m: ClientMessage): string {
  return stringify(m);
}

/** A failed call on the wire: `kind: "app"` for application errors (`defineErrors`), with their `data`. */
export type WireError = { code: string; message: string; data?: object | string | number | boolean | bigint | null; kind?: "app"; status?: number };
