// `ember.replicate.events.session` (#235, docs/design/auth-commands.md §9.1): what `defineAuth` refuses, and what the CLI reads.
import { unsafeRef } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { authReplicaSpec, authSessionEvents } from "../../src/codegen.ts";
import { defineAuth } from "../../src/define.ts";
import type { SessionEventsOptions } from "../../src/session-events.ts";

const fn = unsafeRef("sessions:onEvent") as unknown as SessionEventsOptions["fn"];
const to = (s: { userId: string }) => `user:${s.userId}`;
const config = (events: unknown) => defineAuth({ emailAndPassword: { enabled: true }, ember: { replicate: { events: events as never } } });

describe("ember.replicate.events.session", () => {
  it("is read by the function's name, each kind once in a fixed order; an update is opt-in", () => {
    expect(authSessionEvents(config({ session: { to, fn } }))).toEqual({ fn: "sessions:onEvent", kinds: ["create", "delete"] });
    expect(authSessionEvents(config({ session: { to, fn, kinds: ["update", "create", "update"] } }))).toEqual({ fn: "sessions:onEvent", kinds: ["create", "update"] });
    for (const none of [undefined, {}, { session: undefined }]) expect(authSessionEvents(config(none))).toBeNull();
    // Alone it copies no organization, so it needs no plugin.
    expect(authReplicaSpec(config({ session: { to, fn } }))).toBeNull();
  });

  it("defineAuth refuses what it cannot deliver, naming the option", () => {
    const refused = (events: unknown) => {
      try {
        config(events);
      } catch (e) {
        return (e as Error).message;
      }
      return "taken";
    };
    expect(refused([])).toMatch(/^defineAuth: ember\.replicate\.events must be an object/);
    expect(refused({ user: { to, fn } })).toMatch(/events\.user: only session events are sent/);
    expect(refused({ session: true })).toMatch(/events\.session must be an object/);
    expect(refused({ session: { to, fn, from: 1 } })).toMatch(/events\.session\.from: unknown option \(to, fn, kinds\)/);
    expect(refused({ session: { to: "user:1", fn } })).toMatch(/events\.session\.to must be a function/);
    for (const bad of [undefined, null, "sessions:onEvent", () => {}]) expect(refused({ session: { to, fn: bad } })).toMatch(/events\.session\.fn must be a reference to an internal mutation/);
    for (const kinds of [[], "create", ["created"], ["create", 1]]) expect(refused({ session: { to, fn, kinds } })).toMatch(/events\.session\.kinds must list one or more of create, update, delete/);
  });
});
