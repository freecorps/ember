// Outbound transports. The default is Cloudflare Email Service through the Workers `send_email` binding
// (`env.EMAIL.send({ from, to, subject, html, text, ... })` → `{ messageId }`, docs 2026-10). The REST API
// (`POST /accounts/{id}/email/sending/send`) takes the message as JSON, for Workers without the binding, with names of
// its own (`restMessage`). Errors carry Cloudflare's code; `isPermanent` decides between failing the email and retrying it.
//
// An address with a name is `{ email, name }` for the binding and `{ address, name }` for the REST API, which refuses
// the other one (400, 10001): both from Cloudflare's docs and its OpenAPI schema, 2026-12.
//
// An attachment's `content` is not the same in both: the REST API takes base64. The binding's docs say "Base64 string or
// binary content", but it sends a string as the file's text, so that the receiver gets the base64 instead of the file
// (measured on 2026-12-27 with text/plain, application/pdf and application/octet-stream). The binding gets the bytes.

import { redirected } from "@freecorps/ember-values";
import type { EmailAddress } from "./address.ts";

export interface OutboundAttachment {
  filename: string;
  contentType: string;
  /** Base64. In the component's own messages it is made when it is read. */
  content: string;
  /** The same content, for a transport that takes bytes. The component always gives it. */
  bytes?: Uint8Array;
  disposition?: "attachment" | "inline";
  contentId?: string;
}

export interface OutboundMessage {
  from: EmailAddress;
  to: EmailAddress[];
  cc?: EmailAddress[];
  bcc?: EmailAddress[];
  replyTo?: EmailAddress;
  subject: string;
  html?: string;
  text?: string;
  headers?: Record<string, string>;
  attachments?: OutboundAttachment[];
}

export interface SendResult {
  /** The provider's id (Email Service `messageId`): delivery events refer to it. */
  messageId: string;
  /** Recipients that already bounced for good, where the provider's answer says so (the REST API does). */
  bounced?: string[];
  /** Recipients the provider left out because they are in its own suppression list (REST API, where the domain drops them). */
  suppressed?: string[];
}

export interface Transport {
  send(message: OutboundMessage): Promise<SendResult>;
}

export class TransportError extends Error {
  override name = "TransportError";
  constructor(
    message: string,
    /** Cloudflare's code (`E_RATE_LIMIT_EXCEEDED`, `10004`, ...) or an HTTP status. */
    readonly code: string,
    readonly permanent: boolean,
  ) {
    super(message);
  }
}

/**
 * Email Service error codes that will not succeed on retry. `E_SENDER_DOMAIN_NOT_AVAILABLE` is NOT here: a domain
 * that was just onboarded answers it for a while (measured in the E2E), so it retries with backoff.
 */
const PERMANENT = new Set([
  "E_VALIDATION_ERROR",
  "E_FIELD_MISSING",
  "E_TOO_MANY_RECIPIENTS",
  "E_TOO_MANY_ATTACHMENTS",
  "E_CONTENT_TOO_LARGE",
  "E_SENDER_NOT_VERIFIED",
  "E_RECIPIENT_NOT_ALLOWED",
  "E_RECIPIENT_SUPPRESSED",
  "E_ACCOUNT_SUSPENDED",
  "E_HEADER_NOT_ALLOWED",
  "E_HEADER_USE_API_FIELD",
  "E_HEADER_VALUE_INVALID",
  "E_HEADER_VALUE_TOO_LONG",
  "E_HEADER_NAME_INVALID",
  "E_HEADERS_TOO_LARGE",
  "E_HEADERS_TOO_MANY",
  // REST
  "10001",
  "10101",
  "10102",
  "10105",
  "10200",
  "10202",
  "10203",
  "10207",
]);

export const isPermanentCode = (code: string): boolean => PERMANENT.has(code);

/**
 * Codes that must be retried even when the REST API answers them with a 4xx (which otherwise means permanent):
 * a just-onboarded sending domain answers `E_SENDER_DOMAIN_NOT_AVAILABLE` for a minute or two (E2E). The REST API's own
 * code for a setup in progress is 10206 (409: "No email was sent. Retry later").
 */
const NOT_READY = "10206";
const TRANSIENT = ["E_SENDER_DOMAIN_NOT_AVAILABLE", "E_RATE_LIMIT_EXCEEDED"];

/** REST: 429/5xx and known-transient codes retry; other 4xx fail. The code may only appear in the message. */
export function isPermanentRest(status: number, code: string, message: string): boolean {
  if (status === 429 || status >= 500 || code === NOT_READY) return false;
  if (TRANSIENT.some((t) => code === t || message.includes(t))) return false;
  return isPermanentCode(code) || (status >= 400 && status < 500);
}

const addr = (a: EmailAddress) => (a.name ? { email: a.email, name: a.name } : a.email);

/** The bytes of an attachment, in a buffer of their own. */
function bytesOf(a: OutboundAttachment): ArrayBuffer {
  if (a.bytes) return new Uint8Array(a.bytes).buffer;
  let s: string;
  try {
    s = atob(a.content);
  } catch {
    throw new TransportError(`the content of attachment ${a.filename} is not base64`, "E_ATTACHMENT", true);
  }
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out.buffer;
}

/** The structured message the `send_email` binding takes: attachments as bytes. */
export function bindingMessage(m: OutboundMessage): Record<string, unknown> {
  return {
    from: addr(m.from),
    to: m.to.length === 1 ? addr(m.to[0]!) : m.to.map(addr),
    ...(m.cc?.length ? { cc: m.cc.map(addr) } : {}),
    ...(m.bcc?.length ? { bcc: m.bcc.map(addr) } : {}),
    ...(m.replyTo ? { replyTo: addr(m.replyTo) } : {}),
    subject: m.subject,
    ...(m.html !== undefined ? { html: m.html } : {}),
    ...(m.text !== undefined ? { text: m.text } : {}),
    ...(m.headers && Object.keys(m.headers).length ? { headers: m.headers } : {}),
    ...(m.attachments?.length
      ? { attachments: m.attachments.map((a) => ({ content: bytesOf(a), filename: a.filename, type: a.contentType, disposition: a.disposition ?? "attachment", ...(a.contentId ? { contentId: a.contentId } : {}) })) }
      : {}),
  };
}

const restAddr = (a: EmailAddress) => (a.name ? { address: a.email, name: a.name } : a.email);

/** The body the REST API takes: its names for addresses and fields, attachments in base64. */
function restMessage(m: OutboundMessage): Record<string, unknown> {
  return {
    from: restAddr(m.from),
    to: m.to.map(restAddr),
    ...(m.cc?.length ? { cc: m.cc.map(restAddr) } : {}),
    ...(m.bcc?.length ? { bcc: m.bcc.map(restAddr) } : {}),
    ...(m.replyTo ? { reply_to: restAddr(m.replyTo) } : {}),
    subject: m.subject,
    ...(m.html !== undefined ? { html: m.html } : {}),
    ...(m.text !== undefined ? { text: m.text } : {}),
    ...(m.headers && Object.keys(m.headers).length ? { headers: m.headers } : {}),
    ...(m.attachments?.length
      ? {
          attachments: m.attachments.map((a) => ({
            content: a.content,
            filename: a.filename,
            type: a.contentType,
            // `inline` needs a content id there, and `attachment` has none.
            ...(a.disposition === "inline" && a.contentId ? { disposition: "inline", content_id: a.contentId } : { disposition: "attachment" }),
          })),
        }
      : {}),
  };
}

type SendEmailBinding = { send(message: unknown): Promise<{ messageId?: string } | undefined | void> };

/** The `send_email` binding (Email Service). */
export function bindingTransport(binding: SendEmailBinding): Transport {
  return {
    async send(m) {
      try {
        const r = await binding.send(bindingMessage(m));
        const id = (r && typeof r === "object" && typeof r.messageId === "string" && r.messageId) || "";
        if (!id) throw new TransportError("send_email returned no messageId", "E_NO_MESSAGE_ID", false);
        return { messageId: id };
      } catch (e) {
        if (e instanceof TransportError) throw e;
        const code = typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : "E_UNKNOWN";
        throw new TransportError((e as Error)?.message ?? String(e), code, isPermanentCode(code));
      }
    },
  };
}

/** The REST API (`POST /accounts/{id}/email/sending/send`), with an API token. */
export function restTransport(o: { accountId: string; apiToken: string; fetch?: typeof fetch; baseUrl?: string }): Transport {
  const f = o.fetch ?? fetch;
  return {
    async send(m) {
      const url = `${o.baseUrl ?? "https://api.cloudflare.com/client/v4"}/accounts/${encodeURIComponent(o.accountId)}/email/sending/send`;
      const res = await f(url, {
        method: "POST",
        redirect: "manual", // the API token goes to that address and nowhere else
        headers: { authorization: `Bearer ${o.apiToken}`, "content-type": "application/json" },
        body: JSON.stringify(restMessage(m)),
      });
      const why = redirected(res, url, !o.fetch, "the Cloudflare API");
      // Tried again: nothing was sent. Not when it was followed all the same: the email may have gone out.
      if (why) throw new TransportError(`Email Sending: ${why}`, "E_REDIRECTED", res.redirected || res.status < 300 || res.status >= 400);
      const body = (await res.json().catch(() => null)) as { success?: boolean; errors?: Array<{ code?: number | string; message?: string }>; result?: Record<string, unknown> } | null;
      if (!res.ok || body?.success !== true) {
        const e = body?.errors?.[0];
        const code = String(e?.code ?? res.status);
        const message = e?.message ?? res.statusText;
        throw new TransportError(`Email Sending ${res.status}: ${message}`, code, isPermanentRest(res.status, code, message));
      }
      const id = (body.result?.message_id ?? body.result?.messageId) as string | undefined;
      if (!id) throw new TransportError("Email Sending returned no message_id", "E_NO_MESSAGE_ID", false);
      const list = (x: unknown) => (Array.isArray(x) ? x.filter((a): a is string => typeof a === "string") : []);
      const bounced = list(body.result?.permanent_bounces);
      const suppressed = list(body.result?.suppressed_recipients);
      return { messageId: id, ...(bounced.length ? { bounced } : {}), ...(suppressed.length ? { suppressed } : {}) };
    },
  };
}
