/**
 * The email component (PLAN §16): install with `defineApp().use(email, { config })`.
 *
 * Sending — `lib:send` is a mutation: called from an app mutation it writes the email row and schedules its
 * delivery in the caller's transaction (all or nothing), at `sendAt` or now. Idempotency keys (per project),
 * suppressions (per project, filled by hard bounces and complaints), and a per-project rate limit (the nested
 * `rateLimit` component, same transaction) are checked there. Delivery (`lib:deliver`, an action) claims the row,
 * renders a stored template if any, and calls Email Service (the `send_email` binding, or the REST API).
 *
 * Events — the component owns a Queue (`events`); an Email Service event subscription on the sending domain points
 * at it, and each delivered/bounced/complained/... event updates the email's status (reactively), deduplicated by
 * eventId, forward-only.
 *
 * Inbound — the component hooks the Worker's `email()` handler: the recipient is routed to a mailbox (support@,
 * privacy@, plus-addressed thread tokens), the raw .eml and attachments go to files (R2), the message is parsed
 * (postal-mime) and threaded, and the app's `onInbound` hook runs in the same transaction (tickets, push).
 *
 * All the component's state lives in ONE shard (`config.shard`, default `global:main`): the queue and email()
 * hooks write there, so app code that calls `send` must run on that shard too.
 */
import { componentBuilders, configFunction, type ConfigFunction, cronJobs, defineComponent, EMBED_PAGE_POLICY, EmberError, httpRouter, makeIdMicros, paginationOptsValidator, runQueryAsGiven, sha256Hex, unsafeRef, v, type ComponentCtx, type DataModelFromSchema, type FileId, type GenericId, type PaginationResult } from "@freecorps/ember-server";
import { rateLimit } from "@freecorps/ember-rate-limit";
import {
  bareMessageId,
  domainOf,
  isNoReplySender,
  parseAddress,
  parseAddressList,
  replySubject,
  splitPlus,
  subjectKey,
  normalizeMessageId,
  withPlus,
  type EmailAddress,
} from "./address.ts";
import { nextStatus, parseDeliveryEvent, type DeliveryEvent, type EmailStatus } from "./events.ts";
import { parseInbound, snippetOf, type AuthResults } from "./mime.ts";
import type { ThreadEventRecord } from "./client.ts";
import { addressV, emailSchema, errorV, TAG_COLORS, type TagColor } from "./schema.ts";
import { sanitizeEmailHtml } from "./sanitize.ts";
import { PREVIEW_PAGE, PREVIEW_ROUTE } from "./preview.ts";
import { SENDER_ACTIONS, senderCandidates, senderPattern, type SenderAction } from "./senders.ts";
import { checkTemplate, conversationEmail, conversationLayout, defaultQuoteHeader, escapeHtml, htmlToText, renderStored, renderTemplate, textToHtml, type EmailQuote, type EmailSignature, type LayoutOptions, type StoredTemplate } from "./template.ts";
import { bindingTransport, restTransport, TransportError, type OutboundAttachment, type OutboundMessage, type Transport } from "./transport.ts";

export type EmailInstallConfig = {
  /** The shard holding the component's state (default "global:main"). */
  shard?: string;
  /** "binding" (default): the `send_email` binding; "rest": the Email Sending REST API (token + account id env). */
  transport?: "binding" | "rest";
  /** Binding name (default "EMAIL"); deploy adds it. */
  binding?: string;
  /** Restricts the binding to these senders (send_email `allowed_sender_addresses`). */
  allowedSenders?: string[];
  /** Env vars of the REST transport (defaults CLOUDFLARE_ACCOUNT_ID / CLOUDFLARE_API_TOKEN). */
  restAccountEnv?: string;
  restTokenEnv?: string;
  /** Inbound domains this install owns (its email() hook only matches them; empty = any address with a mailbox). */
  domains?: string[];
  /** Inbound size cap in bytes (default 25 MiB, the Email Routing limit). */
  maxInboundBytes?: number;
  /** Keep the raw .eml in files (default true; needs the files bucket). */
  storeRaw?: boolean;
  /** Per-project send limit (token bucket). */
  rateLimit?: { rate: number; period: number; capacity?: number };
  /** Delivery attempts before an email fails (default 5). */
  maxAttempts?: number;
  /** Inbound messages per sender per hour before a new thread is filed as spam (default 20). */
  spamPerHour?: number;
  /**
   * Functions of whoever writes this config, by a reference (`internal.support.onInbound`; `ConfigFunction`). A handle
   * (`createFunctionHandle(...)`) names the app's, also when a component installs this one. `onInbound` and `onEvent`: mutations
   * called in the same transaction as the message or event. `onScreen`: an action that judges an inbound message
   * before it is filed (content filters, reputation lookups), see `InboundScreenInput`. `onRoute`: a query that may
   * refuse a message by its recipient, before its body is read and before the sender rules, see `InboundRouteInput`.
   */
  hooks?: { onInbound?: ConfigFunction<"mutation">; onEvent?: ConfigFunction<"mutation">; onScreen?: ConfigFunction<"action">; onRoute?: ConfigFunction<"query"> };
  /** How long the email() handler waits for `hooks.onScreen` before it files the message as if there were none (default 5000 ms). */
  screenTimeoutMs?: number;
  /** Default layout for stored templates without one. */
  layout?: LayoutOptions;
  /**
   * Put the thread's token in the Reply-To of inbox replies, composed emails and auto-replies (`support+t_…@`).
   * Default false: the email goes with no Reply-To, and the answer joins the thread by the Message-ID the provider
   * gave the sent email (In-Reply-To / References), else by contact + subject. A token in an old email's Reply-To
   * still threads either way.
   */
  replyToken?: boolean;
  /**
   * Zero-access inbound (docs/design/e2ee.md §9.2, `@freecorps/ember-email/e2ee`): `key` is a query of whoever writes this config
   * (a reference, or a handle of the app's; `{ mailbox }` → `{ scope, epoch, wkm, publicKey } | null`) run on the component's shard for every inbound message.
   * A key: the message is sealed to it before anything is stored (needs `setEmailZeroAccess(zeroAccessInbound())`;
   * without the sealer the message is refused, never stored in clear). `{ sealed: false }`: the app's explicit "this
   * mailbox is in clear", stored as usual (beside a field of a key it is refused: a key's row has a column of that
   * name). `null`: stored in clear too, unless `requireSealed`, which refuses it
   * (SMTP "Mailbox unavailable"): with it a mailbox the app forgot (or whose key row is missing) never lands in clear.
   * A key query that throws always refuses the message: an error is never read as "in clear".
   */
  zeroAccess?: { key: ConfigFunction<"query">; requireSealed?: boolean };
};

/**
 * What `setEmailZeroAccess` takes (structurally `ZeroAccessSealer` of `@freecorps/ember-email/e2ee`). `reseal`, when
 * the sealer gives it, seals the same content and files again under another id (#292: the id the message was sealed
 * under had its µs taken); without it the component calls the sealer again (the first attempt's files are then left
 * unreferenced, for the files GC).
 */
export type InboundSealer = (o: {
  doc: { shard: string; table: string; docId: string };
  key: { scope: string; epoch: number; wkm: "hpke-x25519" | "hpke-x25519-mlkem768"; publicKey: Uint8Array };
  content: { subject: string; text: string; html?: string; attachments: Array<{ filename: string; contentType: string; content: Uint8Array; contentId?: string; inline?: boolean }>; raw?: Uint8Array };
  store: (bytes: Uint8Array, contentType: string) => Promise<FileId>;
}) => Promise<{ sealed: unknown; attachments: Array<{ filename: string; contentType: string; file: FileId; size: number }>; raw?: FileId; reseal?: (doc: { shard: string; table: string; docId: string }) => Promise<unknown> }>;

/** Sealers by install name (a function cannot be part of the install config, which holds values). */
const sealers = new Map<string, InboundSealer>();

/**
 * Registers the zero-access sealer of the install `installName` (default `"email"`): call it in the Worker's entry,
 * `setEmailZeroAccess(zeroAccessInbound())` (`@freecorps/ember-email/e2ee`). `null` removes it.
 */
export function setEmailZeroAccess(sealer: InboundSealer | null, installName = "email"): void {
  if (sealer) sealers.set(installName, sealer);
  else sealers.delete(installName);
}

/** What a sealed message's thread shows as its subject (the real one is inside the envelope). */
export const SEALED_SUBJECT = "(encrypted)";

const configV = v.optional(
  v.object({
    shard: v.optional(v.string()),
    transport: v.optional(v.union(v.literal("binding"), v.literal("rest"))),
    binding: v.optional(v.string()),
    allowedSenders: v.optional(v.array(v.string())),
    restAccountEnv: v.optional(v.string()),
    restTokenEnv: v.optional(v.string()),
    domains: v.optional(v.array(v.string())),
    maxInboundBytes: v.optional(v.number()),
    storeRaw: v.optional(v.boolean()),
    rateLimit: v.optional(v.object({ rate: v.number(), period: v.number(), capacity: v.optional(v.number()) })),
    maxAttempts: v.optional(v.number()),
    spamPerHour: v.optional(v.number()),
    hooks: v.optional(v.object({ onInbound: v.optional(configFunction("mutation")), onEvent: v.optional(configFunction("mutation")), onScreen: v.optional(configFunction("action")), onRoute: v.optional(configFunction("query")) })),
    screenTimeoutMs: v.optional(v.number()),
    layout: v.optional(v.any()),
    replyToken: v.optional(v.boolean()),
    zeroAccess: v.optional(v.object({ key: configFunction("query"), requireSealed: v.optional(v.boolean()) })),
  }),
);

const { query, mutation, internalQuery, internalMutation, internalAction, httpAction } = componentBuilders<typeof emailSchema, EmailInstallConfig | undefined>();

const MAX_RECIPIENTS = 50;
const MAX_INBOUND = 25 * 1024 * 1024;
const LEASE_MS = 10 * 60_000;
const DELIVERY_UNKNOWN = { code: "E_DELIVERY_UNKNOWN", message: "the delivery did not finish; retry it if it never arrived" };
const EXPIRED = { code: "E_EXPIRED", message: "not sent within its `sensitive.deliverWithinMs`" };
const DAY = 86_400_000;

type Ctx = ComponentCtx<typeof emailSchema, EmailInstallConfig | undefined>["mutation"];
type ActCtx = ComponentCtx<typeof emailSchema, EmailInstallConfig | undefined>["action"];
type ReadCtx = ComponentCtx<typeof emailSchema, EmailInstallConfig | undefined>["query"];
/** The filter builder of `.filter()` over the thread-like tables (`threads`, `threadTags`): the fields they share. */
type RowFilter = { field(name: string): unknown; eq(l: unknown, r: unknown): unknown; neq(l: unknown, r: unknown): unknown; lt(l: unknown, r: unknown): unknown };
type EmailDoc = Record<string, any> & { _id: GenericId<"emails"> };

/** A function of the config, as the component has it: a string by now (`ConfigFunction`). */
const named = (f: ConfigFunction): string => f as string;
const cfg = (ctx: { component: { config: EmailInstallConfig | undefined } }): EmailInstallConfig => ctx.component.config ?? {};
/** Throws a system error of the component (a function declaration, so `if (!x) fail(...)` narrows `x`). */
function fail(code: string, message: string): never {
  throw new EmberError(code, message);
}

// ------------------------------------------------------------------------------------------------ sending

const sendArgs = {
  project: v.optional(v.string()),
  from: v.union(v.string(), addressV),
  to: v.union(v.string(), addressV, v.array(v.union(v.string(), addressV))),
  cc: v.optional(v.union(v.string(), addressV, v.array(v.union(v.string(), addressV)))),
  bcc: v.optional(v.union(v.string(), addressV, v.array(v.union(v.string(), addressV)))),
  replyTo: v.optional(v.union(v.string(), addressV)),
  subject: v.optional(v.string()),
  html: v.optional(v.string()),
  text: v.optional(v.string()),
  headers: v.optional(v.record(v.string())),
  /** Files already stored in this shard (`ctx.storage`). */
  attachments: v.optional(
    v.array(v.object({ filename: v.string(), contentType: v.string(), file: v.file(), contentId: v.optional(v.string()), inline: v.optional(v.boolean()) })),
  ),
  /** A stored template (`upsertTemplate`) and its data: fills subject/html/text at delivery. */
  template: v.optional(v.object({ name: v.string(), data: v.optional(v.any()) })),
  tags: v.optional(v.record(v.string())),
  idempotencyKey: v.optional(v.string()),
  /** Send at this time (ms) instead of now. */
  sendAt: v.optional(v.number()),
  threadId: v.optional(v.string()),
  /** See `SendInput.sensitive`. */
  sensitive: v.optional(v.union(v.literal(true), v.object({ deliverWithinMs: v.optional(v.number()), keepMs: v.optional(v.number()) }))),
};

export type SendInput = {
  project?: string;
  from: string | EmailAddress;
  to: string | EmailAddress | Array<string | EmailAddress>;
  cc?: string | EmailAddress | Array<string | EmailAddress>;
  bcc?: string | EmailAddress | Array<string | EmailAddress>;
  replyTo?: string | EmailAddress;
  subject?: string;
  html?: string;
  text?: string;
  headers?: Record<string, string>;
  attachments?: Array<{ filename: string; contentType: string; file: FileId; contentId?: string; inline?: boolean }>;
  template?: { name: string; data?: unknown };
  tags?: Record<string, string>;
  idempotencyKey?: string;
  sendAt?: number;
  threadId?: string;
  /**
   * For an email whose content must not stay: a password reset, a sign-in code. Its recipients, subject, body, headers,
   * attachments and template data are never in `get`, `list` or the dashboard, and are deleted as soon as the send ends
   * (sent, failed for good, suppressed or canceled).
   *
   * - `deliverWithinMs` (default 1 hour, at most 7 days): one that is still waiting this long after its `sendAt` fails
   *   with `E_EXPIRED`, and is not tried again.
   * - `keepMs` (default 24 hours, at most 1 year): how long what is left (status, times, error code, `from`, `tags`,
   *   `idempotencyKey`, the template's name) stays after the end. Then the email and its events are deleted.
   */
  sensitive?: true | { deliverWithinMs?: number; keepMs?: number };
};
/** A row as this code writes it: its table says no more of these fields than that they are strings. `client.ts` promises them. */
type Written<T extends "emails" | "threads" | "tags" | "threadEvents", F> = Omit<DataModelFromSchema<typeof emailSchema>[T]["document"], keyof F> & F;
type EmailOut = Written<"emails", { status: EmailStatus }>;
type ThreadOut = Written<"threads", { status: "open" | "waiting" | "closed" | "spam" }>;
type TagOut = Written<"tags", { color: TagColor }>;
type ThreadEventOut = Written<"threadEvents", Pick<ThreadEventRecord, "kind" | "data">>;
export type SendResult = { id: GenericId<"emails">; status: EmailStatus; duplicate?: true; suppressed?: string[] };

const HEADER_NAME = /^[A-Za-z0-9-]{1,100}$/;
/**
 * Files already stored in this shard, for an inbox reply or a composed email. `link: true`: too large to attach; the
 * caller puts a download link in the text, the email carries no MIME part, and the message still holds the file.
 */
const inboxAttachmentsV = v.optional(v.array(v.object({ filename: v.string(), contentType: v.string(), file: v.file(), link: v.optional(v.boolean()) })));
type InboxAttachment = { filename: string; contentType: string; file: FileId; link?: boolean };

/** The Reply-To of an email in a thread: the token address only when the install asks for it (`replyToken`). */
const threadReplyTo = (ctx: Ctx, mb: { address: string }, thread: { token: string }) => (cfg(ctx).replyToken ? { replyTo: withPlus(mb.address, `t_${thread.token}`) } : {});

/** The MIME attachments of the email: every file not sent as a link. */
const mimeParts = (list: InboxAttachment[] | undefined) => (list ?? []).filter((a) => !a.link).map(({ filename, contentType, file }) => ({ filename, contentType, file }));

/** The stored message's attachment rows (size from the file's metadata when known). */
/** The most messages one Sent page reads past its cursor's millisecond (no mailbox sends this many in one ms). */
const SENT_MAX_FETCH = 10_000;

/** The Sent view's cursor: a message's time and id (`<at>:<id>`), opaque to callers. */
function sentCursor(m: { at: number; _id: string }): string {
  return `${m.at}:${m._id}`;
}
function parseSentCursor(raw: string | undefined): { at: number; id: string } | null {
  if (raw === undefined) return null;
  const k = raw.indexOf(":");
  const at = Number(raw.slice(0, k));
  if (k <= 0 || !Number.isFinite(at) || k === raw.length - 1) fail("ValidationError", "before: not a cursor this query gave");
  return { at, id: raw.slice(k + 1) };
}
/** Whether message `x` comes after `m` in the by_sender order (time, then creation, then id). */
function isAfter(x: { at: number; _creationTime: number; _id: string }, m: { at: number; _creationTime: number; _id: string }): boolean {
  if (x.at !== m.at) return x.at > m.at;
  if (x._creationTime !== m._creationTime) return x._creationTime > m._creationTime;
  return x._id > m._id;
}

function attachmentRows(ctx: Ctx, list: InboxAttachment[] | undefined) {
  return (list ?? []).map((a) => {
    const meta = (ctx as { storage?: { getMetadata?(f: FileId): unknown } }).storage?.getMetadata?.(a.file) as { size: number | null } | null | undefined;
    return { filename: a.filename, contentType: a.contentType, file: a.file, ...(meta?.size != null ? { size: meta.size } : {}), ...(a.link ? { link: true } : {}) };
  });
}

/**
 * `primary`, or `fallback` while the index it reads is still being backfilled (`IndexNotReady`): right after the
 * deploy that changed it (made it sparse), until the shard's backfill ends. `fallback` gives the same answer, slower.
 */
function whileBackfilling<T>(primary: () => T, fallback: () => T): T {
  try {
    return primary();
  } catch (e) {
    if ((e as EmberError).code !== "IndexNotReady") throw e;
    return fallback();
  }
}

/** `read()`, or undefined while the index it reads is still being backfilled. */
const ifReady = <T>(read: () => T): T | undefined => whileBackfilling<T | undefined>(read, () => undefined);

/**
 * A thread's emails in `status`, soonest `sendAt` first, by the sparse `by_thread_status` (only emails of a thread are
 * in it); while it backfills after the upgrade, the emails in that status (`by_status`, the same order) filtered.
 */
function threadEmails(ctx: Pick<ReadCtx, "db">, threadId: string, status: EmailStatus): EmailDoc[] {
  return whileBackfilling(
    () => ctx.db.query("emails").withIndex("by_thread_status", (q) => q.eq("threadId", threadId).eq("status", status)).collect(),
    () => ctx.db.query("emails").withIndex("by_status", (q) => q.eq("status", status)).filter((q) => q.eq(q.field("threadId"), threadId)).collect(),
  ) as EmailDoc[];
}

const RESERVED_HEADERS = new Set(["from", "to", "cc", "bcc", "subject", "reply-to", "content-type", "mime-version", "content-transfer-encoding"]);

/** What a thread's message needs of the email it is for (`appendOutbound`), before that email's row is written. */
type SentEmail = { _id: GenericId<"emails">; status: EmailStatus; sendAt: number; threadId?: string };

/**
 * `link`: a send from a thread (`reply` / `compose`) inserts the thread's message for the new email and returns its
 * id; it is stored on the email (`threadMessageId`). The email is written once, with its job and that message
 * (`insert(table, (id) => doc)`): no insert and then a patch.
 */
function doSend(ctx: Ctx, a: SendInput, link?: (email: SentEmail) => GenericId<"messages">): SendResult {
  const project = a.project ?? "default";
  if (a.idempotencyKey !== undefined) {
    if (!a.idempotencyKey || a.idempotencyKey.length > 256) fail("ValidationError", "idempotencyKey must be 1..256 characters");
    const key = a.idempotencyKey;
    // `by_project_key` is sparse (only emails with a key): while it backfills after the upgrade that made it so, the
    // project's emails filtered by the key stand in.
    const prev = whileBackfilling(
      () => ctx.db.query("emails").withIndex("by_project_key", (q) => q.eq("project", project).eq("idempotencyKey", key)).first(),
      () => ctx.db.query("emails").withIndex("by_project", (q) => q.eq("project", project)).filter((q) => q.eq(q.field("idempotencyKey"), key)).first(),
    );
    if (prev) return { id: prev._id, status: prev.status as EmailStatus, duplicate: true };
  }
  let from: EmailAddress, to: EmailAddress[], cc: EmailAddress[], bcc: EmailAddress[], replyTo: EmailAddress | undefined;
  try {
    from = parseAddress(a.from);
    to = parseAddressList(a.to);
    cc = parseAddressList(a.cc);
    bcc = parseAddressList(a.bcc);
    replyTo = a.replyTo ? parseAddress(a.replyTo) : undefined;
  } catch (e) {
    return fail("ValidationError", (e as Error).message);
  }
  if (!to.length) fail("ValidationError", "to: at least one recipient");
  if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) fail("ValidationError", `at most ${MAX_RECIPIENTS} recipients (to + cc + bcc)`);
  if (!a.template && !a.subject) fail("ValidationError", "subject is required (or a template)");
  if (!a.template && a.html === undefined && a.text === undefined) fail("ValidationError", "html or text is required (or a template)");
  if ((a.subject ?? "").length > 998) fail("ValidationError", "subject: at most 998 characters");
  for (const [k, val] of Object.entries(a.headers ?? {})) {
    if (!HEADER_NAME.test(k) || RESERVED_HEADERS.has(k.toLowerCase())) fail("ValidationError", `header ${k}: use the API field instead`);
    if (/[\r\n]/.test(val) || val.length > 2048) fail("ValidationError", `header ${k}: invalid value`);
  }
  const sensitive = a.sensitive && sensitiveOf(a);
  if (a.template && !ctx.db.query("templates").withIndex("by_project_name", (q) => q.eq("project", project).eq("name", a.template!.name)).first()) {
    fail("ValidationError", `template ${a.template.name} not found`);
  }
  // Suppressions: drop suppressed recipients; a suppressed address is never stored in a field that is delivered.
  // Every To suppressed: the remaining Cc become the To (they were visible recipients already). Bcc are never
  // promoted (that would show them to each other), so with only Bcc left — or nobody — the email is "suppressed"
  // (not sent, not counted).
  const { to: toK, cc: ccK, bcc: bccK, dropped } = withoutSuppressed(ctx, project, to, cc, bcc);
  const allSuppressed = toK.length === 0;
  const c = cfg(ctx);
  if (c.rateLimit && !allSuppressed) {
    const r = ctx.runMutation(unsafeRef<"mutation">("@rateLimit/lib:limit"), {
      name: "send",
      key: project,
      config: { kind: "token bucket", rate: c.rateLimit.rate, period: c.rateLimit.period, ...(c.rateLimit.capacity !== undefined ? { capacity: c.rateLimit.capacity } : {}) },
    }) as { ok: boolean; retryAfter?: number };
    if (!r.ok) throw new EmberError("RateLimited", `rate limit for project ${project}: retry after ${Math.ceil((r.retryAfter ?? 0) / 1000)} s`);
  }
  const sendAt = Math.max(ctx.now, a.sendAt ?? ctx.now);
  const status: EmailStatus = allSuppressed ? "suppressed" : sendAt > ctx.now ? "scheduled" : "queued";
  // What the email says and to whom. Of a sensitive one it goes into a row of its own, which is emptied when the send ends.
  const content = {
    to: toK,
    ...(ccK.length ? { cc: ccK } : {}),
    ...(bccK.length ? { bcc: bccK } : {}),
    ...(replyTo ? { replyTo } : {}),
    subject: a.subject ?? "",
    ...(a.html !== undefined ? { html: a.html } : {}),
    ...(a.text !== undefined ? { text: a.text } : {}),
    ...(a.headers && Object.keys(a.headers).length ? { headers: a.headers } : {}),
    ...(a.attachments?.length ? { attachments: a.attachments } : {}),
    ...(a.template ? { template: { name: a.template.name, data: a.template.data ?? {} } } : {}),
  };
  const id = ctx.db.insert("emails", (id) => {
    const row = !!sensitive && hideContent(ctx, id, project, sendAt, sensitive, allSuppressed ? null : content);
    const jobId = allSuppressed ? undefined : ctx.scheduler.runAt(sendAt, "lib:deliver", { emailId: id });
    const threadMessageId = link?.({ _id: id, status, sendAt, ...(a.threadId ? { threadId: a.threadId } : {}) });
    return {
    project,
    from,
    ...(row ? { to: [], subject: "", ...(a.template ? { template: { name: a.template.name, data: {} } } : {}) } : content),
    ...(a.tags ? { tags: a.tags } : {}),
    ...(a.idempotencyKey !== undefined ? { idempotencyKey: a.idempotencyKey } : {}),
    ...(dropped.length && !row ? { suppressed: dropped } : {}),
    ...(a.threadId ? { threadId: a.threadId } : {}),
    status,
    sendAt,
    attempts: 0,
    ...(jobId !== undefined ? { jobId } : {}),
    ...(threadMessageId !== undefined ? { threadMessageId } : {}),
    };
  });
  return { id, status, ...(dropped.length ? { suppressed: dropped } : {}) };
}

// ------------------------------------------------------------------------------------------------ sensitive sends

const HOUR = 3_600_000;
/**
 * What one `lib:sweepSensitive` run does at most: rows it looks at, events it deletes, and characters of content it reads
 * (each content is read twice and is 2 MiB at most, and a transaction reads 16 MiB). It goes on at once in another run.
 */
const SENSITIVE_BATCH = 100;
const SENSITIVE_EVENTS = 500;
const SENSITIVE_CHARS = 2 * 1024 * 1024;
/** A send that may have left: how long since its claim its email stays at least, for a `finish` that comes late. */
const LATE_FINISH_MS = HOUR;
/** How long an event of no email that is known waits for the `finish` of a sensitive one. */
const UNMATCHED_EVENT_MS = DAY;
/** After the email's row is gone, how long since it was sent its provider id is known: a complaint may take weeks. */
const LATE_EVENTS_MS = 30 * DAY;
/** What stands for a provider's error text, which may repeat the recipient. */
const NOT_KEPT = "not kept (a sensitive email)";

type SensitiveDoc = DataModelFromSchema<typeof emailSchema>["sensitive"]["document"];
type SensitiveContent = NonNullable<SensitiveDoc["content"]>;

function sensitiveOf(a: SendInput): { deliverWithinMs: number; keepMs: number } {
  const o = a.sensitive === true ? {} : a.sensitive!;
  // A thread keeps its messages, and its timeline names recipients.
  if (a.threadId !== undefined) fail("ValidationError", "sensitive: not for an email of a thread");
  const ms = (name: "deliverWithinMs" | "keepMs", def: number, min: number, max: number) => {
    const x = o[name] ?? def;
    if (!Number.isInteger(x) || x < min || x > max) fail("ValidationError", `sensitive.${name}: a whole number of ms, ${min} to ${max}`);
    return x;
  };
  return { deliverWithinMs: ms("deliverWithinMs", HOUR, 1000, 7 * DAY), keepMs: ms("keepMs", DAY, 0, 365 * DAY) };
}

/** The `sensitive` row of a new email, with its content (null: it ended at once, every recipient being suppressed). */
function hideContent(ctx: Ctx, emailId: GenericId<"emails">, project: string, sendAt: number, o: { deliverWithinMs: number; keepMs: number }, content: Omit<SensitiveContent, "deadline"> | null): true {
  const at = content ? sendAt + o.deliverWithinMs : ctx.now + o.keepMs;
  armJob(ctx, "sensitive", at);
  ctx.db.insert("sensitive", { emailId, project, keepMs: o.keepMs, at, ...(content ? { content: { ...content, deadline: at } } : {}) });
  return true;
}

/** The `sensitive` row of an email; null when it is none. Only an email with no `to` can have one, so any other costs no read. */
function sensitiveRow(ctx: Pick<ReadCtx, "db">, e: { _id: GenericId<"emails">; to?: unknown[] }): SensitiveDoc | null {
  return e.to?.length ? null : (ctx.db.query("sensitive").withIndex("by_email", (q) => q.eq("emailId", e._id)).first() as SensitiveDoc | null);
}

/** Whether the content of an email is not to be shown. (One that waits is not looked up: no other waits with no `to`.) */
function isSensitive(ctx: Pick<ReadCtx, "db">, e: { _id: GenericId<"emails">; to?: unknown[]; status: string }): boolean {
  return !e.to?.length && (WAITING.has(e.status) || ifReady(() => sensitiveRow(ctx, e)) !== null);
}
const WAITING: ReadonlySet<string> = new Set(["scheduled", "queued", "sending"]);

/** About how much of a transaction's reads a value is, as it is stored: in JSON. */
function weight(x: unknown): number {
  if (typeof x === "string") return JSON.stringify(x).length;
  if (x instanceof ArrayBuffer) return x.byteLength;
  if (!x || typeof x !== "object") return 8;
  return Object.entries(x).reduce((n, [k, y]) => n + k.length + weight(y), 0);
}

/**
 * An email that ended (for good: the caller wrote its status): what a sensitive one held goes, in the same transaction.
 * `unknown`: it was being sent, and nobody said how that went. (While the index is filled in again nothing is found: the
 * content goes at its deadline then, by `lib:sweepSensitive`.)
 */
function forget(ctx: Ctx, e: EmailDoc, row = ifReady(() => sensitiveRow(ctx, e)), unknown = false): void {
  if (!row?.content) return;
  const at = Math.max(ctx.now + row.keepMs, unknown ? (e.claimedAt ?? 0) + LATE_FINISH_MS : 0);
  ctx.db.patch(row._id, { content: undefined, at });
  armJob(ctx, "sensitive", at);
}

/** What is stored of a delivery event of a sensitive email: no recipient, no text of a server, no payload. */
function bareEvent(ev: Pick<DeliveryEvent, "eventId" | "messageId" | "type"> & { recipient?: string | null | undefined }) {
  // An event without an id of its own is given one that names the recipient (`parseDeliveryEvent`). What stands for it still
  // tells two recipients apart.
  const named = !!ev.recipient && ev.eventId.toLowerCase().includes(ev.recipient.toLowerCase());
  return { eventId: named ? `${ev.messageId}:${ev.type}:${sha256Hex(ev.eventId.toLowerCase()).slice(0, 16)}` : ev.eventId, recipient: undefined, reason: undefined, raw: {} };
}

/** Rows written before `finish` gave the email its provider id: linked to it, and applied as `applyEvent` would have. */
function applyEarlyEvents(ctx: Ctx, emailId: GenericId<"emails">, messageId: string, hidden: boolean): void {
  for (const ev of ctx.db.query("events").withIndex("by_message", (q) => q.eq("messageId", messageId)).collect()) {
    if (ev.emailId) continue;
    const type = ev.type as DeliveryEvent["type"];
    ctx.db.patch(ev._id, { emailId, ...(hidden ? bareEvent({ ...ev, type }) : {}) });
    // (What is done with it needs the recipient, for the suppression and the app's hook. Only the stored row is stripped.)
    applyToEmail(ctx, ctx.db.get(emailId)! as EmailDoc, { type, recipient: ev.recipient ?? null, at: ev.at, ...(ev.bounceType ? { bounceType: ev.bounceType as "soft" | "hard" } : {}) });
  }
}

/** The event id of a bounce that the answer to the send said (it names no recipient: a sensitive email keeps it as it is). */
const saidBounce = (messageId: string, recipient: string) => `${messageId}:bounced:${sha256Hex(recipient).slice(0, 16)}`;

/**
 * Bounces that the answer to the send said, as events `applyEarlyEvents` takes. Not one whose own event is here already
 * (with its recipient, of a sensitive email too: it is stripped only once `finish` has said whose event it is).
 */
function storeSaidBounces(ctx: Ctx, messageId: string, recipients: string[]): void {
  if (!recipients.length) return;
  const known = new Set(ctx.db.query("events").withIndex("by_message", (q) => q.eq("messageId", messageId)).collect().filter((ev) => ev.type === "bounced" && ev.bounceType !== "soft").map((ev) => ev.recipient));
  for (const recipient of new Set(recipients.map((r) => r.trim().toLowerCase()))) {
    if (!recipient || known.has(recipient)) continue;
    ctx.db.insert("events", { eventId: saidBounce(messageId, recipient), messageId, type: "bounced", recipient, terminal: true, at: ctx.now, receivedAt: ctx.now, bounceType: "hard", raw: {} });
  }
}

/** The row that a sensitive email left for the late events of its provider id. */
function goneEmail(ctx: Ctx, messageId: string): SensitiveDoc | null {
  return (ifReady(() => ctx.db.query("sensitive").withIndex("by_message", (q) => q.eq("messageId", messageId)).first()) ?? null) as SensitiveDoc | null;
}

/**
 * Whether there is a sensitive send, or was one in the last 30 days. The rows of unmatched events are none: with them the
 * rule would keep itself alive. (Those are due within a day, so any other that stays longer is found before them.)
 */
function sensitiveUsed(ctx: Ctx): boolean {
  return ifReady(() => ctx.db.query("sensitive").withIndex("by_at").order("desc").filter((q) => q.eq(q.field("event"), undefined)).first()) !== null;
}

/**
 * `lib:sweepSensitive`: what is due of the `sensitive` rows (see the table), one after another. Armed for the earliest one;
 * `lib:maintain` arms it too. Returns how many it looked at.
 */
function sweepSensitive(ctx: Ctx): number {
  const first = () => ctx.db.query("sensitive").withIndex("by_at").first() as SensitiveDoc | null;
  let next = ifReady(first);
  if (next === undefined) return afterSweep(ctx, "sensitive", ctx.now + MAINTAIN_RETRY_MS), 0;
  let n = 0;
  let events = SENSITIVE_EVENTS;
  let chars = SENSITIVE_CHARS;
  for (; next && next.at <= ctx.now && n < SENSITIVE_BATCH && events > 0 && chars > 0; next = first()) {
    n++;
    const row: SensitiveDoc = next;
    chars -= weight(row.content);
    if (row.event) {
      // Of no email that came to be known since: it may be of a sensitive send whose `finish` never came.
      const ev = ctx.db.get(row.event);
      chars -= weight(ev);
      if (ev && !ev.emailId) {
        // (One that came while `by_message` could not be read may be of an email that is gone.)
        const gone = goneEmail(ctx, ev.messageId);
        if (gone) suppressBy(ctx, gone.project, ev as unknown as LinkedEvent);
        ctx.db.delete(ev._id);
      }
      ctx.db.delete(row._id);
      continue;
    }
    const e = row.emailId ? (ctx.db.get(row.emailId) as EmailDoc | null) : null;
    if (!e) {
      ctx.db.delete(row._id);
      continue;
    }
    if (row.content) {
      const sending = e.status === "sending";
      if (sending && (e.claimedAt ?? 0) > ctx.now - LEASE_MS) {
        ctx.db.patch(row._id, { at: e.claimedAt + LEASE_MS });
        continue;
      }
      // (One that ended under a release that does not know this table keeps its end.)
      if (WAITING.has(e.status)) {
        if (e.jobId) ctx.scheduler.cancel(e.jobId);
        ctx.db.patch(e._id, { status: "failed", error: sending ? DELIVERY_UNKNOWN : EXPIRED });
      }
      forget(ctx, e, row, sending);
      continue;
    }
    const some = ctx.db.query("events").withIndex("by_email", (q) => q.eq("emailId", e._id)).take(events);
    for (const x of some) ctx.db.delete(x._id);
    events -= some.length;
    if (events <= 0) break; // there may be more of them: the row is still due
    ctx.db.delete(e._id);
    const until = (e.sentAt ?? e.claimedAt ?? 0) + LATE_EVENTS_MS;
    const mayHaveLeft = e.messageId || e.error?.code === DELIVERY_UNKNOWN.code;
    if (mayHaveLeft && until > ctx.now) ctx.db.patch(row._id, { emailId: undefined, ...(e.messageId ? { messageId: e.messageId } : {}), at: until });
    else ctx.db.delete(row._id);
  }
  afterSweep(ctx, "sensitive", next ? next.at : null);
  return n;
}

/** Builds the provider message from an email row (template rendered, attachments read). */
async function outbound(ctx: ActCtx, e: EmailDoc): Promise<OutboundMessage> {
  let subject = e.subject as string;
  let html = e.html as string | undefined;
  let text = e.text as string | undefined;
  if (e.template) {
    type Tpl = (StoredTemplate & { layout?: LayoutOptions }) | null;
    const claimed = (e as Record<string, unknown>)[CLAIMED_TEMPLATE] as Tpl | undefined;
    const t = claimed !== undefined ? claimed : ((await ctx.runQuery(unsafeRef<"query">("lib:templateFor"), { project: e.project, name: e.template.name })) as Tpl);
    if (!t) throw new TransportError(`template ${e.template.name} not found`, "E_TEMPLATE", true);
    const layout = t.layout ?? cfg(ctx).layout;
    const r = renderStored({ ...t, ...(layout ? { layout } : {}) }, (e.template.data ?? {}) as Record<string, unknown>);
    subject = subject || r.subject;
    html = r.html;
    text = r.text;
  } else if (html !== undefined && text === undefined) text = htmlToText(html);
  // Attachments read from files concurrently (in their order).
  const attachments: OutboundAttachment[] = await Promise.all(
    ((e.attachments ?? []) as Array<{ filename: string; contentType: string; file: FileId; contentId?: string; inline?: boolean }>).map(async (a) => {
      const f = await ctx.storage.get(a.file);
      if (!f) throw new TransportError(`attachment ${a.filename} is not stored`, "E_ATTACHMENT", true);
      const bytes = new Uint8Array(await new Response(f.body).arrayBuffer());
      // The base64 only for a transport that asks for it: a large file would be in memory twice.
      return { filename: a.filename, contentType: a.contentType, bytes, get content() { return base64(bytes); }, disposition: a.inline ? ("inline" as const) : ("attachment" as const), ...(a.contentId ? { contentId: a.contentId } : {}) };
    }),
  );
  return {
    from: e.from,
    to: e.to,
    ...(e.cc?.length ? { cc: e.cc } : {}),
    ...(e.bcc?.length ? { bcc: e.bcc } : {}),
    ...(e.replyTo ? { replyTo: e.replyTo } : {}),
    subject,
    ...(html !== undefined ? { html } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(e.headers ? { headers: e.headers } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

/** The transport of this install (tests and apps can override it with `setEmailTransport`). */
let transportOverride: ((ctx: { env: Record<string, unknown>; component: { config: EmailInstallConfig | undefined } }) => Transport) | null = null;
/** Replaces the outbound transport (tests, local development without Email Service). `null` restores the default. */
export function setEmailTransport(t: typeof transportOverride): void {
  transportOverride = t;
}

function transportFor(ctx: { env: Record<string, unknown>; component: { config: EmailInstallConfig | undefined } }): Transport {
  if (transportOverride) return transportOverride(ctx);
  const c = cfg(ctx);
  if (c.transport === "rest") {
    const accountId = ctx.env[c.restAccountEnv ?? "CLOUDFLARE_ACCOUNT_ID"];
    const apiToken = ctx.env[c.restTokenEnv ?? "CLOUDFLARE_API_TOKEN"];
    if (typeof accountId !== "string" || typeof apiToken !== "string") throw new TransportError("REST transport: account id / API token env vars are not set", "E_CONFIG", true);
    return restTransport({ accountId, apiToken });
  }
  const b = ctx.env[c.binding ?? "EMAIL"] as { send?: unknown } | undefined;
  if (!b || typeof b.send !== "function") throw new TransportError(`no send_email binding ${c.binding ?? "EMAIL"} on the Worker`, "E_CONFIG", true);
  return bindingTransport(b as never);
}

/** Headers Email Service refuses are dropped on the retry: threading and X- headers are kept first. */
function fallbackHeaders(h: Record<string, string> | undefined, round: number): Record<string, string> | undefined {
  if (!h) return undefined;
  if (round >= 2) return undefined;
  const keep = Object.entries(h).filter(([k]) => /^(x-|in-reply-to$|references$)/i.test(k));
  return keep.length ? Object.fromEntries(keep) : undefined;
}

/**
 * Recipients minus this project's suppressions. Every To suppressed: the remaining Cc become the To (they were
 * visible recipients already); Bcc are never promoted (that would show them to each other). An empty `to` means
 * nobody may receive the email. Used at send time and again when a delivery claims the email, so an address that
 * bounced or complained while the email waited (scheduled, or in retry backoff) is not sent to.
 */
function withoutSuppressed(ctx: Pick<ReadCtx, "db">, project: string, to: EmailAddress[], cc: EmailAddress[], bcc: EmailAddress[]) {
  const isSuppressed = (e: string) => !!ctx.db.query("suppressions").withIndex("by_project_email", (q) => q.eq("project", project).eq("email", e)).first();
  const dropped: string[] = [];
  const keep = (list: EmailAddress[]) => list.filter((x) => (isSuppressed(x.email) ? (dropped.push(x.email), false) : true));
  let toK = keep(to);
  let ccK = keep(cc);
  const bccK = keep(bcc);
  if (!toK.length && ccK.length) [toK, ccK] = [ccK, []];
  return { to: toK, cc: ccK, bcc: bccK, dropped };
}

/** The field of `lib:claim`'s answer that carries the email's stored template (null: not found). */
const CLAIMED_TEMPLATE = "_template";

async function deliver(ctx: ActCtx, emailId: string) {
  const e = (await ctx.runMutation(unsafeRef<"mutation">("lib:claim"), { emailId })) as EmailDoc | null;
  if (!e) return { skipped: true };
  const max = cfg(ctx).maxAttempts ?? 5;
  let msg: OutboundMessage;
  try {
    msg = await outbound(ctx, e);
  } catch (err) {
    const t = err instanceof TransportError ? err : new TransportError((err as Error).message, "E_RENDER", true);
    await ctx.runMutation(unsafeRef<"mutation">("lib:finish"), { emailId, outcome: "failed", error: { code: t.code, message: t.message } });
    return { failed: t.code };
  }
  const transport = transportFor(ctx);
  const dropped: string[] = [];
  for (let round = 0; ; round++) {
    try {
      const r = await transport.send(msg);
      await ctx.runMutation(unsafeRef<"mutation">("lib:finish"), { emailId, outcome: "sent", messageId: r.messageId, ...(r.bounced?.length ? { bounced: r.bounced } : {}), ...(r.suppressed?.length ? { suppressed: r.suppressed } : {}), ...(dropped.length ? { droppedHeaders: dropped } : {}) });
      return { messageId: r.messageId };
    } catch (err) {
      const t = err instanceof TransportError ? err : new TransportError((err as Error)?.message ?? String(err), "E_UNKNOWN", false);
      if (/^E_HEADER/.test(t.code) && msg.headers && round < 2) {
        const next = fallbackHeaders(msg.headers, round + 1);
        dropped.push(...Object.keys(msg.headers).filter((k) => !next || !(k in next)));
        msg = { ...msg, ...(next ? { headers: next } : {}) };
        if (!next) delete (msg as { headers?: unknown }).headers;
        continue;
      }
      const error = { code: t.code, message: t.message.slice(0, 500) };
      if (t.permanent || e.attempts >= max) await ctx.runMutation(unsafeRef<"mutation">("lib:finish"), { emailId, outcome: "failed", error });
      else await ctx.runMutation(unsafeRef<"mutation">("lib:finish"), { emailId, outcome: "retry", error, retryInMs: Math.min(3_600_000, 30_000 * 2 ** (e.attempts - 1)) });
      return { error };
    }
  }
}

// ------------------------------------------------------------------------------------------------ events

/** Rows a delivery event's email lookup reads while `by_message_id` backfills (`recentByMessageId`). */
export const EVENT_FALLBACK_ROWS = 1000;

/**
 * The email with `messageId` among the newest EVENT_FALLBACK_ROWS, in pages (stops at the match). Not there and the
 * table has older emails: `IndexNotReady`, so the event batch is retried (once the index is ready it finds any email)
 * instead of scanning the whole table per event or recording the event without its email.
 */
function recentByMessageId(ctx: Ctx, messageId: string): EmailDoc | null {
  let cursor: string | null = null;
  for (let read = 0; read < EVENT_FALLBACK_ROWS; ) {
    const r: { page: EmailDoc[]; isDone: boolean; continueCursor: string } = ctx.db
      .query("emails")
      .order("desc")
      .paginate({ numItems: Math.min(100, EVENT_FALLBACK_ROWS - read), cursor });
    const hit = r.page.find((x) => x.messageId === messageId);
    if (hit) return hit;
    if (r.isDone) return null;
    read += r.page.length;
    cursor = r.continueCursor;
  }
  throw new EmberError("IndexNotReady", `email: by_message_id is still backfilling and ${messageId} is not among the newest ${EVENT_FALLBACK_ROWS} emails (the event is retried)`);
}

function seenAgain(ctx: Ctx, seen: { _id: GenericId<"events">; duplicates?: number }) {
  ctx.db.patch(seen._id, { duplicates: (seen.duplicates ?? 0) + 1 });
  return { duplicate: true };
}

/** Hard bounces and complaints suppress the recipient for the project. `source`: the email, when there is still one. */
function suppressBy(ctx: Ctx, project: string, ev: LinkedEvent, source?: string): void {
  const hard = (ev.type === "bounced" && ev.bounceType !== "soft") || ev.type === "complained";
  if (!hard || !ev.recipient) return;
  const recipient = ev.recipient;
  const prev = ctx.db.query("suppressions").withIndex("by_project_email", (q) => q.eq("project", project).eq("email", recipient)).first();
  if (!prev) ctx.db.insert("suppressions", { project, email: recipient, reason: ev.type === "complained" ? "complaint" : "hard_bounce", ...(source !== undefined ? { source } : {}), at: ctx.now });
}

/** `used`: `sensitiveUsed`, asked once for a batch. */
function applyEvent(ctx: Ctx, ev: DeliveryEvent, used: () => boolean) {
  const seen = ctx.db.query("events").withIndex("by_event", (q) => q.eq("eventId", ev.eventId)).first();
  if (seen) return seenAgain(ctx, seen);
  // While the sparse `by_message_id` backfills (after the upgrade): the newest emails first (an event is about a
  // recent email), at most EVENT_FALLBACK_ROWS of them; older than that, the batch fails and the queue retries it.
  const e = whileBackfilling(
    () => ctx.db.query("emails").withIndex("by_message_id", (q) => q.eq("messageId", ev.messageId)).first(),
    () => recentByMessageId(ctx, ev.messageId),
  ) as EmailDoc | null;
  if (!e) {
    // A sensitive email whose row is gone: the event counts for the suppressions, and nothing of it is stored.
    const gone = goneEmail(ctx, ev.messageId);
    if (gone) return suppressBy(ctx, gone.project, ev), { forgotten: true };
  }
  const kept = e && isSensitive(ctx, e as EmailDoc & { status: string }) ? { ...ev, ...bareEvent(ev) } : ev;
  if (kept.eventId !== ev.eventId) {
    const before = ctx.db.query("events").withIndex("by_event", (q) => q.eq("eventId", kept.eventId)).first();
    if (before) return seenAgain(ctx, before);
  }
  const doc = {
    eventId: kept.eventId,
    ...(e ? { emailId: e._id } : {}),
    messageId: ev.messageId,
    type: ev.type,
    ...(kept.recipient ? { recipient: kept.recipient } : {}),
    terminal: ev.terminal,
    at: ev.at,
    receivedAt: ctx.now,
    ...(kept.reason ? { reason: kept.reason } : {}),
    ...(ev.bounceType ? { bounceType: ev.bounceType } : {}),
    ...(ev.smtpStatus ? { smtpStatus: ev.smtpStatus } : {}),
    raw: kept.raw,
  };
  if (e && ev.type === "bounced" && ev.bounceType !== "soft" && ev.recipient) {
    // The answer to the send said this bounce, and it was applied then: its event only brings the details.
    const said = ctx.db.query("events").withIndex("by_event", (q) => q.eq("eventId", saidBounce(ev.messageId, ev.recipient!))).first();
    if (said) return ctx.db.patch(said._id, doc), { duplicate: true };
  }
  const id = ctx.db.insert("events", doc);
  if (!e) {
    // It may be of a sensitive send whose `finish` has not come: then that strips it, and if none comes it is deleted.
    if (used()) {
      const at = ctx.now + UNMATCHED_EVENT_MS;
      ctx.db.insert("sensitive", { event: id, project: "", keepMs: 0, at });
      armJob(ctx, "sensitive", at);
    }
    return { unknown: true };
  }
  return { status: applyToEmail(ctx, e, ev) };
}

type LinkedEvent = Pick<DeliveryEvent, "type" | "recipient" | "at" | "bounceType">;

/**
 * What an event does to its email: status (forward-only), suppression on a hard bounce or complaint, and the app's
 * onEvent hook. Shared by `applyEvent` and by `finish` for events that arrived before the send was recorded, so a
 * racing bounce or complaint still suppresses the address.
 */
function applyToEmail(ctx: Ctx, e: EmailDoc, ev: LinkedEvent): EmailStatus {
  const status = nextStatus(e.status as EmailStatus, ev.type);
  ctx.db.patch(e._id, { status, lastEventAt: Math.max(e.lastEventAt ?? 0, ev.at) });
  deliveryEvent(ctx, e, e.status, status, { ...(ev.recipient ? { recipient: ev.recipient } : {}), ...(ev.bounceType ? { bounceType: ev.bounceType } : {}) });
  suppressBy(ctx, e.project, ev, e._id);
  const hook = cfg(ctx).hooks?.onEvent;
  if (hook) {
    try {
      ctx.runMutation(unsafeRef<"mutation">(named(hook)), { emailId: e._id, project: e.project, type: ev.type, status, recipient: ev.recipient, tags: e.tags ?? {} });
    } catch (err) {
      console.error(`ember email: onEvent hook failed for ${e._id}: ${(err as Error).message}`);
    }
  }
  return status;
}

// ------------------------------------------------------------------------------------------------ sender rules

/** `senderRules.mailbox` of a rule for every mailbox. */
const ALL_MAILBOXES = "*";
const MAX_RULES = 5000;
const NOTE_MAX = 200;

type SenderRuleDoc = { _id: GenericId<"senderRules">; mailbox: string; pattern: string; kind: string; action: SenderAction; note?: string; author?: string; createdAt: number; updatedAt: number; hits: number; lastHitAt?: number };
export type SenderRule = Omit<SenderRuleDoc, "mailbox"> & { _creationTime?: number; mailbox: string | null };
/** A screening decision: the rule that decided and which of the message's senders it matched. */
export type SenderVerdict = { action: SenderAction; rule: SenderRule; sender: "from" | "replyTo" | "envelope"; email: string };

/**
 * What `hooks.onRoute` gets: the envelope recipient in lower case, a plus tag included (`support+x@…`), and the mailbox it
 * was routed to: the one with that address, else the catch-all of its domain.
 */
export type InboundRouteInput = { to: string; mailbox: string };

/** The answer of `hooks.onRoute`: `{ reject: true }` refuses the message; `null` (or nothing) lets it go on. */
export type InboundRouteVerdict = { reject: boolean } | null;

/**
 * What `hooks.onScreen` gets (as `{ message }`): an inbound message after routing and the sender rules, before
 * anything is stored. Only messages no sender rule decided reach it (an allowed sender that passed DMARC, a blocked
 * one and a refused one never do). Attachments come without their content.
 */
export type InboundScreenInput = {
  mailbox: string;
  /** The envelope recipient (the address the message was routed by). */
  recipient: string;
  envelopeFrom: string;
  from: EmailAddress;
  replyTo?: EmailAddress;
  to: EmailAddress[];
  cc: EmailAddress[];
  subject: string;
  text: string;
  html?: string;
  truncated: boolean;
  attachments: Array<{ filename: string; contentType: string; size: number; inline: boolean }>;
  auth: AuthResults;
  autoSubmitted: boolean;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  /** The message's headers as written, top first (at most 100, each value cut at 2000 characters, 20 000 in all). */
  headers: Array<{ key: string; value: string }>;
};

/**
 * The answer of `hooks.onScreen`: `spam` files the message as spam (a new conversation in Spam, no auto-reply; the
 * message's `spam` says `{ reason: "filter", category, score, signals }`), `reject` refuses it before anything is
 * stored. `null` (or anything else): filed as usual. `category` (e.g. "phishing") and `signals` (why) are the app's
 * words, kept for its clients, IN CLEAR on the message even when it is sealed (`zeroAccess`): never quote the
 * message's content in them.
 */
export type InboundScreenVerdict = { action: "spam" | "reject"; category: string; score?: number; signals?: string[] } | null;

const SCREEN_TIMEOUT_MS = 5000;
const MIN_SCREEN_TIMEOUT_MS = 100;

/** The hook's answer as the component keeps it (or null): unknown shapes and oversized fields are dropped. */
export function screenVerdictOf(x: unknown): Exclude<InboundScreenVerdict, null> | null {
  if (!x || typeof x !== "object") return null;
  const r = x as Record<string, unknown>;
  if (r.action !== "spam" && r.action !== "reject") return null;
  const category = typeof r.category === "string" && r.category.trim() ? r.category.trim().slice(0, 64) : "filter";
  const score = typeof r.score === "number" && Number.isFinite(r.score) ? r.score : undefined;
  const signals = Array.isArray(r.signals) ? r.signals.filter((s): s is string => typeof s === "string" && !!s).slice(0, 20).map((s) => s.slice(0, 120)) : undefined;
  return { action: r.action, category, ...(score !== undefined ? { score } : {}), ...(signals?.length ? { signals } : {}) };
}

const ruleView = (r: SenderRuleDoc): SenderRule => ({ ...r, mailbox: r.mailbox === ALL_MAILBOXES ? null : r.mailbox });

/**
 * Every rule that matches `email` for `mailbox`, most specific first: the address before its domain, a subdomain
 * before its parent; at the same pattern, the mailbox's own rule before the rule for every mailbox.
 */
function rulesMatching(ctx: Ctx, mailbox: string, email: string): SenderRuleDoc[] {
  const out: SenderRuleDoc[] = [];
  for (const pattern of senderCandidates(email)) {
    for (const scope of [mailbox, ALL_MAILBOXES]) {
      const r = ctx.db.query("senderRules").withIndex("by_pattern", (q) => q.eq("pattern", pattern).eq("mailbox", scope)).first();
      if (r) out.push(r as SenderRuleDoc);
    }
  }
  return out;
}

type ScreenArgs = { mailbox: string; from: string; replyTo?: string; envelopeFrom?: string; dmarc?: string };

/**
 * What the sender rules say about a message. The From's most specific rule decides when it is `allow` and the From
 * passed DMARC (anyone can write a From; an allow must not be spoofable). Otherwise the strongest block among the
 * From, Reply-To and envelope sender (each by its most specific non-allow rule): `reject` over `spam`. Null: no rule.
 */
function screen(ctx: Ctx, a: ScreenArgs): SenderVerdict | null {
  // From, Reply-To and the envelope sender are often one address: its rules are looked up once.
  const seen = new Map<string, SenderRuleDoc[]>();
  const matching = (email: string) => {
    const k = email.toLowerCase();
    let r = seen.get(k);
    if (!r) seen.set(k, (r = rulesMatching(ctx, a.mailbox, email)));
    return r;
  };
  const fromRules = matching(a.from);
  const top = fromRules[0];
  if (top?.action === "allow" && a.dmarc === "pass") return { action: "allow", rule: ruleView(top), sender: "from", email: a.from.toLowerCase() };
  let best: SenderVerdict | null = null;
  const senders: Array<[SenderVerdict["sender"], string | undefined, SenderRuleDoc[] | null]> = [
    ["from", a.from, fromRules],
    ["replyTo", a.replyTo, null],
    ["envelope", a.envelopeFrom, null],
  ];
  for (const [sender, email, known] of senders) {
    if (!email) continue;
    const r = (known ?? matching(email)).find((x) => x.action !== "allow");
    if (!r) continue;
    if (!best || (r.action === "reject" && best.action !== "reject")) best = { action: r.action, rule: ruleView(r), sender, email: email.toLowerCase() };
  }
  return best;
}

/**
 * Whether any sender rule could apply to `mailbox` (its own or one for every mailbox): one aggregate read each, so
 * a mailbox without rules skips screening. True while the aggregate is still being built (screen as before).
 */
function hasRules(ctx: Pick<Ctx, "db">, mailbox: string): boolean {
  try {
    const n = (k: string) => ctx.db.aggregate("senderRules", "per_mailbox").get([k])?.count ?? 0;
    return n(mailbox) > 0 || n(ALL_MAILBOXES) > 0;
  } catch (e) {
    if ((e as EmberError).code === "IndexNotReady") return true;
    throw e;
  }
}

function countHit(ctx: Ctx, ruleId: GenericId<"senderRules">) {
  const r = ctx.db.get(ruleId);
  if (r) ctx.db.patch(r._id, { hits: r.hits + 1, lastHitAt: ctx.now });
}

function scopeOf(ctx: Ctx, mailbox: string | null | undefined): string {
  if (mailbox === null || mailbox === undefined) return ALL_MAILBOXES;
  const mb = ctx.db.query("mailboxes").withIndex("by_name", (q) => q.eq("name", mailbox)).first();
  if (!mb) fail("NotFound", `mailbox ${mailbox} not found`);
  return mailbox;
}

function patternOf(input: string) {
  try {
    return senderPattern(input);
  } catch (e) {
    return fail("ValidationError", (e as Error).message);
  }
}

// ------------------------------------------------------------------------------------------------ inbound

const THREAD_WINDOW = 30 * DAY;

/** The catch-all mailbox of `domain`, if one is set. */
function catchAllOf(ctx: Ctx, domain: string): { name: string; address: string } | null {
  return (ctx.db.query("mailboxes").collect() as Array<{ name: string; address: string; catchAll?: boolean }>).find((m) => m.catchAll && domainOf(m.address) === domain) ?? null;
}

function routeOf(ctx: Ctx, to: string): { mailbox: string; tag: string | null } | null {
  const { base, tag } = splitPlus(to.toLowerCase());
  const m = ctx.db.query("mailboxes").withIndex("by_address", (q) => q.eq("address", base)).first();
  if (m) return { mailbox: m.name, tag };
  // No mailbox has that address: its domain's catch-all takes it (the address it was sent to stays in its To).
  const all = catchAllOf(ctx, domainOf(base));
  return all ? { mailbox: all.name, tag: null } : null;
}

function token(ctx: Ctx): string {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  let s = "";
  for (let i = 0; i < 12; i++) s += abc[Math.floor(ctx.random() * abc.length)];
  return s;
}

type IngestArgs = {
  mailbox: string;
  tag?: string;
  envelopeFrom: string;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  /** As written (see `messages.messageIdRaw`); older callers omit them and the lowercased ids are used. */
  messageIdRaw?: string;
  referencesRaw?: string[];
  from: EmailAddress;
  replyTo?: EmailAddress;
  to: EmailAddress[];
  cc: EmailAddress[];
  subject: string;
  text: string;
  html?: string;
  truncated: boolean;
  raw?: FileId;
  attachments: Array<{ filename: string; contentType: string; file: FileId; size?: number; contentId?: string; inline?: boolean }>;
  droppedAttachments: number;
  auth: { spf: string; dkim: string; dmarc: string };
  autoSubmitted: boolean;
  date?: number;
  /** `hooks.onScreen` said spam (a reject never gets here). */
  screen?: { category: string; score?: number; signals?: string[] };
  /**
   * Zero-access (`config.zeroAccess`): the content sealed to the scope's public key (an `hpke-*` envelope bound to
   * `id`, the message's id); `subject`, `text` and `html` are then empty and the files placeholders.
   */
  sealed?: unknown;
  id?: string;
};

function ingest(ctx: Ctx, a: IngestArgs) {
  const mb = ctx.db.query("mailboxes").withIndex("by_name", (q) => q.eq("name", a.mailbox)).first();
  if (!mb) fail("NotFound", `mailbox ${a.mailbox} not found`);
  // Redelivery of the same message: nothing new.
  if (a.messageId) {
    const dup = ctx.db.query("messages").withIndex("by_message_id", (q) => q.eq("mailbox", a.mailbox).eq("messageIdHeader", a.messageId)).first();
    if (dup) return { duplicate: true, threadId: dup.threadId, messageId: dup._id };
  }
  const contact = (a.replyTo ?? a.from).email;
  const key = subjectKey(a.subject);
  // Sender rules: a blocked sender (`spam`, or `reject` added after the email() hook checked) is filed as spam, in a
  // spam conversation (never into one that is not); an allowed one skips the per-hour limit.
  const verdict = hasRules(ctx, a.mailbox) ? screen(ctx, { mailbox: a.mailbox, from: a.from.email, ...(a.replyTo ? { replyTo: a.replyTo.email } : {}), envelopeFrom: a.envelopeFrom, dmarc: a.auth.dmarc }) : null;
  const blocked = verdict !== null && verdict.action !== "allow";
  // The app's filter (hooks.onScreen) said spam, and no rule decided since (an allow added meanwhile wins).
  const filtered = !verdict && !!a.screen;
  // Threading, in order: (1) the plus-address token (trusted from any sender); (2) In-Reply-To/References when
  // DMARC passed and the sender is the thread's contact; (3) same contact + subject, recent, not closed/spam.
  let thread: any = null;
  // Found by contact + subject only (step 3): anyone can write a From or a Reply-To.
  let bySubject = false;
  if (a.tag?.startsWith("t_")) thread = ctx.db.query("threads").withIndex("by_token", (q) => q.eq("token", a.tag!.slice(2))).first();
  if (thread && thread.mailbox !== a.mailbox) thread = null;
  if (!thread) {
    for (const ref of [a.inReplyTo, ...a.references.slice().reverse()].filter(Boolean) as string[]) {
      const m = ctx.db.query("messages").withIndex("by_message_id", (q) => q.eq("mailbox", a.mailbox).eq("messageIdHeader", ref)).first();
      if (!m) continue;
      const t = ctx.db.get(m.threadId);
      if (!t) continue;
      // An answer to an email this mailbox sent: its Message-ID went only to that email's recipients, so it joins
      // when the sender is the contact or one of them, DMARC or not (forwarders break DMARC). A reference to an
      // inbound message is public (anyone in the conversation has it): DMARC must pass and the From be the contact.
      // Who sent it is the From address, never the Reply-To: anyone writes a Reply-To, and DMARC vouches for the
      // From's domain only.
      const sender = a.from.email;
      const sentTo = m.direction === "outbound" ? [...(m.to ?? []), ...(m.cc ?? []), ...(m.bcc ?? [])].map((x: EmailAddress) => x.email) : [];
      const ok = m.direction === "outbound" ? sender === t.contact || sentTo.includes(sender) : a.auth.dmarc === "pass" && sender === t.contact;
      // Otherwise keep looking (an older reference may be this contact's own thread).
      if (ok) {
        thread = t;
        break;
      }
    }
  }
  if (!thread && key) {
    const t = ctx.db
      .query("threads")
      .withIndex("by_contact_subject", (q) => q.eq("mailbox", a.mailbox).eq("contact", contact).eq("subjectKey", key))
      .order("desc")
      .first();
    if (t && t.status !== "closed" && (t.status !== "spam" || blocked || filtered) && ctx.now - t.lastMessageAt < THREAD_WINDOW) {
      thread = t;
      bySubject = true;
    }
  }
  // A blocked sender never joins a conversation that is not spam (whatever matched it: token, citation, subject); it
  // joins their latest recent spam conversation with this subject, if there is one.
  if (blocked && thread && thread.status !== "spam") thread = null;
  // A filtered message joins a conversation that is not spam only by its token or a verified citation (the filter can
  // be wrong about a real answer); never by subject alone.
  if (filtered && bySubject && thread && thread.status !== "spam") {
    thread = null;
    bySubject = false;
  }
  if ((blocked || filtered) && !thread && key) {
    // Found by contact + subject again: for a filtered message, the filter decided where it goes.
    bySubject = true;
    thread =
      ctx.db
        .query("threads")
        .withIndex("by_contact_subject", (q) => q.eq("mailbox", a.mailbox).eq("contact", contact).eq("subjectKey", key))
        .order("desc")
        .filter((q) => q.eq(q.field("status"), "spam"))
        .first() ?? null;
    if (thread && ctx.now - thread.lastMessageAt >= THREAD_WINDOW) thread = null;
    if (!thread) bySubject = false;
  }
  // Spam: a sender rule, or too many messages from this sender in the last hour (a new conversation only).
  const limit = cfg(ctx).spamPerHour ?? 20;
  const recent =
    blocked || verdict?.action === "allow"
      ? 0
      : ctx.db
          .query("messages")
          .withIndex("by_sender", (q) => q.eq("mailbox", a.mailbox).eq("fromEmail", a.from.email).gt("at", ctx.now - 3_600_000))
          .take(limit + 1).length;
  // A filtered message makes a new conversation spam; in a conversation it joined it changes nothing (as the rate).
  const spam = blocked || recent >= limit || (filtered && !thread);
  // The filter's reason goes on the message only where the filter decided where it went: a new conversation in Spam,
  // or a spam conversation it joined by contact + subject (only spam ones are open to it that way). One it joined by
  // token or a verified citation is where it would have gone anyway: no reason.
  const filedByFilter = filtered && (!thread || (bySubject && thread.status === "spam"));
  const spamWhy = blocked
    ? { reason: "rule", rule: verdict.rule._id, pattern: verdict.rule.pattern, action: verdict.action }
    : filedByFilter
      ? { reason: "filter", ...a.screen }
      : spam && !thread
        ? { reason: "rate" }
        : undefined;
  if (verdict) countHit(ctx, verdict.rule._id);
  const snippet = a.sealed ? "" : snippetOf(a.text);
  const isNew = !thread;
  if (!thread) {
    const number = mb.nextNumber;
    ctx.db.patch(mb._id, { nextNumber: number + 1 });
    // Inserted as it is with this message in it (one write: no insert-then-patch of the counts).
    const doc = {
      mailbox: a.mailbox,
      number,
      subject: a.sealed ? SEALED_SUBJECT : a.subject || "(no subject)",
      subjectKey: key,
      contact,
      ...((a.replyTo ?? a.from).name ? { contactName: (a.replyTo ?? a.from).name } : {}),
      status: spam ? "spam" : "open",
      activityAt: ctx.now,
      token: token(ctx),
      messageCount: 1,
      unreadCount: 1,
      hasUnread: true,
      lastMessageAt: ctx.now,
      lastInboundAt: ctx.now,
      snippet,
    };
    thread = { _id: ctx.db.insert("threads", doc), _creationTime: ctx.now, ...doc };
  }
  // The Message-ID as written, when it is the same id as the lookup one.
  const idRaw = a.messageId && a.messageIdRaw?.toLowerCase() === a.messageId ? a.messageIdRaw : undefined;
  if (a.sealed !== undefined) checkSealed(a);
  const msgId = (ctx.db.insert as (t: "messages", d: unknown, o?: { id: string }) => GenericId<"messages">)("messages", {
    threadId: thread._id,
    mailbox: a.mailbox,
    direction: "inbound",
    ...(a.messageId ? { messageIdHeader: a.messageId } : {}),
    ...(a.inReplyTo ? { inReplyTo: a.inReplyTo } : {}),
    references: a.references.slice(-100),
    ...(idRaw ? { messageIdRaw: idRaw } : {}),
    ...(a.referencesRaw?.length ? { referencesRaw: a.referencesRaw.slice(-100) } : {}),
    from: a.from,
    fromEmail: a.from.email,
    to: a.to,
    cc: a.cc,
    subject: a.subject,
    text: a.text,
    ...(a.html ? { html: a.html } : {}),
    snippet,
    searchText: a.sealed ? "" : `${a.subject}\n${a.from.name ?? ""} ${a.from.email}\n${a.text}`.slice(0, 100_000),
    ...(a.truncated ? { truncated: true } : {}),
    ...(a.raw ? { raw: a.raw } : {}),
    attachments: a.attachments,
    ...(a.droppedAttachments ? { droppedAttachments: a.droppedAttachments } : {}),
    auth: a.auth,
    autoSubmitted: a.autoSubmitted,
    ...(spamWhy ? { spam: spamWhy } : {}),
    ...(a.sealed !== undefined ? { sealed: a.sealed } : {}),
    at: ctx.now,
  }, ...(a.id ? [{ id: a.id }] : []));
  // A new message reopens a waiting/closed conversation (spam stays spam).
  const status = thread.status === "spam" ? "spam" : "open";
  if (!isNew) {
    writeThread(ctx, thread, {
      ...(thread.snoozed ? wakePatch(ctx, thread, "inbound") : {}),
      status,
      activityAt: ctx.now,
      messageCount: thread.messageCount + 1,
      unreadCount: thread.unreadCount + 1,
      lastMessageAt: ctx.now,
      lastInboundAt: ctx.now,
      snippet,
    });
  }
  // Auto-reply: new conversations only, never to automated mail, no-reply senders or spam.
  let autoReplyId: string | null = null;
  if (mb.autoReply && isNew && !spam && !a.autoSubmitted && !isNoReplySender(contact)) {
    const data = { number: thread.number, subject: thread.subject, name: (a.replyTo ?? a.from).name ?? "", mailbox: mb.displayName ?? mb.address };
    const text = renderTemplateSafe(mb.autoReply.text, data, false);
    // In a savepoint, and never fatal: a rate-limited or invalid auto-reply must not lose the inbound message.
    try {
      autoReplyId = (ctx.runMutation(unsafeRef<"mutation">("lib:send"), {
      project: `mailbox:${a.mailbox}`,
      from: { email: mb.address, ...(mb.displayName ? { name: mb.displayName } : {}) },
      to: contact,
      ...threadReplyTo(ctx as unknown as Ctx, mb, thread),
      subject: renderTemplateSafe(mb.autoReply.subject, data, false),
      text,
      html: conversationLayout(mb.autoReply.html ? renderTemplateSafe(mb.autoReply.html, data, true) : textToHtml(text, { autolink: true })),
      headers: { "Auto-Submitted": "auto-replied", ...(a.messageId ? { "In-Reply-To": `<${idRaw ?? a.messageId}>`, References: `<${idRaw ?? a.messageId}>` } : {}) },
      threadId: thread._id,
    }) as SendResult).id;
    } catch (e) {
      console.warn(`ember email: auto-reply for thread ${thread._id} skipped: ${(e as Error).message}`);
    }
  }
  const event = {
    threadId: thread._id,
    messageId: msgId,
    mailbox: a.mailbox,
    number: thread.number,
    newThread: isNew,
    status,
    from: a.from,
    subject: a.sealed ? SEALED_SUBJECT : a.subject,
    snippet,
    autoSubmitted: a.autoSubmitted,
    ...(a.sealed ? { sealed: true } : {}),
  };
  // The app's hook runs in a savepoint of this transaction; if it throws, its writes are undone and logged, but
  // the message stays filed (an app bug must not bounce customer mail).
  const hook = cfg(ctx).hooks?.onInbound;
  if (hook) {
    try {
      ctx.runMutation(unsafeRef<"mutation">(named(hook)), event);
    } catch (e) {
      console.error(`ember email: onInbound hook failed for thread ${thread._id}: ${(e as Error).message}`);
    }
  }
  return { ...event, autoReplyId };
}

/** `E2EE_FILE_CONTENT_TYPE` of `@freecorps/ember-e2ee/files` (not imported: e2ee is an optional peer). */
const SEALED_FILE_TYPE = "application/vnd.ember.e2ee-file";

/**
 * Sanity checks of a sealed message (the server cannot authenticate it; the client's open does): an `hpke-*` envelope
 * shape, no content in clear (subject, text, HTML, an attachment's name, real content type, Content-ID or inline flag:
 * a `cid:` tells what the HTML embeds), its `files` exactly the message's file ids.
 */
function checkSealed(a: IngestArgs): void {
  const e = a.sealed as { __e2ee?: unknown; wkm?: unknown; files?: unknown };
  if (typeof e !== "object" || e === null || e.__e2ee !== 1 || (e.wkm !== "hpke-x25519" && e.wkm !== "hpke-x25519-mlkem768")) fail("ValidationError", "sealed: not a zero-access envelope");
  if (a.subject || a.text || a.html || !a.id) fail("ValidationError", "sealed: content in clear beside the envelope");
  if (a.attachments.some((x) => x.filename !== "" || x.contentType !== SEALED_FILE_TYPE || x.contentId !== undefined || x.inline !== undefined)) {
    fail("ValidationError", "sealed: an attachment's name, type, Content-ID or inline flag in clear beside the envelope");
  }
  const ids = [...(a.raw ? [a.raw] : []), ...a.attachments.map((x) => x.file)].map(String).sort();
  const bound = Array.isArray(e.files) ? [...(e.files as string[])].sort() : [];
  if (ids.length !== bound.length || ids.some((x, i) => x !== bound[i])) fail("ValidationError", "sealed: its files are not the message's");
}

/** A message's Message-ID as its sender wrote it (the lowercased one for messages stored before 0.5.9). */
function citedId(m: { messageIdHeader?: string; messageIdRaw?: string }): string | null {
  return m.messageIdRaw ?? m.messageIdHeader ?? null;
}

/** A message's References as written, when they were kept for every id (else the lowercased ones). */
function citedRefs(m: { references: string[]; referencesRaw?: string[] }): string[] {
  const raw = m.referencesRaw;
  return raw && raw.length === m.references.length && raw.every((r, i) => r.toLowerCase() === m.references[i]) ? raw : m.references;
}

function renderTemplateSafe(src: string, data: Record<string, unknown>, escape: boolean) {
  try {
    return renderTemplate(src, data, { escape });
  } catch {
    return src;
  }
}

/** Args `reply` and `compose` share for the body a person wrote (besides `text`, the text/plain part, and `html`). */
const conversationArgs = {
  /** The composer's rich body: an HTML fragment, sanitized to a small allowlist (see `sanitizeEmailHtml`). */
  bodyHtml: v.optional(v.string()),
  signature: v.optional(v.object({ text: v.string(), html: v.optional(v.string()) })),
};

/**
 * The text and HTML parts of an email a person writes from the inbox: `conversationLayout` (no card), body, signature,
 * quote. A full-document `html` from the caller is used as is (the text part still gets the signature and quote).
 * `stored` is the HTML kept on the thread's message: the caller's `html`, or the sanitized `bodyHtml`.
 */
function conversationalBody(a: { text: string; html?: string; bodyHtml?: string; signature?: EmailSignature; quoteHeader?: string }, quote?: EmailQuote): { text: string; html: string; stored?: string } {
  if (a.html !== undefined && a.bodyHtml !== undefined) return fail("ValidationError", "pass html (a whole document) or bodyHtml (a fragment), not both");
  if (a.bodyHtml !== undefined && a.bodyHtml.length > 200_000) return fail("ValidationError", "bodyHtml: at most 200k characters");
  if (a.signature && a.signature.text.length > 5_000) return fail("ValidationError", "signature.text: at most 5k characters");
  if (a.signature?.html !== undefined && a.signature.html.length > 20_000) return fail("ValidationError", "signature.html: at most 20k characters");
  if (a.quoteHeader !== undefined && a.quoteHeader.length > 1_000) return fail("ValidationError", "quoteHeader: at most 1000 characters");
  const bodyHtml = a.bodyHtml !== undefined ? sanitizeEmailHtml(a.bodyHtml) : "";
  const signature = a.signature ? { text: a.signature.text, ...(a.signature.html !== undefined ? { html: sanitizeEmailHtml(a.signature.html) } : {}) } : undefined;
  const built = conversationEmail({ text: a.text, ...(bodyHtml.trim() ? { bodyHtml } : {}), ...(signature ? { signature } : {}), ...(quote ? { quote } : {}) });
  if (a.html !== undefined) return { text: built.text, html: a.html, stored: a.html };
  return { ...built, ...(bodyHtml.trim() ? { stored: bodyHtml } : {}) };
}

/** Most addresses a thread remembers as blind-copied (older ones are dropped first). */
const BLIND_MAX = 500;

/**
 * The thread's blind-copied addresses after an outbound email: its Bcc join (unless also To/Cc or the contact), its
 * To/Cc leave (they are visible now). `undefined` when nothing changes.
 */
function blindAfter(thread: { contact: string; blind?: string[] }, a: { to: EmailAddress[]; cc?: EmailAddress[]; bcc?: EmailAddress[] }): string[] | undefined {
  const visible = new Set([...a.to, ...(a.cc ?? [])].map((r) => r.email.toLowerCase()));
  const next = (thread.blind ?? []).filter((x) => !visible.has(x));
  for (const r of a.bcc ?? []) {
    const e = r.email.toLowerCase();
    if (!visible.has(e) && e !== thread.contact.toLowerCase() && !next.includes(e)) next.push(e);
  }
  const capped = next.slice(-BLIND_MAX);
  const same = capped.length === (thread.blind ?? []).length && capped.every((x, i) => x === thread.blind![i]);
  return same ? undefined : capped;
}

/** `counted`: the thread was just inserted with this message's counts and list fields (compose): no thread write. */
function appendOutbound(ctx: Ctx, thread: DataModelFromSchema<typeof emailSchema>["threads"]["document"], mb: { address: string; displayName?: string | undefined }, a: { text: string; html?: string; email?: SentEmail; author?: string; note?: boolean; to: EmailAddress[]; cc?: EmailAddress[]; bcc?: EmailAddress[]; attachments?: ReturnType<typeof attachmentRows>; counted?: boolean }) {
  // The email being sent (`doSend`): its row is written after this message, with the message's id.
  const email = a.email;
  const scheduledFor = email?.status === "scheduled" ? email.sendAt : undefined;
  const from: EmailAddress = { email: mb.address, ...(mb.displayName ? { name: mb.displayName } : {}) };
  const snippet = snippetOf(a.text);
  const id = ctx.db.insert("messages", {
    threadId: thread._id,
    mailbox: thread.mailbox,
    direction: a.note ? "note" : "outbound",
    references: [],
    from,
    fromEmail: from.email,
    to: a.to,
    cc: a.cc ?? [],
    // Blind copies: kept for the mailbox's own view; they went in the envelope only (never a header).
    ...(a.bcc?.length ? { bcc: a.bcc } : {}),
    subject: thread.subject,
    text: a.text,
    ...(a.html ? { html: a.html } : {}),
    snippet,
    searchText: `${thread.subject}\n${a.author ?? ""}\n${a.text}${(a.attachments ?? []).map((x) => `\n${x.filename}`).join("")}`.slice(0, 100_000),
    attachments: a.attachments ?? [],
    autoSubmitted: false,
    ...(email ? { emailId: email._id } : {}),
    ...(a.author ? { author: a.author } : {}),
    ...(scheduledFor !== undefined ? { scheduledFor } : {}),
    at: ctx.now,
  });
  if (email && scheduledFor !== undefined) recordEvent(ctx, thread, "scheduled", { emailId: email._id, messageId: id, sendAt: scheduledFor }, a.author);
  const blind = a.note ? undefined : blindAfter(thread, a);
  if (!a.counted) writeThread(
    ctx,
    thread,
    {
      messageCount: thread.messageCount + 1,
      lastMessageAt: ctx.now,
      activityAt: ctx.now,
      ...(a.note ? {} : { status: thread.status === "spam" ? "spam" : "waiting", snippet }),
      ...(blind ? { blind: blind.length ? blind : undefined } : {}),
    },
    a.author,
    a.note ? undefined : { messageId: id },
  );
  // Suppressed at send time (every recipient on the suppression list): the timeline says so, as it does when the
  // suppression is found later.
  // (The email read above: writing the message and the thread does not touch it.)
  if (email?.status === "suppressed") deliveryEvent(ctx, email, "queued", "suppressed", {}, { _id: id });
  return id;
}

const DAY_MS = 86_400_000;
const MAX_RETENTION_DAYS = 36_500;
/** Rows (messages and threads) one purge transaction deletes before it schedules the rest. */
const PURGE_BUDGET = 500;
/** Candidates one purge run looks at per mailbox and status (some may not be due yet: see `purgeExpired`). */
const PURGE_SCAN = 200;

function retentionOf(r: { closedDays?: number; spamDays?: number }) {
  const out: { closedDays?: number; spamDays?: number } = {};
  for (const k of ["closedDays", "spamDays"] as const) {
    const d = r[k];
    if (d === undefined) continue;
    if (!Number.isInteger(d) || d < 1 || d > MAX_RETENTION_DAYS) fail("ValidationError", `retention.${k}: a whole number of days in 1..${MAX_RETENTION_DAYS}`);
    out[k] = d;
  }
  return out.closedDays === undefined && out.spamDays === undefined ? undefined : out;
}

/**
 * One purge pass: the closed and spam threads whose latest status change or message (`activityAt`) is older than
 * their mailbox's retention, straight from the `by_mailbox_status_activity` index (every candidate is due, so a
 * thread kept longer never blocks the ones behind it). Threads from before `activityAt` (absent, first in the index)
 * get it from `lastMessageAt` when they are not due yet, so they leave the head of the index.
 */
function purgeExpired(ctx: Ctx) {
  let budget = PURGE_BUDGET;
  let sideBudget = 2 * PURGE_BUDGET;
  let threads = 0;
  let messages = 0;
  let more = false;
  for (const mb of ctx.db.query("mailboxes").collect()) {
    for (const [status, days] of [
      ["closed", mb.retention?.closedDays],
      ["spam", mb.retention?.spamDays],
    ] as const) {
      if (!days || more) continue;
      const cutoff = ctx.now - days * DAY_MS;
      const due = ctx.db
        .query("threads")
        .withIndex("by_mailbox_status_activity", (q) => q.eq("mailbox", mb.name).eq("status", status).lte("activityAt", cutoff))
        .take(PURGE_SCAN);
      for (const t of due) {
        if (budget <= 0 || sideBudget <= 0) {
          more = true;
          break;
        }
        if (t.activityAt === undefined && t.lastMessageAt > cutoff) {
          ctx.db.patch(t._id, { activityAt: t.lastMessageAt });
          budget--;
          continue;
        }
        // Snoozed: it is coming back, so its retention starts over from the wake-up (it leaves the head of the index).
        if (t.snoozed) {
          ctx.db.patch(t._id, { activityAt: Math.max(t.snoozedUntil ?? ctx.now, ctx.now) });
          budget--;
          continue;
        }
        // Its tag rows and timeline first (their own budget, so the message budget stays as it was).
        const side = dropChildren(ctx, t._id, ["threadTags", "presence", "threadEvents"], sideBudget);
        sideBudget -= side.deleted;
        if (side.more) {
          more = true;
          break;
        }
        const batch = ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("threadId", t._id)).take(budget);
        for (const m of batch) ctx.db.delete(m._id);
        messages += batch.length;
        budget -= batch.length;
        if (budget <= 0) {
          more = true; // the thread goes on the next run, once its last messages are gone
          break;
        }
        ctx.db.delete(t._id);
        threads++;
        budget--;
      }
      if (due.length === PURGE_SCAN) more = true;
    }
  }
  if (more) ctx.scheduler.runAfter(0, unsafeRef<"mutation">("lib:purge"), {});
  return { threads, messages, more };
}

/** Rows that hang off a thread, deleted with it: its tag rows first (counts follow at once), then the rest. */
const THREAD_CHILDREN = ["threadTags", "presence", "messages", "threadEvents"] as const;

/** Deletes up to `budget` rows hanging off a (deleted) thread; true when some may be left. */
function dropMessages(ctx: Ctx, threadId: GenericId<"threads">, budget = PURGE_BUDGET): boolean {
  return dropChildren(ctx, threadId, THREAD_CHILDREN, budget).more;
}

function dropChildren(ctx: Ctx, threadId: GenericId<"threads">, tables: readonly (typeof THREAD_CHILDREN)[number][], budget: number): { deleted: number; more: boolean } {
  let deleted = 0;
  for (const table of tables) {
    const batch = ctx.db.query(table).withIndex("by_thread", (q) => q.eq("threadId", threadId)).take(budget - deleted);
    for (const r of batch) ctx.db.delete(r._id);
    deleted += batch.length;
    if (deleted >= budget) return { deleted, more: true };
  }
  return { deleted, more: false };
}

// ------------------------------------------------------------------------------------------------ conversation state

const MAX_TAGS_PER_MAILBOX = 100;
const MAX_TAGS_PER_THREAD = 20;
/** Threads one `deleteTag` transaction untags before it schedules the rest. */
const TAG_CASCADE_BUDGET = 200;
/** Old threads `lib:maintain` fills `hasUnread` in on per run. */
const MAINTAIN_BUDGET = 500;
/** `lib:maintain` waits this long for the new indexes to backfill after a deploy before it looks again. */
const MAINTAIN_RETRY_MS = 10 * 60_000;

type MaintenanceKey = "sweep" | "hasUnread" | "presence" | "sensitive";
function maintenanceRow(ctx: Ctx, key: MaintenanceKey) {
  return ctx.db.query("maintenance").withIndex("by_key", (q) => q.eq("key", key)).first();
}
function setMaintenance(ctx: Ctx, key: MaintenanceKey, patch: { job?: string | undefined; at?: number | undefined; done?: boolean }) {
  const row = maintenanceRow(ctx, key);
  if (row) ctx.db.patch(row._id, patch);
  else ctx.db.insert("maintenance", { key, ...(patch.job !== undefined ? { job: patch.job } : {}), ...(patch.at !== undefined ? { at: patch.at } : {}), ...(patch.done !== undefined ? { done: patch.done } : {}) });
}

type SweepKey = "sweep" | "presence" | "sensitive";
type MaintenanceDoc = DataModelFromSchema<typeof emailSchema>["maintenance"]["document"];
const SWEEP_FN: Record<SweepKey, string> = { sweep: "lib:sweep", presence: "lib:sweepPresence", sensitive: "lib:sweepSensitive" };

/**
 * Keeps the one job of `key` (`maintenance` row) armed at or before `at`. A job at or before `at` stays, a due one too
 * (its turn is late, it still runs): moving it later would delay what it is for. A due one is kept only while its job
 * is still pending (one that failed is replaced). `row`: the row as the caller has it (a sweep that just ran passes it
 * with its job cleared), so the row is written once.
 */
function armJob(ctx: Ctx, key: SweepKey, at: number, row: Pick<MaintenanceDoc, "_id" | "job" | "at"> | null = maintenanceRow(ctx, key)) {
  if (row?.job && row.at !== undefined && row.at <= at && (row.at >= ctx.now || sweepPending(ctx, row.job))) return;
  // Cancelling a job that already ran or is unknown is a no-op (only pending jobs are cancelled).
  if (row?.job) ctx.scheduler.cancel(row.job);
  const when = Math.max(at, ctx.now);
  const job = ctx.scheduler.runAt(when, unsafeRef<"mutation">(SWEEP_FN[key]), {});
  if (row) ctx.db.patch(row._id, { job, at: when });
  else ctx.db.insert("maintenance", { key, job, at: when });
}

/** The end of a run of `key`'s job: its row is written once, cleared (this run was the armed job) or armed for `next`. */
function afterSweep(ctx: Ctx, key: SweepKey, next: number | null) {
  const row = maintenanceRow(ctx, key);
  const ran = !!row?.job && (row.at ?? 0) <= ctx.now;
  if (next !== null) armJob(ctx, key, next, row && ran ? { _id: row._id } : row);
  else if (row && ran) ctx.db.patch(row._id, { job: undefined, at: undefined });
}

/**
 * A send claimed past `LEASE_MS` never finished (the Worker died mid-send): `lib:sweep` fails it. The sweep is armed
 * when an email enters `sending` and no sweep is pending at or before its lease end. `finish` leaves it (cancelling it
 * when the last send finished, to arm it again on the next claim, was 4 writes per email): a sweep that finds nothing
 * `sending` disarms itself. An idle component has at most one sweep left, a lease after its last claim.
 */
function armSweep(ctx: Ctx, at: number) {
  armJob(ctx, "sweep", at);
}
function sweepPending(ctx: Ctx, job: string): boolean {
  const kind = ctx.scheduler.get(job)?.state.kind;
  return kind === "pending" || kind === "inProgress";
}
/** Sends one `lib:sweep` run looks at, and how much of them it reads: a transaction reads 16 MiB, and failing one reads it again. */
const SWEEP_PAGE = { numItems: 200, cursor: null, maximumBytesRead: 4 * 1024 * 1024 };
/**
 * Fails the sends claimed past their lease; armed again for the oldest one still `sending`. Returns how many failed.
 * `by_claim` reads them oldest claim first, so the first one in its lease is the next sweep's time and everything
 * before it is past its lease. While `by_claim` backfills after a deploy, `by_status` (send order) stands in: a full
 * page may hide older claims after it, so the next sweep comes within `MAINTAIN_RETRY_MS`.
 */
function sweepSending(ctx: Ctx): number {
  const claimed = ifReady(() => ctx.db.query("emails").withIndex("by_claim", (q) => q.eq("status", "sending")).paginate(SWEEP_PAGE));
  const byClaim = claimed !== undefined;
  const { page, isDone } = claimed ?? ctx.db.query("emails").withIndex("by_status", (q) => q.eq("status", "sending")).paginate(SWEEP_PAGE);
  const rows = page as EmailDoc[];
  let n = 0;
  let later = false;
  /** (As in `sweepSensitive`: the contents of sensitive sends are read here too.) */
  let chars = SENSITIVE_CHARS;
  let oldest: number | null = null;
  for (const e of rows) {
    if ((e.claimedAt ?? 0) > ctx.now - LEASE_MS) {
      oldest = Math.min(oldest ?? Infinity, e.claimedAt!);
      if (byClaim) break; // the rest were claimed later still
      continue;
    }
    const hidden = ifReady(() => sensitiveRow(ctx, e));
    if (hidden === undefined) {
      later = true;
      continue;
    }
    const error = DELIVERY_UNKNOWN;
    ctx.db.patch(e._id, { status: "failed", error });
    forget(ctx, e, hidden, true);
    deliveryEvent(ctx, e, e.status, "failed", { error });
    n++;
    if ((chars -= weight(hidden?.content)) <= 0) break;
  }
  // This run is the pending sweep (or one ran by hand / by `lib:maintain`): forget it, or arm the next one if needed.
  const next =
    (!isDone && n === rows.length) || chars <= 0
      ? ctx.now // more past their lease than one run takes
      : later || (!byClaim && !isDone)
        ? Math.min(ctx.now + MAINTAIN_RETRY_MS, (oldest ?? Infinity) + LEASE_MS)
        : oldest !== null
          ? oldest + LEASE_MS
          : null;
  afterSweep(ctx, "sweep", next);
  return n;
}

type ThreadDoc = Record<string, any> & { _id: GenericId<"threads">; mailbox: string };

/** The mailboxes that have threads (deleted mailboxes included), from the `by_status` groups. */
function threadMailboxes(ctx: Pick<Ctx, "db">): string[] {
  const out = new Set<string>();
  for (const g of ctx.db.aggregate("threads", "by_status").range()) out.add(String(g.group[0]));
  return [...out];
}

/** Appends an entry to a thread's activity timeline (`threadEvents`). */
function recordEvent(ctx: Ctx, t: { _id: GenericId<"threads">; mailbox: string }, kind: string, data?: Record<string, unknown>, author?: string) {
  ctx.db.insert("threadEvents", { threadId: t._id, mailbox: t.mailbox, kind, at: ctx.now, ...(author ? { author } : {}), ...(data ? { data } : {}) });
}

/** The thread fields a `threadTags` row copies (lists and counts by tag read them). */
function tagRowView(t: ThreadDoc) {
  return {
    mailbox: t.mailbox,
    status: t.status,
    lastMessageAt: t.lastMessageAt,
    unreadCount: t.unreadCount,
    hasUnread: t.unreadCount > 0,
    ...(t.assignee ? { assignee: t.assignee } : {}),
    ...(t.snoozed ? { snoozed: true } : {}),
  };
}
const VIEW_FIELDS = ["mailbox", "status", "lastMessageAt", "unreadCount", "assignee", "snoozed"] as const;

/** Makes the thread's `threadTags` rows match its `tags` and its current list fields. */
function syncTagRows(ctx: Ctx, t: ThreadDoc) {
  const rows = ctx.db.query("threadTags").withIndex("by_thread", (q) => q.eq("threadId", t._id)).collect();
  const want = new Set<string>(t.tags ?? []);
  const view = tagRowView(t);
  for (const r of rows) {
    if (!want.has(r.tag)) {
      ctx.db.delete(r._id);
      continue;
    }
    want.delete(r.tag);
    const same =
      r.mailbox === view.mailbox && r.status === view.status && r.lastMessageAt === view.lastMessageAt && r.unreadCount === view.unreadCount && r.assignee === view.assignee && r.snoozed === view.snoozed;
    if (!same) ctx.db.replace(r._id, { threadId: t._id, tag: r.tag, ...view });
  }
  for (const tag of want) ctx.db.insert("threadTags", { threadId: t._id, tag: tag as GenericId<"tags">, ...view });
}

const sameList = (a: readonly string[] | undefined, b: readonly string[] | undefined) => (a ?? []).length === (b ?? []).length && (a ?? []).every((x, i) => x === b![i]);

/**
 * Every write of a thread's list fields goes through here: it keeps `hasUnread` equal to `unreadCount > 0`, the
 * thread's `threadTags` rows in step, and records status changes and assignments in the timeline (`author` = who).
 * A field set to `undefined` in `patch` is removed. Returns the thread as written.
 */
/** `cause`: extra data for a status event this write makes (e.g. `{ messageId }`: the outbound message that moved it). */
function writeThread(ctx: Ctx, t: ThreadDoc, patch: Record<string, unknown>, author?: string, cause?: Record<string, unknown>): ThreadDoc {
  const next: ThreadDoc = { ...t, ...patch };
  for (const [k, val] of Object.entries(patch)) if (val === undefined) delete next[k];
  const hasUnread = next.unreadCount > 0;
  if (t.hasUnread !== hasUnread) patch = { ...patch, hasUnread };
  next.hasUnread = hasUnread;
  ctx.db.patch(t._id, patch);
  if (next.status !== t.status) recordEvent(ctx, t, "status", { from: t.status, to: next.status, ...cause }, author);
  if (next.assignee !== t.assignee) {
    recordEvent(
      ctx,
      t,
      "assigned",
      { from: t.assignee ?? null, ...(t.assigneeName ? { fromName: t.assigneeName } : {}), to: next.assignee ?? null, ...(next.assigneeName ? { toName: next.assigneeName } : {}) },
      author,
    );
  }
  const tagged = !!(t.tags?.length || next.tags?.length);
  if (tagged && (!sameList(t.tags, next.tags) || VIEW_FIELDS.some((k) => t[k] !== next[k]))) syncTagRows(ctx, next);
  return next;
}

function threadOf(ctx: Ctx, id: string): ThreadDoc {
  const nid = ctx.db.normalizeId("threads", id);
  const t = nid ? ctx.db.get(nid) : null;
  return t ?? fail("NotFound", "thread not found");
}

/** Sets a thread's tags (ids of its mailbox's tags) and records each one added or removed. */
function setThreadTags(ctx: Ctx, t: ThreadDoc, ids: string[], author?: string): string[] {
  const tags: Array<{ _id: string; name: string; color: string }> = [];
  const prev: string[] = t.tags ?? [];
  for (const raw of ids) {
    const id = ctx.db.normalizeId("tags", raw);
    const tag = id ? ctx.db.get(id) : null;
    // A tag deleted a moment ago may still be on the thread (`deleteTag` untags in batches): it is just dropped.
    if (!tag && prev.includes(raw)) continue;
    if (!tag || tag.mailbox !== t.mailbox) fail("ValidationError", `tag ${raw} is not a tag of mailbox ${t.mailbox}`);
    if (!tags.some((x) => x._id === tag._id)) tags.push(tag);
  }
  if (tags.length > MAX_TAGS_PER_THREAD) fail("ValidationError", `at most ${MAX_TAGS_PER_THREAD} tags per thread`);
  const next = tags.map((x) => x._id);
  if (sameList(prev, next)) return prev;
  writeThread(ctx, t, { tags: next.length ? next : undefined }, author);
  for (const x of tags) if (!prev.includes(x._id)) recordEvent(ctx, t, "tag_added", { tag: x._id, name: x.name, color: x.color }, author);
  for (const id of prev) {
    if (next.includes(id)) continue;
    const x = ctx.db.get(id as GenericId<"tags">);
    recordEvent(ctx, t, "tag_removed", { tag: id, ...(x ? { name: x.name, color: x.color } : {}) }, author);
  }
  return next;
}

function tagName(name: string): { name: string; nameKey: string } {
  const n = name.trim().replace(/\s+/g, " ");
  if (!n || n.length > 40) fail("ValidationError", "tag name: 1..40 characters");
  return { name: n, nameKey: n.toLowerCase() };
}
function tagColor(color: string): TagColor {
  if (!(TAG_COLORS as readonly string[]).includes(color)) fail("ValidationError", `tag color: one of ${TAG_COLORS.join(", ")}`);
  return color as TagColor;
}

/** Untags up to TAG_CASCADE_BUDGET threads of a deleted tag; true when some may be left. */
function untagThreads(ctx: Ctx, mailbox: string, tag: GenericId<"tags">): boolean {
  const rows = ctx.db.query("threadTags").withIndex("by_tag", (q) => q.eq("mailbox", mailbox).eq("tag", tag)).take(TAG_CASCADE_BUDGET);
  for (const r of rows) {
    const t = ctx.db.get(r.threadId) as ThreadDoc | null;
    if (!t) {
      ctx.db.delete(r._id);
      continue;
    }
    // Only this tag goes: the thread's other rows already match it (every list write keeps them in step), so its row
    // is deleted here instead of a resync that reads them all.
    const left = (t.tags ?? []).filter((x: string) => x !== tag);
    ctx.db.patch(t._id, { tags: left.length ? left : undefined });
    ctx.db.delete(r._id);
  }
  return rows.length === TAG_CASCADE_BUDGET;
}

/**
 * The thread message that sent email `e` (none for auto-replies): `threadMessageId` when the email has it (emails sent
 * from a thread since 0.8.2), else a scan of the thread's messages (emails from before).
 */
function threadMessageOf(ctx: Pick<ReadCtx, "db">, threadId: GenericId<"threads">, e: { _id: string; threadMessageId?: GenericId<"messages"> | undefined }) {
  if (e.threadMessageId !== undefined) {
    const m = ctx.db.get(e.threadMessageId);
    return m && m.threadId === threadId && m.emailId === e._id ? m : null;
  }
  return ctx.db
    .query("messages")
    .withIndex("by_thread", (q) => q.eq("threadId", threadId))
    .order("desc")
    .filter((q) => q.eq(q.field("emailId"), e._id))
    .first();
}

/**
 * An email leaves `scheduled` (or `queued`): its thread message is no longer "scheduled for". With `unsent` (canceled,
 * or suppressed before it went), the message stays in the thread marked `unsent`, so Sent never lists it.
 */
function clearScheduled(ctx: Ctx, e: EmailDoc, unsent = false) {
  if (!e.threadId || (e.status !== "scheduled" && !(unsent && e.status === "queued"))) return;
  const tid = ctx.db.normalizeId("threads", e.threadId);
  const m = tid ? threadMessageOf(ctx, tid, e) : null;
  if (!m || (m.scheduledFor === undefined && !unsent)) return;
  ctx.db.patch(m._id, { scheduledFor: undefined, ...(unsent ? { unsent: true } : {}) });
}

const MAX_SNOOZE_MS = 366 * DAY;

/**
 * Wakes a snoozed thread. `time` (its snooze ran out): it comes back as new, like Gmail: on top of the lists
 * (`lastMessageAt` = now), unread (at least one), and `open` unless it is spam. `inbound` (an answer arrived) and
 * `manual` only clear the snooze (the answer itself moves it) and bring `activityAt` back to now at the latest. Returns the patch, for callers that write more.
 */
function wakePatch(ctx: Ctx, t: ThreadDoc, reason: "time" | "inbound" | "manual", author?: string): Record<string, unknown> {
  if (t.snoozeJob && reason !== "time") ctx.scheduler.cancel(t.snoozeJob);
  recordEvent(ctx, t, "unsnoozed", { reason, until: t.snoozedUntil ?? null }, author);
  const patch: Record<string, unknown> = { snoozed: undefined, snoozedUntil: undefined, snoozeJob: undefined };
  if (reason === "time") Object.assign(patch, { lastMessageAt: ctx.now, activityAt: ctx.now, unreadCount: Math.max(1, t.unreadCount), status: t.status === "spam" ? "spam" : "open" });
  // The snooze pushed `activityAt` to the wake-up; woken early, retention counts from now, not from that date.
  else patch.activityAt = Math.min(t.activityAt ?? ctx.now, ctx.now);
  return patch;
}

const PRESENCE_TTL = 30_000;
/** Expired presence rows one `lib:sweepPresence` run deletes (it runs again at once when there are more). */
const PRESENCE_SWEEP_BATCH = 200;

/**
 * Keeps the shard's one presence sweep armed at or before `at` (like `armSweep`): one job for every row, instead of
 * a job per row. A pending sweep at or before `at` stays; a due one is kept only while its job is still pending.
 */
function armPresenceSweep(ctx: Ctx, at: number) {
  armJob(ctx, "presence", at);
}

function sweepPresence(ctx: Ctx): { deleted: number } {
  let due: Array<{ _id: GenericId<"presence">; expiresAt: number }>;
  let next: number | undefined;
  try {
    due = ctx.db.query("presence").withIndex("by_expires", (q) => q.lte("expiresAt", ctx.now)).take(PRESENCE_SWEEP_BATCH);
    if (due.length < PRESENCE_SWEEP_BATCH) next = ctx.db.query("presence").withIndex("by_expires", (q) => q.gt("expiresAt", ctx.now)).first()?.expiresAt;
  } catch (e) {
    if ((e as EmberError).code !== "IndexNotReady") throw e;
    // Right after the deploy that added `by_expires`: the table is small (live heartbeats), read it whole.
    const all = ctx.db.query("presence").collect();
    due = all.filter((r) => r.expiresAt <= ctx.now).slice(0, PRESENCE_SWEEP_BATCH);
    const left = all.filter((r) => r.expiresAt > ctx.now).map((r) => r.expiresAt);
    if (left.length) next = Math.min(...left);
  }
  for (const r of due) ctx.db.delete(r._id);
  // This run is the armed sweep: forget it, or arm the next one if a row is left (one write of its row).
  afterSweep(ctx, "presence", due.length === PRESENCE_SWEEP_BATCH ? ctx.now : (next ?? null));
  return { deleted: due.length };
}

/** The email statuses a thread's timeline records (`delivery` events). */
const TIMELINE_STATUSES = new Set<string>(["sent", "delivery_delayed", "delivered", "bounced", "complained", "failed", "suppressed", "canceled"]);

/**
 * Records an outbound email's status change on its thread's timeline (`delivery`), when it has one. `known`: the
 * email's thread message when the caller already looked it up (null: it has none), so the thread is not scanned twice.
 */
function deliveryEvent(ctx: Ctx, e: { _id: GenericId<"emails">; threadId?: string | undefined; threadMessageId?: GenericId<"messages"> | undefined }, from: string, to: string, extra: Record<string, unknown> = {}, known?: { _id: string } | null) {
  if (from === to || !e.threadId || !TIMELINE_STATUSES.has(to)) return;
  const tid = ctx.db.normalizeId("threads", e.threadId);
  const t = tid ? (ctx.db.get(tid) as ThreadDoc | null) : null;
  if (!t) return;
  const m = known !== undefined ? known : threadMessageOf(ctx, t._id, e);
  recordEvent(ctx, t, "delivery", { emailId: e._id, status: to, previous: from, ...(m ? { messageId: m._id } : {}), ...extra });
}

export type CountBlock = { threads: number; unread: number; unreadThreads: number };
/** `all` and `byStatus` leave snoozed threads out; `snoozed` counts them (any status). */
export type CountsByStatus = { all: CountBlock; byStatus: Record<string, CountBlock>; snoozed: CountBlock };
const STATUSES = ["open", "waiting", "closed", "spam"] as const;
const block = (): CountBlock => ({ threads: 0, unread: 0, unreadThreads: 0 });
const byStatus = (): CountsByStatus => ({ all: block(), byStatus: Object.fromEntries(STATUSES.map((s) => [s, block()])), snoozed: block() });
/** Adds one aggregate group (`[..., snoozed, status, hasUnread]`) to `c`. */
function addGroup(c: CountsByStatus, snoozed: unknown, status: string, hasUnread: unknown, row: { count: number; sum: Record<string, number | bigint> }) {
  const unread = Number(row.sum.unreadCount ?? 0);
  for (const b of snoozed === true ? [c.snoozed] : [c.all, (c.byStatus[status] ??= block())]) {
    b.threads += row.count;
    b.unread += unread;
    if (hasUnread === true) b.unreadThreads += row.count;
  }
}

// ------------------------------------------------------------------------------------------------ functions

const pageV = v.optional(v.object({ numItems: v.number(), cursor: v.union(v.string(), v.null()) }));

export const emailFunctions = {
  lib: {
    // ---------------------------------------------------------------- send
    /** Queues an email (atomic with the calling mutation). See `SendInput`. */
    send: mutation({ args: sendArgs, handler: (ctx, a) => doSend(ctx as unknown as Ctx, a as SendInput) }),
    /** Several emails in one transaction (all or nothing). */
    sendBatch: mutation({
      args: { emails: v.array(v.object(sendArgs)) },
      handler: (ctx, a) => {
        if (a.emails.length > 100) fail("ValidationError", "at most 100 emails per batch");
        return a.emails.map((e) => doSend(ctx as unknown as Ctx, e as SendInput));
      },
    }),
    /** Cancels a scheduled/queued email. */
    cancel: mutation({
      args: { id: v.id("emails") },
      handler: (ctx, { id }) => {
        const e = ctx.db.get(id);
        if (!e) return fail("NotFound", "email not found");
        if (e.status !== "scheduled" && e.status !== "queued") return { ok: false, status: e.status };
        if (e.jobId) ctx.scheduler.cancel(e.jobId);
        clearScheduled(ctx as unknown as Ctx, e as EmailDoc, true);
        ctx.db.patch(id, { status: "canceled" });
        forget(ctx as unknown as Ctx, e as EmailDoc);
        deliveryEvent(ctx as unknown as Ctx, e as EmailDoc, e.status, "canceled");
        return { ok: true, status: "canceled" };
      },
    }),
    /** Re-queues a failed email (same row, attempts reset). Not a sensitive one: there is nothing left to send. */
    retry: mutation({
      args: { id: v.id("emails") },
      handler: (ctx, { id }) => {
        const e = ctx.db.get(id);
        if (!e) return fail("NotFound", "email not found");
        if (e.status !== "failed" || sensitiveRow(ctx, e)) return { ok: false, status: e.status };
        const jobId = ctx.scheduler.runAfter(0, unsafeRef<"mutation">("lib:deliver"), { emailId: id });
        ctx.db.patch(id, { status: "queued", attempts: 0, jobId, error: undefined, claimedAt: undefined });
        return { ok: true, status: "queued" };
      },
    }),
    get: query({ args: { id: v.string() }, handler: (ctx, { id }) => {
      const nid = ctx.db.normalizeId("emails", id);
      return nid ? (ctx.db.get(nid) as EmailOut | null) : null;
    } }),
    list: query({
      args: { project: v.optional(v.string()), paginationOpts: pageV },
      handler: (ctx, a) =>
        ctx.db
          .query("emails")
          .withIndex("by_project", (q) => q.eq("project", a.project ?? "default"))
          .order("desc")
          .paginate(a.paginationOpts ?? { numItems: 50, cursor: null }) as PaginationResult<EmailOut>,
    }),
    events: query({ args: { id: v.id("emails") }, handler: (ctx, { id }) => ctx.db.query("events").withIndex("by_email", (q) => q.eq("emailId", id)).collect() }),
    /** Counts per status for a project (aggregate, O(statuses)). */
    stats: query({
      args: { project: v.optional(v.string()) },
      handler: (ctx, a) => {
        const rows = ctx.db.aggregate("emails", "by_project_status").range((q) => q.eq("project", a.project ?? "default"));
        return Object.fromEntries(rows.map((r) => [r.group[1], r.count]));
      },
    }),
    /** Every event received for a provider message id (R11 measurements, unknown ids included). */
    eventsByMessage: query({ args: { messageId: v.string() }, handler: (ctx, { messageId }) => ctx.db.query("events").withIndex("by_message", (q) => q.eq("messageId", messageId)).collect() }),

    claim: internalMutation({
      args: { emailId: v.id("emails") },
      handler: (ctx, { emailId }) => {
        const e = ctx.db.get(emailId);
        if (!e || (e.status !== "queued" && e.status !== "scheduled")) return null; // canceled, already sent, or a duplicate job
        const row = ifReady(() => sensitiveRow(ctx, e));
        if (row === undefined) {
          // The table's index is being filled in again (the app went back a release and came forward): in a moment.
          ctx.db.patch(emailId, { jobId: ctx.scheduler.runAfter(30_000, unsafeRef<"mutation">("lib:deliver"), { emailId }) });
          return null;
        }
        const hidden = row?.content;
        if (hidden && hidden.deadline <= ctx.now) {
          ctx.db.patch(emailId, { status: "failed", error: EXPIRED });
          forget(ctx as unknown as Ctx, e as EmailDoc);
          return null;
        }
        const { deadline: _deadline, ...said } = hidden ?? { ...e, deadline: 0 };
        // Suppressions are checked again here: one may have arrived while the email was scheduled or backing off.
        const r = withoutSuppressed(ctx, e.project, said.to, said.cc ?? [], said.bcc ?? []);
        const patch: Record<string, unknown> = { status: "sending", attempts: e.attempts + 1, claimedAt: ctx.now };
        /** The recipients left, where a suppression took some. */
        const left = { to: r.to, cc: r.cc.length ? r.cc : undefined, bcc: r.bcc.length ? r.bcc : undefined };
        if (hidden) {
          // (Its row keeps every recipient: the next claim looks at the suppressions again.)
          if (!r.to.length) {
            ctx.db.patch(emailId, { status: "suppressed", jobId: undefined });
            forget(ctx as unknown as Ctx, e as EmailDoc);
            return null;
          }
        } else if (r.dropped.length) {
          const suppressed = [...new Set([...(e.suppressed ?? []), ...r.dropped])];
          if (!r.to.length) {
            // Same stored shape as a send that was suppressed up front: no suppressed address left in a delivered field.
            clearScheduled(ctx as unknown as Ctx, e as EmailDoc, true);
            ctx.db.patch(emailId, { status: "suppressed", suppressed, jobId: undefined, ...left });
            deliveryEvent(ctx as unknown as Ctx, e as EmailDoc, e.status, "suppressed");
            return null;
          }
          Object.assign(patch, { ...left, suppressed });
        }
        clearScheduled(ctx as unknown as Ctx, e as EmailDoc);
        ctx.db.patch(emailId, patch);
        armSweep(ctx as unknown as Ctx, ctx.now + LEASE_MS);
        // The stored template comes along (the delivery would read it right after, in a query of its own).
        const tpl = e.template ? ctx.db.query("templates").withIndex("by_project_name", (q) => q.eq("project", e.project).eq("name", e.template!.name)).first() : undefined;
        const out: Record<string, unknown> = { ...e, ...(hidden ? { ...said, ...left } : {}), ...patch };
        for (const [k, val] of Object.entries(out)) if (val === undefined) delete out[k];
        return { ...out, ...(e.template ? { [CLAIMED_TEMPLATE]: tpl ?? null } : {}) };
      },
    }),
    finish: internalMutation({
      args: {
        emailId: v.id("emails"),
        outcome: v.union(v.literal("sent"), v.literal("failed"), v.literal("retry")),
        messageId: v.optional(v.string()),
        error: v.optional(errorV),
        retryInMs: v.optional(v.number()),
        droppedHeaders: v.optional(v.array(v.string())),
        /** What the answer to the send said of its recipients (`SendResult` of a transport). */
        bounced: v.optional(v.array(v.string())),
        suppressed: v.optional(v.array(v.string())),
      },
      handler: (ctx, a) => {
        const e = ctx.db.get(a.emailId);
        if (!e) return null;
        const hidden = isSensitive(ctx, e);
        if (e.status !== "sending") {
          // Given up as unknown, and it was sent after all. A sensitive one is never sent again, so this is its provider id:
          // the events that come still count, and are stored as its events are.
          // (`failed`: an ordinary one with no `to` left is `suppressed`, by a later try.)
          if (hidden && e.status === "failed" && !e.messageId && a.messageId) {
            ctx.db.patch(a.emailId, { messageId: a.messageId });
            storeSaidBounces(ctx as unknown as Ctx, a.messageId, a.bounced ?? []);
            applyEarlyEvents(ctx as unknown as Ctx, a.emailId, a.messageId, true);
          }
          return null;
        }
        const error = a.error && hidden ? { code: a.error.code, message: NOT_KEPT } : a.error;
        const extra = hidden
          ? {}
          : {
              ...(a.droppedHeaders?.length ? { droppedHeaders: a.droppedHeaders } : {}),
              ...(a.suppressed?.length ? { suppressed: [...new Set([...(e.suppressed ?? []), ...a.suppressed.map((r) => r.trim().toLowerCase())])] } : {}),
            };
        if (a.outcome === "sent") {
          ctx.db.patch(a.emailId, { status: "sent", messageId: a.messageId!, sentAt: ctx.now, error: undefined, ...extra });
          // The thread's message of this email, looked up once for the timeline event and the Message-ID below.
          const tid = e.threadId ? ctx.db.normalizeId("threads", e.threadId) : null;
          const out = tid ? threadMessageOf(ctx, tid, e) : null;
          deliveryEvent(ctx as unknown as Ctx, e as EmailDoc, e.status, "sent", {}, out);
          // The provider's id is the email's Message-ID: the thread's outbound message records it, so an answer
          // (In-Reply-To / References) finds its thread without a token in the Reply-To.
          const mid = normalizeMessageId(a.messageId);
          if (out && mid && !out.messageIdHeader) ctx.db.patch(out._id, { messageIdHeader: mid, messageIdRaw: bareMessageId(a.messageId)! });
          // Events can arrive before `finish` commits (the provider is fast): apply the ones already stored, exactly
          // as `applyEvent` would have (status, suppression, onEvent hook), with the bounces the answer itself said.
          storeSaidBounces(ctx as unknown as Ctx, a.messageId!, a.bounced ?? []);
          applyEarlyEvents(ctx as unknown as Ctx, a.emailId, a.messageId!, hidden);
          forget(ctx as unknown as Ctx, e as EmailDoc);
        } else if (a.outcome === "failed" || ((hidden && ifReady(() => sensitiveRow(ctx, e))?.content?.deadline) || Infinity) <= ctx.now + (a.retryInMs ?? 30_000)) {
          // (Or a sensitive one whose next try would come after its deadline: it ends now, with this try's error.)
          ctx.db.patch(a.emailId, { status: "failed", ...(error ? { error } : {}), ...extra });
          forget(ctx as unknown as Ctx, e as EmailDoc);
          deliveryEvent(ctx as unknown as Ctx, e as EmailDoc, e.status, "failed", error ? { error } : {});
        }
        else {
          const jobId = ctx.scheduler.runAfter(a.retryInMs ?? 30_000, unsafeRef<"mutation">("lib:deliver"), { emailId: a.emailId });
          ctx.db.patch(a.emailId, { status: "queued", jobId, ...(error ? { error } : {}) });
        }
        // The email left `sending` (every outcome above). Its sweep stays: it disarms itself once nothing is sending.
        return null;
      },
    }),
    deliver: internalAction({ args: { emailId: v.id("emails") }, handler: (ctx, { emailId }) => deliver(ctx, emailId) }),
    templateFor: internalQuery({
      args: { project: v.string(), name: v.string() },
      handler: (ctx, a) => ctx.db.query("templates").withIndex("by_project_name", (q) => q.eq("project", a.project).eq("name", a.name)).first(),
    }),
    /**
     * A send claimed more than LEASE_MS ago never finished (Worker died mid-send): fail it, never resend blind. Armed
     * by `claim` (one job at a time; a run that finds nothing `sending` arms none); `lib:maintain` arms it too, daily.
     */
    sweep: internalMutation({
      args: {},
      handler: (ctx) => sweepSending(ctx as unknown as Ctx),
    }),

    /** What is due of the `sensitive` sends: one past its deadline ends, and one that ended long enough ago is deleted. */
    sweepSensitive: internalMutation({ args: {}, handler: (ctx) => sweepSensitive(ctx as unknown as Ctx) }),

    /**
     * Deletes the closed and spam conversations past their mailbox's retention (with their messages; the messages'
     * files are then collected by file GC). Run daily by `lib:maintain`; bounded per run, schedules itself again while
     * there is more.
     */
    purge: internalMutation({
      args: {},
      handler: (ctx) => purgeExpired(ctx as unknown as Ctx),
    }),

    // ---------------------------------------------------------------- events
    applyEvents: internalMutation({
      args: { events: v.array(v.any()) },
      handler: (ctx, a) => {
        let used: boolean | undefined;
        return a.events.map((ev) => applyEvent(ctx as unknown as Ctx, ev as DeliveryEvent, () => (used ??= sensitiveUsed(ctx as unknown as Ctx))));
      },
    }),

    // ---------------------------------------------------------------- suppressions
    suppress: mutation({
      args: { project: v.optional(v.string()), email: v.string(), reason: v.optional(v.string()) },
      handler: (ctx, a) => {
        const project = a.project ?? "default";
        const email = parseAddress(a.email).email;
        const prev = ctx.db.query("suppressions").withIndex("by_project_email", (q) => q.eq("project", project).eq("email", email)).first();
        if (prev) return prev._id;
        return ctx.db.insert("suppressions", { project, email, reason: a.reason ?? "manual", at: ctx.now });
      },
    }),
    unsuppress: mutation({
      args: { project: v.optional(v.string()), email: v.string() },
      handler: (ctx, a) => {
        const row = ctx.db.query("suppressions").withIndex("by_project_email", (q) => q.eq("project", a.project ?? "default").eq("email", a.email.toLowerCase())).first();
        if (row) ctx.db.delete(row._id);
        return !!row;
      },
    }),
    suppressions: query({
      args: { project: v.optional(v.string()), paginationOpts: pageV },
      handler: (ctx, a) => ctx.db.query("suppressions").withIndex("by_project_email", (q) => q.eq("project", a.project ?? "default")).paginate(a.paginationOpts ?? { numItems: 100, cursor: null }),
    }),

    // ---------------------------------------------------------------- sender rules (inbound)
    /**
     * The sender rules, newest first. `mailbox`: that mailbox's own rules; `null`: the rules for every mailbox;
     * absent: all of them. `action` narrows the list. Rules for every mailbox come with `mailbox: null`.
     */
    senderRules: query({
      args: { mailbox: v.optional(v.union(v.string(), v.null())), action: v.optional(v.string()), paginationOpts: pageV },
      handler: (ctx, a) => {
        const page = a.paginationOpts ?? { numItems: 100, cursor: null };
        let q: any = a.mailbox === undefined ? ctx.db.query("senderRules") : ctx.db.query("senderRules").withIndex("by_mailbox", (i) => i.eq("mailbox", a.mailbox ?? ALL_MAILBOXES));
        if (a.action !== undefined) q = q.filter((f: RowFilter) => f.eq(f.field("action"), a.action));
        const r = q.order("desc").paginate(page);
        return { ...r, page: r.page.map((x: SenderRuleDoc) => ruleView(x)) };
      },
    }),
    /**
     * Adds a sender rule, or changes the one on the same pattern and mailbox. `pattern`: an address
     * (`ana@acme.com`) or a domain (`acme.com`, `@acme.com`, `*.acme.com`), which covers its subdomains. `mailbox`:
     * a mailbox's name, or `null`/absent for every mailbox. `action`: `reject` (the email() hook refuses the message:
     * nothing is stored), `spam` (filed in a spam conversation, no auto-reply) or `allow` (never spam by the per-hour
     * limit, and it beats a broader rule: a blocked domain with one allowed address). At most 5000 per mailbox.
     */
    setSenderRule: mutation({
      args: {
        mailbox: v.optional(v.union(v.string(), v.null())),
        pattern: v.string(),
        action: v.union(...SENDER_ACTIONS.map((x) => v.literal(x))),
        note: v.optional(v.union(v.string(), v.null())),
        author: v.optional(v.string()),
      },
      handler: (ctx, a) => {
        const c = ctx as unknown as Ctx;
        const scope = scopeOf(c, a.mailbox);
        const { pattern, kind } = patternOf(a.pattern);
        const note = a.note === null ? undefined : a.note?.trim().slice(0, NOTE_MAX) || undefined;
        const prev = ctx.db.query("senderRules").withIndex("by_pattern", (q) => q.eq("pattern", pattern).eq("mailbox", scope)).first();
        if (prev) {
          ctx.db.patch(prev._id, { action: a.action, updatedAt: ctx.now, ...(a.note !== undefined ? { note } : {}), ...(a.author ? { author: a.author } : {}) });
          return ruleView(ctx.db.get(prev._id) as unknown as SenderRuleDoc);
        }
        const n = ctx.db.aggregate("senderRules", "per_mailbox").get([scope])?.count ?? 0;
        if (n >= MAX_RULES) fail("ValidationError", `at most ${MAX_RULES} sender rules per mailbox`);
        const id = ctx.db.insert("senderRules", {
          mailbox: scope,
          pattern,
          kind,
          action: a.action,
          ...(note ? { note } : {}),
          ...(a.author ? { author: a.author } : {}),
          createdAt: ctx.now,
          updatedAt: ctx.now,
          hits: 0,
        });
        return ruleView(ctx.db.get(id) as unknown as SenderRuleDoc);
      },
    }),
    /** Removes a sender rule: by id, or by `pattern` (as `setSenderRule` takes it) and `mailbox` (`null`: every mailbox). */
    removeSenderRule: mutation({
      args: { ruleId: v.optional(v.string()), mailbox: v.optional(v.union(v.string(), v.null())), pattern: v.optional(v.string()) },
      handler: (ctx, a) => {
        let row: { _id: GenericId<"senderRules"> } | null = null;
        if (a.ruleId !== undefined) {
          const id = ctx.db.normalizeId("senderRules", a.ruleId);
          row = id ? ctx.db.get(id) : null;
        } else if (a.pattern !== undefined) {
          const { pattern } = patternOf(a.pattern);
          row = ctx.db.query("senderRules").withIndex("by_pattern", (q) => q.eq("pattern", pattern).eq("mailbox", a.mailbox ?? ALL_MAILBOXES)).first();
        } else fail("ValidationError", "removeSenderRule: ruleId or pattern");
        if (row) ctx.db.delete(row._id);
        return !!row;
      },
    }),
    /**
     * The rules that match `email` for `mailbox`, most specific first (address, then each domain; the mailbox's own
     * rule before the rule for every mailbox), and the one inbound mail from it would follow (`effective`: an
     * `allow` counts only for a From that passes DMARC; `verified: false` leaves allows out).
     */
    matchSender: query({
      args: { mailbox: v.string(), email: v.string(), verified: v.optional(v.boolean()) },
      handler: (ctx, a) => {
        const c = ctx as unknown as Ctx;
        const rules = rulesMatching(c, a.mailbox, a.email);
        const verdict = screen(c, { mailbox: a.mailbox, from: a.email, dmarc: a.verified === false ? "none" : "pass" });
        return { effective: verdict?.rule ?? null, rules: rules.map(ruleView) };
      },
    }),
    /**
     * The email() hook's check, before it stores anything: the verdict (a query: most mail passes, and a read needs
     * no write transaction). A `reject` is counted on its rule by `lib:countReject`.
     */
    screen: internalQuery({
      args: { mailbox: v.string(), from: v.string(), replyTo: v.optional(v.string()), envelopeFrom: v.optional(v.string()), dmarc: v.optional(v.string()) },
      handler: (ctx, a) => screen(ctx as unknown as Ctx, a),
    }),
    /** A message refused by the email() hook (`lib:screen` said `reject`): counted on the rule. */
    countReject: internalMutation({
      args: { rule: v.id("senderRules") },
      handler: (ctx, a) => countHit(ctx as unknown as Ctx, a.rule),
    }),

    // ---------------------------------------------------------------- templates
    upsertTemplate: mutation({
      args: { project: v.optional(v.string()), name: v.string(), subject: v.string(), html: v.string(), text: v.optional(v.string()), layout: v.optional(v.any()) },
      handler: (ctx, a) => {
        const project = a.project ?? "default";
        if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(a.name)) fail("ValidationError", "template name: [A-Za-z0-9._-], max 64");
        try {
          checkTemplate(a.subject);
          checkTemplate(a.html);
          if (a.text) checkTemplate(a.text);
        } catch (e) {
          fail("ValidationError", (e as Error).message);
        }
        const doc = { project, name: a.name, subject: a.subject, html: a.html, ...(a.text ? { text: a.text } : {}), ...(a.layout ? { layout: a.layout } : {}), updatedAt: ctx.now };
        const prev = ctx.db.query("templates").withIndex("by_project_name", (q) => q.eq("project", project).eq("name", a.name)).first();
        if (prev) {
          ctx.db.replace(prev._id, doc);
          return prev._id;
        }
        return ctx.db.insert("templates", doc);
      },
    }),
    removeTemplate: mutation({
      args: { project: v.optional(v.string()), name: v.string() },
      handler: (ctx, a) => {
        const row = ctx.db.query("templates").withIndex("by_project_name", (q) => q.eq("project", a.project ?? "default").eq("name", a.name)).first();
        if (row) ctx.db.delete(row._id);
        return !!row;
      },
    }),
    templates: query({ args: { project: v.optional(v.string()) }, handler: (ctx, a) => ctx.db.query("templates").withIndex("by_project_name", (q) => q.eq("project", a.project ?? "default")).collect() }),
    /** Renders a stored template with data (previews). */
    render: query({
      args: { project: v.optional(v.string()), name: v.string(), data: v.optional(v.any()) },
      handler: (ctx, a) => {
        const t = ctx.db.query("templates").withIndex("by_project_name", (q) => q.eq("project", a.project ?? "default").eq("name", a.name)).first();
        if (!t) return null;
        const layout = (t.layout as LayoutOptions | undefined) ?? cfg(ctx).layout;
        return renderStored({ subject: t.subject, html: t.html, ...(t.text ? { text: t.text } : {}), ...(layout ? { layout } : {}) }, (a.data ?? {}) as Record<string, unknown>);
      },
    }),

    // ---------------------------------------------------------------- mailboxes
    upsertMailbox: mutation({
      args: {
        name: v.string(),
        address: v.string(),
        /** Absent: keeps the stored one; null: clears it. */
        displayName: v.optional(v.union(v.null(), v.string())),
        /** Absent: keeps the stored one; null: clears it. */
        autoReply: v.optional(v.union(v.null(), v.object({ subject: v.string(), text: v.string(), html: v.optional(v.string()) }))),
        /** The domain's catch-all (one per domain). Absent: keeps the stored value; false or null: clears it. */
        catchAll: v.optional(v.union(v.null(), v.boolean())),
        /**
         * Days closed and spam conversations are kept (whole days, 1..36500; a missing kind is kept forever).
         * Absent: keeps the stored policy; null: clears it (kept forever).
         */
        retention: v.optional(v.union(v.null(), v.object({ closedDays: v.optional(v.number()), spamDays: v.optional(v.number()) }))),
      },
      handler: (ctx, a) => {
        if (!/^[a-z][a-z0-9_-]{0,39}$/.test(a.name)) fail("ValidationError", "mailbox name: [a-z][a-z0-9_-]*");
        const address = parseAddress(a.address).email;
        if (address.includes("+")) fail("ValidationError", "mailbox address cannot contain '+' (it carries thread tokens)");
        const taken = ctx.db.query("mailboxes").withIndex("by_address", (q) => q.eq("address", address)).first();
        if (taken && taken.name !== a.name) fail("ValidationError", `${address} already belongs to mailbox ${taken.name}`);
        const prev = ctx.db.query("mailboxes").withIndex("by_name", (q) => q.eq("name", a.name)).first();
        // Patch semantics: an absent field keeps its stored value, null clears it.
        const displayName = a.displayName === null ? undefined : (a.displayName ?? prev?.displayName);
        const autoReply = a.autoReply === null ? undefined : (a.autoReply ?? prev?.autoReply);
        const catchAll = a.catchAll === undefined ? !!prev?.catchAll : !!a.catchAll;
        const retention = a.retention === null ? undefined : a.retention === undefined ? prev?.retention : retentionOf(a.retention);
        if (catchAll) {
          const other = catchAllOf(ctx as unknown as Ctx, domainOf(address));
          if (other && other.name !== a.name) fail("ValidationError", `${domainOf(address)} already has a catch-all: mailbox ${other.name}`);
        }
        const doc = {
          name: a.name,
          address,
          ...(displayName ? { displayName } : {}),
          ...(autoReply ? { autoReply } : {}),
          ...(catchAll ? { catchAll: true } : {}),
          ...(retention ? { retention } : {}),
          nextNumber: prev?.nextNumber ?? 1,
          createdAt: prev?.createdAt ?? ctx.now,
        };
        if (prev) {
          ctx.db.replace(prev._id, doc);
          return prev._id;
        }
        return ctx.db.insert("mailboxes", doc);
      },
    }),
    removeMailbox: mutation({
      args: { name: v.string() },
      handler: (ctx, { name }) => {
        const m = ctx.db.query("mailboxes").withIndex("by_name", (q) => q.eq("name", name)).first();
        if (m) ctx.db.delete(m._id);
        // Its sender rules go with it (a mailbox made again with this name starts with none).
        if (m) for (const r of ctx.db.query("senderRules").withIndex("by_mailbox", (q) => q.eq("mailbox", name)).take(MAX_RULES)) ctx.db.delete(r._id);
        return !!m;
      },
    }),
    mailboxes: query({ args: {}, handler: (ctx) => ctx.db.query("mailboxes").collect() }),
    route: query({ args: { to: v.string() }, handler: (ctx, { to }) => routeOf(ctx as unknown as Ctx, to) }),
    /** The email() hook's route: `route` plus `screen` (the mailbox has sender rules to check; else lib:screen is skipped). */
    inboundRoute: internalQuery({
      args: { to: v.string() },
      handler: (ctx, { to }) => {
        const r = routeOf(ctx as unknown as Ctx, to);
        return r ? { ...r, screen: hasRules(ctx as unknown as Ctx, r.mailbox) } : null;
      },
    }),

    // ---------------------------------------------------------------- threads (inbox, mobile client)
    /**
     * A mailbox's threads, newest message first, paginated. Filters, each exact (index-backed; with several, the
     * most selective one is the index and the others filter its range): `status`; `assignee` (an app user id, or
     * `null` for unassigned); `unread` (true: threads with unread messages, false: none); `tag` (a tag id).
     * Snoozed threads are left out; `snoozed: true` lists only them, soonest to wake first (with `tag`: newest first).
     */
    threads: query({
      args: {
        mailbox: v.string(),
        status: v.optional(v.string()),
        assignee: v.optional(v.union(v.string(), v.null())),
        unread: v.optional(v.boolean()),
        tag: v.optional(v.string()),
        snoozed: v.optional(v.boolean()),
        paginationOpts: pageV,
      },
      handler: (ctx, a) => {
        const page = a.paginationOpts ?? { numItems: 30, cursor: null };
        const snoozed = a.snoozed === true;
        // Unassigned = no `assignee`: in the index order (and in filters) a missing field sorts before every string.
        const assignee = a.assignee === null ? undefined : a.assignee;
        const byAssignee = (q: RowFilter) => (a.assignee === undefined ? q : a.assignee === null ? q.lt(q.field("assignee"), "") : q.eq(q.field("assignee"), a.assignee));
        const filters: Array<(q: RowFilter) => unknown> = [snoozed ? (q) => q.eq(q.field("snoozed"), true) : (q) => q.neq(q.field("snoozed"), true)];
        if (a.tag !== undefined) {
          const tag = ctx.db.normalizeId("tags", a.tag);
          if (!tag) return { page: [], isDone: true, continueCursor: "e" };
          if (a.assignee !== undefined) filters.push(byAssignee);
          if (a.unread !== undefined) filters.push((q) => q.eq(q.field("hasUnread"), a.unread));
          let q: any =
            a.status === undefined
              ? ctx.db.query("threadTags").withIndex("by_tag", (q) => q.eq("mailbox", a.mailbox).eq("tag", tag))
              : ctx.db.query("threadTags").withIndex("by_tag_status", (q) => q.eq("mailbox", a.mailbox).eq("tag", tag).eq("status", a.status!));
          for (const f of filters) q = q.filter(f);
          const r = q.order("desc").paginate(page);
          return { ...r, page: r.page.map((x: any) => ctx.db.get(x.threadId)).filter((t: unknown) => t !== null) };
        }
        let q: any;
        if (snoozed) {
          // The snoozed list: soonest to wake first.
          filters.length = 0;
          if (a.status !== undefined) filters.push((q) => q.eq(q.field("status"), a.status));
          if (a.assignee !== undefined) filters.push(byAssignee);
          if (a.unread !== undefined) filters.push((q) => q.eq(q.field("hasUnread"), a.unread));
          q = ctx.db.query("threads").withIndex("by_mailbox_snoozed", (q) => q.eq("mailbox", a.mailbox).gt("snoozedUntil", null));
          for (const f of filters) q = q.filter(f);
          return q.order("asc").paginate(page);
        }
        if (a.assignee !== undefined) {
          q =
            a.status === undefined
              ? ctx.db.query("threads").withIndex("by_mailbox_assignee", (q) => q.eq("mailbox", a.mailbox).eq("assignee", assignee))
              : ctx.db.query("threads").withIndex("by_mailbox_assignee_status", (q) => q.eq("mailbox", a.mailbox).eq("assignee", assignee).eq("status", a.status!));
          if (a.unread !== undefined) filters.push((q) => q.eq(q.field("hasUnread"), a.unread));
        } else if (a.unread !== undefined) {
          q =
            a.status === undefined
              ? ctx.db.query("threads").withIndex("by_mailbox_unread", (q) => q.eq("mailbox", a.mailbox).eq("hasUnread", a.unread))
              : ctx.db.query("threads").withIndex("by_mailbox_unread_status", (q) => q.eq("mailbox", a.mailbox).eq("hasUnread", a.unread).eq("status", a.status!));
        } else {
          q =
            a.status === undefined
              ? ctx.db.query("threads").withIndex("by_mailbox_last", (q) => q.eq("mailbox", a.mailbox))
              : ctx.db.query("threads").withIndex("by_mailbox_status", (q) => q.eq("mailbox", a.mailbox).eq("status", a.status!));
        }
        for (const f of filters) q = q.filter(f);
        return q.order("desc").paginate(page);
      },
    }),
    /**
     * A mailbox's counts, from aggregates the writes keep (a few group reads, no thread scan): threads, unread
     * messages and unread threads, in all and by status; the same for one `assignee` (user id, or `null` =
     * unassigned) when given; and per tag of the mailbox. Snoozed threads are counted apart (`snoozed`), not in
     * `all` / `byStatus`.
     */
    counts: query({
      args: { mailbox: v.string(), assignee: v.optional(v.union(v.string(), v.null())) },
      handler: (ctx, a) => {
        const mailbox = byStatus();
        for (const r of ctx.db.aggregate("threads", "by_status").range((q) => q.eq("mailbox", a.mailbox))) addGroup(mailbox, r.group[1], String(r.group[2]), r.group[3], r);
        let assignee: CountsByStatus | undefined;
        if (a.assignee !== undefined) {
          assignee = byStatus();
          const who = a.assignee ?? undefined;
          for (const r of ctx.db.aggregate("threads", "by_assignee").range((q) => q.eq("mailbox", a.mailbox).eq("assignee", who))) addGroup(assignee, r.group[2], String(r.group[3]), r.group[4], r);
        }
        const tags: Record<string, CountsByStatus> = {};
        for (const t of ctx.db.query("tags").withIndex("by_mailbox", (q) => q.eq("mailbox", a.mailbox)).collect()) tags[t._id] = byStatus();
        for (const r of ctx.db.aggregate("threadTags", "counts").range((q) => q.eq("mailbox", a.mailbox))) {
          const c = tags[String(r.group[1])];
          if (c) addGroup(c, r.group[2], String(r.group[3]), r.group[4], r);
        }
        return { ...mailbox, ...(assignee ? { assignee } : {}), tags };
      },
    }),
    thread: query({
      args: { threadId: v.string() },
      handler: (ctx, { threadId }) => {
        const id = ctx.db.normalizeId("threads", threadId);
        const thread = id ? ctx.db.get(id) : null;
        if (!thread) return null;
        const messages = ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("threadId", thread._id)).collect();
        return { thread: thread as ThreadOut, messages };
      },
    }),
    /**
     * The conversations the mailbox wrote in (its Sent view): threads with a reply or a new conversation sent from it,
     * by its latest one, newest first. `before` (the answer's `next`, an opaque cursor) goes on to older ones. Internal
     * notes and auto-replies are not sent mail here (a note is no message out; an auto-reply is no message of the
     * thread).
     */
    sent: query({
      args: { mailbox: v.string(), limit: v.optional(v.number()), before: v.optional(v.string()) },
      handler: (ctx, a) => {
        const mb = ctx.db.query("mailboxes").withIndex("by_name", (q) => q.eq("name", a.mailbox)).first();
        if (!mb) return { page: [], next: null };
        const limit = Math.min(Math.max(Math.trunc(a.limit ?? 30), 1), 100);
        // The cursor is the last message looked at: its time and id. The next page starts at that time (`lte`) and
        // skips up to and including that message, in the index's order (time, then creation, then id), so messages
        // sharing its millisecond are neither lost nor seen twice.
        const cursor = parseSentCursor(a.before);
        // Messages from the mailbox's address, newest first; a thread counts at its newest outbound message only, so a
        // later page never lists it again for an older one.
        const scan = limit * 4 + 20;
        const fetch = (n: number) =>
          ctx.db
            .query("messages")
            .withIndex("by_sender", (q) => {
              const r = q.eq("mailbox", a.mailbox).eq("fromEmail", mb.address);
              return cursor ? r.lte("at", cursor.at) : r;
            })
            .order("desc")
            .take(n);
        // Past the messages sharing the cursor's millisecond: fetched until the cursor and a full window after it are in
        // hand (or there is nothing more), so a burst in one millisecond never ends the paging early.
        let n = scan + (cursor ? scan : 0);
        let rows = fetch(n);
        let start = 0;
        for (;;) {
          if (cursor) {
            const k = rows.findIndex((m) => m._id === cursor.id);
            // The cursor's message is gone (deleted): start after every message of its millisecond.
            start = k >= 0 ? k + 1 : rows.findIndex((m) => m.at < cursor.at);
            if (start < 0) start = rows.length;
          }
          if (rows.length < n || rows.length - start >= scan || n >= SENT_MAX_FETCH) break;
          n = Math.min(n * 2, SENT_MAX_FETCH);
          rows = fetch(n);
        }
        const window = rows.slice(start, start + scan);
        const page: any[] = [];
        // Still scheduled (or queued for later): not sent yet, so not in Sent. Canceled or suppressed before it went
        // (`unsent`): never sent. Every message from the mailbox's address is in `by_sender`, so a newer sent message
        // of a thread is either in this window before it (`seen`), at the cursor's millisecond before the window
        // (`paged`: listed on an earlier page), or newer than the cursor (looked up, only when paging).
        const sentMail = (x: { direction: string; scheduledFor?: number; unsent?: boolean; fromEmail: string }) => x.direction === "outbound" && x.scheduledFor === undefined && !x.unsent && x.fromEmail === mb.address;
        const seen = new Set<string>(rows.slice(0, start).filter(sentMail).map((x) => x.threadId));
        let next: string | null = null;
        for (const m of window) {
          if (!sentMail(m) || seen.has(m.threadId)) continue;
          seen.add(m.threadId);
          if (cursor) {
            // Newer than the cursor is after `m` (m.at ≤ cursor.at). The scan stops at the first outbound one from
            // the mailbox (scheduled or unsent ones are rare: looked past in a second, full read).
            const later = (n?: number) => {
              const q = ctx.db
                .query("messages")
                .withIndex("by_thread", (q) => q.eq("threadId", m.threadId).gt("at", cursor.at))
                .filter((q) => q.and(q.eq(q.field("direction"), "outbound"), q.eq(q.field("fromEmail"), mb.address)));
              return n === undefined ? q.collect() : q.take(n);
            };
            const first = later(4);
            if (first.some(sentMail) || (first.length === 4 && later().some(sentMail))) continue;
          }
          const thread = ctx.db.get(m.threadId);
          if (!thread) continue;
          page.push({ ...thread, lastSentAt: m.at });
          if (page.length === limit) {
            next = sentCursor(m);
            break;
          }
        }
        // A full window that did not fill the page: older messages may still hold sent threads.
        if (next === null && window.length === scan) next = sentCursor(window[window.length - 1]!);
        return { page, next };
      },
    }),
    /** Unread messages and thread counts per mailbox (aggregate: O(mailboxes)). */
    unread: query({
      args: { mailboxes: v.optional(v.array(v.string())) },
      handler: (ctx, a) => {
        const names = a.mailboxes ?? ctx.db.query("mailboxes").collect().map((m) => m.name);
        const out: Record<string, { unread: number; threads: number }> = {};
        // From `by_status` (a few groups per mailbox), the aggregate the writes keep anyway.
        for (const n of names) {
          let unread = 0;
          let threads = 0;
          for (const g of ctx.db.aggregate("threads", "by_status").range((q) => q.eq("mailbox", n))) {
            unread += Number(g.sum.unreadCount ?? 0);
            threads += g.count;
          }
          out[n] = { unread, threads };
        }
        return out;
      },
    }),
    search: query({
      args: { query: v.string(), mailbox: v.optional(v.string()), limit: v.optional(v.number()) },
      handler: (ctx, a) => {
        const rows = (ctx.db.query("messages") as any)
          .withSearchIndex("search", (s: any) => {
            const b = s.search("searchText", a.query);
            return a.mailbox === undefined ? b : b.eq("mailbox", a.mailbox);
          })
          .take(Math.min(50, a.limit ?? 20));
        // Each hit carries its thread's state now (status, unread, assignee, snooze), so a client can act on it (archive
        // or reopen, read or unread) without loading the thread. A hit whose thread is gone is left out.
        const threads = new Map<string, any>();
        const out: any[] = [];
        for (const m of rows) {
          if (!threads.has(m.threadId)) threads.set(m.threadId, ctx.db.get(m.threadId));
          const t = threads.get(m.threadId);
          if (!t) continue;
          out.push({
            messageId: m._id,
            threadId: m.threadId,
            mailbox: m.mailbox,
            direction: m.direction,
            subject: m.subject,
            from: m.from,
            snippet: m.snippet,
            at: m.at,
            status: t.status,
            unreadCount: t.unreadCount,
            ...(t.assignee ? { assignee: t.assignee, ...(t.assigneeName ? { assigneeName: t.assigneeName } : {}) } : {}),
            ...(t.snoozed ? { snoozedUntil: t.snoozedUntil } : {}),
            tags: t.tags ?? [],
          });
        }
        return out;
      },
    }),
    markRead: mutation({
      args: { threadId: v.id("threads") },
      handler: (ctx, { threadId }) => {
        const t = ctx.db.get(threadId);
        if (t && (t.unreadCount || t.hasUnread !== false)) writeThread(ctx as unknown as Ctx, t, { unreadCount: 0 });
        return !!t;
      },
    }),
    setStatus: mutation({
      args: { threadId: v.id("threads"), status: v.union(v.literal("open"), v.literal("waiting"), v.literal("closed"), v.literal("spam")), author: v.optional(v.string()) },
      handler: (ctx, a) => {
        const t = ctx.db.get(a.threadId);
        if (!t) return fail("NotFound", "thread not found");
        if (t.status !== a.status) writeThread(ctx as unknown as Ctx, t, { status: a.status, activityAt: ctx.now }, a.author);
        return a.status;
      },
    }),
    /**
     * Deletes a conversation now, whatever its status: the thread and its messages (notes included); file GC then
     * collects their `.eml` and attachments. The send log (`emails`) keeps the emails it sent; the thread's emails still
     * queued or scheduled are canceled (`canceled`: how many). A very long thread's messages go in batches, after the
     * thread is already gone. Unknown id: `{ deleted: false }`.
     */
    deleteThread: mutation({
      args: { threadId: v.string() },
      handler: (ctx, a) => {
        const id = ctx.db.normalizeId("threads", a.threadId);
        const t = id ? ctx.db.get(id) : null;
        if (!t) return { deleted: false };
        // A reply or new conversation still waiting to go (queued, scheduled) goes no more: its thread is gone.
        let canceled = 0;
        for (const status of ["queued", "scheduled"] as const) {
          // `by_thread_status`: the thread's own emails in that status (not every queued email of the mailbox, filtered).
          for (const e of threadEmails(ctx, t._id, status)) {
            if (e.jobId) ctx.scheduler.cancel(e.jobId);
            ctx.db.patch(e._id, { status: "canceled" });
            canceled++;
          }
        }
        if (t.snoozeJob) ctx.scheduler.cancel(t.snoozeJob);
        ctx.db.delete(t._id);
        if (dropMessages(ctx as unknown as Ctx, t._id)) ctx.scheduler.runAfter(0, unsafeRef<"mutation">("lib:dropMessages"), { threadId: t._id });
        return { deleted: true, mailbox: t.mailbox, canceled };
      },
    }),
    dropMessages: internalMutation({
      args: { threadId: v.string() },
      handler: (ctx, a) => {
        if (dropMessages(ctx as unknown as Ctx, a.threadId as GenericId<"threads">)) ctx.scheduler.runAfter(0, unsafeRef<"mutation">("lib:dropMessages"), a);
        return null;
      },
    }),
    /** Replies from the inbox: sent from the mailbox address, Reply-To carries the thread token, threading headers set. */
    reply: mutation({
      args: {
        threadId: v.id("threads"),
        text: v.string(),
        html: v.optional(v.string()),
        ...conversationArgs,
        quoteHeader: v.optional(v.string()),
        author: v.optional(v.string()),
        cc: v.optional(v.array(v.string())),
        /** Blind copies: in the envelope only, never in a header the recipients see; stored on the thread message. */
        bcc: v.optional(v.array(v.string())),
        sendAt: v.optional(v.number()),
        attachments: inboxAttachmentsV,
      },
      handler: (ctx, a) => {
        const thread = ctx.db.get(a.threadId);
        if (!thread) return fail("NotFound", "thread not found");
        if (thread.status === "spam") return fail("ValidationError", "cannot reply to spam");
        if (!a.text.trim()) return fail("ValidationError", "text is required");
        if (a.text.length > 50_000) return fail("ValidationError", "text: at most 50k characters");
        const mb = ctx.db.query("mailboxes").withIndex("by_name", (q) => q.eq("name", thread.mailbox)).first();
        if (!mb) return fail("NotFound", `mailbox ${thread.mailbox} not found`);
        // The message answered and quoted: the latest inbound one, except from someone the thread only ever
        // blind-copied (`thread.blind`, kept on every send; quoting or citing their answer would show the contact who
        // was copied).
        const blind = new Set(thread.blind ?? []);
        const last =
          ctx.db
            .query("messages")
            .withIndex("by_thread", (q) => q.eq("threadId", thread._id))
            .order("desc")
            .filter((q) => q.eq(q.field("direction"), "inbound"))
            // Bounded: past this many blind-copied answers in a row the reply goes out without a quote or citation
            // (never with one from a blind-copied sender).
            .take(blind.size ? 500 : 1)
            .find((m) => !blind.has(m.from.email.toLowerCase())) ?? null;
        // Cited as written: Gmail threads a reply only when In-Reply-To / References match the Message-ID exactly.
        const cited = last ? citedId(last) : null;
        const refs = last && cited ? [...citedRefs(last).slice(-20), cited] : [];
        const headers: Record<string, string> = refs.length ? { "In-Reply-To": `<${cited}>`, References: refs.map((r) => `<${r}>`).join(" ") } : {};
        const quote = last ? { header: a.quoteHeader?.trim() || defaultQuoteHeader(last.at, last.from), text: last.text.split("\n").slice(0, 40).join("\n") } : undefined;
        const body = conversationalBody(a, quote);
        const to = [{ email: thread.contact, ...(thread.contactName ? { name: thread.contactName } : {}) }];
        const files = attachmentRows(ctx as unknown as Ctx, a.attachments);
        let messageId: GenericId<"messages"> | undefined;
        const sent = doSend(ctx as unknown as Ctx, {
          project: `mailbox:${thread.mailbox}`,
          from: { email: mb.address, ...(mb.displayName ? { name: mb.displayName } : {}) },
          to,
          ...(a.cc?.length ? { cc: a.cc } : {}),
          ...(a.bcc?.length ? { bcc: a.bcc } : {}),
          ...threadReplyTo(ctx as unknown as Ctx, mb, thread),
          subject: replySubject(thread.subject),
          text: body.text,
          html: body.html,
          headers,
          threadId: thread._id,
          ...(a.sendAt ? { sendAt: a.sendAt } : {}),
          ...(mimeParts(a.attachments).length ? { attachments: mimeParts(a.attachments) } : {}),
        }, (email) => (messageId = appendOutbound(ctx as unknown as Ctx, thread, mb, { text: a.text, ...(body.stored ? { html: body.stored } : {}), email, ...(a.author ? { author: a.author } : {}), to, ...(a.cc?.length ? { cc: parseAddressList(a.cc) } : {}), ...(a.bcc?.length ? { bcc: parseAddressList(a.bcc) } : {}), attachments: files })));
        return { emailId: sent.id, messageId: messageId!, status: sent.status };
      },
    }),
    /** Marks a thread unread again (one unread message; the aggregate follows). */
    markUnread: mutation({
      args: { threadId: v.id("threads") },
      handler: (ctx, { threadId }) => {
        const t = ctx.db.get(threadId);
        if (t && (!t.unreadCount || t.hasUnread !== true)) writeThread(ctx as unknown as Ctx, t, { unreadCount: t.unreadCount || 1 });
        return !!t;
      },
    }),
    /** Assigns a thread to a member (`assignee` = app user id), or clears it with `null`. */
    assign: mutation({
      args: { threadId: v.id("threads"), assignee: v.union(v.string(), v.null()), assigneeName: v.optional(v.string()), author: v.optional(v.string()) },
      handler: (ctx, a) => {
        const t = ctx.db.get(a.threadId);
        if (!t) return fail("NotFound", "thread not found");
        writeThread(ctx as unknown as Ctx, t, a.assignee === null ? { assignee: undefined, assigneeName: undefined } : { assignee: a.assignee, assigneeName: a.assigneeName ?? undefined }, a.author);
        return a.assignee;
      },
    }),
    /**
     * A new conversation started from the inbox: a thread (next number, token) whose contact is the first `to`,
     * the email sent from the mailbox address with the token in Reply-To (answers join the thread), status `waiting`.
     */
    compose: mutation({
      args: {
        mailbox: v.string(),
        to: v.array(v.string()),
        cc: v.optional(v.array(v.string())),
        /** Blind copies (see `reply`). */
        bcc: v.optional(v.array(v.string())),
        subject: v.string(),
        text: v.string(),
        html: v.optional(v.string()),
        ...conversationArgs,
        author: v.optional(v.string()),
        /** Send at this time (ms) instead of now (`scheduled`; see `scheduled` and `cancelScheduled`). */
        sendAt: v.optional(v.number()),
        attachments: inboxAttachmentsV,
      },
      handler: (ctx, a) => {
        const mb = ctx.db.query("mailboxes").withIndex("by_name", (q) => q.eq("name", a.mailbox)).first();
        if (!mb) return fail("NotFound", `mailbox ${a.mailbox} not found`);
        if (!a.text.trim()) return fail("ValidationError", "text is required");
        if (a.text.length > 50_000) return fail("ValidationError", "text: at most 50k characters");
        const body = conversationalBody(a);
        let to: EmailAddress[];
        try {
          to = parseAddressList(a.to);
        } catch (e) {
          return fail("ValidationError", (e as Error).message);
        }
        if (!to.length) return fail("ValidationError", "to: at least one recipient");
        const subject = a.subject.trim() || "(no subject)";
        const cc = a.cc?.length ? parseAddressList(a.cc) : undefined;
        const bcc = a.bcc?.length ? parseAddressList(a.bcc) : undefined;
        const number = mb.nextNumber;
        ctx.db.patch(mb._id, { nextNumber: number + 1 });
        // Inserted with its first message counted (what appendOutbound would write next): one write.
        const blind = blindAfter({ contact: to[0]!.email }, { to, ...(cc ? { cc } : {}), ...(bcc ? { bcc } : {}) });
        const doc = {
          mailbox: a.mailbox,
          number,
          subject,
          subjectKey: subjectKey(subject),
          contact: to[0]!.email,
          ...(to[0]!.name ? { contactName: to[0]!.name } : {}),
          status: "waiting",
          token: token(ctx as unknown as Ctx),
          messageCount: 1,
          unreadCount: 0,
          hasUnread: false,
          lastMessageAt: ctx.now,
          activityAt: ctx.now,
          snippet: snippetOf(a.text),
          ...(blind?.length ? { blind } : {}),
        };
        const threadId = ctx.db.insert("threads", doc);
        const thread = { _id: threadId, _creationTime: ctx.now, ...doc };
        const files = attachmentRows(ctx as unknown as Ctx, a.attachments);
        let messageId: GenericId<"messages"> | undefined;
        const sent = doSend(ctx as unknown as Ctx, {
          project: `mailbox:${a.mailbox}`,
          from: { email: mb.address, ...(mb.displayName ? { name: mb.displayName } : {}) },
          to,
          ...(a.cc?.length ? { cc: a.cc } : {}),
          ...(a.bcc?.length ? { bcc: a.bcc } : {}),
          ...threadReplyTo(ctx as unknown as Ctx, mb, thread),
          subject,
          text: body.text,
          html: body.html,
          threadId,
          ...(a.sendAt ? { sendAt: a.sendAt } : {}),
          ...(mimeParts(a.attachments).length ? { attachments: mimeParts(a.attachments) } : {}),
        }, (email) => (messageId = appendOutbound(ctx as unknown as Ctx, thread, mb, { text: a.text, ...(body.stored ? { html: body.stored } : {}), email, ...(a.author ? { author: a.author } : {}), to, ...(cc ? { cc } : {}), ...(bcc ? { bcc } : {}), attachments: files, counted: true })));
        return { threadId, emailId: sent.id, messageId: messageId!, status: sent.status, number };
      },
    }),
    /**
     * The latest threads of some mailboxes with all their messages (complete documents): what an offline client
     * keeps subscribed so its replica (and its local full-text search) covers recent mail.
     */
    recent: query({
      args: { mailboxes: v.array(v.string()), threads: v.optional(v.number()) },
      handler: (ctx, a) => {
        const n = Math.max(1, Math.min(200, a.threads ?? 50));
        const threads = a.mailboxes.flatMap((mailbox) => ctx.db.query("threads").withIndex("by_mailbox_last", (q) => q.eq("mailbox", mailbox)).order("desc").take(n));
        const messages = threads.flatMap((t) => ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("threadId", t._id)).collect());
        return { threads: threads as ThreadOut[], messages };
      },
    }),
    /** An internal note on a thread (never sent). */
    note: mutation({
      args: { threadId: v.id("threads"), text: v.string(), author: v.optional(v.string()) },
      handler: (ctx, a) => {
        const thread = ctx.db.get(a.threadId);
        if (!thread) return fail("NotFound", "thread not found");
        const mb = ctx.db.query("mailboxes").withIndex("by_name", (q) => q.eq("name", thread.mailbox)).first();
        return appendOutbound(ctx as unknown as Ctx, thread, mb ?? { address: thread.mailbox }, { text: a.text, note: true, to: [], ...(a.author ? { author: a.author } : {}) });
      },
    }),
    ingest: internalMutation({ args: { message: v.any() }, handler: (ctx, a) => ingest(ctx as unknown as Ctx, a.message as IngestArgs) }),

    // ---------------------------------------------------------------- tags
    /** A mailbox's tags, in their order. */
    tags: query({
      args: { mailbox: v.string() },
      handler: (ctx, a) => ctx.db.query("tags").withIndex("by_mailbox", (q) => q.eq("mailbox", a.mailbox)).collect() as TagOut[],
    }),
    /** A new tag of a mailbox: `name` unique in it (ignoring case), `color` from TAG_COLORS (default gray), `order` (default: last). */
    createTag: mutation({
      args: { mailbox: v.string(), name: v.string(), color: v.optional(v.string()), order: v.optional(v.number()) },
      handler: (ctx, a) => {
        if (!ctx.db.query("mailboxes").withIndex("by_name", (q) => q.eq("name", a.mailbox)).first()) return fail("NotFound", `mailbox ${a.mailbox} not found`);
        const { name, nameKey } = tagName(a.name);
        if (ctx.db.query("tags").withIndex("by_mailbox_name", (q) => q.eq("mailbox", a.mailbox).eq("nameKey", nameKey)).first()) return fail("ValidationError", `mailbox ${a.mailbox} already has a tag ${name}`);
        const all = ctx.db.query("tags").withIndex("by_mailbox", (q) => q.eq("mailbox", a.mailbox)).take(MAX_TAGS_PER_MAILBOX + 1);
        if (all.length >= MAX_TAGS_PER_MAILBOX) return fail("ValidationError", `at most ${MAX_TAGS_PER_MAILBOX} tags per mailbox`);
        if (a.order !== undefined && !Number.isFinite(a.order)) return fail("ValidationError", "order: a finite number");
        const order = a.order ?? (all.length ? all[all.length - 1]!.order + 1 : 0);
        return ctx.db.insert("tags", { mailbox: a.mailbox, name, nameKey, color: tagColor(a.color ?? "gray"), order, createdAt: ctx.now });
      },
    }),
    /** Renames, recolors or moves a tag (absent fields are kept). The threads keep it (they hold its id). */
    updateTag: mutation({
      args: { tagId: v.string(), name: v.optional(v.string()), color: v.optional(v.string()), order: v.optional(v.number()) },
      handler: (ctx, a) => {
        const id = ctx.db.normalizeId("tags", a.tagId);
        const t = id ? ctx.db.get(id) : null;
        if (!t) return fail("NotFound", "tag not found");
        const patch: Record<string, unknown> = {};
        if (a.name !== undefined) {
          const { name, nameKey } = tagName(a.name);
          const other = ctx.db.query("tags").withIndex("by_mailbox_name", (q) => q.eq("mailbox", t.mailbox).eq("nameKey", nameKey)).first();
          if (other && other._id !== t._id) return fail("ValidationError", `mailbox ${t.mailbox} already has a tag ${name}`);
          Object.assign(patch, { name, nameKey });
        }
        if (a.color !== undefined) patch.color = tagColor(a.color);
        if (a.order !== undefined) {
          if (!Number.isFinite(a.order)) return fail("ValidationError", "order: a finite number");
          patch.order = a.order;
        }
        if (Object.keys(patch).length) ctx.db.patch(t._id, patch);
        return t._id;
      },
    }),
    /**
     * Deletes a tag and takes it off every thread (no timeline entry for that). Up to 200 threads in this
     * transaction, the rest in `lib:untag` jobs: until then those threads still list its id (clients skip ids that
     * are not in `tags`). Unknown id: `{ deleted: false }`.
     */
    deleteTag: mutation({
      args: { tagId: v.string() },
      handler: (ctx, a) => {
        const id = ctx.db.normalizeId("tags", a.tagId);
        const t = id ? ctx.db.get(id) : null;
        if (!t) return { deleted: false };
        ctx.db.delete(t._id);
        if (untagThreads(ctx as unknown as Ctx, t.mailbox, t._id)) ctx.scheduler.runAfter(0, unsafeRef<"mutation">("lib:untag"), { mailbox: t.mailbox, tag: t._id });
        return { deleted: true };
      },
    }),
    untag: internalMutation({
      args: { mailbox: v.string(), tag: v.string() },
      handler: (ctx, a) => {
        if (untagThreads(ctx as unknown as Ctx, a.mailbox, a.tag as GenericId<"tags">)) ctx.scheduler.runAfter(0, unsafeRef<"mutation">("lib:untag"), a);
        return null;
      },
    }),
    /** Sets a thread's tags (ids of its mailbox's tags, at most 20); returns them. Each change goes on the timeline. */
    setTags: mutation({
      args: { threadId: v.string(), tags: v.array(v.string()), author: v.optional(v.string()) },
      handler: (ctx, a) => setThreadTags(ctx as unknown as Ctx, threadOf(ctx as unknown as Ctx, a.threadId), a.tags, a.author),
    }),
    addTag: mutation({
      args: { threadId: v.string(), tag: v.string(), author: v.optional(v.string()) },
      handler: (ctx, a) => {
        const t = threadOf(ctx as unknown as Ctx, a.threadId);
        return setThreadTags(ctx as unknown as Ctx, t, [...(t.tags ?? []), a.tag], a.author);
      },
    }),
    removeTag: mutation({
      args: { threadId: v.string(), tag: v.string(), author: v.optional(v.string()) },
      handler: (ctx, a) => {
        const t = threadOf(ctx as unknown as Ctx, a.threadId);
        return setThreadTags(ctx as unknown as Ctx, t, (t.tags ?? []).filter((x: string) => x !== a.tag), a.author);
      },
    }),

    // ---------------------------------------------------------------- snooze
    /**
     * Snoozes a thread until `until` (ms, in the future, at most 366 days ahead), or wakes it now with `null`. A
     * snoozed thread is out of the default lists and counts. At `until` it comes back as new (see `wakePatch`); an
     * inbound message wakes it at once. Returns `until`.
     */
    snooze: mutation({
      args: { threadId: v.string(), until: v.union(v.number(), v.null()), author: v.optional(v.string()) },
      handler: (ctx, a) => {
        const c = ctx as unknown as Ctx;
        const t = threadOf(c, a.threadId);
        if (a.until === null) {
          if (t.snoozed) writeThread(c, t, wakePatch(c, t, "manual", a.author), a.author);
          return null;
        }
        if (!Number.isFinite(a.until) || a.until <= ctx.now) return fail("ValidationError", "until: a time in the future (ms)");
        if (a.until > ctx.now + MAX_SNOOZE_MS) return fail("ValidationError", "until: at most 366 days ahead");
        if (t.snoozeJob) ctx.scheduler.cancel(t.snoozeJob);
        const snoozeJob = ctx.scheduler.runAt(a.until, unsafeRef<"mutation">("lib:wake"), { threadId: t._id });
        recordEvent(c, t, "snoozed", { until: a.until, ...(t.snoozed ? { previous: t.snoozedUntil } : {}) }, a.author);
        // Retention counts from the wake-up: a closed thread snoozed to come back is never purged before it does.
        // A re-snooze starts from now, not from the previous wake-up (which already moved `activityAt`).
        const base = t.snoozed ? Math.min(t.activityAt ?? ctx.now, ctx.now) : (t.activityAt ?? t.lastMessageAt);
        writeThread(c, t, { snoozed: true, snoozedUntil: a.until, snoozeJob, activityAt: Math.max(base, a.until) }, a.author);
        return a.until;
      },
    }),
    wake: internalMutation({
      args: { threadId: v.string() },
      handler: (ctx, a) => {
        const c = ctx as unknown as Ctx;
        const id = ctx.db.normalizeId("threads", a.threadId);
        const t = id ? (ctx.db.get(id) as ThreadDoc | null) : null;
        if (!t?.snoozed || (t.snoozedUntil ?? 0) > ctx.now) return false;
        writeThread(c, t, wakePatch(c, t, "time"));
        return true;
      },
    }),

    // ---------------------------------------------------------------- scheduled sends
    /** A thread's emails still waiting for their `sendAt` (`reply` / `compose` with `sendAt`), soonest first. */
    scheduled: query({
      args: { threadId: v.string() },
      handler: (ctx, a) => {
        const id = ctx.db.normalizeId("threads", a.threadId);
        if (!id) return [];
        return threadEmails(ctx, id, "scheduled")
          .map((e) => {
            const m = threadMessageOf(ctx as unknown as Ctx, id, e);
            return { emailId: e._id, sendAt: e.sendAt, subject: e.subject, to: e.to, ...(e.cc ? { cc: e.cc } : {}), ...(m ? { messageId: m._id, ...(m.author ? { author: m.author } : {}), snippet: m.snippet } : {}) };
          });
      },
    }),
    /**
     * Cancels an email that has not gone yet (`scheduled` or `queued`) and removes its message from the thread. A
     * composed conversation left with no message is deleted. Anything else: `{ ok: false, status }`.
     */
    cancelScheduled: mutation({
      args: { emailId: v.string(), author: v.optional(v.string()) },
      handler: (ctx, a) => {
        const c = ctx as unknown as Ctx;
        const eid = ctx.db.normalizeId("emails", a.emailId);
        const e = eid ? ctx.db.get(eid) : null;
        if (!e) return fail("NotFound", "email not found");
        // Only mail that never left: scheduled, or queued and not tried yet. A queued email back from a transient
        // failure (attempts > 0) may already have reached the recipient: it stays, and so does its thread message.
        if (e.status !== "scheduled" && !(e.status === "queued" && !e.attempts)) return { ok: false, status: e.status };
        if (e.jobId) ctx.scheduler.cancel(e.jobId);
        ctx.db.patch(e._id, { status: "canceled" });
        forget(c, e as EmailDoc);
        const tid = e.threadId ? ctx.db.normalizeId("threads", e.threadId) : null;
        const t = tid ? (ctx.db.get(tid) as ThreadDoc | null) : null;
        if (!t) return { ok: true, status: "canceled" };
        const m = threadMessageOf(c, t._id, e);
        if (m) ctx.db.delete(m._id);
        const left = ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("threadId", t._id)).order("desc").take(50);
        if (!left.length) {
          if (t.snoozeJob) ctx.scheduler.cancel(t.snoozeJob);
          ctx.db.delete(t._id);
          dropMessages(c, t._id);
          return { ok: true, status: "canceled", ...(m ? { messageId: m._id } : {}), threadDeleted: true as const };
        }
        recordEvent(c, t, "scheduled_canceled", { emailId: e._id, ...(m ? { messageId: m._id } : {}) }, a.author);
        if (m) {
          // The thread's summary comes from the messages that are left.
          const latest = left[0]!;
          // The latest message that is not a note, however far back (notes never set the snippet or the turn).
          const sent =
            left.find((x) => x.direction !== "note") ??
            ctx.db
              .query("messages")
              .withIndex("by_thread", (q) => q.eq("threadId", t._id))
              .order("desc")
              .filter((q) => q.neq(q.field("direction"), "note"))
              .first();
          // Undo the status move a reply made, and only that kind: the timeline's latest status change goes back to
          // its `from` when an outbound message made it (`messageId`), that message is gone (this cancel or an earlier
          // one) and nothing changed the status since. A status set by hand (before or after) stays.
          const lastStatus = ctx.db
            .query("threadEvents")
            .withIndex("by_thread", (q) => q.eq("threadId", t._id))
            .order("desc")
            .take(50)
            .find((ev) => ev.kind === "status");
          // Also only when the contact's message is the latest again: another reply still on the thread keeps it waiting.
          const statusData = lastStatus?.data as Record<string, unknown> | undefined;
          const cause = typeof statusData?.messageId === "string" ? ctx.db.normalizeId("messages", statusData.messageId) : null;
          const causeGone = !!statusData?.messageId && (!cause || !ctx.db.get(cause));
          const undoMove =
            sent?.direction === "inbound" && lastStatus && causeGone && statusData?.to === t.status ? (statusData?.from as string | undefined) : undefined;
          writeThread(
            c,
            t,
            {
              messageCount: Math.max(0, t.messageCount - 1),
              ...(m.at >= t.lastMessageAt ? { lastMessageAt: latest.at } : {}),
              snippet: sent?.snippet ?? "",
              ...(undoMove ? { status: undoMove } : {}),
            },
            a.author,
          );
        }
        return { ok: true, status: "canceled", ...(m ? { messageId: m._id } : {}) };
      },
    }),

    // ---------------------------------------------------------------- presence
    /**
     * Who is on a thread ("Bia is replying"). Call it as a heartbeat (every ~10 s) with `state`, or with `null` to
     * leave. The row expires `ttlMs` (default 30 s, 5..120 s) after the last heartbeat: a scheduled job deletes it,
     * so `presence` subscribers see it go without polling. A heartbeat that changes nothing within half the TTL
     * writes nothing.
     */
    setPresence: mutation({
      args: {
        threadId: v.string(),
        userId: v.string(),
        name: v.string(),
        state: v.union(v.literal("viewing"), v.literal("replying"), v.null()),
        ttlMs: v.optional(v.number()),
      },
      handler: (ctx, a) => {
        const t = threadOf(ctx as unknown as Ctx, a.threadId);
        if (!a.userId || a.userId.length > 200) return fail("ValidationError", "userId: 1..200 characters");
        const name = a.name.trim().slice(0, 100);
        if (a.ttlMs !== undefined && !Number.isFinite(a.ttlMs)) return fail("ValidationError", "ttlMs: a number of ms (5000..120000)");
        const ttl = Math.min(Math.max(Math.trunc(a.ttlMs ?? PRESENCE_TTL), 5_000), 120_000);
        const row = ctx.db.query("presence").withIndex("by_thread", (q) => q.eq("threadId", t._id).eq("userId", a.userId)).first();
        if (a.state === null) {
          if (row) {
            if (row.jobId) ctx.scheduler.cancel(row.jobId); // a row from before the sweep
            ctx.db.delete(row._id);
          }
          return null;
        }
        const expiresAt = ctx.now + ttl;
        if (!row) {
          ctx.db.insert("presence", { threadId: t._id, mailbox: t.mailbox, userId: a.userId, name, state: a.state, since: ctx.now, expiresAt });
          armPresenceSweep(ctx as unknown as Ctx, expiresAt);
          return null;
        }
        // Nothing changes and the row is not due soon: no write. A shorter TTL than the row's (its expiry is later
        // than this heartbeat's) is a change: it falls through and the sweep comes sooner if it must.
        if (row.state === a.state && row.name === name && row.expiresAt - ctx.now > ttl / 2 && row.expiresAt <= expiresAt) return null;
        const patch: Record<string, unknown> = { state: a.state, name, expiresAt, ...(row.state !== a.state ? { since: ctx.now } : {}) };
        // A row from before the sweep moves to it: its own job is cancelled.
        if (row.jobId) {
          ctx.scheduler.cancel(row.jobId);
          Object.assign(patch, { jobId: undefined, jobAt: undefined });
        }
        ctx.db.patch(row._id, patch);
        // Every accepted extension checks the sweep (one read of its row): a pending sweep at or before the new expiry
        // stays (it finds this row not due and arms for the next soonest one), but a sweep that is gone (its job failed
        // for good) is armed again, so the row still expires.
        armPresenceSweep(ctx as unknown as Ctx, expiresAt);
        return null;
      },
    }),
    /** The per-row expiry job of rows written before 0.8.2: the row moves to the sweep (or goes, if expired). */
    expirePresence: internalMutation({
      args: { threadId: v.string(), userId: v.string() },
      handler: (ctx, a) => {
        const threadId = a.threadId as GenericId<"threads">;
        const row = ctx.db.query("presence").withIndex("by_thread", (q) => q.eq("threadId", threadId).eq("userId", a.userId)).first();
        if (!row) return null;
        if (row.expiresAt <= ctx.now) ctx.db.delete(row._id);
        else {
          ctx.db.patch(row._id, { jobId: undefined, jobAt: undefined });
          armPresenceSweep(ctx as unknown as Ctx, row.expiresAt);
        }
        return null;
      },
    }),
    /** Deletes the expired presence rows of this shard and arms itself for the soonest one left. */
    sweepPresence: internalMutation({ args: {}, handler: (ctx) => sweepPresence(ctx as unknown as Ctx) }),
    /** Who is on the thread now: `{ userId, name, state, since }`, oldest first. */
    presence: query({
      args: { threadId: v.string() },
      handler: (ctx, a) => {
        const id = ctx.db.normalizeId("threads", a.threadId);
        if (!id) return [];
        return ctx.db
          .query("presence")
          .withIndex("by_thread", (q) => q.eq("threadId", id))
          .collect()
          .sort((x, y) => x.since - y.since)
          .map((r) => ({ userId: r.userId, name: r.name, state: r.state as "viewing" | "replying", since: r.since }));
      },
    }),

    // ---------------------------------------------------------------- activity
    /**
     * A thread's timeline, oldest first (the latest `limit`, default 200, at most 1000): `{ kind, at, author?, data }`
     * with kind `status` `{ from, to }`, `assigned` `{ from, fromName?, to, toName? }` (ids or null), `tag_added` /
     * `tag_removed` `{ tag, name, color }`, `delivery` `{ emailId, status, previous, messageId?, recipient?, … }`,
     * `snoozed` `{ until, previous? }`, `unsnoozed` `{ reason: "time" | "inbound" | "manual", until }`, `scheduled`
     * `{ emailId, messageId, sendAt }`, `scheduled_canceled` `{ emailId, messageId? }`.
     */
    activity: query({
      args: { threadId: v.string(), limit: v.optional(v.number()) },
      handler: (ctx, a) => {
        const id = ctx.db.normalizeId("threads", a.threadId);
        // A deleted thread has no timeline, even while its events are still being dropped in batches.
        if (!id || !ctx.db.get(id)) return [];
        const n = Math.min(Math.max(Math.trunc(a.limit ?? 200), 1), 1000);
        return ctx.db
          .query("threadEvents")
          .withIndex("by_thread", (q) => q.eq("threadId", id))
          .order("desc")
          .take(n)
          .reverse() as ThreadEventOut[];
      },
    }),

    /**
     * The one daily cron (04:00 UTC): the retention purge (`lib:purge`), and a fallback for what has its own job: arms the sweep of
     * sends past their lease (`lib:sweep`, e.g. claimed by a version before the sweep job), wakes a snooze whose wake-up
     * job is gone, and fills `hasUnread` in on threads from before 0.7, a bounded batch per run, again at once while
     * there is more. Once that backfill finds nothing left it is marked done (`maintenance.hasUnread`) and never scans
     * again. While the new index is still backfilling after a deploy, it looks again in 10 minutes.
     */
    maintain: internalMutation({
      args: {},
      handler: (ctx) => {
        let filled = 0;
        let woken = 0;
        let more = false;
        // (Each in a run of its own: what is due may be much, and the rest of this does not wait for it.)
        const sending = ifReady(() => ctx.db.query("emails").withIndex("by_claim", (q) => q.eq("status", "sending")).first());
        if (sending !== null) armSweep(ctx as unknown as Ctx, sending ? (sending.claimedAt ?? 0) + LEASE_MS : ctx.now);
        const hidden = ifReady(() => ctx.db.query("sensitive").withIndex("by_at").first());
        if (hidden) armJob(ctx as unknown as Ctx, "sensitive", hidden.at);
        // The purge was a cron of its own in the same minute; it continues in `lib:purge` jobs while there is more. A
        // retried `maintain` (IndexNotReady below) purges again: what is left is only what was not due yet.
        let purged = 0;
        try {
          purged = purgeExpired(ctx as unknown as Ctx).threads;
        } catch (e) {
          if ((e as EmberError).code !== "IndexNotReady") throw e;
        }
        const done = maintenanceRow(ctx as unknown as Ctx, "hasUnread")?.done === true;
        try {
          if (!done) {
            for (const mailbox of threadMailboxes(ctx as unknown as Ctx)) {
              const rows = ctx.db
                .query("threads")
                .withIndex("by_mailbox_unread", (q) => q.eq("mailbox", mailbox).eq("hasUnread", undefined))
                .take(MAINTAIN_BUDGET - filled + 1);
              if (filled + rows.length > MAINTAIN_BUDGET) more = true;
              for (const t of rows.slice(0, MAINTAIN_BUDGET - filled)) ctx.db.patch(t._id, { hasUnread: t.unreadCount > 0 });
              filled = Math.min(MAINTAIN_BUDGET, filled + rows.length);
              if (more) break;
            }
          }
        } catch (e) {
          if ((e as EmberError).code !== "IndexNotReady") throw e;
          ctx.scheduler.runAfter(MAINTAIN_RETRY_MS, unsafeRef<"mutation">("lib:maintain"), {});
          return { filled, more: false, waiting: true, ...(purged ? { purged } : {}) };
        }
        // Every thread written since 0.7 has `hasUnread`: nothing left now means nothing left ever.
        if (!done && !more) setMaintenance(ctx as unknown as Ctx, "hasUnread", { done: true });
        // Separately: the snooze index may still be building when the unread one is live; the backfill goes on.
        try {
          // A snooze whose wake-up job is gone (it never should be) still ends.
          for (const mailbox of threadMailboxes(ctx as unknown as Ctx)) {
            const overdue = ctx.db
              .query("threads")
              .withIndex("by_mailbox_snoozed", (q) => q.eq("mailbox", mailbox).gt("snoozedUntil", null).lte("snoozedUntil", ctx.now - 60_000))
              .take(100);
            for (const t of overdue) writeThread(ctx as unknown as Ctx, t, wakePatch(ctx as unknown as Ctx, t, "time"));
            woken += overdue.length;
          }
        } catch (e) {
          if ((e as EmberError).code !== "IndexNotReady") throw e;
        }
        if (more) ctx.scheduler.runAfter(0, unsafeRef<"mutation">("lib:maintain"), {});
        return { filled, more, ...(woken ? { woken } : {}), ...(purged ? { purged } : {}) };
      },
    }),
  },
};

// ------------------------------------------------------------------------------------------------ hooks

async function onEmail(ctx: ActCtx, message: import("@freecorps/ember-server").InboundEmailMessage) {
  const c: EmailInstallConfig = ctx.component.config ?? {};
  if (message.rawSize > (c.maxInboundBytes ?? MAX_INBOUND)) {
    message.setReject("Message too large");
    return;
  }
  const route = (await ctx.runQuery(unsafeRef<"query">("lib:inboundRoute"), { to: message.to })) as { mailbox: string; tag: string | null; screen: boolean } | null;
  if (!route) {
    message.setReject("Address not found");
    return;
  }
  // The app's word on the recipient: before the body is read, and whatever a sender rule would say.
  if (c.hooks?.onRoute && (await routeRefused(ctx, named(c.hooks.onRoute), { to: message.to.toLowerCase(), mailbox: route.mailbox }))) {
    message.setReject("Message rejected");
    return;
  }
  const bytes = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const p = await parseInbound(bytes);
  const from = p.from ?? { email: message.from.toLowerCase() };
  // A sender the mailbox blocks with `reject` is refused before anything is stored (no rules: nothing to check).
  const verdict = route.screen === false ? null : (await ctx.runQuery(unsafeRef<"query">("lib:screen"), {
    mailbox: route.mailbox,
    from: from.email,
    ...(p.replyTo ? { replyTo: p.replyTo.email } : {}),
    ...(message.from ? { envelopeFrom: message.from } : {}),
    dmarc: p.auth.dmarc,
  })) as SenderVerdict | null;
  if (verdict?.action === "reject") {
    try {
      await ctx.runMutation(unsafeRef<"mutation">("lib:countReject"), { rule: verdict.rule._id });
    } catch (e) {
      console.warn(`ember email: reject not counted on rule ${verdict.rule._id}: ${(e as Error).message}`);
    }
    message.setReject("Message rejected");
    return;
  }
  // The app's filter: only for what no rule decided. Its failure or silence files the message as usual.
  const screened = !verdict && c.hooks?.onScreen ? await runScreen(ctx, c, named(c.hooks.onScreen), screenInput(route.mailbox, message, from, p)) : null;
  if (screened?.action === "reject") {
    message.setReject("Message rejected");
    return;
  }
  const canStore = !!ctx.env.EMBER_FILES;
  if (c.zeroAccess) {
    const sealedArgs = await zeroAccess(ctx, c, route.mailbox, bytes, p, canStore);
    if (sealedArgs === "refuse") {
      message.setReject("Mailbox unavailable");
      return;
    }
    if (sealedArgs) {
      const base = inboundArgs(route, message, from, p, screened);
      for (let sealed = sealedArgs, attempt = 1; ; attempt++) {
        try {
          await ctx.runMutation(unsafeRef<"mutation">("lib:ingest"), { message: { ...base, ...sealed.args } });
          return;
        } catch (e) {
          // Another message took this id's µs first (#292): sealed again under a fresh id, since the AAD binds it.
          if (!slotTaken(e) || attempt >= SEAL_ATTEMPTS) throw e;
          const again = await sealed.again();
          if (again === "refuse") {
            message.setReject("Mailbox unavailable");
            return;
          }
          sealed = again;
        }
      }
    }
  }
  // The raw message and the attachments are stored concurrently. The component's own files: they go with the message
  // (retention), also in an app that keeps its files, and when the message is never written.
  const [raw, ...attachments] = await Promise.all([
    canStore && c.storeRaw !== false ? ctx.storage.store(bytes, { contentType: "message/rfc822", collect: "unused" }) : Promise.resolve(undefined),
    ...(canStore ? p.attachments : []).map(async (a) => {
      const file = await ctx.storage.store(a.content, { contentType: a.contentType, collect: "unused" });
      return { filename: a.filename, contentType: a.contentType, file, size: a.content.length, ...(a.contentId ? { contentId: a.contentId } : {}), ...(a.inline ? { inline: true } : {}) };
    }),
  ]);
  const args: IngestArgs = {
    ...inboundArgs(route, message, from, p, screened),
    subject: p.subject,
    text: p.text,
    ...(p.html ? { html: p.html } : {}),
    ...(raw ? { raw } : {}),
    attachments,
    droppedAttachments: p.droppedAttachments + (canStore ? 0 : p.attachments.length),
  };
  await ctx.runMutation(unsafeRef<"mutation">("lib:ingest"), { message: args });
}

type Parsed = Awaited<ReturnType<typeof parseInbound>>;

/** The ingest args every inbound message has (routing, threading and authentication metadata: never content). */
function inboundArgs(route: { mailbox: string; tag: string | null }, message: { from: string }, from: EmailAddress, p: Parsed, screened: Exclude<InboundScreenVerdict, null> | null) {
  return {
    mailbox: route.mailbox,
    ...(route.tag ? { tag: route.tag } : {}),
    envelopeFrom: message.from,
    ...(p.messageId ? { messageId: p.messageId } : {}),
    ...(p.inReplyTo ? { inReplyTo: p.inReplyTo } : {}),
    references: p.references,
    ...(p.messageIdRaw ? { messageIdRaw: p.messageIdRaw } : {}),
    ...(p.referencesRaw.length ? { referencesRaw: p.referencesRaw } : {}),
    from,
    ...(p.replyTo ? { replyTo: p.replyTo } : {}),
    to: p.to,
    cc: p.cc,
    truncated: p.truncated,
    auth: p.auth,
    autoSubmitted: p.autoSubmitted,
    ...(p.date ? { date: p.date } : {}),
    ...(screened ? { screen: { category: screened.category, ...(screened.score !== undefined ? { score: screened.score } : {}), ...(screened.signals ? { signals: screened.signals } : {}) } } : {}),
  };
}

/** What the zero-access key query answers: the mailbox's key, an explicit "in clear", or null (no key); undefined: it returned nothing. */
type ZeroAccessKey = Parameters<InboundSealer>[0]["key"] | { sealed: false } | null | undefined;

/**
 * Zero-access (`config.zeroAccess`): the app's key query for the mailbox; with a key, the content sealed before
 * anything is stored (the sealed args), null to store in clear (`{ sealed: false }`, or no key without
 * `requireSealed`), "refuse" when the mailbox wants sealing and it cannot be done (the key query failed, no key under
 * `requireSealed`, no sealer registered, no files bucket, a failure): never stored in clear then.
 */
async function zeroAccess(ctx: ActCtx, c: EmailInstallConfig, mailbox: string, bytes: Uint8Array, p: Parsed, canStore: boolean): Promise<SealedArgs | null | "refuse"> {
  const za = c.zeroAccess!;
  let answer: ZeroAccessKey;
  try {
    // (`undefined` when it, or a query that it calls, returned nothing: refused below, not the `null` of "no key", #616.)
    answer = (await runQueryAsGiven(ctx, unsafeRef<"query">(named(za.key)), { mailbox })) as ZeroAccessKey;
  } catch (e) {
    console.error(`ember email: the zero-access key query failed for mailbox ${mailbox}: ${(e as Error).message}: message refused`);
    return "refuse";
  }
  if (answer === undefined) {
    console.error(`ember email: the zero-access key query for mailbox ${mailbox}, or a query that it calls, returned nothing (a forgotten \`return\`?): message refused. Return a key, \`null\` (no key) or \`{ sealed: false }\` (in clear) from each of them`);
    return "refuse";
  }
  if (answer && typeof answer === "object" && "sealed" in answer) {
    // (A key's row with a column of that name says nothing about the mailbox: never "in clear".)
    if (answer.sealed === false && !["scope", "epoch", "wkm", "publicKey"].some((f) => f in answer)) return null;
    console.error(`ember email: the zero-access key query answered an unknown shape for mailbox ${mailbox}: message refused`);
    return "refuse";
  }
  // Only `null` is "no key" (CodeRabbit, #207): another falsy answer (`false`, `0`, `""`, `undefined`) or any other
  // non-object is a malformed answer, refused rather than taken as leave to store in clear.
  if (answer === null) {
    if (!za.requireSealed) return null;
    console.error(`ember email: mailbox ${mailbox} has no zero-access key and the install requires sealing (requireSealed): message refused`);
    return "refuse";
  }
  // A key: `{ scope, epoch, wkm, publicKey }` with those types (Mira, #207). Any other object (`{}`, an error object, a
  // key missing a field) is refused, never handed to the sealer.
  const k = answer as { scope?: unknown; epoch?: unknown; wkm?: unknown; publicKey?: unknown };
  if (
    typeof answer !== "object" ||
    Array.isArray(answer) ||
    typeof k.scope !== "string" ||
    !k.scope ||
    !Number.isSafeInteger(k.epoch) ||
    (k.epoch as number) < 0 ||
    (k.wkm !== "hpke-x25519" && k.wkm !== "hpke-x25519-mlkem768") ||
    !(k.publicKey instanceof Uint8Array) ||
    !k.publicKey.length
  ) {
    console.error(`ember email: the zero-access key query answered an unknown shape for mailbox ${mailbox}: message refused`);
    return "refuse";
  }
  const key = answer;
  const name = ctx.component.name ?? "email";
  const sealer = sealers.get(name);
  if (!sealer || !canStore) {
    console.error(`ember email: mailbox ${mailbox} is zero-access but ${sealer ? "there is no files bucket" : "no sealer is registered (setEmailZeroAccess)"}: message refused`);
    return "refuse";
  }
  const shard = c.shard ?? "global:main";
  // The physical table (`<install path joined by $>$messages`): the id prefix and the AAD both name it.
  const table = `${name.split("/").join("$")}$messages`;
  const content = {
    subject: p.subject,
    text: p.text,
    ...(p.html ? { html: p.html } : {}),
    attachments: p.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, content: a.content, ...(a.contentId ? { contentId: a.contentId } : {}), ...(a.inline ? { inline: true } : {}) })),
    ...(c.storeRaw !== false ? { raw: bytes } : {}),
  };
  const store = (b: Uint8Array, contentType: string) => ctx.storage.store(b, { contentType, collect: "unused" });
  const refused = (e: unknown): "refuse" => {
    console.error(`ember email: sealing an inbound message for ${mailbox} failed: ${(e as Error).message}`);
    return "refuse";
  };
  /** Sealed (the files stored, the envelope bound to `id`) → the ingest args, and how to seal it again under another id. */
  const sealedUnder = (id: string, out: Awaited<ReturnType<InboundSealer>>, sealed: unknown): SealedArgs => ({
    args: { id, sealed, subject: "", text: "", attachments: out.attachments, ...(out.raw ? { raw: out.raw } : {}), droppedAttachments: p.droppedAttachments },
    again: async () => {
      const next = inboundId(table, ctx.now, true);
      try {
        // The same files under a new envelope when the sealer can; else the whole message sealed again.
        if (out.reseal) return sealedUnder(next, out, await out.reseal({ shard, table, docId: next }));
        const fresh = await sealer({ doc: { shard, table, docId: next }, key, content, store });
        return sealedUnder(next, fresh, fresh.sealed);
      } catch (e) {
        return refused(e);
      }
    },
  });
  const id = inboundId(table, ctx.now);
  try {
    const out = await sealer({ doc: { shard, table, docId: id }, key, content, store });
    return sealedUnder(id, out, out.sealed);
  } catch (e) {
    return refused(e);
  }
}

/** A sealed inbound message: its ingest args (id included), and the same message sealed again under a fresh id. */
type SealedArgs = { args: Partial<IngestArgs>; again: () => Promise<SealedArgs | "refuse"> };

/** Times a sealed inbound message is offered to `lib:ingest` (the first id, then fresh ones whose µs another took). */
const SEAL_ATTEMPTS = 5;

/** `DocumentExists { slot: true }`: another document holds that µs of the table; this id was never written. */
function slotTaken(e: unknown): boolean {
  const x = e as { code?: unknown; data?: { slot?: unknown } } | null;
  return x?.code === "DocumentExists" && x.data?.slot === true;
}

/**
 * The millisecond this isolate gives sealed inbound message ids in, per physical table (`inboundId`): the sequence's
 * last µs (0 before its first) and every µs handed out in it, the sequence's and the fresh ones.
 */
const inboundSlots = new Map<string, { ms: number; us: number; used: Set<number> }>();

/** A µs in 1–999 that `s` has not handed out (a random one, else the next free one after it; `s.used` has room). */
function freeMicro(s: { used: Set<number> }): number {
  const r = new Uint16Array(1);
  crypto.getRandomValues(r);
  let us = 1 + (r[0]! % 999);
  for (let i = 0; s.used.has(us) && i < 999; i++) us = (us % 999) + 1;
  return us;
}

/**
 * The id of a sealed inbound message, chosen before sealing (the envelope's AAD binds it), in the engine's format
 * (`makeIdMicros`). Compact storage keeps one document per µs of a table (`DocumentExists { slot: true }` otherwise,
 * #292), so: a new millisecond starts at a random µs in 1–999 (µs 0 is where the engine's own ids of a new
 * millisecond go: a message stored in clear, an outbound one); the same millisecond as this isolate's last id (or one
 * up to 1 s earlier: the clock stepped back) takes the next µs this isolate has not handed out, and past 999 the next
 * millisecond at a random µs. Two isolates in one millisecond collide ~1 in 1,000 per pair, and the caller seals
 * again under a `fresh` id: a random µs of that millisecond this isolate has not handed out, the sequence left where it
 * is (the other isolate's sequence follows the µs it took, so ours would keep meeting it). Either way, two ids of one
 * isolate never share a µs.
 */
function inboundId(table: string, nowMs: number, fresh = false): string {
  const clock = Math.max(0, Math.floor(nowMs));
  let s = inboundSlots.get(table);
  if (!s || !(clock <= s.ms && clock > s.ms - 1000)) inboundSlots.set(table, (s = { ms: clock, us: 0, used: new Set() }));
  let us = 0;
  if (!fresh && s.us > 0) {
    us = s.us + 1;
    while (us <= 999 && s.used.has(us)) us++;
  }
  if (us === 0 || us > 999 || s.used.size >= 999) {
    // A random µs: a fresh id, the sequence's start, or the next millisecond once this one is used up.
    if (us > 999 || s.used.size >= 999) inboundSlots.set(table, (s = { ms: s.ms + 1, us: 0, used: new Set() }));
    us = freeMicro(s);
  }
  if (!fresh) s.us = us;
  s.used.add(us);
  return makeIdMicros(table, s.ms * 1000 + us, Math.random);
}

const MAX_SCREEN_HEADERS = 100;
const MAX_SCREEN_HEADER_CHARS = 20_000;

function screenInput(mailbox: string, message: { from: string; to: string }, from: EmailAddress, p: Awaited<ReturnType<typeof parseInbound>>): InboundScreenInput {
  return {
    mailbox,
    recipient: message.to.toLowerCase(),
    envelopeFrom: message.from.toLowerCase(),
    from,
    ...(p.replyTo ? { replyTo: p.replyTo } : {}),
    to: p.to,
    cc: p.cc,
    subject: p.subject,
    text: p.text,
    ...(p.html ? { html: p.html } : {}),
    truncated: p.truncated,
    attachments: p.attachments.map((a) => ({ filename: a.filename, contentType: a.contentType, size: a.content.length, inline: a.inline })),
    auth: p.auth,
    autoSubmitted: p.autoSubmitted,
    ...(p.messageId ? { messageId: p.messageId } : {}),
    ...(p.inReplyTo ? { inReplyTo: p.inReplyTo } : {}),
    references: p.references,
    headers: screenHeaders(p.headers),
  };
}

/** Headers for the hook: top first, at most MAX_SCREEN_HEADERS, each value cut at 2000 and all of them at 20 000 characters. */
export function screenHeaders(headers: ReadonlyArray<{ key: string; value: string }>): Array<{ key: string; value: string }> {
  const out: Array<{ key: string; value: string }> = [];
  let budget = MAX_SCREEN_HEADER_CHARS;
  for (const h of headers) {
    if (out.length >= MAX_SCREEN_HEADERS || budget <= 0) break;
    const value = h.value.slice(0, Math.min(2000, budget));
    budget -= value.length;
    out.push({ key: h.key, value });
  }
  return out;
}

/** Whether `hooks.onRoute` refuses the message. A throw or an unknown answer does not: the message goes on as if there were no hook. */
async function routeRefused(ctx: ActCtx, hook: string, input: InboundRouteInput): Promise<boolean> {
  try {
    const r = (await ctx.runQuery(unsafeRef<"query">(hook), input)) as InboundRouteVerdict;
    // (A query that returns nothing answers `null` too.)
    if (r === null) return false;
    if (typeof r === "object" && typeof r.reject === "boolean") return r.reject;
    console.error(`ember email: onRoute hook answered an unknown shape for a message to ${input.mailbox}; not refused`);
  } catch (e) {
    console.error(`ember email: onRoute hook failed for a message to ${input.mailbox}: ${e instanceof Error ? e.message : String(e)}`);
  }
  return false;
}

/**
 * Calls `hooks.onScreen`, for at most `screenTimeoutMs` (at least 100 ms: a zero or negative setting would file every
 * message unscreened). A throw (of anything, null included), a timeout or an unknown answer: null.
 */
async function runScreen(ctx: ActCtx, c: EmailInstallConfig, hook: string, message: InboundScreenInput) {
  const ms = Math.max(MIN_SCREEN_TIMEOUT_MS, c.screenTimeoutMs ?? SCREEN_TIMEOUT_MS);
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(() => resolve("timeout"), ms)));
  const action = ctx.runAction(unsafeRef<"action">(hook), { message });
  // Past the timeout nobody awaits the action any more: its late failure must not surface as an unhandled rejection.
  action.catch(() => {});
  try {
    const r = await Promise.race([action, timeout]);
    if (r === "timeout") {
      console.warn(`ember email: onScreen hook timed out after ${ms} ms for a message to ${message.mailbox}; filed unscreened`);
      return null;
    }
    return screenVerdictOf(r);
  } catch (e) {
    console.error(`ember email: onScreen hook failed for a message to ${message.mailbox}: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

async function onEvents(ctx: ActCtx, batch: import("@freecorps/ember-server").ComponentQueueBatch) {
  const parsed: Array<{ ev: DeliveryEvent; msg: (typeof batch.messages)[number] }> = [];
  for (const m of batch.messages) {
    const ev = parseDeliveryEvent(m.body);
    if (!ev) {
      console.warn(`ember email: ignoring a message on ${batch.queue} that is not an Email Service event`);
      m.ack();
      continue;
    }
    parsed.push({ ev, msg: m });
  }
  if (!parsed.length) return;
  // One transaction per batch (events of a batch commit together; a failure retries the batch).
  await ctx.runMutation(unsafeRef<"mutation">("lib:applyEvents"), { events: parsed.map((p) => p.ev) });
  for (const p of parsed) p.msg.ack();
}

/**
 * The component. Install it once per app:
 *
 *   export default defineApp().use(email, { config: { domains: ["example.com"], rateLimit: { rate: 100, period: MINUTE } } });
 */
// ------------------------------------------------------------------------------------------------ dashboard

const emailStatusV = v.union(...["scheduled", "queued", "sending", "sent", "delivery_delayed", "delivered", "bounced", "complained", "failed", "suppressed", "canceled"].map((s) => v.literal(s)));
const addresses = (list: Array<{ email: string; name?: string }> | undefined) => (list ?? []).map((a) => a.email).join(", ");

/** What the dashboard shows of a sensitive email in the place of its recipients and subject. */
const HIDDEN = "(sensitive)";
const toWhom = (ctx: Pick<ReadCtx, "db">, e: { _id: GenericId<"emails">; to: Array<{ email: string }>; subject: string; status: string }): { to: string; subject: string; sensitive?: true } =>
  isSensitive(ctx, e) ? { to: HIDDEN, subject: HIDDEN, sensitive: true } : { to: addresses(e.to), subject: e.subject };

/** Delivery events of one email its dashboard detail shows (the last ones). */
const EVENTS_SHOWN = 200;

/** What the dashboard's screen reads (module `dashboard`, internal: never part of the component's API). */
const dashboardFunctions = {
  /**
   * Outbound emails in this shard, newest first: one status by send time (`by_status` is `[status, sendAt]`), or all
   * by creation. Each page is a range of an index. Bodies are left out.
   */
  outbox: internalQuery({
    args: { status: v.optional(emailStatusV), paginationOpts: paginationOptsValidator },
    handler: (ctx, a) => {
      const q = a.status !== undefined ? ctx.db.query("emails").withIndex("by_status", (r) => r.eq("status", a.status!)).order("desc") : ctx.db.query("emails").order("desc");
      const page = q.paginate(a.paginationOpts);
      return {
        ...page,
        page: page.page.map((e) => ({ _id: e._id, project: e.project, from: e.from.email, ...toWhom(ctx, e), status: e.status, attempts: e.attempts, sendAt: e.sendAt, sentAt: e.sentAt ?? null, error: e.error ? `${e.error.code ?? ""} ${e.error.message ?? ""}`.trim() : null })),
      };
    },
  }),
  /** One email with its last `EVENTS_SHOWN` delivery events as a timeline; null when unknown. */
  email: internalQuery({
    args: { id: v.string() },
    handler: (ctx, { id }) => {
      const nid = ctx.db.normalizeId("emails", id);
      const e = nid ? ctx.db.get(nid) : null;
      if (!e) return null;
      const events = ctx.db
        .query("events")
        .withIndex("by_email", (q) => q.eq("emailId", e._id))
        .order("desc")
        .take(EVENTS_SHOWN)
        // The latest EVENTS_SHOWN received, shown in the order they happened (`at`, the provider's time: a late or
        // retried batch inserts out of that order).
        .sort((a, b) => a.at - b.at)
        .map((x) => ({ at: x.at, type: x.type, recipient: x.recipient ?? null, detail: [x.reason, x.bounceType, x.smtpStatus].filter(Boolean).join(" · ") || null }));
      return {
        _id: e._id,
        project: e.project,
        from: e.from.email,
        ...toWhom(ctx, e),
        cc: addresses(e.cc),
        status: e.status,
        attempts: e.attempts,
        messageId: e.messageId ?? null,
        sendAt: e.sendAt,
        sentAt: e.sentAt ?? null,
        error: e.error ?? null,
        suppressed: e.suppressed ?? [],
        text: e.text ?? null,
        events,
      };
    },
  }),
  /**
   * One email for the preview page (the embed block): its HTML sanitized (`sanitizeEmailHtml`: the page draws it), or
   * its text; null when unknown.
   */
  preview: internalQuery({
    args: { id: v.string() },
    handler: (ctx, { id }) => {
      const nid = ctx.db.normalizeId("emails", id);
      const e = nid ? ctx.db.get(nid) : null;
      if (!e) return null;
      return { _id: e._id, from: e.from.email, ...toWhom(ctx, e), status: e.status, html: e.html !== undefined ? sanitizeEmailHtml(e.html) : null, text: e.text ?? null, template: e.template?.name ?? null };
    },
  }),
};

export const email = defineComponent({
  name: "email",
  schema: emailSchema,
  config: configV,
  functions: { ...emailFunctions, dashboard: dashboardFunctions },
  // The outbox's screen in the Ember Dashboard (contracts.md "Declarative screens"). The component lives in its install
  // shard (`config.shard`, default global:main): pick that shard.
  dashboard: {
    label: "Email",
    icon: "mail",
    description: "Outbound emails and their delivery events; retry a failed one, cancel a scheduled one; suppressions. Lives in the install's shard (default global:main).",
    tabs: [
      {
        id: "outbox",
        label: "Outbox",
        blocks: [
          {
            kind: "stats",
            id: "statuses",
            description: "Project \"default\".",
            query: emailFunctions.lib.stats,
            items: [
              { label: "Queued", path: "queued", format: "number" },
              { label: "Scheduled", path: "scheduled", format: "number" },
              { label: "Sent", path: "sent", format: "number" },
              { label: "Delivered", path: "delivered", format: "number" },
              { label: "Bounced", path: "bounced", format: "number" },
              { label: "Failed", path: "failed", format: "number" },
            ],
          },
          {
            kind: "table",
            id: "emails",
            query: dashboardFunctions.outbox,
            columns: [
              { label: "To", path: "to" },
              { label: "Subject", path: "subject" },
              { label: "Status", path: "status", format: "badge" },
              { label: "Attempts", path: "attempts", format: "number" },
              { label: "Send at", path: "sendAt", format: "ago" },
              { label: "Error", path: "error" },
            ],
            detail: {
              query: dashboardFunctions.email,
              fromRow: { id: "_id" },
              sections: [
                { kind: "kv", items: [{ label: "From", path: "from" }, { label: "To", path: "to" }, { label: "Cc", path: "cc" }, { label: "Subject", path: "subject" }, { label: "Status", path: "status", format: "badge" }, { label: "Attempts", path: "attempts", format: "number" }, { label: "Provider id", path: "messageId", format: "code" }, { label: "Sent", path: "sentAt", format: "date" }] },
                { kind: "timeline", label: "Delivery events", path: "events", time: "at", title: "type", detail: "detail" },
                { kind: "json", label: "Error", path: "error" },
                { kind: "code", label: "Text", path: "text" },
              ],
            },
            rowActions: [
              { id: "retry", label: "Retry", fn: emailFunctions.lib.retry, fromRow: { id: "_id" }, description: "Queues a failed email again (attempts reset)." },
              { id: "cancel", label: "Cancel", fn: emailFunctions.lib.cancel, fromRow: { id: "_id" }, description: "Cancels a scheduled or queued email." },
            ],
          },
        ],
      },
      {
        id: "preview",
        label: "Preview",
        // A page of the component's own (preview.ts) in the dashboard's sandboxed iframe: it reads the outbox and one
        // email's sanitized HTML through the dashboard, which runs only these two queries for it.
        blocks: [{ kind: "embed", id: "preview", route: PREVIEW_ROUTE, functions: [dashboardFunctions.outbox, dashboardFunctions.preview], description: "The latest emails of this shard; pick one to see it as sent (remote images are not loaded)." }],
      },
      {
        id: "suppressions",
        label: "Suppressions",
        blocks: [
          {
            kind: "table",
            id: "suppressions",
            query: emailFunctions.lib.suppressions,
            // The query's `project` argument is the table's filter (empty: "default"); a `mailbox:*` project's
            // suppressions are one filter away, and each row's Remove targets its own project.
            filters: ["project"],
            columns: [{ label: "Project", path: "project", format: "code" }, { label: "Address", path: "email" }, { label: "Reason", path: "reason", format: "badge" }, { label: "Since", path: "at", format: "ago" }],
            rowActions: [{ id: "unsuppress", label: "Remove", fn: emailFunctions.lib.unsuppress, fromRow: { project: "project", email: "email" }, description: "Emails to this address are sent again." }],
          },
          { kind: "actions", id: "suppress", actions: [{ id: "suppress", label: "Suppress an address…", fn: emailFunctions.lib.suppress }] },
        ],
      },
    ],
  },
  // The preview page (static: the data comes through the dashboard's bridge).
  http: httpRouter().route({
    path: PREVIEW_ROUTE,
    method: "GET",
    handler: httpAction(async () => new Response(PREVIEW_PAGE, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff", "content-security-policy": EMBED_PAGE_POLICY } })),
  }),
  bindings: (config) =>
    (config?.transport ?? "binding") === "binding"
      ? [{ type: "send_email" as const, name: config?.binding ?? "EMAIL", ...(config?.allowedSenders?.length ? { allowed_sender_addresses: config.allowedSenders } : {}) }]
      : [],
  crons: (config) =>
    cronJobs({ shard: config?.shard ?? "global:main" })
      // `lib:sweep` is a job armed while a send is in flight (no cron); `maintain` is the one daily cron: the
      // retention purge and the fallbacks, in one wake and one transaction of the shard. An idle component wakes
      // nothing else.
      .daily("maintain", { hour: 4 }, "lib:maintain"),
  queues: {
    events: { shard: (config) => config?.shard ?? "global:main", consumer: { maxBatchSize: 100, maxBatchTimeoutSeconds: 2, maxRetries: 10 }, handler: (ctx, batch) => onEvents(ctx as unknown as ActCtx, batch) },
  },
  email: {
    match: (to, config) => !config?.domains?.length || config.domains.some((d) => domainOf(to) === d.toLowerCase()),
    shard: (config) => config?.shard ?? "global:main",
    handler: (ctx, message) => onEmail(ctx as unknown as ActCtx, message),
  },
}).use(rateLimit);


