// An HTTP action reading env: every var is readable there, as in actions.
import { httpRouter } from "@freecorps/ember-server";
import { env, httpAction } from "./_generated/server";

const http = httpRouter();

http.route({
  path: "/about",
  method: "GET",
  handler: httpAction(async () => Response.json({ app: env.APP_NAME, billing: env.STRIPE_KEY.length > 0 })),
});

export default http;
