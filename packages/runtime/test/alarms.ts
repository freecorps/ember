import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { Shard } from "../src/shard.ts";
import { System } from "../src/system.ts";

/** The objects whose own alarms are put off (`byHand`, `retire`), by id, each with the time of the alarm in the place of one that was. */
const held = new Map<string, number | null>();
/** How far. */
const PUT_OFF_MS = 600_000;
/** How long `runAlarm` looks for an alarm that the platform has taken and not yet begun: there is no sign of one. */
const TAKEN_MS = 1_000;
const LOOK_MS = 10;
type Alarmed = { alarm(info?: AlarmInvocationInfo): Promise<void> };
/** The alarm turns that an object is in, until they end, well or not: a test's own call may begin beside one of the platform's. */
const turns = new WeakMap<object, Promise<void>>();
/** The `info` of the calls that a test makes in the platform's place (`turnOf`). */
const ours = new WeakSet<AlarmInvocationInfo>();
/** How many, by the object's id. */
const under = new Map<string, number>();
/** From here on `alarmOver` knows of the alarm turns of the objects of this class. */
export function watchAlarms({ prototype }: { prototype: Alarmed }): void {
  const real = prototype.alarm;
  prototype.alarm = function (this: Alarmed, info?: AlarmInvocationInfo) {
    const { id, storage } = (this as unknown as { ctx: DurableObjectState }).ctx;
    // Only the platform's own call has an `info`. The alarm is spent then: another takes its place, for `runAlarm` to find.
    if (info && !ours.has(info) && held.has(id.toString())) {
      const at = Date.now() + PUT_OFF_MS;
      held.set(id.toString(), at);
      return storage.setAlarm(at);
    }
    const key = id.toString();
    const before = turns.get(this);
    const turn = real.call(this, info);
    under.set(key, (under.get(key) ?? 0) + 1);
    const over: Promise<void> = turn
      .catch(() => undefined)
      .then(() => void under.set(key, under.get(key)! - 1))
      .then(() => before)
      .then(() => void (turns.get(this) === over && turns.delete(this)));
    turns.set(this, over);
    return turn;
  };
}
watchAlarms(Shard);
watchAlarms(System as unknown as { prototype: Alarmed });

/** In the object `i`: waits for the alarm turns that it is in, however they end. Says whether there was one. */
export async function alarmOver(i: object): Promise<boolean> {
  const turn = turns.get(i);
  await turn;
  return turn !== undefined;
}

/**
 * No alarm of the shard `stub` runs by itself until `f` is over, only by `runAlarm`: for a test that looks at what each turn does, or that must be
 * there before the first. One that began before is waited for, and one that was put off is due when `f` is over.
 */
export async function byHand<T>(stub: DurableObjectStub, f: () => Promise<T>): Promise<T> {
  const id = stub.id.toString();
  held.set(id, null);
  try {
    await runInDurableObject(stub, alarmOver);
    return await f();
  } finally {
    const at = held.get(id);
    held.delete(id);
    // By a new stub: `f` may have aborted the shard, which breaks each one that saw it.
    if (at) await runInDurableObject(env.SHARD.get(stub.id), async (_i, { storage }) => void ((await storage.getAlarm()) === at && (await storage.setAlarm(Date.now()))));
  }
}

/**
 * By how much the alarm of the shard `stub` is set later than it can be for its first pending job, in ms: 0 for one that is on its
 * way, or whose turn runs. For a test that then waits for the job for as long as it takes.
 */
export const alarmLate = (stub: DurableObjectStub): Promise<number> =>
  runInDurableObject(stub, async (i, { storage }) => {
    const at = storage.sql.exec("SELECT MIN(run_at) AS at FROM _jobs WHERE state = 'pending'").one().at as number | null;
    const alarm = turns.has(i) ? null : await storage.getAlarm();
    return at === null || alarm === null ? 0 : Math.max(0, alarm - Math.max(at, Date.now() + 1));
  });

/**
 * A whole alarm turn has run that began after the call. `runDurableObjectAlarm` alone answers false at once while the alarm that
 * was due runs by itself, and the caller would look before that turn has done anything, or it began before what the caller wrote:
 * here that turn is waited for, and then the alarm it left runs. False: no alarm was set, and none was running. Under `byHand` it
 * looks for a second before it says so: an alarm that was due may be on its way, and is then put off, for this to run.
 */
export async function runAlarm(stub: DurableObjectStub): Promise<boolean> {
  const id = stub.id.toString();
  // Counted, and not read from a clock, which a test may hold.
  let looks = held.has(id) ? TAKEN_MS / LOOK_MS : 0;
  for (let waited = false; ; ) {
    if (await runDurableObjectAlarm(stub)) {
      // One of the platform's own beside it may still be at the work that this one found taken.
      if (under.get(id)) await runInDurableObject(stub, alarmOver);
      return true;
    }
    if (await runInDurableObject(stub, alarmOver)) waited = true;
    else if (waited || looks-- <= 0) return waited;
    else await new Promise((r) => setTimeout(r, LOOK_MS));
  }
}

/** In the object `i`, under `byHand`: the turn that the platform's own call with this `info` would be. Its alarm is spent, as the platform's is. */
export async function turnOf(i: Alarmed, { storage }: DurableObjectState, info: { retryCount: number; isRetry: boolean }): Promise<void> {
  await storage.deleteAlarm();
  const own = { ...info } as AlarmInvocationInfo;
  ours.add(own);
  await i.alarm(own);
}

/** From here on no alarm of a shard that nothing has asked yet runs by itself, only by `runAlarm`, until the end of the file. */
export const alwaysByHand = (stub: DurableObjectStub): void => void held.set(stub.id.toString(), null);

/** From here on no alarm of `stub` runs by itself, and the turn that it is in is over: for an object that a test leaves behind, in a file whose objects share something. */
export async function retire(stub: DurableObjectStub): Promise<void> {
  held.set(stub.id.toString(), null);
  await runInDurableObject(stub, alarmOver);
}
