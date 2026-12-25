// A redirect is no answer of the Cloudflare API's (#749): the REST transport and the domain onboarding ask with
// `redirect: "manual"`, and say it in their error.
import { afterEach, describe, expect, it, vi } from "vitest";
import { CfError, findZone, resolveAccountId } from "../src/cloudflare/index.ts";
import { restTransport, setEmailTransport, TransportError } from "../src/index.ts";
import { harness } from "./harness.ts";

const API = "https://api.cloudflare.com/client/v4";
const msg = { from: { email: "a@x.io" }, to: [{ email: "b@y.io" }], subject: "s", text: "t" };
const SAYS = "HTTP 307: a redirect to https://elsewhere.test, not an answer of the Cloudflare API";
const FOLLOWED = "a redirect, not an answer of the Cloudflare API";
const ok = (result: unknown) => Response.json({ success: true, errors: [], result });

/** A `fetch` that answers a 307 whose body would do as a success; `followed`: it went there, and gives that answer. */
function redirecting(followed?: Response) {
  const asked: Array<{ url: string; redirect: unknown }> = [];
  const f = (async (url: string, init?: RequestInit) => {
    asked.push({ url, redirect: init?.redirect });
    if (followed) return Object.defineProperty(followed.clone(), "redirected", { value: true });
    return Response.json({ success: true, errors: [], result: { message_id: "m", id: "a" } }, { status: 307, headers: { location: "https://elsewhere.test/x?token=1" } });
  }) as typeof fetch;
  return { f, asked };
}

describe("the REST transport", () => {
  afterEach(() => setEmailTransport(null));

  it("fails, to be tried again: nothing was sent", async () => {
    const { f, asked } = redirecting();
    const e = await restTransport({ accountId: "acc", apiToken: "tok", fetch: f }).send(msg).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TransportError);
    expect(e).toMatchObject({ message: `Email Sending: ${SAYS}`, code: "E_REDIRECTED", permanent: false });
    expect(asked).toEqual([{ url: `${API}/accounts/acc/email/sending/send`, redirect: "manual" }]);
  });

  it("fails for good when a custom fetch followed it: the email may have gone out", async () => {
    const { f } = redirecting(ok({ message_id: "m" }));
    await expect(restTransport({ accountId: "acc", apiToken: "tok", fetch: f }).send(msg)).rejects.toMatchObject({ message: `Email Sending: ${FOLLOWED}`, code: "E_REDIRECTED", permanent: true });
  });

  it("nor again when only the address that answered tells: a platform's fetch that knows no `redirect`", async () => {
    vi.stubGlobal("fetch", async () => Object.defineProperty(ok({ message_id: "m" }), "url", { value: "https://elsewhere.test/x" }));
    try {
      await expect(restTransport({ accountId: "acc", apiToken: "tok" }).send(msg)).rejects.toMatchObject({ message: `Email Sending: ${FOLLOWED}`, permanent: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("nor when the address that it was followed to refused: that says nothing of what it did", async () => {
    const { f } = redirecting(Response.json({ success: false }, { status: 502 }));
    await expect(restTransport({ accountId: "acc", apiToken: "tok", fetch: f }).send(msg)).rejects.toMatchObject({ message: `Email Sending: ${FOLLOWED}`, permanent: true });
    vi.stubGlobal("fetch", async () => Object.defineProperty(new Response("", { status: 502 }), "url", { value: "https://elsewhere.test/x" }));
    try {
      await expect(restTransport({ accountId: "acc", apiToken: "tok" }).send(msg)).rejects.toMatchObject({ message: `Email Sending: ${FOLLOWED}`, permanent: true });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("a custom fetch may have an address of its own", async () => {
    const proxy = (async () => Object.defineProperty(ok({ message_id: "m" }), "url", { value: "https://proxy.test/x" })) as unknown as typeof fetch;
    await expect(restTransport({ accountId: "acc", apiToken: "tok", fetch: proxy }).send(msg)).resolves.toMatchObject({ messageId: "m" });
  });

  it("in the component: queued again with backoff, sent once the address answers; followed, failed with no second try", async () => {
    const h = harness();
    let { f, asked } = redirecting();
    let inner = f;
    setEmailTransport(() => restTransport({ accountId: "acc", apiToken: "tok", fetch: ((u: string, i?: RequestInit) => inner(u, i)) as typeof fetch }));
    const a = h.mutate("app:signup", { email: "ana@user.test" });
    await h.tick();
    expect(h.get(a.id)).toMatchObject({ status: "queued", attempts: 1, error: { code: "E_REDIRECTED", message: `Email Sending: ${SAYS}` } });
    expect(asked).toHaveLength(1);
    inner = (async () => ok({ message_id: "mid" })) as typeof fetch;
    h.advance(30_000);
    await h.tick();
    expect(h.get(a.id)).toMatchObject({ status: "sent", messageId: "mid", attempts: 2 });

    ({ f, asked } = redirecting(ok({ message_id: "m" })));
    inner = f;
    const b = h.mutate("app:signup", { email: "bia@user.test" });
    await h.tick();
    h.advance(3_600_000);
    await h.tick();
    expect(h.get(b.id)).toMatchObject({ status: "failed", error: { code: "E_REDIRECTED" } });
    expect(asked).toHaveLength(1);
  });
});

describe("the domain onboarding", () => {
  it("a call fails with the redirect's status", async () => {
    const { f, asked } = redirecting();
    const e = await findZone({ accountId: "9f2", apiToken: "t", fetch: f }, "acme.test").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CfError);
    expect(e).toMatchObject({ status: 307, codes: [], message: `GET /zones?name=acme.test&account.id=<account>: ${SAYS}` });
    expect(asked.map((a) => a.redirect)).toEqual(["manual"]);
  });

  it("another address's 404 does not say that a thing of ours is gone", async () => {
    const { f } = redirecting(Response.json({ success: false, errors: [] }, { status: 404 }));
    const e = await findZone({ accountId: "9f2", apiToken: "t", fetch: f }, "acme.test").catch((x: unknown) => x);
    expect(e).toMatchObject({ status: 0, message: expect.stringContaining(FOLLOWED) });
  });

  it("the token's account is not read from it", async () => {
    const { f, asked } = redirecting();
    await expect(resolveAccountId("t", { fetch: f })).rejects.toThrow(`could not list Cloudflare accounts (${SAYS}): set CLOUDFLARE_ACCOUNT_ID`);
    expect(asked).toEqual([{ url: `${API}/accounts`, redirect: "manual" }]);
    await expect(resolveAccountId("t", { fetch: redirecting(ok([{ id: "other" }])).f })).rejects.toThrow(FOLLOWED);
  });
});
