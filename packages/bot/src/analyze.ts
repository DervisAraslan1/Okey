// Rack analysis: candidate melds, exact best packing, pairs, and leftover potential.
import {
  COLORS, buildSlots, identityOf, isGostergeTwin, isOkeyTile, meldPoints, slotOf,
  type Color, type MeldContext, type MeldInput, type MeldKind, type Tile, type TileIdentity,
} from '@okey/engine';

export interface Cand {
  kind: MeldKind;
  tiles: { tile: Tile; joker: boolean }[];
  ids: number[];
  points: number;
  mask: number; // bit i = rack index i
}

export interface Packing { points: number; groups: Cand[]; leftover: Tile[] }

export const idKey = (id: TileIdentity) => `${id.color}${id.number}`;

export function toInput(c: { kind: MeldKind; tiles: { tile: Tile; joker: boolean }[] }): MeldInput {
  return { kind: c.kind, tiles: c.tiles.map((t) => (t.joker ? { tileId: t.tile.id, joker: true } : { tileId: t.tile.id })) };
}

/** All runs and sets (okeys as jokers) that can be built from the rack. */
export function candidates(rack: Tile[], ctx: MeldContext): Cand[] {
  const okeyIdx: number[] = [];
  const byColorNum = new Map<string, Map<number, number[]>>();
  const byNumColor = new Map<number, Map<string, number[]>>();
  rack.forEach((t, i) => {
    if (isOkeyTile(t, ctx.okey)) { okeyIdx.push(i); return; }
    const id = identityOf(t, ctx.okey);
    const cm = byColorNum.get(id.color) ?? byColorNum.set(id.color, new Map()).get(id.color)!;
    (cm.get(id.number) ?? cm.set(id.number, []).get(id.number)!).push(i);
    const nm = byNumColor.get(id.number) ?? byNumColor.set(id.number, new Map()).get(id.number)!;
    (nm.get(id.color) ?? nm.set(id.color, []).get(id.color)!).push(i);
  });
  const out: Cand[] = [];
  const seen = new Set<string>();
  const add = (kind: MeldKind, idx: number[], jokerFlags: boolean[]) => {
    const tiles = idx.map((i, k) => ({ tile: rack[i], joker: jokerFlags[k] }));
    const built = buildSlots(kind, tiles, ctx);
    if (!built) return;
    const mask = idx.reduce((m, i) => m | (1 << i), 0);
    const points = meldPoints(kind, built.map((x) => slotOf(x, ctx)));
    const key = `${kind}:${mask}:${points}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ kind, tiles: built.map((b) => ({ tile: b.tile, joker: b.joker })), ids: idx.map((i) => rack[i].id), points, mask });
  };

  // runs
  for (const color of COLORS) {
    const byNum = byColorNum.get(color);
    if (!byNum) continue;
    for (const variant of [0, 1]) {
      for (let a = 1; a <= 11; a++) {
        const idx: number[] = []; const jok: boolean[] = [];
        let used = 0; let real = 0;
        for (let x = a; x <= 13; x++) {
          const copies = byNum.get(x);
          if (copies && copies.length) { idx.push(copies[Math.min(variant, copies.length - 1)]); jok.push(false); real++; }
          else { if (used >= okeyIdx.length) break; idx.push(okeyIdx[used++]); jok.push(true); }
          if (idx.length >= 3 && real > 0) add('run', idx.slice(), jok.slice());
        }
      }
    }
  }
  // sets
  for (const [, colorMap] of byNumColor) {
    const colors = [...colorMap.keys()];
    for (const variant of [0, 1]) {
      const pick = colors.map((c) => { const l = colorMap.get(c)!; return l[Math.min(variant, l.length - 1)]; });
      const n = pick.length;
      for (let sub = 1; sub < 1 << n; sub++) {
        const idx = pick.filter((_, k) => sub & (1 << k));
        for (let j = 0; j <= Math.min(2, okeyIdx.length); j++) {
          const size = idx.length + j;
          if (size < 3 || size > 4) continue;
          const all = [...idx, ...okeyIdx.slice(0, j)];
          add('set', all, all.map((_, k) => k >= idx.length));
        }
      }
    }
  }
  return out;
}

/** Exact maximum-points set of disjoint melds. */
export function bestPacking(rack: Tile[], ctx: MeldContext, cands = candidates(rack, ctx)): Packing {
  const n = rack.length;
  const byTile: number[][] = Array.from({ length: n }, () => []);
  cands.forEach((c, ci) => { for (let i = 0; i < n; i++) if (c.mask & (1 << i)) byTile[i].push(ci); });
  const memo = new Map<number, { points: number; chosen: number[] }>();
  const full = n >= 31 ? -1 : (1 << n) - 1;
  const solve = (used: number): { points: number; chosen: number[] } => {
    if (used === full) return { points: 0, chosen: [] };
    const hit = memo.get(used);
    if (hit) return hit;
    let i = 0;
    while (i < n && used & (1 << i)) i++;
    if (i >= n) return { points: 0, chosen: [] };
    let best = solve(used | (1 << i));
    for (const ci of byTile[i]) {
      const c = cands[ci];
      if (c.mask & used) continue;
      const r = solve(used | c.mask);
      if (r.points + c.points > best.points) best = { points: r.points + c.points, chosen: [ci, ...r.chosen] };
    }
    memo.set(used, best);
    return best;
  };
  const res = n <= 30 ? solve(0) : { points: 0, chosen: [] };
  const groups = res.chosen.map((ci) => cands[ci]);
  const usedIds = new Set(groups.flatMap((g) => g.ids));
  return { points: res.points, groups, leftover: rack.filter((t) => !usedIds.has(t.id)) };
}

export interface PairsInfo { pairs: Cand[]; singles: Tile[]; wild: Tile[] }

/** Pairs available in the rack (okeys / K3 gösterge twins pair up singles). */
export function pairsInfo(rack: Tile[], ctx: MeldContext): PairsInfo {
  const wild: Tile[] = [];
  const groups = new Map<string, Tile[]>();
  for (const t of rack) {
    if (isOkeyTile(t, ctx.okey) || (ctx.k3 && isGostergeTwin(t, ctx.gosterge))) { wild.push(t); continue; }
    const k = idKey(identityOf(t, ctx.okey));
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(t);
  }
  const pairs: Cand[] = [];
  const singles: Tile[] = [];
  const mk = (a: { tile: Tile; joker: boolean }, b: { tile: Tile; joker: boolean }): Cand | null => {
    const built = buildSlots('pair', [a, b], ctx);
    if (!built) return null;
    const pts = meldPoints('pair', built.map((x) => slotOf(x, ctx)));
    return { kind: 'pair', tiles: built.map((x) => ({ tile: x.tile, joker: x.joker })), ids: [a.tile.id, b.tile.id], points: pts, mask: 0 };
  };
  for (const g of groups.values()) {
    for (let i = 0; i + 1 < g.length; i += 2) { const c = mk({ tile: g[i], joker: false }, { tile: g[i + 1], joker: false }); if (c) pairs.push(c); }
    if (g.length % 2) singles.push(g[g.length - 1]);
  }
  // highest singles get the wildcards
  const sortedSingles = singles.slice().sort((a, b) => identityOf(b, ctx.okey).number - identityOf(a, ctx.okey).number);
  const wildLeft = wild.slice();
  const rest: Tile[] = [];
  for (const s of sortedSingles) {
    const w = wildLeft.shift();
    if (!w) { rest.push(s); continue; }
    const c = mk({ tile: s, joker: false }, { tile: w, joker: true });
    if (c) pairs.push(c); else { rest.push(s); wildLeft.unshift(w); }
  }
  while (wildLeft.length >= 2) { const a = wildLeft.shift()!; const b = wildLeft.shift()!; const c = mk({ tile: a, joker: true }, { tile: b, joker: true }); if (c) pairs.push(c); }
  return { pairs, singles: rest, wild: wildLeft };
}

/** How many copies of each identity are visible to this player (table + own rack). */
export function visibleCounts(tiles: Tile[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of tiles) {
    if (t.color === 'fake') continue;
    const k = idKey({ color: t.color as Color, number: t.number });
    m.set(k, (m.get(k) ?? 0) + 1);
  }
  return m;
}

/** Potential of leftover tiles: half-built runs/sets whose missing tile is still alive. */
export function leftoverPotential(left: Tile[], ctx: MeldContext, visible: Map<string, number>): number {
  const alive = (c: Color, n: number) => n >= 1 && n <= 13 && (visible.get(`${c}${n}`) ?? 0) < 2;
  const ids = left.filter((t) => !isOkeyTile(t, ctx.okey)).map((t) => ({ t, id: identityOf(t, ctx.okey) }));
  const best = new Map<number, number>();
  for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
    const a = ids[i].id; const b = ids[j].id;
    let w = 0;
    if (a.color === b.color) {
      const lo = Math.min(a.number, b.number); const hi = Math.max(a.number, b.number);
      if (hi - lo === 1 && (alive(a.color, lo - 1) || alive(a.color, hi + 1))) w = (lo + hi) * 0.5 + 3;
      else if (hi - lo === 2 && alive(a.color, lo + 1)) w = (lo + hi) * 0.4 + 2;
    } else if (a.number === b.number) {
      const missing = COLORS.filter((c) => c !== a.color && c !== b.color);
      if (missing.some((c) => alive(c, a.number))) w = a.number * 0.6 + 2;
    }
    if (w > (best.get(i) ?? 0)) best.set(i, w);
    if (w > (best.get(j) ?? 0)) best.set(j, w);
  }
  let s = 0;
  for (const v of best.values()) s += v;
  return s / 2;
}
