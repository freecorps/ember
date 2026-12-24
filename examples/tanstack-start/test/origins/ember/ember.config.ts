import { defineApp, v } from "@freecorps/ember-server";

export default defineApp({ env: { WEB_URL: v.string() }, origins: (env) => [env.WEB_URL] });
