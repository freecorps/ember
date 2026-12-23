// The pinned vectors of the `et1_` format (docs/design/routing.md §2.2), checked in Node and Bun (tokens.test.ts, against a
// second implementation too) and in workerd (packages/runtime/test/tokens.test.ts). They never change: a token handed out lives
// as long as its row says.
import { mintToken, tokenHash, tokenKeys, verifyToken, type TokenKeys, type TokenMintOptions } from "../src/tokens.ts";

export interface TokenVector {
  secret: string;
  gen: number;
  shard: string;
  component: string;
  now: number;
  nonce: Uint8Array;
  options: TokenMintOptions;
  token: string;
  hash: string;
  expiresAt: number | null;
}

const SECRET = "vector-secret-0123456789abcdefghij";
const NONCE = Uint8Array.from({ length: 16 }, (_, i) => i);

export const TOKEN_VECTORS: readonly TokenVector[] = [
  { secret: SECRET, gen: 0, shard: "org:01HF7YAT00ABCDEFGHJKMNPQRS", component: "", now: 1_700_000_000_000, nonce: NONCE, options: { purpose: "invite", ttlMs: 60_000 }, token: "et1_AABlU_E8AAECAwQFBgcICQoLDA0ODzrm7zzlIlDRSuF5pgvgOyVdFq5nAvDYwjCJ0srmIl6Gb82UDYezj0yF5jzVE6EuaA", hash: "5eojBM4MEiaGnhdBlUtUC-GmaQSzkORmlGgBx5-5wIQ", expiresAt: 1_700_000_060_000 },
  { secret: SECRET, gen: 258, shard: "user:01HF7YAT00ABCDEFGHJKMNPQRS", component: "email/links", now: 1_700_000_000_001, nonce: NONCE, options: { purpose: "ação", ttlMs: "never", bind: "" }, token: "et1_AQL_____AAECAwQFBgcICQoLDA0ODzrn9T3nalrQM-8IyBP1XyUsFa9gA_PZzTKI1Mn4I12HnanjOHWw4dkro3NYmIPc7YEQoiK2soZVP8HyG1n4GdFwWnLHChBX4IQtn-1__Es8", hash: "N7eP5ubzm5_3E3Mtpfsu6lEiaQgDNjEHRezM-n5uUkM", expiresAt: null },
  { secret: "ş".repeat(70), gen: 65_535, shard: `t:${"é😀".repeat(20)}`, component: "", now: 1_700_000_000_001, nonce: NONCE.map((b) => 255 - b), options: { purpose: "p", ttlMs: 1, bind: "cookie" }, token: "et1___9lU_EB__79_Pv6-fj39vX08_Lx8HfaPwBKKMqCBp9fmj4ANMMamNpFq2eLhN1bxMbiumSY93Y7Z73_Xhs_3TX75g2NQwT2zQlu4b3mn1153AskRF1aClud9SEPn9HzkSnvaDZ8ushWOSu3LKGVScO4JBeTyjxCZNy-V_LebBVoPRwg9b_hidwuWAo9qPYdl2FNOiq5ZNWTu3T9QVua5-TzQfyyWA", hash: "yZFuSqCtI5EoGTXXEzGlfLbyakoAqnosh22WUNKlvwg", expiresAt: 1_700_000_001_000 },
];

export const keysOf = (x: Pick<TokenVector, "gen" | "secret">): TokenKeys => tokenKeys([[x.gen, x.secret]]);

/** What each vector gives here; equal to `TOKEN_VECTORS`' own values everywhere. */
export const runTokenVectors = () =>
  TOKEN_VECTORS.map((x) => {
    const minted = mintToken(keysOf(x), x, x.options);
    const read = verifyToken(keysOf(x), { component: x.component, now: x.now, isShard: () => true }, x.token, { ...x.options, kind: x.shard.split(":")[0]! });
    return { ...minted, read, hashed: tokenHash(x.token) };
  });
export const expectedTokenVectors = () => TOKEN_VECTORS.map(({ token, hash, expiresAt, shard }) => ({ token, hash, expiresAt, read: { ok: true, shard, hash, expiresAt }, hashed: hash }));
