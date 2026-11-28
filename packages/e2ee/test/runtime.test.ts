/** Which runtime ran this suite (each config provides its name), so a workerd run cannot silently be a Node one. */
import { describe, expect, inject, it } from "vitest";
import { getCryptoProvider } from "../src/crypto/index.ts";

declare module "vitest" {
  export interface ProvidedContext {
    runtime: "node" | "workerd";
  }
}

describe("runtime", () => {
  it("is the one the config says, with WebCrypto as the default provider", () => {
    const runtime = inject("runtime");
    const ua = typeof navigator === "undefined" ? "" : navigator.userAgent;
    if (runtime === "workerd") expect(ua).toBe("Cloudflare-Workers");
    else expect(ua).not.toBe("Cloudflare-Workers");
    expect(getCryptoProvider().name).toBe("webcrypto");
  });
});
