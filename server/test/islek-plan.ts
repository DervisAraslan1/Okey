// Bots play; whenever a player who has opened is in the act phase, the "İşle" plan is applied to
// the real engine first. Every planned extend must be accepted. Usage: npx tsx server/test/islek-plan.ts [matches]
import { applyAction, DEFAULT_SETTINGS, startMatch, type MatchState } from '@okey/engine';
import { decide, fallbackDiscard } from '@okey/bot';
import { planIslek } from '../../web/src/islek';

let applied = 0, plans = 0, chains = 0, fails = 0;
for (let i = 0; i < Number(process.argv[2] ?? 30); i++) {
  let now = 1_000_000;
  let m: MatchState = startMatch({ ...DEFAULT_SETTINGS, hands: 9 }, [0, 1, 2, 3].map((k) => ({ uid: `b${k}`, name: `B${k}` })), 500 + i, now);
  for (let guard = 0; m.status === 'playing' && guard < 20000; guard++) {
    const h = m.hand!;
    if (h.phase === 'finished') { now = m.nextHandAt ?? now; if (m.status === 'playing') m = applyAction(m, { type: 'nextHand' }, { now, seat: null }); continue; }
    now += 1000;
    const seat = h.turnSeat; const p = h.players[seat];
    if (h.phase === 'act' && p.opened !== 'none') {
      const plan = planIslek(h.melds, p.rack, p.opened === 'pairs', { okey: h.okey, gosterge: h.gosterge, k3: m.settings.rules.k3 });
      if (plan.length) plans++;
      if (plan.length > 1) chains++;
      for (const a of plan) { try { applyAction(m, a, { now, seat }); applied++; } catch (e) { fails++; console.log('FAIL', (e as Error).message, JSON.stringify(a)); } }
      if (p.rack.length < 1) { console.log('FAIL rack emptied'); fails++; }
    }
    try { applyAction(m, decide(m, seat), { now, seat }); }
    catch { try { applyAction(m, fallbackDiscard(m, seat), { now, seat }); } catch { applyAction(m, { type: 'timeout' }, { now: h.turnDeadline + 1, seat: null }); } }
  }
}
console.log({ plans, chains, applied, fails });
process.exit(fails ? 1 : 0);
