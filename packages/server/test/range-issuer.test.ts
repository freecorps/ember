import { expect, it } from "vitest";
import { advanceCatalogIssue, catalogIssueTarget, type CatalogIssue, type CatalogScope } from "../src/range-creation.ts";

const deployment = { layout: "buckets", n: 32, incarnation: "fixed", environment: "prod",
  bucket: 3, kind: "org", schema: "a".repeat(64) } as const;
const local = { ...deployment, storage: "00000000-0000-4000-8000-000000000001" };
const proof = { inventory: local, writersExcluded: true };
const open: CatalogIssue = { deployment, phase: "open", target: null };
const prepare = { kind: "prepared", scope: local } as const;
const receipt = { kind: "enabled", scope: local } as const;
const pinned = advanceCatalogIssue(open, proof, prepare)!;
const confirmed = advanceCatalogIssue(pinned, proof, receipt)!;

it("pins once, sends from the committed decision and retains the original receipt", () => {
  expect(catalogIssueTarget(open, proof)).toBeNull();
  expect(advanceCatalogIssue(open, proof, receipt)).toBeNull();
  expect(pinned).toEqual({ deployment, phase: "pinned", target: local });
  expect(catalogIssueTarget(pinned, proof)).toEqual(local);
  expect(confirmed).toEqual({ deployment, phase: "confirmed", target: local });
  expect(catalogIssueTarget(confirmed, proof)).toBeNull();
  expect(advanceCatalogIssue(pinned, proof, prepare)).toBe(pinned);
  expect(advanceCatalogIssue(confirmed, proof, prepare)).toBe(confirmed);
  expect(advanceCatalogIssue(confirmed, proof, receipt)).toBe(confirmed);
});

it("keeps an isolated copy of the verified decision across calls", () => {
  const inventory = { ...local }, scope = { ...local }, config = { ...deployment };
  const saved = advanceCatalogIssue({ ...open, deployment: config }, { ...proof, inventory }, { ...prepare, scope })!;
  inventory.storage = scope.storage = "changed";
  Object.assign(config, { kind: "other" });
  const message = catalogIssueTarget(saved, proof)!;
  Object.assign(message, { storage: "changed" });
  expect(saved).toEqual(pinned);
  expect(catalogIssueTarget(saved, proof)).toEqual(local);
});

it("never replaces an issued target or accepts a different deployment's evidence", () => {
  for (const patch of [{ environment: "other" }, { incarnation: "new" }, { n: 64 }, { bucket: 4 },
    { kind: "team" }, { schema: "b".repeat(64) }, { storage: "00000000-0000-4000-8000-000000000002" }]) {
    const scope: CatalogScope = { ...local, ...patch };
    const other = { ...proof, inventory: scope };
    for (const slot of [open, pinned, confirmed]) {
      expect(advanceCatalogIssue(slot, proof, { ...prepare, scope })).toBeNull();
      expect(advanceCatalogIssue(slot, proof, { ...receipt, scope })).toBeNull();
      expect(catalogIssueTarget(slot, other)).toBeNull();
      if (slot.phase !== "open" || !("storage" in patch))
        expect(advanceCatalogIssue(slot, other, { ...prepare, scope })).toBeNull();
    }
  }
});

it("stops on missing or inconsistent records, unknown inventory and unexcluded writers", () => {
  for (const slot of [null, { ...open, target: local }, { ...pinned, phase: "invalid" },
    { ...pinned, target: null }, { ...pinned, deployment: { ...deployment, kind: "team" } }] as (CatalogIssue | null)[]) {
    expect(advanceCatalogIssue(slot, proof, prepare)).toBeNull();
    expect(advanceCatalogIssue(slot, proof, receipt)).toBeNull();
    expect(catalogIssueTarget(slot, proof)).toBeNull();
  }
  for (const missing of [{ ...proof, inventory: null }, { ...proof, writersExcluded: false },
    { ...proof, inventory: { ...local, storage: "" } }]) {
    for (const slot of [open, pinned, confirmed]) {
      expect(advanceCatalogIssue(slot, missing, prepare)).toBeNull();
      expect(advanceCatalogIssue(slot, missing, receipt)).toBeNull();
      expect(catalogIssueTarget(slot, missing)).toBeNull();
    }
  }
});
