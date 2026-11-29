// E2EE material never reaches an event (PR 8, docs/design/e2ee.md §2.2.2, §9.2 `sentry`): whatever an SDK or the app
// attaches (extra, contexts, breadcrumbs, request), envelopes, `_e2ee`, blind indexes and `#k=` link keys are scrubbed
// at ingest, before the queue, R2 or any row.
import { describe, expect, it } from "vitest";
import { serializeEnvelope } from "../src/envelope.ts";
import { handleIngest, TokenBuckets, type IngestDeps, type QueuedEvent } from "../src/ingest.ts";
import { scrubE2ee } from "../src/scrub.ts";
import { FakeAnalytics, FakeQueue, KEY, MemoryR2 } from "./fakes.ts";

const URL0 = "https://app.test/sentry/api/web/envelope/";
const LINK_KEY = "Zx9SECRETlinkKEY_-abc";
const ENVELOPE = { __e2ee: 1, alg: "aes-256-gcm", scope: "org:acme", epoch: 1, wkm: "scope-aes-gcm", wk: { $bytes: "V0tXS1dL" }, iv: { $bytes: "SVZJVklW" }, ct: { $bytes: "Q1RDVENU" }, kc: { $bytes: "S0NLQ0tD" } };

function setup() {
  const queue = new FakeQueue<QueuedEvent>();
  const env = { EMBER_Q_SENTRY_EVENTS: queue, EMBER_FILES: new MemoryR2(), EMBER_SENTRY_SENTRY_AE: new FakeAnalytics() };
  const deps: IngestDeps = { config: { projects: [{ id: "web", keys: [KEY] }] }, install: "sentry", env, now: Date.UTC(2026, 10, 20, 12), random: () => 0.5, buckets: new TokenBuckets() };
  return { queue, deps };
}

describe("E2EE scrubbing at ingest", () => {
  it("envelopes, _e2ee, blind indexes and #k= keys never reach the queued event", async () => {
    const { queue, deps } = setup();
    const event = {
      event_id: "0123456789abcdef0123456789abcdef",
      level: "error",
      message: `failed to save ${JSON.stringify(ENVELOPE)}`,
      exception: { values: [{ type: "Error", value: "save failed" }] },
      request: { url: `https://app.acme.test/s/g_1#k=${LINK_KEY}` },
      extra: { doc: { _id: "notes_1", owner: "ana", _e2ee: ENVELOPE, _bi_email: "eqLEAKeqLEAKeqLEAKeqLA" }, args: [{ sealed: ENVELOPE }] },
      breadcrumbs: { values: [{ category: "navigation", data: { to: `/share#k=${LINK_KEY}` } }, { category: "console", message: "ok" }] },
    };
    const res = await handleIngest(new Request(`${URL0}?sentry_key=${KEY}&sentry_version=7`, { method: "POST", body: serializeEnvelope({ event_id: event.event_id }, [{ header: { type: "event" }, payload: event }]) as BodyInit }), deps);
    expect(res.status).toBe(200);
    const queued = JSON.stringify(queue.sent);
    for (const s of [LINK_KEY, "Q1RDVENU", "S0NLQ0tD", "eqLEAK", '"__e2ee"']) expect(queued.includes(s), s).toBe(false);
    const e = (queue.sent[0] as QueuedEvent).event as Record<string, any>;
    expect(e.extra.doc).toEqual({ _id: "notes_1", owner: "ana", _e2ee: "[e2ee]", _bi_email: "[Filtered]" });
    expect(e.extra.args).toEqual([{ sealed: "[e2ee]" }]);
    expect(e.message).toBe("[e2ee]");
    expect(e.request.url).toBe("https://app.acme.test/s/g_1#k=[Filtered]");
    expect(e.breadcrumbs.values[0].data.to).toBe("/share#k=[Filtered]");
    expect(e.exception.values[0].value).toBe("save failed");
  });

  it("an event with nothing to scrub is the same object", () => {
    const ev = { message: "plain", extra: { a: 1 } };
    expect(scrubE2ee(ev)).toBe(ev);
  });
});
