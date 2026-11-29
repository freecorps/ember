// The test IdP of the Key Transparency workerd suite: a fixed key, shared by the Worker (the component's and the
// witness's `idpKeys`) and the test (which issues assertions with it). Test-only.
import { generateSigningKeyPair } from "../../src/crypto/index.ts";

export const KT_ISSUER = "https://auth.e2ee-it.test";
export const KT_IDP = generateSigningKeyPair("classic", new Uint8Array(32).fill(42));
export const KT_IDP_KEYS = { [KT_ISSUER]: { suite: KT_IDP.suite, publicKey: KT_IDP.publicKey } };
