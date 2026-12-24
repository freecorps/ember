import { createEmberWorker } from "@freecorps/ember-runtime";
import { defineApp } from "@freecorps/ember-server";
import { functionsV1, schemaV1 } from "../../../runtime/test/app.ts";

export { Shard } from "@freecorps/ember-runtime";

/** While true no token can be checked, as when the Auth object cannot be reached or `ember.claims` throws (#651). */
export const auth = {
  down: false,
  /** Session tokens (`sess:<name>`): whose, and how long (seconds) an answer about one holds (#651). */
  sessions: new Map<string, { subject: string; ttl: number }>(),
  asked: 0,
};

export default createEmberWorker({
  schema: schemaV1,
  functions: functionsV1,
  auth: {
    renews: () => true,
    verify: (token) => {
      auth.asked++;
      if (auth.down) throw new Error("injected: ember.claims failed");
      // JWT-shaped, so the client can tell whose it is (it caches nothing for an opaque token): `x.<payload>.good`.
      const jwt = /^x\.(.+)\.good$/.exec(token);
      if (jwt) {
        const { sub, iat } = JSON.parse(atob(jwt[1]!)) as { sub: string; iat?: number };
        // (`iat`: what a revocation looks at.)
        return { subject: sub, ...(iat !== undefined ? { iat } : {}) };
      }
      const [kind, subject] = token.split(":");
      if (kind === "sess") {
        const s = auth.sessions.get(token);
        return s ? { subject: s.subject, claims: {}, exp: Date.now() / 1000 + s.ttl } : null;
      }
      // `large:<subject>:<n>`: claims that do not fit in a socket's attachment (#541).
      if (kind === "large") return { subject: subject!, claims: { pad: "x".repeat(17_000) } };
      return kind === "good" ? { subject: token.slice(5) } : null;
    },
  },
  groupCommit: { windowMs: 5, maxBatch: 100 },
  // Ephemeral channels (channels.workerd.test.ts): signed-in rooms, and one only alice may join.
  app: defineApp({
    channels: {
      "room:*": { authorize: (identity) => identity !== null },
      vip: { authorize: (identity) => identity?.subject === "alice" },
    },
  }),
});
