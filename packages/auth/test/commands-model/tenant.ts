/**
 * #235's tenant check (docs/design/auth-commands.md §7), model T: what the Auth shard that applies a command checks,
 * and against what, explored exhaustively (`checker.ts`) against a concurrent membership removal. It models the rule,
 * not the code.
 *
 * Organizations X and Y live on one Auth shard O (two orgs often share one at N > 1). O holds member rows mX (user U
 * in X), mY (user W in Y) and the authoritative membership of U in X; the membership mirror on U's home (auth-sharding.md
 * §6.4) is a copy that catches up with O some steps later. Commands, each committed at its source before the run
 * starts: from `org:X` (an app shard with org authority over X) and from `global:main` (system authority). Each is
 * applied in two steps, as §7 places them: a check outside any transaction (for a user row, the member row of (X, U)
 * read from O; for an org row, nothing yet), then the transaction, which reads the stored row, checks it, and writes.
 * A removal of U from X at O, and the mirror catching up, interleave anywhere.
 *
 * **I-tenant** (at every apply): a command from `org:X` writes an org-tier row only when the row's stored
 * `organizationId` is X and stays X; it writes U's user row only when a read of O's own member rows, made after the
 * command committed (here: after the run started) and before the write, saw U in X. A command from `global:main`
 * may write any row.
 */
import { clone, type Counts, type Model, type Step, type Violation } from "./checker.ts";

export type TenantSeed = {
  /** An org-tier row is authorized when it lives on the caller's org's Auth shard (not by its own organization). */
  shardNotOrg?: boolean;
  /** The stored row's org is checked, the update's new `organizationId` is not. */
  noReparentCheck?: boolean;
  /** A user row is authorized from the membership mirror (a copy), not from O's member rows. */
  mirrorAuthorizes?: boolean;
  /** The org row is checked against the command's own `where` (what the caller claims), not the stored row. */
  claimedOrg?: boolean;
};

type Src = "org:X" | "global:main";
type Cmd =
  | { name: string; src: Src; model: "member"; row: "mX" | "mY"; claim: "X" | "Y"; setOrg?: "X" | "Y" }
  | { name: string; src: Src; model: "user"; row: "U" };

const COMMANDS: Cmd[] = [
  { name: "X updates mY", src: "org:X", model: "member", row: "mY", claim: "X" },
  { name: "X moves mX to Y", src: "org:X", model: "member", row: "mX", claim: "X", setOrg: "Y" },
  { name: "X updates mX", src: "org:X", model: "member", row: "mX", claim: "X" },
  { name: "X updates U", src: "org:X", model: "user", row: "U" },
  { name: "main updates mY", src: "global:main", model: "member", row: "mY", claim: "Y" },
];

export interface State {
  rows: { mX: "X" | "Y"; mY: "X" | "Y" };
  /** U in X: on O (authoritative) and in the mirror (a copy). */
  member: boolean;
  mirror: boolean;
  removed: boolean;
  /** Per command: its check's read (a user row), whether it is done, and what it did. */
  cmds: Array<{ checked: null | { read: boolean; authoritative: boolean }; done: null | "applied" | "refused" }>;
}

export function tenantModel(seed: TenantSeed = {}): Model<State> {
  const initial = (): State => ({ rows: { mX: "X", mY: "Y" }, member: true, mirror: true, removed: false, cmds: COMMANDS.map(() => ({ checked: null, done: null })) });

  const enabled = (st: State): Step<State>[] => {
    const steps: Step<State>[] = [];
    if (!st.removed) steps.push({ name: "remove U from X", fault: true, run: (x) => ((x.member = false), (x.removed = true)) });
    // The removal is the fault (an outside event the completion must not add); the mirror catching up is the system's
    // own progress (c5b1's outbox delivers it), so the completion runs it, as every model here runs deliveries. The
    // exploration still takes every order of the two (the seed `mirrorAuthorizes` is caught on remove → check).
    if (st.mirror !== st.member) steps.push({ name: "mirror catches up", run: (x) => void (x.mirror = x.member) });
    COMMANDS.forEach((cmd, i) => {
      const cs = st.cmds[i]!;
      if (cs.done) return;
      if (cmd.model === "user" && cmd.src !== "global:main" && !cs.checked) {
        steps.push({ name: `check ${cmd.name}`, run: (x) => {
          const read = seed.mirrorAuthorizes ? x.mirror : x.member;
          x.cmds[i]!.checked = { read, authoritative: read === x.member };
        } });
        return;
      }
      steps.push({ name: `apply ${cmd.name}`, run: (x, out: Violation[], c: Counts) => {
        let ok: boolean;
        if (cmd.src === "global:main") ok = true;
        else if (cmd.model === "user") ok = x.cmds[i]!.checked!.read;
        else {
          const stored = x.rows[cmd.row];
          const owner = seed.claimedOrg ? cmd.claim : stored;
          // Both orgs live on O here, so "on the caller's org's shard" holds for every org row.
          const rowOk = seed.shardNotOrg ? true : owner === "X";
          const newOk = seed.noReparentCheck || cmd.setOrg === undefined || cmd.setOrg === "X";
          ok = rowOk && newOk;
        }
        x.cmds[i]!.done = ok ? "applied" : "refused";
        c[ok ? "applied" : "refused"] = 1;
        if (!ok) return;
        // I-tenant, on the write about to be made.
        if (cmd.src === "org:X") {
          if (cmd.model === "member") {
            const before = x.rows[cmd.row];
            const after = cmd.setOrg ?? before;
            if (before !== "X" || after !== "X") out.push(`I-tenant: ${cmd.name}: org:X wrote a member row of ${before} (now ${after})`);
          } else {
            const ch = x.cmds[i]!.checked!;
            if (!ch.authoritative || !ch.read) out.push(`I-tenant: ${cmd.name}: org:X wrote U's row without U in X on O at the check (read ${ch.read} from ${ch.authoritative ? "O" : "a stale copy"})`);
          }
        }
        if (cmd.model === "member" && cmd.setOrg) x.rows[cmd.row] = cmd.setOrg;
      } });
    });
    return steps;
  };

  // Every command ends applied or refused: the end check has nothing left to complete.
  const finish = (st0: State): Violation[] => {
    const st = clone(st0);
    for (let i = 0; i < 20; i++) {
      const s = enabled(st).filter((x) => !x.fault);
      if (!s.length) break;
      const out: Violation[] = [];
      s[0]!.run(st, out, {});
      if (out.length) return out;
    }
    return st.cmds.every((c) => c.done) ? [] : ["T-final: a command never ended"];
  };
  return { initial, enabled, finish };
}
