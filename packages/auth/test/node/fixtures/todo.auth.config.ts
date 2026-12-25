// As `ember migrate convex` leaves an app whose mail and payments are still to port: a module, which is evaluated once.
import { organization } from "better-auth/plugins";
import { defineAuth, todo } from "../../../src/index.ts";

export default defineAuth(() => {
  void todo("what mail.ts does as it loads (convex/auth.ts:3)");
  return {
    emailVerification: todo("emailVerification (convex/auth.ts:12)"),
    plugins: [organization(), todo("the plugin stripe() (convex/auth.ts:20)", "plugin")],
    ember: { replicate: { organization: { shard: "gym" } }, claims: ({ user }) => ({ mail: user.email }) },
  };
});
