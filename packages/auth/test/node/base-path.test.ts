/**
 * #293: Ember resolves the auth base path as Better Auth does, `options.basePath || "/api/auth"` (an empty string is the
 * default), at every place it derives it: the Worker's routing (`isAuthPath` over the static settings), the options it
 * hands Better Auth, the rate limiter's router table, the Turnstile gate. Checked against Better Auth's own context.
 */
import { betterAuth } from "better-auth";
import { describe, expect, it } from "vitest";
import { defineAuth } from "../../src/index.ts";
import { resolveAuthOptions } from "../../src/options.ts";
import { routerBasePath } from "../../src/routes.ts";
import { isAuthPath, staticSettingsOfResolved } from "../../src/settings.ts";
import { normalizeEndpointPath } from "../../src/turnstile.ts";
import { authBasePath, DEFAULT_BASE_PATH } from "../../src/types.ts";

const CASES = [undefined, "", "/auth", "/api/v1/auth"];

describe("the auth base path (#293)", () => {
  it("is Better Auth's: `basePath || \"/api/auth\"`", async () => {
    for (const basePath of CASES) {
      const auth = betterAuth({ secret: "a-test-secret-of-at-least-32-characters!", ...(basePath === undefined ? {} : { basePath }), logger: { disabled: true } });
      const ctx = await auth.$context;
      expect([basePath, authBasePath(basePath)]).toEqual([basePath, ctx.options.basePath]);
    }
    expect(authBasePath("")).toBe(DEFAULT_BASE_PATH);
  });

  it("an empty basePath routes only the default auth paths to the Auth DO; the default and a custom one unchanged", () => {
    const routed = (basePath: string | undefined, path: string) => isAuthPath(path, staticSettingsOfResolved(basePath === undefined ? {} : { basePath }));
    const paths = ["/api/auth", "/api/auth/sign-in/email", "/api/authx", "/", "/other", "/sign-in/email", "/auth/sign-in/email"];
    expect(paths.filter((p) => routed("", p))).toEqual(["/api/auth", "/api/auth/sign-in/email"]);
    expect(paths.filter((p) => routed(undefined, p))).toEqual(["/api/auth", "/api/auth/sign-in/email"]);
    expect(paths.filter((p) => routed("/auth", p))).toEqual(["/auth/sign-in/email"]);
  });

  it("the options handed to Better Auth and the rate limiter's router agree", () => {
    for (const basePath of CASES) {
      const o = resolveAuthOptions(defineAuth(basePath === undefined ? {} : { basePath }), { project: "p" });
      expect(o.basePath).toBe(basePath || "/api/auth");
      expect(routerBasePath(undefined, basePath)).toBe(basePath || "/api/auth");
    }
  });

  it("the Turnstile gate's path is relative to the resolved base path", () => {
    expect(normalizeEndpointPath("/api/auth/sign-up/email", authBasePath(""))).toBe("/sign-up/email");
    expect(normalizeEndpointPath("/auth/sign-up/email", authBasePath("/auth"))).toBe("/sign-up/email");
  });
});
