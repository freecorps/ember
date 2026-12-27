// One target that does not answer never holds the others (#597, docs/design/auth-sharding.md §5.2 "A target that does not
// answer"). An Auth object has one alarm, whose turn sends every queue. A turn waits `SEND_WAIT_MS` for a send, writes it
// down as failed and goes on; the send's answer still counts until its timeout. The alarm stays open for such
// sends only while nothing else is due (`holdWhileAlone`), so a slow target is served whether or not the platform keeps a
// call its alarm no longer waits for. Pure TS (the Node walks run the drains).

/** What a turn waits for one send. */
export const SEND_WAIT_MS = 1_000;
/** How long an open alarm takes to see that something else is due. */
const LOOK_MS = 100;

export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
/** The outcome of `run`, which never rejects. Not async: a call that never ends would keep `run`, and the rows it sent. */
export const settled = <T>(run: () => Promise<T>): Promise<Settled<T>> => {
  const failed = (error: unknown): Settled<T> => ({ ok: false, error });
  try {
    return run().then((value): Settled<T> => ({ ok: true, value }), failed);
  } catch (error) {
    return Promise.resolve(failed(error));
  }
};

/** `p`, or null once `ms` have gone by. Its timer goes with it: one left behind would keep the object from hibernating. */
export async function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), Math.max(0, ms))))]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** To a target that did not fail before; to one that did (an announcement too, which holds no rows); a resync, whole. */
export type SendKind = "first" | "retry" | "resync";
/** One of them: until when its answer counts (and the alarm may stay open for it), and what it holds in memory (characters). */
export interface OpenSend {
  until: number;
  size: number;
  kind: SendKind;
  done: Promise<unknown>;
}
/** The sends of one object that a turn went on without, every queue's. */
export type OpenSends = Set<OpenSend>;

/** What an object's sends hold in memory, those under way and the open ones together: past it no send starts. */
export const OUT_BYTES = 16 * 1024 * 1024;
/** Past it no retry starts: the rest is for first tries, so targets that hang again never hold one that answers. */
export const RETRY_BYTES = 12 * 1024 * 1024;
/** Past this many, all queues of the object together, no send starts that is likely to be left open too: no retry, no resync. */
export const OPEN_SENDS = 100;
/**
 * Past it no resync starts, and the others carry `SMALL_BYTES` each. Only resyncs wait: one that answers slowly is open for as
 * long as all its pages take, and a change that failed once (a member removed) must not wait for another organization's.
 */
export const OPEN_BYTES = 8 * 1024 * 1024;
export const SMALL_BYTES = 64 * 1024;
/** What an open send counts for at least, whatever it carries: so `OUT_BYTES` bounds their number too (1,024). */
const SEND_FLOOR = 16 * 1024;
const sum = (open: OpenSends, resyncs: boolean): number => [...open].reduce((n, s) => ((s.kind === "resync") === resyncs ? n + Math.max(SEND_FLOOR, s.size) : n), 0);
/** What they count for in `OUT_BYTES`: resyncs for half of it at most, so one larger than that never holds the other sends. */
export const openBytes = (open: OpenSends): number => sum(open, false) + Math.min(OPEN_BYTES, sum(open, true));
/** Whether a send of this kind may start. */
export const roomFor = (open: OpenSends, kind: SendKind): boolean =>
  kind === "first" ? openBytes(open) < OUT_BYTES : open.size < OPEN_SENDS && (kind === "retry" ? openBytes(open) < RETRY_BYTES : sum(open, false) + sum(open, true) < OPEN_BYTES);
/** What one delivery may carry now: `max`, or little while much is open. */
export const batchBytes = (open: OpenSends, max: number): number => (roomFor(open, "resync") ? max : Math.min(max, SMALL_BYTES));
/** When the first of them ends, at the latest (now, without any): then there is room again. */
export const openUntil = (open: OpenSends): number => (open.size ? Math.max(Date.now() + 10, Math.min(...[...open].map((s) => s.until))) : Date.now());
/** What a drain is given to go on without a slow send. Without it, it waits for each send's whole timeout. */
export interface Late {
  waitMs: number;
  open: OpenSends;
  /** After a late answer was taken: when the queue is next due (null: nothing waits). */
  then(next: number | null): Promise<void> | void;
}
/** Keeps `work` in `open` until it ends; what it throws is logged, since nobody awaits it. */
export function keepOpen(open: OpenSends, until: number, size: number, kind: SendKind, what: string, work: Promise<unknown>): OpenSend {
  const entry: OpenSend = { until, size, kind, done: work.catch((e: unknown) => console.error(`ember: ${what}: a late answer could not be taken (it is sent again)`, e)).finally(() => open.delete(entry)) };
  open.add(entry);
  return entry;
}

/** The end of an alarm: it stays open for the sends still out while nothing else is due, each until its timeout. */
export async function holdWhileAlone(storage: { getAlarm(): Promise<number | null> }, open: OpenSends): Promise<void> {
  for (;;) {
    const waiting = [...open].filter((s) => s.until > Date.now());
    if (!waiting.length) return;
    const at = await storage.getAlarm();
    if (at !== null && at <= Date.now()) return;
    await within(Promise.race(waiting.map((s) => s.done)), LOOK_MS);
  }
}
