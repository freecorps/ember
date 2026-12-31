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
import type { ClientMessage, LastWord, LastWords, ServerMessage } from "./protocol.ts";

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
  /** Replace this member's state (a `join` again; the others see it). */
  setState(state: S): void;
  /** Messages from the other members. */
  subscribe(listener: (message: ChannelMessage<T>) => void): () => void;
  /** Status, error or member list changed. */
  onChange(listener: () => void): () => void;
  /** Leave (this handle; the channel is left once every handle of it has). */
  leave(): void;
}

/**
 * The last word of a handle, given ahead (#808, for `Presence`, whose `last-word.ts` reads it): a message for the others once
 * it has left, if its member stays in (another handle, or another tab with `multiTab`). Said by `leave()`, or once the channel
 * is back when it could not be said then; and by the leader tab for a tab that is gone. Again: in place of the one before.
 * Under a symbol, and only for this handle with this `publish`: one that an app wraps or patches does not take it (it would go
 * out behind the app's `publish`). Configurable, for a `Proxy` that gives something else for it.
 */
const LAST_WORD = Symbol.for("ember.channel.lastWord");
let handleIds = 0;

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
   * than the one that the shard took last. `refused`: the shard did not take that token.
   */
  ready(shard: string): { ephemeral: boolean; foreign: boolean; refused?: EmberError | undefined } | null;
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
  /** To the leader tab, when the socket is one of its (`multiTab`); nothing otherwise. */
  keep(shard: string, m: LastWords): void;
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
  /** It is `refused` because the shard refused the token (`keepOut`), not the channel. */
  tokenRefused: boolean;
  self: string | null;
  byId: Map<string, { id: string; user: string | null; state: unknown }>;
  members: readonly ChannelMember[];
  /** Whom that list was for (`ChannelHost.as`). */
  as?: unknown;
  /** `members` when the token source was last replaced: not for a handle opened since. */
  before: readonly ChannelMember[];
  listeners: Set<(m: ChannelMessage) => void>;
  watchers: Set<() => void>;
  /** The last word of each handle that gave one (`Channel.lastWord`). */
  words: Map<object, LastWord>;
  /** Those of handles that left while the channel was not in, with others still there: said once it is back on this socket. */
  unsaid: LastWord[];
  /** The user of its member when it was last in (undefined: it never was): those words are of theirs. */
  user: string | null | undefined;
  retry: ReturnType<typeof setTimeout> | null;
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
      e = { shard, name, handles: 0, state: undefined, accepted: undefined, asked: null, status: "connecting", error: null, tokenRefused: false, self: null, byId: new Map(), members: EMPTY, before: EMPTY, listeners: new Set(), watchers: new Set(), words: new Map(), unsaid: [], user: undefined, retry: null, sentGen: null };
      this.entries.set(key, e);
      let set = this.byShard.get(shard);
      if (!set) this.byShard.set(shard, (set = new Set()));
      set.add(e);
    }
    e.handles++;
    if (opts.state !== undefined) e.state = { v: opts.state };
    const entry = e;
    const { before } = e;
    const mine = { id: handleIds++, listeners: new Set<(m: ChannelMessage) => void>(), watchers: new Set<() => void>(), left: false };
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
        return !mine.left && this.publish(entry, data);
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
        if (word) {
          entry.words.delete(mine);
          // (Not said now: a leader tab goes on keeping it, and says it if the `leave` of the last handle comes first.)
          if (this.publish(entry, word.data)) this.keepWords(entry);
          else entry.unsaid.push(word);
        }
        if (--entry.handles > 0) return;
        this.forget(entry, true);
      },
    };
    const give = (data: T): void => {
      sendable(data, "data");
      if (mine.left) return;
      entry.words.set(mine, { id: mine.id, data });
      this.keepWords(entry);
    };
    const { publish } = handle;
    return Object.defineProperty(handle, LAST_WORD, { value: (asked: object) => (asked === handle && handle.publish === publish ? give : undefined), configurable: true });
  }

  private publish(e: Entry, data: unknown): boolean {
    // (Never `joined` on a socket that runs as the user before: `pause`, `onAuth`.)
    if (e.status !== "joined" || !this.host.ready(e.shard)?.ephemeral) return false;
    this.host.send(e.shard, { t: "pub", ch: e.name, data });
    return true;
  }

  /** What the leader tab says if this one is gone: all of it, in place of what it had. */
  private keepWords(e: Entry): void {
    if (this.host.ready(e.shard)?.ephemeral) this.host.keep(e.shard, { t: "last", ch: e.name, words: [...e.unsaid, ...e.words.values()] });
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
    if (r.refused) return this.refuse(e, r.refused, true);
    // It would go out as the user before: `onAuth` sends it.
    if (r.foreign) return this.host.ask(e.shard);
    // (With the join, since a socket's leader knows nothing of the one before.)
    if (e.status !== "joined" && (e.words.size || e.unsaid.length)) this.keepWords(e);
    const ref = this.nextRef++;
    this.host.send(e.shard, e.state ? { t: "join", ch: e.name, state: e.state.v, ref } : { t: "join", ch: e.name, ref });
    e.asked = { ref, state: e.state };
    e.sentGen = this.gen;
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
  private refuse(e: Entry, error: EmberError, tokenRefused = false): void {
    if (this.out(e, error, tokenRefused)) this.notify(e);
  }

  /** The same, but its listeners are to be told. False when it is so already. */
  private out(e: Entry, error: EmberError, tokenRefused: boolean): boolean {
    if (e.status === "refused" && e.error === error) return false;
    e.status = "refused";
    e.error = error;
    e.tokenRefused = tokenRefused;
    e.self = null;
    e.unsaid = []; // (its member is out, and what the others had of it)
    e.byId.clear();
    e.members = EMPTY;
    return true;
  }

  /**
   * The shard refused the current token and goes on with the claims before it (#807): no channel is in under those, until
   * it takes another one (`onAuth`). The shard has the member in its rooms yet: it leaves them.
   */
  keepOut(shard: string, error: EmberError): void {
    const told: Entry[] = [];
    for (const e of this.byShard.get(shard) ?? []) {
      if (e.status === "unsupported") continue;
      this.host.send(shard, { t: "leave", ch: e.name });
      if (this.out(e, error, true)) told.push(e);
    }
    // (All of them are out by now: who is told may replace the source, and this refusal is over then for the others too.)
    for (const e of told) this.notify(e);
  }

  /** Another token, or another socket, is tried: what the shard said of the one before is over. True if it had said so. */
  private triedAgain(e: Entry): boolean {
    if (e.status !== "refused" || !e.tokenRefused) return false;
    e.status = "connecting";
    e.error = null;
    return true;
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
      // Its member goes with the socket; a shared one stays, and the leader has said these.
      e.unsaid = [];
      if (e.status === "joined") e.status = "connecting";
      else if (!this.triedAgain(e)) continue;
      this.notify(e);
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
      if (e.status === "joined") e.status = "connecting";
      else if (!this.triedAgain(e)) continue;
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
   * The socket runs with the token of now: an `auth` went out (one with other claims of the same user: and the shard took
   * it), or the one it had is the new source's too. Refused channels try again, those that waited for it (`pause`) join,
   * and a refusal of a join still waiting for its answer is tried again when it comes. `other`: it runs as someone else (or
   * nobody) from this `auth` on. Every channel joins again, and what the shard sent before it ran the `auth` is not taken:
   * it may be for the user before only.
   */
  onAuth(shard: string, other = false): void {
    this.gen++;
    if (other) this.floors.set(shard, this.nextRef);
    // (A copy: one opened by who is told here has asked already.)
    const all = [...(this.byShard.get(shard) ?? [])].filter((e) => e.status !== "unsupported");
    if (other) this.empty(all);
    for (const e of all) {
      if (e.status === "closed") continue; // (left by who was told of another one)
      const tell = this.triedAgain(e) || other;
      if (other || e.status === "refused" || (e.status === "connecting" && !e.asked)) this.sendJoin(e);
      if (tell) this.notify(e);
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
        // (Not as another user: what the one before showed goes with them.)
        const same = me?.user === e.user;
        e.user = me?.user;
        if (e.unsaid.length) {
          for (const w of e.unsaid.splice(0)) if (same) this.publish(e, w.data);
          this.keepWords(e);
        }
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
