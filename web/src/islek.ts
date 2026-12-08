// "İşle": which tiles in hand can go onto the table now, in an order the engine accepts.
import { isOkeyTile, tryExtend, type Action, type Meld, type MeldContext, type Tile } from '@okey/engine';
import { bestPacking, candidates, pairsInfo, toInput, type Packing } from '@okey/bot';

/** Every non-okey tile that extends a meld, chained (12 before 13 on 9-10-11). One tile is always
 * kept back to discard. Opened with pairs: at most 2 tiles per meld end per turn (engine rule). */
export function planIslek(tableMelds: readonly Meld[], rack: readonly Tile[], openedPairs: boolean, ctx: MeldContext, first: number | null = null): Action[] {
  const melds: Meld[] = tableMelds.map((m) => ({ ...m, tiles: m.tiles.slice() }));
  // the side-taken tile goes first, so a twin of it cannot take its place at the meld end
  const left = rack.filter((t) => !isOkeyTile(t, ctx.okey)).sort((a, b) => Number(b.id === first) - Number(a.id === first));
  let inHand = rack.length;
  const used: Record<string, number> = {};
  const out: Action[] = [];
  for (let again = true; again && inHand > 1;) {
    again = false;
    for (const t of left.slice()) {
      if (inHand <= 1) break;
      let done = false;
      for (const m of melds) {
        if (m.kind === 'pair') continue;
        for (const end of (m.kind === 'run' ? ['back', 'front'] : ['back']) as ('front' | 'back')[]) {
          const key = `${m.id}:${m.kind === 'set' ? 'set' : end}`;
          if (openedPairs && (used[key] ?? 0) >= 2) continue;
          const nt = tryExtend(m, t, false, end, ctx);
          if (nt) { m.tiles = nt; used[key] = (used[key] ?? 0) + 1; out.push({ type: 'extend', meldId: m.id, tileId: t.id, end }); done = true; break; }
        }
        if (done) break;
      }
      if (done) { left.splice(left.indexOf(t), 1); inHand--; again = true; }
    }
  }
  return out;
}

/** "İndir ve işle": first lay every whole meld still in hand (runs/sets after a series opening, pairs after a
 * pairs opening), then every işlek tile. The okey stays out of melds, except when it is the only way to use a
 * tile taken from the side (that tile must be used this turn or it costs 101). One tile always stays to discard. */
export function planAll(tableMelds: readonly Meld[], rack: readonly Tile[], opened: 'series' | 'pairs', mySeat: number, ctx: MeldContext, mustUse: number | null = null): Action[] {
  const pack = (tiles: Tile[]) => (opened === 'series' ? bestPacking(tiles, ctx).groups : pairsInfo(tiles, ctx).pairs);
  const has = (g: { tiles: { tile: Tile }[] }, id: number | null) => id !== null && g.tiles.some((x) => x.tile.id === id);
  const plain = rack.filter((t) => !isOkeyTile(t, ctx.okey));
  let groups = pack(plain);
  if (mustUse !== null && !groups.some((g) => has(g, mustUse)) && !extendsSomething(tableMelds, rack.find((t) => t.id === mustUse), ctx)) {
    const withOkey = pack(rack.slice()).find((g) => has(g, mustUse));
    if (withOkey) {
      const used = new Set(withOkey.tiles.map((x) => x.tile.id));
      groups = [withOkey, ...pack(plain.filter((t) => !used.has(t.id)))];
    }
  }
  // the side tile's meld first, then the biggest; keep one tile back to discard
  groups = groups.slice().sort((a, b) => Number(has(b, mustUse)) - Number(has(a, mustUse)) || b.tiles.length - a.tiles.length);
  let used = 0; const take: typeof groups = [];
  for (const g of groups) { if (rack.length - used - g.tiles.length >= 1) { take.push(g); used += g.tiles.length; } }
  const out: Action[] = take.map((g) => (opened === 'pairs' ? { type: 'layMeld', meld: toInput(g), areaSeat: mySeat } : { type: 'layMeld', meld: toInput(g) }) as Action);
  const laid = new Set(take.flatMap((g) => g.tiles.map((x) => x.tile.id)));
  return out.concat(planIslek(tableMelds, rack.filter((t) => !laid.has(t.id)), opened === 'pairs', ctx, mustUse));
}

function extendsSomething(melds: readonly Meld[], t: Tile | undefined, ctx: MeldContext): boolean {
  if (!t) return false;
  return melds.some((m) => m.kind !== 'pair' && (tryExtend(m, t, false, 'back', ctx) || (m.kind === 'run' && tryExtend(m, t, false, 'front', ctx))));
}

/** Would "İndir ve işle" use this tile (just taken from the side) this turn? */
export function planUses(tableMelds: readonly Meld[], rack: readonly Tile[], opened: 'series' | 'pairs', mySeat: number, ctx: MeldContext, id: number): boolean {
  return planAll(tableMelds, rack, opened, mySeat, ctx, id).some((a) =>
    (a.type === 'extend' && a.tileId === id) || (a.type === 'layMeld' && a.meld.tiles.some((x) => x.tileId === id)));
}

/** Best packing that is forced to use tile `id` (the side-taken tile). Falls back to the plain best packing
 * when no meld can hold it. */
export function bestPackingWith(tiles: Tile[], ctx: MeldContext, id: number | null): Packing {
  const free = bestPacking(tiles, ctx);
  if (id === null || free.groups.some((g) => g.ids.includes(id))) return free;
  let best: Packing | null = null;
  for (const c of candidates(tiles, ctx)) {
    if (!c.ids.includes(id)) continue;
    const rest = bestPacking(tiles.filter((t) => !c.ids.includes(t.id)), ctx);
    const pts = c.points + rest.points;
    if (!best || pts > best.points) best = { points: pts, groups: [c, ...rest.groups], leftover: rest.leftover };
  }
  return best ?? free;
}
