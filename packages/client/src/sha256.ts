// SHA-256 (FIPS 180-4), at once: `crypto.subtle` answers later, and is not everywhere (token-hash.ts).

const frac = (x: number): number => ((x - Math.floor(x)) * 2 ** 32) | 0;
const K: number[] = [];
const H: number[] = [];
for (let n = 2; K.length < 64; n++) {
  let prime = true;
  for (let d = 2; d * d <= n; d++) if (n % d === 0) prime = false;
  if (!prime) continue;
  if (H.length < 8) H.push(frac(Math.sqrt(n)));
  K.push(frac(Math.cbrt(n)));
}

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

export function sha256(data: Uint8Array): Uint8Array {
  const size = (((data.length + 8) >> 6) + 1) << 6;
  const bytes = new Uint8Array(size);
  bytes.set(data);
  bytes[data.length] = 0x80;
  const view = new DataView(bytes.buffer);
  view.setUint32(size - 8, Math.floor(data.length / 2 ** 29));
  view.setUint32(size - 4, data.length << 3);
  const h = [...H];
  const w = new Int32Array(64);
  for (let at = 0; at < size; at += 64) {
    for (let i = 0; i < 64; i++) {
      if (i < 16) {
        w[i] = view.getInt32(at + i * 4);
        continue;
      }
      const a = w[i - 15]!;
      const b = w[i - 2]!;
      w[i] = w[i - 16]! + (rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3)) + w[i - 7]! + (rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10));
    }
    const s = [...h];
    for (let i = 0; i < 64; i++) {
      const [a, b, c, d, e, f, g, last] = s as [number, number, number, number, number, number, number, number];
      const t = (last + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) | 0;
      const u = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      s.pop();
      s.unshift((t + u) | 0);
      s[4] = (d + t) | 0;
    }
    for (let i = 0; i < 8; i++) h[i] = (h[i]! + s[i]!) | 0;
  }
  const out = new Uint8Array(32);
  const to = new DataView(out.buffer);
  h.forEach((x, i) => to.setInt32(i * 4, x));
  return out;
}
