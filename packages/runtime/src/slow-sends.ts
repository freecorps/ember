// One target that does not answer never holds the others (#597, docs/design/auth-sharding.md §5.2 "A target that does not
// answer"). An Auth object has one alarm, whose turn sends every queue. A turn waits `SEND_WAIT_MS` for a send, writes it
// down as a failed attempt and goes on; the send's answer still counts until its timeout. The alarm stays open for such
// sends only while nothing else is due (`holdWhileAlone`), so a slow target is served whether or not the platform keeps a
// call its alarm no longer waits for. Pure TS (the Node walks run the drains).

/** What a turn waits for one send. */
export const SEND_WAIT_MS = 1_000;
/** How long an open alarm takes to see that something else is due. */
const LOOK_MS = 100;

export type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };
/** The outcome of `run`, which never rejects. */
export const settled = async <T>(run: () => Promise<T>): Promise<Settled<T>> => {
  try {
    return { ok: true, value: await run() };
  } catch (error) {
    return { ok: false, error };
  }
};

/** `p`, or null once `ms` have gone by. */
export async function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), Math.max(0, ms))))]);
  } finally {
    clearTimeout(timer);
  }
}

/** The sends of one object that a turn went on without: until when the alarm may stay open for each. */
export type OpenSends = Set<{ until: number; done: Promise<unknown> }>;
/** What a drain is given to go on without a slow send. Without it, it waits for each send's whole timeout. */
export interface Late {
  waitMs: number;
  open: OpenSends;
  /** After a late answer was taken: when the queue is next due (null: nothing waits). */
  then(next: number | null): Promise<void> | void;
}
/** Keeps `work` in `open` until it ends; what it throws is logged, since nobody awaits it. */
export function keepOpen(open: OpenSends, until: number, what: string, work: Promise<unknown>): { until: number } {
  const entry = { until, done: work.catch((e: unknown) => console.error(`ember: ${what}: a late answer could not be taken (it is sent again)`, e)).finally(() => open.delete(entry)) };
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
