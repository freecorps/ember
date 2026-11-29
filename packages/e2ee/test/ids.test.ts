/**
 * Identifiers in sigchain links (user, device, org, entity, reset approvers) are bounded (`MAX_ID_BYTES`), so any
 * roster the rules accept fits a link body: an org reset naming every admin (`MAX_ORG_ADMINS`) under the component's
 * default `limits.linkBody` (16 KiB), with pq-hybrid keys.
 */
import { describe, expect, it } from "vitest";
import { generateSigningKeyPair } from "../src/crypto/index.ts";
import { MAX_ID_BYTES } from "../src/codec.ts";
import { MAX_ORG_ADMINS, signLink } from "../src/sigchain.ts";
import { pub, signer } from "./chains.ts";

const id = (i: number, len = MAX_ID_BYTES) => `${i}_`.padEnd(len, "x");

describe("sigchain identifiers are bounded", () => {
  it("a reset naming MAX_ORG_ADMINS approvers of the longest id fits the default link body (pq-hybrid)", () => {
    const root = generateSigningKeyPair("pq-hybrid");
    const master = generateSigningKeyPair("pq-hybrid");
    const link = signLink({
      chain: "org",
      entity: id(0),
      chainGen: 2,
      seq: 1,
      prevHash: null,
      time: 0,
      event: {
        type: "recovery_reset",
        orgId: id(0),
        orgRootKey: pub(root),
        creatorUserId: id(1),
        creatorMasterKey: pub(master),
        replaces: { chainGen: 1, seq: 9, hash: new Uint8Array(32) },
        approvers: Array.from({ length: MAX_ORG_ADMINS }, (_, i) => id(i + 2)),
      },
      signers: [signer(root), signer(master)],
    });
    expect(link.body.length).toBeLessThan(16384);
  });

  it("an id over MAX_ID_BYTES is refused when signing (and so never reaches a chain)", () => {
    const k = generateSigningKeyPair("classic");
    const event = { type: "add_admin" as const, userId: id(1, MAX_ID_BYTES + 1), masterKey: pub(k) };
    expect(() => signLink({ chain: "org", entity: "acme", chainGen: 1, seq: 2, prevHash: new Uint8Array(32), time: 0, event, signers: [signer(k)] })).toThrow(
      expect.objectContaining({ code: "E2eeInvalidInput" }),
    );
    expect(() => signLink({ chain: "org", entity: id(0, MAX_ID_BYTES + 1), chainGen: 1, seq: 2, prevHash: new Uint8Array(32), time: 0, event: { ...event, userId: "bob" }, signers: [signer(k)] })).toThrow(
      expect.objectContaining({ code: "E2eeInvalidInput" }),
    );
  });
});
