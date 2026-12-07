// docs/design/auth-refresh.md §5 "DO-path share": run with `node docs/spikes/auth-refresh/iat-sim.mjs`.
// Review B (round 3)'s check-9 simulation, extended to the rules of revisions 3 and 4.
// 50 isolates refresh their snapshot when now - P.at > A/2 + j, j ~ U[0, A/4) (§3.4); every request goes to a random isolate.
// The feed head grows with DO time at `rate` rows/s (0 = quiet feed), so P.head = head(P.at).
// rev3: check 7 needs seq <= P.head (else feed-floor); check 9 needs floor((P.at - S)/1000) >= g.iat;
//       a DO renewal sets g = { seq: head(t), at: t, iat: floor(t/1000) }.
// rev4 (D-b17): E = P.head >= g.seq ? { head: P.head, at: max(P.at, g.at) } : { head: g.seq, at: g.at };
//       mint iff now - E.at <= A; iat' = floor((E.at - S)/1000) >= g.iat; new grant { seq: E.head, at: E.at, iat: iat' };
//       a (non-fresh) DO renewal sets g = { seq: head(t), at: t, iat: floor((t - S)/1000) }.
const A = 10_000, S = 1_000, ISOLATES = 50, SESSIONS = 200;
function run(rule, rate, intervalMs, durMs) {
  const head = (t) => Math.floor((t * rate) / 1000);
  const iso = Array.from({ length: ISOLATES }, () => ({ at: -Math.random() * A / 2, thr: A / 2 + Math.random() * A / 4 }));
  const grants = Array.from({ length: SESSIONS }, () => null);
  let worker = 0, doPath = 0, first = 0, floorF = 0, behind = 0, stale = 0;
  for (let t = 0; t < durMs; t += 10) {
    for (const i of iso) if (t - i.at > i.thr) { i.at = t; i.thr = A / 2 + Math.random() * A / 4; }
    for (let s = 0; s < SESSIONS; s++) {
      if (Math.floor((t + s * 37) / intervalMs) === Math.floor((t + s * 37 - 10) / intervalMs)) continue;
      const g = grants[s];
      const i = iso[Math.floor(Math.random() * ISOLATES)];
      const P = { head: head(i.at), at: i.at };
      let ok = false;
      if (g && rule === "rev3") {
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
  return { rule, rate, intervalMs, doShare: (doPath / (worker + doPath) * 100).toFixed(1) + "%", doPath, first, firstOnly: doPath === first, floorF, behind, stale };
}
for (const rule of ["rev3", "rev4"]) for (const rate of [23, 0])
  for (const iv of [300, 1000, 3000, 6000, 10000, 15000, 30000, 270000]) console.log(JSON.stringify(run(rule, rate, iv, iv > 30000 ? 1_200_000 : 120_000)));
