// `sensitive` sends (#1079): the content is in no answer and in no row but its own, goes when the send ends, however it
// ends, and what is left goes later. The provider's events still count.
import { describe, expect, test } from "vitest";
import { setEmailTransport, TransportError } from "../src/index.ts";
import { parseDeliveryEvent } from "../src/events.ts";
import { event, fakeTransport, harness } from "./harness.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Words of the email's content; none is in what is sent beside it. */
const WORDS = ["ana@user", "bia@user", "reply@user", "Your code", "tok-123", "X-Secret"];
const reset = { from: "Acme <hello@acme.test>", to: "ana@user.test", bcc: "bia@user.test", replyTo: "reply@user.test", subject: "Your code", html: "<p>tok-123</p>", headers: { "X-Secret": "1" }, tags: { kind: "reset" }, sensitive: true as const };

type H = ReturnType<typeof harness>;
const send = (h: H, over: Record<string, unknown> = {}) => h.mutate("@email/lib:send", { ...reset, ...over }) as { id: string; status: string };
/** The tables with a row that holds one of `words` (but `seen`: what the app's own hook wrote). */
const holding = (h: H, words: string[] = WORDS) =>
  h.driver.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'seen'").rows.map((r) => String(r.name))
    .filter((t) => h.driver.exec(`SELECT * FROM "${t}"`).rows.some((r) => words.some((w) => Object.values(r).some((x) => String(x).includes(w)))));
const rows = (h: H, table: string) => h.driver.exec(`SELECT * FROM "email$${table}"`).rows.length;
/** Everything the component's queries say of an email. */
const shown = (h: H, id: string) =>
  JSON.stringify([
    h.get(id),
    h.query("@email/lib:list", {}),
    h.query("@email/lib:events", { id }),
    h.query("@email/dashboard:outbox", { paginationOpts: { numItems: 10, cursor: null } }),
    h.query("@email/dashboard:email", { id }),
    h.query("@email/dashboard:preview", { id }),
  ]);
const secrets = (text: string) => WORDS.filter((w) => text.includes(w));

describe("a sensitive send", () => {
  test("is delivered whole, is in no answer, and leaves no content once it is sent", async () => {
    const h = harness();
    const sent = fakeTransport();
    const { id, status } = send(h);
    expect(status).toBe("queued");
    expect(secrets(shown(h, id))).toEqual([]);
    expect(holding(h)).toEqual(["email$sensitive"]);
    await h.tick();
    expect(sent).toMatchObject([{ to: [{ email: "ana@user.test" }], bcc: [{ email: "bia@user.test" }], replyTo: { email: "reply@user.test" }, subject: "Your code", html: "<p>tok-123</p>", text: "tok-123", headers: { "X-Secret": "1" } }]);
    expect(h.get(id)).toMatchObject({ status: "sent", to: [], subject: "", tags: { kind: "reset" }, messageId: "mid-1", attempts: 1 });
    expect(holding(h)).toEqual([]);
    expect(secrets(shown(h, id))).toEqual([]);
    expect(h.query("@email/dashboard:preview", { id })).toMatchObject({ to: "(sensitive)", subject: "(sensitive)", html: null, text: null, sensitive: true });
  });

  test("keeps a template's name and not its data", async () => {
    const h = harness();
    const sent = fakeTransport();
    h.mutate("@email/lib:upsertTemplate", { name: "reset", subject: "Reset", html: "<a>{{link}}</a>" });
    const { id } = send(h, { html: undefined, template: { name: "reset", data: { link: "tok-123" } } });
    expect(h.get(id).template).toEqual({ name: "reset", data: {} });
    expect(holding(h)).toEqual(["email$sensitive"]);
    await h.tick();
    expect(sent[0]!.html).toContain("tok-123");
    expect(holding(h)).toEqual([]);
  });

  // How each send ends without having been sent, and with what error code.
  const ends: Array<[string, string, string | undefined, (h: H) => Promise<string>]> = [
    ["canceled", "canceled", undefined, async (h) => {
      const { id } = send(h, { sendAt: h.now() + HOUR });
      h.mutate("@email/lib:cancel", { id });
      return id;
    }],
    ["canceled with cancelScheduled", "canceled", undefined, async (h) => {
      const { id } = send(h, { sendAt: h.now() + HOUR });
      h.mutate("@email/lib:cancelScheduled", { emailId: id });
      return id;
    }],
    ["refused for good, with an error that repeats the recipient", "failed", "E_RECIPIENT", async (h) => {
      fakeTransport(() => new TransportError("no such user ana@user.test", "E_RECIPIENT", true));
      const { id } = send(h);
      await h.tick();
      return id;
    }],
    ["out of attempts", "failed", "E_BUSY", async (h) => {
      fakeTransport(() => new TransportError("busy ana@user.test", "E_BUSY", false));
      const { id } = send(h);
      for (let i = 0; i < 5; i++) (await h.tick(), h.advance(10 * 60_000));
      return id;
    }],
    ["claimed and never finished", "failed", "E_DELIVERY_UNKNOWN", async (h) => {
      const { id } = send(h);
      h.mutate("@email/lib:claim", { emailId: id });
      h.advance(11 * 60_000);
      await h.tick();
      return id;
    }],
    ["suppressed when it is sent", "suppressed", undefined, async (h) => {
      h.mutate("@email/lib:suppress", { email: "ana@user.test" });
      return send(h).id;
    }],
    ["suppressed while it waited", "suppressed", undefined, async (h) => {
      const { id } = send(h, { sendAt: h.now() + 60_000 });
      h.mutate("@email/lib:suppress", { email: "ana@user.test" });
      h.advance(60_000);
      await h.tick();
      return id;
    }],
  ];
  for (const [what, status, code, end] of ends) {
    test(`leaves no content when it is ${what}, and is not sent again`, async () => {
      const h = harness();
      const sent = fakeTransport();
      const id = await end(h);
      expect(h.get(id).status).toBe(status);
      expect(h.get(id).error?.code).toBe(code);
      expect(secrets(shown(h, id))).toEqual([]);
      // (An address that the app suppressed is in the list of those, of course.)
      expect(holding(h).filter((t) => t !== "email$suppressions")).toEqual([]);
      const before = sent.length;
      expect(h.mutate("@email/lib:retry", { id })).toEqual({ ok: false, status });
      await h.tick();
      expect(sent).toHaveLength(before);
    });
  }

  test("sends to who is left when a suppression came while it waited", async () => {
    const h = harness();
    const sent = fakeTransport();
    send(h, { to: ["ana@user.test", "carl@user.test"], sendAt: h.now() + 60_000 });
    h.mutate("@email/lib:suppress", { email: "ana@user.test" });
    h.mutate("@email/lib:suppress", { email: "bia@user.test" });
    h.advance(60_000);
    await h.tick();
    expect(sent).toHaveLength(1);
    expect(sent[0]!.to).toEqual([{ email: "carl@user.test" }]);
    expect(sent[0]!.bcc).toBeUndefined();
  });

  test("fails at its deadline when its delivery never ran, and not before", async () => {
    const h = harness();
    const sent = fakeTransport();
    const t = h.now();
    const { id } = send(h, { sendAt: t + DAY, sensitive: { deliverWithinMs: 60_000 } });
    // Only the sweep runs: the delivery's job does not come.
    const sweepOnly = async () => {
      h.jobs().splice(0, h.jobs().length, ...h.jobs().filter((j) => j.fn === "@email/lib:sweepSensitive"));
      await h.tick();
    };
    h.advance(DAY + 59_999);
    await sweepOnly();
    expect(h.get(id).status).toBe("scheduled");
    h.advance(1);
    await sweepOnly();
    expect(h.get(id)).toMatchObject({ status: "failed", error: { code: "E_EXPIRED" } });
    expect(holding(h)).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("a delivery that comes after the deadline sends nothing", async () => {
    const h = harness();
    const sent = fakeTransport();
    const { id } = send(h, { sensitive: { deliverWithinMs: 60_000 } });
    h.advance(60_000);
    expect(h.mutate("@email/lib:claim", { emailId: id })).toBeNull();
    expect(h.get(id)).toMatchObject({ status: "failed", error: { code: "E_EXPIRED" } });
    expect(holding(h)).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("ends with the provider's error when its next try would come after the deadline", async () => {
    const h = harness();
    fakeTransport(() => new TransportError("busy", "E_BUSY", false));
    const { id } = send(h, { sensitive: { deliverWithinMs: 45_000 } });
    await h.tick();
    expect(h.get(id).status).toBe("queued"); // the next one is 30 s later
    h.advance(30_000);
    await h.tick();
    expect(h.get(id)).toMatchObject({ status: "failed", attempts: 2, error: { code: "E_BUSY" } });
    expect(holding(h)).toEqual([]);
  });

  test("one that is being sent at its deadline is let finish", async () => {
    const h = harness();
    fakeTransport();
    const { id } = send(h, { sensitive: { deliverWithinMs: 60_000 } });
    h.advance(59_000);
    h.mutate("@email/lib:claim", { emailId: id });
    h.advance(1000);
    h.mutate("@email/lib:sweepSensitive", {});
    expect(h.get(id).status).toBe("sending");
    h.mutate("@email/lib:finish", { emailId: id, outcome: "sent", messageId: "mid-9" });
    expect(h.get(id).status).toBe("sent");
    expect(holding(h)).toEqual([]);
  });
});

describe("what is left of a sensitive send", () => {
  test("is deleted `keepMs` after the end, with its events, and no sweep stays armed for nothing", async () => {
    const h = harness();
    fakeTransport();
    const { id } = send(h, { idempotencyKey: "k", sensitive: { keepMs: 2 * HOUR } });
    const plain = h.mutate("app:signup", { email: "carl@user.test" });
    await h.tick();
    h.mutate("@email/lib:applyEvents", { events: [event("delivered", "mid-1")] });
    h.advance(2 * HOUR - 1);
    await h.tick();
    expect(h.get(id).status).toBe("delivered");
    expect(send(h, { idempotencyKey: "k" })).toMatchObject({ id, duplicate: true });
    h.advance(1);
    await h.tick();
    expect(h.get(id)).toBeNull();
    expect(rows(h, "events")).toBe(0);
    expect(h.get(plain.id).status).toBe("sent");
    // The provider's id of it is known for the late events, and then goes too.
    expect(rows(h, "sensitive")).toBe(1);
    h.advance(30 * DAY);
    await h.tick();
    expect(rows(h, "sensitive")).toBe(0);
    expect(h.jobs().filter((j) => j.fn === "@email/lib:sweepSensitive")).toEqual([]);
  });

  test("keepMs shorter than the deadline is kept too", async () => {
    const h = harness();
    fakeTransport();
    const { id } = send(h, { sensitive: { keepMs: 0 } });
    await h.tick();
    expect(h.get(id)).toBeNull();
  });

  test("the daily `maintain` does it when the sweep's job is gone", async () => {
    const h = harness();
    fakeTransport();
    const { id } = send(h);
    h.jobs().splice(0);
    h.advance(HOUR + 1);
    h.mutate("@email/lib:maintain", {});
    await h.tick();
    expect(h.get(id)).toMatchObject({ status: "failed", error: { code: "E_EXPIRED" } });
  });

  // More than one transaction may read (16 MiB) or write (8192 rows): the runs share it, and the daily `maintain` has no part in it.
  const big = { ...reset, html: "x".repeat(400_000) };
  test("many large ones that are due at once go in several runs", async () => {
    const h = harness({ rateLimit: undefined });
    fakeTransport();
    const ids = Array.from({ length: 50 }, () => h.mutate("@email/lib:send", big).id as string);
    // The Outbox shows a page of them without reading them.
    expect(h.query("@email/dashboard:outbox", { paginationOpts: { numItems: 50, cursor: null } }).page).toHaveLength(50);
    h.jobs().splice(0);
    h.advance(HOUR + 1);
    expect(h.mutate("@email/lib:maintain", {})).toBeTruthy();
    await h.tick();
    expect(ids.map((id) => h.get(id).error?.code)).toEqual(ids.map(() => "E_EXPIRED"));
    expect(holding(h)).toEqual([]);
  });

  test("and so do those whose delivery never finished", async () => {
    const h = harness({ rateLimit: undefined });
    fakeTransport();
    const ids = Array.from({ length: 50 }, () => h.mutate("@email/lib:send", big).id as string);
    for (const emailId of ids) h.mutate("@email/lib:claim", { emailId });
    h.jobs().splice(0, h.jobs().length, ...h.jobs().filter((j) => j.fn === "@email/lib:sweep"));
    h.advance(11 * 60_000);
    await h.tick();
    expect(ids.map((id) => h.get(id).error?.code)).toEqual(ids.map(() => "E_DELIVERY_UNKNOWN"));
    expect(holding(h)).toEqual([]);
  });

  test("what counts is their size as stored, and that of the events of no known email too", async () => {
    const h = harness({ rateLimit: undefined });
    fakeTransport();
    // In JSON one of these characters is six.
    const odd = { ...reset, html: "\u0001".repeat(30_000) };
    const ids = Array.from({ length: 200 }, () => h.mutate("@email/lib:send", odd).id as string);
    for (const emailId of ids.slice(100)) h.mutate("@email/lib:claim", { emailId });
    for (let i = 0; i < 100; i++) h.mutate("@email/lib:applyEvents", { events: [event("bounced", `lost-${i}`, { raw: { said: "550 ana".repeat(30_000) } }, `l${i}`)] });
    h.jobs().splice(0, h.jobs().length, ...h.jobs().filter((j) => j.fn !== "@email/lib:deliver"));
    h.advance(DAY);
    await h.tick();
    expect(new Set(ids.map((id) => h.get(id).error?.code))).toEqual(new Set(["E_EXPIRED", "E_DELIVERY_UNKNOWN"]));
    expect(rows(h, "events")).toBe(0);
    expect(holding(h)).toEqual([]);
  });

  test("so do the events, those of one email and those of many", async () => {
    const h = harness({ rateLimit: undefined });
    fakeTransport();
    const ids = [send(h).id, send(h).id, send(h).id, send(h).id];
    await h.tick();
    for (let i = 0; i < 4; i++) for (let j = 0; j < (i ? 3 : 84); j++) h.mutate("@email/lib:applyEvents", { events: Array.from({ length: 100 }, (_, k) => event("delivered", `mid-${i + 1}`, {}, `${i}-${j}-${k}`)) });
    expect(rows(h, "events")).toBe(9300);
    h.advance(DAY);
    await h.tick();
    expect(ids.map((id) => h.get(id))).toEqual([null, null, null, null]);
    expect(rows(h, "events")).toBe(0);
  });

  /** While `on`, the table's indexes are being filled in again. */
  const rebuild = (h: H, on: boolean) => {
    for (const index of on ? ["by_at", "by_email", "by_message"] : []) h.driver.exec(`INSERT INTO "_ember_indexes" ("tbl", "name", "kind", "cursor", "until") VALUES ('email$sensitive', ?, 'db', 0, 0)`, index);
    if (!on) h.driver.exec(`DELETE FROM "_ember_indexes"`);
    h.engine.migrate();
  };

  test("waits while the table's indexes are filled in again, and holds nothing else up", async () => {
    const h = harness();
    const sent = fakeTransport();
    const { id } = send(h);
    const late = send(h).id;
    const plain = h.mutate("app:signup", { email: "carl@user.test" }).id;
    for (const emailId of [late, plain]) h.mutate("@email/lib:claim", { emailId });
    h.jobs().splice(0, h.jobs().length, ...h.jobs().filter((j) => j.args && (j.args as { emailId?: string }).emailId !== late && (j.args as { emailId?: string }).emailId !== plain));
    rebuild(h, true);
    await h.tick();
    expect(sent).toEqual([]);
    expect(h.get(id).status).toBe("queued");
    expect(secrets(shown(h, id))).toEqual([]);
    expect(h.query("@email/dashboard:preview", { id })).toMatchObject({ sensitive: true });
    h.advance(11 * 60_000);
    h.jobs().splice(0, h.jobs().length, ...h.jobs().filter((j) => j.fn !== "@email/lib:deliver"));
    h.mutate("@email/lib:maintain", {});
    await h.tick();
    expect(h.get(plain)).toMatchObject({ status: "failed", error: { code: "E_DELIVERY_UNKNOWN" } });
    expect(h.mutate("@email/lib:claim", { emailId: id })).toBeNull();
    expect(h.mutate("@email/lib:sweepSensitive", {})).toBe(0);
    // Ready again: each goes on by the job that it left.
    rebuild(h, false);
    h.advance(10 * 60_000);
    await h.tick();
    expect(sent).toHaveLength(1);
    expect([h.get(id).status, h.get(late).error?.code]).toEqual(["sent", "E_DELIVERY_UNKNOWN"]);
    expect(holding(h)).toEqual([]);
  });

  test("the sweeps' own jobs come back when the indexes are ready", async () => {
    const h = harness();
    fakeTransport();
    const [waits, lost] = [send(h).id, send(h).id];
    h.mutate("@email/lib:claim", { emailId: lost });
    h.jobs().splice(0, h.jobs().length, ...h.jobs().filter((j) => j.fn !== "@email/lib:deliver"));
    rebuild(h, true);
    h.advance(HOUR);
    await h.tick();
    expect([h.get(waits).status, h.get(lost).status]).toEqual(["queued", "sending"]);
    expect(h.jobs().map((j) => j.fn).sort()).toEqual(["@email/lib:sweep", "@email/lib:sweepSensitive"]);
    rebuild(h, false);
    h.advance(10 * 60_000);
    await h.tick();
    expect([h.get(waits).error?.code, h.get(lost).error?.code]).toEqual(["E_EXPIRED", "E_DELIVERY_UNKNOWN"]);
    expect(holding(h)).toEqual([]);
  });

  test("one that ends in that time ends once, and its content goes at its deadline", async () => {
    const h = harness({ rateLimit: undefined });
    const sent = fakeTransport();
    const gone = send(h, { sensitive: { keepMs: 0 } }).id;
    await h.tick();
    const [done, canceled] = [send(h).id, send(h, { sendAt: h.now() + HOUR }).id];
    h.mutate("@email/lib:claim", { emailId: done });
    rebuild(h, true);
    h.mutate("@email/lib:finish", { emailId: done, outcome: "sent", messageId: "mid-d" });
    h.mutate("@email/lib:cancel", { id: canceled });
    // A late complaint of the one that is gone, beside an event of an ordinary send.
    const plain = h.mutate("app:signup", { email: "carl@user.test" }).id;
    h.mutate("@email/lib:claim", { emailId: plain });
    h.mutate("@email/lib:finish", { emailId: plain, outcome: "sent", messageId: "mid-p" });
    const events = [event("complained", "mid-1", {}, "late"), event("delivered", "mid-p"), event("delivered", "mid-d", { reason: "tok-123" })];
    expect(h.mutate("@email/lib:applyEvents", { events })).toEqual([{ unknown: true }, { status: "delivered" }, { status: "delivered" }]);
    expect(h.query("@email/lib:events", { id: done })).toMatchObject([{ type: "delivered", raw: {} }]);
    expect(h.query("@email/lib:suppressions", {}).page).toEqual([]);
    rebuild(h, false);
    h.advance(DAY + 1);
    await h.tick();
    expect(sent).toHaveLength(1);
    expect(h.get(gone)).toBeNull();
    expect([h.get(done).status, h.get(canceled).status]).toEqual(["delivered", "canceled"]);
    expect(h.query("@email/lib:suppressions", {}).page).toMatchObject([{ email: "ana@user.test", reason: "complaint" }]);
    expect(holding(h).filter((t) => t !== "email$suppressions" && t !== "email$events")).toEqual([]);
    expect(h.query("@email/lib:eventsByMessage", { messageId: "mid-1" })).toEqual([]);
  });

  test("an ordinary one that a later try suppressed is not taken for one", async () => {
    const h = harness();
    fakeTransport();
    const id = h.mutate("app:signup", { email: "carl@user.test" }).id;
    h.mutate("@email/lib:claim", { emailId: id });
    h.advance(11 * 60_000);
    h.mutate("@email/lib:sweep", {});
    h.mutate("@email/lib:suppress", { email: "carl@user.test" });
    h.mutate("@email/lib:retry", { id });
    h.mutate("@email/lib:claim", { emailId: id });
    expect(h.get(id)).toMatchObject({ status: "suppressed", to: [] });
    rebuild(h, true);
    // The first try's answer comes now.
    h.mutate("@email/lib:finish", { emailId: id, outcome: "sent", messageId: "mid-1" });
    expect(h.get(id).messageId).toBeUndefined();
  });

  test("one that ended under a release that does not know it keeps its end", async () => {
    const h = harness();
    fakeTransport();
    const { id } = send(h, { sendAt: h.now() + HOUR });
    h.driver.exec(`UPDATE "email$emails" SET status = 'canceled'`);
    h.advance(3 * HOUR);
    await h.tick();
    expect(h.get(id)).toMatchObject({ status: "canceled" });
    expect(h.get(id).error).toBeUndefined();
    expect(holding(h)).toEqual([]);
  });

  test("the header names that the provider refused are not kept", async () => {
    const h = harness();
    const sent = fakeTransport((m) => (m.headers ? new TransportError("no", "E_HEADER_NOT_ALLOWED", true) : ""));
    const { id } = send(h);
    await h.tick();
    expect(sent.at(-1)!.headers).toBeUndefined();
    expect(h.get(id).status).toBe("sent");
    expect(holding(h)).toEqual([]);
  });
});

describe("the provider's events of a sensitive send", () => {
  const bounce = (over: Record<string, unknown> = {}) => event("bounced", "mid-1", { bounceType: "hard", reason: "550 ana@user.test unknown", raw: { payload: { recipient: "ana@user.test", subject: "Your code" } }, ...over });
  const suppressed = (h: H) => h.query("@email/lib:suppressions", {}).page.map((s: { email: string; reason: string }) => [s.email, s.reason]);

  test("count, and are stored without the recipient, the text and the payload", async () => {
    const h = harness();
    fakeTransport();
    const { id } = send(h);
    await h.tick();
    h.mutate("@email/lib:applyEvents", { events: [bounce()] });
    expect(h.get(id).status).toBe("bounced");
    expect(suppressed(h)).toEqual([["ana@user.test", "hard_bounce"]]);
    expect(h.query("@email/lib:events", { id })).toMatchObject([{ type: "bounced", bounceType: "hard", raw: {} }]);
    expect(holding(h)).toEqual(["email$suppressions"]);
    // The app's hook has the recipient, as for any email.
    expect(h.query("app:seen", { kind: "event" })).toMatchObject([{ recipient: "ana@user.test" }]);
  });

  test("count where the answer to the send says them, and it leaves nothing of the recipient", async () => {
    const h = harness();
    setEmailTransport(() => ({ send: async () => ({ messageId: "mid-1", bounced: ["ana@user.test"], suppressed: ["ana@user.test"] }) }));
    const { id } = send(h);
    await h.tick();
    expect(h.get(id).status).toBe("bounced");
    expect(holding(h)).toEqual(["email$suppressions"]);
    expect(h.mutate("@email/lib:applyEvents", { events: [bounce()] })).toEqual([{ duplicate: true }]);
    expect(h.query("@email/lib:events", { id })).toMatchObject([{ type: "bounced", raw: {} }]);
    expect(holding(h)).toEqual(["email$suppressions"]);
    expect(h.query("app:seen", { kind: "event" })).toMatchObject([{ recipient: "ana@user.test" }]);
  });

  test("count once where the bounce's own event comes before the answer that says it too", async () => {
    const h = harness();
    setEmailTransport(() => ({ send: async () => (h.mutate("@email/lib:applyEvents", { events: [bounce()] }), { messageId: "mid-1", bounced: ["ana@user.test"] }) }));
    const { id } = send(h);
    await h.tick();
    expect(h.get(id).status).toBe("bounced");
    expect(h.query("@email/lib:events", { id })).toHaveLength(1);
    expect(h.query("app:seen", { kind: "event" })).toMatchObject([{ recipient: "ana@user.test" }]);
    expect(holding(h)).toEqual(["email$suppressions"]);
  });

  test("an id that names the recipient is stored without it, and still told apart when it comes again", async () => {
    const h = harness();
    fakeTransport();
    const { id } = send(h);
    await h.tick();
    const ev = event("delivered", "mid-1", {}, "mid-1:delivered:ana@user.test:1");
    expect(h.mutate("@email/lib:applyEvents", { events: [ev, ev] })).toEqual([{ status: "delivered" }, { duplicate: true }]);
    expect(h.query("@email/lib:events", { id })).toHaveLength(1);
    expect(holding(h)).toEqual([]);
  });

  test("two recipients are told apart where the provider gives no id, however it writes them", async () => {
    const h = harness();
    fakeTransport();
    const { id } = send(h);
    await h.tick();
    const of = (recipient: string) => parseDeliveryEvent({ type: "cf.email.sending.message.bounced", metadata: { eventTimestamp: 1_800_000_000_000 }, payload: { messageId: "mid-1", recipient, bounce: { type: "hard" } } })!;
    const [ana, bia] = [of("Ana@User.test"), of("bia@user.test")];
    expect(h.mutate("@email/lib:applyEvents", { events: [ana, bia, ana] })).toEqual([{ status: "bounced" }, { status: "bounced" }, { duplicate: true }]);
    expect(suppressed(h).map(([email]: string[]) => email).sort()).toEqual(["ana@user.test", "bia@user.test"]);
    const stored = JSON.stringify(h.query("@email/lib:events", { id })).toLowerCase();
    expect(["ana@", "bia@"].filter((w) => stored.includes(w))).toEqual([]);
  });

  test("a send given up as unknown that was sent after all: its late `finish` ties the events to it", async () => {
    const h = harness();
    fakeTransport();
    const { id } = send(h, { sensitive: { keepMs: 0 } });
    h.mutate("@email/lib:claim", { emailId: id });
    h.mutate("@email/lib:applyEvents", { events: [bounce()] });
    h.jobs().splice(0, h.jobs().length, ...h.jobs().filter((j) => j.fn !== "@email/lib:deliver"));
    h.advance(11 * 60_000);
    await h.tick();
    expect(h.get(id)).toMatchObject({ status: "failed", error: { code: "E_DELIVERY_UNKNOWN" } });
    h.mutate("@email/lib:finish", { emailId: id, outcome: "sent", messageId: "mid-1" });
    expect(suppressed(h)).toEqual([["ana@user.test", "hard_bounce"]]);
    expect(holding(h)).toEqual(["email$suppressions"]);
    h.advance(HOUR);
    await h.tick();
    expect(h.get(id)).toBeNull();
    expect(h.mutate("@email/lib:applyEvents", { events: [event("complained", "mid-1", {}, "late")] })).toEqual([{ forgotten: true }]);
  });

  test("an event of a send that nobody finished is deleted a day later, one of no sensitive send stays", async () => {
    const h = harness();
    fakeTransport();
    // Before any sensitive send: kept, as ever.
    expect(h.mutate("@email/lib:applyEvents", { events: [event("bounced", "other", {}, "e0")] })).toEqual([{ unknown: true }]);
    const { id } = send(h);
    h.mutate("@email/lib:claim", { emailId: id });
    h.jobs().splice(0, h.jobs().length, ...h.jobs().filter((j) => j.fn !== "@email/lib:deliver"));
    h.advance(11 * 60_000);
    await h.tick();
    h.advance(5 * DAY);
    await h.tick();
    expect(h.get(id)).toBeNull();
    // Weeks later, of an id that no `finish` ever gave.
    h.mutate("@email/lib:applyEvents", { events: [bounce({ messageId: "lost" })] });
    expect(holding(h, ["550 ana"])).toEqual(["email$events"]);
    // One of an ordinary send, whose `finish` comes, is not touched.
    const plain = h.mutate("app:signup", { email: "carl@user.test" });
    h.mutate("@email/lib:claim", { emailId: plain.id });
    h.mutate("@email/lib:applyEvents", { events: [event("delivered", "mid-7", {}, "e7")] });
    h.mutate("@email/lib:finish", { emailId: plain.id, outcome: "sent", messageId: "mid-7" });
    h.advance(DAY);
    await h.tick();
    expect(holding(h, ["550 ana"])).toEqual([]);
    expect(h.query("@email/lib:events", { id: plain.id })).toMatchObject([{ eventId: "e7", recipient: expect.any(String) }]);
    expect(rows(h, "events")).toBe(2);
    h.advance(30 * DAY);
    await h.tick();
    expect(rows(h, "sensitive")).toBe(0);
  });

  test("such events are kept again once the last sensitive send is 30 days old, however many come", async () => {
    const h = harness();
    fakeTransport();
    send(h);
    for (let day = 0; day < 40; day++) {
      await h.tick();
      h.mutate("@email/lib:applyEvents", { events: [event("bounced", `other-${day}`)] });
      h.advance(DAY - HOUR);
    }
    await h.tick();
    expect(rows(h, "sensitive")).toBe(0);
    expect(rows(h, "events")).toBeGreaterThan(5);
  });

  test("one that came before the send was recorded is stripped when it is", async () => {
    const h = harness();
    fakeTransport();
    const { id } = send(h);
    h.mutate("@email/lib:claim", { emailId: id });
    h.mutate("@email/lib:applyEvents", { events: [bounce()] });
    h.mutate("@email/lib:finish", { emailId: id, outcome: "sent", messageId: "mid-1" });
    expect(h.get(id).status).toBe("bounced");
    expect(suppressed(h)).toHaveLength(1);
    expect(holding(h)).toEqual(["email$suppressions"]);
  });

  test("a complaint after the email's row is gone still suppresses, and is not stored", async () => {
    const h = harness();
    fakeTransport();
    send(h, { project: "p" });
    await h.tick();
    h.advance(DAY);
    await h.tick();
    expect(rows(h, "emails")).toBe(0);
    expect(h.mutate("@email/lib:applyEvents", { events: [event("complained", "mid-1", { raw: { recipient: "ana@user.test" } })] })).toEqual([{ forgotten: true }]);
    expect(h.query("@email/lib:suppressions", { project: "p" }).page).toMatchObject([{ email: "ana@user.test", reason: "complaint" }]);
    expect(rows(h, "events")).toBe(0);
  });
});

test("the options are checked", () => {
  const h = harness();
  for (const sensitive of [{ deliverWithinMs: 999 }, { deliverWithinMs: 8 * DAY }, { keepMs: -1 }, { keepMs: 1.5 }, { keepMs: 366 * DAY }]) expect(() => send(h, { sensitive })).toThrow(/a whole number of ms/);
  expect(() => send(h, { threadId: "t" })).toThrow(/not for an email of a thread/);
  // Any other send is stored as it was.
  expect(h.get(send(h, { sensitive: undefined }).id)).toMatchObject({ to: [{ email: "ana@user.test" }], subject: "Your code" });
  expect(rows(h, "sensitive")).toBe(0);
});
