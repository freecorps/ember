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
    // Only the envelope's JSON goes: the diagnostic text around it stays.
    expect(e.message).toBe("failed to save [e2ee]");
    expect(e.request.url).toBe("https://app.acme.test/s/g_1#k=[Filtered]");
    expect(e.breadcrumbs.values[0].data.to).toBe("/share#k=[Filtered]");
    expect(e.exception.values[0].value).toBe("save failed");
  });

  it("an event with nothing to scrub is the same object", () => {
    const ev = { message: "plain", extra: { a: 1 } };
    expect(scrubE2ee(ev)).toBe(ev);
  });

  // Security review of PR 8 (S5) and the review threads: the forms the first scrubber missed.
  it("blind indexes inside strings (JSON, logfmt, bare values), any case", () => {
    const e = scrubE2ee({
      message: `save failed: ${JSON.stringify({ title: "x", _bi_email: "q83hf0a1b2c3" })}`,
      logfmt: "lookup _bi_email=q83hf0a1b2c3 failed",
      yaml: "_BI_Phone: 99887766 seen",
      extra: { bi: "_bi_email=abc123" },
      nested: JSON.stringify(JSON.stringify({ _bi_cpf: "zz11zz" })),
    });
    const out = JSON.stringify(e);
    for (const s of ["q83hf0a1b2c3", "abc123", "99887766", "zz11zz"]) expect(out.includes(s), s).toBe(false);
    expect(e.logfmt).toBe("lookup _bi_email=[Filtered] failed");
    expect(e.message).toBe('save failed: {"title":"x","_bi_email":"[Filtered]"}');
  });

  it("link keys percent-encoded, after another fragment parameter, and in property names", () => {
    const e = scrubE2ee({
      breadcrumbs: [{ data: { url: "https://app/login?next=https%3A%2F%2Fapp%2Fs%2F1%23k%3DSECRETKEY123" } }],
      request: { url: "https://app/s/1#x=1&k=SECRETKEY456" },
      encodedAmp: "https://app/login?next=%2Fs%2F1%23x%3D1%26k%3DSECRETKEY789",
      extra: { hash: "#k=SECRETKEYabc", byUrl: { "https://app.test/share/g1#k=SECRET_keyXYZ": true } },
      fine: "https://app/page#section-k=not-a-key-but-ok",
    });
    const out = JSON.stringify(e);
    for (const s of ["SECRETKEY123", "SECRETKEY456", "SECRETKEY789", "SECRETKEYabc", "SECRET_keyXYZ"]) expect(out.includes(s), s).toBe(false);
    expect(e.request.url).toBe("https://app/s/1#x=1&k=[Filtered]");
    expect(Object.keys(e.extra.byUrl)).toEqual(["https://app.test/share/g1#k=[Filtered]"]);
    expect(e.fine).toBe("https://app/page#section-k=not-a-key-but-ok");
  });

  it("envelopes as strings, under any key case, with a non-numeric marker; a cut-short one fails closed", () => {
    const e = scrubE2ee({
      s: '{"__e2ee": 1, "ct": "abc"}',
      ctx: { doc: { _E2EE: { ct: "deadbeef" } } },
      sealed: { __e2ee: "1", ct: "x" },
      around: 'before {"a":{"__e2ee":1,"ct":"CUTHERE"}} after {"plain":true}',
      cut: 'oops {"__e2ee":1,"ct":"TRUNCATEDCT',
    });
    expect(e).toEqual({ s: "[e2ee]", ctx: { doc: { _E2EE: "[e2ee]" } }, sealed: "[e2ee]", around: 'before [e2ee] after {"plain":true}', cut: "[e2ee]" });
    expect(scrubE2ee('{"__e2ee":1,"ct":"x"}')).toBe("[e2ee]");
  });

  it("a subtree deeper than the walk is truncated, never passed through", () => {
    let deep: Record<string, unknown> = { _bi_x: "LEAKDEEP" };
    for (let i = 0; i < 80; i++) deep = { d: deep };
    const out = JSON.stringify(scrubE2ee({ deep }));
    expect(out).not.toContain("LEAKDEEP");
    expect(out).toContain("[Truncated]");
  });

  // Second review round: escaped markers in serialized strings, and linear time on hostile 1 MiB events (ReDoS).
  it("an envelope serialized twice (escaped marker) is redacted, not passed through", () => {
    const e = scrubE2ee({ message: JSON.stringify({ payload: JSON.stringify({ __e2ee: 1, ct: "CIPHERTEXTX" }) }), deeper: JSON.stringify(JSON.stringify(JSON.stringify({ __e2ee: 1, ct: "CIPHERTEXTY" }))) });
    const out = JSON.stringify(e);
    expect(out).not.toContain("CIPHERTEXTX");
    expect(out).not.toContain("CIPHERTEXTY");
  });

  it("stays linear on hostile input: fragments without a key, blind-index runs, nested objects, backslash runs", () => {
    const MiB = 1024 * 1024;
    const hostile = [
      "#".repeat(MiB),
      "%23a".repeat(MiB / 4),
      "_bi_".repeat(MiB / 4),
      "{".repeat(MiB / 2) + "}".repeat(MiB / 2) + '"__e2ee":',
      "\\".repeat(MiB / 2) + "__e2ee",
      `#k${"=".repeat(MiB)}`,
      `_bi_x${" ".repeat(MiB)}`,
      `_bi_x=${" ".repeat(MiB)}`,
      `"__e2ee${"\\".repeat(MiB / 2)}`,
      `"__e2ee"${" ".repeat(MiB)}`,
    ];
    for (const h of hostile) {
      const t = performance.now();
      scrubE2ee({ message: h, extra: { [h.slice(0, 1000)]: h } });
      // Generous for a loaded CI runner: the quadratic version took minutes on these inputs.
      expect(performance.now() - t, h.slice(0, 12)).toBeLessThan(5000);
    }
  });

  it("blind indexes and envelopes with any whitespace (tabs, long runs) before or after the separator", () => {
    const e = scrubE2ee({ a: "_bi_email:\tEQHASH1", b: `_bi_email${" ".repeat(20)}=${" ".repeat(20)}EQHASH2`, c: `{"__e2ee"${" ".repeat(20)}:1,"ct":"CIPHERTEXTZ"}`, d: `{"__e2ee"\t\n:1,"ct":"CIPHERTEXTW"}` });
    const out = JSON.stringify(e);
    for (const x of ["EQHASH1", "EQHASH2", "CIPHERTEXTZ", "CIPHERTEXTW"]) expect(out.includes(x), x).toBe(false);
  });

  // Second fix round (re-check of PR 8, sentry nits): notations the scrubber missed, from the reviewer's fuzz probe.
  const SECRET = "SECRETKEYabc123";
  const missed: Record<string, string> = {
    doublePercent: `https://a/?r=https%253A%252F%252Fb%252F%2523k%253D${SECRET}`,
    htmlEntityHash: `<a href="https://a/&#35;k=${SECRET}">`,
    htmlEntityAmp: `https://a/#x=1&amp;k=${SECRET}`,
    unicodeEscape: `{"u":"https://a/\\u0023k=${SECRET}"}`,
    semicolon: `https://a/#x=1;k=${SECRET}`,
    spaceAfterHash: `link # k=${SECRET}`,
    biSingleQuotes: `{'_bi_email': '${SECRET}'}`,
    biLongName: `_bi_${"a".repeat(65)}=${SECRET}`,
    biPercent: `?%5Fbi_email=${SECRET}`,
    biUrlEncodedJson: `?q=%7B%22_bi_email%22%3A%22${SECRET}%22%7D`,
    biUnicodeEscape: `{"\\u005fbi_email":"${SECRET}"}`,
    biArrow: `_bi_email => ${SECRET}`,
    envelopeInspect: `{ __e2ee: 1, ct: '${SECRET}' }`,
    envelopePython: `{'__e2ee': 1, 'ct': '${SECRET}'}`,
  };
  for (const [name, text] of Object.entries(missed)) {
    it(`filters ${name} in values and property names`, () => {
      const out = JSON.stringify(scrubE2ee({ message: text, extra: { [text]: 1 } }));
      expect(out).not.toContain(SECRET);
    });
  }

  // Third fix round (re-check S2, CodeRabbit r4733696668): markers that exist only in encoded form used to skip the
  // gate (it ran on the string before decoding), so the decoded scrub never ran.
  const encodedOnly: Record<string, string> = {
    biPercentBoth: `_bi%5Femail%3D${SECRET}`,
    biPercentAll: `%5Fbi%5Femail%3D${SECRET}`,
    biLowbar: `_bi&lowbar;email=${SECRET}`,
    biDecimalEntity: `_bi&#95;email=${SECRET}`,
    biHexEntity: `_bi&#x5f;email: ${SECRET}`,
    biUnicodeColon: `_bi\\u005femail: ${SECRET}`,
    biHexEscape: `_bi\\x5femail: ${SECRET}`,
    biPlainColon: `_bi_email: ${SECRET}`,
    envelopeAllPercent: [...`{"__e2ee":1,"ct":"${SECRET}"}`].map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, "0").toUpperCase()}`).join(""),
    envelopeHtmlEntities: `{&quot;__e&#50;ee&quot;:1,&quot;ct&quot;:&quot;${SECRET}&quot;}`,
    linkKeyEntity: `https://a/#&#107;=${SECRET}`,
    linkKeyAllPercent: `https://a/%23%6B%3D${SECRET}`,
    linkKeyOneEncoded: `https://a/#%6B=${SECRET}`,
    linkKeyTriplePercent: `https://a/%252523k%25253D${SECRET}`,
  };
  /** What a reader of the stored event can decode (a secret that is itself encoded counts as leaked). */
  const readable = (s: string) => {
    let x = s;
    for (let i = 0; i < 4; i++) x = x.replace(/%([0-9a-f]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16))).replace(/&#(\d+);/g, (_m, d: string) => String.fromCharCode(Number(d))).replace(/&quot;/g, '"').replace(/\\(?:u00|x)([0-9a-f]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)));
    return x;
  };
  for (const [name, text] of Object.entries(encodedOnly)) {
    it(`filters ${name}, a marker that shows only once decoded (S2), in values, names and alone`, () => {
      for (const event of [{ message: text }, { extra: { [text]: 1 } }, { a: { b: [text] } }]) {
        expect(readable(JSON.stringify(event)), "the probe holds the secret").toContain(SECRET);
        const out = readable(JSON.stringify(scrubE2ee(event)));
        expect(out, JSON.stringify(event)).not.toContain(SECRET);
      }
    });
  }

  it("a clean event with escapes is still returned as the same object (no walk, no copy)", () => {
    const clean = { message: "caf%C3%A9 &amp; 100%25 \\n C:\\x", extra: { url: "https://a/?q=%7B%7D#top" } };
    expect(scrubE2ee(clean)).toBe(clean);
  });

  it("a string that only leaks once decoded comes back decoded and filtered; a clean one is left as it is", () => {
    expect(scrubE2ee({ m: `go https%3A%2F%2Fb%2F%2523k%253D${SECRET} now` }).m).toBe("go https://b/#k=[Filtered] now");
    expect(scrubE2ee({ m: "caf%C3%A9 &amp; 100%25 #k" }).m).toBe("caf%C3%A9 &amp; 100%25 #k");
    // Non-ASCII escapes stay encoded (no mojibake in the decoded text).
    expect(scrubE2ee({ m: `caf%C3%A9 %23k%3D${SECRET}` }).m).toBe("caf%C3%A9 %23k=[Filtered]");
  });

  it("stays linear on hostile input for the decoded notations", () => {
    const MiB = 1024 * 1024;
    const hostile = [
      "%2523k%253D".repeat(MiB / 11),
      "&#35;k=".repeat(MiB / 7),
      "&amp;".repeat(MiB / 5) + "#k=",
      "\\u0023k=".repeat(MiB / 9),
      `_bi_${"a".repeat(MiB)}`,
      "a_bi_".repeat(MiB / 5),
      "_bi_x_bi_x".repeat(MiB / 10),
      "{ __e2ee: '".repeat(MiB / 11),
      "{'".repeat(MiB / 2) + "__e2ee:",
      "%5Fbi_".repeat(MiB / 6),
      // Re-check S2: the decoded gate on hostile encoded input.
      "%5Fbi%5F".repeat(MiB / 8),
      "&#107;&#61;%23".repeat(MiB / 14),
      "%252523k%25253D".repeat(MiB / 15),
      "\\\\u005f".repeat(MiB / 8),
      "&lowbar;".repeat(MiB / 8) + "bi&lowbar;x=",
    ];
    for (const h of hostile) {
      // The best of two runs: about 80 ms each on a laptop, linear in the size; a quadratic one takes minutes. One run
      // alone can be stretched by a loaded machine (every workspace's suite at once), two rarely both are.
      const times = [0, 1].map(() => {
        const t = performance.now();
        scrubE2ee({ message: h, extra: { [h.slice(0, 1000)]: h } });
        return performance.now() - t;
      });
      expect(Math.min(...times), h.slice(0, 12)).toBeLessThan(5000);
    }
    // The per-input bound above is the linearity check; the test as a whole gets room for a machine running every
    // workspace's suite at once (`bun run check`: ~17× slower here than alone, where it takes ~3 s).
  }, 60_000);

  it("a key is classified by its decoded name too: an escaped _bi_ or _e2ee key never lets its value through (CodeRabbit r4733881543)", () => {
    const out = scrubE2ee({
      extra: {
        doc: { "_bi%5Femail": "EQHASH01", "%5Fbi_cpf": "EQHASH02", "\\u005fbi_x": "EQHASH03", "_BI%5FUpper": "EQHASH04", "&#95;bi_y": "EQHASH05" },
        enc: { "%5Fe2ee": { not: "an envelope", body: "SEALEDBODY1" }, "\\u005f\\u005fe2ee": 1, other: "kept" },
        inner: { "%5F%5Fe2ee": 1, ct: "SEALEDBODY2" },
      },
    }) as { extra: Record<string, Record<string, unknown> | string> };
    const json = JSON.stringify(out);
    for (const s of ["EQHASH0", "SEALEDBODY"]) expect(json.includes(s), s).toBe(false);
    expect(out.extra.doc).toEqual({ "_bi%5Femail": "[Filtered]", "%5Fbi_cpf": "[Filtered]", "\\u005fbi_x": "[Filtered]", "_BI%5FUpper": "[Filtered]", "&#95;bi_y": "[Filtered]" });
    // A decoded `__e2ee` key marks an envelope: the whole object goes.
    expect(out.extra.enc).toBe("[e2ee]");
    expect(out.extra.inner).toBe("[e2ee]");
  });

  it("an encoded _e2ee key that is the object's only marker still redacts its value (CodeRabbit r4733963460)", () => {
    // No `__e2ee` key and no other marker next to it: only the decoded name (`_e2ee`, a covered document's field)
    // says what the value is.
    expect(scrubE2ee({ extra: { "%5Fe2ee": { body: "SECRET" } } })).toEqual({ extra: { "%5Fe2ee": "[e2ee]" } });
  });

  it("routable tokens (ctx.tokens): in URLs, text and names, encoded or cut short; a name that only looks like one stays", () => {
    // The shape of a real one: 70 bytes at least, as base64url.
    const token = `et1_${"AbC-_9".repeat(16).slice(0, 94)}`;
    const event = {
      request: { url: `https://app.test/join?token=${token}&lang=pt`, query_string: [["token", token]], headers: { referer: `https://app.test/s/${token}` } },
      message: `GET /join?next=${encodeURIComponent(`/s?t=${token}`)} failed`,
      extra: { json: JSON.stringify(JSON.stringify({ token })), cut: `url: https://app.test/s/${token.slice(0, 80)}`, underscore: `t=${token.replace("et1_", "et1%5F")}`, [token]: 1 },
      transaction: "/s/:token",
    };
    const out = scrubE2ee(event);
    expect(JSON.stringify(out)).not.toContain(token.slice(4, 20));
    expect(out.request.url).toBe("https://app.test/join?token=et1_[Filtered]&lang=pt");
    expect(out.request.query_string).toEqual([["token", "et1_[Filtered]"]]);
    expect(out.message).toContain("et1_[Filtered]");
    expect(out.transaction).toBe("/s/:token");
    expect(scrubE2ee({ message: `${token} replaced ${token.toLowerCase()}` })).toEqual({ message: "et1_[Filtered] replaced et1_[Filtered]" });
    const plain = { message: "asset1_url is missing; see et1_short and planet1_name" };
    expect(scrubE2ee(plain)).toEqual(plain);
  });
});
