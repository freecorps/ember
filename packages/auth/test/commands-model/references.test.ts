/**
 * #235's create-then-reference wait (`references.ts`, model R, jobs in `jobs.ts`; docs/design/auth-commands.md §4.2):
 * every reachable state of each job explored, R-fail after each step, R-final from each state. A member naming a user
 * another command of its app shard creates fails only if that create did, whatever outage or backoff holds either.
 *
 * The seeded bugs, each caught by the invariant it breaks: an outage's retry starting the wait (#485's
 * review), the first `unknown` starting it though the create is still waiting on the app shard, and a wait that never starts.
 */
import { describe, expect, it } from "vitest";
import { explore } from "./checker.ts";
import { REFERENCES } from "./jobs.ts";
import { referencesModel, type ReferencesOptions, type ReferencesSeed } from "./references.ts";

const run = (o: ReferencesOptions, seed: ReferencesSeed = {}) => explore(referencesModel(o, seed));

describe("#235 model R: a member waits for the user another command creates", () => {
  it("through outages of the user's home, timeouts and any delay of the create", () => {
    const r = run(REFERENCES.outage);
    expect(r.failing).toBeNull();
    expect({ states: r.states, counts: r.counts }).toEqual({ states: 19_486, counts: { "create:fail": 51, "create:ok": 58, "member:busy": 313, "member:fail": 309, "member:ok": 249, "member:unknown": 231, "outages": 1_833, "timeouts": 194 } });
  }, 60_000);
  it("the app shard restored anywhere", () => {
    const r = run(REFERENCES.restore);
    expect(r.failing).toBeNull();
    expect({ states: r.states, counts: r.counts }).toEqual({ states: 9_864, counts: { "create:fail": 144, "create:ok": 176, "member:busy": 406, "member:fail": 261, "member:ok": 382, "member:unknown": 386, "outages": 1_346, "restores": 558 } });
  }, 60_000);
});

describe("#235 model R: seeded bugs, each caught", () => {
  it("an outage's retry starts the wait: it is over at the first unknown, before the create was sent", () => {
    const r = run(REFERENCES.outage, { busyStarts: true });
    expect(r.failing?.violations).toEqual(["R-fail: the member failed with the user's create not applied yet"]);
    expect(r.failing!.path).toEqual(["send member", "H down", "member", "record member", "send member", "H up", "tick", "member"]);
  }, 60_000);
  it("the first unknown starts the wait though the create is still waiting: its backoff outlasts the wait", () => {
    const r = run(REFERENCES.outage, { createIgnored: true });
    expect(r.failing?.violations).toEqual(["R-fail: the member failed with the user's create not applied yet"]);
    expect(r.failing!.path).toEqual(["send member", "member", "record member", "send member", "tick", "member"]);
  }, 60_000);
  it("nothing starts the wait: a member whose user's create failed is never answered", () => {
    const r = run(REFERENCES.outage, { neverStarts: true });
    expect(r.failing?.violations[0]).toMatch(/^no convergence within/);
  }, 60_000);
});
