// The player's ıstaka: 2 rows of slots, free arrangement, drag & drop, selection.
import { bestPackingWith } from './islek';
import { faceValue, identityOf, isOkeyTile, type MeldContext, type Tile, type TileIdentity } from '@okey/engine';
import { bestPacking, pairsInfo } from '@okey/bot';
import { el, tileEl, vibrate } from './util';

export const COLS = 15;
export const ROWS = 2;
const N = COLS * ROWS;
const COLOR_ORDER: Record<string, number> = { red: 0, yellow: 1, blue: 2, black: 3 };

export interface DropTarget { kind: 'slot'; index: number }
export interface RackHandlers {
  onDiscard(id: number): void;
  onMeld(id: number, meldId: string, side: 'front' | 'back', meldTileIndex: number | null): void;
  onSelect(): void;
  /** Dropped on the table outside any meld: lay it where it fits (auto işleme). */
  onBoard(id: number): void;
  /** Double tap on a rack tile. */
  onDouble(id: number): void;
  /** Is this run of rack tiles a valid meld (per/çift)? Used to drag a whole meld by its last tile. */
  isMeld(tiles: Tile[]): boolean;
  /** Is it the moment to throw a tile (my turn, after drawing)? Then a drop anywhere off the rack and board throws it. */
  canDiscard(): boolean;
  /** A whole meld dragged from the rack onto the table. */
  onLayGroup(ids: number[]): void;
}

export class Rack {
  readonly root = el('div', { class: 'rack' });
  slots: (number | null)[] = new Array(N).fill(null);
  tiles = new Map<number, Tile>();
  selected = new Set<number>();
  okey: TileIdentity | null = null;
  hintIds = new Set<number>();
  private key = '';
  private dragging = false;
  /** Slot the player dragged the deck/side tile onto, used when the drawn tile arrives. */
  pendingSlot: number | null = null;
  /** Where a drawn tile flies in from (deck or side pile), for the arrival animation. */
  flyFrom: DOMRect | null = null;
  private fresh = new Set<number>();
  private pendingRender = false;

  constructor(private h: RackHandlers) {}

  /** Bring the arrangement in line with the server's rack. */
  sync(rack: Tile[], key: string, okey: TileIdentity) {
    this.okey = okey;
    if (key !== this.key) {
      this.key = key;
      this.tiles = new Map(rack.map((t) => [t.id, t]));
      this.selected.clear();
      const saved = this.load();
      if (saved) {
        const seen = new Set<number>();
        this.slots = saved.map((x) => (x !== null && this.tiles.has(x) && !seen.has(x) && seen.add(x) ? x : null));
        for (const t of rack) if (!seen.has(t.id)) this.place(t.id);
      } else this.sortColor();
    } else {
      const ids = new Set(rack.map((t) => t.id));
      this.slots = this.slots.map((s) => (s !== null && ids.has(s) ? s : null));
      for (const id of [...this.selected]) if (!ids.has(id)) this.selected.delete(id);
      const placed = new Set(this.slots.filter((s): s is number => s !== null));
      for (const t of rack) {
        this.tiles.set(t.id, t);
        if (!placed.has(t.id)) { this.place(t.id); this.fresh.add(t.id); }
      }
      for (const id of [...this.tiles.keys()]) if (!ids.has(id)) this.tiles.delete(id);
    }
    this.save();
    this.render();
  }

  /** A new tile goes where the player dropped it, else into an empty slot that touches no other tile
   * (so it never glues onto a meld and spoils the opening count), preferring the end of the bottom row. */
  private place(id: number) {
    const free = (i: number) => i >= 0 && i < N && this.slots[i] === null;
    if (this.pendingSlot !== null && free(this.pendingSlot)) { this.slots[this.pendingSlot] = id; this.pendingSlot = null; return; }
    this.pendingSlot = null;
    const alone = (i: number) => free(i) && (i % COLS === 0 || this.slots[i - 1] === null) && (i % COLS === COLS - 1 || this.slots[i + 1] === null);
    for (let i = N - 1; i >= 0; i--) if (alone(i)) { this.slots[i] = id; return; }
    for (let i = N - 1; i >= 0; i--) if (free(i)) { this.slots[i] = id; return; }
  }

  private load(): (number | null)[] | null {
    try { const v = JSON.parse(localStorage.getItem('okey.rack') ?? 'null'); return v && v.key === this.key && Array.isArray(v.slots) && v.slots.length === N ? v.slots : null; } catch { return null; }
  }
  private save() { localStorage.setItem('okey.rack', JSON.stringify({ key: this.key, slots: this.slots })); }

  ordered(): Tile[] { return this.slots.filter((s): s is number => s !== null).map((id) => this.tiles.get(id)!); }

  /** Contiguous tile groups, row by row (a gap or a row end splits). */
  blocks(): Tile[][] {
    const out: Tile[][] = [];
    for (let r = 0; r < ROWS; r++) {
      let cur: Tile[] = [];
      for (let c = 0; c < COLS; c++) {
        const id = this.slots[r * COLS + c];
        if (id === null) { if (cur.length) out.push(cur); cur = []; }
        else cur.push(this.tiles.get(id)!);
      }
      if (cur.length) out.push(cur);
    }
    return out;
  }

  selectedTiles(): Tile[] { return this.ordered().filter((t) => this.selected.has(t.id)); }

  // ---------- auto arrange ----------
  private layout(groups: Tile[][], rest: Tile[]) {
    const rows: (number | null)[][] = Array.from({ length: ROWS }, () => []);
    const loose: Tile[] = [];
    // keep every group whole on one row, with a gap between groups
    for (const g of groups) {
      const r = rows.findIndex((row) => row.length + (row.length ? 1 : 0) + g.length <= COLS);
      if (r < 0) { loose.push(...g); continue; }
      if (rows[r].length) rows[r].push(null);
      rows[r].push(...g.map((t) => t.id));
    }
    const left = [...loose, ...rest];
    // leftovers never touch a meld: a gap first, and only on a row with room for it
    for (const row of rows) {
      if (!left.length) break;
      if (row.length) { if (row.length + 2 > COLS) continue; row.push(null); }
      while (left.length && row.length < COLS) row.push(left.shift()!.id);
    }
    const slots: (number | null)[] = new Array(N).fill(null);
    rows.forEach((row, r) => row.forEach((id, c) => { slots[r * COLS + c] = id; }));
    for (const t of left) { const i = slots.findIndex((x) => x === null); if (i >= 0) slots[i] = t.id; }
    this.slots = slots;
    this.selected.clear();
    this.save();
    this.render();
    this.h.onSelect();
  }

  private sortKey = (t: Tile) => {
    if (this.okey && isOkeyTile(t, this.okey)) return 1000;
    const id = this.okey ? identityOf(t, this.okey) : { color: t.color === 'fake' ? 'black' : t.color, number: t.number };
    return COLOR_ORDER[id.color] * 20 + id.number;
  };

  sortColor() {
    const ts = [...this.tiles.values()].sort((a, b) => this.sortKey(a) - this.sortKey(b));
    const groups: Tile[][] = [];
    for (const t of ts) {
      const g = groups[groups.length - 1];
      const k = Math.floor(this.sortKey(t) / 20);
      if (g && Math.floor(this.sortKey(g[0]) / 20) === k) g.push(t); else groups.push([t]);
    }
    // pack colour groups into rows without gaps inside a colour when possible
    this.layout(groups, []);
  }

  /** Same numbers next to each other (sets), okey tiles last. */
  sortNumber() {
    const num = (t: Tile) => (this.sortKey(t) >= 1000 ? 99 : this.sortKey(t) % 20);
    const ts = [...this.tiles.values()].sort((a, b) => num(a) - num(b) || this.sortKey(a) - this.sortKey(b));
    const groups: Tile[][] = [];
    for (const t of ts) {
      const g = groups[groups.length - 1];
      if (g && num(g[0]) === num(t)) g.push(t); else groups.push([t]);
    }
    this.layout(groups, []);
  }

  /** Best series arrangement. The okey stays out of the melds whenever the hand reaches `need` without it:
   * an okey on the table can be stolen (+101 to whoever laid it). */
  arrangeSeries(ctx: MeldContext, need = 101, mustUse: number | null = null) {
    const all = [...this.tiles.values()];
    const okeys = all.filter((t) => isOkeyTile(t, ctx.okey));
    // the tile taken from the side must end up in a meld (else +101), so pack around it
    let pk = bestPackingWith(all, ctx, mustUse);
    if (okeys.length) {
      const bare = bestPackingWith(all.filter((t) => !isOkeyTile(t, ctx.okey)), ctx, mustUse);
      const usesSide = (p: typeof pk) => mustUse === null || p.groups.some((g) => g.tiles.some((x) => x.tile.id === mustUse));
      if ((bare.points >= need || bare.points >= pk.points) && (usesSide(bare) || !usesSide(pk))) pk = { ...bare, leftover: [...bare.leftover, ...okeys] };
    }
    const groups = pk.groups.map((g) => g.tiles.map((x) => x.tile));
    const rest = pk.leftover.sort((a, b) => this.sortKey(a) - this.sortKey(b));
    this.layout(groups, rest);
  }

  arrangePairs(ctx: MeldContext) {
    const all = [...this.tiles.values()];
    const pi = pairsInfo(all, ctx);
    const groups = pi.pairs.map((p) => p.tiles.map((x) => x.tile));
    const rest = [...pi.singles, ...pi.wild].sort((a, b) => this.sortKey(a) - this.sortKey(b));
    this.layout(groups, rest);
  }

  // ---------- render ----------
  render() {
    if (this.dragging) { this.pendingRender = true; return; }
    this.root.replaceChildren();
    for (let i = 0; i < N; i++) {
      const slot = el('div', { class: 'slot' });
      slot.dataset.i = String(i);
      const id = this.slots[i];
      if (id !== null) {
        const t = this.tiles.get(id)!;
        const te = tileEl(t, { okey: this.okey ?? undefined, selected: this.selected.has(id), hint: this.hintIds.has(id) });
        te.addEventListener('pointerdown', (e) => this.down(e, id, te));
        if (this.fresh.has(id)) te.classList.add('fresh');
        slot.append(te);
      }
      this.root.append(slot);
    }
    if (this.fresh.size) {
      const ids = [...this.fresh];
      this.fresh.clear();
      const from = this.flyFrom;
      this.flyFrom = null;
      requestAnimationFrame(() => {
        for (const id of ids) {
          const te = this.root.querySelector(`.tile[data-id="${id}"]`) as HTMLElement | null;
          if (!te) continue;
          if (from) {
            const to = te.getBoundingClientRect();
            const dx = from.left + from.width / 2 - (to.left + to.width / 2);
            const dy = from.top + from.height / 2 - (to.top + to.height / 2);
            te.animate([{ transform: `translate(${dx}px, ${dy}px) scale(.8)` }, { transform: 'translate(0,0) scale(1)' }], { duration: 420, easing: 'cubic-bezier(.2,.8,.2,1)' });
          }
          setTimeout(() => te.classList.remove('fresh'), 2600);
        }
      });
    }
  }

  /** Drag a tile in from outside the rack (deck or side pile). Calls back with the slot it was dropped on,
   * null for a plain tap, or undefined if dropped elsewhere. */
  dragIn(e: PointerEvent, source: HTMLElement, done: (slot: number | null | undefined) => void) {
    if (e.button !== 0) return;
    e.preventDefault();
    const sx = e.clientX; const sy = e.clientY;
    const rect = source.getBoundingClientRect();
    let ghost: HTMLElement | null = null;
    let lastOver: Element | null = null;
    const move = (ev: PointerEvent) => {
      if (!ghost && Math.hypot(ev.clientX - sx, ev.clientY - sy) > 7) {
        ghost = source.cloneNode(true) as HTMLElement;
        ghost.classList.add('drag-ghost');
        ghost.style.width = rect.width + 'px'; ghost.style.height = rect.height + 'px';
        document.body.append(ghost);
        vibrate(8);
      }
      if (ghost) {
        ghost.style.transform = `translate(${ev.clientX - rect.width / 2}px, ${ev.clientY - rect.height * 0.75}px)`;
        const t = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.slot') ?? null;
        const over = t && this.root.contains(t) && !t.firstElementChild ? t : null;
        if (over !== lastOver) { lastOver?.classList.remove('over'); over?.classList.add('over'); lastOver = over; }
      }
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      lastOver?.classList.remove('over');
      if (!ghost) { done(null); return; }
      const g = ghost.getBoundingClientRect();
      ghost.remove();
      const t = document.elementFromPoint(ev.clientX, ev.clientY)?.closest('.slot') as HTMLElement | null;
      if (t && this.root.contains(t)) { this.flyFrom = g; done(Number(t.dataset.i)); }
      else done(undefined);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  // ---------- drag & tap ----------
  /** The contiguous block (same row) that ends with `id`, if it is a meld and `id` is its rightmost tile. */
  private blockEndingAt(id: number): number[] | null {
    const i = this.slots.indexOf(id);
    if (i < 0) return null;
    const c = i % COLS;
    if (c < COLS - 1 && this.slots[i + 1] !== null) return null; // not the rightmost
    const ids: number[] = [];
    for (let k = i; k >= i - c && this.slots[k] !== null; k--) ids.unshift(this.slots[k]!);
    if (ids.length < 3) return null; // pairs and loose neighbours move one by one
    return this.h.isMeld(ids.map((x) => this.tiles.get(x)!)) ? ids : null;
  }

  private lastTap = { id: -1, at: 0 };

  private down(e: PointerEvent, id: number, te: HTMLElement) {
    if (e.button !== 0) return;
    e.preventDefault();
    const sx = e.clientX; const sy = e.clientY;
    let ghost: HTMLElement | null = null;
    let lastOver: Element | null = null;
    const rect = te.getBoundingClientRect();
    const group = this.blockEndingAt(id);
    const groupEls = group ? group.map((g) => this.root.querySelector(`.tile[data-id="${g}"]`) as HTMLElement) : [te];
    const gw = group ? groupEls[groupEls.length - 1].getBoundingClientRect().right - groupEls[0].getBoundingClientRect().left : rect.width;
    const move = (ev: PointerEvent) => {
      if (!ghost && Math.hypot(ev.clientX - sx, ev.clientY - sy) > 7) {
        this.dragging = true;
        if (group) {
          ghost = el('div', { class: 'drag-ghost group' });
          for (const g of groupEls) { const c = g.cloneNode(true) as HTMLElement; c.style.width = rect.width + 'px'; c.style.height = rect.height + 'px'; ghost.append(c); }
          ghost.style.width = gw + 'px';
        } else {
          ghost = te.cloneNode(true) as HTMLElement;
          ghost.classList.add('drag-ghost');
          ghost.style.width = rect.width + 'px';
        }
        ghost.style.height = rect.height + 'px';
        document.body.append(ghost);
        groupEls.forEach((g) => g.classList.add('lifted'));
        vibrate(8);
      }
      if (ghost) {
        // the finger holds the rightmost tile
        ghost.style.transform = `translate(${ev.clientX - gw + rect.width / 2}px, ${ev.clientY - rect.height * 0.75}px)`;
        let over = this.targetAt(ev.clientX, ev.clientY);
        if (!over && this.h.canDiscard()) over = document.getElementById('mydiscard'); // loose drop = throw
        if (over !== lastOver) { lastOver?.classList.remove('over'); over?.classList.add('over'); lastOver = over; }
      }
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      lastOver?.classList.remove('over');
      if (!ghost) {
        const now = Date.now();
        if (this.lastTap.id === id && now - this.lastTap.at < 320) { this.lastTap = { id: -1, at: 0 }; this.selected.delete(id); this.render(); this.h.onDouble(id); return; }
        this.lastTap = { id, at: now };
        this.toggle(id);
        return;
      }
      ghost.remove();
      groupEls.forEach((g) => g.classList.remove('lifted'));
      this.dragging = false;
      if (group) this.dropGroup(group, ev.clientX, ev.clientY);
      else this.drop(id, ev.clientX, ev.clientY);
      this.pendingRender = false;
      this.render();
      this.h.onSelect();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  private targetAt(x: number, y: number): Element | null {
    const e = document.elementFromPoint(x, y);
    if (!e) return null;
    return e.closest('.slot, #mydiscard, .meld, .board');
  }

  /** Move a whole meld: its rightmost tile lands on the slot under the finger. Dropped on the table it is
   * laid down; dropped where tiles are thrown, the tile in hand (the rightmost) is thrown. */
  private dropGroup(ids: number[], x: number, y: number) {
    const e = document.elementFromPoint(x, y);
    if (!e) return;
    const slot = e.closest('.slot') as HTMLElement | null;
    if (!slot || !this.root.contains(slot)) {
      if (e.closest('.board')) { this.h.onLayGroup(ids); return; }
      if (e.closest('#mydiscard') || (!this.root.contains(e) && this.h.canDiscard())) this.h.onDiscard(ids[ids.length - 1]);
      return;
    }
    const to = Number(slot.dataset.i);
    const rowStart = Math.floor(to / COLS) * COLS;
    const start = Math.max(rowStart, to - ids.length + 1);
    if (start + ids.length > rowStart + COLS) return;
    const s = this.slots.map((v) => (v !== null && ids.includes(v) ? null : v));
    for (let k = 0; k < ids.length; k++) if (s[start + k] !== null) return; // no room there
    ids.forEach((g, k) => { s[start + k] = g; });
    this.slots = s;
    this.save();
  }

  private drop(id: number, x: number, y: number) {
    const e = document.elementFromPoint(x, y);
    if (!e) return;
    const slot = e.closest('.slot') as HTMLElement | null;
    if (slot && this.root.contains(slot)) {
      const to = Number(slot.dataset.i);
      const from = this.slots.indexOf(id);
      if (from === to) return;
      const other = this.slots[to];
      if (other === null) { this.slots[from] = null; this.slots[to] = id; }
      else if (!this.shiftInto(from, to)) { this.slots[from] = other; this.slots[to] = id; }
      this.save();
      return;
    }
    if (e.closest('#mydiscard')) { this.h.onDiscard(id); return; }
    const meld = e.closest('.meld') as HTMLElement | null;
    if (meld && meld.closest('.grid13')) {
      const r = meld.getBoundingClientRect();
      const side = x < r.left + r.width / 2 ? 'front' : 'back';
      const mt = e.closest('[data-mi]') as HTMLElement | null;
      this.h.onMeld(id, meld.dataset.meld!, side, mt ? Number(mt.dataset.mi) : null);
      return;
    }
    // on the table: the tile finds its meld by itself
    if (e.closest('.board')) { this.h.onBoard(id); return; }
    // anywhere else (side, corners, empty felt) while it's time to throw: throw it
    if (!this.root.contains(e) && this.h.canDiscard()) this.h.onDiscard(id);
  }

  /** Insert by shifting neighbours toward the nearest gap in the same row. */
  private shiftInto(from: number, to: number): boolean {
    const row = Math.floor(to / COLS);
    const start = row * COLS; const end = start + COLS - 1;
    const s = this.slots.slice();
    s[from] = null;
    let gap = -1;
    for (let d = 1; d < COLS; d++) {
      if (to + d <= end && s[to + d] === null) { gap = to + d; break; }
      if (to - d >= start && s[to - d] === null) { gap = to - d; break; }
    }
    if (gap < 0) return false;
    if (gap > to) for (let i = gap; i > to; i--) s[i] = s[i - 1];
    else for (let i = gap; i < to; i++) s[i] = s[i + 1];
    s[to] = this.slots[from];
    this.slots = s;
    return true;
  }

  toggle(id: number) {
    if (this.selected.has(id)) this.selected.delete(id); else this.selected.add(id);
    vibrate(5);
    this.render();
    this.h.onSelect();
  }

  clearSelection() { this.selected.clear(); this.render(); }

  /** Sum of the rack's face values (for the "elde kalan" hint). */
  value(okey: TileIdentity): number { return this.ordered().reduce((s, t) => s + (isOkeyTile(t, okey) ? 101 : faceValue(t, okey)), 0); }
}
