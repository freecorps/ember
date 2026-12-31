// Minimal Cloudflare REST client (raw API, no wrangler; PLAN D5, remote spike R1/R2). Retries 429/5xx with backoff.

import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { redirected } from "@freecorps/ember-values";

export const CF_API = "https://api.cloudflare.com/client/v4";

export interface CfResponse<T = any> {
  status: number;
  success: boolean;
  result: T;
  errors: Array<{ code: number; message: string }>;
  messages?: unknown[];
  /** Pagination of list endpoints (`page`, `per_page`, `count`, `total_count`, `total_pages`; R2's objects: `cursor`, `is_truncated`), when the API sends it. */
  resultInfo?: { page?: number; per_page?: number; count?: number; total_count?: number; total_pages?: number; cursor?: string; is_truncated?: boolean };
  /** An earlier attempt of this call got a 5xx or no answer: it may have been applied, whatever this answer says. */
  earlierUnknown?: boolean;
}

export class CloudflareApiError extends Error {
  override name = "CloudflareApiError";
  readonly status: number;
  readonly errors: Array<{ code: number; message: string }>;
  readonly request: string;
  /** `CfResponse.earlierUnknown`: this refusal does not prove that nothing was changed. */
  readonly earlierUnknown: boolean;
  constructor(request: string, status: number, errors: Array<{ code: number; message: string }>, earlierUnknown = false) {
    super(`${request} → ${status}: ${errors.map((e) => `[${e.code}] ${e.message}`).join("; ") || "request failed"}${hint(errors)}`);
    this.request = request;
    this.status = status;
    this.errors = errors;
    this.earlierUnknown = earlierUnknown;
  }
  has(code: number): boolean {
    return this.errors.some((e) => e.code === code);
  }
}

/** An answer that says it went well and has no list where one was asked for. */
export class UnlistedError extends Error {
  override name = "UnlistedError";
  constructor(asked: string) {
    super(
      `${asked}: the Cloudflare API answered that it went well, without the list it was asked for. What the account has is not known, and to take it for nothing could replace secrets or data. ` +
        `Run the same command again; if it stays so, look at https://www.cloudflarestatus.com and try later${whenNone(asked)}`,
    );
  }
}

/**
 * The way on when the answer stays without its list because there is nothing to list. (None is known to do so: contracts.md,
 * "An answer without its list".) Each step puts one thing in the list, so it does no harm where the list was not empty.
 */
function whenNone(asked: string): string {
  const worker = /\/workers\/scripts\/([^/]+)\/(?:secrets|deployments|settings)$/.exec(asked)?.[1];
  const database = /\/d1\/database\?name=([^&]+)$/.exec(asked)?.[1];
  const step = worker
    ? `the Worker has none, give it one secret of a name that nothing uses, which makes a deployment too: \`wrangler secret put PLACEHOLDER --name ${worker}\``
    : database
      ? `the account has no D1 database of this name, make it: \`wrangler d1 create ${decodeURIComponent(database)}\``
      : asked.endsWith("/workers/durable_objects/namespaces")
        ? "the account has no Durable Object namespace, deploy any Worker with a Durable Object class to it"
        : null;
  return step ? `. If the Cloudflare dashboard shows that ${step}, then run the command again` : "";
}

/**
 * The list of an answer that went well. One without it (`UnlistedError`) is an answer that could not be read, never an empty
 * list: a deploy that took the Worker for one with no secrets would send new ones over them, and every session and link would end.
 */
export function listed<T>(list: readonly T[] | null | undefined, asked: string): T[] {
  if (!Array.isArray(list)) throw new UnlistedError(asked);
  return list as T[];
}

/** Known error codes from the remote spike (docs/spikes/remote/RESULTS.md R1/R2). */
function hint(errors: Array<{ code: number }>): string {
  const codes = new Set(errors.map((e) => e.code));
  if (codes.has(100400)) return "\n  hint: `exports` and `migrations` are mutually exclusive (ember only sends `exports`).";
  if (codes.has(100402)) return "\n  hint: a provisioned Durable Object class is missing from `exports` (every class must stay declared).";
  if (codes.has(100405)) return "\n  hint: a gradual deployment needs identical `exports` in every version; deploy the exports change at 100% first.";
  if (codes.has(10211)) return "\n  hint: versions cannot carry `migrations`; ember uses `exports` instead.";
  return "";
}

export interface CfClientOptions {
  accountId: string;
  token: string;
  fetch?: typeof fetch;
  /** Retries for 429/5xx (default 3). */
  retries?: number;
  sleep?: (ms: number) => Promise<void>;
}

/** `withinMs`: the whole call, retries included, ends by then. One that did not answer may still be applied later. */
export type CfCallOptions = { withinMs?: number };

export class CfClient {
  readonly accountId: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly ownFetch: boolean;
  private readonly retries: number;
  readonly sleep: (ms: number) => Promise<void>;

  constructor(o: CfClientOptions) {
    this.accountId = o.accountId;
    this.token = o.token;
    this.fetchImpl = o.fetch ?? fetch;
    this.ownFetch = !o.fetch;
    this.retries = o.retries ?? 3;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** `path` is relative to /accounts/{id} unless it starts with "/zones" or "/user". */
  async request<T = any>(method: string, path: string, body?: unknown, o: CfCallOptions = {}): Promise<CfResponse<T>> {
    const url = `${CF_API}${/^\/(zones|user)\b/.test(path) ? "" : `/accounts/${this.accountId}`}${path}`;
    const label = `${method} ${path}`;
    let earlierUnknown = false;
    const until = o.withinMs === undefined ? Infinity : Date.now() + o.withinMs;
    const retry = (attempt: number, ms: number) => attempt < this.retries && Date.now() + ms < until;
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { authorization: `Bearer ${this.token}` };
      let payload: BodyInit | undefined;
      if (body instanceof FormData) payload = body;
      else if (body !== undefined) {
        payload = JSON.stringify(body);
        headers["content-type"] = "application/json";
      }
      let res: Response;
      try {
        res = await this.fetchImpl(url, { method, headers, redirect: "manual", ...(payload === undefined ? {} : { body: payload }), ...(until === Infinity ? {} : { signal: AbortSignal.timeout(Math.max(1, until - Date.now())) }) });
      } catch (e) {
        const ms = backoff(attempt);
        if (retry(attempt, ms)) {
          earlierUnknown = true;
          await this.sleep(ms);
          continue;
        }
        throw new Error(`${label}: ${(e as Error).message}`);
      }
      // The token goes to the API's address and nowhere else. Not tried again: the same request, the same answer.
      const why = redirected(res, url, this.ownFetch, "the Cloudflare API");
      if (why) {
        // Followed all the same (a custom `fetch`): another address took the request, and may have done it.
        const followed = res.redirected || res.status < 300 || res.status >= 400;
        return { status: followed ? 0 : res.status, success: false, result: undefined as T, errors: [{ code: 0, message: why }], ...(earlierUnknown || followed ? { earlierUnknown: true } : {}) };
      }
      if (res.status === 429 || res.status >= 500) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const ms = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoff(attempt);
        if (retry(attempt, ms)) {
          if (res.status >= 500) earlierUnknown = true;
          await this.sleep(ms);
          continue;
        }
      }
      const text = await res.text();
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        json = { success: false, errors: [{ code: 0, message: text.slice(0, 500) }] };
      }
      return { status: res.status, success: !!json.success && res.ok, result: json.result, errors: json.errors ?? [], messages: json.messages, ...(json.result_info ? { resultInfo: json.result_info } : {}), ...(earlierUnknown ? { earlierUnknown } : {}) };
    }
  }

  /** Like `request`, but throws CloudflareApiError when the call failed. */
  async call<T = any>(method: string, path: string, body?: unknown, o: CfCallOptions = {}): Promise<T> {
    const r = await this.request<T>(method, path, body, o);
    if (!r.success) throw new CloudflareApiError(`${method} ${path}`, r.status, r.errors, r.earlierUnknown);
    return r.result;
  }
}

const backoff = (attempt: number) => Math.min(8000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250);

/**
 * How to run `npx wrangler auth token`. On Windows npx is `npx.cmd`, which Node starts only through a shell: the whole line then,
 * since Node warns of arguments beside it (DEP0190). cmd.exe looks into the folder it runs in before PATH: not here.
 */
export function wranglerToken(platform: NodeJS.Platform = process.platform): { file: string; args: string[]; shell: boolean; env: Record<string, string> } {
  const args = ["--yes", "wrangler", "auth", "token"];
  if (platform !== "win32") return { file: "npx", args, shell: false, env: {} };
  return { file: `npx.cmd ${args.join(" ")}`, args: [], shell: true, env: { NoDefaultCurrentDirectoryInExePath: "1" } };
}

/** CLOUDFLARE_API_TOKEN, else the wrangler OAuth token (`npx wrangler auth token`). Never printed. */
export function resolveToken(env: NodeJS.ProcessEnv = process.env): string {
  const t = env.CLOUDFLARE_API_TOKEN ?? env.CF_API_TOKEN;
  if (t) return t;
  const { file, args, shell, env: more } = wranglerToken();
  let why = "";
  try {
    const out = execFileSync(file, args, { stdio: ["ignore", "pipe", "ignore"], timeout: 60_000, cwd: tmpdir(), shell, env: { ...env, ...more } }).toString();
    const token = out.trim().split("\n").pop()?.trim();
    if (token) return token;
  } catch (e) {
    const { code, status } = e as NodeJS.ErrnoException & { status?: number | null };
    if (code === "ENOENT") why = "npx was not found, so a login of wrangler could not be read";
    else if (code === "ETIMEDOUT") why = "`npx wrangler auth token` gave no answer in 60 seconds";
    // (On Windows also when there is no npx: the shell says so, and ends with 1.)
    else why = `\`npx wrangler auth token\` failed${typeof status === "number" ? ` with exit code ${status}` : ""}`;
  }
  throw new Error(`No Cloudflare token: set CLOUDFLARE_API_TOKEN or log in with \`npx wrangler login\`${why && ` (${why})`}.`);
}
