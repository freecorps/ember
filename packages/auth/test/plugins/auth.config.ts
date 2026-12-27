/**
 * An `ember/auth.config.ts` with the plugins whose flows these tests run end to end: organization, passkey, apiKey,
 * sso (OIDC + SAML), scim, oauthProvider (the project as an OAuth 2.1 / OIDC provider), stripe and expo, plus magic
 * links (the expo deep-link case); and the first-party plugins of `better-auth/plugins`: anonymous, admin,
 * multiSession, genericOAuth, oneTimeToken, customSession, lastLoginMethod, haveIBeenPwned, deviceAuthorization,
 * openAPI, oneTap, siwe, emailOTP and twoFactor. One Better Auth instance holds them all, as one app would. External parties are fakes in
 * this isolate (`fakes.ts`).
 */
import { apiKey } from "@better-auth/api-key";
import { expo } from "@better-auth/expo";
import { oauthProvider } from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";
import { scim } from "@better-auth/scim";
import { sso } from "@better-auth/sso";
import { stripe } from "@better-auth/stripe";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import {
  admin,
  anonymous,
  customSession,
  deviceAuthorization,
  emailOTP,
  genericOAuth,
  haveIBeenPwned,
  lastLoginMethod,
  magicLink,
  multiSession,
  oneTap,
  oneTimeToken,
  openAPI,
  organization,
  siwe,
  twoFactor,
} from "better-auth/plugins";
import Stripe from "stripe";
import { defineAuth } from "../../src/index.ts";
import { IDP, stripeApi, Wallet } from "./fakes.ts";

export const ORIGIN = "http://localhost:8787";
export const APP_SCHEME = "myapp://";
export const SCIM_ORG_SLUG = "scim-org";
export const PRICE_PRO = "price_pro_monthly";

/** Captured magic links (same isolate as the tests). */
export const magicLinks: { email: string; url: string; token: string }[] = [];

/** Captured one-time codes, by address. */
export const otps = new Map<string, string>();

/** genericOAuth: the app's clients at the fake IdP (`worker.ts` registers them there). */
export const GENERIC_OIDC = { providerId: "acme", clientId: "acme-oidc-client", clientSecret: "acme-oidc-secret" };
export const GENERIC_OAUTH2 = { providerId: "acme-oauth2", clientId: "acme-oauth2-client", clientSecret: "acme-oauth2-secret" };
/** deviceAuthorization: the only client id `validateClient` accepts. */
export const DEVICE_CLIENT = "ember-cli";
/** oneTap: the Google client id (the ID token's audience). */
export const GOOGLE_CLIENT_ID = "ember-test.apps.googleusercontent.com";
/** siwe: the dapp's domain (the message's first line). */
export const SIWE_DOMAIN = "localhost:8787";
/** `ember.fetchTimeoutMs` of this app: short, so a hung third party fails within a test (default 10 s). */
export const FETCH_TIMEOUT_MS = 5_000;
/** Better Auth's warnings and errors, as logged (and still printed): what a failed outbound fetch was rejected with. */
export const logged: string[] = [];
/** anonymous: what `onLinkAccount` saw (anonymous user → the account it became). */
export const linkedAccounts: { anonymousUserId: string; newUserId: string }[] = [];

/**
 * Hooks the app wires to Ember (set by the test Worker): ending a session tells the shard's sockets at once
 * (`revokeSockets` by `sid`), and a SCIM-deprovisioned user loses every socket (by subject).
 */
export const ember = {
  revoke: null as null | ((match: { claim: "sid"; value: string } | { subject: string }) => Promise<unknown>),
  /** Users the SCIM identity hook deactivated in the current request (revoked after it commits). */
  deprovisioned: [] as string[],
  /**
   * On: the app's `hooks.before` reads the caller's session on every request (as an audit hook would, with
   * `getSessionFromCtx(ctx)` and Better Auth's defaults, cookie cache included). Counts the reads that found one.
   */
  readSession: false,
  /** Told of every endpoint that ran, over HTTP or by a server-side call, and of the session it had (`ended-session.test.ts`). */
  seen: undefined as ((path: string, session: unknown) => void) | undefined,
  /** The app's `hooks.before`, for what a test does in it. */
  before: undefined as ((ctx: { path: string; headers?: Headers | undefined }) => Promise<void>) | undefined,
  /** On: the app's `hooks.after` asks for the caller's session, as a hook that logs who did what would. */
  readAfter: false,
  sessionReads: 0,
  /** `ember.claims`' `tier` of a user, and the error it throws while set (#651, `claims.test.ts`). */
  tiers: new Map<string, string>(),
  claimsFail: undefined as string | undefined,
  /** Set: the app's `user` hooks (`databaseHooks`), which run inside a write's transaction (#235's command tests). */
  userHook: null as null | ((op: "create" | "update" | "delete", user: Record<string, unknown>, ctx: unknown) => Promise<false | void>),
};

export const stripeClient = new Stripe("sk_test_ember_fake", { httpClient: Stripe.createFetchHttpClient(stripeApi.fetch), maxNetworkRetries: 0 });

type Db = {
  findOne(q: { model: string; where: { field: string; value: unknown }[] }): Promise<Record<string, unknown> | null>;
  create(q: { model: string; data: Record<string, unknown> }): Promise<unknown>;
  update(q: { model: string; where: { field: string; value: unknown }[]; update: Record<string, unknown> }): Promise<unknown>;
  delete(q: { model: string; where: { field: string; value: unknown }[] }): Promise<void>;
  deleteMany(q: { model: string; where: { field: string; value: unknown }[] }): Promise<number>;
};

export default defineAuth((env) => ({
  appName: "ember-plugins-test",
  emailAndPassword: { enabled: true },
  // (On so that their endpoints get as far as the session, for `ended-session.test.ts`.)
  user: { deleteUser: { enabled: true } },
  emailVerification: { sendVerificationEmail: async () => {} },
  rateLimit: { enabled: false },
  logger: {
    log: (level, message, ...args) => {
      logged.push([message, ...args.map(String)].join(" "));
      (level === "error" ? console.error : console.warn)(`[Better Auth] ${message}`, ...args);
    },
  },
  // The fake IdP serves OIDC over https (sso checks its endpoints against the trusted origins); the app scheme is the
  // Expo client's.
  trustedOrigins: [ORIGIN, IDP, APP_SCHEME],
  ember: {
    fetchTimeoutMs: FETCH_TIMEOUT_MS,
    // Who is really acting: an admin impersonating a user (RFC 8693 `act`), and anonymous users, visible to ctx.auth.
    claims: ({ session, user }) => {
      if (ember.claimsFail) throw new Error(ember.claimsFail);
      const tier = ember.tiers.get(user.id);
      return {
        ...(typeof session.impersonatedBy === "string" ? { act: { sub: session.impersonatedBy } } : {}),
        ...(user.isAnonymous === true ? { anon: true } : {}),
        ...(tier === undefined ? {} : { tier }),
      };
    },
  },
  databaseHooks: {
    user: {
      create: { before: async (user: Record<string, unknown>, ctx: unknown) => ember.userHook?.("create", user, ctx) },
      update: { before: async (user: Record<string, unknown>, ctx: unknown) => ember.userHook?.("update", user, ctx) },
      delete: { before: async (user: Record<string, unknown>, ctx: unknown) => ember.userHook?.("delete", user, ctx) },
    },
    session: {
      delete: {
        async after(session: { id: string }) {
          await ember.revoke?.({ claim: "sid", value: session.id });
        },
      },
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ember.readSession && (await getSessionFromCtx(ctx))) ember.sessionReads++;
      await ember.before?.(ctx);
    }),
    after: createAuthMiddleware(async (ctx) => {
      ember.seen?.(ctx.path, ctx.context.session);
      if (ember.readAfter) await getSessionFromCtx(ctx);
      if (!ctx.path?.startsWith("/scim/v2/Users") || ember.deprovisioned.length === 0) return;
      for (const subject of ember.deprovisioned.splice(0)) await ember.revoke?.({ subject });
    }),
  },
  plugins: [
    organization(),
    passkey({ rpID: "localhost", rpName: "Ember plugins test", origin: ORIGIN }),
    apiKey({ enableSessionForAPIKeys: true }),
    sso({ trustEmailVerified: true, organizationProvisioning: { disabled: false, defaultRole: "member" } }),
    // Its schema type marks the optional managed-connection tables `| undefined`, which this repo's
    // `exactOptionalPropertyTypes` rejects against `BetterAuthPlugin`: the value is fine.
    scim({
      connections: [
        {
          id: "directory",
          credentials: [{ type: "bearer", id: "primary", token: String(env.SCIM_TOKEN ?? "scim-test-token-0123456789") }],
        },
      ],
      identity: {
        // Deactivated or deleted in the directory: the sessions end inside the SCIM transaction; the sockets are told
        // once it has committed (the `hooks.after` above).
        async reconcileUser({ userId, active }, { database }) {
          if (active) return;
          await (database as unknown as Db).deleteMany({ model: "session", where: [{ field: "userId", value: userId }] });
          ember.deprovisioned.push(userId);
        },
      },
      projection: {
        roles: {
          map: ({ source }) => (source.displayName === "Admins" ? ["admin"] : source.displayName === "Engineers" ? ["member"] : undefined),
          exists: ({ role }) => role === "admin" || role === "member",
        },
        // Directory groups → membership of one organization (what "SCIM provisions the org" means for this app).
        async reconcileUser({ userId, active, grants }, { database }) {
          const db = database as unknown as Db;
          const org = await db.findOne({ model: "organization", where: [{ field: "slug", value: SCIM_ORG_SLUG }] });
          if (!org) return;
          const where = [{ field: "organizationId", value: org.id }, { field: "userId", value: userId }];
          const member = await db.findOne({ model: "member", where });
          const roles = new Set(grants.map((g) => g.role));
          const role = roles.has("admin") ? "admin" : roles.has("member") ? "member" : null;
          if (!active || !role) {
            if (member) await db.delete({ model: "member", where: [{ field: "id", value: member.id }] });
          } else if (!member) {
            await db.create({ model: "member", data: { organizationId: org.id, userId, role, createdAt: new Date() } });
          } else if (member.role !== role) {
            await db.update({ model: "member", where: [{ field: "id", value: member.id }], update: { role } });
          }
        },
      },
    }) as unknown as BetterAuthPlugin,
    oauthProvider({ loginPage: "/sign-in", consentPage: "/consent", allowDynamicClientRegistration: true }),
    stripe({
      stripeClient,
      stripeWebhookSecret: String(env.STRIPE_WEBHOOK_SECRET ?? "whsec_test_ember_plugins"),
      createCustomerOnSignUp: true,
      subscription: { enabled: true, plans: [{ name: "pro", priceId: PRICE_PRO }] },
    }),
    expo(),
    magicLink({
      async sendMagicLink({ email, url, token }) {
        magicLinks.push({ email, url, token });
      },
    }),
    anonymous({
      emailDomainName: "anon.ember.test",
      async onLinkAccount({ anonymousUser, newUser }) {
        linkedAccounts.push({ anonymousUserId: anonymousUser.user.id, newUserId: newUser.user.id });
      },
    }),
    admin(),
    multiSession(),
    genericOAuth({
      config: [
        // OIDC: endpoints, issuer and JWKS from discovery; the id_token is verified (signature, issuer, nonce).
        { ...GENERIC_OIDC, discoveryUrl: `${IDP}/.well-known/openid-configuration`, pkce: true, scopes: ["email", "profile"] },
        // Plain OAuth 2.0: no id_token, the profile comes from the userinfo endpoint.
        { ...GENERIC_OAUTH2, authorizationUrl: `${IDP}/authorize`, tokenUrl: `${IDP}/token`, userInfoUrl: `${IDP}/userinfo`, pkce: true, scopes: ["email", "profile"] },
      ],
    }),
    oneTimeToken(),
    // The public session shape of this app: extra fields, and none of the session row's internals (id, token, ip,
    // user agent). Ember's own lookups must not depend on what the app chooses to answer here.
    customSession(async ({ user, session }) => ({
      user: { ...user, plan: (user as { role?: string }).role === "admin" ? "staff" : "free" },
      session: { expiresAt: session.expiresAt, activeOrganizationId: (session as { activeOrganizationId?: string | null }).activeOrganizationId ?? null },
      greeting: `hello ${user.name}`,
    })) as unknown as BetterAuthPlugin,
    lastLoginMethod({ storeInDatabase: true }),
    haveIBeenPwned(),
    deviceAuthorization({ validateClient: (clientId) => clientId === DEVICE_CLIENT, interval: "1s", expiresIn: "5m" }),
    openAPI(),
    emailOTP({
      async sendVerificationOTP({ email, otp }) {
        otps.set(email, otp);
      },
    }),
    twoFactor({ otpOptions: { sendOTP: () => {} } }),
    oneTap({ clientId: GOOGLE_CLIENT_ID }),
    siwe({
      domain: SIWE_DOMAIN,
      getNonce: async () => crypto.randomUUID().replaceAll("-", ""),
      verifyMessage: (args) => Wallet.verify(args),
    }),
  ],
}));
