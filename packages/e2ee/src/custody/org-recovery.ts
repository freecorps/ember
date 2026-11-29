/**
 * The user's side of Org Admin Recovery (docs/design/e2ee.md §6.1.5; the admin's side is `reissueAccess` in
 * `keys.ts`, PR 3). An employee who lost every device AND their Recovery Key starts a new identity (a new generation
 * of their user sigchain with a new Master Key, `recovery_reset`, or a new User Key version, `rotate_user_key`). Then:
 * 1. an admin who verified that chain signs its keys into the org (`memberKeyEvent`: built from the VERIFIED chain,
 *    never from the server's summary row), with the next `keyVersion`;
 * 2. the admin re-seals the corporate scopes for the new key (`reissueAccess` with the Org Recovery Key) and publishes
 *    the keyboxes;
 * 3. the user opens them (`acceptKeyboxes`): each keybox addressed to their CURRENT signed User Key, each secret checked
 *    against the public key the org chain signed for its `(scope, epoch)` (a box the server forged fails), into the
 *    keyring. The same call opens a user's keyboxes after any unlock, not only after a recovery.
 */
import { constantTimeEqual, zeroize } from "../crypto/bytes.ts";
import type { CryptoProvider } from "../crypto/provider.ts";
import { invalidInput } from "../errors.ts";
import { hpkeSuiteOf, openKeybox, type E2eeKeyring, type KemName, type VerifiedOrgView } from "../keys.ts";
import type { OrgEvent, VerifiedUserChain } from "../sigchain.ts";

/** The `add_member_key` an admin signs for a user (their current Master Identity Key and User Key, from the VERIFIED chain). */
export function memberKeyEvent(verified: Pick<VerifiedUserChain, "state">, keyVersion: number): Extract<OrgEvent, { type: "add_member_key" }> {
  if (!Number.isSafeInteger(keyVersion) || keyVersion < 1) throw invalidInput("keybox", "range");
  const s = verified.state;
  return {
    type: "add_member_key",
    userId: s.userId,
    userKey: { kem: s.userKey.kem, publicKey: new Uint8Array(s.userKey.publicKey) },
    keyVersion,
    masterKey: { suite: s.masterKey.suite, publicKey: new Uint8Array(s.masterKey.publicKey) },
  };
}

/** A keybox row as `E2ee.myKeyboxes` serves it. */
export type ServedKeybox = { chainGen: number; scope: string; epoch: number; recipient: string; wrapped: Uint8Array };

/**
 * Opens the user's keyboxes into `keyring`. `userKey` is the user's secret User Key; it must be the one the org signed
 * for them (its public key and version), else nothing is opened (`E2eeInvalidInput { what: "key", reason: "mismatch" }`).
 * A box of another generation, recipient, or unknown `(scope, epoch)` is skipped; a forged one throws
 * `E2eeDecryptFailed { stage: "keybox" }`. Returns how many scope keys were added.
 */
export async function acceptKeyboxes(verified: VerifiedOrgView, o: { userId: string; userKey: { kem: KemName; keyVersion: number; secretKey: Uint8Array }; boxes: readonly ServedKeybox[]; keyring: E2eeKeyring; provider?: CryptoProvider }): Promise<number> {
  const s = verified.state;
  const m = s.members.get(o.userId);
  if (!m || s.removed.has(o.userId) || m.keyVersion !== o.userKey.keyVersion || m.userKey.kem !== o.userKey.kem) throw invalidInput("key", "mismatch");
  const own = hpkeSuiteOf(o.userKey.kem).kem.publicKeyOf(o.userKey.secretKey);
  if (own.length !== m.userKey.publicKey.length || !constantTimeEqual(own, m.userKey.publicKey)) throw invalidInput("key", "mismatch");
  let added = 0;
  for (const b of o.boxes) {
    if (b.chainGen !== s.chainGen || b.recipient !== `user:${o.userId}`) continue;
    const expect = s.scopes.get(b.scope)?.epochs.get(b.epoch);
    if (!expect) continue;
    const ref = { orgId: s.orgId, chainGen: s.chainGen, scope: b.scope, epoch: b.epoch };
    const secret = await openKeybox({ ...ref, kem: expect.kem, recipient: { kind: "user", userId: o.userId, keyVersion: m.keyVersion, kem: m.userKey.kem } }, b.wrapped, { kem: o.userKey.kem, secretKey: o.userKey.secretKey }, expect, o.provider ? { provider: o.provider } : {});
    try {
      o.keyring.addScope(ref, secret, expect.kem);
      added++;
    } finally {
      zeroize(secret);
    }
  }
  return added;
}
