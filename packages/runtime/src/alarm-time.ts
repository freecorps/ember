/**
 * The earliest time an alarm may be set to: 1 ms from now. The alarm that is firing is never later than now, and one set again
 * to its very time comes up to 60 s late on Cloudflare (R26: 19 of 19, against 0 of 8 a millisecond later; #561). The
 * platform moves a time in the past to now, so only `now` itself can be that time: in an alarm turn that began in the
 * millisecond its alarm was set for, and in a request that runs meanwhile. Every `setAlarm` of the runtime goes through this.
 */
export const alarmTime = (at: number): number => Math.max(at, Date.now() + 1);
