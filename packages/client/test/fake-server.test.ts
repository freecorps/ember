// FakeEmberServer (`@freecorps/ember-client/testing`) itself.
import { describe, expect, it } from "vitest";
import { FakeEmberServer } from "../src/testing.ts";
import { SHARD } from "./helpers.ts";

describe("FakeEmberServer", () => {
  it("a generated id skips one taken by an explicit `_id` (CodeRabbit, PR 5)", () => {
    const s = new FakeEmberServer({ mutations: { "t:insert": (db, { doc }) => db.insert("messages", doc) } });
    s.mutateDirect(SHARD, "t:insert", { doc: { _id: "messages_1", body: "explicit" } });
    s.mutateDirect(SHARD, "t:insert", { doc: { body: "generated" } });
    const rows = s.rows(SHARD, "messages");
    expect(rows.map((r) => r.body).sort()).toEqual(["explicit", "generated"]);
    expect(new Set(rows.map((r) => r._id)).size).toBe(2);
    // An unused explicit id is kept as given.
    s.mutateDirect(SHARD, "t:insert", { doc: { _id: "messages_9", body: "nine" } });
    expect(s.rows(SHARD, "messages").find((r) => r.body === "nine")!._id).toBe("messages_9");
  });
});
