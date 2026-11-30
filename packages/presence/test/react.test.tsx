// @vitest-environment happy-dom
// `@freecorps/ember-presence/react` over the client's fake server: each hook re-renders only for its own aspect, the
// hooks of one room share one channel, and it is left after the last one unmounts.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { EmberClient } from "@freecorps/ember-client";
import { FakeEmberServer } from "@freecorps/ember-client/testing";
import { EmberProvider } from "@freecorps/ember-react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Presence } from "../src/index.ts";
import { useCursors, usePresence, useTyping } from "../src/react.ts";

afterEach(cleanup);

const renders = { members: 0, typing: 0, cursors: 0 };

function Members() {
  renders.members++;
  const { members, status } = usePresence<{ name: string }>("room:r", { state: { name: "Ana" } });
  return <p data-testid="members">{`${status}:${members.map((m) => `${m.user}${m.self ? "*" : ""}=${m.state?.name ?? ""}`).sort().join(",")}`}</p>;
}
function Typing() {
  renders.typing++;
  const { typing } = useTyping("room:r");
  return <p data-testid="typing">{typing.map((t) => t.user).join(",")}</p>;
}
function Cursors() {
  renders.cursors++;
  const { cursors } = useCursors("room:r");
  return <p data-testid="cursors">{cursors.map((c) => `${c.user}@${c.at.x},${c.at.y}`).join(",")}</p>;
}

function Keeper() {
  usePresence("room:a");
  return null;
}
function Switcher({ room, name }: { room: string; name: string }) {
  const { status } = usePresence<{ name: string }>(room, { state: { name } });
  return <p data-testid="switch">{`${room}:${status}`}</p>;
}

describe("presence hooks", () => {
  it("members, typing and cursors; a cursor move re-renders only the cursors", async () => {
    const server = new FakeEmberServer({ ephemeral: true });
    const make = (user: string) => new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: "global:main", backoff: { initialMs: 5, maxMs: 10 }, auth: () => `user:${user}` });
    const client = make("ana");
    const other = make("bia");
    const bia = new Presence<{ name: string }>(other, "room:r", { state: { name: "Bia" }, cursorThrottleMs: 0 });
    render(
      <StrictMode>
        <EmberProvider client={client}>
          <Members />
          <Typing />
          <Cursors />
        </EmberProvider>
      </StrictMode>,
    );
    await waitFor(() => expect(screen.getByTestId("members").textContent).toBe("joined:ana*=Ana,bia=Bia"), { timeout: 5_000 });
    // One join on ana's socket for the three hooks (StrictMode remounts included).
    const anaWs = server.history.filter((ws) => ws.identity?.subject === "ana");
    expect(anaWs.flatMap((ws) => ws.sent).filter((m) => typeof m === "object" && m.t === "join")).toHaveLength(1);

    bia.setTyping(true);
    await waitFor(() => expect(screen.getByTestId("typing").textContent).toBe("bia"), { timeout: 5_000 });
    const before = { ...renders };
    for (let i = 1; i <= 5; i++) {
      await act(async () => {
        bia.moveCursor({ x: i, y: i * 2 });
        await new Promise((r) => setTimeout(r, 5));
      });
    }
    await waitFor(() => expect(screen.getByTestId("cursors").textContent).toBe("bia@5,10"), { timeout: 5_000 });
    expect(renders.members).toBe(before.members);
    expect(renders.typing).toBe(before.typing);
    expect(renders.cursors).toBeGreaterThan(before.cursors);

    cleanup();
    await waitFor(() => expect(bia.members().map((m) => m.user)).toEqual(["bia"]), { timeout: 5_000 });
    bia.close();
    client.close();
    other.close();
  });

  it("a hook that moves to another room sends its new state there, never through the room it left", async () => {
    const server = new FakeEmberServer({ ephemeral: true });
    const make = (user: string) => new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: null, heartbeat: false, defaultShard: "global:main", backoff: { initialMs: 5, maxMs: 10 }, auth: () => `user:${user}` });
    const client = make("ana");
    const other = make("bia");
    const inA = new Presence<{ name: string }>(other, "room:a");
    const inB = new Presence<{ name: string }>(other, "room:b");
    const anaIn = (p: Presence<{ name: string }>) => p.members().find((m) => m.user === "ana")?.state?.name;
    const ui = (room: string, name: string) => (
      <EmberProvider client={client}>
        <Keeper />
        <Switcher room={room} name={name} />
      </EmberProvider>
    );
    const { rerender } = render(ui("room:a", "A"));
    await waitFor(() => expect(anaIn(inA)).toBe("A"), { timeout: 5_000 });
    // Room a stays held (Keeper): the switch must not hand it B's state.
    rerender(ui("room:b", "B"));
    await waitFor(() => expect(screen.getByTestId("switch").textContent).toBe("room:b:joined"), { timeout: 5_000 });
    await waitFor(() => expect(anaIn(inB)).toBe("B"), { timeout: 5_000 });
    await new Promise((r) => setTimeout(r, 20));
    expect(anaIn(inA)).toBe("A");
    cleanup();
    inA.close();
    inB.close();
    client.close();
    other.close();
  });
});
