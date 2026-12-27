// The hash that a stored mutation is recorded under when its token does not say whose it is (`PendingMutationRecord`,
// `tokenHash`). Of no use elsewhere: it is not the token's plain SHA-256.
import { sha256 } from "./sha256.ts";

/** (In JavaScript, not `crypto.subtle`: that one answers later, and an app may end before it does.) */
export function hashToken(token: string): string {
  // Two bytes for each UTF-16 unit: needs no `TextEncoder`, and no two tokens are the same bytes.
  const text = `ember pending mutation\n${token}`;
  const bytes = new Uint8Array(text.length * 2);
  for (let i = 0; i < text.length; i++) {
    bytes[i * 2] = text.charCodeAt(i) >> 8;
    bytes[i * 2 + 1] = text.charCodeAt(i);
  }
  return Array.from(sha256(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}
