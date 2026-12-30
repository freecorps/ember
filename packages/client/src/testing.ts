/**
 * In-process fake Ember server speaking WS protocol v1 (same semantics as `packages/runtime/src/shard.ts`):
 * hello/ready, sub/snap (resume -> `unchanged` only under the same identity), one patch per version carrying this
 * socket's `mids`, mut/mres with dedup by (identity, clientId, mid), auth (`token: null` = sign out) re-snap, expired
 * tokens refusing sub/mut (`authExpired` + `auth_expired`), failing subscriptions that stay registered and recover via
 * `patch`, "ping"/"pong". Reactivity is per table (or `where` range): a query re-runs when a mutation writes what it
 * read. For tests of client SDKs; not a database.
 */
import { encodeParts, rowDiff, valueDiffJson } from "@freecorps/ember-values";
import { MAX_BATCH_MESSAGES, type ClientMessage, type Id, type PatchChange, type ServerMessage } from "./protocol.ts";
import { parse, stableStringify, stringify } from "./wire.ts";
import type { WebSocketLike } from "./client.ts";

export interface FakeIdentity {
  subject: string;
  /** seconds since epoch */
  exp?: number;
  /** The token's other claims (`org`, ...), as a verifier returns them. */
  claims?: Record<string, unknown>;
}

export interface FakeCtx {
  identity: FakeIdentity | null;
  shard: string;
}

export interface FakeDb {
  /** Rows of a table (records the read). */
  all<T = Record<string, unknown>>(table: string): T[];
  /** Rows with `row[field] === value`; only writes touching such rows invalidate the read (an index range). */
  where<T = Record<string, unknown>>(table: string, field: string, value: unknown): T[];
  /** Inserts `row` (with its `_id` when it has one not taken yet) and returns its id. */
  insert(table: string, row: Record<string, unknown>): string;
  patch(table: string, id: string, fields: Record<string, unknown>): void;
  delete(table: string, id: string): void;
}

export type FakeQuery = (db: FakeDb, args: any, ctx: FakeCtx) => unknown;
export type FakeMutation = (db: FakeDb, args: any, ctx: FakeCtx) => unknown;

/** Throw from a fake function to produce `{code, message}` (any other throw is `code: "Error"`, like the runtime). */
export class FakeFunctionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** The error's `data` on the wire (an engine error's, such as `DocumentExists { table, id, slot }`). */
    readonly data?: object | string | number | boolean | bigint | null,
    /** `"app"`: an error of the app's own (`defineErrors`), as the runtime marks it. */
    readonly kind?: "app",
  ) {
    super(message);
  }
}

export interface FakeServerOptions {
  /** Feature "rum": the colo `ready` reports to a client that asked for it. */
  colo?: string;
  queries?: Record<string, FakeQuery>;
  mutations?: Record<string, FakeMutation>;
  /** token -> identity (null = invalid). Default: token "user:<subject>" or "user:<subject>:<exp>". */
  verify?: (token: string) => FakeIdentity | null;
  /**
   * Tokens refused as revoked (`revokeSockets` on the runtime, auth-refresh.md §5.1): a `hello`/`auth` with one is
   * refused with `revoked: true`, and so is an HTTP call (400 for a query or mutation, 401 for an action, each entry
   * of a batch). Default: none.
   */
  revoked?: (token: string) => boolean;
  /** Strict decoder for client frames (e.g. the runtime's `decodeClientMessage`); throws on bad frames. */
  decodeClientMessage?: (raw: string) => ClientMessage;
  /** Change-log length kept for resume. Default 256. */
  changeLogVersions?: number;
  /**
   * Speak feature "ident" (snapshots carry `ik`, resume needs the matching `resume.ik`). Default false: an older
   * server, which also refuses a `resume.ik` as an unknown field (`bad_frame` without qid), as runtimes before it did.
   */
  ident?: boolean;
  /** Speak feature "vdiff" (value diffs of objects holding arrays of documents). Default true, as the runtime. */
  vdiff?: boolean;
  /** Speak feature "query". Default false for older-server tests. */
  query?: boolean;
  /** Refuse `q` frames as a runtime older than feature "query" does (qid-less `bad_frame`). */
  refuseQ?: boolean;
  /** Speak feature "batch": array frames both ways (the server's frames of one turn go out as one). Default false. */
  batch?: boolean;
  /** Speak feature "ack" (the client acknowledges settled mutations with `{t:"ack", mids}`). Default false. */
  ack?: boolean;
  /**
   * Serve `POST /api/query/batch` and confirm feature "qbatch" in `ready`. Default false: an older runtime (the batch
   * is a 404 there).
   */
  queryBatch?: boolean;
  /**
   * Speak feature "ephemeral" (channels, broadcast in memory): `true` lets every socket into every channel, or an
   * `authorize(identity, name)` decides (as the app's `defineApp({ channels })` does). `payload` / `state` stand for its
   * validators: an error code refuses that `pub` (`err`) or member state (`err` for a member, else `left`). Default
   * false: an older runtime.
   */
  ephemeral?:
    | boolean
    | {
        authorize?: (identity: FakeIdentity | null, name: string) => boolean;
        payload?: (data: unknown, name: string) => string | undefined;
        state?: (state: unknown, name: string) => string | undefined;
      };
  now?: () => number;
  /** Sockets open after this many ms (a real upgrade takes a round trip). Default: at once (next microtask). */
  openDelayMs?: number;
}

interface ShardState {
  name: string;
  version: number;
  epoch: string;
  tables: Map<string, Map<string, Record<string, unknown>>>;
  changelog: Array<{ version: number; tables: Set<string> }>;
  dedup: Map<string, Extract<ServerMessage, { t: "mres" }>>;
  /** `(clientId, qid)` -> identity of its last full snapshot: resume is `unchanged` only under the same identity. */
  subIdentity: Map<string, string>;
  nextId: number;
}

interface SubState {
  qid: Id;
  fn: string;
  args: Record<string, unknown>;
  json: string;
  /** null: never succeeded (re-run after every commit). */
  reads: Set<string> | null;
  /** Last result: a value, or the error of a failing (but still registered) subscription. */
  value: unknown;
  error: { code: string; message: string } | null;
}

let socketSeq = 0;

export class FakeSocket implements WebSocketLike {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readyState = 0;
  onopen: ((ev: any) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: any) => void) | null = null;
  onerror: ((ev: any) => void) | null = null;

  readonly id = ++socketSeq;
  readonly shard: string;
  identity: FakeIdentity | null = null;
  clientId: string | null = null;
  hello = false;
  /** The client negotiated `features: ["rowdiff"]`: patches of doc arrays carry per-row diffs. */
  rowdiff = false;
  /** The client negotiated `features: ["vdiff"]` (and the server speaks it). */
  vdiff = false;
  /** The client negotiated `features: ["ident"]` (and the server speaks it). */
  ident = false;
  /** Feature "batch" was confirmed; `batches` counts the array frames each way. */
  batch = false;
  batchesIn = 0;
  batchesOut = 0;
  /** Messages in each array frame the server took (one larger than `MAX_BATCH_MESSAGES` is refused, as the runtime does). */
  readonly batchSizes: number[] = [];
  /** Frames the client sent ("ping" excluded), an array frame counting once. */
  framesIn = 0;
  outbox: string[] | null = null;
  readonly subs = new Map<string, SubState>();
  /** Every frame the client sent, decoded (strings for "ping"). */
  readonly sent: Array<ClientMessage | "ping"> = [];
  /** Every frame the server sent. */
  readonly received: Array<ServerMessage | "pong"> = [];
  /** When set, outgoing server frames are queued instead of delivered. */
  held: string[] | null = null;
  /** Told `authExpired` for a change or a channel message it did not get, or by hand; until its next `auth`. */
  toldExpired = false;
  /** Its access was revoked (until its next `auth`): every refusal says so, as the runtime's. */
  revoked = false;
  /** When true, "ping" gets no "pong" (half-open socket). */
  silent = false;
  /** Feature "ephemeral" was confirmed: its member id and channels (name → member state). */
  ephemeral = false;
  readonly memberId = `m${this.id}`;
  readonly chans = new Map<string, unknown>();

  constructor(
    readonly url: string,
    private readonly server: FakeEmberServer,
  ) {
    this.shard = decodeURIComponent(new URL(url).searchParams.get("shard") ?? "");
    server.attach(this);
  }

  /** When set, client frames are queued before the server sees them. */
  heldIncoming: string[] | null = null;

  send(data: string): void {
    if (this.readyState !== 1) throw new Error("socket not open");
    if (this.heldIncoming) {
      this.heldIncoming.push(data);
      return;
    }
    queueMicrotask(() => this.server.receive(this, data, false, true));
  }

  /** Closed by the client (`close()`): what it sent before still reaches the server, as over a real socket. */
  closedByClient = false;

  holdIncoming(): void {
    this.heldIncoming ??= [];
  }

  releaseIncoming(): void {
    const q = this.heldIncoming ?? [];
    this.heldIncoming = null;
    for (const d of q) queueMicrotask(() => this.server.receive(this, d));
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    this.closedByClient = true;
    this.server.detach(this);
    queueMicrotask(() => this.onclose?.({ code, reason }));
  }

  /** Server-side close (network drop, eviction; a 1013 of a shard holding mutations). */
  drop(code = 1006, reason = "dropped"): void {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    this.server.detach(this);
    queueMicrotask(() => this.onclose?.({ code, reason }));
  }

  /** @internal */
  deliver(frame: string): void {
    if (this.readyState !== 1) return;
    if (this.held) {
      this.held.push(frame);
      return;
    }
    queueMicrotask(() => {
      if (this.readyState === 1) this.onmessage?.({ data: frame });
    });
  }

  hold(): void {
    this.held ??= [];
  }

  release(): void {
    const q = this.held ?? [];
    this.held = null;
    for (const f of q) this.deliver(f);
  }
}

export class FakeEmberServer {
  /**
   * Shards whose mutations are held, as a runtime holds them while the shard's registration in the bucketed catalog
   * fails (catalog §5): no `mres`, nothing run. Only `holdMutations` turns it on (existing tests are unchanged).
   */
  /** Held mutations per shard, each with the identity and dedup key of its frame's arrival (the runtime's `Pending.ctx` and `dedup`). */
  private readonly holding = new Map<string, Array<{ ws: FakeSocket; msg: Extract<ClientMessage, { t: "mut" }>; identity: FakeIdentity | null; key: string }>>();
  readonly queries: Record<string, FakeQuery>;
  readonly mutations: Record<string, FakeMutation>;
  readonly sockets = new Set<FakeSocket>();
  /** Every socket ever opened, in order. */
  readonly history: FakeSocket[] = [];
  /** Connections to refuse (closed right after open with 1006) before accepting again. */
  refuseConnections = 0;
  /** HTTP requests seen by `fetch`. */
  readonly httpRequests: Array<{ path: string; body: unknown; authorization: string | null }> = [];
  private readonly shards = new Map<string, ShardState>();
  private readonly opts: FakeServerOptions;
  /** Count of mutation executions (dedup hits excluded). */
  executions = 0;

  constructor(opts: FakeServerOptions = {}) {
    this.opts = opts;
    this.queries = { ...opts.queries };
    this.mutations = { ...opts.mutations };
  }

  /** Pass as `new EmberClient({ WebSocket: server.WebSocket })`. */
  get WebSocket(): new (url: string) => FakeSocket {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const server = this;
    return class extends FakeSocket {
      constructor(url: string) {
        super(url, server);
      }
    };
  }

  /** Pass as `new EmberClient({ fetch: server.fetch })`: serves `POST /api/query` and `/api/mutation`. */
  readonly fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const headers = new Headers(init?.headers);
    const body = parse(String(init?.body ?? "{}")) as { fn: string; args: Record<string, unknown>; shard: string };
    const authorization = headers.get("authorization");
    this.httpRequests.push({ path: url.pathname, body, authorization });
    const json = (b: unknown, status = 200) => new Response(stringify(b), { status, headers: { "content-type": "application/json" } });
    let identity: FakeIdentity | null = null;
    if (authorization?.startsWith("Bearer ")) {
      const token = authorization.slice(7);
      if (this.opts.revoked?.(token)) {
        // As the runtime (#217 b4-1): a query's or mutation's refusal is a 400, an action's a 401, and a batch refuses
        // each entry in a 200.
        const refusal = { ok: false, error: { code: "unauthenticated", message: "access revoked: sign in again", revoked: true } };
        if (url.pathname === "/api/query/batch" && this.opts.queryBatch) return json({ ok: true, results: (body as unknown as { queries: unknown[] }).queries.map(() => refusal) });
        return json(refusal, url.pathname.startsWith("/api/action") ? 401 : 400);
      }
      identity = this.verify(token);
      if (!identity) return json({ ok: false, error: { code: "unauthenticated", message: "invalid token" } }, 401);
    }
    if (url.pathname === "/api/query/batch" && this.opts.queryBatch) {
      const b = body as unknown as { shard: string; queries: Array<{ fn: string; args?: Record<string, unknown>; resume?: unknown }> };
      const shard = this.shard(b.shard);
      return json({ ok: true, results: b.queries.map((q) => this.httpQueryOutcome(shard, { fn: q.fn, args: q.args ?? {}, ...(q.resume !== undefined ? { resume: q.resume } : {}) }, identity).body) });
    }
    const shard = this.shard(body.shard);
    if (url.pathname === "/api/query") {
      const out = this.httpQueryOutcome(shard, body, identity);
      return json(out.body, out.status);
    }
    if (url.pathname === "/api/mutation") {
      const out = this.runMutation(shard, body.fn, body.args ?? {}, identity);
      return json(out, out.ok ? 200 : 400);
    }
    return json({ ok: false, error: { code: "not_found", message: "not found" } }, 404);
  }) as typeof fetch;

  /** One HTTP query's answer (`POST /api/query`, or one entry of a batch). */
  private httpQueryOutcome(shard: ShardState, body: { fn: string; args?: Record<string, unknown>; resume?: unknown }, identity: FakeIdentity | null): { body: unknown; status: number } {
    const json = (b: unknown, status = 200) => ({ body: b, status });
    try {
      const { value, reads } = this.runQuery(shard, body.fn, body.args ?? {}, identity);
      // As the runtime: an "ident" server also gives the epoch and the identity tag (resume after an HTTP value),
      // and answers a `resume` that is still current with `unchanged` (no value).
      const resume = (body as { resume?: { version: number; epoch: string; ik: string } }).resume;
      if (this.opts.ident && resume && resume.ik === identTag(identity) && this.resumeUnchanged(shard, resume, reads)) {
        return json({ ok: true, unchanged: true, version: shard.version, epoch: shard.epoch, ik: identTag(identity) });
      }
      return json({ ok: true, value, version: shard.version, ...(this.opts.ident ? { epoch: shard.epoch, ik: identTag(identity) } : {}) });
    } catch (e) {
      return json({ ok: false, error: errInfo(e, "Error") }, 400);
    }
  }

  // ---------------------------------------------------------------------------------------------- inspection

  shard(name: string): ShardState {
    let s = this.shards.get(name);
    if (!s) {
      s = { name, version: 0, epoch: `epoch-${Math.random().toString(36).slice(2, 8)}`, tables: new Map(), changelog: [], dedup: new Map(), subIdentity: new Map(), nextId: 0 };
      this.shards.set(name, s);
    }
    return s;
  }

  version(shard: string): number {
    return this.shard(shard).version;
  }

  rows(shard: string, table: string): Record<string, unknown>[] {
    return [...(this.shard(shard).tables.get(table)?.values() ?? [])];
  }

  /** From now on, `shard`'s socket mutations are held: no `mres` until `releaseMutations` or `closeHolding`. */
  holdMutations(shard: string): void {
    if (!this.holding.has(shard)) this.holding.set(shard, []);
  }

  /** The held mutations of `shard`, in arrival order (frames still waiting). */
  heldMutations(shard: string): number {
    return this.holding.get(shard)?.length ?? 0;
  }

  /**
   * The end of a failed period (catalog §5 step 3): every socket holding a mutation of `shard` closes with 1013
   * (`ember: registration pending`) and its held mutations are dropped, nothing run. Mutations stay held after it.
   */
  closeHolding(shard: string): number {
    const q = this.holding.get(shard) ?? [];
    const socks = new Set(q.map((h) => h.ws));
    if (this.holding.has(shard)) this.holding.set(shard, []);
    for (const ws of socks) ws.drop(1013, "ember: registration pending");
    return socks.size;
  }

  /** The shard registered: its held mutations run in arrival order (a duplicate of one already run answers from the dedup cache), and nothing is held any more. */
  releaseMutations(shard: string): void {
    const q = this.holding.get(shard) ?? [];
    this.holding.delete(shard);
    const state = this.shard(shard);
    for (const h of q) {
      if (h.ws.readyState !== 1) continue;
      // A duplicate frame held behind its first copy answers from the first copy's result, as on arrival (`mut`).
      const hit = state.dedup.get(h.key);
      if (hit) this.send(h.ws, { ...hit, mid: h.msg.mid });
      else this.runMut(state, h.ws, h.msg, h.identity, h.key);
    }
  }

  /** Open sockets of a shard. */
  open(shard?: string): FakeSocket[] {
    return [...this.sockets].filter((s) => s.readyState === 1 && (shard === undefined || s.shard === shard));
  }

  /** Total active server subscriptions. */
  subscriptionCount(shard?: string): number {
    return this.open(shard).reduce((n, s) => n + s.subs.size, 0);
  }

  /** Simulate the epoch changing (shard restored from backup): resumes are rejected. */
  resetEpoch(shard: string): void {
    this.shard(shard).epoch = `epoch-${Math.random().toString(36).slice(2, 8)}`;
  }

  /** Drop every open socket (optionally of one shard). */
  dropAll(shard?: string): void {
    for (const s of this.open(shard)) s.drop();
  }

  /**
   * Make every socket's token expired (from now on `sub`/`mut` are refused with `auth_expired` until `auth`).
   * `notify` also sends `authExpired` right away.
   */
  expireAuth(shard?: string, notify = true): void {
    for (const s of this.open(shard)) {
      if (s.identity) s.identity = { ...s.identity, exp: 0 };
      s.toldExpired = notify;
      if (notify) this.send(s, { t: "authExpired" });
    }
  }

  /** As the runtime's `revokeSockets`: every socket (optionally of one shard) gets `authExpired` with `revoked: true`. */
  revokeSockets(shard?: string): void {
    for (const s of this.open(shard)) {
      // Its `hello` is still on its way: nothing to revoke.
      if (!s.hello) continue;
      if (s.identity) s.identity = { ...s.identity, exp: 0 };
      s.toldExpired = s.revoked = true;
      this.send(s, { t: "authExpired", revoked: true });
    }
  }

  /** Run a mutation as another client would (HTTP path, no dedup). */
  mutateDirect(shard: string, fn: string, args: Record<string, unknown> = {}, identity: FakeIdentity | null = null) {
    return this.runMutation(this.shard(shard), fn, args, identity);
  }

  // ---------------------------------------------------------------------------------------------- socket plumbing

  /** @internal */
  attach(ws: FakeSocket): void {
    this.history.push(ws);
    if (this.refuseConnections > 0) {
      this.refuseConnections--;
      queueMicrotask(() => {
        ws.readyState = 3;
        ws.onerror?.({});
        ws.onclose?.({ code: 1006, reason: "refused" });
      });
      return;
    }
    this.sockets.add(ws);
    this.shard(ws.shard);
    const open = () => {
      if (ws.readyState !== 0) return;
      ws.readyState = 1;
      ws.onopen?.({});
    };
    const delay = this.opts.openDelayMs;
    if (delay) setTimeout(open, delay);
    else queueMicrotask(open);
  }

  /** @internal */
  detach(ws: FakeSocket): void {
    this.sockets.delete(ws);
    ws.subs.clear();
    // A closed socket loses its held mutations (the runtime's `webSocketClose`, catalog §5 step 3).
    const held = this.holding.get(ws.shard);
    if (held) this.holding.set(ws.shard, held.filter((h) => h.ws !== ws));
    for (const name of [...ws.chans.keys()]) this.chanLeave(ws, name);
  }

  // ------------------------------------------------------------------ channels (feature "ephemeral")

  private chanMembers(shard: string, name: string): FakeSocket[] {
    return [...this.sockets].filter((x) => x.shard === shard && x.chans.has(name));
  }

  private memberOf(ws: FakeSocket, name: string) {
    const state = ws.chans.get(name);
    return { id: ws.memberId, user: ws.identity?.subject ?? null, ...(state !== undefined ? { state } : {}) };
  }

  private chanAllowed(ws: FakeSocket, name: string): boolean {
    const e = this.opts.ephemeral;
    return typeof e === "object" && e.authorize ? e.authorize(ws.identity, name) === true : true;
  }

  private chanJoined(ws: FakeSocket, name: string, ref?: number): void {
    const members = this.chanMembers(ws.shard, name).map((x) => this.memberOf(x, name));
    this.send(ws, ref === undefined ? { t: "joined", ch: name, self: ws.memberId, members } : { t: "joined", ch: name, self: ws.memberId, members, ref });
  }

  private chanBroadcast(ws: FakeSocket, name: string, m: ServerMessage): void {
    for (const x of this.chanMembers(ws.shard, name)) if (x !== ws && !this.blocked(x)) this.send(x, m);
  }

  private chanLeave(ws: FakeSocket, name: string): void {
    if (!ws.chans.has(name)) return;
    ws.chans.delete(name);
    this.chanBroadcast(ws, name, { t: "members", ch: name, leave: [ws.memberId] });
  }

  private chanFrame(ws: FakeSocket, msg: Extract<ClientMessage, { t: "join" | "leave" | "pub" }>): void {
    // `ref` (join, pub): the answer carries it; a pub with one that went out is answered `published`.
    const ref = msg.t !== "leave" && typeof msg.ref === "number" ? { ref: msg.ref } : {};
    if (!ws.ephemeral) return this.send(ws, { t: "err", code: "bad_frame", message: "channels need feature ephemeral", ch: msg.ch, ...ref });
    const expired = { code: "auth_expired", message: 'the token expired; send {t:"auth"} with a fresh one' };
    if (msg.t === "leave") return this.chanLeave(ws, msg.ch);
    if (msg.t === "pub" && !ws.chans.has(msg.ch)) return this.send(ws, { t: "err", code: "not_joined", message: `join ${msg.ch} first`, ch: msg.ch, ...ref });
    if (this.blocked(ws)) return this.send(ws, msg.t === "join" && !ws.chans.has(msg.ch) ? { t: "left", ch: msg.ch, ...expired, ...ref } : { t: "err", ...expired, ch: msg.ch, ...ref });
    if (msg.t === "pub") {
      const refuse = this.opts.ephemeral && typeof this.opts.ephemeral === "object" ? this.opts.ephemeral.payload?.(msg.data, msg.ch) : undefined;
      if (refuse) return this.send(ws, { t: "err", code: refuse, message: `refused ${msg.ch} payload`, ch: msg.ch, ...ref });
      this.chanBroadcast(ws, msg.ch, { t: "msg", ch: msg.ch, from: ws.memberId, user: ws.identity?.subject ?? null, data: msg.data });
      if (msg.ref !== undefined) this.send(ws, { t: "published", ch: msg.ch, ref: msg.ref });
      return;
    }
    if (!this.chanAllowed(ws, msg.ch)) {
      this.chanLeave(ws, msg.ch); // a member denied now is out (the others told)
      return this.send(ws, { t: "left", ch: msg.ch, code: "channel_denied", message: `not allowed to join ${msg.ch}`, ...ref });
    }
    const was = ws.chans.has(msg.ch);
    const refuseState = "state" in msg && this.opts.ephemeral && typeof this.opts.ephemeral === "object" ? this.opts.ephemeral.state?.(msg.state, msg.ch) : undefined;
    if (refuseState) {
      // As the shard: a member stays in with its state (`err`); one that was not in is not (`left`).
      const refusal = { code: refuseState, message: `refused ${msg.ch} state`, ...ref };
      return this.send(ws, was ? { t: "err", ...refusal, ch: msg.ch } : { t: "left", ch: msg.ch, ...refusal });
    }
    const before = JSON.stringify(ws.chans.get(msg.ch));
    if ("state" in msg) ws.chans.set(msg.ch, msg.state);
    else if (!was) ws.chans.set(msg.ch, undefined);
    this.chanJoined(ws, msg.ch, msg.ref);
    if (!was || JSON.stringify(ws.chans.get(msg.ch)) !== before) this.chanBroadcast(ws, msg.ch, { t: "members", ch: msg.ch, join: [this.memberOf(ws, msg.ch)] });
  }

  /** The socket's identity changed: its channels are authorized again (as the shard does). */
  private chanReauth(ws: FakeSocket): void {
    for (const name of [...ws.chans.keys()]) {
      if (!this.chanAllowed(ws, name)) {
        this.chanLeave(ws, name);
        this.send(ws, { t: "left", ch: name, code: "channel_denied", message: `not allowed to join ${name}` });
        continue;
      }
      this.chanJoined(ws, name);
      this.chanBroadcast(ws, name, { t: "members", ch: name, join: [this.memberOf(ws, name)] });
    }
  }

  private send(ws: FakeSocket, m: ServerMessage | "pong"): void {
    ws.received.push(m);
    if (m === "pong" || !ws.batch) return ws.deliver(m === "pong" ? "pong" : stringify(m));
    if (!ws.outbox) {
      ws.outbox = [];
      queueMicrotask(() => {
        const out = ws.outbox ?? [];
        ws.outbox = null;
        if (out.length > 1) ws.batchesOut++;
        if (out.length) ws.deliver(out.length === 1 ? out[0]! : `[${out.join(",")}]`);
      });
    }
    ws.outbox.push(stringify(m));
  }

  private verify(token: string): FakeIdentity | null {
    if (this.opts.verify) return this.opts.verify(token);
    const m = /^user:([^:]+)(?::(\d+))?$/.exec(token);
    if (!m) return null;
    return m[2] ? { subject: m[1]!, exp: Number(m[2]) } : { subject: m[1]! };
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  /** @internal */
  receive(ws: FakeSocket, raw: string, inner = false, sentOpen = false): void {
    if (ws.readyState !== 1 && !(sentOpen && ws.closedByClient)) return;
    if (raw !== "ping" && !inner) ws.framesIn++;
    if (raw === "ping") {
      ws.sent.push("ping");
      if (!ws.silent) this.send(ws, "pong");
      return;
    }
    if (ws.batch && raw.startsWith("[")) {
      ws.batchesIn++;
      const all = parse(raw) as unknown[];
      // As the runtime (`MAX_BATCH_MESSAGES`): a larger batch is refused whole, nothing of it runs.
      if (all.length === 0 || all.length > MAX_BATCH_MESSAGES) return this.send(ws, { t: "err", code: "bad_frame", message: `a batch frame carries 1 to ${MAX_BATCH_MESSAGES} messages` });
      ws.batchSizes.push(all.length);
      for (const m of all) this.receive(ws, stringify(m), true, sentOpen);
      return;
    }
    let msg: ClientMessage;
    try {
      msg = this.opts.decodeClientMessage ? this.opts.decodeClientMessage(raw) : strictDecode(raw);
    } catch (e) {
      ws.sent.push(raw as never);
      this.send(ws, { t: "err", code: (e as { code?: string }).code ?? "bad_frame", message: (e as Error).message });
      return;
    }
    ws.sent.push(msg);
    const shard = this.shard(ws.shard);
    if (msg.t !== "hello" && !ws.hello) {
      this.send(ws, { t: "err", code: "no_hello", message: "send hello first" });
      return;
    }
    // An expired token never runs anything anonymously: the frame is refused until the client sends `auth`.
    if ((msg.t === "sub" || msg.t === "mut" || msg.t === "q") && this.expired(ws.identity)) {
      const error = { code: "auth_expired", message: "the token expired; send {t:\"auth\"} with a fresh one" };
      this.send(ws, this.authExpired(ws));
      if (msg.t === "mut") return this.send(ws, { t: "mres", mid: msg.mid, ok: false, error });
      if (msg.t === "q") return this.send(ws, { t: "qres", qid: msg.qid, ok: false, error });
      return this.send(ws, { t: "err", ...error, qid: msg.qid });
    }
    switch (msg.t) {
      case "hello": {
        if (ws.hello) return this.send(ws, { t: "err", code: "duplicate_hello", message: "hello already received" });
        if (msg.token !== undefined) {
          const id = this.verifyFresh(msg.token);
          if (!id) this.send(ws, this.refusal(msg.token));
          else ws.identity = id;
        }
        ws.clientId = msg.clientId;
        ws.hello = true;
        ws.rowdiff = msg.features?.includes("rowdiff") === true;
        ws.vdiff = this.opts.vdiff !== false && msg.features?.includes("vdiff") === true;
        ws.ident = this.opts.ident === true && msg.features?.includes("ident") === true;
        const batch = this.opts.batch === true && msg.features?.includes("batch") === true;
        ws.ephemeral = !!this.opts.ephemeral && msg.features?.includes("ephemeral") === true;
        const features = [...(ws.rowdiff ? ["rowdiff"] : []), ...(ws.vdiff ? ["vdiff"] : []), ...(ws.ident ? ["ident"] : []), ...(this.opts.query && msg.features?.includes("query") ? ["query"] : []), ...(this.opts.ack && msg.features?.includes("ack") ? ["ack"] : []), ...(batch ? ["batch"] : []), ...(this.opts.queryBatch && msg.features?.includes("qbatch") ? ["qbatch"] : []), ...(ws.ephemeral ? ["ephemeral"] : []), ...(this.opts.colo && msg.features?.includes("rum") ? ["rum"] : [])];
        const colo = this.opts.colo && msg.features?.includes("rum") ? this.opts.colo : undefined;
        this.send(ws, { t: "ready", shard: shard.name, version: shard.version, epoch: shard.epoch, ...(features.length ? { features } : {}), ...(colo ? { colo } : {}) });
        ws.batch = batch;
        return;
      }
      case "q": {
        if (this.opts.refuseQ) return this.send(ws, { t: "err", code: "bad_frame", message: 'unknown frame type "q"' });
        try {
          const { value } = this.runQuery(shard, msg.fn, msg.args, ws.identity);
          this.send(ws, { t: "qres", qid: msg.qid, ok: true, value, version: shard.version });
        } catch (e) {
          this.send(ws, { t: "qres", qid: msg.qid, ok: false, error: errInfo(e, "Error") });
        }
        return;
      }
      case "sub": {
        if (msg.resume?.ik !== undefined && this.opts.ident !== true) {
          return this.send(ws, { t: "err", code: "bad_frame", message: 'unknown field "ik"' });
        }
        const k = JSON.stringify(msg.qid);
        const existing = ws.subs.get(k);
        // (As the runtime: not registered.)
        if (!this.opts.queries?.[msg.fn]) return this.send(ws, { t: "err", code: "FunctionNotFound", message: `Function ${msg.fn} not found`, qid: msg.qid });
        // Re-subscribing an errored qid re-runs it; a healthy duplicate is a client bug.
        if (existing && !existing.error) return this.send(ws, { t: "err", code: "duplicate_qid", message: "qid already subscribed", qid: msg.qid });
        const sub: SubState = { qid: msg.qid, fn: msg.fn, args: msg.args, json: "", reads: null, value: null, error: null };
        ws.subs.set(k, sub);
        this.evaluate(shard, ws, sub);
        const sameIdentity = ws.ident
          ? msg.resume?.ik === identTag(ws.identity)
          : shard.subIdentity.get(`${ws.clientId}\n${k}`) === identTag(ws.identity);
        if (!sub.error && msg.resume && sub.reads && sameIdentity && this.resumeUnchanged(shard, msg.resume, sub.reads)) {
          return this.send(ws, { t: "snap", qid: msg.qid, version: shard.version, unchanged: true });
        }
        return this.sendSnap(shard, ws, sub);
      }
      case "unsub":
        ws.subs.delete(JSON.stringify(msg.qid));
        return;
      case "mut":
        return this.mut(shard, ws, msg);
      case "auth": {
        // `token: null` = sign out: the socket continues anonymously.
        let id: FakeIdentity | null = null;
        if (msg.token !== null) {
          id = this.verifyFresh(msg.token);
          if (!id) return this.send(ws, this.refusal(msg.token));
        }
        // As the runtime (`takeIdentity`): the same caller with the same claims has every value already, so nothing is sent.
        // (But there a query that read a field that every token has anew, such as `iat`, runs again, and is sent if its
        // result changed: `renewedInPlace`. Not here.)
        const renewal = sameClaims(ws.identity, id) && !ws.toldExpired && !this.expired(ws.identity);
        ws.identity = id;
        ws.toldExpired = ws.revoked = false;
        if (renewal) return this.chanReauth(ws);
        // Identity changed: every subscription of this socket is re-evaluated (new snap, or err for failing ones).
        for (const sub of ws.subs.values()) {
          this.evaluate(shard, ws, sub);
          this.sendSnap(shard, ws, sub);
        }
        this.chanReauth(ws);
        return;
      }
      case "join":
      case "leave":
      case "pub":
        return this.chanFrame(ws, msg);
    }
  }

  private mut(shard: ShardState, ws: FakeSocket, msg: Extract<ClientMessage, { t: "mut" }>): void {
    const key = `${identityKey(ws.identity)}\n${ws.clientId ?? ""}\n${JSON.stringify(msg.mid)}`;
    const hit = shard.dedup.get(key);
    if (hit) return this.send(ws, { ...hit, mid: msg.mid });
    const held = this.holding.get(ws.shard);
    if (held) return void held.push({ ws, msg, identity: ws.identity, key });
    this.runMut(shard, ws, msg, ws.identity, key);
  }

  /** Runs a mutation frame as the identity it arrived with, recording its `mres` under that arrival's dedup key. */
  private runMut(shard: ShardState, ws: FakeSocket, msg: Extract<ClientMessage, { t: "mut" }>, identity: FakeIdentity | null, key: string): void {
    const out = this.runMutation(shard, msg.fn, msg.args, identity, { ws, mid: msg.mid });
    const mres: Extract<ServerMessage, { t: "mres" }> = out.ok
      ? { t: "mres", mid: msg.mid, ok: true, value: out.value, version: out.version }
      : { t: "mres", mid: msg.mid, ok: false, error: out.error };
    shard.dedup.set(key, mres);
    this.send(ws, mres);
  }

  private expired(identity: FakeIdentity | null): boolean {
    return identity?.exp !== undefined && identity.exp * 1000 <= this.now();
  }

  /** Its token expired or was revoked: it gets nothing, and is told so once until its next `auth` (runtime `expiredSocket`). */
  private blocked(ws: FakeSocket): boolean {
    if (!this.expired(ws.identity)) return false;
    if (!ws.toldExpired) {
      ws.toldExpired = true;
      this.send(ws, this.authExpired(ws));
    }
    return true;
  }

  private authExpired(ws: FakeSocket): ServerMessage {
    return ws.revoked ? { t: "authExpired", revoked: true } : { t: "authExpired" };
  }

  private refusal(token: string): ServerMessage {
    return this.opts.revoked?.(token)
      ? { t: "err", code: "unauthenticated", message: "access revoked: sign in again", revoked: true }
      : { t: "err", code: "unauthenticated", message: "invalid token" };
  }

  /** A verified, unexpired identity, not revoked, or null. */
  private verifyFresh(token: string): FakeIdentity | null {
    if (this.opts.revoked?.(token)) return null;
    const id = this.verify(token);
    return id && !this.expired(id) ? id : null;
  }

  /** (Re-)run a subscription's query, recording value/error. Returns true when its visible state changed. */
  private evaluate(shard: ShardState, ws: FakeSocket, sub: SubState): boolean {
    const before = sub.json;
    try {
      const r = this.runQuery(shard, sub.fn, sub.args, ws.identity);
      sub.reads = r.reads;
      sub.json = stringify(r.value);
      sub.value = r.value;
      sub.error = null;
    } catch (e) {
      // keep the previous reads (if any) so the query is retried when that data changes again
      sub.error = errInfo(e, "Error");
      sub.json = `\u0000error:${sub.error.code}:${sub.error.message}`;
    }
    return sub.json !== before;
  }

  /** Full snapshot (or `err` with qid) of one subscription; remembers its identity for `resume`. */
  private sendSnap(shard: ShardState, ws: FakeSocket, sub: SubState): void {
    if (sub.error) return this.send(ws, { t: "err", ...sub.error, qid: sub.qid });
    if (ws.ident) return this.send(ws, { t: "snap", qid: sub.qid, version: shard.version, value: sub.value, ik: identTag(ws.identity) });
    shard.subIdentity.set(`${ws.clientId}\n${JSON.stringify(sub.qid)}`, identTag(ws.identity));
    this.send(ws, { t: "snap", qid: sub.qid, version: shard.version, value: sub.value });
  }

  private resumeUnchanged(shard: ShardState, resume: { version: number; epoch: string }, reads: Set<string>): boolean {
    if (resume.epoch !== shard.epoch || resume.version > shard.version) return false;
    if (resume.version === shard.version) return true;
    const since = shard.changelog.filter((c) => c.version > resume.version);
    if (since.length !== shard.version - resume.version) return false;
    return !since.some((c) => [...c.tables].some((t) => reads.has(t)));
  }

  // ---------------------------------------------------------------------------------------------- execution

  private db(shard: ShardState, reads: Set<string>, writes: Set<string> | null): FakeDb {
    const table = (t: string) => {
      let m = shard.tables.get(t);
      if (!m) shard.tables.set(t, (m = new Map()));
      return m;
    };
    const ro = () => {
      throw new FakeFunctionError("read_only", "queries cannot write");
    };
    return {
      all: (t) => {
        reads.add(t);
        return [...table(t).values()].map((r) => ({ ...r })) as any;
      },
      where: (t, f, v) => {
        reads.add(`${t}#${f}=${stableStringify(v)}`);
        return [...table(t).values()].filter((r) => stableStringify(r[f]) === stableStringify(v)).map((r) => ({ ...r })) as any;
      },
      insert: (t, row) => {
        if (!writes) return ro();
        // A given `_id` is kept (as `ctx.db.insert(table, doc, { id })`), unless it is taken.
        const given = typeof row._id === "string" && !table(t).has(row._id) ? row._id : undefined;
        let id = given;
        // A generated one skips ids taken by an explicit `_id` (`messages_1` inserted by hand, then one without).
        while (id === undefined || (id !== given && table(t).has(id))) id = `${t}_${++shard.nextId}`;
        table(t).set(id, { ...row, _id: id });
        touch(writes, t, table(t).get(id));
        return id;
      },
      patch: (t, id, fields) => {
        if (!writes) return ro();
        const cur = table(t).get(id);
        if (!cur) throw new FakeFunctionError("not_found", `${t} ${id} not found`);
        table(t).set(id, { ...cur, ...fields });
        touch(writes, t, cur);
        touch(writes, t, table(t).get(id));
      },
      delete: (t, id) => {
        if (!writes) return ro();
        const cur = table(t).get(id);
        if (table(t).delete(id)) touch(writes, t, cur);
      },
    };
  }

  private runQuery(shard: ShardState, fn: string, args: Record<string, unknown>, identity: FakeIdentity | null) {
    const q = this.queries[fn];
    if (!q) throw new FakeFunctionError("FunctionNotFound", `Function ${fn} not found`);
    const reads = new Set<string>();
    const value = q(this.db(shard, reads, null), args, { identity, shard: shard.name });
    return { value: value === undefined ? null : value, reads };
  }

  private runMutation(
    shard: ShardState,
    fn: string,
    args: Record<string, unknown>,
    identity: FakeIdentity | null,
    origin?: { ws: FakeSocket; mid: Id },
  ): { ok: true; value: unknown; version: number } | { ok: false; error: { code: string; message: string } } {
    const m = this.mutations[fn];
    if (!m) return { ok: false, error: { code: "FunctionNotFound", message: `Function ${fn} not found` } };
    this.executions++;
    const snapshot = new Map([...shard.tables].map(([k, v]) => [k, new Map(v)]));
    const writes = new Set<string>();
    let value: unknown;
    try {
      value = m(this.db(shard, new Set(), writes), args, { identity, shard: shard.name });
    } catch (e) {
      shard.tables = snapshot;
      return { ok: false, error: errInfo(e, "Error") };
    }
    if (writes.size) {
      shard.version++;
      shard.changelog.push({ version: shard.version, tables: writes });
      const keep = this.opts.changeLogVersions ?? 256;
      while (shard.changelog.length > keep) shard.changelog.shift();
      this.publish(shard, writes, origin);
    }
    return { ok: true, value: value === undefined ? null : value, version: shard.version };
  }

  /**
   * Re-run every subscription whose reads intersect `writes` (or that never succeeded); one `patch` per socket with
   * changes, listing the mutation's mid on its own socket. Failing queries send `err` (once per distinct error).
   */
  private publish(shard: ShardState, writes: Set<string>, origin?: { ws: FakeSocket; mid: Id }): void {
    for (const ws of this.open(shard.name)) {
      // As the runtime (`deliverOne`): a socket whose token expired or was revoked gets nothing until its `auth`, which
      // evaluates every subscription again.
      if (this.expired(ws.identity)) {
        // Told once, when there is something for it.
        if ([...ws.subs.values()].some((sub) => !sub.reads || [...sub.reads].some((t) => writes.has(t)))) this.blocked(ws);
        continue;
      }
      const changes: PatchChange[] = [];
      for (const sub of ws.subs.values()) {
        if (sub.reads && ![...sub.reads].some((t) => writes.has(t))) continue;
        const prev = sub.error === null && sub.json !== "" ? sub.value : undefined;
        if (!this.evaluate(shard, ws, sub)) continue;
        if (sub.error) this.send(ws, { t: "err", ...sub.error, qid: sub.qid });
        else {
          const diff = ws.rowdiff && prev !== undefined ? rowDiff(prev, sub.value, sub.json) : null;
          const vdiff = !diff && ws.vdiff && prev !== undefined ? valueDiffJson(prev, encodeParts(prev), sub.value, encodeParts(sub.value)) : null;
          changes.push(diff ? { qid: sub.qid, diff } : vdiff ? { qid: sub.qid, vdiff: parse(vdiff) as never } : { qid: sub.qid, value: sub.value });
        }
      }
      if (changes.length) this.send(ws, { t: "patch", version: shard.version, changes, mids: origin?.ws === ws ? [origin.mid] : [] });
    }
  }
}

/** A write touches the table (full scans) and every `field=value` of the row (`where` reads). */
function touch(writes: Set<string>, t: string, row: Record<string, unknown> | undefined): void {
  writes.add(t);
  if (row) for (const [f, v] of Object.entries(row)) writes.add(`${t}#${f}=${stableStringify(v)}`);
}

/** The caller and the claims, apart from what every new token has of its own: as the runtime's `callerId`, but for which of those a token has. */
function callerKey(id: FakeIdentity | null): string | null {
  const lasting = (o: object | undefined) => Object.fromEntries(Object.entries(o ?? {}).filter(([k, v]) => v !== undefined && !["exp", "iat", "nbf", "jti"].includes(k)));
  return id && stableStringify([lasting({ ...id, claims: undefined }), lasting(id.claims)]);
}
const sameClaims = (a: FakeIdentity | null, b: FakeIdentity | null): boolean => callerKey(a) === callerKey(b);

const identityKey = (identity: FakeIdentity | null): string => (identity ? `user:${identity.subject}` : "anon");

function errInfo(e: unknown, fallback: string): { code: string; message: string; data?: object | string | number | boolean | bigint | null; kind?: "app" } {
  const code = typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : fallback;
  const data = e instanceof FakeFunctionError ? e.data : undefined;
  const kind = e instanceof FakeFunctionError ? e.kind : undefined;
  return { code, message: e instanceof Error ? e.message : String(e), ...(data !== undefined ? { data } : {}), ...(kind && { kind }) };
}

/** Identity tag (feature "ident"): any stable short string per identity works for the fake. */
function identTag(identity: FakeIdentity | null): string {
  // As every shard's. (And as there, other claims of the same user are another tag.)
  if (!identity) return "950fm1zb10";
  let h = 5381;
  for (const ch of callerKey(identity)!) h = ((h * 33) ^ ch.charCodeAt(0)) >>> 0;
  return h.toString(36);
}

/** Same acceptance rules as the runtime decoder (keys, types), compact. */
function strictDecode(raw: string): ClientMessage {
  const bad = (m: string): never => {
    throw Object.assign(new Error(m), { code: "bad_frame" });
  };
  const m = parse(raw) as Record<string, unknown>;
  if (!m || typeof m !== "object" || Array.isArray(m)) bad("frame must be an object");
  const allowed: Record<string, [string[], string[]]> = {
    hello: [["t", "clientId", "protocol"], ["token", "features"]],
    sub: [["t", "qid", "fn", "args"], ["resume"]],
    q: [["t", "qid", "fn", "args"], []],
    unsub: [["t", "qid"], []],
    ack: [["t", "mids"], []],
    mut: [["t", "mid", "fn", "args"], []],
    auth: [["t", "token"], []],
    join: [["t", "ch"], ["state", "ref"]],
    leave: [["t", "ch"], []],
    pub: [["t", "ch", "data"], ["ref"]],
  };
  const spec = allowed[m.t as string] ?? bad(`unknown frame type ${JSON.stringify(m.t)}`);
  for (const k of spec[0]) if (!(k in m)) bad(`missing field "${k}"`);
  for (const k of Object.keys(m)) if (!spec[0].includes(k) && !spec[1].includes(k)) bad(`unknown field "${k}"`);
  if (m.t === "hello" && m.protocol !== 1) bad("protocol must be 1");
  if ("ref" in m && !(typeof m.ref === "number" && Number.isSafeInteger(m.ref) && m.ref >= 0)) bad(`"ref" must be a non-negative integer`);
  if ("args" in m && (!m.args || typeof m.args !== "object" || Array.isArray(m.args))) bad(`"args" must be an object`);
  return m as unknown as ClientMessage;
}

export { stableStringify };
export { FakeBrowser, type FakeTab } from "./testing-tabs.ts";
