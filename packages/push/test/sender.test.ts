// Sender → device E2EE and blind wake-up (PR 8, `@freecorps/ember-push/sender`): the sender's client seals for the
// recipient's device keys; `sendToDevices` forwards each envelope and never the content (the server never had it);
// a device without an envelope gets only the fallback text. A blind wake-up carries no content at all.
import { afterEach, describe, expect, test } from "vitest";
import { clearApnsTokenCache, clearFcmTokenCache, generateRecipient, openPushEnvelope, sendToDevices, toBase64url, type PushTransports } from "../src/index.ts";
import { isWakeUpScope, pushKeyId, sealForDevices, wakeUpMessage, wakeUpScope } from "../src/sender.ts";
import { fakeApns, fakeFcm, hexToken } from "./fakes.ts";
import { apnsKey, serviceAccount } from "./keys.ts";

const TOPIC = "dev.ember.mail";
const fcmToken = (tag: string) => `${tag}:APA91b${"y".repeat(140)}`;
const noSleep = { sleep: async () => {}, retryDelayMs: 1 };

async function world() {
  const k = await apnsKey();
  const sa = await serviceAccount("mail-prod");
  const apns = fakeApns({ publicKey: k.publicKey, teamId: k.teamId, keyId: k.keyId, topic: TOPIC });
  const fcm = fakeFcm({ publicKey: sa.publicKey, clientEmail: sa.json.client_email, projectId: "mail-prod" });
  const expo: unknown[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.host === "exp.host") {
      const body = JSON.parse(String(init?.body));
      expo.push(...body);
      return Response.json({ data: body.map((m: { to: string }) => ({ status: "ok", id: `expo-${m.to}` })) });
    }
    if (url.host.endsWith("apple.com")) return apns.fetch(input, init);
    return fcm.fetch(input, init);
  }) as typeof globalThis.fetch;
  const transports: PushTransports = {
    expo: { fetch },
    apns: { keyId: k.keyId, teamId: k.teamId, key: k.pem, topic: TOPIC, fetch, ...noSleep },
    fcm: { serviceAccount: sa.text, fetch, ...noSleep },
    fallback: { title: "New mail", body: "Open Mail to read it" },
  };
  return { apns, fcm, expo, transports };
}
const device = async () => {
  const r = await generateRecipient();
  return { recipient: r, publicKey: toBase64url(r.publicKey) };
};

afterEach(() => {
  clearApnsTokenCache();
  clearFcmTokenCache();
});

describe("sender → device", () => {
  test("the sender seals per device key; the server forwards envelopes only, the content never crosses it", async () => {
    const w = await world();
    const [iphone, pixel, stranger] = [await device(), await device(), await device()];
    // On the sender's client: only the recipient's public keys (never their tokens).
    const sealedFor = await sealForDevices([iphone.publicKey, pixel.publicKey, iphone.publicKey], { title: "Ana Souza", body: "Proposta revisada", data: { threadId: "t-9" } });
    expect(Object.keys(sealedFor).sort()).toEqual([await pushKeyId(iphone.publicKey), await pushKeyId(pixel.publicKey)].sort());
    // On the server: the message carries no content, only the envelopes (even a title set by mistake is dropped).
    const r = await sendToDevices(
      [
        { token: hexToken("ok", 1), provider: "apns", publicKey: iphone.publicKey },
        { token: fcmToken("pixel"), provider: "fcm", publicKey: pixel.publicKey },
        { token: hexToken("ok", 2), provider: "apns", publicKey: stranger.publicKey }, // a key the sender did not seal for
        { token: "ExponentPushToken[legacy]", provider: "expo" },
      ],
      { sealedFor, title: "leaked by mistake", urgency: "high", collapseId: "t-9" },
      w.transports,
    );
    expect(r.tickets.map((t) => t.status)).toEqual(["ok", "ok", "ok", "ok"]);
    const all = JSON.stringify([w.apns.requests.map((q) => q.body), w.fcm.requests.map((q) => q.body), w.expo]);
    expect(all).not.toMatch(/Ana Souza|Proposta|leaked/); // collapse id stays in clear (routing metadata)
    const a1 = w.apns.requests.find((q) => q.path.endsWith(hexToken("ok", 1)))!.body;
    expect(a1.aps.alert).toEqual({ title: "New mail", body: "Open Mail to read it" });
    expect(await openPushEnvelope(iphone.recipient, a1.ember)).toMatchObject({ title: "Ana Souza", body: "Proposta revisada", data: { threadId: "t-9" } });
    const f = w.fcm.requests.find((q) => q.path.endsWith("messages:send"))!.body.message;
    expect(await openPushEnvelope(pixel.recipient, JSON.parse(f.data.ember))).toMatchObject({ title: "Ana Souza" });
    const a2 = w.apns.requests.find((q) => q.path.endsWith(hexToken("ok", 2)))!.body;
    expect(a2.ember).toBeUndefined();
    expect(a2.aps.alert).toEqual({ title: "New mail", body: "Open Mail to read it" });
    expect(w.expo[0]).toMatchObject({ title: "New mail", body: "Open Mail to read it" });
  });

  test("an envelope that does not parse is not forwarded (fallback only)", async () => {
    const w = await world();
    const iphone = await device();
    const k = await pushKeyId(iphone.publicKey);
    await sendToDevices([{ token: hexToken("ok", 3), provider: "apns", publicKey: iphone.publicKey }], { sealedFor: { [k]: { v: 1, k, enc: "x", ct: "y" } } }, w.transports);
    const b = w.apns.requests[0]!.body;
    expect(b.ember).toBeUndefined();
    expect(b.aps.alert).toEqual({ title: "New mail", body: "Open Mail to read it" });
  });
});

describe("sender → device, only to verified keys (#203)", () => {
  test("verify: a key it refuses (the server's own, a revoked device's) gets no envelope; the device shows the fallback", async () => {
    const mine = await device();
    const swapped = await device();
    // What `pushKeyVerifier(chains)` of @freecorps/ember-e2ee/sigchain gives: only the keys verified chains bind.
    const trusted = new Set([mine.publicKey]);
    const sealedFor = await sealForDevices([mine.publicKey, swapped.publicKey], { body: "secret" }, { verify: (k) => trusted.has(k) });
    expect(Object.keys(sealedFor)).toEqual([await pushKeyId(mine.publicKey)]);
    const opened = await openPushEnvelope(mine.recipient, sealedFor[await pushKeyId(mine.publicKey)]!);
    expect(opened.body).toBe("secret");
    expect(await sealForDevices([swapped.publicKey], { body: "secret" }, { verify: () => false })).toEqual({});
  });
});

describe("blind wake-up", () => {
  test("a background push with only the scope to sync", async () => {
    const w = await world();
    const m = wakeUpMessage({ scope: "mailbox:support", collapseId: "sync" });
    await sendToDevices([{ token: hexToken("ok", 4), provider: "apns" }, { token: fcmToken("p2"), provider: "fcm" }], m, { ...w.transports, encryption: "required" });
    const a = w.apns.requests[0]!.body;
    expect(a.aps).toEqual({ "content-available": 1 });
    expect(wakeUpScope(a.body)).toBe("mailbox:support"); // APNs: the data under `body` (expo-notifications `content.data`)
    const f = w.fcm.requests.find((q) => q.path.endsWith("messages:send"))!.body.message;
    expect(f.notification).toBeUndefined();
    expect(wakeUpScope(JSON.parse(f.data.body))).toBe("mailbox:support"); // FCM: `data.body` = JSON of the data
    expect(wakeUpScope({ ember: { wake: 1 } })).toBeNull();
    expect(wakeUpScope(null)).toBeNull();
  });

  // Review of PR 8 (N1): the scope goes in clear even under `required`; it is a bounded name, never content.
  test("a wake-up scope is at most 256 characters of a plain charset; anything else is not a wake-up", async () => {
    expect(isWakeUpScope("mailbox:support/inbox-1.a@b_c")).toBe(true);
    for (const bad of ["", "x".repeat(257), "Proposta revisada para Ana", "a\nb", "olá", 7, null]) expect(isWakeUpScope(bad), String(bad)).toBe(false);
    expect(() => wakeUpMessage({ scope: "Saldo: R$ 9.300" })).toThrow("scope");
    expect(wakeUpScope({ ember: { wake: 1, scope: "Saldo R$ 9.300" } })).toBeNull();
    // Hand-built "wake-up" with content in its scope: under `required` it is not one, so its data is dropped.
    const w = await world();
    const sneaky = { contentAvailable: true, data: { ember: { wake: 1, scope: "x".repeat(300) } } };
    await sendToDevices([{ token: hexToken("ok", 5), provider: "apns" }], sneaky, { ...w.transports, encryption: "required" });
    expect(JSON.stringify(w.apns.requests[0]!.body)).not.toContain("xxxx");
  });
});
