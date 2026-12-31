// API client of the SPA. The dashboard token (token sign-in) lives only in this module's memory: never in storage, a
// URL or a log, so a reload asks for it again. Cloudflare Access users need none (the Access cookie rides along).
// Writes send the CSRF token `/api/me` returned (security.ts on the Worker).

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly data: Record<string, unknown> | undefined;
  constructor(status: number, code: string, message: string, data?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

let token: string | null = null;
let csrf: string | null = null;

export const session = {
  setToken(t: string | null) {
    token = t && t.trim() ? t.trim() : null;
    csrf = null;
  },
  hasToken: () => token !== null,
  setCsrf(c: string | null) {
    csrf = c;
  },
};

type Json = Record<string, unknown>;

/** The shards that a user of this tab said to open though the project does not declare their kind and its catalog does not list them, and those that the registry lists. */
const unlisted = new Set<string>();
const shardId = (project: unknown, env: unknown, shard: unknown) => `${String(project)}/${String(env)}/${String(shard)}`;
export const openUnlisted = (s: { project: string; env: string; shard: string }) => void unlisted.add(shardId(s.project, s.env, s.shard));
/** The header that says so (the Worker's `UNLISTED_HEADER`), when it is true of every shard that the request names, in its query or its body. */
function unlistedHeader(path: string, body?: unknown): Record<string, string> {
  if (!unlisted.size) return {};
  const q = new URL(path, "http://x").searchParams;
  const b = body && typeof body === "object" ? (body as Json) : {};
  const shards = [...q.getAll("shard"), ...(typeof b.shard === "string" ? [b.shard] : [])];
  return shards.length && shards.every((s) => unlisted.has(shardId(b.project ?? q.get("project"), b.env ?? q.get("env"), s))) ? { "x-ember-unlisted": "1" } : {};
}

/** Every request of the page. It follows no redirect: the token, and what is written, would go to another address. */
async function send(path: string, init: Omit<RequestInit, "headers"> & { headers: Record<string, string> }, body?: unknown): Promise<Response> {
  const res = await fetch(path, { ...init, headers: { ...init.headers, ...unlistedHeader(path, body) }, credentials: "same-origin", redirect: "manual" });
  if (res.type === "opaqueredirect") throw new Error("it answered with a redirect: reload the page to sign in again");
  return res;
}

async function call<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
  const headers: Record<string, string> = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (method !== "GET") {
    headers["content-type"] = "application/json";
    if (csrf) headers["x-ember-csrf"] = csrf;
  }
  let res: Response;
  try {
    res = await send(path, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }, body);
  } catch (e) {
    throw new ApiError(0, "network", `could not reach the dashboard (${(e as Error).message})`);
  }
  const parsed = (await res.json().catch(() => null)) as Json | null;
  const error = parsed && typeof parsed.error === "object" && parsed.error ? (parsed.error as { code?: unknown; message?: unknown; data?: unknown }) : null;
  if (!res.ok || parsed?.ok === false || !parsed) {
    throw new ApiError(
      res.status,
      typeof error?.code === "string" ? error.code : "error",
      typeof error?.message === "string" ? error.message : res.statusText || `HTTP ${res.status}`,
      error?.data && typeof error.data === "object" ? (error.data as Record<string, unknown>) : undefined,
    );
  }
  return parsed as T;
}

async function failure(res: Response): Promise<ApiError> {
  const parsed = (await res.json().catch(() => null)) as { error?: { code?: string; message?: string; data?: Record<string, unknown> } } | null;
  return new ApiError(res.status, parsed?.error?.code ?? "error", parsed?.error?.message ?? (res.statusText || `HTTP ${res.status}`), parsed?.error?.data);
}

const authHeaders = (): Record<string, string> => (token ? { authorization: `Bearer ${token}` } : {});

export const api = {
  get: <T>(path: string) => call<T>("GET", path),
  post: <T>(path: string, body: unknown) => call<T>("POST", path, body),
  /** A long response read as it arrives (live logs: NDJSON). Abort with the signal. */
  async stream(path: string, signal: AbortSignal): Promise<ReadableStreamDefaultReader<Uint8Array>> {
    const res = await send(path, { headers: authHeaders(), signal });
    if (!res.ok || !res.body) throw await failure(res);
    return res.body.getReader();
  },
  /** Bytes of a file and the type the project recorded for it (the response itself is always octet-stream). */
  async blob(path: string): Promise<{ blob: Blob; type: string }> {
    const res = await send(path, { headers: authHeaders() });
    if (!res.ok) throw await failure(res);
    return { blob: await res.blob(), type: res.headers.get("x-ember-content-type") ?? "" };
  },
  /** A file upload: raw bytes, the parameters in the query (a write: CSRF token included). */
  async upload<T>(path: string, body: Blob): Promise<T> {
    let res: Response;
    try {
      res = await send(path, {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/octet-stream", ...(csrf ? { "x-ember-csrf": csrf } : {}) },
        body,
      });
    } catch (e) {
      throw new ApiError(0, "network", `could not reach the dashboard (${(e as Error).message})`);
    }
    if (!res.ok) throw await failure(res);
    return (await res.json()) as T;
  },
};

/** `/api/x?a=1&b=2` with encoded values; undefined/null/"" are left out. */
export function path(base: string, params: Record<string, string | number | null | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `${base}?${s}` : base;
}

export interface Me {
  via: "access" | "token" | "dev";
  who: string | null;
  actor: string;
  role: "read" | "admin";
  csrf: string | null;
  metrics: boolean;
  access: boolean;
  protectedEnvs: string[];
}
