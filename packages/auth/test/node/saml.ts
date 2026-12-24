/** SAML against the in-process Auth shards: a browser and a provider with its fake IdP (`shard-router-sso.test.ts`, `one-member.test.ts`). */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IDP } from "../plugins/fakes.ts";
import { ORIGIN, type Cluster } from "./directory-harness.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const SAML_CERT = readFileSync(join(HERE, "../plugins/fixtures/saml-idp.crt"), "utf8");
const SAML_KEY = readFileSync(join(HERE, "../plugins/fixtures/saml-idp.key"), "utf8");
const SAML_IDP = `${IDP}/saml`;
const SAML_ENTRY = `${IDP}/saml/sso`;

/** A browser against one shard: its cookies, and its requests through the shard's handler (`Auth.handle`). */
export class Browser {
  jar = new Map<string, string>();
  constructor(
    readonly c: Cluster,
    readonly shard: number,
  ) {}
  async req(path: string, o: { body?: unknown; form?: Record<string, string> } = {}) {
    const headers = new Headers({ origin: ORIGIN });
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "));
    let body: BodyInit | undefined;
    if (o.form) {
      headers.set("content-type", "application/x-www-form-urlencoded");
      body = new URLSearchParams(o.form).toString();
    } else if (o.body !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(o.body);
    }
    const res = await this.c.handle(this.shard, new Request(new URL(path, ORIGIN), { method: body === undefined ? "GET" : "POST", headers, ...(body === undefined ? {} : { body }), redirect: "manual" }));
    for (const s of res.headers.getSetCookie()) {
      const [pair] = s.split(";");
      const at = pair!.indexOf("=");
      const v = pair!.slice(at + 1);
      if (v) this.jar.set(pair!.slice(0, at), v);
      else this.jar.delete(pair!.slice(0, at));
    }
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: res.status, headers: res.headers, text, json };
  }
}

/** A `defaultSSO` SAML provider (bound to `organizationId` when given) and the fake IdP that signs its responses. */
export async function samlParties(providers: Array<Record<string, unknown>>, providerId: string, organizationId?: string) {
  const mod = await import("samlify");
  const samlify = (mod as unknown as { default?: typeof mod }).default ?? mod;
  const acs = `${ORIGIN}/api/auth/sso/saml2/sp/acs/${providerId}`;
  const spEntity = `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${providerId}`;
  providers.push({
    providerId,
    domain: "corp.test",
    ...(organizationId ? { organizationId } : {}),
    samlConfig: { issuer: spEntity, entryPoint: SAML_ENTRY, cert: SAML_CERT, callbackUrl: "/home", idpMetadata: { entityID: SAML_IDP }, spMetadata: {}, wantAssertionsSigned: true },
  });
  const sp = samlify.ServiceProvider({ entityID: spEntity, assertionConsumerService: [{ Binding: samlify.Constants.namespace.binding.post, Location: acs }], wantAssertionsSigned: true });
  const idp = samlify.IdentityProvider({ entityID: SAML_IDP, privateKey: SAML_KEY, signingCert: SAML_CERT, singleSignOnService: [{ Binding: samlify.Constants.namespace.binding.redirect, Location: SAML_ENTRY }] });
  return { sp, idp, acs: new URL(acs).pathname };
}
