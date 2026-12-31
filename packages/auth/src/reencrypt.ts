/**
 * What Better Auth encrypted with an older auth secret, encrypted again with the newest one (#299).
 *
 * Better Auth decrypts a value with the generation it was written under, and writes it again only when the app changes
 * it. So each `ember keys rotate --auth-secret` left one more `EMBER_AUTH_SECRET_R<n>` that had to stay bound. Here the
 * Auth object moves these values (`encryptedFields`) to the newest generation, a few on each turn of its alarm.
 *
 * - **Nothing but the rows says how far it is.** Each boot counts from the first row, so an object stopped anywhere, an
 *   object that ran another version meanwhile (a rollback, whose rows are under that version's newest generation), or a
 *   restored one finds what is left. The object is the only writer of its rows and writes under the newest generation:
 *   a count that ended holds until the next boot.
 * - **A generation is `SETTLE_MS` old before anything moves to it.** Secrets belong to a Worker's version, so one rolled
 *   back to before the rotation has no `R<n>`, and could not read what was moved: nobody would pass two-factor there.
 * - **A turn is bounded** (`LOOK` rows read, `MOVE` values encrypted) and other calls run between two of them. Decrypting
 *   is asynchronous, so a write applies only to the value it was made from: what the app wrote meanwhile stays.
 * - **What no bound secret decrypts is left as it is**, and counted.
 */
import type { BetterAuthOptions } from "better-auth";
import { tableSpecs, type SqlLike } from "./ddl.ts";
import { needsRewrap, unwrap, wrap, type SecretConfig } from "./refresh/keys.ts";

/** How long a generation is bound before values move to it: as long as a rollback past its rotation loses nothing. */
export const SETTLE_MS = 7 * 86_400_000;
/** Rows a turn reads at most. */
export const LOOK = 2_000;
/** Values a turn encrypts at most. */
export const MOVE = 50;
/** `_ember_auth_meta` key: `{ gen, at }`, the newest generation the object last booted with, and since when. */
export const GENERATION_META = "secret_generation";

/** `AuthKeyStatus.encrypted`: what is encrypted under another generation than the newest. No value is in it. */
export type EncryptedStatus = {
  /** The newest generation this object has, which it encrypts under. */
  newest: number;
  /** How many values are under each other generation (one above `newest`: this version of the Worker lacks its secret). */
  under: Record<string, number>;
  /** `counting`: `under` is not whole yet. `waiting`: until `movesAt`. `done`: what `under` still has, no bound secret decrypts. */
  state: "counting" | "waiting" | "moving" | "done";
  movesAt?: number;
};

type Field = { table: string; column: string };
type Versioned = Exclude<SecretConfig, string>;

const qi = (s: string) => `"${s.replaceAll('"', '""')}"`;

/**
 * The columns that hold what Better Auth's `symmetricEncrypt` wrote with the auth secret, for longer than minutes: the
 * two-factor plugin's TOTP secrets and backup codes, `account`'s tokens under `encryptOAuthTokens`, and the client
 * secrets of `@better-auth/oauth-provider` where it encrypts them. Not here: `jwks` (`rewrapKeys` has the key that signs,
 * and nothing decrypts a retired one), and what expires by itself (one-time codes and the state of a sign-in in
 * `verification`, a refresh token's replay).
 */
export function encryptedFields(options: BetterAuthOptions): Field[] {
  const specs = tableSpecs(options);
  const field = (key: string, name: string): Field[] => {
    const t = specs.find((x) => x.key === key);
    const column = t?.columns.find((c) => c.field === name)?.name;
    return t && column !== undefined ? [{ table: t.name, column }] : [];
  };
  const pluginOptions = <T>(id: string) => (options.plugins ?? []).find((p) => p.id === id) as { options?: T } | undefined;
  const out: Field[] = [];
  const twoFactor = pluginOptions<{ backupCodeOptions?: { storeBackupCodes?: unknown } }>("two-factor");
  if (twoFactor) {
    out.push(...field("twoFactor", "secret"));
    // As the plugin reads it: encrypted unless the key is there with another value.
    const codes = { storeBackupCodes: "encrypted" as unknown, ...twoFactor.options?.backupCodeOptions };
    if (codes.storeBackupCodes === "encrypted") out.push(...field("twoFactor", "backupCodes"));
  }
  if (options.account?.encryptOAuthTokens) out.push(...field("account", "accessToken"), ...field("account", "refreshToken"));
  const provider = pluginOptions<{ storeClientSecret?: unknown; disableJwtPlugin?: boolean }>("oauth-provider");
  if (provider && (provider.options?.storeClientSecret ?? (provider.options?.disableJwtPlugin ? "encrypted" : "hashed")) === "encrypted") {
    out.push(...field("oauthClient", "clientSecret"));
  }
  return out;
}

/**
 * The generation a stored value names, as far as SQL can tell without its key: `$ba$<n>$…`, or 0 for bare hex as long as
 * the shortest ciphertext (24 bytes of nonce, 16 of tag). Null for anything else, as a token stored before
 * `encryptOAuthTokens` was on, which Better Auth reads as it is.
 */
const generationSql = (c: string) =>
  `CASE WHEN ${c} GLOB '$ba$[0-9]*$*' THEN substr(${c}, 5, 12) WHEN length(${c}) >= 80 AND length(${c}) % 2 = 0 AND ${c} NOT GLOB '*[^0-9a-fA-F]*' THEN '0' END`;

export class Reencryption {
  readonly #sql: SqlLike;
  readonly #transaction: (fn: () => void) => void;
  readonly #c: Versioned;
  readonly #fields: Field[];
  readonly #movesAt: number;
  #state: EncryptedStatus["state"] = "counting";
  /** The walk: the field it is at, and the last row it has done there. */
  #field = 0;
  #after = Number.MIN_SAFE_INTEGER;
  /** What the count found; while values move, less those that did. */
  #under = new Map<number, number>();
  /** What the walk that moves leaves. */
  #left = new Map<number, number>();

  constructor(o: { sql: SqlLike; transaction: (fn: () => void) => void; options: BetterAuthOptions; c: Versioned; now: number }) {
    this.#sql = o.sql;
    this.#transaction = o.transaction;
    this.#c = o.c;
    this.#fields = encryptedFields(o.options);
    this.#movesAt = (this.#fields.length ? this.#since(o.now) : o.now) + SETTLE_MS;
  }

  /** When this object first booted with the generation that is its newest now. */
  #since(now: number): number {
    const gen = this.#c.currentVersion;
    const row = this.#sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = ?`, GENERATION_META).toArray()[0];
    try {
      const v = JSON.parse(String(row?.value)) as { gen?: unknown; at?: unknown } | null;
      if (v?.gen === gen && typeof v.at === "number") return v.at;
    } catch {
      // No row yet, or one that cannot be read: from now on.
    }
    this.#sql.exec(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES (?, ?)`, GENERATION_META, JSON.stringify({ gen, at: now }));
    return now;
  }

  /** When the next turn is due; null once nothing is left to do. */
  next(now: number): number | null {
    if (this.#state === "done") return null;
    return this.#state === "waiting" ? Math.max(this.#movesAt, now) : now;
  }

  status(): EncryptedStatus {
    const under = Object.fromEntries([...this.#under].filter(([, n]) => n > 0).sort(([a], [b]) => a - b));
    return { newest: this.#c.currentVersion, under, state: this.#state, ...(this.#state === "waiting" ? { movesAt: this.#movesAt } : {}) };
  }

  /** One turn that counts: the boot runs the first, which is all of it for a small app. */
  count(): void {
    for (let room = LOOK; this.#state === "counting" && room > 0; ) {
      const f = this.#fields[this.#field];
      if (!f) {
        this.#state = [...this.#under.keys()].some((g) => g < this.#c.currentVersion) ? "waiting" : "done";
        this.#field = 0;
        break;
      }
      const rows = this.#rows(f, room);
      for (const { gen } of rows) if (gen !== null && gen !== this.#c.currentVersion) add(this.#under, gen, 1);
      this.#passed(rows.at(-1)?.row, rows.length < room);
      room -= rows.length;
    }
  }

  /** One turn. A turn that throws changed nothing, and runs again. */
  async turn(now: number): Promise<void> {
    if (this.#state === "counting") return this.count();
    if (this.#state === "waiting" && now >= this.#movesAt) this.#state = "moving";
    if (this.#state === "moving") await this.#move();
  }

  async #move(): Promise<void> {
    const f = this.#fields[this.#field];
    if (!f) {
      this.#under = this.#left;
      this.#state = "done";
      return;
    }
    const { currentVersion } = this.#c;
    const [table, column] = [qi(f.table), qi(f.column)];
    const rows = this.#rows(f, LOOK);
    const moved: Array<{ row: number; gen: number; from: string; to: string }> = [];
    const left: number[] = [];
    let last: number | undefined;
    let tried = 0;
    let whole = rows.length < LOOK;
    for (const { row, gen } of rows) {
      if (gen !== null && gen > currentVersion) left.push(gen);
      else if (gen !== null && gen < currentVersion) {
        if (tried === MOVE) {
          whole = false;
          break;
        }
        tried++;
        const from = this.#sql.exec(`SELECT ${column} AS v FROM ${table} WHERE rowid = ?`, row).toArray()[0]?.v;
        // Gone, or written by the app since: that is under the newest generation.
        if (typeof from === "string" && needsRewrap(from, this.#c)) {
          const plain = await unwrap(this.#c, from).catch(() => null);
          if (plain === null) left.push(gen);
          else moved.push({ row, gen, from, to: await wrap(this.#c, plain) });
        }
      }
      last = row;
    }
    if (moved.length) {
      this.#transaction(() => {
        for (const m of moved) this.#sql.exec(`UPDATE ${table} SET ${column} = ? WHERE rowid = ? AND ${column} = ?`, m.to, m.row, m.from);
      });
    }
    for (const m of moved) add(this.#under, m.gen, -1);
    for (const g of left) add(this.#left, g, 1);
    this.#passed(last, whole);
  }

  /** The next rows of `f`, and the generation the value of each names. */
  #rows(f: Field, limit: number): Array<{ row: number; gen: number | null }> {
    const c = qi(f.column);
    return this.#sql
      .exec(`SELECT rowid AS r, ${generationSql(c)} AS g FROM ${qi(f.table)} WHERE rowid > ? ORDER BY rowid LIMIT ?`, this.#after, limit)
      .toArray()
      .map((x) => ({ row: Number(x.r), gen: typeof x.g === "string" ? Number.parseInt(x.g, 10) : null }));
  }

  #passed(last: number | undefined, whole: boolean): void {
    if (whole) {
      this.#field++;
      this.#after = Number.MIN_SAFE_INTEGER;
    } else if (last !== undefined) this.#after = last;
  }
}

const add = (m: Map<number, number>, gen: number, n: number) => void m.set(gen, (m.get(gen) ?? 0) + n);
