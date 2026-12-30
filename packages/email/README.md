# @freecorps/ember-email

Email as an [Ember](https://github.com/freecorps/ember) component, on Cloudflare Email Service (sending) and Email
Routing (receiving). It runs in your own Cloudflare account.

```ts
// ember/ember.config.ts
import { defineApp } from "@freecorps/ember-server";
import { email } from "@freecorps/ember-email";
import { internal } from "./_generated/api";

export default defineApp().use(email, {
  config: {
    domains: ["acme.com"],                                 // inbound domains routed to this Worker
    rateLimit: { rate: 100, period: 60_000 },              // per project
    hooks: { onInbound: internal.support.onInbound },
  },
});
```

`hooks` and `zeroAccess.key` take a function reference: it is a function of whoever writes the config, the app or a
component that installs this one for itself, and one that does not exist, or is of another type, is an error of `ember codegen` and
`ember deploy`. A handle (`createFunctionHandle(...)`) names the **app's** function, also inside a component.

```ts
// ember/users.ts
import { Email } from "@freecorps/ember-email";
import { components, mutation } from "./_generated/server";
const email = new Email(components.email);

export const signup = mutation({
  args: { address: v.string(), name: v.string() },
  handler: (ctx, a) => {
    const id = ctx.db.insert("users", a);
    // Commits (or rolls back) with the insert; delivered by an action right after.
    email.send(ctx, { from: "Acme <hello@acme.com>", to: a.address, template: { name: "welcome", data: { name: a.name } }, idempotencyKey: `welcome:${id}` });
    return id;
  },
});
```

## What it does

- **Send.** `lib:send` / `email.send(ctx, ...)` is a mutation: atomic with the caller, optionally `sendAt`. It also
  handles idempotency keys per project, suppressions per project (hard bounces and complaints are added
  automatically), and a per-project token-bucket rate limit (nested `rateLimit` component, same transaction).
  Delivery goes through the `send_email` binding (the deploy adds it) or the REST API, with retries. The REST API's
  requests follow no redirect (`E_REDIRECTED`): a `fetch` of your own has to pass `init.redirect` on. A transport of
  your own (`setEmailTransport`) that calls the binding has to give it an attachment's `bytes`: it sends a string,
  base64 too, as the file's text. The REST API's answer names the recipients that already bounced for good: they are
  applied as the bounce's event would be (status, suppression, `hooks.onEvent`), and that event, when it comes, only adds
  its details. Those that Cloudflare's own suppression list left out are added to the email's `suppressed`. Headers the
  provider refuses are dropped, keeping threading and `X-` headers. Since 0.10 the email row is written once (with its
  job), and the indexes on optional fields (idempotency key, provider message id, thread, snooze) are sparse: a send
  without key or thread writes 3 index rows instead of 6. Right after the upgrade those indexes backfill; until then
  the component reads the same answers through other indexes (the snoozed list waits for the backfill).
- **Sensitive sends** (`sensitive: true`), for an email whose content must not stay: a password reset, a sign-in code.

  ```ts
  email.send(ctx, { from, to, template: { name: "reset", data: { link } }, sensitive: true });
  email.send(ctx, { from, to, subject, html, sensitive: { deliverWithinMs: 15 * 60_000, keepMs: 7 * 86_400_000 } });
  ```

  - The recipients, subject, body, headers, attachments and template data are never in `get`, `list` or the dashboard's
    Outbox and Preview. They are deleted as soon as the send ends: sent, failed for good, suppressed or canceled.
  - One that is still waiting `deliverWithinMs` after its `sendAt` (default 1 hour, at most 7 days) fails with
    `E_EXPIRED`. `retry` does nothing with a sensitive email that failed: send it again.
  - What is left (status, times, attempts, the error's code, `from`, `tags`, `idempotencyKey`, the template's name) is
    deleted with the delivery events `keepMs` after the end (default 24 hours, at most 1 year, 0 for at once; one that
    failed with `E_DELIVERY_UNKNOWN` stays at least an hour). `stats` stops counting it, and its `idempotencyKey` is free
    again.
  - Bounces and complaints still suppress the address, also after that: the provider's message id is kept for 30 days
    for them. The events are stored without the recipient, the server's text and the payload. An address that is
    suppressed is in the suppressions, as any. `hooks.onEvent` is called for as long as the email's row is there.
  - An event may name an email that the shard does not know: the Worker stopped before it could write down that the send
    went out, or more than 30 days have passed. Such an event suppresses nobody, and is deleted after a day (only in a
    shard with a sensitive send of the last 30 days; without one it is kept, as ever).
  - **What it does not cover.** Do not put anything secret in `tags`, `idempotencyKey` or `from`. `hooks.onEvent` is
    given the recipient, and what it stores is yours. While the send waits, an operator who reads the shard's tables
    (the Data Browser, an export) can see it. If you call `send` from a job of your own, its arguments stay with that job
    (7 days, or its `retainMs`): put the secret together in the job. When the send ends nothing here refers to a file you
    attached any more, so it is collected unless you keep a reference. A point-in-time restore, possible
    for 30 days, brings the shard back as it was, the content of a send that was waiting then too; what was due is
    failed and deleted again once the shard runs. And the provider has its own logs.
  - It is for `send` and `sendBatch`: not for an email of a thread (`reply`, `compose`), which the thread keeps.
- **Templates** are stored in the shard and use a small Mustache-like engine (`{{var}}`, `{{{raw}}}`, `#if`/`#each`)
  with a responsive layout (`emailLayout`: a card on a grey page). React Email works too: render it in an action and
  pass `html`.
- **Layouts:** transactional mail (stored templates with a layout, through `lib:send` or an HTTP API on it) gets
  `emailLayout`. Mail a person writes from the inbox (`reply`, `compose`, mailbox auto-replies) gets
  `conversationLayout` instead: a plain document like a mail client's, with no background, card, border or forced
  text color (so dark-mode clients recolor it), the system font at 14px.
- **Delivery events.** The component owns a Queue (`ember-<project>-<env>-email-events`). Point an Email Service
  event subscription for your sending domain at it. Events are deduplicated by `eventId`, the status only moves
  forward, and `lib:get` is reactive.
- **Inbound.** The component hooks the Worker's `email()` handler:
  - It routes mailbox addresses (`support@`, `privacy@`) and plus-addressed thread tokens. Unknown addresses are
    rejected.
  - It stores the raw `.eml` and the attachments in files (R2), and parses the message with `postal-mime`.
  - It reads DKIM, DMARC and SPF from Cloudflare's `Authentication-Results`.
  - It threads messages like a mail client, with no token in the Reply-To by default:
    - an answer that cites an email the mailbox sent joins its thread when the sender is the thread's contact or one
      of that email's recipients (In-Reply-To / References against the Message-ID the provider gave it, recorded when
      the send succeeds; DMARC not required, since only those recipients have that id);
    - a citation of an inbound message counts with DMARC pass from the contact;
    - then the same contact and subject, within 30 days, if the thread is not closed or spam;
    - a plus-addressed token (`support+t_…@`) still threads from any sender.
  - `replyToken: true` in the install config puts that token in the Reply-To of replies, composed emails and
    auto-replies, as before 0.5.4.
  - Replies and auto-replies cite the Message-ID and References exactly as the sender wrote them (Gmail only groups a
    reply in the conversation on an exact match); lookups ignore case.
  - It handles spam per sender per hour and auto-replies without loops.
  - Your `onRoute` hook (optional, a query) may refuse a message by its recipient, before the body is read and before
    the sender rules: see "Refusing by recipient" below.
  - It applies the sender rules (below) before it stores anything.
  - Your `onScreen` hook (optional, an action) judges what no sender rule decided, before anything is stored: see
    "Content filter" below.
  - Your `onInbound` hook runs in the same transaction (tickets, push).
- **Inbox queries** for dashboards and mobile apps: `threads`, `thread`, `unread` (aggregate), `search`
  (`searchIndex`; each hit carries its thread's `status`, `unreadCount`, `assignee`/`assigneeName`, `snoozedUntil` and `tags`), `reply`, `note`, `markRead`, `markUnread`, `setStatus`, `deleteThread` (the conversation and its messages, now), `assign`, `compose` (a new conversation
  from the mailbox, answers join it as above), `recent` (latest threads with their messages, for offline replicas) and
  `sent` (the mailbox's Sent view: threads it wrote in, by its latest send, paged with `before`). Snooze, scheduled
  sends and presence are described below.
  `reply` and `compose` build the email like a mail client:
  - `text` (required) is the text/plain part, and the HTML part when nothing richer is given (paragraphs, with
    `http(s)://` and `mailto:` URLs linked).
  - `bodyHtml?: string` is the composer's rich body, an HTML fragment. It is sanitized to `p br div span b strong i em
    u s a ul ol li blockquote code pre`, no attributes but `a[href]` (`http:`, `https:`, `mailto:`); script, style,
    iframe and the like go with their content, other tags leave their text (`sanitizeEmailHtml`). It is kept on the
    thread's message as `html`. `html?: string` (a whole document, used as is) still works; not both.
  - `signature?: { text: string; html?: string }`: after the body, `-- ` + `text` in the text part, Gmail's
    `gmail_signature` block in the HTML part (`html` sanitized the same way, or `text` rendered).
  - `reply` quotes the last inbound message (its first 40 lines) under Gmail's `gmail_quote` structure, which Gmail
    and Apple Mail collapse, and `> ` lines in the text part. `quoteHeader?: string` is the attribution line, already
    localized (`Em 5 de nov. de 2026, Marina Costa escreveu:`); the default is `On {date}, {name} <{email}> wrote:`.
  `reply` and `compose` take `bcc?: string[]` (blind copies, validated and counted like `cc`). Those addresses go to
  the provider as Bcc, in the envelope only, never in a header or body the recipients see. They are stored on the
  thread's outbound message (`bcc`) for the mailbox's own view, and an answer from one of them joins the thread.
  `reply` and `compose` take `attachments: [{ filename, contentType, file }]`, files already stored in the shard
  (uploaded with `ctx.storage.generateUploadUrl`). They go with the email and stay on the thread's outbound message
  (with their size). Mind the provider's message size: for a large file, put a download link in the text
  (`ctx.storage.getUrl(file, { download, expiresIn })`) and pass it with `link: true`. The email then has no MIME part
  for it, and the message still holds the file (the thread lists it, and it is not collected).
- **Lists and counts** (exact, index-backed):
  - `threads({ mailbox, status?, assignee?, unread?, tag?, paginationOpts? })`, newest message first.
    `assignee` is an app user id, or `null` for unassigned. `unread: true` lists threads with unread messages,
    `false` the others. `tag` is a tag id. Each filter has an index (with or without `status`). When you combine
    filters, the most selective one picks the index and the others filter its range, so the page is still exact.
  - Each thread stores `hasUnread` (`unreadCount > 0`). Every path that changes `unreadCount` writes it: inbound,
    `markRead`, `markUnread`. Offline replicas can filter on it.
  - `counts({ mailbox, assignee? })` returns `{ all, byStatus, assignee?, tags }`. Each block is `{ threads, unread,
    unreadThreads }` (`unread` counts messages). They come from aggregates that the writes keep up to date, so a call
    reads a few group rows and never scans threads.
- **Tags (labels)**, per mailbox:
  - `tags({ mailbox })` lists them in order. `createTag({ mailbox, name, color?, order? })`: names are unique per
    mailbox, ignoring case, 1..40 characters. `color` is one of `TAG_COLORS` (`gray` by default), at most 100 tags
    per mailbox. Also `updateTag({ tagId, name?, color?, order? })` and `deleteTag({ tagId })`.
  - Threads hold tag ids in `tags` (at most 20). Change them with `setTags({ threadId, tags, author? })`,
    `addTag({ threadId, tag, author? })` and `removeTag(...)`; each returns the tags as written.
  - `deleteTag` takes the tag off every thread: 200 threads in its own transaction, the rest in `lib:untag` jobs.
  - A `threadTags` row per (thread, tag) backs the `tag` filter and the per-tag counts. The component keeps those
    rows in step with the thread.
- **Activity timeline:** `activity({ threadId, limit? })`, oldest first. The component writes it, with the `author`
  arg as the actor (`setStatus`, `assign`, `setTags`, `addTag`, `removeTag`, `snooze`, `cancelScheduled`, `reply`
  and `compose` take one; absent means the system). Kinds (plus the snooze and scheduled-send ones below):
  - `status` `{ from, to, messageId? }` (`messageId`: the outbound message whose sending moved it), including the automatic changes (an answer reopens a thread, a reply makes it
    `waiting`);
  - `assigned` `{ from, fromName?, to, toName? }`;
  - `tag_added` / `tag_removed` `{ tag, name, color }`;
  - `delivery` `{ emailId, status, previous, messageId?, recipient?, … }`, for the thread's outbound emails reaching
    `sent`, `delivery_delayed`, `delivered`, `bounced`, `complained`, `failed`, `suppressed` or `canceled`.

  Messages and notes are not repeated in the timeline: clients merge them by time.
- **Snooze:**
  - `snooze({ threadId, until, author? })` snoozes a thread. `until` is a future time in ms, at most 366 days ahead;
    `null` wakes the thread now.
  - A snoozed thread has `snoozed: true` and `snoozedUntil`. It leaves the default `threads` lists and `counts`
    (`all` / `byStatus`), and `counts` gives it its own `snoozed` block. `threads({ snoozed: true })` lists the
    snoozed threads, soonest to wake first. With a `tag`, that list is newest first.
  - At `until`, a scheduled `lib:wake` job brings the thread back as new, like Gmail. It goes to the top of the lists
    (`lastMessageAt` becomes the wake time, so `lastMessageAt` is "the latest message or wake-up"), becomes unread
    (at least one), and is set to `open` unless it is spam.
  - An inbound message wakes the thread at once. Replies and notes leave the snooze in place. `lib:maintain` (daily) also
    wakes any snooze whose job never ran.
  - Timeline entries: `snoozed` `{ until, previous? }` and `unsnoozed` `{ reason: "time" | "inbound" | "manual",
    until }`.
- **Scheduled sends:**
  - `reply` and `compose` take `sendAt`. The email is `scheduled`, and its thread message is stored at once with
    `scheduledFor` (the send time), which clears once the email is on its way. If it never goes (`lib:cancel`, or
    every recipient suppressed by then), the message stays marked `unsent: true` and Sent leaves it out.
  - `scheduled({ threadId })` lists the thread's emails still waiting, soonest first.
  - `cancelScheduled({ emailId, author? })` cancels an email that is still `scheduled` or `queued` and removes its
    message from the thread. The thread's count, last time and snippet then come from the messages that are left.
    A composed conversation left with no message is deleted (`threadDeleted: true`).
  - Timeline entries: `scheduled` `{ emailId, messageId, sendAt }` and `scheduled_canceled`.
- **Presence** ("Bia is replying"):
  - `setPresence({ threadId, userId, name, state: "viewing" | "replying" | null, ttlMs? })` is a heartbeat; call it
    about every 10 s. `null` leaves.
  - Each (thread, user) gets a `presence` row, deleted `ttlMs` (default 30 s, 5..120 s) after the last heartbeat
    that updated it. One sweep job per shard, armed for the soonest expiry, deletes the rows (not a job per row).
    Queries never read the clock, so `presence({ threadId })` subscribers see the row go when the sweep deletes it.
  - A heartbeat that changes nothing writes nothing during the first half of the TTL, so it does not move the
    expiry: the row goes between `ttlMs / 2` and `ttlMs` after the last heartbeat. That keeps the cost at one small
    write per user every ~15 s.
- **Upgrading from 0.6:** older threads have no `hasUnread`. The `lib:maintain` cron (daily at 04:00 UTC, bounded
  batches that continue at once; every 10 minutes while the new indexes are still backfilling) fills it in once the
  new indexes have backfilled, then marks the backfill done and stops scanning. Until then those threads are missing from
  `unread: true` and from `unreadThreads`; the other counts and lists are right.
- **Sender rules** (block, spam, allow), per mailbox or for every mailbox:
  - `setSenderRule({ mailbox?, pattern, action, note?, author? })`. `pattern` is an address (`ana@acme.com`) or a
    domain (`acme.com`, also `@acme.com` / `*.acme.com`), which covers its subdomains; `ana@acme.com` also matches
    `ana+anything@acme.com`. `mailbox` absent or `null`: every mailbox. One rule per (pattern, mailbox): setting it
    again changes its action. At most 5000 per mailbox.
  - `action: "reject"`: the email() hook refuses the message (`setReject("Message rejected")`) before it stores the
    `.eml` or attachments. `"spam"`: the message is filed in a spam conversation (it never joins one that is not spam,
    and gets no auto-reply). `"allow"`: never spam by the per-hour limit, and it beats a broader rule (block a domain,
    allow one address of it).
  - Matching: the From, the Reply-To and the envelope sender are each checked against their most specific rule
    (address, then the address without its `+tag`, then each domain from the longest; the mailbox's own rule before
    the one for every mailbox). The From's `allow` decides when the From passed DMARC (an allow must not be
    spoofable); otherwise the strongest block wins (`reject` over `spam`).
  - `senderRules({ mailbox?, action?, paginationOpts? })` lists them newest first (`mailbox: null`: the rules for
    every mailbox, which come with `mailbox: null`), `removeSenderRule({ ruleId } | { pattern, mailbox? })`,
    `matchSender({ mailbox, email, verified? })` → `{ effective, rules }` (what mail from that address would get, for
    a "Blocked" badge or an "Unblock" button). Each rule counts the messages it decided (`hits`, `lastHitAt`).
  - An inbound message filed as spam by a filter says why: `messages.spam` is `{ reason: "rule", rule, pattern,
    action }` or `{ reason: "rate" }`. `removeMailbox` removes its rules.
- **Retention:** `upsertMailbox({ retention: { closedDays: 730, spamDays: 30 } })` keeps closed and spam conversations
  that many days, counted from the latest status change or message; the daily `lib:maintain` cron (04:00
  UTC, which runs `lib:purge`) then deletes the conversation and its messages, and file GC deletes their `.eml` and attachments, also in an app
  with `storage: { unreferenced: "keep" }`. Without `retention` (or with `retention: null`) nothing is deleted. To keep an
  attachment for longer than its message, name it in a `v.file()` field of your own, or store its bytes yourself: an id in
  a `v.string()` does not hold it. Files that you gave to an email are yours, and stay as your other files do.

## Dashboard

The component's screens in the Ember Dashboard: **Outbox** (statuses, the emails with their delivery events, retry
and cancel), **Preview** and **Suppressions**. Preview is an `embed` block (`@freecorps/ember-dashboard-sdk`): the
component's route `GET <prefix>/dashboard/preview` (`/email/dashboard/preview` by default) serves a static page, and
the dashboard shows it in a sandboxed iframe with no network. The page lists the latest emails of the shard
(`dashboard:outbox`) and draws the one picked (`dashboard:preview`: its HTML passed through `sanitizeEmailHtml`, in a
shadow root); remote images are not loaded. The route itself serves no data.

## Content filter: `hooks.onScreen`

An app action, called by the `email()` handler after routing and the sender rules and before anything is stored, with
`{ message }` (`InboundScreenInput`): envelope and header addresses, subject, text and HTML, attachments without
their content (`filename`, `contentType`, `size`, `inline`), the DKIM/DMARC/SPF results, `autoSubmitted`, the
Message-ID and citations, and the headers as written (at most 100, 20 000 characters in all). It may do I/O (reputation lookups) and read the
app's data. It answers `InboundScreenVerdict`:

- `{ action: "spam", category, score?, signals? }`: the message starts a conversation in Spam (no auto-reply), and
  its `spam` is `{ reason: "filter", category, score, signals }` for the app's clients. A conversation it would join
  by contact and subject alone is not joined; one it cites (its token, or a verified In-Reply-To/References) is, and
  stays as it is.
- `{ action: "reject", category }`: refused before anything is stored.
- `null`: filed as usual.

A sender a rule decides never reaches it (allowed with DMARC pass, blocked, refused). A throw, an unknown answer or no
answer within `screenTimeoutMs` (default 5000, at least 100) files the message as if there were no hook.

```ts
defineApp().use(email, {
  config: { hooks: { onInbound: internal.support.onInbound, onScreen: internal.spam.screen } },
});
```

## Refusing by recipient: `hooks.onRoute`

An app query, called by the `email()` handler right after routing with `{ to, mailbox }` (`InboundRouteInput`): the
envelope recipient in lower case (a plus tag included) and the mailbox that takes it, which for an address of no mailbox is
its domain's catch-all. `{ reject: true }` refuses the message at SMTP; `null`, nothing or `{ reject: false }` lets it go on.
It is for what depends on the recipient alone: an address that has expired, a mailbox that is full.

```ts
export const route = internalQuery({
  args: { to: v.string(), mailbox: v.string() },
  handler: (ctx, { to }) => (ctx.db.query("expired").withIndex("by_address", (q) => q.eq("address", to)).first() ? { reject: true } : null),
});
// config: { hooks: { onRoute: internal.support.route } }
```

- It runs before the body is read, the sender rules and `onScreen`: an `allow` rule does not get a message past it, and a
  refused one counts on no rule.
- It is a query, so it reads the app's data and does no I/O. It runs on the component's shard.
- A throw or an unknown answer is logged and refuses nothing.
- The message is stored later, in a transaction of its own: messages that arrive together may take a mailbox a little over a
  limit that is checked here.

## Domains: `@freecorps/ember-email/cloudflare`

Puts a domain on Cloudflare for the component and removes it again. It only needs `fetch`, so it runs in a Worker
(with its own API token secret) or on an operator's machine (no token in the Worker). It has no storage, HTTP API
or keys: you keep the returned state.

```ts
import { destroyDomain, emailResources, resolveAccountId, syncDomain } from "@freecorps/ember-email/cloudflare";

const c = { apiToken, accountId: await resolveAccountId(apiToken, { env: process.env }) };
const { worker, eventsQueue } = emailResources("acme", "prod"); // ember-acme-prod, ember-acme-prod-email-events
let d = await syncDomain(c, { name: "mail.acme.com", enableRouting: true }, { prev: null, mailboxes: ["support@mail.acme.com"], worker, queue: eventsQueue });
// d.status: "pending" until Email Service finishes onboarding (a minute or two): sync again with { prev: d }.
// d.records: the DNS records involved; d.notes: what is missing or needs the zone owner.
await destroyDomain(c, d); // rules, event subscription, and the sending domain if this created it
```

What it does:

- **Sending:** it onboards the domain in Email Service. Cloudflare manages its records (bounce MX/SPF, DKIM, DMARC).
- **Receiving:** it checks Email Routing. For the zone apex, routing must already be on, because turning it on
  rewrites the zone's MX. For a subdomain, `enableRouting: true` creates the routing subdomain. No API removes a
  routing subdomain, so removal is a dashboard step.
- **Mailboxes:** it adds one literal rule per mailbox address on the domain → your Worker. It never changes a rule
  that routes somewhere else.
- **Catch-all:** with `catchAll: true` (a mailbox of the domain is its catch-all, `upsertMailbox({ catchAll: true })`),
  the zone's catch-all rule → your Worker, so every address no mailbox has reaches that mailbox, with the address it
  was sent to in its To. Only for the zone apex, since the rule belongs to the zone. It never takes over a catch-all
  that routes somewhere else. `destroyDomain`, or a sync without `catchAll`, turns it back off.
- **Events:** it adds an `email.sending` event subscription → the component's queue.

## Offline replicas: `@freecorps/ember-email/schema`

`emailSchema`: the component's tables only (no postal-mime), for clients composing a local replica schema, and `TAG_COLORS`.

## Zero-access inbound and encrypted links: `@freecorps/ember-email/e2ee`

Opt-in (an optional peer dependency on `@freecorps/ember-e2ee`; nothing of it loads otherwise). With
`config.zeroAccess.key` (an app query: `{ mailbox }` → the scope's public key `{ scope, epoch, wkm, publicKey }`, or
null) and the sealer registered in the Worker's entry, every inbound message for such a mailbox is sealed **before
anything is stored**. `{ sealed: false }` is the app's explicit "this mailbox is plaintext": the body, and the raw
mail and attachments when enabled, take the ordinary storage path. `null` ("no key") is plaintext too, unless the
install sets `requireSealed: true`: then it is refused, so a mailbox whose key row is missing (or a lookup that
wrongly answered `null`) never lands in clear, and a mixed install names its plaintext mailboxes with
`{ sealed: false }`. A key query that throws, an answer of another shape (`sealed: false` in a row that has a field of a key too), and a returned key whose sealing fails (no
sealer, no files bucket, a sealer error) all reject the message ("Mailbox unavailable"), never stored in clear. So does
a `null` that nobody wrote: when the key query, or a query that it calls, ends with no `return`, its `null` is taken for a
mistake (`const k = ctx.runQuery(internal.keys.find, a); if (!k) return null;` with a `find` that falls off its end). For
a mailbox that is plaintext, write `return null` in `find` too, or answer `{ sealed: false }`:

```ts
// ember/ember.config.ts: the sealer is code, so it is registered, not configured (at module scope: the entry
// `ember dev` / `ember deploy` generates imports this file; a hand-written Worker entry can register it instead)
import { setEmailZeroAccess } from "@freecorps/ember-email";
import { zeroAccessInbound } from "@freecorps/ember-email/e2ee";
setEmailZeroAccess(zeroAccessInbound());
defineApp().use(email, { config: { zeroAccess: { key: internal.mail.zeroAccessKey, requireSealed: true } } });
```

- The `.eml` and each attachment become encrypted files (`@freecorps/ember-e2ee/files`, a File DEK each); subject, text,
  HTML and the file keys go in one `hpke-*` envelope (`sealToPublicKey`) bound to the message's id, in `messages.sealed`.
  The row keeps empty `subject` / `text` / `snippet` / `searchText` (nothing reaches the full-text index), placeholders
  for the files (id, sealed size, the sealed content type; no name) and the thread shows `(encrypted)`.
- In clear, as routing metadata: addresses, Message-ID / References, authentication results, sizes, times. Threading
  by subject is off for sealed mail. `hooks.onScreen` (if set) still sees the message at ingress, before sealing, and
  its verdict's `category`, `score` and `signals` are kept **in clear** on the message (`spam`): never quote content
  in them.
- The `onInbound` event of a sealed message carries `sealed: true`, subject `"(encrypted)"` and an empty snippet: declare
  `sealed: v.optional(v.boolean())` in your hook's args, or the hook is refused for sealed mail (logged, the message is
  still filed).
- A mailbox that wants sealing but has no sealer (or no bucket, or a failure) **refuses** the message: never stored in clear.
- `openInboundMessage(message, { key, scope })` opens it on a client with the private key (`provenance: "zero-access"`:
  anyone with the public key, the server included, could have sealed it; it is never a member's content);
  `openInboundFile(bytes, ref)` opens an attachment.
- `secureLinkEmail({ url, grant })`: an email whose body is a `#k=` link to the item instead of its content. The email
  goes through the server, which sees the link: without a link password the server could open the item, so it is
  refused unless `allowWithoutPassword: true`. The password is checked on the link's `grant` (`target.scrypt`), never
  taken on the caller's word (`passwordProtected: true` without the grant is refused). **Use
  `generateLinkPassword()`** (80 bits, `XXXX-XXXX-XXXX-XXXX`) and share it out of band: the server holds the link key and
  the grant's scrypt parameters, so it can guess a short or human-made password offline (scrypt slows each guess;
  at least 60 bits is recommended; nothing enforces it, since `createLinkGrant` cannot measure a password a person chose).

## Example

[`examples/email-lite`](https://github.com/freecorps/ember/tree/main/examples/email-lite) is the smallest app on the
component (mailboxes, send, inbound). [freecorps/mail](https://github.com/freecorps/mail) is a full email service
built on it (Resend-style HTTP API, inbox, mobile app).

All the component's state lives in one shard (`config.shard`, default `global:main`).

See `docs/PLAN.md` §16 and `docs/design/contracts.md` ("Email") in the repository.

License: MIT.
