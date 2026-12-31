/**
 * Ephemeral channels on the client (feature "ephemeral", contracts.md): `client.channel(name, { shard, state })` joins
 * a room of the shard's sockets. Messages are broadcast in memory by the shard (no row, no version): nothing is
 * persisted, replayed or queued here. A message published while the channel is not joined is dropped (`publish`
 * returns false). The channel is joined again on every new socket and whenever the socket's identity changes, with
 * its last state; the member list is the shard's (one member per socket: tabs sharing a socket with `multiTab` share
 * one member).
 *
 * The socket runs as whoever the shard was last told. From `setAuth` until the new source's token is on it, that is still
 * the user before: nothing is joined or published, and nothing that arrives is taken (`pause`, `ChannelHost.ready`).
 */
import { unencodable } from "@freecorps/ember-values";
import { EmberError } from "./errors.ts";
import type { ClientMessage, ServerMessage } from "./protocol.ts";

/** A member of a channel: one per socket. `user` is the subject of its identity (null: anonymous). */
export interface ChannelMember<S = unknown> {
  readonly id: string;
  readonly user: string | null;
  readonly state: S | undefined;
  /** This client's own member (its socket's). */
  readonly self: boolean;
}

/** A message another member published. */
export interface ChannelMessage<T = unknown> {
  readonly data: T;
  /** The member that sent it (`ChannelMember.id`). */
  readonly from: string;
  readonly user: string | null;
}

/**
 * - `connecting`: no socket yet, or waiting for `joined` (or for the token of a source given to `setAuth`).
 * - `joined`: in; messages flow.
 * - `refused`: the shard did not let it in (`error()` says why: `channel_denied`, `auth_expired`, …). Tried again on the
 *   next socket and after an identity change.
 * - `unsupported`: the shard's runtime does not speak feature "ephemeral".
 * - `closed`: `leave()` (or the client closed).
 */
export type ChannelStatus = "connecting" | "joined" | "refused" | "unsupported" | "closed";

export interface ChannelOptions<S = unknown> {
  /** The shard whose sockets the channel lives on (default: the client's `defaultShard`). Channels are per shard. */
  shard?: string;
  /** This member's state, seen by every member (at most 512 chars of JSON; typed by the app's `state` validator). */
  state?: S;
}

export interface Channel<T = unknown, S = unknown> {
  readonly name: string;
  readonly shard: string;
  status(): ChannelStatus;
  /** The last refusal (`left` or an `err` about this channel), or null. */
  error(): EmberError | null;
  /** The members, in the order they joined (a new array whenever it changes; the same one otherwise). */
  members(): readonly ChannelMember<S>[];
  /** This client's member id while joined. */
  self(): string | null;
  /** Broadcast to the other members: false (dropped) unless joined. */
  publish(data: T): boolean;
  /**
   * What the others are told once this handle is gone (`leave()`, or its tab with `multiTab`, also a crashed one) while its
   * member stays in, for another handle or tab: "my cursor is gone". Replaces the one before; undefined: nothing. When the
   * member itself leaves, the others hear that, and not this.
   */
  lastWord?(data: T | undefined): void;
  /** Replace this member's state (a `join` again; the others see it). */
  setState(state: S): void;
  /** Messages from the other members. */
  subscribe(listener: (message: ChannelMessage<T>) => void): () => void;
  /** Status, error or member list changed. */
  onChange(listener: () => void): () => void;
  /** Leave (this handle; the channel is left once every handle of it has). */
  leave(): void;
}

/** What the channels need from the client. */
export interface ChannelHost {
  /** The shard of a channel (the default shard when none is given); throws without one. */
  shardOf(shard: string | undefined): string;
  /** The shard's socket is wanted (opened if needed). */
  ensure(shard: string): void;
  /** Nothing of the shard is wanted any more (it may close after the idle timeout). */
  release(shard: string): void;
  /**
   * `ready` (with whether the shard speaks "ephemeral"), or null while there is no ready socket. `foreign`: the token
   * source was replaced, and the socket does not run with the new one's token yet; or the current token has other claims
   * than the one that the shard took last. `refused`: the shard did not take that token. `lastWords`: the socket is a tab's
   * through a leader that takes `last` frames.
   */
  ready(shard: string): { ephemeral: boolean; foreign: boolean; refused?: EmberError | undefined; lastWords?: boolean } | null;
  /**
   * A channel of the shard waits for the token of the source given to `setAuth`, or for the shard to take the current one:
   * the source or the shard is asked, if nothing is about to do that.
   */
  ask(shard: string): void;
  /** Whom the shard's socket runs as, for `mine`. */
  as(shard: string): unknown;
  /** Whether that is who the client is signed in as now (or signed out). */
  mine(as: unknown): boolean;
  send(shard: string, m: ClientMessage): void;
  report(e: EmberError, shard: string): void;
  /** The first channel of the shard is joined now: its socket must start sending often enough for the shard's TTL. */
  joinedFirst?(shard: string): void;
}

interface Entry {
  shard: string;
  name: string;
  handles: number;
  /** The state asked for (`open`, `setState`): what the next `join` sends. */
  state: { v: unknown } | undefined;
  /** The state the shard holds for this member (its own entry in the last `joined`; undefined: none). */
  accepted: { v: unknown } | undefined;
  /** The last `join` out, under its `ref`, with the state it asked for, until the shard answers it. */
  asked: { ref: number; state: { v: unknown } | undefined } | null;
  status: ChannelStatus;
  error: EmberError | null;
  self: string | null;
  byId: Map<string, { id: string; user: string | null; state: unknown }>;
  members: readonly ChannelMember[];
  /** Whom that list was for (`ChannelHost.as`). */
  as?: unknown;
  /** `members` when the token source was last replaced: not for a handle opened since. */
  before: readonly ChannelMember[];
  listeners: Set<(m: ChannelMessage) => void>;
  watchers: Set<() => void>;
  retry: ReturnType<typeof setTimeout> | null;
  /** `lastWord` of each handle. */
  words: Map<object, unknown>;
  /** Those of the handles that left while it was not joined: said once it is again, on the same socket. */
  unsaid: unknown[];
  /** `Channels.gen` when its last `join` went out, until a `joined` answers (null: none waits). */
  sentGen: number | null;
}

const EMPTY: readonly ChannelMember[] = Object.freeze([]);

/**
 * A socket in a joined channel sends a frame (a `ping` when nothing else went) at least this often, whatever its
 * heartbeat interval: the shard closes a member silent for 90 s (`EPHEMERAL_TTL_MS`), and a third of that leaves room
 * for a lost frame or two.
 */
export const CHANNEL_KEEPALIVE_MS = 30_000;

/** Refusals of a member state itself (its JSON too large, or its validator): that state is not asked for again. */
const STATE_REFUSALS = new Set(["invalid_state", "too_large"]);

/** What a channel sends is checked at the call (#691): a state waits for the socket, where nobody could be told. */
function sendable(x: unknown, what: "data" | "state"): void {
  const why = unencodable(x, what);
  if (why) throw new EmberError("bad_args", why, undefined, { outcome: "rejected" });
}

export class Channels {
  private readonly entries = new Map<string, Entry>();
  private readonly byShard = new Map<string, Set<Entry>>();
  /** Bumped by every `auth` that goes out: a refusal of a join sent before it was about the identity before. */
  private gen = 0;
  /** `ref` of the next `join`: its answer (`joined`, `left`, `err`) carries it. */
  private nextRef = 0;
  /**
   * By shard, the first `ref` sent since its socket was told to run as someone else. A channel waiting to be in takes no
   * answer to an earlier one, nor one without a `ref`: they are about the identity before.
   */
  private readonly floors = new Map<string, number>();

  constructor(private readonly host: ChannelHost) {}

  /** Channels want this shard's socket. */
  has(shard: string): boolean {
    return (this.byShard.get(shard)?.size ?? 0) > 0;
  }

  /** Joined channels on the shard: its socket must look alive to the shard even when it only listens. */
  joined(shard: string): boolean {
    for (const e of this.byShard.get(shard) ?? []) if (e.status === "joined") return true;
    return false;
  }

  open<T, S>(name: string, opts: ChannelOptions<S>): Channel<T, S> {
    sendable(opts.state, "state");
    const shard = this.host.shardOf(opts.shard);
    const key = `${shard}\u0000${name}`;
    let e = this.entries.get(key);
    if (!e) {
      e = { shard, name, handles: 0, state: undefined, accepted: undefined, asked: null, status: "connecting", error: null, self: null, byId: new Map(), members: EMPTY, before: EMPTY, listeners: new Set(), watchers: new Set(), retry: null, words: new Map(), unsaid: [], sentGen: null };
      this.entries.set(key, e);
      let set = this.byShard.get(shard);
      if (!set) this.byShard.set(shard, (set = new Set()));
      set.add(e);
    }
    e.handles++;
    if (opts.state !== undefined) e.state = { v: opts.state };
    const entry = e;
    const { before } = e;
    const mine = { listeners: new Set<(m: ChannelMessage) => void>(), watchers: new Set<() => void>(), left: false };
    this.host.ensure(shard);
    if (entry.handles === 1 || opts.state !== undefined) this.sendJoin(entry);
    const handle: Channel<T, S> = {
      name,
      shard,
      status: () => (mine.left ? "closed" : entry.status),
      error: () => entry.error,
      members: () => (mine.left || entry.members === before ? EMPTY : entry.members) as readonly ChannelMember<S>[],
      // Only while joined: after the socket dropped, the id was the previous socket's (the next one gets another).
      self: () => (mine.left || entry.status !== "joined" ? null : entry.self),
      publish: (data: T) => {
        sendable(data, "data");
        // (Never `joined` on a socket that runs as the user before: `pause`, `onAuth`.)
        if (mine.left || entry.status !== "joined" || !this.host.ready(shard)?.ephemeral) return false;
        this.host.send(shard, { t: "pub", ch: name, data });
        return true;
      },
      lastWord: (data) => {
        sendable(data, "data");
        if (mine.left) return;
        if (data === undefined) entry.words.delete(mine);
        else entry.words.set(mine, data);
        if (entry.status === "joined") this.sendWords(entry);
      },
      setState: (state: S) => {
        sendable(state, "state");
        if (mine.left) return;
        entry.state = { v: state };
        this.sendJoin(entry);
      },
      subscribe: (listener) => {
        if (mine.left) return () => undefined;
        const l = listener as (m: ChannelMessage) => void;
        // A wrapper per call: the same function subscribed twice gets two deliveries and two unsubscribes.
        const w = (m: ChannelMessage) => l(m);
        entry.listeners.add(w);
        mine.listeners.add(w);
        return () => {
          entry.listeners.delete(w);
          mine.listeners.delete(w);
        };
      },
      onChange: (listener) => {
        if (mine.left) return () => undefined;
        const w = () => listener();
        entry.watchers.add(w);
        mine.watchers.add(w);
        return () => {
          entry.watchers.delete(w);
          mine.watchers.delete(w);
        };
      },
      leave: () => {
        if (mine.left) return;
        mine.left = true;
        for (const l of mine.listeners) entry.listeners.delete(l);
        for (const w of mine.watchers) entry.watchers.delete(w);
        const word = entry.words.get(mine);
        const last = --entry.handles === 0;
        // (Its member leaves, or its tab: the leader says it then. One that cannot, an older build: said here, as before.)
        if (word !== undefined && !(last && this.host.ready(shard)?.lastWords)) {
          entry.words.delete(mine);
          if (entry.status !== "joined") entry.unsaid.push(word);
          else {
            this.host.send(shard, { t: "pub", ch: name, data: word });
            this.sendWords(entry);
          }
        }
        if (last) this.forget(entry, true);
      },
    };
    return handle;
  }

  private forget(e: Entry, sendLeave: boolean): void {
    if (e.retry) clearTimeout(e.retry);
    e.retry = null;
    this.entries.delete(`${e.shard}\u0000${e.name}`);
    const set = this.byShard.get(e.shard);
    set?.delete(e);
    if (set && !set.size) this.byShard.delete(e.shard);
    e.status = "closed";
    e.self = null;
    e.asked = null;
    e.byId.clear();
    e.members = EMPTY;
    // (A refused one too: a `join` sent again since may let it in yet.)
    if (sendLeave && this.host.ready(e.shard)?.ephemeral) this.host.send(e.shard, { t: "leave", ch: e.name });
    this.notify(e);
    if (sendLeave) this.host.release(e.shard);
  }

  private sendJoin(e: Entry): void {
    const r = this.host.ready(e.shard);
    if (!r) return;
    if (!r.ephemeral) return this.unsupported(e);
    if (r.refused) return this.refuse(e, r.refused);
    // It would go out as the user before: `onAuth` sends it.
    if (r.foreign) return this.host.ask(e.shard);
    const ref = this.nextRef++;
    this.host.send(e.shard, e.state ? { t: "join", ch: e.name, state: e.state.v, ref } : { t: "join", ch: e.name, ref });
    e.asked = { ref, state: e.state };
    e.sentGen = this.gen;
  }

  /** The leader has what to say for this tab once it is gone (all of it). */
  private sendWords(e: Entry): void {
    if (this.host.ready(e.shard)?.lastWords) this.host.send(e.shard, { t: "last", ch: e.name, data: [...e.unsaid, ...e.words.values()] });
  }

  /**
   * The shard answered the last `join` with a refusal (`left`, or `err` for a member that stays in): a member state it
   * refused for what it is goes back to the one it holds (none: no state), so no later `join` asks for it again.
   * True when the state asked for changed.
   */
  private refused(e: Entry, ref: number | undefined, code: string): boolean {
    const asked = e.asked;
    if (ref === undefined || !asked || asked.ref !== ref) return false;
    e.asked = null;
    // Another `setState` since: that one is still to be tried.
    if (!STATE_REFUSALS.has(code) || !asked.state || e.state !== asked.state) return false;
    e.state = e.accepted;
    return true;
  }

  /** Not in, for `error`. */
  private refuse(e: Entry, error: EmberError): void {
    if (e.status === "refused" && e.error === error) return;
    e.status = "refused";
    e.error = error;
    e.self = null;
    e.byId.clear();
    e.members = EMPTY;
    this.notify(e);
  }

  /**
   * The shard refused the current token and goes on with the claims before it (#807): no channel is in under those, until
   * it takes another one (`onAuth`). The shard has the member in its rooms yet: it leaves them.
   */
  keepOut(shard: string, error: EmberError): void {
    for (const e of [...(this.byShard.get(shard) ?? [])]) {
      if (e.status === "closed" || e.status === "unsupported") continue; // (left by who was told of another one)
      this.host.send(shard, { t: "leave", ch: e.name });
      this.refuse(e, error);
    }
  }

  /** Too many joins at once: again a second later (and then every second until the shard's socket is ready again). */
  private retryLater(e: Entry): void {
    if (e.retry) return;
    e.retry = setTimeout(() => {
      e.retry = null;
      if (this.entries.get(`${e.shard}\u0000${e.name}`) !== e || e.status === "joined" || e.asked) return;
      // No socket now: `onReady` joins on the next one, unless this entry is refused again by then. (One that still runs as
      // the user before: `onAuth` joins.)
      if (!this.host.ready(e.shard)) return this.retryLater(e);
      this.sendJoin(e);
    }, 1_000);
  }

  private unsupported(e: Entry): void {
    if (e.status === "unsupported") return;
    e.status = "unsupported";
    e.error = new EmberError("unsupported", `the runtime of shard ${e.shard} does not speak feature "ephemeral" (channels)`);
    this.notify(e);
  }

  private notify(e: Entry): void {
    for (const w of [...e.watchers]) {
      try {
        w();
      } catch {
        /* a watcher's own problem */
      }
    }
  }

  private rebuild(e: Entry): void {
    const self = e.self;
    e.members = Object.freeze([...e.byId.values()].map((m) => Object.freeze({ id: m.id, user: m.user, state: m.state, self: m.id === self })));
  }

  /** The shard's socket said `ready`: every channel of it joins (again), but one that did since (`onAuth`). */
  onReady(shard: string): void {
    const ephemeral = this.host.ready(shard)?.ephemeral === true;
    for (const e of [...(this.byShard.get(shard) ?? [])]) {
      if (e.status === "closed") continue; // (left by who was told of another one)
      // `unsupported` stays only on a socket that does not speak "ephemeral" either: one that does gets the join.
      if (e.status !== "unsupported" || ephemeral) e.status = "connecting";
      if (!e.asked) this.sendJoin(e);
      this.notify(e);
    }
  }

  /** The socket is gone: joined again on the next one. The member list stays until then, or until someone else signs in. */
  onGone(shard: string): void {
    this.floors.delete(shard);
    for (const e of this.byShard.get(shard) ?? []) {
      e.asked = null;
      // (Its member is gone with it.)
      e.unsaid = [];
      if (e.status === "joined") {
        e.status = "connecting";
        this.notify(e);
      }
    }
  }

  /**
   * The token source was replaced (`setAuth`): no channel is joined until its token is on the socket (`onAuth`). The
   * handles there are keep the member list until then, as it may be the same user's (`known`). Returns what tells them.
   */
  pause(): () => void {
    const out: Entry[] = [];
    for (const e of this.entries.values()) {
      e.before = e.members;
      e.asked = null;
      if (e.status !== "joined") continue;
      e.status = "connecting";
      out.push(e);
    }
    return () => out.forEach((e) => this.notify(e));
  }

  /**
   * Who is signed in is known, or changed: every list that was for someone else goes, whether there is a socket or not,
   * and no channel is in as them. Returns what tells them, once the sockets have the new token.
   */
  known(): () => void {
    const out = [...this.entries.values()].filter((e) => e.members !== EMPTY && !this.host.mine(e.as));
    this.empty(out);
    return () => out.forEach((e) => this.notify(e));
  }

  private empty(all: Entry[]): void {
    for (const e of all) {
      if (e.status === "joined") e.status = "connecting";
      e.byId.clear();
      e.members = EMPTY;
    }
  }

  /**
   * The socket runs with the token of now: an `auth` went out (one with other claims of the same user: and the shard took it), or the one it had is the new source's too. Refused channels
   * try again, those that waited for it (`pause`) join, and a refusal of a join still waiting for its answer is tried
   * again when it comes. `other`: it runs as someone else (or nobody) from this `auth` on. Every channel joins again, and
   * what the shard sent before it ran the `auth` is not taken: it may be for the user before only.
   */
  onAuth(shard: string, other = false): void {
    this.gen++;
    if (other) this.floors.set(shard, this.nextRef);
    // (A copy: one opened by who is told here has asked already.)
    const all = [...(this.byShard.get(shard) ?? [])].filter((e) => e.status !== "unsupported");
    if (other) this.empty(all);
    for (const e of all) {
      if (e.status === "closed") continue; // (left by who was told of another one)
      if (other) {
        this.sendJoin(e);
        this.notify(e);
      } else if (e.status === "refused" || (e.status === "connecting" && !e.asked)) this.sendJoin(e);
    }
  }

  /** An answer about the identity before (`floors`): a channel that is not in has asked again since. */
  private stale(e: Entry, ref: number | undefined): boolean {
    const floor = this.floors.get(e.shard);
    return e.status !== "joined" && floor !== undefined && (ref === undefined || ref < floor);
  }

  /**
   * Member lists of these channels were dropped (a frame of the identity before, decoded after an `auth`): joined again,
   * so the shard answers with the list as the identity now sees it (or refuses it).
   */
  resync(shard: string, names: readonly string[]): void {
    for (const name of new Set(names)) {
      const e = this.entries.get(`${shard}\u0000${name}`);
      if (e && (e.status === "joined" || e.status === "connecting")) this.sendJoin(e);
    }
  }

  /** `close()` of the client. */
  closeAll(): void {
    for (const e of [...this.entries.values()]) this.forget(e, false);
  }

  /** A channel frame (`joined`, `members`, `msg`, `left`, or an `err` with `ch`): true when it was one. */
  onMessage(shard: string, m: ServerMessage): boolean {
    switch (m.t) {
      case "joined": {
        const e = this.entries.get(`${shard}\u0000${m.ch}`);
        // `unsupported`: the shard's `ready` did not speak "ephemeral" (a stray frame does not make it joined).
        if (!e || e.status === "unsupported" || this.stale(e, m.ref)) return true;
        const first = !this.joined(shard);
        const was = e.status === "joined";
        e.sentGen = null;
        if (m.ref !== undefined && e.asked?.ref === m.ref) e.asked = null;
        e.status = "joined";
        e.error = null;
        e.self = m.self;
        e.as = this.host.as(shard);
        e.byId.clear();
        for (const x of m.members) e.byId.set(x.id, { id: x.id, user: x.user ?? null, state: x.state });
        // What the shard holds for this member: the state a refused update goes back to.
        const me = e.byId.get(m.self);
        e.accepted = me && me.state !== undefined ? { v: me.state } : undefined;
        this.rebuild(e);
        for (const data of e.unsaid.splice(0)) this.host.send(shard, { t: "pub", ch: e.name, data });
        // (A leader keeps them for as long as the tab is in.)
        if (!was && e.words.size) this.sendWords(e);
        this.notify(e);
        if (first) this.host.joinedFirst?.(shard);
        return true;
      }
      case "members": {
        const e = this.entries.get(`${shard}\u0000${m.ch}`);
        if (!e || e.status !== "joined") return true;
        for (const id of m.leave ?? []) e.byId.delete(id);
        for (const x of m.join ?? []) e.byId.set(x.id, { id: x.id, user: x.user ?? null, state: x.state });
        this.rebuild(e);
        this.notify(e);
        return true;
      }
      case "msg": {
        const e = this.entries.get(`${shard}\u0000${m.ch}`);
        if (!e || e.status !== "joined") return true;
        const msg: ChannelMessage = Object.freeze({ data: m.data, from: m.from, user: m.user ?? null });
        for (const l of [...e.listeners]) {
          try {
            l(msg);
          } catch (err) {
            this.host.report(new EmberError("listener_failed", (err as Error)?.message ?? String(err)), shard);
          }
        }
        return true;
      }
      case "left": {
        const e = this.entries.get(`${shard}\u0000${m.ch}`);
        if (!e || e.status === "unsupported" || this.stale(e, m.ref)) return true;
        if (e.sentGen !== null && e.sentGen < this.gen) {
          // The join went out before the last `auth`: refused with the token before it. Again, with the one now.
          this.sendJoin(e);
          return true;
        }
        e.sentGen = null;
        const reverted = this.refused(e, m.ref, m.code);
        this.refuse(e, new EmberError(m.code, m.message));
        // Its state refused (an update made offline, say): in again with the one the shard last accepted.
        if (reverted) this.sendJoin(e);
        else if (m.code === "rate_limited") this.retryLater(e);
        return true;
      }
      case "published":
        // The `multiTab` leader's (it asks with `ref`); never this client's.
        return true;
      case "err": {
        if (m.ch === undefined) return false;
        const e = this.entries.get(`${shard}\u0000${m.ch}`);
        if (!e || this.stale(e, m.ref)) return true;
        // A refused update of a member that stays in: it keeps the state the shard holds.
        const reverted = this.refused(e, m.ref, m.code);
        e.error = new EmberError(m.code, m.message);
        this.notify(e);
        // It asked to be in again (`onAuth`) and still waits for its `joined`: as after a `left`.
        if (e.status === "connecting" && !e.asked) {
          if (reverted) this.sendJoin(e);
          else if (m.code === "rate_limited") this.retryLater(e);
        }
        return true;
      }
      default:
        return false;
    }
  }
}
