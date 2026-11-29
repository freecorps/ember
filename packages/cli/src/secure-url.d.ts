export declare const INSECURE_HTTP_ENV = "EMBER_ALLOW_INSECURE_HTTP";
/** `localhost`, 127.0.0.0/8 and `::1` (also as an IPv4-mapped address): what never leaves this machine. */
export declare function isLoopbackHost(hostname: string): boolean;
export interface CredentialUrlOptions {
    /** What is being sent, for the messages (default "the admin token"). */
    what?: string;
    /** Default: `process.env`. */
    env?: Record<string, string | undefined>;
    /** Default: stderr. */
    warn?: (line: string) => void;
}
/**
 * Checks a base URL the CLI is about to send a credential to, and returns it parsed. Throws for a non-http(s) URL and
 * for `http://` to a host other than loopback unless EMBER_ALLOW_INSECURE_HTTP=1 is set (then warns once per origin).
 */
export declare function checkCredentialUrl(url: string | URL, opts?: CredentialUrlOptions): URL;
/**
 * `path` (an API path like `/api/_ember/status?x=1`) under `base`, keeping the base's own path: a runtime mounted
 * with `basePath` (`createEmberWorker({ basePath: "/ember" })`) is reached with `--url https://host/ember`, and
 * `new URL(path, base)` alone would drop that mount. `/ember` and `/ember/` are the same; a base's query and hash are
 * not kept. The result is always on the base's origin (a `path` that is not a plain absolute path throws).
 */
export declare function apiUrl(base: string | URL, path: string): URL;
