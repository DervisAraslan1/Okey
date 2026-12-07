// "İşle": which tiles in hand can go onto the table now, in an order the engine accepts.
import { isOkeyTile, tryExtend, type Action, type Meld, type MeldContext, type Tile } from '@okey/engine';

/** Every non-okey tile that extends a meld, chained (12 before 13 on 9-10-11). One tile is always
 * kept back to discard. Opened with pairs: at most 2 tiles per meld end per turn (engine rule). */
export function planIslek(tableMelds: readonly Meld[], rack: readonly Tile[], openedPairs: boolean, ctx: MeldContext): Action[] {
  const melds: Meld[] = tableMelds.map((m) => ({ ...m, tiles: m.tiles.slice() }));
  const left = rack.filter((t) => !isOkeyTile(t, ctx.okey));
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
