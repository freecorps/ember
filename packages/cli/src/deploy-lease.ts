// The lock of a deploy's last step in an environment with index buckets (docs/design/routing.md §3.7, #248 slice 2c).
// It is beside the directory lock (`dir_op`, directory-registry.ts), which must outlive a crash: a CI job that is killed in
// this step may not leave every later deploy waiting for a person, so this one ends by itself, by D1's clock.

import { randomUUID } from "node:crypto";
import { D1_NOW_MS, lockedMessage, readDirectoryEnv, type RegistryExec } from "./directory-registry.ts";

/** How long it is held without a renewal: a few times what one part of the step takes. */
export const LEASE_MS = 5 * 60_000;

export class DeployLeaseError extends Error {
  override name = "DeployLeaseError";
}

const iso = (ms: number) => new Date(ms).toISOString();

/** `deploy_op` and its times, D1's; null: free, or over. */
type Held = { by: string; since: number; until: number };

async function readLease(exec: RegistryExec, project: string, env: string): Promise<{ held: Held | null; now: number } | null> {
  const [r] = await exec(`SELECT deploy_op, deploy_op_at, deploy_op_until, ${D1_NOW_MS} AS now FROM environments WHERE project = ? AND env = ?`, project, env);
  if (!r) return null;
  return { held: r.deploy_op === null ? null : { by: String(r.deploy_op), since: Number(r.deploy_op_at), until: Number(r.deploy_op_until) }, now: Number(r.now) };
}

export class DeployLease {
  /**
   * The holder whose time was over when this one took the lock. Its last call may have landed, or may still land: look at
   * what is live before anything else.
   */
  readonly after: string | null;
  private readonly exec: RegistryExec;
  readonly project: string;
  readonly env: string;
  readonly holder: string;
  private readonly now: () => number;

  private constructor(exec: RegistryExec, project: string, env: string, holder: string, after: string | null, now: () => number) {
    this.exec = exec;
    this.project = project;
    this.env = env;
    this.holder = holder;
    this.after = after;
    this.now = now;
  }

  /**
   * Takes the lock when it is free or over, and no directory operation is under way. `by` names the holder to the next one
   * ("deploy", "index ready"). `now`: this machine's clock, for lengths only.
   */
  static async acquire(exec: RegistryExec, project: string, env: string, by: string, now: () => number = Date.now): Promise<DeployLease> {
    const holder = `${by}:${randomUUID()}`;
    const before = await readLease(exec, project, env);
    const [r] = await exec(
      `UPDATE environments SET deploy_op = ?, deploy_op_at = ${D1_NOW_MS}, deploy_op_until = ${D1_NOW_MS} + ? WHERE project = ? AND env = ? AND dir_op IS NULL AND (deploy_op IS NULL OR deploy_op_until <= ${D1_NOW_MS}) RETURNING 1 AS ok`,
      holder, LEASE_MS, project, env,
    );
    const at = r ? null : await readLease(exec, project, env);
    // `at` names this holder when the statement was applied and only its answer was lost.
    if (r || at?.held?.by === holder) return new DeployLease(exec, project, env, holder, before?.held?.by ?? null, now);
    if (!at) throw new DeployLeaseError(`the registry has no environment ${project}/${env}`);
    const d = await readDirectoryEnv(exec, project, env);
    if (d?.op) throw new DeployLeaseError(lockedMessage(project, env, d));
    if (at.held && at.held.until > at.now) throw new DeployLeaseError(leaseMessage(project, env, at.held));
    throw new DeployLeaseError(`${project}/${env}: another deploy took the deploy lock at the same time; retry`);
  }

  /**
   * Begins the lock's time anew and answers what is surely left of it, in ms: counted from before the call, by this
   * machine's clock. Throws once it was over, also when nobody took it since: another deploy may have come and gone.
   */
  async renew(): Promise<number> {
    const sent = this.now();
    const [r] = await this.exec(
      `UPDATE environments SET deploy_op_until = ${D1_NOW_MS} + ? WHERE project = ? AND env = ? AND deploy_op = ? AND deploy_op_until > ${D1_NOW_MS} RETURNING 1 AS ok`,
      LEASE_MS, this.project, this.env, this.holder,
    );
    if (!r) throw new DeployLeaseError(`${this.project}/${this.env}: this command no longer holds the deploy lock (it holds for ${LEASE_MS / 60_000} minutes without a renewal), so it stopped before it changed anything more; run it again`);
    return LEASE_MS - (this.now() - sent);
  }

  /** Renews it for a call that takes at most `ms` and cannot be taken back once sent (a version going live). */
  async cover(ms: number): Promise<void> {
    const left = await this.renew();
    if (left < 2 * ms) throw new DeployLeaseError(`${this.project}/${this.env}: the registry took ${Math.round((LEASE_MS - left) / 1_000)} s to answer, so too little of the deploy lock is left to go live under it; run the command again`);
  }

  /** Frees it if it is still this holder's. */
  async release(): Promise<void> {
    await this.exec("UPDATE environments SET deploy_op = NULL, deploy_op_at = NULL, deploy_op_until = NULL WHERE project = ? AND env = ? AND deploy_op = ?", this.project, this.env, this.holder);
  }
}

/** The refusal of a command that finds the lock held: who, since when, until when. */
export function leaseMessage(project: string, env: string, h: Held): string {
  return `${project}/${env}: ${h.by} holds the deploy lock since ${iso(h.since)}, until ${iso(h.until)} at the latest unless it is renewed. Retry once it is done; if it was killed, the lock ends by itself at that time.`;
}

/** Who holds the environment, for what may touch it only while nobody does (`ember destroy`): a directory operation, or a deploy in its last step. Null: nobody. */
export async function heldLock(exec: RegistryExec, project: string, env: string): Promise<string | null> {
  const d = await readDirectoryEnv(exec, project, env);
  if (d?.op) return lockedMessage(project, env, d);
  const l = await readLease(exec, project, env);
  return l?.held && l.held.until > l.now ? leaseMessage(project, env, l.held) : null;
}

/** The condition of a registry write that only the lock's holder may do; its three parameters are `leaseArgs`. */
export const LEASED = `EXISTS (SELECT 1 FROM environments WHERE project = ? AND env = ? AND deploy_op = ? AND deploy_op_until > ${D1_NOW_MS})`;
export const leaseArgs = (l: DeployLease): [string, string, string] => [l.project, l.env, l.holder];
