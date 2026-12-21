/**
 * #235's uniqueness results (docs/design/auth-commands.md §6), model U: commands that create a row holding one
 * directory key K on homes A and B, whose directory shard D is a third Auth shard, explored exhaustively
 * (`checker.ts`). It reuses §5.2's protocol of auth-sharding.md as c2 built it, reduced to what a command adds: a
 * command is retried until it has a result, each try is a new request with a fresh request id r, and the result
 * `conflict` is final. The reservation model (`../directory-model/reservation-model.ts`) checks the protocol itself
 * (U1, U2, liveness) at larger bounds; this one checks how a command reads its answers.
 *
 * **A home** holds, in SQLite, its grants (`g` granted, `f` fenced, `u` used), the binding of its row (the r it
 * committed with, when it holds K) and its command's result; in memory, the try in progress (its r, and whether its
 * grant arrived). A try sends `reserve(h, r)`; on `grant` it records the grant (outside any transaction) and may
 * commit (one transaction: the commit trigger needs the grant in `g`, marks it `u`, writes the binding and the result,
 * and queues `confirm`); a trigger refusal (the grant fenced meanwhile) ends the try; an answer `conflict` names the
 * entry's state: `active` is the command's result, `pending` ends the try only (the command is tried again). An
 * exogenous abort of a granted try fences its grant and queues `cancel`. A crash drops the try (its grant stays `g`).
 *
 * **D** holds the entry: none, or `(home, r)` pending or active. It answers a reserve with a grant (no entry, or the
 * entry is this `(h, r)`) or a conflict naming the entry's state; a confirm activates its pending entry, a cancel
 * clears it; its check asks the holder of a pending entry, who answers `held` (its binding is r) or fences r and
 * answers `free`, in one atomic step; `held` activates, `free` clears the entry if it is still `(h, r)`.
 *
 * Invariants: **U1** (every step): at most one home holds K. **U-final** (from every state, completed with every fault
 * off): every command has its result; exactly one home holds K; every other command's result is `conflict`. So a
 * conflict always names a real holder, and a crashed try never makes its own command report one.
 */
import { clone, complete, type Counts, type Model, type Step, type Violation } from "./checker.ts";

export type ConflictsSeed = {
  /** The command reports `conflict` on a pending entry too. */
  pendingIsConflict?: boolean;
  /** The commit does not need its grant in `g` (c2's seeded trigger bug, here through a command). */
  noGrantCheck?: boolean;
  /** The holder answers `free` without fencing r. */
  freeWithoutFence?: boolean;
};

export interface ConflictsOptions {
  /** B also creates a row holding K. */
  rival: boolean;
  /** Tries per command at most (the exploration's bound; the completion has none). */
  tries: number;
  crash?: number;
  abort?: number;
  /** D's checks at most. */
  checks: number;
}

type Home = "A" | "B";
type Msg =
  | { t: "reserve" | "grant" | "confirm" | "cancel" | "query" | "held" | "free"; h: Home; r: number }
  | { t: "conflict"; h: Home; r: number; active: boolean };
type HomeState = { grants: Record<string, "g" | "f" | "u">; binding: number | null; result: "ok" | "conflict" | null; tries: number; try: { r: number; granted: boolean } | null; queue: Msg[] };
export interface State {
  homes: Record<Home, HomeState>;
  entry: { h: Home; r: number; active: boolean } | null;
  rpc: Msg[];
  nextR: number;
  checks: number;
  budget: { crash: number; abort: number };
}

export function conflictsModel(o: ConflictsOptions, seed: ConflictsSeed = {}): Model<State> {
  const homes: Home[] = o.rival ? ["A", "B"] : ["A"];
  const home = (): HomeState => ({ grants: {}, binding: null, result: null, tries: 0, try: null, queue: [] });
  const initial = (): State => ({ homes: { A: home(), B: { ...home(), result: o.rival ? null : "conflict" } }, entry: null, rpc: [], nextR: 1, checks: 0, budget: { crash: o.crash ?? 0, abort: o.abort ?? 0 } });

  const check = (st: State, out: Violation[]) => {
    const holders = homes.filter((h) => st.homes[h].binding !== null);
    if (holders.length > 1) out.push(`U1: ${holders.join(" and ")} both hold K`);
  };
  const step = (name: string, run: (x: State, c: Counts) => void, fault = false): Step<State> => ({ name, fault, run: (x, out, c) => (run(x, c), check(x, out)) });
  const endTry = (x: State, h: Home) => {
    const hs = x.homes[h];
    const r = hs.try!.r;
    if (hs.grants[r] === "g") {
      hs.grants[r] = "f";
      hs.queue.push({ t: "cancel", h, r });
    }
    hs.try = null;
  };

  const enabled = (st: State, completing = false): Step<State>[] => {
    const steps: Step<State>[] = [];
    for (const h of homes) {
      const hs = st.homes[h];
      if (hs.result === null && !hs.try && (completing || hs.tries < o.tries)) {
        steps.push(step(`try ${h}`, (x) => {
          const r = x.nextR++;
          x.homes[h].try = { r, granted: false };
          x.homes[h].tries++;
          x.rpc.push({ t: "reserve", h, r });
        }));
      }
      const tr = hs.try;
      if (tr?.granted) {
        if (seed.noGrantCheck || hs.grants[tr.r] === "g") {
          steps.push(step(`commit ${h}`, (x, c) => {
            const y = x.homes[h];
            y.grants[tr.r] = "u";
            y.binding = tr.r;
            y.result = "ok";
            y.queue.push({ t: "confirm", h, r: tr.r });
            y.try = null;
            c["commits"] = 1;
          }));
        } else {
          steps.push(step(`refused ${h}`, (x, c) => {
            endTry(x, h);
            c["refusals"] = 1;
          }));
        }
        if (st.budget.abort > 0) steps.push(step(`abort ${h}`, (x, c) => {
          endTry(x, h);
          x.budget.abort--;
          c["aborts"] = 1;
        }, true));
      }
      if (tr && st.budget.crash > 0) steps.push(step(`crash ${h}`, (x, c) => {
        x.homes[h].try = null;
        x.budget.crash--;
        c["crashes"] = 1;
      }, true));
      if (hs.queue.length) {
        steps.push(step(`queue ${h}`, (x, c) => {
          const m = x.homes[h].queue.shift()!;
          const e = x.entry;
          if (e && e.h === m.h && e.r === m.r && !e.active) {
            if (m.t === "confirm") e.active = true;
            else x.entry = null;
          }
          c[m.t] = 1;
        }));
      }
    }
    st.rpc.forEach((m, i) => {
      steps.push(step(`${m.t} ${m.h}/${m.r}`, (x, c) => {
        x.rpc.splice(i, 1);
        const hs = x.homes[m.h];
        switch (m.t) {
          case "reserve": {
            const e = x.entry;
            if (!e) {
              x.entry = { h: m.h, r: m.r, active: false };
              x.rpc.push({ t: "grant", h: m.h, r: m.r });
            } else if (e.h === m.h && e.r === m.r) x.rpc.push({ t: "grant", h: m.h, r: m.r });
            else x.rpc.push({ t: "conflict", h: m.h, r: m.r, active: e.active });
            break;
          }
          case "grant":
            if (hs.try?.r === m.r) {
              if (hs.grants[m.r] === undefined) hs.grants[m.r] = "g";
              hs.try.granted = true;
            }
            break;
          case "conflict":
            if (hs.try?.r === m.r) {
              if (m.active || seed.pendingIsConflict) {
                hs.result = "conflict";
                c["conflicts"] = 1;
              } else c["conflicts:pending"] = 1;
              endTry(x, m.h);
            }
            break;
          case "query":
            if (hs.binding === m.r) x.rpc.push({ t: "held", h: m.h, r: m.r });
            else {
              if (!seed.freeWithoutFence) hs.grants[m.r] = "f";
              x.rpc.push({ t: "free", h: m.h, r: m.r });
            }
            break;
          case "held":
            if (x.entry?.h === m.h && x.entry.r === m.r) x.entry.active = true;
            break;
          case "free":
            if (x.entry?.h === m.h && x.entry.r === m.r) x.entry = null;
            break;
        }
      }));
    });
    const e = st.entry;
    if (e && !e.active && !st.rpc.some((m) => m.t === "query") && (completing || st.checks < o.checks)) {
      steps.push(step(`check ${e.h}/${e.r}`, (x, c) => {
        x.rpc.push({ t: "query", h: e.h, r: e.r });
        x.checks++;
        c["checks"] = 1;
      }));
    }
    return steps;
  };

  // D's check before a new try: a crashed try's pending entry is cleared by the check (≤ 30 s), which a retry waits for.
  const ORDER = ["queue", "grant", "conflict", "reserve", "held", "free", "query", "commit", "refused", "check", "try"];
  const finish = (st0: State): Violation[] => {
    const st = clone(st0);
    const out = complete({ enabled: (x: State) => enabled(x, true) }, st, ORDER);
    if (out.length) return out;
    const holders = homes.filter((h) => st.homes[h].binding !== null);
    if (holders.length !== 1) return [`U-final: ${holders.length} homes hold K (results ${homes.map((h) => `${h} ${st.homes[h].result}`).join(", ")})`];
    for (const h of homes) if (st.homes[h].binding === null && st.homes[h].result !== "conflict") return [`U-final: ${h} ends with ${st.homes[h].result}`];
    return [];
  };
  return { initial, enabled: (st) => enabled(st), finish };
}
