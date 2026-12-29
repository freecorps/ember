// How long the turns of the mover of old rows are (`cold-run.ts`), by V8's sampling profiler over the debugger of workerd: no clock inside it moves
// while a turn runs. Between two turns the mover always gives the shard back (`breathe`, or R2), and no turn does two of the things below. So the
// samples of one thing in a row are one turn, or more when nothing else was seen between them: a turn is never longer than what this says.
type Node = { id: number; callFrame: { functionName: string }; children?: number[] };
export type Profile = { nodes: Node[]; samples: number[]; timeDeltas: number[] };
export type Turns = { turns: number; p50: number; p99: number; max: number };

const EVERY_US = 500;

/** Profiles the Worker's isolate from here until the answer is called. */
export async function profiler(inspector: URL): Promise<() => Promise<Profile>> {
  const targets = (await (await fetch(`http://${inspector.host}/json`)).json()) as Array<{ id: string; webSocketDebuggerUrl: string }>;
  const ws = new WebSocket(targets.find((t) => t.id.startsWith("core:user:"))!.webSocketDebuggerUrl);
  await new Promise((ok, no) => {
    ws.onopen = ok;
    ws.onerror = no;
  });
  const asked = new Map<number, (r: any) => void>();
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    asked.get(m.id)?.(m.result);
  };
  let id = 0;
  const send = (method: string, params: object = {}) =>
    new Promise<any>((r) => {
      asked.set(++id, r);
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send("Profiler.enable");
  await send("Profiler.setSamplingInterval", { interval: EVERY_US });
  await send("Profiler.start");
  return async () => {
    const { profile } = await send("Profiler.stop");
    ws.close();
    return profile;
  };
}

/** By the functions of `packages/runtime/src/cold.ts` on the stack; the bundler may give a name a number. */
const WHAT: ReadonlyArray<[what: string, of: (stack: readonly string[]) => boolean]> = [
  ["take rows out", (s) => s[0] === "move" && s[1] === "commit"],
  ["read rows", (s) => s[0] === "collect"],
  ["hash, pack or compare", (s) => ["run", "move", "digestsOf", "write", "put", "zipped", "pull", "sameBytes"].includes(s[0]!)],
];
/** V8 at work for whoever runs: the turn goes on. */
const GC = "(garbage collector)";

export function longestTurns({ nodes, samples, timeDeltas }: Profile): Record<string, Turns> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const parent = new Map(nodes.flatMap((n) => (n.children ?? []).map((c) => [c, n.id] as const)));
  const known = new Map<number, string>();
  /** What the sample is of: one of `WHAT`, `GC`, or another thing. */
  const kind = (id: number): string => {
    let k = known.get(id);
    if (k === undefined) {
      const stack: string[] = [];
      for (let at: number | undefined = id; at !== undefined; at = parent.get(at)) stack.unshift(byId.get(at)!.callFrame.functionName);
      // (The first is V8's root. A step that begins a run of the mover has that run above it.)
      const s = stack.slice(stack[1] === "run" && stack.length > 2 ? 2 : 1).map((f) => f.replace(/\d+$/, ""));
      known.set(id, (k = s[0] === GC ? GC : (WHAT.find(([, of]) => of(s))?.[0] ?? "")));
    }
    return k;
  };
  const took: Record<string, number[]> = Object.fromEntries(WHAT.map(([w]) => [w, []]));
  let [now, us] = ["", 0];
  const over = () => {
    if (now) took[now]!.push(us / 1000);
  };
  samples.forEach((id, i) => {
    const k = kind(id);
    if (k !== GC && k !== now) {
      over();
      [now, us] = [k, 0];
    }
    // (A sample stands for the time until the next one.)
    us += timeDeltas[i + 1] ?? 0;
  });
  over();
  const round = (x: number) => Math.round(x * 10) / 10;
  return Object.fromEntries(
    Object.entries(took).map(([w, t]) => {
      t.sort((a, b) => a - b);
      const at = (p: number) => round(t[Math.min(t.length - 1, Math.ceil(p * t.length) - 1)] ?? 0);
      return [w, { turns: t.length, p50: at(0.5), p99: at(0.99), max: at(1) }];
    }),
  );
}
