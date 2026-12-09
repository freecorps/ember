// Sub-model B2 (docs/design/catalog.md §12.1, slice 5a′): the gate, the audit log and the archive scrub. Two shards
// S1, S2 of a bucketed environment, each with its registration (listed / not listed / failing, retried while idle),
// its client's one pending mutation (W1), its audit rows of table T (plaintext / purged / archived) and the plaintext it
// moved to R2; the losses abstracted to none / recorded / acknowledged / a conservative root-reset loss refined `new`
// unacknowledged / the same acknowledged (Y5); a quarantined, `unchecked` or cross-check-missing name (S1's, which
// the catalog cannot list); the scrub CLI (`ember e2ee migrate --all --purge-audit`: the catalog read, the shards'
// purge, the archive scrub); #261's marker.
//
// A recorded loss may have dropped any shard's row (an initial choice per shard); a conservative loss refined `new`
// dropped none (that is what the positive evidence says, Y5). A shard whose row is missing re-registers when its
// client's mutation arrives (the gate, §5); its registration may fail, and the mutation then stays pending (held, the
// socket closed with 1013, resent: I12) while the shard retries.
//
// Scenarios (a scenario dimension each, all 16 combinations at S): `--accept-directory-loss`; #261's marker (after the
// scrub, no shard archives plaintext of T); a pre-flip shard (S1) whose D1 row was never written, so the copy missed it
// (residual (a) of §4.4: it may be missing from the scrub's set); S2 on pre-bucket code after `open` (V11: it commits
// unregistered; covered when its D1 report succeeded, an initial choice, else residual (b)).
//
// Checks. I1: a shard that commits is listed (the exceptions: V11's S2). I12: a gate failure never answers a mutation
// with a final result. I8: no shard archives plaintext of T after the scrub unless it was missing from the scrub's set
// and (the scrub ran with `--accept-directory-loss`, or it is residual (a) or (b)); the scrub's catalog read fails
// closed while a loss is unacknowledged (`directory_lossy`, it never sends `lossy=ok`), and it refuses after any
// recorded loss (Y5's acknowledged conservative loss refined `new` excepted), a quarantine, an `unchecked` name or a
// cross-check finding, unless `--accept-directory-loss`. Liveness: every mutation of a shard that can register settles.
//
// The migrate window (review A on #365, M1): a lossy migration starts with its `flip:` loss unrecorded and the catalog
// closed; `migrate` records the loss, then opens, then finishes (a crash may stop it anywhere in between). A reader of
// the open catalog while the loss is unrecorded is a lossy read presented as complete (§4.4), and the scrub refuses
// while the migration is unfinished. Registrations are not held while closed (an over-approximation: more behaviors).
//
// Seeded bugs: 1 (the gate limited to `.e2ee()` schemas: an unregistered shard commits), 2 (a gate failure answered
// with a final result), "scrub-refusal" (this slice's guard: the scrub ignores an acknowledged loss and the
// quarantine, so a shard whose row was lost keeps archiving plaintext after it), "open-before-record" (`migrate`
// opens before recording the `flip:` loss) and "scrub-migration" (`scrubFacts` ignores an unfinished migration).
//
// Bounds (S): one mutation per shard, one failed registration, one scrub run. Every step names channel `*`.

import type { Model, Step } from "./checker.ts";

export interface B2Scenario {
  accept: boolean;
  marker: boolean;
  preflipNoD1: boolean;
  s2PreBucket: boolean;
}
export type B2Bug = 1 | 2 | "scrub-refusal" | "open-before-record" | "scrub-migration";

// 0 none, 1 recorded, 2 acknowledged, 3 conservative refined new unacknowledged, 4 the same acknowledged, 5 a lossy
// migration whose `flip:` loss is not recorded yet (the migrate window, review A on #365 M1)
const LO = 0;
const Q = 1; // S1's name quarantined / unchecked / missing in the cross-check
const SC = 2; // scrub: 0 not run, 1 catalog read, 2 shards purged, 3 archives scrubbed, 4 refused
const SET = 3; // the scrub's set (bit per shard)
const REG = 4; // 4, 5: 0 not listed, 1 listed, 2 failing
const MUT = 6; // 6, 7: 0 none, 1 pending, 2 committed, 3 answered with a final result after a gate failure
const AU = 8; // 8, 9: audit rows of T: 0 none (archived), 1 plaintext, 2 purged
const AR = 10; // 10, 11: plaintext this shard moved to R2
const EXEMPT = 12; // bit per shard: residual (a) or (b)
const UNGATED = 13; // bit per shard: pre-bucket code (V11)
const FAULTS = 14;
const GHOST = 15;
const MS = 16; // the migration: 0 settled (done, or none), 1 closed (before open), 2 open, the run unfinished
const LEN = 17;

const G_I1 = 1;
const G_I12 = 2;
const G_I8 = 4;
const G_LIST = 8;

type State = Uint8Array;

export function b2Model(sc: B2Scenario, bugs: ReadonlySet<B2Bug> = new Set()): Model<State> {
  const bug = (b: B2Bug) => bugs.has(b);
  const copy = (s: State) => Uint8Array.from(s);
  const quarantined = (s: State, i: number) => i === 0 && s[Q] === 1;
  const bit = (s: State, base: number, i: number) => ((s[base]! >> i) & 1) === 1;

  const steps = (s: State): Step<State>[] => {
    const out: Step<State>[] = [];
    const add = (label: string, actor: string, kind: "progress" | "fault", f: (n: State) => void | false) => {
      const n = copy(s);
      if (f(n) === false) return;
      if (n.every((v, i) => v === s[i])) return;
      out.push({ label, actor, chans: ["*"], kind, next: n });
    };
    for (const i of [0, 1]) {
      const me = `s${i + 1}`;
      if (s[MUT + i] === 0) add(`${me}:client sends its mutation`, me, "progress", (n) => void (n[MUT + i] = 1));
      if (s[MUT + i] === 1) {
        // The gate (§5): the first commit waits for the registration (bug 1: only `.e2ee()` schemas are gated).
        const gated = !bit(s, UNGATED, i) && !bug(1);
        if (!gated || s[REG + i] === 1) {
          add(`${me}:commit`, me, "progress", (n) => {
            if (n[REG + i] !== 1 && !bit(n, UNGATED, i)) n[GHOST] = n[GHOST]! | G_I1;
            n[MUT + i] = 2;
          });
        }
        if (gated && s[REG + i] === 0 && !quarantined(s, i)) add(`${me}:register`, me, "progress", (n) => void (n[REG + i] = 1));
        // A failed registration: the mutation is held, its socket closed with 1013, resent (bug 2: answered final).
        if (gated && s[REG + i] !== 1 && (s[FAULTS]! & 1) === 0) {
          add(`${me}:registration fails`, me, "fault", (n) => {
            n[REG + i] = quarantined(n, i) ? 0 : 2;
            n[FAULTS] = n[FAULTS]! | 1;
            if (bug(2)) {
              n[MUT + i] = 3;
              n[GHOST] = n[GHOST]! | G_I12;
            }
          });
        }
      }
      if (s[REG + i] === 2) add(`${me}:retry while idle`, me, "progress", (n) => void (n[REG + i] = 1));
      // The audit cron archives old rows to R2 under the install-wide prefix (#261's marker: none of T after the scrub).
      if (s[AU + i] === 1 && !(sc.marker && s[SC] === 3)) {
        add(`${me}:audit cron archives`, me, "progress", (n) => {
          n[AU + i] = 0;
          n[AR + i] = 1;
          if (n[SC] === 3) {
            const missing = !bit(n, SET, i);
            if (!(missing && (sc.accept || bit(n, EXEMPT, i)))) n[GHOST] = n[GHOST]! | G_I8;
          }
        });
      }
    }
    // The migrate window (§9.1 step 7): the `flip:` loss is recorded (registry and root) before `open` (bug
    // open-before-record: after it); a crash leaves the run unfinished until a re-run finishes it.
    if (s[LO] === 5 && s[MS] !== 0) add("migrate:record the flip: loss", "migrate", "progress", (n) => void (n[LO] = 1));
    if (s[MS] === 1 && (s[LO] !== 5 || bug("open-before-record"))) add("migrate:open", "migrate", "progress", (n) => void (n[MS] = 2));
    if (s[MS] === 2 && s[LO] !== 5) add("migrate:finish", "migrate", "progress", (n) => void (n[MS] = 0));
    // A reader of the open catalog (`GET /shards`): a lossy migration's catalog with no loss on record answers 200
    // unmarked, a lossy read presented as complete.
    if (s[MS] !== 1 && s[LO] === 5) add("reader:list the catalog", "reader", "progress", (n) => void (n[GHOST] = n[GHOST]! | G_LIST));
    // The scrub CLI.
    if (s[SC] === 0) {
      add("scrub:read the catalog", "cli", "progress", (n) => {
        // `scrubFacts` refuses while the migration is unfinished (bug scrub-migration: it ignores `dir_migrate`).
        if (n[MS] !== 0 && !bug("scrub-migration")) {
          n[SC] = 4;
          return;
        }
        // Unacknowledged: GET /shards answers 503 directory_lossy and the scrub does not send lossy=ok (fail closed).
        if (n[LO] === 1 || n[LO] === 3) {
          n[SC] = 4;
          return;
        }
        // §4.4 layer 1: any recorded loss (Y5's acknowledged conservative loss refined `new` excepted) or a quarantined,
        // unchecked or cross-check-missing name, unless --accept-directory-loss.
        if ((n[LO] === 2 || n[Q] === 1) && !sc.accept && !bug("scrub-refusal")) {
          n[SC] = 4;
          return;
        }
        n[SET] = (n[REG] === 1 ? 1 : 0) | (n[REG + 1] === 1 ? 2 : 0);
        n[SC] = 1;
      });
    }
    if (s[SC] === 1) {
      add("scrub:purge the listed shards", "cli", "progress", (n) => {
        for (const i of [0, 1]) if (bit(n, SET, i) && n[AU + i] === 1) n[AU + i] = 2;
        n[SC] = 2;
      });
    }
    if (s[SC] === 2) {
      add("scrub:the archives", "cli", "progress", (n) => {
        n[AR] = 0;
        n[AR + 1] = 0;
        n[SC] = 3;
      });
    }
    return out;
  };

  const initial = (): State[] => {
    const out: State[] = [];
    for (const lo of [0, 1, 2, 3, 4, 5]) {
      for (const q of [0, 1]) {
        // Which rows the loss dropped (none for a conservative loss refined `new`).
        const drops = lo === 1 || lo === 2 || lo === 5 ? [0, 1, 2, 3] : [0];
        for (const drop of drops) {
          for (const d1 of sc.s2PreBucket ? [0, 1] : [1]) {
            const s = new Uint8Array(LEN);
            s[LO] = lo;
            s[MS] = lo === 5 ? 1 : 0;
            s[Q] = q;
            for (const i of [0, 1]) {
              s[REG + i] = (drop >> i) & 1 ? 0 : 1;
              s[AU + i] = 1;
            }
            if (q) s[REG] = 0;
            if (sc.preflipNoD1) {
              s[REG] = 0;
              s[EXEMPT] = s[EXEMPT]! | 1;
            }
            if (sc.s2PreBucket) {
              s[UNGATED] = 2;
              // Covered by its D1 report (listed through the registry), else residual (b).
              if (!d1) {
                s[REG + 1] = 0;
                s[EXEMPT] = s[EXEMPT]! | 2;
              }
            }
            out.push(s);
          }
        }
      }
    }
    return out;
  };

  return {
    name: `B2 ${JSON.stringify(sc)}${bugs.size ? ` bugs ${[...bugs].join(",")}` : ""}`,
    initial,
    steps,
    canonical: (s) => ({ bytes: s, rename: (l) => l }),
    decode: (b) => Uint8Array.from(b),
    show: (s) =>
      `loss ${s[LO]} migration ${s[MS]} q ${s[Q]} scrub ${s[SC]} set ${s[SET]} reg ${s[REG]},${s[REG + 1]} mut ${s[MUT]},${s[MUT + 1]} audit ${s[AU]},${s[AU + 1]} r2 ${s[AR]},${s[AR + 1]} exempt ${s[EXEMPT]} ungated ${s[UNGATED]} faults ${s[FAULTS]} ghost ${s[GHOST]}`,
    invariant(s) {
      const g = s[GHOST]!;
      if (g & G_I1) return "I1: an unregistered shard committed";
      if (g & G_I12) return "I12: a gate failure answered a mutation with a final result";
      if (g & G_I8) return "I8: a shard archived plaintext after the scrub without --accept-directory-loss or a residual";
      if (g & G_LIST) return "§4.4: the catalog opened with a lossy migration's loss unrecorded (a lossy read looked complete)";
      return null;
    },
    outside(s) {
      for (const [i, [name, size]] of VECTOR.entries()) if (s[i]! >= size) return `${name} = ${s[i]}`;
      return null;
    },
    goal: (s) => [0, 1].every((i) => s[MUT + i] !== 1 || quarantined(s, i)) && s[SC] !== 1 && s[SC] !== 2,
    vector: VECTOR,
  };
}

const VECTOR: ReadonlyArray<readonly [string, number]> = [
  ["losses", 6], ["quarantine", 2], ["scrub", 5], ["scrub set", 4], ["S1 registration", 3], ["S2 registration", 3],
  ["S1 mutation", 4], ["S2 mutation", 4], ["S1 audit", 3], ["S2 audit", 3], ["S1 R2", 2], ["S2 R2", 2],
  ["exempt", 4], ["ungated", 4], ["faults", 2], ["ghosts", 16], ["migration", 3],
];

/** The S jobs (§12.1): every combination of the four scenario dimensions. */
export function b2SJobs(): B2Scenario[] {
  const out: B2Scenario[] = [];
  for (const accept of [false, true]) for (const marker of [false, true]) for (const preflipNoD1 of [false, true]) for (const s2PreBucket of [false, true]) out.push({ accept, marker, preflipNoD1, s2PreBucket });
  return out;
}
