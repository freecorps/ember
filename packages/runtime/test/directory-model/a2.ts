// Sub-model A2 (docs/design/catalog.md §12.1, slice 6b′): occupancy and the directory root's boot check. Two buckets
// b0, b1 (rows held for one pair each, the root identity each remembers: none / the current root's / a stale one, a
// first contact or a re-assertion in flight carrying that identity, up to two registrations waiting on the first
// contact); the root (storage present or empty, its identity, `boot_check` none / pending / deciding / done / absent
// because the root was created by pre-6b′ code (Y2, an initial state), the callers that started a check, the adopted
// layout, the occupancy of both buckets, the root-reset loss none / owed / allocated with its conservative flag, its
// refinement new / reset, its acknowledgement, the `root-reset-evidence:` loss, the rebuild's progress over the buckets
// and the buckets' evidence, `restores_lost`); the registry (the recorded `root_do_id`: absent / an identity; bound, or
// unbound in the born jobs: the fresh `ember dev` state of Z2, local only); `global:main` (the identity it remembers, one
// call in flight, whether that call is `migrate`'s `adopt` (a non-born fresh environment's only source of the layout),
// and its refinement answer fixed per job: no reset evidence / reset evidence, Z3); a reader (one
// occupancy read, a deciding call that carries a `buckets` record, and admin reads, which never decide or write, Y1).
//
// Identities are small numbers: the first root is 1, a root recreated after the wipe is 2. The bucketed layout is the
// only one modeled (a `global` environment's root holds no occupancy; its Y10 path is a workerd test). As the code: a
// reset re-adopts the layout, a `new` adopts it only when born (K6) or by `adopt`, a root without a layout answers a
// bucket `adopted: false` (the bucket retries) and refuses a reader, and a bucket carrying an older identity, or
// re-asserting rows it holds, to a root without a layout makes it re-adopt (m2; the secret and the registry always agree
// here: the mismatch is a workerd test).
//
// Faults (each at most once): the root's storage wiped (every in-flight call fails), a root crash (a check in flight
// is lost: `boot_check = pending` is read as empty at the next call, M4), the registry read failing (rule 4), a root
// occupancy row lost (V1: the bucket's re-assertion repairs it).
//
// Checks. A root never answers a deciding call before deciding (I6, M4; a pre-6b′ root counts as decided, Y2). At most
// one first contact per pair in flight (V8). No first-write path awaits `global:main` (M3). Any call carrying a
// different `root_do_id` takes the reset path (m2); evidence after an acknowledged conservative loss records a new loss
// (Z3). A root that was never wiped never takes the reset path (Y2: the upgrade is no reset). `refined = new` only after
// every bucket answered without another identity and with no rows lacking one (AA5), and `global:main` answered without
// reset evidence (Z3). A fresh born state without a registry decides new (Z2). An admin read never decides or writes
// (Y1). One decision per root storage lifetime (I6's single flight). A born root never decides new while the bound
// registry records another identity (rule 2). A reader's read that is not lossy lists every bucket holding rows (I9),
// except the stated residuals: a lost occupancy row before its re-assertion (V1), and a root that decided `new` by
// rule 2 or 3 after a wipe, which the buckets' re-assertion corrects (m2). Liveness: every call is answered, every loss
// is allocated and rebuilt, a conservative loss is refined (or vetoed, AA5), the root's identity reaches the registry,
// and every bucket holding rows is in the occupancy remembering the current root.
//
// Seeded bugs (catalog §12.1 list): 10, 11, 13, 14, 24, 26, 32, 33, and one per guard the boot check relies on (gotcha
// 11): "admin-decides" (Y1), "no-single-flight" (I6), "registry-failure-as-none" (rule 4, AA4), "conservative-no-loss"
// (M3: the conservative path records a loss), "m2-no-layout" (B1 of review A on #379: m2 on a root without a layout
// only sets restores_lost, so a wrong `new` is never repaired).
//
// Bounds (S): one registration waiting per bucket (two under bug 11, whose second one is the point), one `global:main`
// call, one occupancy read, each fault once; b0 and b1 are symmetric (the canonical state is the smaller of a state and
// its mirror). An admin read changes nothing, so its step exists only under bug "admin-decides". Every step names
// channel `*`.

import type { Model, Step } from "./checker.ts";

export interface A2Scenario {
  /** The secret's `born` (the environment's first upload was bucketed, §9.1). */
  born: boolean;
  /** `global:main`'s answer to the refinement: a restore trace (reset evidence, Z3). */
  gmEvidence: boolean;
}
export type A2Bug = 10 | 11 | 13 | 14 | 24 | 26 | 32 | 33 | "admin-decides" | "no-single-flight" | "registry-failure-as-none" | "conservative-no-loss" | "m2-no-layout";

// The root.
const R_ST = 0; // 0 empty, 1 present
const R_ID = 1; // its identity, 0..2
const R_BC = 2; // boot_check: 0 none, 1 pending, 2 deciding, 3 done, 4 absent (pre-6b′ root, read as decided)
const R_DEC = 3; // callers that started a check (bit: b0, b1, gm, reader)
const R_REAL = 4; // a decision was committed (or the root was decided by earlier code): the answer's precondition
const R_LAY = 5; // layout adopted
const R_OCC = 6; // occupancy (bit per bucket)
const R_LOSS = 7; // root-reset loss: 0 none, 1 owed, 2 allocated
const R_CONS = 8; // conservative
const R_REF = 9; // refinement: 0 none, 1 new, 2 reset
const R_ACK = 10; // acknowledged
const R_EVL = 11; // root-reset-evidence loss: 0 none, 1 owed, 2 allocated, 3 acknowledged
const R_REB = 12; // the rebuild's buckets read (bits)
const R_EVB = 13; // the buckets' evidence: 0 none, 1 unknown (rows, no identity: AA5), 2 reset
const R_RL = 14; // restores_lost
// The registry.
const REG = 15; // recorded root_do_id (0 absent)
const REG_UNBOUND = 16;
// Buckets b0, b1: 5 bytes each.
const B = 17;
const B_H = 0; // holds rows
const B_RID = 1; // remembered root_do_id
const B_FL = 2; // 0 none, 1 first contact in flight, 2 re-assertion in flight
const B_MID = 3; // the identity the call in flight carries
const B_W = 4; // registrations waiting on the first contact (0..2)
const BLEN = 5;
// global:main and the reader.
const GM = 27; // remembered root identity
const GM_FL = 28; // 0 none, 1 call in flight
const GM_MID = 29;
const GM_DONE = 30; // its one call made
const RD = 31; // occupancy read: 0 idle, 1 in flight, 2 done
const FAULT = 32; // bits: 1 wipe, 2 crash, 4 registry failure, 8 row loss
const EXEMPT = 33; // I9's residuals: 1 a `new` after a wipe (m2 corrects it), 2 a lost occupancy row (V1)
const GH = 34; // ghosts (two bytes)
const GM_ADOPT = 36; // global:main's one call is `migrate`'s `adopt` (a non-born fresh environment: the layout's only source): 1 owed, 2 answered (the secret exists from then on)
const LEN = 37;

const G_EARLY = 1;
const G_V8 = 2;
const G_AWAIT = 4;
const G_M2 = 8;
const G_FALSE_RESET = 16;
const G_REFINE = 32;
const G_Z2 = 64;
const G_ADMIN = 128;
const G_I6 = 256;
const G_RULE2 = 512;
const G_I9 = 1024;
const G_Z3 = 2048;

const WIPE = 1;
const CRASH = 2;
const REGFAIL = 4;
const ROWLOSS = 8;

/** The deciding callers: a bucket's first contact or re-assertion, `global:main`'s call, the reader's occupancy read. */
type Caller = 0 | 1 | 2 | 3; // b0, b1, gm, reader
type State = Uint8Array;

export function a2Model(sc: A2Scenario, bugs: ReadonlySet<A2Bug> = new Set()): Model<State> {
  const bug = (b: A2Bug) => bugs.has(b);
  const copy = (s: State) => Uint8Array.from(s);
  const at = (i: number, f: number) => B + i * BLEN + f;
  const ghost = (n: State, g: number) => {
    const v = (n[GH]! | (n[GH + 1]! << 8)) | g;
    n[GH] = v & 0xff;
    n[GH + 1] = v >> 8;
  };
  const inFlight = (s: State, c: Caller) => (c < 2 ? s[at(c, B_FL)] !== 0 : c === 2 ? s[GM_FL] === 1 : s[RD] === 1);
  const carried = (s: State, c: Caller) => (c < 2 ? s[at(c, B_MID)]! : c === 2 ? s[GM_MID]! : 0);
  const lossy = (s: State) => ((s[R_LOSS] === 1 || s[R_LOSS] === 2) && s[R_ACK] === 0) || s[R_EVL] === 1 || s[R_EVL] === 2;
  const wiped = (s: State) => (s[FAULT]! & WIPE) !== 0;
  /** The layout secret is bound: always, except in a non-born fresh environment until `adopt` was answered. */
  const secret = (s: State) => s[GM_ADOPT] !== 1;
  /** Every call in flight fails (a wipe or a crash): its caller retries later. */
  const failCalls = (n: State) => {
    for (const i of [0, 1]) n[at(i, B_FL)] = 0;
    n[GM_FL] = 0;
    if (n[RD] === 1) n[RD] = 0;
    n[R_DEC] = 0;
  };
  /** A new root-reset loss over every bucket (owed until the registry allocates it), its rebuild from scratch. */
  const newLoss = (n: State, conservative: boolean) => {
    n[R_LOSS] = 1;
    n[R_CONS] = conservative ? 1 : 0;
    n[R_REF] = 0;
    n[R_ACK] = 0;
    n[R_REB] = 0;
    n[R_EVB] = 0;
  };
  /**
   * The reset path on a decided root (m2, Z3). A root without a layout re-adopts the record a bucket carries (a bucket
   * only remembers a root that adopted, so one existed; the secret and the registry agree here): the reset's adoption.
   * `global:main`'s call on such a root only loses the restore records (Y10).
   */
  const resetPath = (n: State, c: Caller) => {
    if (!wiped(n)) ghost(n, G_FALSE_RESET);
    n[R_RL] = 1;
    if (n[R_LAY] !== 1) {
      if (c >= 2 || bug("m2-no-layout")) return;
      n[R_LAY] = 1;
    }
    if (n[R_LOSS] === 0) newLoss(n, false);
    else if (n[R_CONS] === 1 && n[R_REF] !== 2) {
      n[R_REF] = 2;
      if (n[R_ACK] === 1 && n[R_EVL] === 0) n[R_EVL] = 1;
    }
  };

  /** The decision (§4.5 rules 1–4), committed with `boot_check = done` (M4). `regOk`: the registry read answered. */
  const decide = (n: State, c: Caller, regOk: boolean) => {
    const own = n[R_ID]!;
    const m = carried(n, c);
    const regOther = n[REG] !== 0 && n[REG] !== own;
    const unbound = n[REG_UNBOUND] === 1;
    let v: "new" | "reset" | "conservative";
    if (c !== 3 && m !== 0 && m !== own) v = "reset";
    else {
      // The bug reads a failed registry read as one that found no identity (AA4 says: unreadable, rule 4).
      const read = !unbound && (regOk || bug("registry-failure-as-none"));
      const seenOther = regOk && regOther;
      if (sc.born) v = read ? (seenOther ? "reset" : "new") : unbound && !bug(33) ? "new" : "conservative";
      else if (read && seenOther) v = "reset";
      else if (c === 2) v = "new";
      else if (bug(13)) {
        // Bug 13: the check asks global:main on the caller's path (a bucket or a reader: never global:main here).
        ghost(n, G_AWAIT);
        v = n[GM] !== 0 && n[GM] !== own ? "reset" : "new";
      } else v = "conservative";
    }
    if (n[R_BC] === 3) ghost(n, G_I6); // a second decision in one storage lifetime
    n[R_BC] = 3;
    n[R_REAL] = 1;
    // A reset re-adopts the secret's record; a `new` adopts it only when born (K6): otherwise `adopt` is the only source.
    if (v !== "new" || sc.born) n[R_LAY] = 1;
    if (v === "new") {
      if (sc.born && !unbound && regOther) ghost(n, G_RULE2);
      if (wiped(n)) n[EXEMPT] = n[EXEMPT]! | 1;
    } else {
      if (v === "reset" && !wiped(n)) ghost(n, G_FALSE_RESET);
      n[R_RL] = 1;
      if (!(v === "conservative" && bug("conservative-no-loss"))) newLoss(n, v === "conservative");
    }
    if (sc.born && unbound && !wiped(n) && n[R_LOSS] !== 0) ghost(n, G_Z2);
  };

  /** The answer to a deciding call once decided: the m2 rule on the caller's identity, then the call's effect. */
  const answer = (n: State, c: Caller) => {
    const own = n[R_ID]!;
    const m = carried(n, c);
    const other = c !== 3 && m !== 0 && (bug(26) ? true : m !== own);
    // Evidence the refinement did not see, on an acknowledged conservative loss not already refined `reset` (Z3).
    const unseen = n[R_CONS] === 1 && n[R_ACK] === 1 && n[R_REF] !== 2;
    // A re-assertion carries rows the bucket holds: to a root without a layout, proof a bucketed root existed even when
    // the bucket remembers no identity (AA5), so it takes the same re-adoption.
    const heldNoLayout = c < 2 && n[at(c, B_FL)] === 2 && n[R_LAY] !== 1;
    if ((other || heldNoLayout) && !bug(24)) resetPath(n, c);
    if (c !== 3 && m !== 0 && m !== own) {
      if (n[R_LOSS] === 0) ghost(n, G_M2);
      if (unseen && n[R_EVL] === 0) ghost(n, G_Z3);
    }
    if (c === 2 && n[GM_ADOPT] === 1) {
      n[R_LAY] = 1; // `adopt`: the record, on a decided root; the deploy binds the secret from then on
      n[GM_ADOPT] = 2;
    }
    // Any other bucket call to a root without a layout, under the root's own matching secret: a non-born secret exists
    // only once `adopt` was answered, a born root adopts it when it decides, so the root lost it (a wipe before any bucket
    // held rows, global:main remembering nothing). Rule 4's conservative loss with the re-adoption.
    if (c < 2 && n[R_LAY] !== 1 && secret(n) && !bug("m2-no-layout")) {
      if (!wiped(n)) ghost(n, G_FALSE_RESET);
      n[R_LAY] = 1;
      n[R_RL] = 1;
      if (n[R_LOSS] === 0) newLoss(n, true);
    }
    if (c < 2 && n[R_LAY] !== 1) {
      // A root without a layout answers `adopted: false`: the bucket records nothing and its writes retry.
      n[at(c, B_FL)] = 0;
      n[at(c, B_MID)] = 0;
    } else if (c < 2) {
      n[R_OCC] = n[R_OCC]! | (1 << c);
      n[at(c, B_RID)] = own;
      if (n[at(c, B_FL)] === 1) {
        n[at(c, B_H)] = 1;
        n[at(c, B_W)] = 0;
      }
      n[at(c, B_FL)] = 0;
      n[at(c, B_MID)] = 0;
    } else if (c === 2) {
      n[GM] = own;
      n[GM_FL] = 0;
      n[GM_MID] = 0;
    } else {
      // The reader's merged read (I9): not lossy, so it must list every bucket holding rows (its residuals excepted). A
      // root without a layout refuses it (`not-adopted`): the reader fails closed.
      if (n[R_LAY] === 1 && !lossy(n) && n[EXEMPT] === 0) for (const i of [0, 1]) if (n[at(i, B_H)] === 1 && !((n[R_OCC]! >> i) & 1)) ghost(n, G_I9);
      n[RD] = 2;
    }
  };

  const steps = (s: State): Step<State>[] => {
    const out: Step<State>[] = [];
    const add = (label: string, actor: string, kind: "progress" | "fault", f: (n: State) => void | false) => {
      const n = copy(s);
      if (f(n) === false) return;
      if (n.every((v, i) => v === s[i])) return;
      out.push({ label, actor, chans: ["*"], kind, next: n });
    };

    // Buckets: registrations of a pair the bucket does not hold yet wait on one first contact (V8); a bucket holding rows
    // re-asserts at its next boot while the root lacks its pair or it remembers another identity (V1).
    for (const i of [0, 1]) {
      const me = `b${i}`;
      const h = s[at(i, B_H)] === 1;
      const fl = s[at(i, B_FL)]!;
      // A second waiting registration only matters to bug 11 (with single flight it waits on the same first contact).
      if (!h && s[at(i, B_W)]! < (bug(11) ? 2 : 1)) add(`${me}:a registration arrives`, me, "progress", (n) => void (n[at(i, B_W)] = n[at(i, B_W)]! + 1));
      // Before `adopt` (no secret: the bucket calls no root in the deploy's real order) a retry against a decided root
      // without a layout gets the same `not-adopted` (a stutter, not progress): the first contact is sent again only once
      // the root could answer otherwise. A registration left waiting for good still fails liveness.
      const refusing = s[R_ST] === 1 && (s[R_BC] === 3 || s[R_BC] === 4) && s[R_LAY] !== 1 && !secret(s);
      if (!h && s[at(i, B_W)]! > 0 && fl === 0 && !refusing) {
        add(`${me}:first contact`, me, "progress", (n) => {
          n[at(i, B_FL)] = 1;
          n[at(i, B_MID)] = n[at(i, B_RID)]!;
        });
      }
      // Bug 11: the second registration sends its own first contact.
      if (bug(11) && !h && s[at(i, B_W)] === 2 && fl === 1) add(`${me}:a second first contact`, me, "progress", (n) => ghost(n, G_V8));
      const lacks = s[R_ST] === 0 || s[at(i, B_RID)] !== s[R_ID] || !((s[R_OCC]! >> i) & 1);
      if (h && fl === 0 && lacks) {
        add(`${me}:re-assertion at boot`, me, "progress", (n) => {
          n[at(i, B_FL)] = 2;
          n[at(i, B_MID)] = n[at(i, B_RID)]!;
        });
      }
    }
    // global:main's one call (a restore record, `start`, `adopt`...), carrying the identity it remembers.
    if (s[GM_DONE] === 0) {
      add("gm:call the root", "gm", "progress", (n) => {
        n[GM_FL] = 1;
        n[GM_MID] = n[GM]!;
        n[GM_DONE] = 1;
      });
    }
    // The reader: one occupancy read (deciding), and admin reads, which never decide or write (Y1): a step that changes
    // nothing, so it only appears in a state when the seeded bug makes it write.
    if (s[RD] === 0) add("reader:occupancy read", "reader", "progress", (n) => void (n[RD] = 1));
    add("reader:admin read", "reader", "progress", (n) => {
      if (bug("admin-decides") && n[R_ST] === 0) {
        n[R_ST] = 1;
        n[R_ID] = wiped(n) ? 2 : 1;
        n[R_BC] = 1;
        decide(n, 3, true);
        ghost(n, G_ADMIN);
      }
    });

    // The root, per deciding call in flight.
    for (const c of [0, 1, 2, 3] as const) {
      if (!inFlight(s, c)) continue;
      const who = ["b0", "b1", "gm", "reader"][c]!;
      const bit = 1 << c;
      if (s[R_ST] === 0) {
        // The first transaction: the marker, a fresh identity, `boot_check = pending` (M4).
        add(`root:first transaction (${who})`, "root", "progress", (n) => {
          n[R_ST] = 1;
          n[R_ID] = wiped(n) ? 2 : 1;
          n[R_BC] = 1;
          n[R_REAL] = 0;
        });
        continue;
      }
      const bc = s[R_BC]!;
      const started = (s[R_DEC]! & bit) !== 0;
      if (bc === 1 && !started) add(`root:start the check (${who})`, "root", "progress", (n) => void ((n[R_BC] = 2), (n[R_DEC] = n[R_DEC]! | bit)));
      // Without single flight, a second caller runs its own check while one is in flight.
      if (bc === 2 && !started && bug("no-single-flight")) add(`root:start a second check (${who})`, "root", "progress", (n) => void (n[R_DEC] = n[R_DEC]! | bit));
      if (started) {
        add(`root:decide (${who})`, "root", "progress", (n) => {
          n[R_DEC] = n[R_DEC]! & ~bit;
          decide(n, c, true);
        });
        if ((s[FAULT]! & REGFAIL) === 0 && s[REG_UNBOUND] === 0) {
          add(`root:decide, the registry read failing (${who})`, "root", "fault", (n) => {
            n[R_DEC] = n[R_DEC]! & ~bit;
            n[FAULT] = n[FAULT]! | REGFAIL;
            decide(n, c, false);
          });
        }
      }
      // The answer: only once decided (bug 10: before; bug 14 reached it through a crash).
      const decided = bc === 3 || bc === 4;
      if (!started && (decided || (bug(10) && (bc === 1 || bc === 2)))) {
        add(`root:answer (${who})`, "root", "progress", (n) => {
          if (n[R_REAL] !== 1) ghost(n, G_EARLY);
          answer(n, c);
        });
      }
    }

    // The root's alarm (off every first-write path): allocation, the rebuild, the refinement, the identity.
    if (s[R_ST] === 1 && s[R_LOSS] === 1) add("root:the registry allocates the loss", "root", "progress", (n) => void (n[R_LOSS] = 2));
    if (s[R_ST] === 1 && s[R_EVL] === 1) add("root:the registry allocates the evidence loss", "root", "progress", (n) => void (n[R_EVL] = 2));
    if (s[R_ST] === 1 && s[R_LOSS] === 2) {
      for (const i of [0, 1]) {
        if ((s[R_REB]! >> i) & 1) continue;
        add(`root:rebuild reads b${i}`, "root", "progress", (n) => {
          n[R_REB] = n[R_REB]! | (1 << i);
          if (n[at(i, B_H)] === 1) n[R_OCC] = n[R_OCC]! | (1 << i);
          const rid = n[at(i, B_RID)]!;
          if (rid !== 0 && rid !== n[R_ID]) n[R_EVB] = 2;
          else if (rid === 0 && n[at(i, B_H)] === 1 && n[R_EVB] === 0) n[R_EVB] = 1;
        });
      }
      if (s[R_CONS] === 1 && s[R_REF] === 0) {
        const own = s[R_ID]!;
        // Bug 32: `new` from global:main's missing traces alone, without every bucket's answer.
        const ready = bug(32) || (s[R_REB] === 3 && s[R_EVB] !== 1);
        if (s[R_EVB] === 2 && !bug(32)) add("root:refine reset (a bucket's evidence)", "root", "progress", (n) => void resetRefine(n));
        else if (ready) {
          const reset = sc.gmEvidence || (s[GM] !== 0 && s[GM] !== own);
          add(`root:refine ${reset ? "reset" : "new"} (global:main's answer)`, "root", "progress", (n) => {
            if (reset) resetRefine(n);
            else {
              const against = [0, 1].some((i) => (n[at(i, B_RID)] !== 0 && n[at(i, B_RID)] !== own) || (n[at(i, B_RID)] === 0 && n[at(i, B_H)] === 1));
              if (against) ghost(n, G_REFINE);
              n[R_REF] = 1;
            }
          });
        }
      }
      if (s[R_ACK] === 0 && s[R_REB] === 3) add("cli:ack-loss", "cli", "progress", (n) => void (n[R_ACK] = 1));
    }
    if (s[R_ST] === 1 && s[R_EVL] === 2) add("cli:ack-loss (evidence)", "cli", "progress", (n) => void (n[R_EVL] = 3));
    if (s[R_ST] === 1 && s[R_REAL] === 1 && s[R_LAY] === 1 && s[REG_UNBOUND] === 0 && s[REG] !== s[R_ID]) add("root:record its identity in the registry", "root", "progress", (n) => void (n[REG] = n[R_ID]!));

    // Faults.
    const f = s[FAULT]!;
    if (!(f & WIPE) && s[R_ST] === 1) {
      add("fault:the root's storage is wiped", "root", "fault", (n) => {
        for (let k = R_ST; k <= R_RL; k++) n[k] = 0;
        n[FAULT] = n[FAULT]! | WIPE;
        failCalls(n);
      });
    }
    if (!(f & CRASH) && s[R_ST] === 1 && (s[R_BC] === 1 || s[R_BC] === 2)) {
      add("fault:the root crashes mid-check", "root", "fault", (n) => {
        // `boot_check = pending` is read as empty: the next call checks again (bug 14: read as decided).
        n[R_BC] = bug(14) ? 3 : 1;
        n[FAULT] = n[FAULT]! | CRASH;
        failCalls(n);
      });
    }
    if (!(f & ROWLOSS) && s[R_ST] === 1 && s[R_OCC] !== 0) {
      for (const i of [0, 1]) {
        if (!((s[R_OCC]! >> i) & 1)) continue;
        add(`fault:the root loses b${i}'s occupancy row`, "root", "fault", (n) => {
          n[R_OCC] = n[R_OCC]! & ~(1 << i);
          n[FAULT] = n[FAULT]! | ROWLOSS;
          n[EXEMPT] = n[EXEMPT]! | 2;
        });
      }
    }
    return out;
  };

  function resetRefine(n: State): void {
    n[R_REF] = 2;
    if (n[R_ACK] === 1 && n[R_EVL] === 0) n[R_EVL] = 1;
  }

  const initial = (): State[] => {
    const out: State[] = [];
    // The root: present and decided (boot_check done, or absent: a pre-6b′ root, Y2), or empty (a fresh state, or one
    // whose storage was lost before the run: the wipe already happened).
    for (const root of ["done", "pre", "fresh", "lost"] as const) {
      const holds = root === "fresh" ? [0] : [0, 1, 2, 3];
      for (const h of holds) {
        // Each holding bucket remembers the root (1), or nothing (rows from before re-assertion code, AA5).
        const rids = [0, 1].flatMap((a) => [0, 1].map((b) => [a, b] as const)).filter(([a, b]) => (!(h & 1) ? a === 0 : true) && (!(h & 2) ? b === 0 : true));
        for (const [r0, r1] of root === "fresh" ? [[0, 0] as const] : rids) {
          for (const reg of sc.born ? [0, 1, 2] : [0, 1]) {
            // 0 absent, 1 the first root's identity, 2 unbound (born jobs: a fresh `ember dev` state, Z2).
            if (reg === 2 && root !== "fresh") continue;
            for (const gm of [0, 1]) {
              if (root === "fresh" && (gm !== 0 || reg === 1)) continue;
              const s = new Uint8Array(LEN);
              if (root === "done" || root === "pre") {
                s[R_ST] = 1;
                s[R_ID] = 1;
                s[R_BC] = root === "done" ? 3 : 4;
                s[R_REAL] = 1;
                s[R_LAY] = 1;
                s[R_OCC] = h;
              }
              if (root === "lost") s[FAULT] = WIPE;
              if (root === "fresh" && !sc.born) s[GM_ADOPT] = 1;
              s[REG] = reg === 1 ? 1 : 0;
              s[REG_UNBOUND] = reg === 2 ? 1 : 0;
              s[GM] = gm;
              s[at(0, B_H)] = h & 1;
              s[at(1, B_H)] = (h >> 1) & 1;
              s[at(0, B_RID)] = r0;
              s[at(1, B_RID)] = r1;
              out.push(s);
            }
          }
        }
      }
    }
    return out;
  };

  const goal = (s: State): boolean => {
    for (const c of [0, 1, 2, 3] as const) if (inFlight(s, c)) return false;
    if (s[R_DEC] !== 0) return false;
    for (const i of [0, 1]) {
      if (s[at(i, B_W)] !== 0 && s[at(i, B_H)] === 0) return false;
      if (s[at(i, B_H)] === 1 && (s[R_ST] === 0 || s[at(i, B_RID)] !== s[R_ID] || !((s[R_OCC]! >> i) & 1))) return false;
    }
    if (s[R_ST] === 1) {
      if (s[R_BC] === 1 || s[R_BC] === 2) return false;
      if (s[R_LOSS] === 1 || s[R_EVL] === 1) return false;
      if (s[R_LOSS] === 2 && s[R_REB] !== 3) return false;
      if (s[R_CONS] === 1 && s[R_LOSS] === 2 && s[R_REF] === 0 && s[R_EVB] !== 1) return false;
      if (s[R_REAL] === 1 && s[R_LAY] === 1 && s[REG_UNBOUND] === 0 && s[REG] !== s[R_ID]) return false;
    }
    return true;
  };

  return {
    name: `A2 ${JSON.stringify(sc)}${bugs.size ? ` bugs ${[...bugs].join(",")}` : ""}`,
    initial,
    steps,
    // b0 and b1 are symmetric: the canonical state is the smaller of the state and its mirror.
    canonical: (s) => {
      const m = mirror(s);
      for (let k = 0; k < LEN; k++) {
        if (m[k]! < s[k]!) return { bytes: m, rename: (l: string) => l.replace(/b([01])/g, (_x, d: string) => `b${d === "0" ? 1 : 0}`) };
        if (m[k]! > s[k]!) break;
      }
      return { bytes: s, rename: (l: string) => l };
    },
    decode: (b) => Uint8Array.from(b),
    show: (s) =>
      `root st ${s[R_ST]} id ${s[R_ID]} bc ${s[R_BC]} dec ${s[R_DEC]} real ${s[R_REAL]} lay ${s[R_LAY]} occ ${s[R_OCC]} loss ${s[R_LOSS]} cons ${s[R_CONS]} ref ${s[R_REF]} ack ${s[R_ACK]} evl ${s[R_EVL]} reb ${s[R_REB]} evb ${s[R_EVB]} rl ${s[R_RL]} | reg ${s[REG]}${s[REG_UNBOUND] ? " unbound" : ""} | ` +
      [0, 1].map((i) => `b${i} h ${s[at(i, B_H)]} rid ${s[at(i, B_RID)]} fl ${s[at(i, B_FL)]}/${s[at(i, B_MID)]} w ${s[at(i, B_W)]}`).join(" | ") +
      ` | gm ${s[GM]} fl ${s[GM_FL]}/${s[GM_MID]} done ${s[GM_DONE]} | reader ${s[RD]} | faults ${s[FAULT]} exempt ${s[EXEMPT]} ghosts ${s[GH]! | (s[GH + 1]! << 8)}${["", " | gm adopts", " | adopted"][s[GM_ADOPT]!]}`,
    invariant(s) {
      const g = s[GH]! | (s[GH + 1]! << 8);
      if (g & G_EARLY) return "I6: the root answered a deciding call before deciding";
      if (g & G_V8) return "V8: two first contacts for one pair";
      if (g & G_AWAIT) return "M3: the boot check awaited global:main on a caller's path";
      if (g & G_M2) return "m2: a call with a different root_do_id did not take the reset path";
      if (g & G_FALSE_RESET) return "Y2: a root that was never wiped took the reset path";
      if (g & G_REFINE) return "Z3: refined new while a bucket remembered another identity or held rows with none";
      if (g & G_Z2) return "Z2: a fresh born state without a registry recorded a loss";
      if (g & G_ADMIN) return "Y1: an admin read decided";
      if (g & G_I6) return "I6: two decisions in one root storage lifetime";
      if (g & G_RULE2) return "rule 2: a born root decided new while the registry recorded another identity";
      if (g & G_I9) return "I9: a read that was not lossy missed a bucket holding rows";
      if (g & G_Z3) return "Z3: evidence after an acknowledged conservative loss recorded no new loss";
      return null;
    },
    outside(s) {
      for (const [i, [name, size]] of VECTOR.entries()) if (s[i]! >= size) return `${name} = ${s[i]}`;
      return null;
    },
    goal,
    vector: VECTOR,
  };
}

const VECTOR: ReadonlyArray<readonly [string, number]> = [
  ["root storage", 2], ["root identity", 3], ["boot_check", 5], ["checks started", 16], ["decided", 2], ["layout", 2], ["occupancy", 4],
  ["reset loss", 3], ["conservative", 2], ["refined", 3], ["acknowledged", 2], ["evidence loss", 4], ["rebuild", 4], ["bucket evidence", 3], ["restores_lost", 2],
  ["registry id", 3], ["registry unbound", 2],
  ["b0 rows", 2], ["b0 root id", 3], ["b0 in flight", 3], ["b0 carried id", 3], ["b0 waiting", 3],
  ["b1 rows", 2], ["b1 root id", 3], ["b1 in flight", 3], ["b1 carried id", 3], ["b1 waiting", 3],
  ["gm root id", 3], ["gm in flight", 2], ["gm carried id", 3], ["gm called", 2], ["reader", 3], ["faults", 16], ["exempt", 4], ["ghosts lo", 256], ["ghosts hi", 16],
  ["gm adopts", 3],
];

/** `s` with b0 and b1 swapped: their records, and their bits in the occupancy, the rebuild and the checks started. */
function mirror(s: State): State {
  const m = Uint8Array.from(s);
  const swap2 = (v: number) => (v & ~3) | ((v & 1) << 1) | ((v >> 1) & 1);
  for (let f = 0; f < BLEN; f++) {
    m[B + f] = s[B + BLEN + f]!;
    m[B + BLEN + f] = s[B + f]!;
  }
  m[R_OCC] = swap2(s[R_OCC]!);
  m[R_REB] = swap2(s[R_REB]!);
  m[R_DEC] = swap2(s[R_DEC]!);
  return m;
}

/** The S jobs (§12.1): `born` yes / no × `global:main`'s evidence none / reset (Z2, Z3). */
export function a2SJobs(): A2Scenario[] {
  const out: A2Scenario[] = [];
  for (const born of [false, true]) for (const gmEvidence of [false, true]) out.push({ born, gmEvidence });
  return out;
}
