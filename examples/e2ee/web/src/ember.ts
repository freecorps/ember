import { EmberClient } from "@freecorps/ember-client";
import { workerScryptRunner } from "@freecorps/ember-e2ee/custody";
import { memoryFtsWorker } from "@freecorps/ember-e2ee/search";
import { createAuth } from "./auth";
import { createE2ee, type PinStore } from "./secure";

// Better Auth lives in the same Worker as the functions (/api/auth); the session token is kept in localStorage. It is
// a session credential, not key material: every E2EE key stays in memory (and is zeroized on lock / sign-out).
export const auth = createAuth({ baseUrl: window.location.origin, storage: window.localStorage });

/** The E2EE plugin: the app reads and writes plaintext, the wire and the server only see envelopes. */
export const e2ee = createE2ee();

export const client = new EmberClient({
  url: window.location.origin,
  defaultShard: "global:main",
  auth: (o) => auth.fetchToken(o),
  plugins: [e2ee.plugin],
});
auth.subscribe(() => client.setAuth((o) => auth.fetchToken(o)));

export const scrypt = workerScryptRunner(() => new Worker(new URL("./scrypt.worker.ts", import.meta.url), { type: "module" }));
export const fts = () => memoryFtsWorker(new Worker(new URL("./search.worker.ts", import.meta.url), { type: "module" }));

/** Pins (heads and key ids: public data) survive reloads, so a server that rolls a chain back is caught. */
export const pins: PinStore = {
  get: (k) => {
    try {
      const v = localStorage.getItem(`ember.pin.${k}`);
      return v ? (JSON.parse(v, (_k, x) => (x && typeof x === "object" && "$b" in x ? Uint8Array.from(atob(x.$b), (c) => c.charCodeAt(0)) : x)) as never) : undefined;
    } catch {
      return undefined;
    }
  },
  set: (k, pin) => {
    try {
      localStorage.setItem(`ember.pin.${k}`, JSON.stringify(pin, (_k, x) => (x instanceof Uint8Array ? { $b: btoa(String.fromCharCode(...x)) } : x)));
    } catch {
      /* private mode: pins live for this session only */
    }
  },
};
