// R8's synthetic users (docs/spikes/remote/auth-shards-r8.md), derived and never stored: one module for the
// orchestrator (scripts/auth-r8.ts, Bun), the bench shim (auth-r8/shim.ts, bundled into the app's Worker) and the load
// generator (auth-r8/loadgen.ts, bundled), so the three can never disagree. WebCrypto only.
//
// User `i` of run `run` (class `here`, the seeded population): email `bench-<run>-<i>@example.com`. Its ids (user,
// account, session) and its session token are 32 alphanumerics from HMAC-SHA256(seedKey, "<p>:<i>") at N = 1 (B1's
// derivation, auth-b1.md "Users"). At N > 1 they are tagged as Ember's placement tags a user's rows (§2.2 of
// docs/design/auth-sharding.md): `tag(v)` + 29 of those alphanumerics, `v = place(K_place, "email:" + email)`, so the
// user is homed on its email's directory shard `D = v mod N` exactly as a sign-up there would home it. `tag`, `place`
// and `keepHighBits` are the package's own (`packages/auth/src/routing.ts`, which imports nothing).
//
// Class `elsewhere` (the c4a-11 timing pairs, D-83): email `bench-<run>-x<i>@example.com`, homed on H = (D + 1) mod N
// with the bucket `keepHighBits(v, H, N)`, as an OAuth user created off its email's shard is (D-c3). Its directory
// entry on D names H. Class `unknown`: email `bench-<run>-z<i>@example.com`, never created.
import { importPlaceKey, keepHighBits, place, tag, type PlaceKey } from "../../../../packages/auth/src/routing.ts";

const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const enc = new TextEncoder();

export type UserClass = "here" | "elsewhere" | "unknown";

/** N and K_place as the deployment has them (N = 1: no key, no tags). */
export interface Layout {
  n: number;
  placeKey?: PlaceKey;
}

export async function layoutOf(n: number, placeKeyHex?: string): Promise<Layout> {
  if (n === 1) return { n };
  if (!placeKeyHex) throw new Error("derive: N > 1 needs the placement key");
  return { n, placeKey: await importPlaceKey(placeKeyHex) };
}

const hmacKeys = new Map<string, Promise<CryptoKey>>();
export const hmacKey = (secret: string): Promise<CryptoKey> => {
  let k = hmacKeys.get(secret);
  if (!k) hmacKeys.set(secret, (k = crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])));
  return k;
};

/**
 * `len` alphanumerics from HMAC-SHA256(key, label), then HMAC(key, label#1), …, bytes below 248 only (4 × 62), so
 * every character is uniform over 62 (B1's `derive`, with a length).
 */
export async function alnum(seedKey: string, label: string, len = 32): Promise<string> {
  const key = await hmacKey(seedKey);
  let s = "";
  for (let c = 0; s.length < len; c++) {
    const b = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(c ? `${label}#${c}` : label)));
    for (const x of b) {
      if (x >= 248) continue;
      s += ALPHA[x % 62];
      if (s.length === len) break;
    }
  }
  return s;
}

const PREFIX: Record<UserClass, string> = { here: "", elsewhere: "x", unknown: "z" };
export const emailOf = (run: string, i: number, cls: UserClass = "here"): string => `bench-${run}-${PREFIX[cls]}${i}@example.com`;

/** The bucket and home shard of user `i` of `cls` (N = 1: no bucket, shard 0). `unknown` users: their email's D. */
export async function homeOf(layout: Layout, run: string, i: number, cls: UserClass = "here"): Promise<{ bucket: number | null; home: number; dir: number }> {
  if (layout.n === 1) return { bucket: null, home: 0, dir: 0 };
  const v = await place(layout.placeKey!, "email:" + emailOf(run, i, cls));
  const dir = v % layout.n;
  if (cls !== "elsewhere") return { bucket: v, home: dir, dir };
  const home = (dir + 1) % layout.n;
  return { bucket: keepHighBits(v, home, layout.n), home, dir };
}

export interface Creds {
  email: string;
  uid: string;
  aid: string;
  sid: string;
  token: string;
  home: number;
  dir: number;
}

/** User `i`'s ids and session token (`u`, `a`, `s`, `t` labels; `elsewhere` users under `x…` labels). */
export async function credsOf(seedKey: string, layout: Layout, run: string, i: number, cls: UserClass = "here"): Promise<Creds> {
  const { bucket, home, dir } = await homeOf(layout, run, i, cls);
  const p = cls === "here" ? "" : PREFIX[cls];
  const id = async (label: string) => (bucket === null ? alnum(seedKey, `${label}:${p}${i}`) : tag(bucket) + (await alnum(seedKey, `${label}:${p}${i}`, 29)));
  const [uid, aid, sid, token] = await Promise.all(["u", "a", "s", "t"].map(id));
  return { email: emailOf(run, i, cls), uid: uid!, aid: aid!, sid: sid!, token: token!, home, dir };
}

/** One derived value of user `i` (label `u`, `a`, `s` or `t`), with its home: what an agent needs per request. */
export async function valueOf(seedKey: string, layout: Layout, run: string, i: number, label: "u" | "a" | "s" | "t", cls: UserClass = "here"): Promise<{ value: string; home: number }> {
  const { bucket, home } = await homeOf(layout, run, i, cls);
  const p = cls === "here" ? "" : PREFIX[cls];
  const value = bucket === null ? await alnum(seedKey, `${label}:${p}${i}`) : tag(bucket) + (await alnum(seedKey, `${label}:${p}${i}`, 29));
  return { value, home };
}

/** The directory shard of any email at N (a sign-up's home: D-c3). */
export async function dirOf(layout: Layout, email: string): Promise<number> {
  return layout.n === 1 ? 0 : (await place(layout.placeKey!, "email:" + email.toLowerCase())) % layout.n;
}

/** The shard a tagged value names at N (legacy or untagged: 0), as `shardOf` in routing.ts. */
export const shardOfValue = (layout: Layout, value: string): number => {
  if (layout.n === 1 || value.length !== 33 || value[0] !== "e") return 0;
  const v = parseInt(value.slice(1, 4), 36);
  return Number.isInteger(v) ? v % layout.n : 0;
};

/** SHA-256 hex of a string (evidence digests: counts and digests only, never user data). */
export async function sha256(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}
