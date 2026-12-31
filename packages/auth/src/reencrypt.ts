/**
 * What Better Auth encrypted with an older auth secret, encrypted again with the newest one (#299).
 *
 * Better Auth decrypts a value with the generation it was written under, and writes it again only when the app changes
 * it. So each `ember keys rotate --auth-secret` left one more `EMBER_AUTH_SECRET_R<n>` that had to stay bound. Here the
 * Auth object moves these values (`encryptedFields`) to the newest generation, a few on each turn of its alarm.
 *
 * - **Nothing but the rows says how far it is.** A look counts from the first row, so an object stopped anywhere finds what
 *   is left. What a whole look found is kept (`Look`), and a boot looks again only after a day, or when a bound secret or
 *   the columns are others: most alarms of an object in use start a new instance (#1011). The kept one is
 *   as old as the rows after a restore, and a rollback to other secrets makes it void.
 * - **Within that day it can miss a value.** Better Auth writes under the newest generation, but for one case: a token
 *   refresh whose provider gives no new refresh token writes back the ciphertext that it read before it asked. A row that
 *   moved meanwhile is then under the old generation again, until the next look finds it. So nobody deletes a generation by
 *   a look from before the rotation (`ember keys rotate --prune-old-generations` waits for the one after it).
 * - **A generation is `SETTLE_MS` old before anything moves to it.** Secrets belong to a Worker's version, so one rolled
 *   back to before the rotation has no `R<n>`, and could not read what was moved: nobody would pass two-factor there.
 * - **A turn is bounded** (`LOOK` rows read, `MOVE` values encrypted) and other calls run between two of them. Decrypting
 *   is asynchronous, so a write applies only to the value it was made from: what the app wrote meanwhile stays.
 * - **What no bound secret decrypts is left as it is**, and counted. A look tries the values of each generation until one
 *   opens, so its status says which generations are of no use to anything left (`unreadable`). Only those may be deleted.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { BetterAuthOptions } from "better-auth";
import { tableSpecs, type SqlLike } from "./ddl.ts";
import { needsRewrap, unwrap, wrap, type SecretConfig } from "./refresh/keys.ts";

/** How long a generation is bound before values move to it: as long as a rollback past its rotation loses nothing. */
export const SETTLE_MS = 7 * 86_400_000;
/** Rows a turn reads at most. */
export const LOOK = 2_000;
/** Values a turn decrypts at most, and encrypts. */
export const MOVE = 50;
/** How long a boot takes the last whole look at its word. It is also how long a write of an older package can go unseen. */
export const LOOK_AGAIN_MS = 86_400_000;
/** `_ember_auth_meta` key: `Mark`. Deleted by a boot with only `EMBER_AUTH_SECRET` (`forgetGeneration`). */
export const GENERATION_META = "secret_generation";

/** The newest generation the object last booted with, since when, and what the last whole look found. */
type Mark = { gen: number; at: number; look?: Look };
/** `of`: the secrets and columns it was made with (`madeWith`). */
type Look = { at: number; of: string; under: Record<string, number>; unreadable: number[] };

/** `AuthKeyStatus.encrypted`: what is encrypted under another generation than the newest. No value is in it. */
export type EncryptedStatus = {
  /** The newest generation this object has, which it encrypts under. */
  newest: number;
  /** How many values are under each other generation (one above `newest`: this version of the Worker lacks its secret). */
  under: Record<string, number>;
  /** `counting`: `under` is not whole yet. `waiting`: until `movesAt`. `done`: what `under` still has, no bound secret decrypts. */
  state: "counting" | "waiting" | "moving" | "done";
  /** The generations in `under` of which no value can be decrypted, each one tried. Any other one is needed. Not while `counting`. */
  unreadable?: number[];
  /** When the count ended: a boot takes it over for a day. Not while `counting`. */
  countedAt?: number;
  movesAt?: number;
  /**
   * `account.storeAccountCookie` with encrypted tokens: the browsers have ciphertexts too, and Better Auth sets that cookie
   * again with the same ones as long as the session is used. Nothing here can say when an older generation is out of them.
   */
  inCookies?: true;
};

/** `bare`: what has no `$ba$` can be of generation 0, too. */
type Field = { table: string; column: string; bare: boolean };
type Versioned = Exclude<SecretConfig, string>;

type Row = { row: number; gen: number | null };

const qi = (s: string) => `"${s.replaceAll('"', '""')}"`;

/**
 * The columns that hold what Better Auth's `symmetricEncrypt` wrote with the auth secret, for longer than minutes: the
 * two-factor plugin's TOTP secrets and backup codes, `account`'s tokens under `encryptOAuthTokens`, and the client
 * secrets of `@better-auth/oauth-provider` where it encrypts them. Not here: `jwks` (`rewrapKeys` has the key that signs,
 * and nothing decrypts a retired one), and what expires by itself (one-time codes and the state of a sign-in in
 * `verification`, a refresh token's replay).
 *
 * `account`'s tokens are always looked at: a plugin's `init` can turn the option on, which nobody knows at boot. Without the
 * option in the config only what says `$ba$` counts there. (What does not is of generation 0, which is never deleted.)
 */
export function encryptedFields(options: BetterAuthOptions): Field[] {
  const specs = tableSpecs(options);
  const field = (key: string, name: string, bare = true): Field[] => {
    const t = specs.find((x) => x.key === key);
    const column = t?.columns.find((c) => c.field === name)?.name;
    return t && column !== undefined ? [{ table: t.name, column, bare }] : [];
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
  const bare = !!options.account?.encryptOAuthTokens;
  out.push(...field("account", "accessToken", bare), ...field("account", "refreshToken", bare));
  const provider = pluginOptions<{ storeClientSecret?: unknown; disableJwtPlugin?: boolean }>("oauth-provider");
  if (provider && (provider.options?.storeClientSecret ?? (provider.options?.disableJwtPlugin ? "encrypted" : "hashed")) === "encrypted") {
    out.push(...field("oauthClient", "clientSecret"));
  }
  return out;
}

/**
 * The generation a stored value names, as far as SQL can tell without its key: `$ba$<n>$…`, or 0 for bare hex as long as
 * the shortest ciphertext (24 bytes of nonce, 16 of tag). Null for anything else, as a token stored before
 * `encryptOAuthTokens` was on, which Better Auth reads as it is. By its first 80 characters alone: a token can be some KB,
 * and nothing else runs in the object meanwhile.
 */
const generationSql = (c: string, bare: boolean) => {
  const head = `substr(${c}, 1, 80)`;
  return `CASE WHEN ${head} GLOB '$ba$[0-9]*$*' THEN substr(${c}, 5, 12)${bare ? ` WHEN length(${head}) = 80 AND ${head} NOT GLOB '*[^0-9a-fA-F]*' THEN '0'` : ""} END`;
};

/**
 * What a kept look has to be of: the columns, and the bound secrets by number and value, since one can be overwritten and
 * bound again. The values go in as one SHA-256 of them all together, which goes nowhere but into the object's own storage.
 * Whoever reads it there gets no way to try a weak secret by itself: they would have to have every other one, and each
 * `R<n>` is 32 random bytes. The ciphertexts beside it are easier to try, one secret at a time.
 */
function madeWith(c: Versioned, fields: Field[]): string {
  const bound = [...(c.legacySecret === undefined ? [] : [[0, c.legacySecret] as const]), ...c.keys].sort(([a], [b]) => a - b);
  const print = bytesToHex(sha256(utf8ToBytes(`ember auth re-encryption look:${JSON.stringify(bound)}`)));
  return JSON.stringify([bound.map(([gen]) => gen), print, fields.map((f) => [f.table, f.column, f.bare])]);
}

/** At a boot with one secret: the week begins again with the next rotation, also after a rollback past the first one. */
export const forgetGeneration = (sql: SqlLike): void => void sql.exec(`DELETE FROM "_ember_auth_meta" WHERE "key" = ?`, GENERATION_META);

export class Reencryption {
  readonly #sql: SqlLike;
  readonly #transaction: (fn: () => void) => void;
  readonly #c: Versioned;
  readonly #fields: Field[];
  readonly #inCookies: boolean;
  readonly #of: string;
  readonly #mark: Mark;
  #state: EncryptedStatus["state"] = "counting";
  /** The walk: the field it is at, and the last row it has done there. */
  #field = 0;
  #after = Number.MIN_SAFE_INTEGER;
  /** The rows read that no turn has come to, and whether they are the field's last. */
  #ahead: Row[] = [];
  #isLast = false;
  /** What the count found; while values move, less those that did. */
  #under = new Map<number, number>();
  /** The generations in it of which a value could be decrypted. */
  #readable = new Set<number>();
  /** What the walk that moves leaves. */
  #left = new Map<number, number>();

  constructor(o: { sql: SqlLike; transaction: (fn: () => void) => void; options: BetterAuthOptions; c: Versioned; now: number }) {
    this.#sql = o.sql;
    this.#transaction = o.transaction;
    this.#c = o.c;
    this.#fields = encryptedFields(o.options);
    this.#inCookies = !!(o.options.account?.storeAccountCookie && o.options.account.encryptOAuthTokens);
    this.#of = madeWith(o.c, this.#fields);
    this.#mark = this.#lastMark() ?? this.#write({ gen: o.c.currentVersion, at: o.now });
    const { look } = this.#mark;
    if (look?.of !== this.#of || look.at > o.now || o.now - look.at >= LOOK_AGAIN_MS) return;
    for (const [gen, n] of Object.entries(look.under)) this.#under.set(Number(gen), n);
    for (const gen of this.#under.keys()) if (!look.unreadable.includes(gen)) this.#readable.add(gen);
    this.#state = this.#toMove();
  }

  /** What the last boot wrote, if its newest generation is this one's: then the week goes on. */
  #lastMark(): Mark | null {
    const row = this.#sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = ?`, GENERATION_META).toArray()[0];
    try {
      const v = JSON.parse(String(row?.value)) as Mark | null;
      if (v?.gen === this.#c.currentVersion && typeof v.at === "number") return v;
    } catch {
      // No row yet, or one that cannot be read: from now on.
    }
    return null;
  }
  #write(mark: Mark): Mark {
    this.#sql.exec(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES (?, ?)`, GENERATION_META, JSON.stringify(mark));
    return mark;
  }
  /** A look at every row has ended. */
  #looked(now: number): void {
    this.#state = this.#toMove();
    this.#field = 0;
    this.#mark.look = { at: now, of: this.#of, under: this.status().under, unreadable: this.#unreadable() };
    this.#write(this.#mark);
  }
  #toMove = () => (this.#readable.size ? "waiting" : "done");
  #unreadable = () => [...this.#under].filter(([g, n]) => n > 0 && !this.#readable.has(g)).map(([g]) => g).sort((a, b) => a - b);
  get #movesAt(): number {
    return this.#mark.at + SETTLE_MS;
  }

  /** When the next turn is due; null once nothing is left to do. */
  next(now: number): number | null {
    if (this.#state === "done") return null;
    return this.#state === "waiting" ? Math.max(this.#movesAt, now) : now;
  }

  status(): EncryptedStatus {
    const under = Object.fromEntries([...this.#under].filter(([, n]) => n > 0).sort(([a], [b]) => a - b));
    const unreadable = this.#state === "counting" ? [] : this.#unreadable();
    return {
      newest: this.#c.currentVersion,
      under,
      state: this.#state,
      ...(unreadable.length ? { unreadable } : {}),
      ...(this.#state === "waiting" ? { movesAt: this.#movesAt } : {}),
      ...(this.#state !== "counting" && this.#mark.look ? { countedAt: this.#mark.look.at } : {}),
      ...(this.#inCookies ? { inCookies: true } : {}),
    };
  }

  /** One turn that counts, if the kept look will not do: the boot runs the first, which is all of it for a small app. */
  async count(now: number): Promise<void> {
    for (let room = LOOK, tries = MOVE; this.#state === "counting" && room > 0; ) {
      const f = this.#fields[this.#field];
      if (!f) return this.#looked(now);
      if (!this.#ahead.length) room -= this.#read(f, room);
      let done = 0;
      for (const { row, gen } of this.#ahead) {
        if (gen !== null && gen < this.#c.currentVersion && !this.#readable.has(gen)) {
          if (!tries--) return this.#passed(done);
          const from = this.#value(f, row);
          if (from !== null && (await this.#open(from)) !== null) this.#readable.add(gen);
        }
        if (gen !== null && gen !== this.#c.currentVersion) add(this.#under, gen, 1);
        done++;
      }
      this.#passed(done);
    }
  }

  /** One turn. A turn that throws changed nothing, and runs again. */
  async turn(now: number): Promise<void> {
    if (this.#state === "counting") return this.count(now);
    if (this.#state === "waiting" && now >= this.#movesAt) this.#state = "moving";
    if (this.#state === "moving") await this.#move(now);
  }

  async #move(now: number): Promise<void> {
    const f = this.#fields[this.#field];
    if (!f) {
      this.#under = this.#left;
      this.#readable.clear();
      return this.#looked(now);
    }
    const { currentVersion } = this.#c;
    const [table, column] = [qi(f.table), qi(f.column)];
    if (!this.#ahead.length) this.#read(f, LOOK);
    const moved: Array<{ row: number; gen: number; from: string; to: string }> = [];
    const left: number[] = [];
    let tried = 0;
    let done = 0;
    for (const { row, gen } of this.#ahead) {
      if (gen !== null && gen > currentVersion) left.push(gen);
      else if (gen !== null && gen < currentVersion) {
        if (tried === MOVE) break;
        tried++;
        const from = this.#value(f, row);
        if (from !== null) {
          const plain = await this.#open(from);
          if (plain === null) left.push(gen);
          else moved.push({ row, gen, from, to: await wrap(this.#c, plain) });
        }
      }
      done++;
    }
    if (moved.length) {
      this.#transaction(() => {
        for (const m of moved) this.#sql.exec(`UPDATE ${table} SET ${column} = ? WHERE rowid = ? AND ${column} = ?`, m.to, m.row, m.from);
      });
    }
    for (const m of moved) add(this.#under, m.gen, -1);
    for (const g of left) add(this.#left, g, 1);
    this.#passed(done);
  }

  /** The value there now; null if it is gone, or the app wrote it since: that is under the newest generation. */
  #value(f: Field, row: number): string | null {
    const v = this.#sql.exec(`SELECT ${qi(f.column)} AS v FROM ${qi(f.table)} WHERE rowid = ?`, row).toArray()[0]?.v;
    return typeof v === "string" && needsRewrap(v, this.#c) ? v : null;
  }
  #open = (value: string): Promise<string | null> => unwrap(this.#c, value).catch(() => null);

  /** Reads the next rows of `f` into `#ahead`, with the generation the value of each names, and says how many there were. */
  #read(f: Field, limit: number): number {
    const c = qi(f.column);
    this.#ahead = this.#sql
      .exec(`SELECT rowid AS r, ${generationSql(c, f.bare)} AS g FROM ${qi(f.table)} WHERE rowid > ? ORDER BY rowid LIMIT ?`, this.#after, limit)
      .toArray()
      .map((x) => ({ row: Number(x.r), gen: typeof x.g === "string" ? Number.parseInt(x.g, 10) : null }));
    this.#isLast = this.#ahead.length < limit;
    return this.#ahead.length;
  }

  /** The first `done` rows of `#ahead` are done, and with the last of a field, that field. */
  #passed(done: number): void {
    if (done) this.#after = this.#ahead[done - 1]!.row;
    this.#ahead = this.#ahead.slice(done);
    if (this.#ahead.length || !this.#isLast) return;
    this.#field++;
    this.#after = Number.MIN_SAFE_INTEGER;
  }
}

const add = (m: Map<number, number>, gen: number, n: number) => void m.set(gen, (m.get(gen) ?? 0) + n);
