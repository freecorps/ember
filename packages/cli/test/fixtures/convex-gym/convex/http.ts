import { httpRouter } from "convex/server";
import { api } from "./_generated/api";
import { httpAction } from "./_generated/server";
import { authComponent, createAuth } from "./auth";

const http = httpRouter();
authComponent.registerRoutes(http, createAuth);
http.route({
  path: "/classes",
  method: "GET",
  handler: httpAction(async (ctx, request) => {
    const classes = await ctx.runQuery(api.classes.list, { gym: new URL(request.url).searchParams.get("gym") ?? "" });
    return Response.json(classes.map((c) => c.name));
  }),
});

export default http;
