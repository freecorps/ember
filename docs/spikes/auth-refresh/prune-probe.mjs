// docs/design/auth-refresh.md §3.3 "Prune": run with `node docs/spikes/auth-refresh/prune-probe.mjs` (Node ≥ 22.5).
// The targeted re-check of revision 4 (finding N1), adapted to revision 5's rules.
// §3.3's fold and prune rules over node:sqlite, scaled: PAGE rows per page, EXACT exact pages, LIMIT folded pages
// removed per prune call (16 in the note), CAP folded pages kept in the spill (256 in the note), RET = feedRetention.
// rev4: the spill cap is enforced only by prune step 2 (absent here, it never binds), and step 3 deletes aged exact
//       pages whatever the spill holds.
// rev5: the fold trigger keeps at most CAP folded pages (CR-4820796306), and step 3 runs only when no folded page
//       remains (N1), so `[spill.from, floor)` never covers an exact page that was dropped without being folded.
import { DatabaseSync } from "node:sqlite";
const PAGE = 4, EXACT = 2, LIMIT = 1, CAP = 2, RET = 3600_000;

function mk(rule) {
  const db = new DatabaseSync(":memory:");
  const cap = rule === "rev5"
    ? `DELETE FROM folded WHERE n <= (SELECT max(n) FROM folded) - ${CAP};
       DELETE FROM spill WHERE seq < ${PAGE} * (SELECT min(n) FROM folded);`
    : "";
  db.exec(`CREATE TABLE inv(seq INTEGER PRIMARY KEY AUTOINCREMENT, k TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE spill(k TEXT PRIMARY KEY, seq INTEGER); CREATE INDEX spill_seq ON spill(seq);
    CREATE TABLE folded(n INTEGER PRIMARY KEY, max_at INTEGER);
    CREATE TRIGGER fold AFTER INSERT ON inv WHEN NEW.seq % ${PAGE} = 0 BEGIN
      INSERT INTO folded SELECT seq / ${PAGE}, max(at) FROM inv WHERE seq / ${PAGE} <= NEW.seq / ${PAGE} - ${EXACT} GROUP BY seq / ${PAGE};
      INSERT INTO spill SELECT k, max(seq) FROM inv WHERE seq / ${PAGE} <= NEW.seq / ${PAGE} - ${EXACT} GROUP BY k
        ON CONFLICT(k) DO UPDATE SET seq = max(seq, excluded.seq);
      DELETE FROM inv WHERE seq / ${PAGE} <= NEW.seq / ${PAGE} - ${EXACT};
      ${cap}
    END;`);
  return db;
}
const head = (db) => db.prepare("SELECT seq FROM sqlite_sequence WHERE name='inv'").get()?.seq ?? 0;
const floorOf = (db) => { const r = db.prepare("SELECT min(seq) m FROM inv").get().m; return r == null ? null : Math.floor(r / PAGE) * PAGE; };
const spillFrom = (db) => { const r = db.prepare("SELECT min(n) n FROM folded").get().n; return r == null ? null : r * PAGE; };
const foldedCount = (db) => db.prepare("SELECT count(*) c FROM folded").get().c;

function prune(db, now, rule) {
  // step 1, at most LIMIT folded pages per call
  const old = db.prepare("SELECT n FROM folded WHERE max_at < ? ORDER BY n LIMIT ?").all(now - RET, LIMIT);
  for (const { n } of old) db.prepare("DELETE FROM folded WHERE n = ?").run(n);
  const nmin = db.prepare("SELECT min(n) n FROM folded").get().n;
  if (nmin == null) db.exec("DELETE FROM spill"); else db.prepare("DELETE FROM spill WHERE seq < ?").run(nmin * PAGE);
  // step 3: exact pages other than page(head) whose newest row is older than RET; rev5 only once the spill is empty
  if (rule === "rev5" && foldedCount(db) > 0) return;
  const hp = Math.floor(head(db) / PAGE);
  for (const { p } of db.prepare(`SELECT seq / ${PAGE} p FROM inv GROUP BY p`).all())
    if (p !== hp && db.prepare(`SELECT max(at) m FROM inv WHERE seq / ${PAGE} = ?`).get(p).m < now - RET) db.prepare(`DELETE FROM inv WHERE seq / ${PAGE} = ?`).run(p);
}
// checks 7 + 8 for a grant {seq} and its keys; the spill filter is exact here (to = floor)
function check(db, g, keys) {
  const H = head(db), F = floorOf(db), from = spillFrom(db);
  if (g.seq > H) return "own point";
  if (F == null) return "feed-floor (no pages)";
  if (g.seq < F) {
    if (from == null || g.seq < from) return "feed-floor";
    for (const k of keys) if (db.prepare("SELECT 1 FROM spill WHERE k = ?").get(k)) return "spilled";
  }
  for (const k of keys) if (db.prepare("SELECT 1 FROM inv WHERE k = ? AND seq > ? AND seq <= ?").get(k, g.seq, H)) return "invalidated";
  return `MINT (floor ${F}, spill [${from}, ${F}), head ${H})`;
}
const ins = (db, k, at) => db.prepare("INSERT INTO inv(k, at) VALUES (?, ?)").run(k, at);
const KEYS = ["s:S", "u:U"];
const refused = (r) => !r.startsWith("MINT");
let failures = 0;
const expect = (label, r, ok) => { console.log(`${ok ? "ok  " : "FAIL"} ${label}: ${r}`); if (!ok) failures++; };

for (const rule of ["rev4", "rev5"]) {
  console.log(`--- ${rule}`);
  // A3-B1 (review A, round 3): the page that holds the head is never pruned
  { const db = mk(rule); ins(db, "u:x", 0); const g = { seq: head(db) }; ins(db, "s:S", 1000);
    prune(db, 1000 + RET + 60_000, rule); ins(db, "u:other", 1000 + RET + 61_000);
    expect("A3-B1 quiet hour, prune, one write", check(db, g, KEYS), refused(check(db, g, KEYS))); }
  // N1: a burst folds several pages; the revoked session's row sits in an exact page; past retention one prune call
  // removes LIMIT folded pages and (rev4) deletes the exact page as well
  { const db = mk(rule); let t = 0;
    while (head(db) < 2 * PAGE * 4 + 1) ins(db, "u:burst" + head(db), t++); // a burst: several pages folded
    const g = { seq: head(db) };                                            // grant established mid-burst
    ins(db, "s:S", t++);                                                    // the session is revoked
    while ((head(db) + 1) % PAGE !== 0) ins(db, "u:burst" + head(db), t++);
    ins(db, "u:last", t++); ins(db, "u:next", t++);                         // the head opens a new page; s:S stays exact
    const r0 = check(db, g, KEYS);
    expect(`N1 right after the revocation (folded pages: ${foldedCount(db)})`, r0, refused(r0));
    let now = t + RET + 1;
    prune(db, now, rule);
    const r1 = check(db, g, KEYS);
    expect(`N1 after one prune call past retention (folded pages left: ${foldedCount(db)})`, r1, rule === "rev4" ? !refused(r1) : refused(r1));
    // rev5: keep pruning once a minute until the spill drains; step 3 then runs, and the grant stays refused
    let calls = 1;
    while (rule === "rev5" && foldedCount(db) > 0) { now += 60_000; prune(db, now, rule); calls++; expect(`N1 prune call ${calls} (folded pages left: ${foldedCount(db)})`, check(db, g, KEYS), refused(check(db, g, KEYS))); }
    if (rule === "rev5") { now += 60_000; prune(db, now, rule); ins(db, "u:later", now); expect("N1 after the drain, step 3 and one more write", check(db, g, KEYS), refused(check(db, g, KEYS))); }
  }
  // CR-4820796306: a burst far over the cap; the fold trigger alone keeps the spill within CAP folded pages
  { const db = mk(rule); let t = 0;
    for (let i = 0; i < 40 * PAGE; i++) ins(db, "u:burst" + i, t++);
    const keys = db.prepare("SELECT count(*) c FROM spill").get().c;
    console.log(`${rule === "rev4" || foldedCount(db) <= CAP ? "ok  " : "FAIL"} cap: ${foldedCount(db)} folded pages, ${keys} spill keys after a 40-page burst with no prune (CAP ${CAP})`);
    if (rule === "rev5" && foldedCount(db) > CAP) failures++; }
}
// rev4 is expected to mint in N1 (the bug); every rev5 expectation is a refusal
console.log(failures ? `${failures} unexpected result(s)` : "all results as expected (rev4 mints in N1; rev5 keeps the revoked grant refused)");
process.exitCode = failures ? 1 : 0;
