/**
 * Better Auth's rate limiter as `resolveAuthOptions` configures it (#285): on by default in a deployed app, off under
 * `ember dev` (`local`), the app's explicit `rateLimit.enabled` winning either way; stored in the Auth DO's SQLite;
 * keyed on Cloudflare's `cf-connecting-ip` unless the app names its own headers. test/rate-limit.test.ts runs it in
 * a real Auth DO.
 */
import { describe, expect, it } from "vitest";
import { defineAuth } from "../../src/index.ts";
import { RATE_LIMIT_IP_HEADERS, resolveAuthOptions } from "../../src/options.ts";

const deployed = (c: Parameters<typeof defineAuth>[0]) => resolveAuthOptions(defineAuth(c), { project: "p" });
const local = (c: Parameters<typeof defineAuth>[0]) => resolveAuthOptions(defineAuth(c), { project: "p", local: true });

describe("resolveAuthOptions: rateLimit.enabled", () => {
  it("defaults to on in a deployed app (no `local`, or `local: false`), with database storage", () => {
    expect(deployed({}).rateLimit).toEqual({ enabled: true, storage: "database" });
    expect(resolveAuthOptions(defineAuth({}), { project: "p", local: false }).rateLimit).toEqual({ enabled: true, storage: "database" });
  });

  it("defaults to off under ember dev (`local: true`), storage unchanged", () => {
    expect(local({}).rateLimit).toEqual({ enabled: false, storage: "database" });
  });

  it("the app's explicit setting wins both ways", () => {
    expect(deployed({ rateLimit: { enabled: false } }).rateLimit).toEqual({ enabled: false, storage: "database" });
    expect(local({ rateLimit: { enabled: true } }).rateLimit).toEqual({ enabled: true, storage: "database" });
  });

  it("keeps the app's other rateLimit settings and its own storage", () => {
    const rules = { "/sign-in/email": { window: 60, max: 5 } };
    expect(deployed({ rateLimit: { window: 30, max: 50, customRules: rules } }).rateLimit).toEqual({ enabled: true, window: 30, max: 50, customRules: rules, storage: "database" });
    expect(deployed({ rateLimit: { storage: "memory" } }).rateLimit).toEqual({ enabled: true, storage: "memory" });
  });

  it("the function form (`defineAuth(env => ...)`) gets the same default", () => {
    const factory = defineAuth(() => ({ emailAndPassword: { enabled: true } }));
    expect(resolveAuthOptions(factory.factory({}), { project: "p" }).rateLimit).toEqual({ enabled: true, storage: "database" });
  });
});

describe("resolveAuthOptions: the client IP the limiter keys on", () => {
  it("is cf-connecting-ip by default (Better Auth's own default, x-forwarded-for, is client-chosen)", () => {
    expect(RATE_LIMIT_IP_HEADERS).toEqual(["cf-connecting-ip"]);
    expect(deployed({}).advanced).toEqual({ cookiePrefix: "p", ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } });
    expect(local({}).advanced?.ipAddress).toEqual({ ipAddressHeaders: ["cf-connecting-ip"] });
  });

  it("keeps the app's other ipAddress and advanced settings next to the default header", () => {
    const o = deployed({ advanced: { useSecureCookies: true, ipAddress: { ipv6Subnet: 48, trustedProxies: ["10.0.0.0/8"] } } });
    expect(o.advanced).toEqual({ useSecureCookies: true, cookiePrefix: "p", ipAddress: { ipv6Subnet: 48, trustedProxies: ["10.0.0.0/8"], ipAddressHeaders: ["cf-connecting-ip"] } });
  });

  it("the app's own headers win; an empty list (Better Auth reads it as unset) gets the default", () => {
    expect(deployed({ advanced: { ipAddress: { ipAddressHeaders: ["x-real-ip"] } } }).advanced?.ipAddress).toEqual({ ipAddressHeaders: ["x-real-ip"] });
    expect(deployed({ advanced: { ipAddress: { ipAddressHeaders: [] } } }).advanced?.ipAddress).toEqual({ ipAddressHeaders: ["cf-connecting-ip"] });
  });

  it("disableIpTracking stays the app's choice (Better Auth then attributes no request, so it limits none)", () => {
    expect(deployed({ advanced: { ipAddress: { disableIpTracking: true } } }).advanced?.ipAddress).toEqual({ disableIpTracking: true, ipAddressHeaders: ["cf-connecting-ip"] });
  });
});
