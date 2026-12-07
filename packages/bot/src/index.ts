// Bot brain: picks ONE action for the seat whose turn it is. Uses only what that
// seat may know: its own rack plus the public table (discards, melds, gösterge).
import {
  buildSlots, canReplaceJoker, meldPoints, slotOf, extendTargets, faceValue, identityOf, isIslek, isOkeyTile, tryExtend,
  type Action, type HandState, type MatchState, type MeldContext, type PlayerHand, type Tile,
} from '@okey/engine';
import { bestPacking, candidates, idKey, leftoverPotential, pairsInfo, toInput, visibleCounts, type Cand } from './analyze';

export * from './analyze';

interface View {
  match: MatchState;
  hand: HandState;
  p: PlayerHand;
  seat: number;
  ctx: MeldContext;
  visible: Map<string, number>;
  seriesThr: number;
  pairsThr: number;
}

function view(match: MatchState, seat: number): View {
  const hand = match.hand!;
  const p = hand.players[seat];
  const ctx: MeldContext = { okey: hand.okey, gosterge: hand.gosterge, k3: match.settings.rules.k3 };
  const seen: Tile[] = [hand.gosterge, ...p.rack];
  for (const pile of hand.discards) for (const d of pile) seen.push(d.tile);
  for (const m of hand.melds) for (const mt of m.tiles) if (!mt.joker) seen.push(mt.tile);
  const k4 = match.settings.rules.k4;
  return {
    match, hand, p, seat, ctx, visible: visibleCounts(seen),
    seriesThr: k4 ? Math.max(101, hand.highestSeriesOpening + 1) : 101,
    pairsThr: k4 ? Math.max(5, hand.highestPairOpening + 1) : 5,
  };
}

const without = (rack: Tile[], ids: Iterable<number>) => { const s = new Set(ids); return rack.filter((t) => !s.has(t.id)); };

// ---------- opening plans ----------

/** Series opening from the rack, leaving at least one tile to discard. */
function seriesPlan(v: View, rack: Tile[], mustInclude: number | null): Cand[] | null {
  if (v.p.declaredPairs) return null;
  const pk = bestPacking(rack, v.ctx);
  let groups = pk.groups.slice();
  if (mustInclude !== null && !groups.some((g) => g.ids.includes(mustInclude))) return null;
  if (pk.leftover.length === 0) groups = trimForDiscard(v, groups, mustInclude);
  const total = groups.reduce((s, g) => s + g.points, 0);
  if (total < v.seriesThr) return null;
  if (mustInclude !== null && !groups.some((g) => g.ids.includes(mustInclude))) return null;
  const used = groups.reduce((s, g) => s + g.ids.length, 0);
  return used < rack.length ? groups : null;
}

/** Every tile is in a meld: shorten a long meld (or drop the cheapest) so one tile stays. */
function trimForDiscard(v: View, groups: Cand[], keep: number | null): Cand[] {
  const sorted = groups.slice().sort((a, b) => a.points - b.points);
  for (const g of sorted) {
    if (g.tiles.length < 4) continue;
    for (const cut of [g.tiles.length - 1, 0]) {
      if (keep !== null && g.tiles[cut].tile.id === keep) continue;
      const tiles = g.tiles.filter((_, i) => i !== cut);
      if (!buildSlots(g.kind, tiles, v.ctx)) continue;
      const pts = meldPoints(g.kind, tiles.map((t) => slotOf(t, v.ctx)));
      const shortened: Cand = { ...g, tiles, ids: tiles.map((t) => t.tile.id), points: pts };
      return groups.map((x) => (x === g ? shortened : x));
    }
  }
  const drop = sorted.find((g) => keep === null || !g.ids.includes(keep));
  return drop ? groups.filter((g) => g !== drop) : groups;
}

function pairsPlan(v: View, rack: Tile[], mustInclude: number | null): Cand[] | null {
  const pi = pairsInfo(rack, v.ctx);
  let pairs = pi.pairs.slice();
  const used = () => pairs.reduce((s, c) => s + c.ids.length, 0);
  if (used() >= rack.length) {
    const drop = pairs.slice().reverse().find((c) => mustInclude === null || !c.ids.includes(mustInclude));
    if (drop) pairs = pairs.filter((c) => c !== drop);
  }
  if (pairs.length < v.pairsThr || used() >= rack.length) return null;
  if (mustInclude !== null && !pairs.some((c) => c.ids.includes(mustInclude))) return null;
  return pairs;
}

function wantsPairs(v: View, rack: Tile[]): boolean {
  if (v.p.opened !== 'none') return v.p.opened === 'pairs';
  if (v.p.declaredPairs) return true;
  const pairs = pairsInfo(rack, v.ctx).pairs.length;
  if (pairs >= v.pairsThr) return true;
  if (pairs >= 4) return bestPacking(rack, v.ctx).points < 80;
  return false;
}

// ---------- using a specific tile ----------

function extendFor(v: View, t: Tile): Action | null {
  const limit = v.p.opened === 'pairs' ? 2 : Infinity;
  for (const target of extendTargets(v.hand, t, v.ctx.k3)) {
    const meld = v.hand.melds.find((m) => m.id === target.meldId)!;
    const key = `${meld.id}:${meld.kind === 'set' ? 'set' : target.end}`;
    if ((v.hand.extendsThisTurn[key] ?? 0) >= limit) continue;
    return { type: 'extend', meldId: meld.id, tileId: t.id, end: target.end };
  }
  return null;
}

function jokerExtend(v: View, t: Tile): Action | null {
  const limit = v.p.opened === 'pairs' ? 2 : Infinity;
  for (const meld of v.hand.melds) {
    if (meld.kind === 'pair') continue;
    for (const end of meld.kind === 'set' ? (['back'] as const) : (['back', 'front'] as const)) {
      const key = `${meld.id}:${meld.kind === 'set' ? 'set' : end}`;
      if ((v.hand.extendsThisTurn[key] ?? 0) >= limit) continue;
      if (tryExtend(meld, t, true, end, v.ctx)) return { type: 'extend', meldId: meld.id, tileId: t.id, joker: true, end };
    }
  }
  return null;
}

function pairOpenerSeat(v: View): number | null {
  const q = v.hand.players.find((x) => x.opened === 'pairs');
  return q ? q.seat : null;
}

/** A meld (run/set or pair, as allowed) from the rack that contains tile `id`. */
function meldWith(v: View, rack: Tile[], id: number): Action | null {
  if (v.p.opened === 'series') {
    const c = candidates(rack, v.ctx).filter((x) => x.ids.includes(id) && x.ids.length < rack.length).sort((a, b) => b.points - a.points)[0];
    if (c) return { type: 'layMeld', meld: toInput(c) };
  }
  const opener = v.p.opened === 'pairs' ? v.seat : pairOpenerSeat(v);
  if (opener !== null) {
    const pr = pairsInfo(rack, v.ctx).pairs.find((x) => x.ids.includes(id));
    if (pr && rack.length > 2) return { type: 'layMeld', meld: toInput(pr), areaSeat: opener };
  }
  return null;
}

function canUse(v: View, rack: Tile[], t: Tile): boolean {
  return !!extendFor(v, t) || !!meldWith(v, rack, t.id);
}

// ---------- draw phase ----------

function sideTakeable(v: View): Tile | null {
  const left = (v.seat + 3) % 4;
  const pile = v.hand.discards[left];
  const last = pile[pile.length - 1];
  if (!last || last.turnIndex !== v.hand.turnIndex - 1 || last.penalized) return null;
  const r = v.match.settings.rules;
  if (r.k1 && last.turnIndex < 4) return null;
  if (r.k5 && v.hand.players[left].declaredPairs && !v.p.declaredPairs) return null;
  return last.tile;
}

function wantSide(v: View, t: Tile): boolean {
  const rack = [...v.p.rack, t];
  if (isOkeyTile(t, v.hand.okey)) return v.p.opened === 'none' ? false : true;
  if (v.p.opened !== 'none') return canUse(v, rack, t);
  if (wantsPairs(v, v.p.rack)) return !!pairsPlan(v, rack, t.id);
  return !!seriesPlan(v, rack, t.id);
}

// ---------- evaluation for discards ----------

function evalRack(v: View, rack: Tile[], pairsMode: boolean): number {
  if (pairsMode) {
    const pi = pairsInfo(rack, v.ctx);
    let s = pi.pairs.length * 30;
    for (const t of pi.singles) {
      const seen = v.visible.get(idKey(identityOf(t, v.hand.okey))) ?? 0;
      s += seen >= 2 ? 0 : 3; // its twin is still out there
    }
    if (v.p.opened !== 'none') s -= rack.reduce((a, t) => a + faceValue(t, v.hand.okey), 0) * 0.5;
    return s;
  }
  const pk = bestPacking(rack, v.ctx);
  const pot = leftoverPotential(pk.leftover, v.ctx, v.visible);
  if (v.p.opened === 'none') return pk.points + pot * 0.9;
  const leftPts = pk.leftover.reduce((a, t) => a + (isOkeyTile(t, v.hand.okey) ? 0 : faceValue(t, v.hand.okey)), 0);
  return -leftPts + pot * 0.4;
}

function chooseDiscard(v: View): Tile {
  const rack = v.p.rack;
  const okey = v.hand.okey;
  if (v.p.opened !== 'none' && rack.length === 1) return rack[0];
  const stolen = new Set(v.p.stolen.map((s) => s.okeyTileId));
  let pool = rack.filter((t) => !stolen.has(t.id));
  if (v.p.sideObligation && v.p.sideTakenTileId !== null) pool = pool.filter((t) => t.id !== v.p.sideTakenTileId);
  const noOkey = pool.filter((t) => !isOkeyTile(t, okey));
  if (noOkey.length) pool = noOkey;
  const safe = pool.filter((t) => !isIslek(t, v.hand.melds, v.ctx));
  if (safe.length) pool = safe;
  if (pool.length === 0) pool = rack.slice();
  const pairsMode = wantsPairs(v, rack);
  let best = pool[0];
  let bestScore = -Infinity;
  const tried = new Set<string>();
  for (const t of pool) {
    const k = `${idKey(identityOf(t, okey))}:${isOkeyTile(t, okey)}`;
    if (tried.has(k)) continue; // identical tiles score the same
    tried.add(k);
    const fv = faceValue(t, okey);
    // unopened: keep high tiles for 101; opened: get rid of high tiles
    const tie = v.p.opened === 'none' ? -fv * 0.01 : fv * 0.05;
    const s = evalRack(v, without(rack, [t.id]), pairsMode) + tie;
    if (s > bestScore) { bestScore = s; best = t; }
  }
  return best;
}

// ---------- main ----------

export function decide(match: MatchState, seat: number): Action {
  const v = view(match, seat);
  const { hand, p } = v;
  const rack = p.rack;

  if (hand.phase === 'draw') {
    const side = sideTakeable(v);
    if (side && wantSide(v, side)) return { type: 'takeSide' };
    return { type: 'draw' };
  }

  const sideId = p.sideObligation && p.sideTakenTileId !== null && rack.some((t) => t.id === p.sideTakenTileId) ? p.sideTakenTileId : null;

  if (p.opened === 'none') {
    const pairsFirst = wantsPairs(v, rack);
    const plans = pairsFirst
      ? [() => ({ kind: 'pairs' as const, g: pairsPlan(v, rack, sideId) }), () => ({ kind: 'series' as const, g: seriesPlan(v, rack, sideId) })]
      : [() => ({ kind: 'series' as const, g: seriesPlan(v, rack, sideId) }), () => ({ kind: 'pairs' as const, g: pairsPlan(v, rack, sideId) })];
    for (const plan of plans) {
      const { kind, g } = plan();
      if (g) return { type: 'open', kind, melds: g.map(toInput) };
    }
    return { type: 'discard', tileId: chooseDiscard(v).id };
  }

  // 1. the side-taken tile must be laid this turn
  if (sideId !== null) {
    const t = rack.find((x) => x.id === sideId)!;
    const a = extendFor(v, t) ?? meldWith(v, rack, sideId);
    if (a) return a;
  }

  // 2. new melds
  if (p.opened === 'series') {
    const pk = bestPacking(rack, v.ctx);
    const groups = pk.leftover.length === 0 ? trimForDiscard(v, pk.groups, null) : pk.groups;
    const g = groups.slice().sort((a, b) => b.points - a.points).find((x) => x.ids.length < rack.length);
    if (g) return { type: 'layMeld', meld: toInput(g) };
  }
  const opener = p.opened === 'pairs' ? seat : pairOpenerSeat(v);
  if (opener !== null) {
    const pr = pairsInfo(rack, v.ctx).pairs.find((x) => x.ids.length < rack.length);
    if (pr) return { type: 'layMeld', meld: toInput(pr), areaSeat: opener };
  }

  // 3. işleme: highest tiles first
  if (rack.length > 1) {
    const byValue = rack.filter((t) => !isOkeyTile(t, hand.okey)).sort((a, b) => faceValue(b, hand.okey) - faceValue(a, hand.okey));
    for (const t of byValue) { const a = extendFor(v, t); if (a) return a; }
    if (rack.length <= 3) {
      for (const t of rack.filter((x) => isOkeyTile(x, hand.okey))) { const a = jokerExtend(v, t); if (a) return a; }
    }
  }

  // 4. okey çalma, only when the okey makes a better rack
  if (rack.length > 1 && p.stolen.length === 0) {
    const before = bestPacking(rack, v.ctx).points;
    for (const meld of hand.melds) {
      for (let i = 0; i < meld.tiles.length; i++) {
        const mt = meld.tiles[i];
        if (!mt.joker || !isOkeyTile(mt.tile, hand.okey)) continue;
        for (const t of rack) {
          if (!canReplaceJoker(meld, i, t, v.ctx)) continue;
          const after = bestPacking([...without(rack, [t.id]), mt.tile], v.ctx).points;
          if (after > before + faceValue(t, hand.okey)) return { type: 'stealOkey', meldId: meld.id, index: i, tileId: t.id };
        }
      }
    }
  }

  return { type: 'discard', tileId: chooseDiscard(v).id };
}

/** Plain discard used when a chosen action is rejected. */
export function fallbackDiscard(match: MatchState, seat: number): Action {
  const v = view(match, seat);
  if (v.hand.phase === 'draw') return { type: 'draw' };
  return { type: 'discard', tileId: chooseDiscard(v).id };
}

/** K9: should this seat shout "işlek" at the last discard? (public info only) */
export function shouldPressIslek(match: MatchState, seat: number): boolean {
  const hand = match.hand;
  if (!match.settings.rules.k9 || !hand || !hand.islekWindow) return false;
  const w = hand.islekWindow;
  if (w.seat === seat) return false;
  if (match.settings.mode === 'teams' && w.seat % 2 === seat % 2) return false;
  const pile = hand.discards[w.seat];
  const d = pile[pile.length - 1];
  if (!d || d.tile.id !== w.tileId) return false;
  const ctx: MeldContext = { okey: hand.okey, gosterge: hand.gosterge, k3: match.settings.rules.k3 };
  return isOkeyTile(d.tile, hand.okey) || isIslek(d.tile, hand.melds, ctx);
}
