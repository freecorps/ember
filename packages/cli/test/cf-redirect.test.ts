// The CLI's Cloudflare API client and a redirect (#749): the API token goes to the API's address and nowhere else.
import { describe, expect, it } from "vitest";
import { CF_API, CfClient, CloudflareApiError } from "../src/deploy/cf.ts";

function client(answer: () => Response) {
  const asked: Array<{ url: string; redirect: unknown }> = [];
  const f = (async (url: string, init?: RequestInit) => (asked.push({ url, redirect: init?.redirect }), answer())) as typeof fetch;
  return { asked, cf: new CfClient({ accountId: "acc", token: "t", fetch: f, sleep: async () => {} }) };
}

describe("CfClient and a redirect", () => {
  it("is a failed call that says so, asked once", async () => {
    const { asked, cf } = client(() => Response.json({ success: true, result: [{ id: "x" }] }, { status: 307, headers: { location: "https://elsewhere.test/a?token=1" } }));
    const message = "HTTP 307: a redirect to https://elsewhere.test, not an answer of the Cloudflare API";
    expect(await cf.request("GET", "/queues")).toMatchObject({ status: 307, success: false, errors: [{ code: 0, message }] });
    expect(asked).toEqual([{ url: `${CF_API}/accounts/acc/queues`, redirect: "manual" }]);
    const e = await cf.call("GET", "/queues").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(CloudflareApiError);
    expect((e as Error).message).toContain(message);
    // It was not done by anybody.
    expect(e).not.toMatchObject({ earlierUnknown: true });
  });

  it("after a try that may have been done, it says so", async () => {
    let n = 0;
    const { asked, cf } = client(() => (n++ ? new Response(null, { status: 307 }) : new Response("bad gateway", { status: 502 })));
    expect(await cf.request("POST", "/queues", {})).toMatchObject({ status: 307, success: false, earlierUnknown: true });
    expect(asked).toHaveLength(2);
  });

  it.each([200, 404, 503])("followed by a custom fetch, a %i is another address's: not a result, not \"not there\", not a reason to try again", async (status) => {
    const { asked, cf } = client(() => Object.defineProperty(Response.json({ success: true, result: 1 }, { status }), "redirected", { value: true }));
    expect(await cf.request("GET", "/queues")).toMatchObject({ status: 0, success: false, earlierUnknown: true, errors: [{ message: "a redirect, not an answer of the Cloudflare API" }] });
    expect(asked).toHaveLength(1);
  });
});
