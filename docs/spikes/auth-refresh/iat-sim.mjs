// docs/design/auth-refresh.md §5 "DO-path share": run with `node docs/spikes/auth-refresh/iat-sim.mjs`.
// Review B (round 3)'s check-9 simulation, extended to the rules of revisions 3, 4 and 5.
//
// 50 isolates and one colo cache. Isolates run code only when a request arrives (Workers have no timers between
// requests), so the snapshot refresh of §3.4 is request-driven: a request that finds `now - P.at > A/2 + j`
// (j ~ U[0, A/4), redrawn per refresh) starts the isolate's single-flight refresh.
// - Background refresh (P still within A): the request decides on the old P; the refresh reads the colo entry
//   (used when newer than P and within the new threshold), else the DO (which also re-puts the colo entry).
// - Stale P (older than A): rev3 and rev4 send the request to the DO path (`feed-stale`) and refresh in the
//   background; rev5 (D-b20) makes the request wait for the refresh, like a cold isolate (D-b11), then decide.
//   A wait costs COLO_MS when the colo entry is usable, COLO_MS + DO_MS when it is not (assumed latencies).
// Every request goes to a random isolate; session s refreshes every `intervalMs`, its phase spread uniformly over
// the interval. The feed head grows with DO time at `rate` rows/s (0 = quiet feed), so P.head = head(P.at).
// rev3: check 7 needs seq <= P.head (else feed-floor); check 9 needs floor((P.at - S)/1000) >= g.iat;
//       a DO renewal sets g = { seq: head(t), at: t, iat: floor(t/1000) }.
// rev4/rev5 (D-b17): E = P.head >= g.seq ? { head: P.head, at: max(P.at, g.at) } : { head: g.seq, at: g.at };
//       mint iff now - E.at <= A; iat' = floor((E.at - S)/1000) >= g.iat; new grant { seq: E.head, at: E.at, iat: iat' };
//       a (non-fresh) DO renewal sets g = { seq: head(t), at: t, iat: floor((t - S)/1000) }.
// Not modelled: slides, reconfirmations, claims-version rollouts, revocations (each a DO renewal the note states),
// and fetch latency: every refresh's answer (background or D-b20 wait) is adopted at once, so requests that
// would join an in-flight fetch are not modelled, and a DO answer reaches the colo cache at once (two stale
// isolates cannot both miss it). The wait share is a lower bound, the DO-read share is not bounded either way,
// and the DO-path share is unaffected (auth-refresh.md §5, "What the simulation leaves out"; measured in b6).
const A = 10_000, S = 1_000, ISOLATES = 50, SESSIONS = 200, TICK = 10, COLO_MS = 10, DO_MS = 100;

function prng(seed) { // mulberry32: runs are reproducible
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function run(rule, rate, intervalMs, durMs, seed = 217) {
  const rnd = prng(seed);
  const head = (t) => Math.floor((t * rate) / 1000);
  const thr = () => A / 2 + rnd() * A / 4;
  const iso = Array.from({ length: ISOLATES }, () => ({ at: -rnd() * A / 2, thr: thr() }));
  const colo = { at: -A };
  const phase = Array.from({ length: SESSIONS }, (_, s) => Math.floor((s * intervalMs) / SESSIONS / TICK) * TICK);
  const grants = Array.from({ length: SESSIONS }, () => null);
  let requests = 0, worker = 0, doPath = 0, first = 0, floorF = 0, behind = 0, stale = 0;
  let waits = 0, waitsDO = 0, waitMs = 0, feedReadsDO = 0;
  const refresh = (i, t) => { // returns the wait it would cost
    const next = thr();
    i.thr = next;
    if (colo.at > i.at && t - colo.at <= next) { i.at = colo.at; return COLO_MS; }
    feedReadsDO++; colo.at = t; i.at = t;
    return COLO_MS + DO_MS;
  };
  for (let t = 0; t < durMs; t += TICK) {
    for (let s = 0; s < SESSIONS; s++) {
      if ((t - phase[s]) % intervalMs !== 0 || t < phase[s]) continue;
      requests++;
      const g = grants[s];
      const i = iso[Math.floor(rnd() * ISOLATES)];
      if (rule === "rev5" && t - i.at > A) { // D-b20: stale snapshot, wait for the coalesced refresh
        const w = refresh(i, t);
        waits++; waitMs += w; if (w > COLO_MS) waitsDO++;
      }
      const P = { head: head(i.at), at: i.at };
      const fresh = t - P.at <= A;
      if (t - i.at > i.thr) refresh(i, t); // background: this request keeps the old P
      let ok = false;
      if (g && !fresh) stale++;
      else if (g && rule === "rev3") {
        if (g.seq > P.head) floorF++;
        else { const iw = Math.floor((P.at - S) / 1000); if (iw >= g.iat) { g.seq = P.head; g.iat = iw; ok = true; } else behind++; }
      } else if (g) {
        const E = P.head >= g.seq ? { head: P.head, at: Math.max(P.at, g.at) } : { head: g.seq, at: g.at };
        if (t - E.at > A) stale++;
        else { const iw = Math.floor((E.at - S) / 1000); if (iw >= g.iat) { Object.assign(g, { seq: E.head, at: E.at, iat: iw }); ok = true; } else behind++; }
      }
      if (ok) { worker++; continue; }
      doPath++; if (!g) first++;
      grants[s] = { seq: head(t), at: t, iat: rule === "rev3" ? Math.floor(t / 1000) : Math.floor((t - S) / 1000) };
    }
  }
  const pct = (x) => (x / requests * 100).toFixed(1) + "%";
  return {
    rule, rate, intervalMs, doShare: pct(doPath), doPath, first, firstOnly: doPath === first, floorF, behind, stale,
    waitShare: pct(waits), waitsNeedingDO: waits ? (waitsDO / waits * 100).toFixed(0) + "%" : "-",
    meanWaitMs: waits ? +(waitMs / waits).toFixed(0) : 0, feedReadsDO,
  };
}

for (const rule of ["rev3", "rev4", "rev5"]) for (const rate of [23, 0])
  for (const iv of [300, 1000, 3000, 6000, 10000, 15000, 30000, 270000]) console.log(JSON.stringify(run(rule, rate, iv, iv > 30000 ? 1_200_000 : 120_000)));
