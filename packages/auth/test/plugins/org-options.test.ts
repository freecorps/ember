/**
 * #497: at N = 4 the organization plugin is rebuilt over a view of the app's options (`src/overlay.ts`), so an Auth DO
 * starts and behaves as at N = 1 whatever object the app gave. At one Auth DO the options are the app's own.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ORIGIN, password, rnd } from "./helpers.ts";
import { optionsLog, ORG_OPTIONS_SHARDS, orgOptions, orgShapes, sender } from "./org-options.ts";

describe.each([1, ORG_OPTIONS_SHARDS])("N = %i", (N) => {
  it.each(orgShapes)("organization options, %s: the Auth DO starts, an invitation sends one email by the app's sender", async (shape) => {
    const { auth, plugin, options, given } = orgOptions[shape][N === 1 ? "one" : "four"];
    const post = async (path: string, token: string | null, body: unknown) => {
      const res = (await auth.fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }), env as never))!;
      const text = await res.text();
      expect(res.status, `${path}: ${text}`).toBe(200);
      return JSON.parse(text) as { id: string; token: string };
    };
    const { token } = await post("/sign-up/email", null, { email: `org-options-${rnd()}@example.test`, password, name: "Synthetic" });
    const org = await post("/organization/create", token, { name: "Synthetic", slug: `org-options-${rnd()}` });
    // The getters are read per request: the sender and the hook of the second invitation are the second ones.
    for (const name of ["first", "second"]) {
      sender.name = name;
      optionsLog.length = 0;
      const email = `org-options-${rnd()}@example.test`;
      await post("/organization/invite-member", token, { email, role: "member", organizationId: org.id });
      const by = { frozen: "frozen", getter: name, instance: "private" }[shape];
      expect(optionsLog).toEqual([`${by} hook`, `${by} ${email}`]);
    }
    // The app's own objects are as it made them.
    expect(plugin.options === options).toBe(true);
    expect(Object.getOwnPropertyDescriptors(options)).toEqual(given);
  });
});
