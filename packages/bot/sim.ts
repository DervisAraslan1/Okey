// Bot-vs-bot simulation straight on the engine: npx tsx packages/bot/sim.ts [matches] [hands] [rules]
import { applyAction, DEFAULT_SETTINGS, EngineError, startMatch, type Action, type MatchState, type TableSettings } from '@okey/engine';
import { decide, fallbackDiscard, shouldPressIslek } from './src/index';

const matches = Number(process.argv[2] ?? 20);
const hands = Number(process.argv[3] ?? 9) as TableSettings['hands'];
const ruleList = (process.argv[4] ?? '').split(',').filter(Boolean);
const settings: TableSettings = {
  ...DEFAULT_SETTINGS, hands,
  rules: { ...DEFAULT_SETTINGS.rules, ...Object.fromEntries(ruleList.map((r) => [r, true])) },
};

const byReason: Record<string, { n: number; sum: number }> = {};
const stats = { hands: 0, finished: 0, deckOut: 0, pairsFinish: 0, eldenFinish: 0, okeyFinish: 0, errors: {} as Record<string, number>, logs: {} as Record<string, number>, opened: { series: 0, pairs: 0, none: 0 }, steps: 0, maxMs: 0, totalMs: 0, decisions: 0, scores: [] as number[] };

function run(seed: number) {
  let now = 1_000_000;
  let m: MatchState = startMatch(settings, [0, 1, 2, 3].map((i) => ({ uid: `b${i}`, name: `Bot${i}` })), seed, now);
  let guard = 0;
  const seenLog = new WeakSet<object>();
  while (m.status === 'playing' && guard++ < 20000) {
    const h = m.hand!;
    if (h.phase === 'finished') {
      const r = h.result!;
      stats.hands++;
      if (r.deckExhausted) stats.deckOut++; else { stats.finished++; if (r.finish!.pairs) stats.pairsFinish++; if (r.finish!.elden) stats.eldenFinish++; if (r.finish!.okey) stats.okeyFinish++; }
      for (const p of h.players) stats.opened[p.opened]++;
      now = m.nextHandAt ?? now;
      if (m.status === 'playing') m = applyAction(m, { type: 'nextHand' }, { now, seat: null });
      continue;
    }
    now += 1000;
    for (let s = 0; s < 4; s++) if (shouldPressIslek(m, s)) { applyAction(m, { type: 'pressIslek' }, { now, seat: s }); break; }
    const seat = h.turnSeat;
    const t0 = performance.now();
    let a: Action = decide(m, seat);
    const dt = performance.now() - t0;
    stats.decisions++; stats.totalMs += dt; stats.maxMs = Math.max(stats.maxMs, dt);
    try { applyAction(m, a, { now, seat }); }
    catch (e) {
      const code = e instanceof EngineError ? e.code : String(e);
      stats.errors[`${a.type}:${code}`] = (stats.errors[`${a.type}:${code}`] ?? 0) + 1;
      try { a = fallbackDiscard(m, seat); applyAction(m, a, { now, seat }); }
      catch { applyAction(m, { type: 'timeout' }, { now: h.turnDeadline + 1, seat: null }); }
    }
    stats.steps++;
    for (const e of m.log) if (!seenLog.has(e)) { seenLog.add(e); if (/^(penalty|bonus|info)/.test(e.key)) stats.logs[e.key] = (stats.logs[e.key] ?? 0) + 1; }
  }
  if (m.status !== 'finished') throw new Error('match stuck, seed ' + seed);
  for (const e of m.log) void e;
  stats.scores.push(...m.totals);
  for (const r of m.results) for (const x of r.seats) { const b = (byReason[x.reason] ??= { n: 0, sum: 0 }); b.n++; b.sum += x.total; }
  return m;
}

// count penalties from logs by wrapping: re-run log scan per hand is lossy (log capped), so count via results
for (let i = 0; i < matches; i++) {
  const m = run(1000 + i);
}
const avg = stats.scores.reduce((a, b) => a + b, 0) / stats.scores.length;
console.log(Object.fromEntries(Object.entries(byReason).map(([k, v]) => [k, `${v.n} el, ort ${Math.round(v.sum / v.n)}`])));
console.log(JSON.stringify({ ...stats, scores: undefined, avgMatchScore: Math.round(avg), avgMs: +(stats.totalMs / stats.decisions).toFixed(2), maxMs: +stats.maxMs.toFixed(1) }, null, 1));
