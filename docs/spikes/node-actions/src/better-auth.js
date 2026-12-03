// better-auth 1.6.x constructed in a Worker the way a "use node" auth action builds it (organization plugin, memory
// adapter, i.e. no `database`: a static import of `better-auth/adapters/memory` is left uninitialised by esbuild's lazy
// ESM wrapper in this bundle, see RESULTS): sign up, sign in, create an organization, read the session.
import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { serve } from "./_serve.js";

export default serve({
  async run() {
    const auth = betterAuth({ secret: "x".repeat(32), baseURL: "http://localhost", emailAndPassword: { enabled: true }, plugins: [organization()] });
    const t0 = performance.now();
    const up = await auth.api.signUpEmail({ body: { email: "a@example.test", password: "correct horse battery", name: "A" }, asResponse: true });
    const cookie = up.headers.get("set-cookie")?.split(";")[0] ?? "";
    const org = await auth.api.createOrganization({ body: { name: "Org", slug: "org" }, headers: new Headers({ cookie }) });
    const session = await auth.api.getSession({ headers: new Headers({ cookie }) });
    const inn = await auth.api.signInEmail({ body: { email: "a@example.test", password: "correct horse battery" } });
    return { signUp: up.status, org: !!org?.id, session: !!session?.user, signIn: !!inn?.token, ms: Math.round(performance.now() - t0) };
  },
});
