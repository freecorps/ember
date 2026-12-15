/**
 * A local siteverify for the Turnstile tests (#265): the suite never reaches Cloudflare, so a network problem cannot
 * fail it. `globalThis.fetch` is replaced for the test; a request to Cloudflare's siteverify URL is answered here, any
 * other outbound request is refused and recorded (`unexpected`, asserted empty by the tests).
 *
 * The answers are what the live endpoint returned for Turnstile's documented test secrets
 * (https://developers.cloudflare.com/turnstile/troubleshooting/testing/), recorded on 2026-12-15 with JSON bodies (HTTP
 * 200 and `application/json` unless noted):
 *
 *   secret 1x…AA (always passes), any non-empty token   {"success":true,"error-codes":[],"hostname":"example.com",
 *                                                         "challenge_ts":…,"metadata":{"result_with_testing_key":true}}
 *   secret 2x…AA (always fails), any non-empty token    {"success":false,"error-codes":["invalid-input-response"],…}
 *   secret 3x…AA (token already spent), non-empty token {"success":false,"error-codes":["timeout-or-duplicate"],…}
 *   any test secret, empty token                        {"success":false,"error-codes":["missing-input-response"],…}
 *   any other secret (no production secret here)        HTTP 400 {"success":false,"error-codes":["invalid-input-secret"],…}
 *
 * The dummy token `XXXX.DUMMY.TOKEN.XXXX` the test site keys produce is answered like any other token by a test secret
 * (the always-pass secret accepted a non-dummy token too when recorded), and rejected by any other secret.
 * `EMBER_LIVE_TURNSTILE=1` runs the same tests against the live endpoint instead (`liveTurnstile`), which is how a
 * drift in Cloudflare's answers is caught; "siteverify: the documented test-secret answers" checks this table there.
 */
import { vi } from "vitest";
import { TURNSTILE_SITEVERIFY_URL } from "../src/turnstile.ts";

export const PASS = "1x0000000000000000000000000000000AA";
export const FAIL = "2x0000000000000000000000000000000AA";
export const SPENT = "3x0000000000000000000000000000000AA";
export const DUMMY_TOKEN = "XXXX.DUMMY.TOKEN.XXXX";

const VERDICT: Record<string, string | null> = { [PASS]: null, [FAIL]: "invalid-input-response", [SPENT]: "timeout-or-duplicate" };

/** The live endpoint's answer to one siteverify body (the table above). */
export function siteverifyAnswer(body: { secret?: unknown; response?: unknown }): Response {
  const secret = typeof body.secret === "string" ? body.secret : "";
  if (!Object.hasOwn(VERDICT, secret)) return Response.json({ "error-codes": ["invalid-input-secret"], success: false, messages: [] }, { status: 400 });
  if (typeof body.response !== "string" || body.response === "") return Response.json({ "error-codes": ["missing-input-response"], success: false, messages: [] });
  const code = VERDICT[secret];
  const metadata = { result_with_testing_key: true };
  return Response.json(
    code
      ? { "error-codes": [code], success: false, messages: [], metadata }
      : { challenge_ts: new Date().toISOString(), "error-codes": [], hostname: "example.com", metadata, success: true },
  );
}

/**
 * How the fake answers: `contract` (the table above), or siteverify out of reach: `unreachable` (the request throws,
 * as a DNS or connection failure does), `hang` (no answer until the caller's signal aborts it), or a fixed HTTP status.
 */
export type SiteverifyMode = "contract" | "unreachable" | "hang" | { status: number; body?: string };

export interface FakeSiteverify {
  mode: SiteverifyMode;
  /** Every siteverify call's JSON body, in order. */
  calls: Array<Record<string, unknown>>;
  /** Every other outbound request (`METHOD url`): refused, none expected. */
  unexpected: string[];
  restore(): void;
}

export function installFakeSiteverify(mode: SiteverifyMode = "contract"): FakeSiteverify {
  const fake: FakeSiteverify = { mode, calls: [], unexpected: [], restore: () => spy.mockRestore() };
  const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input as RequestInfo, init);
    if (request.url !== TURNSTILE_SITEVERIFY_URL || request.method !== "POST") {
      fake.unexpected.push(`${request.method} ${request.url}`);
      return new Response("no network in this test", { status: 599 });
    }
    const body = (await request.json()) as Record<string, unknown>;
    fake.calls.push(body);
    const m = fake.mode;
    if (m === "unreachable") throw new TypeError("Network connection lost.");
    if (m === "hang") {
      const signal = init?.signal ?? request.signal;
      return await new Promise<Response>((_, reject) => {
        if (signal.aborted) reject(signal.reason);
        else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    }
    if (m !== "contract") return new Response(m.body ?? "", { status: m.status, headers: { "content-type": "application/json" } });
    return siteverifyAnswer(body);
  });
  return fake;
}

/** Whether this run calls Cloudflare's live siteverify (`EMBER_LIVE_TURNSTILE=1`), skipped otherwise. */
export function liveTurnstile(env: { EMBER_LIVE_TURNSTILE?: string }): boolean {
  return env.EMBER_LIVE_TURNSTILE === "1";
}
