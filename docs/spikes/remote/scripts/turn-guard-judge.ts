// R25 (#493): what a stored database says of the transaction that was killed, read from its rows alone. R24's driver compared
// digests with the states its tail had shown, and misjudged eight repeats whose lines were lost or late (../turn-guard-r24.md).
//
//   bun docs/spikes/remote/scripts/turn-guard-judge.ts    # checks the judge, offline: R24's saved databases and planted ones
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Tables = Record<string, unknown[][]>;
export type Case = "due" | "job" | "grouped" | "import";
/**
 * `absent`: nothing of the transaction is there. `whole`: all of it. `half`: anything else, or a guard stored open.
 * `some`, of a due batch only: batches that are each whole, with rows still to deliver. After a crash the engine splits
 * the batch in two (docs/design/due-indexes.md §4.4), so three rows are delivered by two transactions, or three.
 */
export type Verdict = { is: "absent" | "whole" | "some" | "half"; why: string[] };

/** The hook's dump: a line per table, its name and its rows. */
export function tablesOf(dump: string): Tables {
  const t: Tables = {};
  for (const l of dump.split("\n")) if (!l.startsWith("#")) t[l.slice(0, l.indexOf(" "))] = JSON.parse(l.slice(l.indexOf(" ") + 1)) as unknown[][];
  return t;
}
export const meta = (t: Tables, key: string): unknown => t._ember_rt_meta?.find((r) => r[0] === key)?.[1];
const guardOpen = (t: Tables) => (t._ember_guard ?? []).some((r) => r[1] !== null) || (t._ember_changes ?? []).some((r) => r.length > 6 && r[6] !== null);

// Columns, as `schema` in turn-guard.ts and turn-guard-2.ts declares the tables: _rowid, _id, _creationTime, then the fields.
const note = (r: unknown[]) => ({ id: r[1] as string, tag: r[3] as string, n: r[4] as number });
const wake = (r: unknown[]) => ({ id: r[1] as string, at: r[3] as number | null, deliveries: r[4] as number });

/** Where the documents and the change records disagree: every document is what its last record says, and nothing else is there. */
function disagree(t: Tables): string[] {
  const last = new Map<string, Record<string, unknown> | null>();
  for (const r of [...(t._ember_changes ?? [])].sort((a, b) => (a[1] as number) - (b[1] as number))) {
    for (const c of JSON.parse((r[3] as string) || "[]") as Array<{ id: string; after: Record<string, unknown> | null }>) last.set(c.id, c.after);
  }
  const docs = new Map<string, Record<string, unknown>>();
  for (const r of t.notes ?? []) docs.set(note(r).id, note(r));
  for (const r of t.wakes ?? []) docs.set(wake(r).id, wake(r));
  for (const r of t.ran ?? []) docs.set(r[1] as string, { tag: r[3] });
  const out: string[] = [];
  for (const [id, doc] of docs) {
    const rec = last.get(id);
    if (!rec) out.push(`${id} is stored, and no change record has it`);
    else if (Object.entries(doc).some(([k, v]) => k !== "id" && rec[k] !== v)) out.push(`${id} differs from its last change record`);
  }
  for (const [id, rec] of last) if (rec && !docs.has(id)) out.push(`${id} is in a change record, and not stored`);
  return out;
}

/** `armed`: the database before the transaction, for what only a comparison shows. `docs`: how many documents the import brings. */
export function verdict(c: Case, t: Tables, o: { armed?: Tables; docs?: number } = {}): Verdict {
  const why: string[] = guardOpen(t) ? ["a guard is stored open"] : [];
  const tagged = (tag: string) => (t.notes ?? []).map(note).filter((n) => n.tag === tag);
  /** Each part of the transaction, and whether it is there. */
  let parts: Record<string, boolean>;
  if (c === "import") {
    const n = tagged("import").length;
    parts = { "the delete": tagged("gone").length === 0 };
    if (o.docs) {
      parts["the documents"] = n === o.docs;
      if (n && n !== o.docs) why.push(`${n} of ${o.docs} documents`);
    }
    if (o.armed) parts["the epoch"] = meta(t, "epoch") !== meta(o.armed, "epoch");
  } else {
    why.push(...disagree(t));
    if (c === "grouped") parts = { "the mutations": (t.notes ?? []).some((r) => /^m\d$/.test(note(r).tag)) };
    else if (c === "due") {
      const ws = (t.wakes ?? []).map(wake);
      if (ws.length !== 3) why.push(`${ws.length} due rows, not 3`);
      for (const w of ws) if (w.at === null ? w.deliveries !== 1 : w.deliveries !== 0) why.push(`a row delivered ${w.deliveries} times, at ${w.at}`);
      // Each batch writes one note, with how many rows it delivered.
      const done = ws.filter((w) => w.at === null);
      const said = tagged("woken").reduce((n, x) => n + x.n, 0);
      if (said !== done.length) why.push(`the batches' notes say ${said} rows, and ${done.length} are delivered`);
      const m = meta(t, "due_inflight");
      const held = m === undefined ? [] : ((JSON.parse(String(m)) as { items?: Array<{ ids: string[] }> }).items ?? []).flatMap((i) => i.ids);
      if (done.some((w) => held.includes(w.id))) why.push("the in-flight marker still holds a delivered row");
      return { is: why.length ? "half" : done.length === ws.length ? "whole" : done.length ? "some" : "absent", why };
    } else {
      const ran = (t.ran ?? []).length;
      if (ran > 1) why.push(`the job ran ${ran} times`);
      const row = (t._jobs ?? [])[0];
      parts = { "its first row": ran > 0, "its second row": tagged("job").length > 0, "its update": tagged("base")[0]?.n === 1, "the job's end": !row || row[5] === "success" };
    }
  }
  const there = Object.values(parts).filter(Boolean).length;
  const all = Object.keys(parts).length;
  if (there && there < all) why.push(`${Object.entries(parts).filter(([, x]) => x).map(([k]) => k).join(", ")}, without ${Object.entries(parts).filter(([, x]) => !x).map(([k]) => k).join(", ")}`);
  return { is: why.length ? "half" : there ? "whole" : "absent", why };
}

// ------------------------------------------------------------------ the check of the judge

if (import.meta.main) {
  const r24 = JSON.parse(readFileSync(join(import.meta.dirname, "../evidence/turn-guard-r24.json"), "utf8")) as { repeats: Array<{ id: string; case: string; bootDump?: string }> };
  const saved = (id: string) => tablesOf(r24.repeats.find((r) => r.id === id)!.bootDump!);
  let bad = 0;
  const expect = (name: string, c: Case, t: Tables, want: Verdict["is"], o: Parameters<typeof verdict>[2] = {}) => {
    const v = verdict(c, t, o);
    if (v.is !== want) bad++;
    console.log(`${v.is === want ? "ok  " : "BAD "} ${name}: ${v.is}${v.is === want ? "" : `, not ${want}`}${v.why.length ? ` (${v.why.slice(0, 2).join("; ").replace(/\b(notes|wakes|ran)_\w{26}\b/g, "$1_…")})` : ""}`);
  };
  // The eight repeats R24 misjudged, as ../turn-guard-r24.md reads them.
  for (const [id, c, want] of [
    ["on/due/first/heap/0/0", "due", "absent"],
    ["on/due/mid/buffer/1/0", "due", "absent"],
    ["on/due/first/buffer/3/0", "due", "absent"],
    ["on/job/first/buffer/1/0", "job", "absent"],
    ["on/grouped/after/buffer/3/0", "grouped", "whole"],
    ["on/grouped/after/heap/6/0", "grouped", "whole"],
    ["on/import/after/buffer/3/0", "import", "whole"],
    ["on/import/after/buffer/5/0", "import", "whole"],
  ] as Array<[string, Case, Verdict["is"]]>) expect(`R24 ${id}`, c, saved(id), want);
  // The half-written states R24 saved, without the guard. `import`'s needs the epoch or the documents, which it had not.
  for (const [id, c] of [["off/due/first/heap/0/0", "due"], ["off/grouped/first/heap/0/0", "grouped"], ["off/job/first/heap/0/0", "job"], ["off/job/mid/heap/2/0", "job"]] as Array<[string, Case]>) expect(`R24 ${id}`, c, saved(id), "half");

  // Planted: a whole state built from a saved one, then each of its parts taken away or changed.
  const copy = (t: Tables) => structuredClone(t);
  const plant = (name: string, c: Case, t: Tables, o: Parameters<typeof verdict>[2], changes: Record<string, (t: Tables) => void>) => {
    expect(`planted ${name}, untouched`, c, t, "whole", o);
    for (const [what, f] of Object.entries(changes)) {
      const m = copy(t);
      f(m);
      expect(`planted ${name}, ${what}`, c, m, "half", o);
    }
  };
  const row = (id: string, ...fields: unknown[]) => [0, id, 0, ...fields];
  const record = (t: Tables, version: number, changes: unknown[]) => t._ember_changes!.push([version, version, 0, JSON.stringify(changes), null, null, null]);
  const open = (t: Tables) => void (t._ember_guard = [[1, 1]]);
  const openSlot = (t: Tables) => void (t._ember_changes![0]![6] = 1);
  const setMeta = (t: Tables, k: string, v: string) => void (t._ember_rt_meta = [...t._ember_rt_meta!.filter((r) => r[0] !== k), [k, v]]);

  const due = saved("on/due/first/heap/0/0");
  const ids = due.wakes!.map((r) => r[1] as string);
  for (const r of due.wakes!) [r[3], r[4]] = [null, 1];
  due.notes!.push(row("notes_woken", "woken", 3));
  due._ember_rt_meta = due._ember_rt_meta!.filter((r) => r[0] !== "due_inflight");
  record(due, 3, [...ids.map((id) => ({ id, after: { at: null, deliveries: 1 } })), { id: "notes_woken", after: { tag: "woken", n: 3 } }]);
  plant("due batch", "due", due, {}, {
    "one row undelivered": (t) => void ([t.wakes![0]![3], t.wakes![0]![4]] = [1, 0]),
    "one row delivered twice": (t) => void (t.wakes![1]![4] = 2),
    "no note": (t) => void t.notes!.pop(),
    "no change record": (t) => void t._ember_changes!.pop(),
    "the marker still there": (t) => setMeta(t, "due_inflight", JSON.stringify({ batches: 1, crashes: 0, items: [{ binding: "x", ids, size: 3 }] })),
    "a note that says two rows": (t) => void (t.notes!.at(-1)![4] = 2),
    "nothing but its change record": (t) => {
      for (const r of t.wakes!) [r[3], r[4]] = [1, 0];
      t.notes!.pop();
    },
    "a guard left open": open,
    "a slot left open": openSlot,
  });

  // The batch split after a crash: 2 rows, then the third.
  const split = copy(due);
  split._ember_changes!.pop();
  split.notes!.at(-1)![4] = 2;
  [split.wakes![2]![3], split.wakes![2]![4]] = [1, 0];
  record(split, 3, [...ids.map((id, i) => ({ id, after: i < 2 ? { at: null, deliveries: 1 } : { at: 1, deliveries: 0 } })), { id: "notes_woken", after: { tag: "woken", n: 2 } }]);
  expect("planted due batch, split, its first half done", "due", split, "some");
  const both = copy(split);
  [both.wakes![2]![3], both.wakes![2]![4]] = [null, 1];
  both.notes!.push(row("notes_woken2", "woken", 1));
  record(both, 4, [{ id: ids[2], after: { at: null, deliveries: 1 } }, { id: "notes_woken2", after: { tag: "woken", n: 1 } }]);
  plant("due batch, split", "due", both, {}, {
    "its second half without its note": (t) => void t.notes!.pop(),
    "its second half without its record": (t) => void t._ember_changes!.pop(),
    "its second half's row undelivered": (t) => void ([t.wakes![2]![3], t.wakes![2]![4]] = [1, 0]),
  });

  const imp = saved("on/import/after/buffer/3/0");
  const armed = copy(imp);
  armed.notes!.push(row("notes_gone", "gone", 0));
  for (let i = 1; i <= 3; i++) imp.notes!.push(row(`notes_i${i}`, "import", i));
  setMeta(imp, "epoch", "another");
  expect("planted import, before it", "import", armed, "absent", { armed, docs: 3 });
  plant("import", "import", imp, { armed, docs: 3 }, {
    "one document missing": (t) => void t.notes!.pop(),
    "no documents": (t) => void (t.notes = t.notes!.filter((r) => r[3] !== "import")),
    "no delete": (t) => void t.notes!.push(row("notes_gone", "gone", 0)),
    "the old epoch": (t) => setMeta(t, "epoch", String(meta(armed, "epoch"))),
    "a guard left open": open,
  });
  // R24's own half-written import: the delete, without documents or a new epoch.
  expect("R24 off/import/first/heap/0/0, with documents asked for", "import", saved("off/import/first/heap/0/0"), "half", { docs: 3 });

  const job = saved("on/job/first/buffer/1/0");
  const base = job.notes!.find((r) => r[3] === "base")!;
  base[4] = 1;
  job.ran!.push(row("ran_1", "job"));
  job.notes!.push(row("notes_job", "job", 1));
  job._jobs![0]![5] = "success";
  record(job, 3, [{ id: base[1], after: { tag: "base", n: 1 } }, { id: "ran_1", after: { tag: "job" } }, { id: "notes_job", after: { tag: "job", n: 1 } }]);
  plant("job", "job", job, {}, {
    "still pending": (t) => void (t._jobs![0]![5] = "pending"),
    "its update missing": (t) => void (t.notes!.find((r) => r[3] === "base")![4] = 0),
    "run twice": (t) => void t.ran!.push(row("ran_2", "job")),
    "no change record": (t) => void t._ember_changes!.pop(),
  });
  plant("group", "grouped", saved("on/grouped/after/heap/6/0"), {}, {
    "one row missing": (t) => void t.notes!.pop(),
    "one mutation without its record": (t) => void t.notes!.push(row("notes_x", "m9", 1)),
    "no change record": (t) => void t._ember_changes!.pop(),
  });
  console.log(bad ? `${bad} wrong` : "all as expected");
  process.exit(bad ? 1 : 0);
}
