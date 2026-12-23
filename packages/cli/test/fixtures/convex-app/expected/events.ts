import { v } from "@freecorps/ember-server";
import { mutation, query } from "./_generated/server";

export const score = mutation({
  args: { team: v.id("teams"), value: v.number() },
  handler: (ctx, { team, value }) => {
    ctx.db.insert("events", { kind: "score", subject: team, value });
  },
});

export const summary = query({
  args: { team: v.id("teams") },
  handler: (ctx, { team }) => {
    const events = ctx.db
      .query("events")
      .withIndex("by_subject", (q) => q.eq("subject", team))
      .collect();
    return events.map((e) => (e.kind === "comment" ? e.value.length : Number(e.value)));
  },
});
