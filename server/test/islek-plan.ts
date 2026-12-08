// Bots play; whenever a player who has opened is in the act phase, the "İşle" plan is applied to
// the real engine first. Every planned extend must be accepted. Usage: npx tsx server/test/islek-plan.ts [matches]
import { applyAction, DEFAULT_SETTINGS, startMatch, type MatchState } from '@okey/engine';
import { decide, fallbackDiscard, toInput } from '@okey/bot';
import { bestPackingWith, planAll, planUses } from '../../web/src/islek';

let sideChecks = 0, sideFails = 0, openChecks = 0, openFails = 0, slowest = 0;
let applied = 0, plans = 0, chains = 0, fails = 0, lays = 0;
for (let i = 0; i < Number(process.argv[2] ?? 30); i++) {
  let now = 1_000_000;
  let m: MatchState = startMatch({ ...DEFAULT_SETTINGS, hands: 9 }, [0, 1, 2, 3].map((k) => ({ uid: `b${k}`, name: `B${k}` })), 500 + i, now);
  for (let guard = 0; m.status === 'playing' && guard < 20000; guard++) {
    const h = m.hand!;
    if (h.phase === 'finished') { now = m.nextHandAt ?? now; if (m.status === 'playing') m = applyAction(m, { type: 'nextHand' }, { now, seat: null }); continue; }
    now += 1000;
    const seat = h.turnSeat; const p = h.players[seat];
    if (h.phase === 'draw' && p.opened === 'none' && !p.declaredPairs) {
      const pile = h.discards[(seat + 3) % 4]; const top = pile[pile.length - 1];
      const ctx = { okey: h.okey, gosterge: h.gosterge, k3: m.settings.rules.k3 };
      if (top && !top.penalized && !top.returned) {
        const t0 = performance.now();
        const pk = bestPackingWith([...p.rack, top.tile], ctx, top.tile.id);
        slowest = Math.max(slowest, performance.now() - t0);
        if (pk.points >= 101 && pk.groups.some((g) => g.ids.includes(top.tile.id))) {
          const c = structuredClone(m); openChecks++;
          try {
            applyAction(c, { type: 'takeSide' }, { now, seat });
            applyAction(c, { type: 'open', kind: 'series', melds: pk.groups.map(toInput) }, { now, seat });
            if (c.hand!.players[seat].sideObligation) { openFails++; console.log('OPEN SIDE FAIL'); }
          } catch (e) { const msg = (e as Error).message; if (!/THRESHOLD/.test(msg)) { openFails++; console.log('OPEN THROW', msg); } }
        }
      }
    }
    if (h.phase === 'draw' && p.opened !== 'none') {
      const pile = h.discards[(seat + 3) % 4]; const top = pile[pile.length - 1];
      const ctx = { okey: h.okey, gosterge: h.gosterge, k3: m.settings.rules.k3 };
      if (top && !top.penalized && !top.returned && planUses(h.melds, [...p.rack, top.tile], p.opened, seat, ctx, top.tile.id)) {
        const c = structuredClone(m); sideChecks++;
        try {
          applyAction(c, { type: 'takeSide' }, { now, seat });
          const q = c.hand!.players[seat];
          for (const a of planAll(c.hand!.melds, q.rack, q.opened as 'series' | 'pairs', seat, ctx, q.sideTakenTileId)) applyAction(c, a, { now, seat });
          if (q.sideObligation) { sideFails++; console.log('SIDE FAIL', JSON.stringify(top.tile)); }
        } catch (e) { sideFails++; console.log('SIDE THROW', (e as Error).message); }
      }
    }
    if (h.phase === 'act' && p.opened !== 'none') {
      const plan = planAll(h.melds, p.rack, p.opened, seat, { okey: h.okey, gosterge: h.gosterge, k3: m.settings.rules.k3 }, p.sideObligation ? p.sideTakenTileId : null);
      if (plan.length) plans++;
      if (plan.length > 1) chains++;
      for (const a of plan) { try { applyAction(m, a, { now, seat }); applied++; if (a.type === 'layMeld') lays++; } catch (e) { fails++; console.log('FAIL', (e as Error).message, JSON.stringify(a)); } }
      if (p.rack.length < 1) { console.log('FAIL rack emptied'); fails++; }
    }
    try { applyAction(m, decide(m, seat), { now, seat }); }
    catch { try { applyAction(m, fallbackDiscard(m, seat), { now, seat }); } catch { applyAction(m, { type: 'timeout' }, { now: h.turnDeadline + 1, seat: null }); } }
  }
}
console.log({ plans, chains, applied, lays, fails, sideChecks, sideFails, openChecks, openFails, slowestMs: Math.round(slowest) });
process.exit(fails || sideFails || openFails ? 1 : 0);
