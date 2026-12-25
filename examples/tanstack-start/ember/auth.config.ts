import { defineAuth } from "@freecorps/ember-auth";

export default defineAuth((env) => ({
  emailAndPassword: { enabled: true },
  // Visitors only ever talk to the web app, whose /api/auth/* sends their calls on: its address is the origin that
  // Better Auth has to know. Deployed, set it as `auth.url` in ember.json too (README, "Deploy").
  trustedOrigins: [typeof env.WEB_URL === "string" ? env.WEB_URL : "http://localhost:3000"],
  // Which shard a caller's functions run in (schema.ts).
  ember: { claims: ({ user }) => ({ user: user.id }) },
}));
