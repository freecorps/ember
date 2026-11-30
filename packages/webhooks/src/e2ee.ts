// The encrypted-payload contract of webhooks (docs/design/e2ee.md §9.2 `webhooks`, PR 8). The server never has the
// plaintext of an E2EE document, so a webhook about one cannot carry it: `send` replaces every `E2eeEnvelope` found in
// the payload (`_e2ee` of a document, or any envelope at any depth) by
// - `"metadata"` (default): `{ encrypted: true, scope, epoch, wkm }`, what the server sees in clear anyway;
// - `"envelope"`: the same plus `envelope`, the ciphertext as JSON (bytes in base64url), for a receiver that holds the
//   scope's keys (`webhookEnvelope` of `@freecorps/ember-webhooks/verify` turns it back into an `E2eeEnvelope`);
// and drops blind indexes (`_bi_*`, they leak equality). Per endpoint: send with `endpointIds` and the mode for them.
// The check is one substring test on the serialized payload: a payload with no envelope costs nothing more.
import { isE2eeEnvelope, type E2eeEnvelope } from "@freecorps/ember-server/e2ee-envelope";

export type E2eeWebhookMode = "metadata" | "envelope";

/** What an envelope becomes in a webhook payload. */
export type EncryptedField = {
  encrypted: true;
  scope: string;
  epoch: number;
  wkm: string;
  /** Only with `e2ee: "envelope"`. */
  envelope?: WebhookEnvelopeJson;
};

/** An `E2eeEnvelope` as JSON: the byte fields in base64url. */
export type WebhookEnvelopeJson = { __e2ee: 1; alg: string; scope: string; epoch: number; wkm: string; wk: string; iv: string; ct: string; kc: string; files?: string[]; gid?: string; fv?: string };

const b64url = (b: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]!);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

function envelopeJson(e: E2eeEnvelope): WebhookEnvelopeJson {
  return {
    __e2ee: 1,
    alg: e.alg,
    scope: e.scope,
    epoch: e.epoch,
    wkm: e.wkm,
    wk: b64url(e.wk),
    iv: b64url(e.iv),
    ct: b64url(e.ct),
    kc: b64url(e.kc),
    ...(e.files ? { files: [...e.files] } : {}),
    ...(e.gid !== undefined ? { gid: e.gid } : {}),
    ...(e.fv !== undefined ? { fv: e.fv } : {}),
  };
}

/** Whether a serialized payload may hold something to rewrite (an envelope or a blind index). */
export const mayHoldE2ee = (json: string): boolean => json.includes('"__e2ee"') || json.includes('"_bi_');

/** The payload with every envelope replaced by its `EncryptedField` and every `_bi_*` key dropped. */
export function e2eeWebhookPayload(payload: unknown, mode: E2eeWebhookMode = "metadata", depth = 0): unknown {
  if (typeof payload !== "object" || payload === null || payload instanceof Uint8Array || depth > 64) return payload;
  if (isE2eeEnvelope(payload)) {
    const e = payload as E2eeEnvelope;
    return { encrypted: true, scope: e.scope, epoch: e.epoch, wkm: e.wkm, ...(mode === "envelope" ? { envelope: envelopeJson(e) } : {}) } satisfies EncryptedField;
  }
  if (Array.isArray(payload)) return payload.map((x) => e2eeWebhookPayload(x, mode, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (k.startsWith("_bi_")) continue;
    out[k] = e2eeWebhookPayload(v, mode, depth + 1);
  }
  return out;
}
