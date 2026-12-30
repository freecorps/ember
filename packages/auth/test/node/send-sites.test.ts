/**
 * #217 c3b, RC17 (docs/design/auth-sharding.md §4.2): the app's send callbacks run once, from the run of a transaction
 * that commits.
 *
 * The audit pins every send call site of Better Auth 1.7.28 and its audited plugins, read from the installed dist
 * files by path and line pattern, with whether it can run inside a transaction: lexically inside a
 * `runWithTransaction(...)` call, or inside a top-level function a transaction reaches (by name, transitively, across
 * the packages: a name match is enough, so the walk over-approximates). Only the callbacks `deferSends` wraps (the core
 * ones, read from the context's options, and the organization plugin's `sendInvitationEmail`) may run inside one: a
 * wrapped call there is queued in the run and sent after its commit. A closure-held sender (email OTP, phone number,
 * magic link, two-factor) must not: a re-run would send it again. A site that moves, a new one, or one that becomes
 * reachable from a transaction fails the audit.
 *
 * Then the one wrapped send a transaction really reaches in 1.7.28: `dispatchVerificationEmail` (link-account.mjs)
 * inside SSO's ACS transaction (sso index.mjs:3001) when the provider has no `resolveUser` (so not deferred by Better
 * Auth), with the transaction re-run: sent once, after the commit. The seeded `eager-sends` bug sends it from each run.
 */
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { sso } from "@better-auth/sso";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { describe, expect, it, vi } from "vitest";
import { IDP } from "../plugins/fakes.ts";
import { DEFERRED, deferSends } from "../../src/shards/sends.ts";
import { todo } from "../../src/todo.ts";
import { cluster, ORIGIN, pluginsConfig, type RouterOptions } from "./directory-harness.ts";

const HERE = dirname(new URL(import.meta.url).pathname);
const require = createRequire(join(HERE, "../../package.json"));
const PKGS = ["better-auth", "@better-auth/sso", "@better-auth/passkey"] as const;
/** A package's `dist` directory, as installed for this workspace (its entry's nearest `dist` ancestor). */
function distOf(pkg: string): string {
  let d = dirname(require.resolve(pkg));
  while (!d.endsWith("/dist")) {
    const up = dirname(d);
    if (up === d) throw new Error(`${pkg} resolves outside a dist directory (${require.resolve(pkg)})`);
    d = up;
  }
  return d;
}

/** A send call: a callback of the options (or a closure's), by the names Better Auth 1.7.28 and its plugins use. */
const SEND = /(?<![\w$])(sendVerificationEmail|sendResetPassword|sendChangeEmailConfirmation|sendDeleteAccountVerification|sendInvitationEmail|sendVerificationOTP|sendOTP|sendPasswordResetOTP|sendMagicLink|canSendVerification|canSendConfirmation)\(/;

/**
 * Every send call site: `wrapped` when Ember wraps the callback it calls (core, `deferSends`: `ctx.context.options`'s;
 * organization, `rebuildOrganization`: the plugin's options), `closure` otherwise; `tx` when a transaction can reach it.
 */
const SENDS = [
  // core: emailVerification.sendVerificationEmail
  { file: "api/routes/email-verification.mjs", line: 32, kind: "wrapped", tx: "reached" }, // sendVerificationEmailFn: a name match only (sign-up's local `sendVerificationEmail(` names the endpoint const that calls it)
  { file: "api/routes/email-verification.mjs", line: 207, kind: "wrapped", tx: null },
  { file: "api/routes/email-verification.mjs", line: 255, kind: "wrapped", tx: null },
  { file: "api/routes/sign-in.mjs", line: 347, kind: "wrapped", tx: null },
  { file: "api/routes/sign-up.mjs", line: 255, kind: "wrapped", tx: "inside" }, // queued by Better Auth itself (queueAfterTransactionHook)
  { file: "plugins/username/index.mjs", line: 205, kind: "wrapped", tx: null },
  { file: "oauth2/link-account.mjs", line: 400, kind: "wrapped", tx: "reached" }, // dispatchVerificationEmail, from SSO's transactions (tested below)
  // core: user.changeEmail.sendChangeEmailConfirmation / emailVerification.sendVerificationEmail, through local names
  { file: "api/routes/update-user.mjs", line: 477, kind: "wrapped", tx: null },
  { file: "api/routes/update-user.mjs", line: 497, kind: "wrapped", tx: null },
  { file: "api/routes/update-user.mjs", line: 514, kind: "wrapped", tx: null },
  // core: emailAndPassword.sendResetPassword, user.deleteUser.sendDeleteAccountVerification
  { file: "api/routes/password.mjs", line: 82, kind: "wrapped", tx: null },
  { file: "api/routes/update-user.mjs", line: 335, kind: "wrapped", tx: null },
  // organization: sendInvitationEmail
  { file: "plugins/organization/routes/crud-invites.mjs", line: 154, kind: "wrapped", tx: null },
  { file: "plugins/organization/routes/crud-invites.mjs", line: 230, kind: "wrapped", tx: null },
  // Closure-held senders: never reachable from a transaction.
  { file: "plugins/email-otp/index.mjs", line: 16, kind: "closure", tx: null },
  { file: "plugins/email-otp/index.mjs", line: 22, kind: "closure", tx: null }, // its override of sendVerificationEmail, installed in the options (then wrapped)
  { file: "plugins/email-otp/index.mjs", line: 58, kind: "closure", tx: null },
  { file: "plugins/email-otp/routes.mjs", line: 94, kind: "closure", tx: null },
  { file: "plugins/email-otp/routes.mjs", line: 454, kind: "closure", tx: null },
  { file: "plugins/email-otp/routes.mjs", line: 508, kind: "closure", tx: null },
  { file: "plugins/email-otp/routes.mjs", line: 624, kind: "closure", tx: null },
  { file: "plugins/magic-link/index.mjs", line: 108, kind: "closure", tx: null },
  { file: "plugins/phone-number/routes.mjs", line: 72, kind: "closure", tx: null },
  { file: "plugins/phone-number/routes.mjs", line: 153, kind: "closure", tx: null },
  { file: "plugins/phone-number/routes.mjs", line: 426, kind: "closure", tx: null },
  { file: "plugins/two-factor/otp/index.mjs", line: 93, kind: "closure", tx: null },
] as const;

interface Source {
  pkg: string;
  rel: string;
  lines: string[];
}
interface Range {
  f: Source;
  name?: string;
  from: number;
  to: number;
}

/** The dist sources, every top-level declaration, every transaction span, and what the spans reach by name. */
function analyse() {
  const files: Source[] = [];
  const walk = function* (d: string): Generator<string> {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) yield* walk(p);
      else if (p.endsWith(".mjs")) yield p;
    }
  };
  for (const pkg of PKGS) {
    const root = distOf(pkg);
    for (const p of walk(root)) files.push({ pkg, rel: p.slice(root.length + 1), lines: readFileSync(p, "utf8").split("\n") });
  }
  // Top-level declarations of the formatted dist: from a column-0 `function`/`const` to the next column-0 statement.
  const DECL = /^(?:export )?(?:async )?(?:function\*? ([\w$]+)|(?:const|let|var) ([\w$]+) =)/;
  const decls = new Map<string, Range[]>();
  const all: Range[] = [];
  for (const f of files) {
    let cur: Range | null = null;
    f.lines.forEach((l, i) => {
      if (!/^[^\s})\]]/.test(l)) return;
      if (cur) cur.to = i;
      cur = null;
      const m = DECL.exec(l);
      if (!m) return;
      cur = { f, name: m[1] ?? m[2]!, from: i + 1, to: f.lines.length };
      all.push(cur);
      decls.set(cur.name!, [...(decls.get(cur.name!) ?? []), cur]);
    });
  }
  // `runWithTransaction(` ... its matching `)`, strings skipped.
  const spans: Range[] = [];
  for (const f of files) {
    const src = f.lines.join("\n");
    const lineOf = (i: number) => src.slice(0, i).split("\n").length;
    for (const m of src.matchAll(/(?<![\w$])runWithTransaction\(/g)) {
      let d = 0;
      let j = m.index + m[0].length - 1;
      for (; j < src.length; j++) {
        const ch = src[j];
        if (ch === '"' || ch === "'" || ch === "`") {
          for (j++; src[j] !== ch; j++) if (src[j] === "\\") j++;
          continue;
        }
        if (ch === "(") d++;
        else if (ch === ")" && --d === 0) break;
      }
      spans.push({ f, from: lineOf(m.index), to: lineOf(j) });
    }
  }
  // What a transaction reaches: every top-level function called (by name, not as a method) from a span, transitively.
  const reached = new Set<string>();
  const queue = [...spans];
  while (queue.length) {
    const r = queue.shift()!;
    for (const m of r.f.lines.slice(r.from - 1, r.to).join("\n").matchAll(/(?<![\w$.])([\w$]+)\(/g)) {
      const n = m[1]!;
      if (reached.has(n) || !decls.has(n)) continue;
      reached.add(n);
      queue.push(...decls.get(n)!);
    }
  }
  return { files, all, spans, reached };
}

describe("RC17: the app's send callbacks run once, from the committing run", () => {
  it("pins every send call site by path and line, and none but a wrapped callback can run inside a transaction", () => {
    const { files, all, spans, reached } = analyse();
    const found = files.flatMap((f) =>
      f.lines.flatMap((l, i) => {
        if (!SEND.test(l)) return [];
        const line = i + 1;
        const inside = spans.some((s) => s.f === f && s.from <= line && line <= s.to);
        const fn = all.find((d) => d.f === f && d.from <= line && line <= d.to);
        return [{ pkg: f.pkg, file: f.rel, line, tx: inside ? "inside" : fn && reached.has(fn.name!) ? "reached" : null }];
      }),
    );
    const sends = SENDS.map((s) => ({ pkg: "better-auth", file: s.file, line: s.line, tx: s.tx }));
    expect(found).toEqual(expect.arrayContaining(sends));
    expect(found).toHaveLength(sends.length);
    // The SENDS table itself: a closure-held sender never inside or reached.
    for (const s of SENDS) if (s.kind === "closure") expect(s.tx, `${s.file}:${s.line}`).toBeNull();
    // The transaction sites this walk starts from are the ones shard-rerun-sites.test.ts pins.
    expect(spans).toHaveLength(20);
  });

  /** An SSO sign-in of a new user through IdP-initiated SAML, every transaction re-run once, `sendOnSignUp`. */
  async function samlSignIn(seeded?: RouterOptions["seeded"], eagerSends = false, o: { n?: 1 | 2; sendFails?: boolean } = {}) {
    const n = o.n ?? 2;
    const providers: Array<Record<string, unknown>> = [];
    const sent: Array<{ email: string; inTx: boolean; committed: boolean }> = [];
    const created: string[] = [];
    const config = pluginsConfig({
      emailVerification: {
        sendOnSignUp: true,
        sendVerificationEmail: async ({ user }) => {
          const s = c.shards[X]!;
          const rows = s.store.peek(`SELECT 1 FROM "user" WHERE "email" = ?`, user.email);
          sent.push({ email: user.email, inTx: s.router?.inTransaction() ?? false, committed: rows.length === 1 });
          if (o.sendFails) throw new Error("smtp down");
        },
      },
      // An after-commit hook (Better Auth's `pendingHooks`, run once its transaction answered).
      databaseHooks: { user: { create: { after: async (u) => void created.push(u.email) } } },
      plugins: [sso({ defaultSSO: providers as never, saml: { allowIdpInitiated: true } })],
    });
    const refAdds: string[] = [];
    const c =
      n === 1
        ? await cluster(1, { config })
        : await cluster(2, { config, withReferences: false, router: { refAdd: async (_s, id) => void refAdds.push(id), forceRerun: true, ...(seeded ? { seeded } : {}), ...(eagerSends ? { eagerSends } : {}) } });
    const X = 0;
    const mod = await import("samlify");
    const samlify = (mod as unknown as { default?: typeof mod }).default ?? mod;
    const providerId = "send-saml";
    const acs = `${ORIGIN}/api/auth/sso/saml2/sp/acs/${providerId}`;
    const spEntity = `${ORIGIN}/api/auth/sso/saml2/sp/metadata?providerId=${providerId}`;
    const cert = readFileSync(join(HERE, "../plugins/fixtures/saml-idp.crt"), "utf8");
    const key = readFileSync(join(HERE, "../plugins/fixtures/saml-idp.key"), "utf8");
    // No `resolveUser`: Better Auth sends the verification inside its transaction (link-account.mjs:364, not deferred).
    providers.push({
      providerId,
      domain: "send.test",
      samlConfig: { issuer: spEntity, entryPoint: `${IDP}/saml/sso`, cert, callbackUrl: "/home", idpMetadata: { entityID: `${IDP}/saml` }, spMetadata: {}, wantAssertionsSigned: true },
    });
    const sp = samlify.ServiceProvider({ entityID: spEntity, assertionConsumerService: [{ Binding: samlify.Constants.namespace.binding.post, Location: acs }], wantAssertionsSigned: true });
    const idp = samlify.IdentityProvider({ entityID: `${IDP}/saml`, privateKey: key, signingCert: cert, singleSignOnService: [{ Binding: samlify.Constants.namespace.binding.redirect, Location: `${IDP}/saml/sso` }] });
    // Every key of the sign-in directory-local on X (the email, the SAML account), so its only need is the forced one:
    // the first run reaches the send, then rolls back. Drawn deterministically (the cluster's place key is fixed).
    let email = "";
    for (let i = 0; i < 256 && !email; i++) {
      const e = `new-saml-${i}@send.test`;
      if (n === 1 || ((await c.dirOf("email", e)) === X && (await c.dirOf("account", `${providerId}\u001f${e}`)) === X)) email = e;
    }
    if (!email) throw new Error("send-sites: no email among 256 with every key's directory shard on X (check KEY and N)");
    const response = await idp.createLoginResponse(sp, { extract: { request: { id: "" } } } as never, "post", { email });
    const res = await c.handle(X, new Request(acs, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ SAMLResponse: response.context }).toString(), redirect: "manual" }));
    return { c, X, res, sent, created, email, ctx: await c.shards[X]!.auth.$context };
  }

  it("a send that rejects after the commit answers as at N = 1: logged, the sign-in signed in, the after-commit hooks run (review A1 on #376)", { timeout: 30_000 }, async () => {
    const errors: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void errors.push(a.map(String).join(" ")));
    const answers = [];
    try {
      for (const n of [1, 2] as const) {
        const r = await samlSignIn(undefined, false, { n, sendFails: true });
        const users = r.c.shards[r.X]!.store.peek(`SELECT 1 FROM "user" WHERE "email" = ?`, r.email).length;
        answers.push({ status: r.res.status, error: (r.res.headers.get("location") ?? "").includes("error"), users, created: r.created.length, sent: r.sent.map((s) => s.inTx) });
      }
    } finally {
      spy.mockRestore();
    }
    // N = 1: Better Auth's own catch (link-account.mjs) logs it. N = 2: the router sends it after the commit and logs it.
    expect(answers).toEqual([
      { status: 302, error: false, users: 1, created: 1, sent: [false] },
      { status: 302, error: false, users: 1, created: 1, sent: [false] },
    ]);
    expect(errors.filter((e) => /ember: auth: a send callback of .+ failed after its transaction committed on Auth shard 0: smtp down/.test(e))).toHaveLength(1);
  });

  it("dispatchVerificationEmail inside SSO's transaction, re-run: sent once, after the commit", { timeout: 30_000 }, async () => {
    const { c, X, res, sent, email } = await samlSignIn();
    expect(res.status, await res.text()).toBe(302);
    // The ACS transaction ran twice (its first run, whole, rolled back by the forced need), and sent once, from outside it.
    expect(c.transactions.map((t) => t.runs)).toEqual([2]);
    expect(sent).toEqual([{ email, inTx: false, committed: true }]);
    expect(c.inTx).toEqual([]);
  });

  it("Better Auth's context holds the wrapped callbacks (wrapped before betterAuth() reads the options); without the wrap the re-run sends twice", { timeout: 30_000 }, async () => {
    const wrapped = await samlSignIn();
    const isWrapped = (fn: unknown) => typeof fn === "function" && (fn as { [DEFERRED]?: true })[DEFERRED] === true;
    expect(isWrapped(wrapped.ctx.options.emailVerification?.sendVerificationEmail)).toBe(true);
    // No `deferSends`: the callback Better Auth calls is the app's own, and it runs in the rolled-back run too.
    const bare = await samlSignIn(undefined, true);
    expect(isWrapped(bare.ctx.options.emailVerification?.sendVerificationEmail)).toBe(false);
    expect(bare.res.status).toBe(302);
    expect(bare.sent.map((s) => s.inTx)).toEqual([true, true]);
  });

  it("seeded bug (eager-sends: a send callback is not queued in its run): the re-run sends it twice, caught", { timeout: 30_000 }, async () => {
    const { res, sent } = await samlSignIn("eager-sends");
    expect(res.status).toBe(302);
    expect(sent.length).toBe(2);
    expect(sent.every((s) => s.inTx)).toBe(true);
  });
});

describe("a sender that fails (#1037)", () => {
  /** What a user who asks for a new password is answered. */
  async function asks(sendResetPassword: () => Promise<void>): Promise<number> {
    const options: BetterAuthOptions = {
      baseURL: ORIGIN,
      secret: "s".repeat(32),
      database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
      emailAndPassword: { enabled: true, sendResetPassword, password: { hash: async (p) => p, verify: async ({ hash, password }) => hash === password } },
      logger: { disabled: true },
    };
    deferSends(options);
    const auth = betterAuth(options);
    const post = (path: string, body: unknown) => auth.handler(new Request(`${ORIGIN}/api/auth/${path}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) }));
    expect((await post("sign-up/email", { name: "Ana", email: "ana@send.test", password: "correct horse" })).status).toBe(200);
    return (await post("request-password-reset", { email: "ana@send.test" })).status;
  }

  it("a promise that rejects is only logged; what it throws as it is called is an error, which is how the codemod leaves its todo()", async () => {
    expect(await asks(async () => todo("the email"))).toBe(200);
    expect(await asks(() => todo("the email"))).toBe(500);
  });
});
