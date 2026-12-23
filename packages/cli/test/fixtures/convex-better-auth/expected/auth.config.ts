// Better Auth's options for this project's Auth Durable Object, from auth.ts (`ember migrate convex`). Ember adds the
// database, the secret, the URL and the JWT.
import { defineAuth } from "@freecorps/ember-auth";
import { ac, roles } from "./betterAuth/permissions";
import { organization } from "@freecorps/ember-auth/plugins";

export default defineAuth((env) => {
  const vars = env as Record<string, string | undefined>;
  const siteUrl = vars.SITE_URL!;
  return {
    trustedOrigins: [siteUrl],
    emailAndPassword: { enabled: true, requireEmailVerification: false },
    socialProviders: {
      github: { clientId: vars.GITHUB_CLIENT_ID as string, clientSecret: vars.GITHUB_CLIENT_SECRET as string },
      ...(vars.GOOGLE_CLIENT_ID && vars.GOOGLE_CLIENT_SECRET
        ? { google: { clientId: vars.GOOGLE_CLIENT_ID, clientSecret: vars.GOOGLE_CLIENT_SECRET } }
        : {}),
    },
    plugins: [
      // Who may do what in an organization: betterAuth/permissions.ts.
      organization({ ac, roles, teams: { enabled: true } }),
    ],
    // Better Auth's organization tables, copied read-only into each organization's shard (`auth:member`, …).
    ember: { replicate: { organization: true } },
  };
});
