# Email E2E and R11 in Cloudflare Production (PLAN §16, §18)

Run on 2026-11-04/05 (~23:45–00:40 UTC), on the FreeCorps account (`<ACCOUNT_ID>`), zone `<zone>` (a FreeCorps zone
that already had Email Routing enabled for one production subdomain and Email Sending for three subdomains). Three runs;
all finished by deleting everything (see Cleanup).

- **Driver:** `docs/spikes/remote/scripts/email-e2e.ts` (phases `all`, `inventory`, `cleanup`), with
  `bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/email-e2e.ts all`.
  - **Today (since 2026-11-05):** uses the CLI programmatic API (`deploy`, `destroy`), deploys
    `examples/email-lite` (just the component, with minimal admin routes), and runs onboarding with
    `@freecorps/ember-email/cloudflare` from the operator's machine. With `SPIKE_ENABLE_ROUTING=1`, it creates the
    routing subdomain and completes the send → `email()` → thread → reply loop. That subdomain is removed afterward via the dashboard.
  - **The runs below** used the previous version of the driver: `apps/mail` and its SDK, which now live at
    [freecorps/mail](https://github.com/freecorps/mail). The component and onboarding code is the same.
- **Secrets:** Cloudflare token via CLI lookup (wrangler OAuth), in memory only and never sent to the Worker; random admin
  token per process (in the runs below, the `sending_access` key created by the API also existed only in memory). Outputs redacted
  (`<ACCOUNT_ID>`, `<zone>`, `<subdomain>`, `<id>`, paths).
- **Resources created (`ember-spike-*` only):** Worker `ember-spike-mail-test` (project `spike-mail`, env `test`, no
  D1 registry, no metrics, no `files`), component queue `ember-spike-mail-test-email-events`, sending domain
  `ember-spike-mail.<zone>` (Email Sending, created and deleted via the API), event subscription
  `ember-spike-mail-test-email-events ember-spike-mail.<zone>`.
- **Nothing existing was touched:** no DNS records, routing rules, catch-all, or apex settings. The
  before/after inventory verifies the 5 rules and the production routing subdomain.
- **Recipients:** only nonexistent addresses on the test subdomain itself (no real people).

## 1. Deploy (2026-11-04/05 runs, with `apps/mail` at the time)

```
deploy ember-spike-mail-test: create (new DO classes: Shard, System)
  bundle 630.6 KiB sha256 7c0bd895385c
  component queue ember-spike-mail-test-email-events (created, email)
  uploaded ember-spike-mail-test (created Shard, System)
  cron triggers: * * * * *                      ← component cron (@email/sweep)
  component queue ember-spike-mail-test-email-events: Worker consumer added
ember-spike-mail-test → https://ember-spike-mail-test.<subdomain>.workers.dev
  shards ready: global:main
deploy took 15028 ms
```

The component hooks worked in production: the component queue was created before upload, bound as a producer
(`EMBER_Q_EMAIL_EVENTS`), and consumed by the Worker; the `send_email` binding (`EMAIL`) and the Cron Trigger came from the component.

## 2. Domain (API onboarding, from the operator's machine)

```
{"status":"pending","routing":"subdomain_missing","records":[
  "Sending MX cf-bounce.ember-spike-mail.<zone>" ×3, "Sending TXT cf-bounce.ember-spike-mail.<zone>",
  "Sending TXT cf-bounce._domainkey.ember-spike-mail.<zone>", "Sending TXT _dmarc.ember-spike-mail.<zone>",
  "Receiving MX ember-spike-mail.<zone>" ×3, "Receiving TXT ember-spike-mail.<zone>"],
 "notes":["Add ember-spike-mail.<zone> under Email Routing → Settings → Subdomains (adds MX/SPF on ember-spike-mail.<zone> only), or call verify with enableRouting."]}
after verify: {"capabilities":{"sending":"enabled","receiving":"enabled"},"subscription":true}
```

- `POST /zones/{z}/email/sending/subdomains {name}` created the sending domain. Cloudflare manages the records
  (`cf-bounce` MX/SPF, DKIM, DMARC) without needing DNS permissions on the token.
- **A new domain takes ~1–2 min to accept sends.** `send` returned `E_SENDER_DOMAIN_NOT_AVAILABLE` at +22 s and
  +75 s, and succeeded at +108 s. In run 2 the error code was treated as permanent and all six sends failed. It is now
  transient (retry with backoff): commit `fix(email): E_SENDER_DOMAIN_NOT_AVAILABLE is transient`.
- **Event subscription:** `POST /accounts/{id}/event_subscriptions/subscriptions` with
  `source {type:"email.sending", zone_id, domain}` and `destination {type:"queues.queue", queue_id}`.
  - Event names in `events` use the short form (`message.delivered`, `message.bounced`, ...).
  - Full names (`cf.email.sending.message.*`, which is the `type` on delivered messages) return
    `400 Unrecognized event types for source type` (run 1).
- **Receiving: not enabled in this run (safety decision).** See section 5.

## 3. R11 — Email Service event queue (run 3)

Six emails via the HTTP API (`POST /emails` with `Idempotency-Key`; repeating the call returned the same id). Three to
`bounce-*@ember-spike-mail.<zone>` (the test subdomain has no MX) and three to `probe-*@cf-bounce.ember-spike-mail.<zone>`
(Cloudflare MX, no mailbox). Waited 10 min for events.

| destination | events (type, reason, ms after `send`, ms from `eventTimestamp` to shard write, duplicates) | final status |
|---|---|---|
| no MX ×3 | `deferred` "No available upstream" at ≈ +0.7–1.3 s, +18 s, +78–80 s (`terminal: false`); queue 1.0–4.6 s; 0 dup | `delivery_delayed` (Cloudflare keeps retrying) |
| cf-bounce ×3 | `bounced` "550 5.1.1 Domain does not exist" at +1.8–2.1 s; queue 2.1–2.9 s; 0 dup | `bounced` (hard → project suppression) |

```
R11 summary: {"events":12,"duplicates":0,"outOfOrderEmails":0,
  "queueMs":{"min":1030,"p50":2895,"max":4607},          ← eventTimestamp → row written to shard
  "sendToShardMs":{"min":4267,"p50":21142,"max":81342}}  ← /emails call → event written
```

What this decides for the component:
- **Latency:** 1–4.6 s from the event until shard state is updated (the queue delivers in batches, `maxBatchTimeoutSeconds: 2`). Live
  status with a few seconds of lag. Hard bounce appears ~4–5 s after `send`.
- **Duplicates:** none across 12 events. Even so, the component deduplicates by `eventId` (the docs do not promise
  exactly-once) and counts redeliveries in `events.duplicates`.
- **Ordering:** events for each email arrived in order. The docs do not guarantee ordering, so status remains
  forward-only.
- **Repeated `deferred` events:** the same email produces multiple `deferred` events (`terminal: false`), each with its own `eventId`.
  They are stored as events; the status stays `delivery_delayed` until a terminal event arrives.
- **No `delivered` in this run:** there was no controlled destination mailbox (see section 5). The `delivered` path is
  covered by the component and app tests in workerd.

## 4. Cleanup (all three runs)

```
domain resources removed ok                         ← subscription + sending domain (created by onboarding)
  detached ember-spike-mail-test from queue ember-spike-mail-test-email-events
  deleted worker ember-spike-mail-test
  deleted queue ember-spike-mail-test-email-events
GET ember-spike-mail-test/settings → HTTP 404
inventory after: {"workers":[],"queues":[],"buckets":[],"sendingDomains":[],"subscriptions":[],"spikeRoutingRules":0,
  "routingSubdomains":["nfe.<zone>"],"routingRulesTotal":5}
routing rules unchanged: true | routing subdomains unchanged: true
```

## 5. Receiving and `delivered` (resolved in production)

- **Why receiving did not run here:** receiving on the test subdomain requires a routing subdomain
  (`POST /zones/{z}/email/routing/dns {"name": ...}`). There is no API to remove that subdomain: the only
  `DELETE /zones/{z}/email/routing/dns` disables Email Routing for the entire zone. Because these runs had to delete
  everything, that step was left out. The current driver supports it with `SPIKE_ENABLE_ROUTING=1`, and the subdomain is removed afterward via the
  dashboard.
- **Zone owner's decision:** use the `atendimento.freecorps.com.br` subdomain (option b). The apex MX stays on
  FreeCorps's own mail server.
- **Proven on 2026-11-05:** a production deployment of the component received at `support@`/`privacy@atendimento.freecorps.com.br`:
  - inbound in 1.7–3.7 s;
  - `delivered` events in 3.1–7.6 s to the shard;
  - the reply landed in the original thread;
  - 0 duplicates.

  Operations for that deployment live at [freecorps/mail](https://github.com/freecorps/mail) (`docs/operations.md`).
