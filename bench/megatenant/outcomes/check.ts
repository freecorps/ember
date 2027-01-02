export type Path = "ordinary" | "range";
export type Phase = "write" | "replay" | "inspect" | "rotate" | "idle";
export type Config = { path: Path; perWeek: number; seed: number };
export type Batch = { phase: Phase; start: number; end: number };
export type Stats = { calls: number; statements: number; read: number; written: number; guardWrites: number };
export type Audit = { effects: number; bytes: number; tables: [number, number][] };

export function verify(audit: Audit, effects: number, tables: Audit["tables"]) {
  if (audit.effects !== effects || JSON.stringify(audit.tables) !== JSON.stringify(tables))
    throw new Error("Unexpected durable effects or generations");
  if (!Number.isSafeInteger(audit.bytes) || audit.bytes <= 0) throw new Error("Missing database size");
}

export function checkStats(phase: Phase, stats: Stats, count: number) {
  if (stats.calls !== count || stats.statements < count || stats.read < count ||
      Object.values(stats).some(n => !Number.isSafeInteger(n) || n < 0))
    throw new Error("Invalid outcome counters");
  if (phase === "replay" || phase === "inspect") {
    if (stats.written || stats.guardWrites) throw new Error("Unexpected writes on read path");
  } else if (stats.written < 2 * count || stats.guardWrites !== 2 * count) {
    throw new Error("Missing guarded writes");
  }
}
