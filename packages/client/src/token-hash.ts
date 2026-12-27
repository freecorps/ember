// The hash that a stored mutation is recorded under when its token does not say whose it is (`PendingMutationRecord`,
// `tokenHash`). Of no use elsewhere: it is not the token's plain SHA-256.

export async function hashToken(token: string): Promise<string> {
  const bytes = new TextEncoder().encode(`ember pending mutation\n${token}`);
  const subtle = (globalThis as { crypto?: Crypto }).crypto?.subtle;
  // (No `subtle` in React Native, nor on a page over plain http: the one in JavaScript, a chunk of its own.)
  const hash = subtle ? new Uint8Array(await subtle.digest("SHA-256", bytes)) : (await import("./sha256.ts")).sha256(bytes);
  return Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
}
