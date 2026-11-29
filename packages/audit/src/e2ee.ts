// E2EE in the audit log (docs/design/e2ee.md §9.2 `audit`, PR 8): the server never holds plaintext of an encrypted
// document, and the audit log must not keep what it does hold either (ciphertexts that inflate rows and archives,
// blind indexes that leak equality, encrypted fields in clear on the plaintext documents of a mixed table).
//
// Always on (`auditDiff`): a top-level `_e2ee` is recorded as its summary `{ __e2ee: 1, scope, epoch, wkm, bytes, kc }`
// (`bytes`: the ciphertext's length; `kc`: the first 8 bytes of the key commitment in hex, so a re-seal shows as a
// change), anything else under `_e2ee` as "[redacted]", and every `_bi_*` (blind index) as "[redacted]".
// For every `.e2ee()` table, by default (`auditTriggers` binds to the table's manifest), and opt-in for any other table
// (`e2eeAuditRedactor`): the table's encrypted fields are redacted even in clear, and an envelope anywhere in a value
// (a component's `sealed` field, an envelope inside an object) is replaced by its summary. Rows written before (before
// a table was `.e2ee()`, before PR 7's migration sealed its documents) keep what they recorded, archives included.
// Pure module: no Cloudflare or Node APIs; only the envelope contract (`@freecorps/ember-server/e2ee-envelope`).

import { isE2eeEnvelope, type E2eeEnvelope } from "@freecorps/ember-server/e2ee-envelope";

/** What an audit row keeps of an envelope. */
export type E2eeAuditSummary = { __e2ee: 1; scope: string; epoch: number; wkm: string; bytes: number; kc: string };

const hex8 = (b: Uint8Array) => Array.from(b.subarray(0, 8), (x) => x.toString(16).padStart(2, "0")).join("");

/** The summary of an envelope (no `wk`, `iv`, `ct`, `files` or `gid`). */
export function e2eeAuditSummary(e: E2eeEnvelope): E2eeAuditSummary {
  return { __e2ee: 1, scope: e.scope, epoch: e.epoch, wkm: e.wkm, bytes: e.ct.length, kc: hex8(e.kc) };
}

/** Whether a field is never stored as is: `_e2ee` (summarized) and the blind indexes. */
export const isE2eeSystemField = (k: string): boolean => k === "_e2ee" || k.startsWith("_bi_");

/** A value with every envelope inside it (at any depth) replaced by its summary. */
export function summarizeEnvelopes(x: unknown, depth = 0): unknown {
  if (typeof x !== "object" || x === null || x instanceof Uint8Array || depth > 32) return x;
  if (isE2eeEnvelope(x)) return e2eeAuditSummary(x);
  if (Array.isArray(x)) return x.map((y) => summarizeEnvelopes(y, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(x)) out[k] = summarizeEnvelopes(v, depth + 1);
  return out;
}

/** The options `e2eeAuditRedactor` adds to a table's audit (merge with your own: `{ ...e2eeAuditRedactor(o), ignore }`). */
export type E2eeAuditOptions = { redact: string[]; envelopes: true };

/**
 * A table's audit for an `.e2ee()` table: its encrypted `fields` (`.e2ee({ fields })`, or the resolved
 * `schema.manifest.tables[t].e2ee.fields`) are redacted even when a plaintext document of a mixed table holds them in
 * clear, plus `redact`, and envelopes nested in any value become summaries.
 *
 *   auditTriggers(components.audit, { tables: { messages: e2eeAuditRedactor({ fields: ["subject", "body"] }) } })
 */
export function e2eeAuditRedactor(o: { fields?: readonly string[]; redact?: readonly string[] } = {}): E2eeAuditOptions {
  return { redact: [...new Set([...(o.fields ?? []), ...(o.redact ?? [])])], envelopes: true };
}
