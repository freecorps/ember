// Tables of the email component (installed as `email`: physical `email$<table>` in the component's shard).

import { defineSchema, defineTable, v } from "@freecorps/ember-server";

export const addressV = v.object({ email: v.string(), name: v.optional(v.string()) });

export const attachmentV = v.object({
  filename: v.string(),
  contentType: v.string(),
  file: v.file(),
  size: v.optional(v.number()),
  contentId: v.optional(v.string()),
  inline: v.optional(v.boolean()),
  /** Sent as a link in the body (too large to attach), not as a MIME part: the message still holds the file. */
  link: v.optional(v.boolean()),
});

export const errorV = v.object({ code: v.string(), message: v.string() });

/** The colors a tag (`tags.color`) can have; clients map them to their own palette. */
export const TAG_COLORS = ["gray", "red", "orange", "yellow", "green", "teal", "blue", "indigo", "purple", "pink"] as const;
export type TagColor = (typeof TAG_COLORS)[number];

export const emailSchema = defineSchema({
  tables: {
    /** Outbound emails (what `send` created) and their delivery state. */
    emails: defineTable({
      project: v.string(),
      from: addressV,
      to: v.array(addressV),
      cc: v.optional(v.array(addressV)),
      bcc: v.optional(v.array(addressV)),
      replyTo: v.optional(addressV),
      subject: v.string(),
      html: v.optional(v.string()),
      text: v.optional(v.string()),
      headers: v.optional(v.record(v.string())),
      attachments: v.optional(v.array(attachmentV)),
      template: v.optional(v.object({ name: v.string(), data: v.any() })),
      tags: v.optional(v.record(v.string())),
      idempotencyKey: v.optional(v.string()),
      status: v.string(),
      sendAt: v.number(),
      attempts: v.number(),
      claimedAt: v.optional(v.number()),
      jobId: v.optional(v.string()),
      /** Provider message id (Email Service): delivery events refer to it. */
      messageId: v.optional(v.string()),
      sentAt: v.optional(v.number()),
      lastEventAt: v.optional(v.number()),
      error: v.optional(errorV),
      /** Recipients dropped because they are suppressed. */
      suppressed: v.optional(v.array(v.string())),
      /** Headers the provider refused and that were dropped on a retry. */
      droppedHeaders: v.optional(v.array(v.string())),
      threadId: v.optional(v.string()),
      /**
       * The thread message of an email sent from a thread (`reply` / `compose`), so delivery updates find it without
       * scanning the thread. Absent on emails from before 0.8.2 (and auto-replies): found by a scan of the thread.
       */
      threadMessageId: v.optional(v.id("messages")),
    })
      // Sparse (contracts.md "Sparse indexes"): an email is in them only once it has the optional field (a key, the
      // provider's id, a thread), and they are only read by `eq` on it. A send without key or thread writes 3 index
      // rows less.
      .index("by_project_key", ["project", "idempotencyKey"], { sparse: true })
      .index("by_message_id", ["messageId"], { sparse: true })
      .index("by_status", ["status", "sendAt"])
      // `lib:sweep` reads `sending` in claim order: the oldest claims first, then the first one still in its lease.
      .index("by_claim", ["status", "claimedAt"])
      .index("by_project", ["project"])
      .index("by_thread_status", ["threadId", "status", "sendAt"], { sparse: true })
      .aggregate("by_project_status", { by: ["project", "status"], count: true }),

    /**
     * One row per `sensitive` send, whose recipients, subject and body are here until it ends, and never in `emails` (`to`
     * is empty there, and that row has no new field: a release before this one opens the shard). `.unlogged()` so that
     * nothing of it stays in the shard's change log. `at` is the next time `lib:sweepSensitive` looks at it, and what is
     * left says what for:
     * - with `content`, the send has not ended: `at` is its deadline (or the end of the claim that is sending it);
     * - with `emailId` alone, it ended: at `at` the email and its events are deleted;
     * - with `messageId`, the email is gone: the provider's late events are recognized until `at`, and not stored. With
     *   none of these, it is gone too, and nobody knows whether it was sent;
     * - with `event`, a delivery event of no known email, which may be of a send like that last one: deleted at `at`,
     *   unless its email was found. Written only while there are rows of the other kinds.
     */
    sensitive: defineTable({
      at: v.number(),
      emailId: v.optional(v.id("emails")),
      project: v.string(),
      /** How long the email's row stays after its end. */
      keepMs: v.number(),
      content: v.optional(
        v.object({
          to: v.array(addressV),
          cc: v.optional(v.array(addressV)),
          bcc: v.optional(v.array(addressV)),
          replyTo: v.optional(addressV),
          subject: v.string(),
          html: v.optional(v.string()),
          text: v.optional(v.string()),
          headers: v.optional(v.record(v.string())),
          attachments: v.optional(v.array(attachmentV)),
          template: v.optional(v.object({ name: v.string(), data: v.any() })),
          deadline: v.number(),
        }),
      ),
      messageId: v.optional(v.string()),
      event: v.optional(v.id("events")),
    })
      .index("by_at", ["at"])
      .index("by_email", ["emailId"], { sparse: true })
      .index("by_message", ["messageId"], { sparse: true })
      .unlogged(),

    /** Delivery events from the Email Service queue (deduplicated by eventId). */
    events: defineTable({
      eventId: v.string(),
      emailId: v.optional(v.id("emails")),
      messageId: v.string(),
      type: v.string(),
      recipient: v.optional(v.string()),
      terminal: v.boolean(),
      /** When the platform says it happened / when the shard stored it (R11: queue latency). */
      at: v.number(),
      receivedAt: v.number(),
      reason: v.optional(v.string()),
      bounceType: v.optional(v.string()),
      smtpStatus: v.optional(v.string()),
      /** Redeliveries of the same eventId (queues are at-least-once; R11). */
      duplicates: v.optional(v.number()),
      raw: v.any(),
    })
      .index("by_event", ["eventId"])
      .index("by_email", ["emailId"])
      .index("by_message", ["messageId"]),

    /** Addresses that must not be sent to, per project (hard bounces, complaints, manual). */
    suppressions: defineTable({ project: v.string(), email: v.string(), reason: v.string(), source: v.optional(v.string()), at: v.number() }).index("by_project_email", [
      "project",
      "email",
    ]),

    /**
     * Sender rules of the inbox: what happens to inbound mail from an address or a domain (and its subdomains).
     * `mailbox` is the mailbox the rule applies to, or `"*"` for every mailbox. `action`: `reject` (refused at SMTP,
     * nothing stored), `spam` (filed in a spam conversation) or `allow` (never filed as spam by the per-hour limit,
     * and it beats a broader block; only for a From that passed DMARC). `hits` counts the messages it decided.
     */
    senderRules: defineTable({
      mailbox: v.string(),
      pattern: v.string(),
      /** address | domain */
      kind: v.string(),
      action: v.string(),
      note: v.optional(v.string()),
      author: v.optional(v.string()),
      createdAt: v.number(),
      updatedAt: v.number(),
      hits: v.number(),
      lastHitAt: v.optional(v.number()),
    })
      .index("by_pattern", ["pattern", "mailbox"])
      .index("by_mailbox", ["mailbox", "createdAt"])
      .aggregate("per_mailbox", { by: ["mailbox"], count: true }),

    /** Stored templates (`{{var}}` engine, see template.ts). */
    templates: defineTable({
      project: v.string(),
      name: v.string(),
      subject: v.string(),
      html: v.string(),
      text: v.optional(v.string()),
      layout: v.optional(v.any()),
      updatedAt: v.number(),
    }).index("by_project_name", ["project", "name"]),

    /** Inbound addresses (support@, privacy@) and their settings. */
    mailboxes: defineTable({
      name: v.string(),
      address: v.string(),
      displayName: v.optional(v.string()),
      autoReply: v.optional(v.object({ subject: v.string(), text: v.string(), html: v.optional(v.string()) })),
      /** Receives mail for any address of its domain that no other mailbox has (one per domain). */
      catchAll: v.optional(v.boolean()),
      /**
       * How long closed and spam conversations are kept, in days, counted from the latest status change or message
       * (`threads.activityAt`). Absent: kept forever. A daily job deletes the conversation, its messages and their files.
       */
      retention: v.optional(v.object({ closedDays: v.optional(v.number()), spamDays: v.optional(v.number()) })),
      nextNumber: v.number(),
      createdAt: v.number(),
    })
      .index("by_address", ["address"])
      .index("by_name", ["name"]),

    /** Conversations (tickets) of a mailbox. */
    threads: defineTable({
      mailbox: v.string(),
      number: v.number(),
      subject: v.string(),
      subjectKey: v.string(),
      contact: v.string(),
      contactName: v.optional(v.string()),
      /** open | waiting | closed | spam */
      status: v.string(),
      /**
       * The latest status change or message: retention counts from it. Absent on threads from before 0.5.8 (the first
       * purge fills it in from `lastMessageAt`).
       */
      activityAt: v.optional(v.number()),
      /** Plus-address token: replies to `support+t_<token>@` join this thread from any sender. */
      token: v.string(),
      messageCount: v.number(),
      unreadCount: v.number(),
      lastMessageAt: v.number(),
      lastInboundAt: v.optional(v.number()),
      snippet: v.string(),
      /** The member handling the thread (app user id) and the name shown for them. */
      assignee: v.optional(v.string()),
      assigneeName: v.optional(v.string()),
      /**
       * `unreadCount > 0`, stored so lists and counts can use it (index `by_mailbox_unread`). Every write of
       * `unreadCount` sets it. Absent only on threads from before 0.7 until the `lib:maintain` cron fills it in.
       */
      hasUnread: v.optional(v.boolean()),
      /** Ids of the mailbox's `tags` on this thread, in the order they were set (absent: none). */
      tags: v.optional(v.array(v.id("tags"))),
      /**
       * Addresses this thread only ever blind-copied (Bcc, never To/Cc, not the contact), lowercased: a reply never
       * quotes or cites their answers, which would show the contact who was copied.
       */
      blind: v.optional(v.array(v.string())),
      /**
       * Snoozed until `snoozedUntil` (ms): `snoozed` is true (absent when not snoozed) and the thread is out of the
       * default lists and counts. `snoozeJob` is the scheduled wake-up (`lib:wake`).
       */
      snoozed: v.optional(v.boolean()),
      snoozedUntil: v.optional(v.number()),
      snoozeJob: v.optional(v.string()),
    })
      .index("by_mailbox_last", ["mailbox", "lastMessageAt"])
      .index("by_mailbox_status", ["mailbox", "status", "lastMessageAt"])
      .index("by_mailbox_status_activity", ["mailbox", "status", "activityAt"])
      .index("by_mailbox_assignee", ["mailbox", "assignee", "lastMessageAt"])
      .index("by_mailbox_assignee_status", ["mailbox", "assignee", "status", "lastMessageAt"])
      .index("by_mailbox_unread", ["mailbox", "hasUnread", "lastMessageAt"])
      .index("by_mailbox_unread_status", ["mailbox", "hasUnread", "status", "lastMessageAt"])
      // Sparse: only snoozed threads (read with `gt("snoozedUntil", null)`).
      .index("by_mailbox_snoozed", ["mailbox", "snoozedUntil"], { sparse: true })
      .index("by_token", ["token"])
      .index("by_contact_subject", ["mailbox", "contact", "subjectKey"])
      // (No `unread` aggregate by mailbox any more: `lib:unread` sums the `by_status` groups of the mailbox.)
      // `lib:counts`: threads and unread messages by status, unread threads; and the same for one assignee.
      .aggregate("by_status", { by: ["mailbox", "snoozed", "status", "hasUnread"], count: true, sum: ["unreadCount"] })
      .aggregate("by_assignee", { by: ["mailbox", "assignee", "snoozed", "status", "hasUnread"], count: true, sum: ["unreadCount"] }),

    /** A mailbox's tags (labels): name, color from `TAG_COLORS`, position in the mailbox's list. */
    tags: defineTable({
      mailbox: v.string(),
      name: v.string(),
      /** The name lowercased and trimmed: names are unique per mailbox, ignoring case. */
      nameKey: v.string(),
      color: v.string(),
      order: v.number(),
      createdAt: v.number(),
    })
      .index("by_mailbox", ["mailbox", "order"])
      .index("by_mailbox_name", ["mailbox", "nameKey"]),

    /**
     * One row per (thread, tag), kept by the component: arrays cannot be indexed, so the tag lists and counts read
     * these. They copy the thread's list fields (status, lastMessageAt, unread, assignee) on every change.
     */
    threadTags: defineTable({
      threadId: v.id("threads"),
      tag: v.id("tags"),
      mailbox: v.string(),
      status: v.string(),
      lastMessageAt: v.number(),
      unreadCount: v.number(),
      hasUnread: v.boolean(),
      assignee: v.optional(v.string()),
      snoozed: v.optional(v.boolean()),
    })
      .index("by_thread", ["threadId", "tag"])
      // `threadId` last: threads with the same lastMessageAt come in the threads' own order (ids follow creation).
      .index("by_tag", ["mailbox", "tag", "lastMessageAt", "threadId"])
      .index("by_tag_status", ["mailbox", "tag", "status", "lastMessageAt", "threadId"])
      .aggregate("counts", { by: ["mailbox", "tag", "snoozed", "status", "hasUnread"], count: true, sum: ["unreadCount"] }),

    /**
     * A thread's activity timeline, written by the component: status changes, assignments, tags added and removed,
     * delivery outcomes of its outbound emails. `author` is who did it (the `author` arg; absent: the system).
     * Messages and notes are not repeated here (merge them by time).
     */
    threadEvents: defineTable({
      threadId: v.id("threads"),
      mailbox: v.string(),
      kind: v.string(),
      at: v.number(),
      author: v.optional(v.string()),
      data: v.optional(v.any()),
    }).index("by_thread", ["threadId", "at"]),

    /**
     * Who is on a thread right now ("Bia is replying"): one row per (thread, user), deleted once `expiresAt` passes
     * without a heartbeat by the shard's one presence sweep (`lib:sweepPresence`, armed for the soonest `expiresAt`;
     * `by_expires`). Queries never read the clock: the delete is a write, so subscribers see the row go. `jobId` /
     * `jobAt`: the per-row `lib:expirePresence` job of rows written before 0.8.2 (new rows have none).
     */
    presence: defineTable({
      threadId: v.id("threads"),
      mailbox: v.string(),
      userId: v.string(),
      name: v.string(),
      /** viewing | replying */
      state: v.string(),
      /** When this state began. */
      since: v.number(),
      expiresAt: v.number(),
      jobId: v.optional(v.string()),
      jobAt: v.optional(v.number()),
    })
      .index("by_thread", ["threadId", "userId"])
      .index("by_expires", ["expiresAt"]),

    /** Messages of a thread: inbound mail, replies sent from the inbox, internal notes. */
    messages: defineTable({
      threadId: v.id("threads"),
      mailbox: v.string(),
      /** inbound | outbound | note */
      direction: v.string(),
      /** Message-ID, In-Reply-To and References lowercased, for lookups. */
      messageIdHeader: v.optional(v.string()),
      inReplyTo: v.optional(v.string()),
      references: v.array(v.string()),
      /** Message-ID and References as written, for the headers of a reply (absent on messages stored before 0.5.9). */
      messageIdRaw: v.optional(v.string()),
      referencesRaw: v.optional(v.array(v.string())),
      from: addressV,
      fromEmail: v.string(),
      to: v.array(addressV),
      cc: v.array(addressV),
      /** Blind copies of an outbound message (`reply` / `compose` `bcc`): the mailbox's own record, never sent as a header. */
      bcc: v.optional(v.array(addressV)),
      subject: v.string(),
      text: v.string(),
      html: v.optional(v.string()),
      snippet: v.string(),
      /** subject + sender + text: the search index field. */
      searchText: v.string(),
      truncated: v.optional(v.boolean()),
      raw: v.optional(v.file()),
      attachments: v.array(attachmentV),
      droppedAttachments: v.optional(v.number()),
      auth: v.optional(v.object({ spf: v.string(), dkim: v.string(), dmarc: v.string() })),
      autoSubmitted: v.boolean(),
      /**
       * Why an inbound message was filed as spam: `rule` (a sender rule, `senderRules`; `pattern` and `action` are the
       * rule's as it was), `rate` (more messages from the sender in an hour than `spamPerHour`) or `filter` (the app's
       * `hooks.onScreen`; `category`, `score` and `signals` are its answer). Absent: not by a filter.
       */
      spam: v.optional(
        v.object({
          reason: v.string(),
          rule: v.optional(v.id("senderRules")),
          pattern: v.optional(v.string()),
          action: v.optional(v.string()),
          category: v.optional(v.string()),
          score: v.optional(v.number()),
          signals: v.optional(v.array(v.string())),
        }),
      ),
      emailId: v.optional(v.id("emails")),
      author: v.optional(v.string()),
      /** An outbound message whose email is scheduled (`sendAt`): the time it goes. Cleared once it is on its way. */
      scheduledFor: v.optional(v.number()),
      /** An outbound message whose email never went out (canceled, or suppressed before its time): not in Sent. */
      unsent: v.optional(v.literal(true)),
      /**
       * Zero-access inbound (`config.zeroAccess`, `@freecorps/ember-email/e2ee`): subject, text, HTML and the file keys
       * sealed to the mailbox scope's public key (an `hpke-*` `E2eeEnvelope` bound to this message's id). The content
       * fields are then empty and `attachments` / `raw` hold sealed files. `v.any()` lives in `_json`: no column, no
       * index, nothing in the full-text index.
       */
      sealed: v.optional(v.any()),
      at: v.number(),
    })
      .index("by_thread", ["threadId", "at"])
      .index("by_message_id", ["mailbox", "messageIdHeader"])
      .index("by_sender", ["mailbox", "fromEmail", "at"])
      .searchIndex("search", { searchField: "searchText", filterFields: ["mailbox", "direction"] }),

    /**
     * Housekeeping of the component, one row per `key`: `sweep` (the job that fails a send claimed past its lease,
     * armed while some email is `sending`; `job` + `at`), `sensitive` (the job of `lib:sweepSensitive`) and `hasUnread` (`done`: the 0.7 backfill finished, so
     * `lib:maintain` no longer scans for it).
     */
    maintenance: defineTable({ key: v.string(), job: v.optional(v.string()), at: v.optional(v.number()), done: v.optional(v.boolean()) }).index("by_key", ["key"]),
  },
});
