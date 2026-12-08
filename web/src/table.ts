// Game table screen: opponents, melds, discards, deck, actions, hand/match results.
import {
  buildSlots, canReplaceJoker, identityOf, runInfo, setInfo, extendTargets, isIslek, isOkeyTile, meldPoints, mod3, slotOf, tryExtend,
  type Action, type Meld, type MeldContext, type MeldInput, type PrivateHandView, type PublicHand, type PublicMatchView, type Tile,
} from '@okey/engine';
import type { RoomView, ServerMsg } from '@okey/shared';
import { Rack } from './rack';
import { bestPackingWith, planAll, planUses } from './islek';
import { bestPacking, pairsInfo } from '@okey/bot';
import { ask, el, sfx, tileEl, tileText, toast, vibrate } from './util';

type State = Extract<ServerMsg, { t: 'state' }>;

export interface TableDeps {
  send(a: Action): void;
  leave(): void;
  again(): void;
  chat(text: string): void;
  setAuto(on: boolean): void;
  openSettings(): void;
  clockOffset(): number;
}

const REASON: Record<string, string> = {
  finisher: 'bitti', teammate: 'eşi bitti', series: 'seri açtı', pairs: 'çift açtı', notOpened: 'açamadı', declaredPairs: 'çifte gitti, açamadı',
};

const LOG_TEXT: Record<string, (p: Record<string, string | number>) => string> = {
  'action.openSeries': (p) => `${p.value} ile açtı`,
  'action.openPairs': (p) => `${p.value} çiftle açtı`,
  'action.takeSide': () => 'yandan aldı',
  'action.declarePairs': () => 'çifte gidiyor',
  'action.okeyTaken': () => 'okeyi geri aldı',
  'penalty.sideReturn': (p) => `yandan aldığını kullanamadı +${p.points}`,
  'penalty.k2': (p) => `yandan açtırdı +${p.points}`,
  'penalty.okeyStolen': (p) => `masadaki okeyi çalındı +${p.points} (okeyi yere koyan ceza yer)`,
  'penalty.islekCalled': (p) => `İŞLEK! +${p.points}`,
  'penalty.okeyDiscard': (p) => `okey attı +${p.points}`,
  'penalty.islekDiscard': (p) => `işlek attı +${p.points}`,
  'penalty.openCancel': (p) => `açamadı +${p.points}`,
  'info.timeout': () => 'süresi doldu',
  'info.islekWrong': () => 'haksız İŞLEK dedi, -5 sn',
  'bonus.k6self': (p) => `yüksek açılış ${p.points}`,
  'bonus.k6others': (p) => `yüksek açılış, herkese +${p.points}`,
};

const QUICK = ['👍', '😂', '😮', '😡', '🔥', 'Hadi!', 'Eyvah', 'Güzel', 'Bekle', 'Şanslısın'];

export class Table {
  readonly root = el('div', { class: 'table-screen' });
  private rack: Rack;
  private st: State | null = null;
  private lastLogT = 0;
  private lastTurnKey = '';
  private lastChatT = 0;
  private timerEls: { el: HTMLElement; deadline: number; total: number; mine: boolean }[] = [];
  private tickHandle = 0;
  private lastTick = -1;
  private chatOpen = false;
  private chatSeen = 0;       // t of the newest chat line the player has seen
  private chatEl: { panel: HTMLElement; list: HTMLElement; n: number } | null = null;
  private pilesScroll = 0;
  private pilesOpen = false;
  private portraitOk = false;
  private okeyWarned = false;

  constructor(private d: TableDeps) {
    this.rack = new Rack({
      onDiscard: (id) => this.discard(id),
      onMeld: (id, meldId, side, mi) => this.dropOnMeld(id, meldId, side, mi),
      onSelect: () => { this.renderActions(); this.markTargets(); },
      onBoard: (id) => (this.assist ? this.autoIslek(id) : toast('Yardımsız modda taşı işleyeceğin perin ucuna bırak', 'info')),
      onDouble: (id) => { if (this.assist) this.autoIslek(id); },
      isMeld: (tiles) => this.build(tiles, true) !== null,
      onLayGroup: (ids) => {
        if (!this.myTurn() || this.h.phase !== 'act') return toast('Şimdi olmaz', 'bad');
        if (this.iAmOpened() === 'none') return toast('Per indirmek için önce açman lazım', 'bad');
        this.rack.selected = new Set(ids);
        this.laySelected();
      },
      canDiscard: () => !!this.st?.view?.hand && this.myTurn() && this.h.phase === 'act',
    });
    this.tickHandle = window.setInterval(() => this.tick(), 250);
    window.addEventListener('resize', this.onResize);
    // re-measure whenever the table area settles or changes size (first paint, address bar, rotation)
    this.ro = new ResizeObserver(() => this.layoutBoard());
    this.ro.observe(this.root);
  }

  /** Yardımlı mod (default). Yardımsız: no auto arrange, counters, işle buttons, hints or warnings. */
  private get assist() { return this.v.settings.assist !== false; }
  private get teams() { return this.v.settings.mode === 'teams'; }

  private onResize = () => { if (this.st?.view?.hand) this.layoutBoard(); };
  private ro: ResizeObserver;
  private boardSize = '';
  destroy() { clearInterval(this.tickHandle); window.removeEventListener('resize', this.onResize); this.ro.disconnect(); }

  // ---------- helpers ----------
  private get v(): PublicMatchView { return this.st!.view!; }
  private get h(): PublicHand { return this.st!.view!.hand!; }
  private get me(): number { return this.st!.seat!; }
  private get priv(): PrivateHandView | null { return this.st!.priv; }
  private ctx(): MeldContext { return { okey: this.h.okey, gosterge: this.h.gosterge, k3: this.v.settings.rules.k3 }; }
  private rel(seat: number) { return (seat - this.me + 4) % 4; }
  private seatAt(rel: number) { return (this.me + rel) % 4; }
  private name(seat: number) { return this.st!.room.seats[seat]?.name ?? '—'; }
  private short(seat: number) { return this.name(seat).replace(/^Bot /, ''); }
  private myTurn() { return this.h.phase !== 'finished' && this.h.turnSeat === this.me; }
  private iAmOpened() { return this.h.players[this.me].opened; }
  private fmt(n: number) { return this.v.settings.rules.k7 ? mod3(n) : String(n); }
  private threshold() {
    const k4 = this.v.settings.rules.k4;
    return { series: k4 ? Math.max(101, this.h.highestSeriesOpening + 1) : 101, pairs: k4 ? Math.max(5, this.h.highestPairOpening + 1) : 5 };
  }

  // ---------- meld building ----------
  private build(tiles: Tile[], allowPair = true): MeldInput | null {
    const ctx = this.ctx();
    const flag = (t: Tile) => ({ tile: t, joker: isOkeyTile(t, ctx.okey) });
    if (tiles.length === 2) {
      if (!allowPair) return null;
      const b = buildSlots('pair', tiles.map(flag), ctx) ?? (ctx.k3 ? buildSlots('pair', tiles.map((t) => ({ tile: t, joker: isOkeyTile(t, ctx.okey) || (t.color === ctx.gosterge.color && t.number === ctx.gosterge.number && t.id !== ctx.gosterge.id) })), ctx) : null);
      return b ? { kind: 'pair', tiles: b.map((x) => ({ tileId: x.tile.id, joker: x.joker || undefined })) } : null;
    }
    if (tiles.length < 3) return null;
    for (const [kind, order] of [['run', tiles], ['run', tiles.slice().reverse()], ['set', tiles]] as const) {
      const b = buildSlots(kind, order.map(flag), ctx);
      if (b) return { kind, tiles: b.map((x) => ({ tileId: x.tile.id, joker: x.joker || undefined })) };
    }
    return null;
  }

  private points(m: MeldInput): number {
    const ctx = this.ctx();
    const tiles = m.tiles.map((x) => ({ tile: this.rack.tiles.get(x.tileId)!, joker: !!x.joker }));
    return meldPoints(m.kind, tiles.map((t) => slotOf(t, ctx)));
  }

  /** What the current rack arrangement would open with. */
  private rackCount() {
    const series: MeldInput[] = []; const pairs: MeldInput[] = [];
    const used = new Set<number>();
    for (const b of this.rack.blocks()) {
      if (b.length >= 3) { const m = this.build(b, false); if (m) { series.push(m); b.forEach((t) => used.add(t.id)); } }
      else if (b.length === 2) { const m = this.build(b); if (m) pairs.push(m); }
    }
    const total = series.reduce((s, m) => s + this.points(m), 0);
    // while a side-taken tile is owed, opening only counts if that tile is inside the melds
    const side = this.priv?.sideObligation ? this.priv.sideTakenTileId : null;
    const sideIn = side === null || used.has(side);
    const sideInPairs = side === null || pairs.some((m) => m.tiles.some((x) => x.tileId === side));
    return { series, pairs, total, used, sideIn, sideInPairs };
  }

  // ---------- actions ----------
  private act(a: Action) { this.d.send(a); }

  private discard(id: number) {
    if (!this.myTurn()) return toast('Sıra sende değil', 'bad');
    if (this.h.phase === 'draw') return toast('Önce taş çek', 'bad');
    const t = this.rack.tiles.get(id);
    const ctx = this.ctx();
    const last = this.priv?.rack.length === 1 && this.iAmOpened() !== 'none';
    const go = () => { this.rack.selected.delete(id); this.act({ type: 'discard', tileId: id }); };
    if (t && !last && !this.v.settings.rules.k9 && this.assist) {
      if (isOkeyTile(t, ctx.okey)) { void ask('Bu taş okey! Okey atmak +101 ceza. Yine de atılsın mı?', 'At').then((ok) => ok && go()); return; }
      if (isIslek(t, this.h.melds, ctx)) { void ask(`${tileText(t, ctx.okey)} masadaki bir pere işlenebiliyor (işlek). Atarsan +101 ceza. Yine de atılsın mı?`, 'At').then((ok) => ok && go()); return; }
    }
    if (t && this.priv?.sideObligation && this.priv.sideTakenTileId === id) toast('Yandan aldığın taşı atamazsın, geri konur', 'bad');
    go();
  }

  private dropOnMeld(id: number, meldId: string, side: 'front' | 'back', mi: number | null) {
    if (!this.myTurn() || this.h.phase !== 'act') return toast('Şimdi olmaz', 'bad');
    const meld = this.h.melds.find((m) => m.id === meldId);
    const t = this.rack.tiles.get(id);
    if (!meld || !t) return;
    const ctx = this.ctx();
    if (mi !== null && meld.tiles[mi]?.joker && canReplaceJoker(meld, mi, t, ctx)) {
      this.act({ type: 'stealOkey', meldId, index: mi, tileId: id });
      return;
    }
    const joker = isOkeyTile(t, ctx.okey);
    const ends: ('front' | 'back')[] = meld.kind === 'set' ? ['back'] : side === 'front' ? ['front', 'back'] : ['back', 'front'];
    for (const end of ends) {
      if (tryExtend(meld, t, false, end, ctx)) { this.act({ type: 'extend', meldId, tileId: id, end }); return; }
      if (joker && tryExtend(meld, t, true, end, ctx)) { this.act({ type: 'extend', meldId, tileId: id, end, joker: true }); return; }
    }
    toast('Bu taş buraya işlenmez', 'bad'); sfx.bad();
  }

  /** Where a rack tile could go on the table right now. */
  private targetsFor(t: Tile): { meldId: string; end: 'front' | 'back'; joker: boolean }[] {
    const ctx = this.ctx();
    const out = extendTargets(this.h, t, ctx.k3).map((x) => ({ ...x, joker: false }));
    if (!out.length && isOkeyTile(t, ctx.okey)) {
      for (const m of this.h.melds) {
        if (m.kind === 'pair') continue;
        if (tryExtend(m, t, true, 'back', ctx)) out.push({ meldId: m.id, end: 'back', joker: true });
        else if (m.kind === 'run' && tryExtend(m, t, true, 'front', ctx)) out.push({ meldId: m.id, end: 'front', joker: true });
      }
    }
    return out;
  }

  /** Auto işleme: the tile goes to the meld it fits; an okey on the table it can replace is taken. */
  private autoIslek(id: number) {
    if (!this.myTurn() || this.h.phase !== 'act') return toast('Şimdi olmaz', 'bad');
    if (this.iAmOpened() === 'none') return toast('İşlemek için önce açman lazım', 'bad');
    const t = this.rack.tiles.get(id);
    if (!t) return;
    const ctx = this.ctx();
    for (const m of this.h.melds) m.tiles.forEach((mt, i) => {
      if (mt.joker && !isOkeyTile(t, ctx.okey) && canReplaceJoker(m, i, t, ctx)) { this.act({ type: 'stealOkey', meldId: m.id, index: i, tileId: id }); id = -1; }
    });
    if (id < 0) return;
    const tg = this.targetsFor(t);
    if (!tg.length) { toast('Bu taş masada hiçbir pere işlenmiyor', 'bad'); sfx.bad(); return; }
    const okeyMany = tg[0].joker && new Set(tg.map((x) => x.meldId)).size > 1;
    if (okeyMany) { toast('Okey birden çok pere gider: istediğin perin üstüne bırak', 'info', 3200); return; }
    const x = tg[0];
    this.act({ type: 'extend', meldId: x.meldId, tileId: id, end: x.end, ...(x.joker ? { joker: true } : {}) });
  }

  private islekPlan(): Action[] {
    if (!this.priv || !this.myTurn() || this.h.phase !== 'act' || this.iAmOpened() === 'none') return [];
    return planAll(this.h.melds, this.priv.rack, this.iAmOpened() as 'series' | 'pairs', this.me, this.ctx(), this.priv.sideObligation ? this.priv.sideTakenTileId : null);
  }

  /** "İşle": lay every işlek tile at once. The server takes them in order, each one on the table left by the last. */
  /** After opening: melds the player arranged on the rack (adjacent tiles), keeping one tile to discard. */
  private rackMelds(): MeldInput[] {
    const opened = this.iAmOpened();
    if (opened === 'none' || !this.priv || !this.assist) return [];
    const c = this.rackCount();
    const out: MeldInput[] = []; let used = 0; const n = this.priv.rack.length;
    for (const m of opened === 'pairs' ? c.pairs : c.series) if (n - used - m.tiles.length >= 1) { out.push(m); used += m.tiles.length; }
    return out;
  }

  private layRackMelds(confirmed = false) {
    const list = this.rackMelds();
    if (!list.length) return toast('Istakada indirilecek per yok', 'info');
    if (!confirmed && list.some((m) => m.tiles.some((t) => t.joker))) {
      void ask('Perlerden birinde okey var. Rakip okeyin yerine gerçek taşı koyup okeyi alırsa sen +101 yersin. Yine de indirilsin mi?', 'İndir').then((ok) => ok && this.layRackMelds(true));
      return;
    }
    const pairs = this.iAmOpened() === 'pairs';
    for (const m of list) this.act(pairs ? { type: 'layMeld', meld: m, areaSeat: this.me } : { type: 'layMeld', meld: m });
    this.rack.clearSelection();
    toast(`${list.length} per indirildi`, 'good');
  }

  private islemeAll() {
    const plan = this.islekPlan();
    if (!plan.length) return toast('İndirilecek ya da işlenecek taş yok', 'info');
    for (const a of plan) this.act(a);
    this.rack.clearSelection();
    const lays = plan.filter((a) => a.type === 'layMeld').length; const ext = plan.length - lays;
    toast([lays ? `${lays} per indirildi` : '', ext ? `${ext} taş işlendi` : ''].filter(Boolean).join(', '), 'good');
  }

  /** One tile selected: the melds it can go to glow. */
  private markTargets() {
    const sel = this.rack.selectedTiles();
    const ids = this.assist && sel.length === 1 && this.myTurn() && this.h.phase === 'act' && this.iAmOpened() !== 'none' ? new Set(this.targetsFor(sel[0]).map((x) => x.meldId)) : new Set<string>();
    this.root.querySelectorAll<HTMLElement>('.grid13 .meld').forEach((m) => m.classList.toggle('target', ids.has(m.dataset.meld!)));
  }

  private tapMeld(meld: Meld, mi: number | null, ev: MouseEvent) {
    const sel = this.rack.selectedTiles();
    if (sel.length !== 1) { if (sel.length > 1) toast('İşlemek için tek taş seç', 'bad'); return; }
    const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    this.dropOnMeld(sel[0].id, meld.id, ev.clientX < r.left + r.width / 2 ? 'front' : 'back', mi);
  }

  private openSeries() {
    const c = this.rackCount();
    if (c.total < this.threshold().series) { toast(this.assist ? `Dizdiğin perler ${this.fmt(c.total)}, ${this.threshold().series} lazım. "Seri diz" ile otomatik dizebilirsin.` : `Istakada yan yana dizdiğin perler ${this.threshold().series}'e yetmiyor`, 'bad', 3500); return; }
    const side = this.priv?.sideObligation ? this.priv.sideTakenTileId : null;
    if (side !== null && !c.series.some((m) => m.tiles.some((t) => t.tileId === side))) {
      toast('Yandan aldığın taş açtığın perlerin içinde olmalı. "Seri diz"e bas ya da o taşı bir pere koy.', 'bad', 4500); sfx.bad(); return;
    }
    const go = () => this.act({ type: 'open', kind: 'series', melds: c.series });
    if (this.assist && c.series.some((m) => m.tiles.some((t) => t.joker))) {
      void ask('Okeyi masaya koyuyorsun. Bir rakip okeyin yerine gerçek taşı koyup okeyi alırsa sen +101 yersin. "Seri diz" okeysiz açılabiliyorsa okeyi dışarıda bırakır. Yine de açılsın mı?', 'Aç').then((ok) => ok && go());
      return;
    }
    go();
  }

  private openPairs() {
    const c = this.rackCount();
    if (c.pairs.length < this.threshold().pairs) { toast(this.assist ? `${c.pairs.length} çift dizili, ${this.threshold().pairs} lazım. "Çift diz" ile dizebilirsin.` : `Istakada yan yana dizdiğin çiftler ${this.threshold().pairs}'e yetmiyor`, 'bad', 3500); return; }
    this.act({ type: 'open', kind: 'pairs', melds: c.pairs });
  }

  private laySelected() {
    const sel = this.rack.selectedTiles();
    const opened = this.iAmOpened();
    const m = this.build(sel, true);
    if (!m) { toast('Seçtiğin taşlar per olmuyor', 'bad'); sfx.bad(); return; }
    if (this.assist && m.tiles.some((t) => t.joker) && !this.okeyWarned) {
      this.okeyWarned = true;
      void ask('Bu perde okey var. Rakip okeyin yerine gerçek taşı koyup okeyi alırsa sen +101 yersin. Yine de indirilsin mi?', 'İndir').then((ok) => { if (ok) this.laySelected(); else this.okeyWarned = false; });
      return;
    }
    this.okeyWarned = false;
    if (m.kind === 'pair') {
      const area = opened === 'pairs' ? this.me : this.h.players.find((p) => p.opened === 'pairs')?.seat;
      if (area === undefined) return toast('Çift indirmek için çift açan biri olmalı', 'bad');
      this.act({ type: 'layMeld', meld: m, areaSeat: area });
    } else this.act({ type: 'layMeld', meld: m });
    this.rack.clearSelection();
  }

  /** Tiles that could be laid now (işlek in hand) get a soft hint. */
  private hints(): Set<number> {
    const out = new Set<number>();
    if (!this.assist || this.iAmOpened() === 'none' || !this.priv || this.h.phase === 'finished') return out;
    const ctx = this.ctx();
    for (const t of this.priv.rack) if (!isOkeyTile(t, ctx.okey) && extendTargets(this.h, t, ctx.k3).length) out.add(t.id);
    return out;
  }

  // ---------- render ----------
  update(st: State) {
    const prev = this.st;
    this.st = st;
    const h = st.view!.hand!;
    if (st.priv) {
      this.rack.hintIds = new Set();
      this.rack.sync(st.priv.rack, `${st.room.code}:${h.handNumber}:${h.gosterge.id}:${h.dealerSeat}`, h.okey);
    }
    this.sounds(prev, st);
    this.logToasts();
    this.render();
  }

  private sounds(prev: State | null, st: State) {
    const h = st.view!.hand!;
    const ph = prev?.view?.hand;
    const same = ph && ph.handNumber === h.handNumber;
    if (same) {
      const pileSum = (x: PublicHand) => x.discards.reduce((n, d) => n + d.length, 0);
      if (h.melds.length > ph.melds.length) sfx.open();
      else if (pileSum(h) > pileSum(ph)) sfx.tile();                                   // a tile was thrown
      else if (h.deckCount < ph.deckCount || pileSum(h) < pileSum(ph)) sfx.draw();     // drawn from deck or side
    }
    const key = `${h.handNumber}:${h.turnIndex}`;
    if (key !== this.lastTurnKey) {
      this.lastTurnKey = key;
      if (h.turnSeat === st.seat && h.phase !== 'finished') { setTimeout(() => sfx.turn(), same ? 260 : 0); vibrate(40); }
    }
    if (h.phase === 'finished' && ph && ph.phase !== 'finished') { if (h.result?.finisherSeat === st.seat) sfx.win(); else sfx.open(); }
  }

  private logToasts() {
    const log = this.v.log;
    const fresh = log.filter((e) => e.t > this.lastLogT);
    if (this.lastLogT === 0) { this.lastLogT = log.length ? log[log.length - 1].t : 1; return; }
    for (const e of fresh) {
      const f = LOG_TEXT[e.key];
      if (!f || e.seat === null) continue;
      const who = e.seat === this.me ? 'Sen' : this.name(e.seat);
      const bad = e.key.startsWith('penalty');
      toast(`${who}: ${f(e.params ?? {})}`, bad ? 'bad' : 'info');
      if (bad && e.seat === this.me) sfx.bad();
    }
    if (log.length) this.lastLogT = Math.max(this.lastLogT, log[log.length - 1].t);
  }

  private render() {
    const st = this.st!;
    const h = this.h;
    this.timerEls = [];
    this.rack.hintIds = this.hints();
    this.rack.render();

    const top = this.opponent(this.seatAt(2), 'top');
    const left = this.opponent(this.seatAt(3), 'left');
    const right = this.opponent(this.seatAt(1), 'right');

    // Discard piles sit in the corners, between the discarder and the next player (who may take it).
    const corner = (seat: number, cls: string, extra: Record<string, unknown>, label: string | null): HTMLElement => {
      const pile = h.discards[seat];
      const top = pile[pile.length - 1];
      const box = el('button', { class: `pile ${cls}${top?.penalized ? ' penal' : ''}`, ...extra },
        top ? tileEl(top.tile, { okey: h.okey }) : el('div', { class: 'tile empty' }),
        label ? el('span', { class: 'cue' }, label) : null,
        pile.length > 1 ? el('span', { class: 'pcount' }, String(pile.length)) : null);
      return box;
    };
    const leftSeat = this.seatAt(3);
    const leftPile = h.discards[leftSeat];
    const leftTop = leftPile[leftPile.length - 1];
    const canSide = this.myTurn() && h.phase === 'draw' && !!leftTop && leftTop.turnIndex === h.turnIndex - 1 && !leftTop.penalized;
    const canDrop = this.myTurn() && h.phase === 'act';
    const tl = corner(this.seatAt(2), 'tl', { onclick: () => this.openPiles(), title: 'Atılan taşlar' }, null);
    const tr = corner(this.seatAt(1), 'tr', { onclick: () => this.openPiles(), title: 'Atılan taşlar' }, null);
    const bl = corner(leftSeat, `bl side${canSide ? ' can' : ''}`, canSide ? { onpointerdown: (e: PointerEvent) => this.drawFrom(e, e.currentTarget as HTMLElement, { type: 'takeSide' }), title: 'Yandan al: dokun ya da ıstakana sürükle' } : { onclick: () => this.openPiles(), title: 'Atılan taşlar' }, canSide ? 'yandan al' : null);
    const br = corner(this.me, `br mine${canDrop ? ' can' : ''}`, { id: 'mydiscard', onclick: () => { if (!canDrop) this.openPiles(); }, title: 'Taş atma yeri' }, canDrop ? 'buraya at' : null);

    const bar = el('div', { class: 'actionbar' });
    this.actionsInto(bar);
    const ctx = this.ctx();

    const mine = this.myTurn();
    const sortBtn = (label: string, fn: () => void) => el('button', { onclick: fn }, label);
    const layout = el('div', { class: `layout${mine ? ' myturn' : ''}` },
      mine ? el('div', { class: 'turnline' }, el('i')) : null,
      el('div', { class: 'g-top' },
        el('div', { class: 'topl' },
          el('button', { class: 'icon', title: 'Menü', onclick: () => this.d.openSettings() }, el('span', { class: 'ic-menu' })),
          this.chatButton(),
          el('button', { class: 'icon', title: 'Atılan taşlar', onclick: () => this.openPiles() }, el('span', { class: 'ic-piles' }))),
        top,
        el('div', { class: 'topr' },
          el('span', { class: 'chip' }, `El ${h.handNumber}/${this.v.settings.hands}`),
          el('span', { class: 'chip okeychip' }, 'Okey', tileEl(this.okeyTile(), { small: true })))),
      left, right,
      this.meldsEl(),
      el('div', { class: 'stk' },
        el('div', { class: 'gosterge', title: 'Gösterge' }, tileEl(h.gosterge)),
        el('button', { class: `deck${mine && h.phase === 'draw' ? ' can' : ''}`, ...(mine && h.phase === 'draw' ? { onpointerdown: (e: PointerEvent) => this.drawFrom(e, e.currentTarget as HTMLElement, { type: 'draw' }) } : { onclick: () => this.drawDeck() }), title: 'Desteden çek: dokun ya da ıstakana sürükle' },
          tileEl(null, { back: true }), el('span', { class: 'cnt' }, String(h.deckCount)))),
      tl, tr, bl, br,
      el('div', { class: 'g-bar' },
        this.myInfo(),
        this.mySeatView()?.auto ? el('div', { class: 'autobar' }, el('span', {}, 'Bot senin yerine oynuyor'), el('button', { class: 'btn primary', onclick: () => this.d.setAuto(false) }, 'Masaya dön')) : bar,
),
      el('div', { class: 'g-rack' },
        !this.assist ? el('div', { class: 'sorts off' }) : el('div', { class: 'sorts' }, sortBtn('Seri diz', () => this.rack.arrangeSeries(ctx, this.iAmOpened() === 'none' ? this.threshold().series : 0, this.priv?.sideObligation ? this.priv.sideTakenTileId : null)), sortBtn('Renk', () => this.rack.sortColor())),
        this.rack.root,
        !this.assist ? el('div', { class: 'sorts off' }) : el('div', { class: 'sorts' }, sortBtn('Çift diz', () => this.rack.arrangePairs(ctx)), sortBtn('Sayı', () => this.rack.sortNumber()))),
    );
    if (mine) this.timerEls.push({ el: layout.querySelector('.turnline') as HTMLElement, deadline: h.turnDeadline, total: this.v.settings.turnSeconds * 1000, mine: true });
    const kids: Node[] = [layout];
    if (!this.portraitOk) kids.push(el('div', { class: 'rotate' }, el('div', { class: 'phone' }), el('b', {}, 'Telefonu yan çevir'), el('span', { class: 'dim' }, 'Istaka yan ekranda rahat sığıyor.'), el('button', { class: 'btn ghost', onclick: () => { this.portraitOk = true; this.render(); } }, 'Böyle devam et')));
    if (this.chatOpen) kids.push(this.chatPanel());
    if (this.pilesOpen) kids.push(this.pilesOverlay());
    if (h.phase === 'finished' && h.result) kids.push(this.resultOverlay());
    this.root.replaceChildren(...kids);
    this.boardSize = '';
    this.layoutBoard();
    requestAnimationFrame(() => this.layoutBoard());
    this.markTargets();
    this.chatBubbles();
    this.tick(true);
  }

  private okeyTile(): Tile { const o = this.h.okey; return { id: -1, color: o.color, number: o.number } as Tile; }

  private okeyText() {
    const o = this.h.okey;
    return el('span', { class: 'okeyinfo' }, 'okey ', el('b', { class: 'c-' + o.color }, String(o.number)));
  }

  /** Tap = draw and let the tile fly to a free slot; drag = draw into the slot it was dropped on. */
  private drawFrom(e: PointerEvent, src: HTMLElement, action: Action) {
    const tileBox = (src.querySelector('.tile') as HTMLElement | null) ?? src;
    this.rack.dragIn(e, tileBox, (slot) => {
      if (slot === undefined) return;
      const go = () => {
        if (slot !== null) this.rack.pendingSlot = slot;
        else this.rack.flyFrom = tileBox.getBoundingClientRect();
        this.act(action);
      };
      if (action.type === 'takeSide') {
        const pile = this.h.discards[this.seatAt(3)];
        const t = pile[pile.length - 1]?.tile;
        if (t && this.assist && !this.sideUsable(t)) {
          const what = this.iAmOpened() === 'none' ? 'Bu taşla açamıyorsun' : 'Bu taşı işleyemiyor ya da bir perde kullanamıyorsun';
          void ask(`${what}. Yandan aldığın taşı bu tur kullanmazsan +101 ceza yersin. Yine de alınsın mı?`, 'Al').then((ok) => ok && go());
          return;
        }
      }
      go();
    });
  }

  /** Could the side tile be used this turn (needed to open, or laid on the table)? Taking it and not using it costs 101. */
  private sideUsable(t: Tile): boolean {
    if (!this.priv) return true;
    const ctx = this.ctx();
    const all = [...this.priv.rack, t];
    const inGroup = (gs: { tiles: { tile: Tile }[] }[]) => gs.some((g) => g.tiles.some((x) => x.tile.id === t.id));
    const opened = this.iAmOpened();
    if (opened !== 'none') {
      return planUses(this.h.melds, all, opened, this.me, ctx, t.id);
    }
    const th = this.threshold();
    const pk = bestPackingWith(all, ctx, t.id);
    if (pk.points >= th.series && inGroup(pk.groups) && !this.h.players[this.me].declaredPairs) return true;
    const pi = pairsInfo(all, ctx);
    const pairs = pi.pairs.length + Math.min(pi.wild.length, pi.singles.length);
    return pairs >= th.pairs && (inGroup(pi.pairs) || pi.wild.some((w) => w.id === t.id));
  }

  private drawDeck() {
    if (!this.myTurn()) return toast('Sıra sende değil', 'bad');
    if (this.h.phase !== 'draw') return toast('Zaten taş çektin', 'bad');
    this.act({ type: 'draw' });
  }

  private seatBadge(seat: number): HTMLElement | null {
    const p = this.h.players[seat];
    if (p.opened === 'series') return el('span', { class: 'badge open' }, `seri ${this.fmt(p.openingValue)}`);
    if (p.opened === 'pairs') return el('span', { class: 'badge pairs' }, `${p.openingValue} çift`);
    if (p.declaredPairs) return el('span', { class: 'badge pairs' }, 'çifte gidiyor');
    return null;
  }

  private penaltyEl(seat: number): HTMLElement | null {
    const p = this.h.players[seat].inGamePoints;
    if (!p) return null;
    return el('span', { class: `pen${p > 0 ? ' bad' : ' good'}`, title: 'Bu eldeki ceza/bonus' }, `${p > 0 ? '+' : ''}${p}`);
  }

  private avatarEl(seat: number, turn: boolean): HTMLElement {
    const sv = this.st!.room.seats[seat];
    const av = el('div', { class: `avatar${turn ? ' turn' : ''}` }, el('span', {}, seat === this.me ? 'S' : this.short(seat).slice(0, 1).toUpperCase()));
    if (turn) {
      const ring = el('div', { class: 'ring' });
      av.append(ring);
      this.timerEls.push({ el: ring, deadline: this.h.turnDeadline, total: this.v.settings.turnSeconds * 1000, mine: seat === this.me });
    }
    return av;
  }

  /** Side players: a vertical name bar on the screen edge; top player: a plate. Whole bar lights up on their turn. */
  private opponent(seat: number, pos: 'top' | 'left' | 'right'): HTMLElement {
    const p = this.h.players[seat];
    const sv = this.st!.room.seats[seat];
    const turn = this.h.turnSeat === seat && this.h.phase !== 'finished';
    const botTag = sv?.bot || sv?.away || sv?.auto ? el('span', { class: 'bt' }, 'BOT') : null;
    const mate = this.teams && (seat - this.me + 4) % 2 === 0;
    const team = this.teams ? (mate ? ' mate' : ' rival') : '';
    return el('div', { class: `pbar ${pos}${turn ? ' turn' : ''}${team}`, 'data-seat': String(seat), title: this.name(seat) },
      this.avatarEl(seat, turn),
      el('div', { class: 'pname' }, el('span', { class: 'nm' }, this.short(seat)), botTag, this.teams ? el('span', { class: `tm${mate ? ' mate' : ''}` }, mate ? 'EŞİN' : 'RAKİP') : null),
      el('div', { class: 'pscore' }, this.fmt(this.v.totals[seat])),
      el('div', { class: 'pcnt' }, `${p.tileCount} taş`),
      this.seatBadge(seat), this.penaltyEl(seat));
  }

  private myInfo(): HTMLElement {
    const turn = this.myTurn();
    return el('div', { class: `pbar me${turn ? ' turn' : ''}${this.teams ? ' mate' : ''}`, 'data-seat': String(this.me) },
      el('div', { class: 'pname' }, turn ? 'SIRA SENDE' : this.teams ? `Sen + ${this.short(this.seatAt(2))}` : 'Sen'),
      el('div', { class: 'pscore' }, this.fmt(this.v.totals[this.me])),
      this.seatBadge(this.me), this.penaltyEl(this.me));
  }

  private meldEl(m: Meld): HTMLElement {
    const box = el('div', { class: `meld k-${m.kind}`, 'data-meld': m.id, onclick: (ev: MouseEvent) => this.tapMeld(m, null, ev) });
    m.tiles.forEach((mt, i) => {
      const t = tileEl(mt.tile, { okey: this.h.okey, joker: mt.joker, small: true });
      if (mt.joker) {
        t.dataset.mi = String(i);
        t.addEventListener('click', (ev) => { ev.stopPropagation(); this.tapMeld(m, i, ev as MouseEvent); });
      }
      box.append(t);
    });
    return box;
  }

  /** The board shell; layoutBoard() fills it once its size is known (so nothing ever scrolls). */
  private meldsEl(): HTMLElement {
    return el('div', { class: 'board' }, el('div', { class: 'series' }), el('div', { class: 'pairs' }));
  }

  /** Runs and sets go one per row, at their own number's column on a 1..13 grid (9-10-11 at 9..11,
   * a set of 7s at 7, a set of 13s flush right), in the order they were laid. When the rows run out
   * the next 13-wide block starts beside it. Pairs stack in their own panel on the right. Tile size is
   * the largest that fits everything with no scrolling. */
  private layoutBoard() {
    const board = this.root.querySelector('.board') as HTMLElement | null;
    if (!board || !this.st?.view?.hand) return;
    const series = board.querySelector('.series') as HTMLElement;
    const pairsEl = board.querySelector('.pairs') as HTMLElement;
    const h = this.h; const ctx = this.ctx();
    const melds = h.melds.filter((m) => m.kind !== 'pair');
    const pairs = h.melds.filter((m) => m.kind === 'pair');
    const W = board.clientWidth - 12; const H = board.clientHeight - 10;
    const size = `${W}x${H}:${h.melds.length}`;
    if (size === this.boardSize) return; // nothing changed since the last layout
    this.boardSize = size;
    if (W < 50 || H < 30) return;
    const g = 2; const zg = 10; const ratio = 1.36;
    const rackTile = this.rack.root.querySelector('.tile') as HTMLElement | null;
    const cap = Math.min(rackTile ? rackTile.offsetWidth * 0.8 : 40, 44);
    let pick = { cw: 8, rows: Math.max(1, melds.length, pairs.length), z: 1, pcols: pairs.length ? 1 : 0 };
    for (let cw = cap; cw >= 8; cw -= 0.5) {
      const ch = cw * ratio;
      const rows = Math.floor((H + g) / (ch + g));
      if (rows < 1) continue;
      const pcols = Math.ceil(pairs.length / rows);
      const pw = pcols ? pcols * (2 * cw + g + 6) + 10 : 0;
      const z = Math.max(1, Math.ceil(melds.length / rows));
      const need = z * (13 * cw + 12 * g) + (z - 1) * zg;
      if (need <= W - pw) { pick = { cw, rows, z, pcols }; break; }
    }
    const { cw, rows, z } = pick;
    board.style.setProperty('--cw', cw + 'px');
    board.style.setProperty('--ch', cw * ratio + 'px');
    board.style.setProperty('--cg', g + 'px');
    board.style.setProperty('--rows', String(rows));
    const col = (m: Meld) => {
      const sl = m.tiles.map((mt) => slotOf(mt, ctx));
      if (m.kind === 'run') return runInfo(sl)?.start ?? 1;
      const n = setInfo(sl)?.number ?? 1;
      return Math.min(n, 14 - m.tiles.length);
    };
    const zones = Array.from({ length: z }, () => el('div', { class: 'grid13' }));
    melds.forEach((m, i) => {
      const e = this.meldEl(m);
      e.style.gridColumn = `${col(m)} / span ${m.tiles.length}`;
      e.style.gridRow = String((i % rows) + 1);
      e.title = `${m.ownerSeat === this.me ? 'Senin' : this.short(m.ownerSeat) + "'in"} ${m.kind === 'run' ? 'serisi' : 'peri'}`;
      if (m.ownerSeat === this.me) e.classList.add('mine');
      zones[Math.floor(i / rows)].append(e);
    });
    series.replaceChildren(...zones);
    pairsEl.replaceChildren(...pairs.map((m) => {
      const e = this.meldEl(m);
      e.title = `${m.areaSeat === this.me ? 'Senin' : this.short(m.areaSeat) + "'in"} çifti`;
      if (m.areaSeat === this.me) e.classList.add('mine');
      return e;
    }));
    board.classList.toggle('haspairs', pairs.length > 0);
    board.classList.toggle('empty', melds.length + pairs.length === 0);
  }

  // ---------- action bar ----------
  private renderActions() {
    const bar = this.root.querySelector('.actionbar') as HTMLElement | null;
    if (bar) { bar.replaceChildren(); this.actionsInto(bar); }
  }

  private actionsInto(bar: HTMLElement) {
    const h = this.h;
    const btn = (label: string, fn: () => void, cls = '', disabled = false) =>
      el('button', { class: `btn ${cls}`, onclick: fn, disabled }, label);
    const mine = this.myTurn();
    const opened = this.iAmOpened();
    const sel = this.rack.selectedTiles();


    const main = el('div', { class: 'main' });
    let status = '';
    if (h.phase === 'finished') status = 'El bitti';
    else if (!mine) status = `${this.name(h.turnSeat)} oynuyor`;
    else if (h.phase === 'draw') status = 'Desteden çek ya da yandan al';
    else status = opened === 'none' ? 'Aç ya da bir taş at' : 'İndir, işle ya da taş at';
    if (mine && h.phase === 'act' && this.priv?.sideObligation) status = opened === 'none' ? 'Yandan aldığın taşla aç, yoksa +101 (Geri koy)' : 'Yandan aldığın taşı indir ya da işle, yoksa +101';
    let canOpenNow = false;
    if (opened === 'none' && h.phase !== 'finished' && this.assist) {
      const c0 = this.rackCount(); const t0 = this.threshold();
      canOpenNow = (c0.total >= t0.series && c0.sideIn && !h.players[this.me].declaredPairs) || (c0.pairs.length >= t0.pairs && c0.sideInPairs);
      if (canOpenNow && mine) status = h.phase === 'draw' ? 'Açabilirsin! Önce taş çek' : 'AÇABİLİRSİN! Aç düğmesine bas';
      else if (mine && h.phase === 'act' && this.priv?.sideObligation && c0.total >= t0.series && !c0.sideIn) status = 'Yandan aldığın taş perlerin dışında: "Seri diz"e bas';
      else if (canOpenNow) status = `${status} · elin açmaya hazır`;
    }

    if (opened === 'none' && h.phase !== 'finished') {
      const c = this.rackCount();
      const thr = this.threshold();
      const sOk = c.total >= thr.series && c.sideIn, pOk = c.pairs.length >= thr.pairs && c.sideInPairs;
      const sub = (main: string, n: string) => [el('span', {}, main), el('small', {}, n)];
      const declared = h.players[this.me].declaredPairs;
      if (mine && h.phase === 'act' && !this.assist) {
        if (!declared) main.append(btn('Seri aç', () => this.openSeries(), 'act'));
        main.append(btn('Çift aç', () => this.openPairs(), 'act'));
      } else if (!this.assist) {
        /* yardımsız: no counters */
      } else if (mine && h.phase === 'act') {
        if (!declared) main.append(el('button', { class: `btn act${sOk ? ' primary pulse' : ''}`, onclick: () => this.openSeries() }, ...sub('Seri aç', `${this.fmt(c.total)}/${thr.series}`)));
        main.append(el('button', { class: `btn act${pOk ? ' primary pulse' : ''}`, onclick: () => this.openPairs() }, ...sub('Çift aç', `${c.pairs.length}/${thr.pairs}`)));
      } else {
        if (!declared) main.append(el('span', { class: `count${sOk ? ' ok' : ''}` }, `Seri ${this.fmt(c.total)}`));
        main.append(el('span', { class: `count${pOk ? ' ok' : ''}` }, `Çift ${c.pairs.length}`));
      }
      if (mine && this.v.settings.rules.k5 && !declared) main.append(btn('Çifte git', () => this.act({ type: 'declarePairs' }), 'ghost'));
    }
    if (mine && h.phase === 'act') {
      if (opened !== 'none' && sel.length >= 2) main.append(btn('İndir', () => this.laySelected(), 'primary'));
      const rm = sel.length >= 2 ? [] : this.rackMelds();
      if (rm.length) main.append(btn(`Per aç ${rm.length}`, () => this.layRackMelds(), 'primary pulse'));
      const plan = opened !== 'none' && this.assist ? this.islekPlan() : [];
      if (plan.length) { const lays = plan.filter((a) => a.type === 'layMeld').length; main.append(btn(lays ? `İndir ve işle ${plan.length}` : `İşle ${plan.length}`, () => this.islemeAll(), 'primary pulse')); }
      if (sel.length === 1) main.append(btn('At', () => this.discard(sel[0].id), 'warn'));
      if (this.priv?.sideObligation && this.priv.sideTakenTileId !== null) main.append(btn('Geri koy', () => this.act({ type: 'returnSide' }), 'ghost'));
    }
    if (h.islekWindow && h.islekWindow.seat !== this.me && this.v.settings.rules.k9) main.append(btn('İŞLEK!', () => this.act({ type: 'pressIslek' }), 'danger'));
    if (sel.length) main.append(btn('✕', () => this.rack.clearSelection(), 'ghost small'));
    bar.append(el('div', { class: `status${canOpenNow ? ' ready' : ''}` }, status), main);
  }

  // ---------- results ----------
  private resultOverlay(): HTMLElement {
    const v = this.v; const h = this.h; const r = h.result!;
    const finisher = r.finisherSeat;
    const title = finisher === null ? 'Deste bitti' : finisher === this.me ? 'Bitirdin! 🎉' : `${this.name(finisher)} bitirdi`;
    const extra: string[] = [];
    if (r.finish?.pairs) extra.push('çiftle');
    if (r.finish?.okey) extra.push('okeyle');
    if (r.finish?.elden) extra.push('elden');
    const rows = r.seats.map((s) => el('tr', { class: s.seat === this.me ? 'me' : '' },
      el('td', {}, s.seat === this.me ? 'Sen' : this.name(s.seat)),
      el('td', { class: 'dim' }, REASON[s.reason] ?? s.reason),
      el('td', { class: 'num' }, this.fmt(s.total)),
      el('td', { class: 'num b' }, this.fmt(v.totals[s.seat])),
    ));
    const done = v.status === 'finished';
    const winners = v.winner?.seats ?? [];
    const card = el('div', { class: 'card result' },
      el('h2', {}, done ? (winners.includes(this.me) ? 'Kazandın! 🏆' : `Kazanan: ${winners.map((s) => this.name(s)).join(', ')}`) : title),
      done ? el('p', { class: 'dim' }, `${title} · ${v.settings.hands} el bitti`) : extra.length ? el('p', { class: 'dim' }, `${extra.join(', ')} bitiş · ×${r.multiplier}`) : null,
      el('table', { class: 'scores' }, el('tr', {}, el('th', {}, ''), el('th', {}, ''), el('th', { class: 'num' }, 'Bu el'), el('th', { class: 'num' }, 'Toplam')), ...rows),
      done
        ? el('div', { class: 'row' },
          this.st!.host ? el('button', { class: 'btn primary', onclick: () => this.d.again() }, 'Yeni oyun') : el('span', { class: 'dim' }, 'Oda sahibi yeni oyunu başlatabilir'),
          el('button', { class: 'btn ghost', onclick: () => this.d.leave() }, 'Masadan kalk'))
        : el('p', { class: 'dim next' }, 'Sonraki el başlıyor…'),
    );
    if (!done) this.timerEls.push({ el: card.querySelector('.next') as HTMLElement, deadline: v.nextHandAt ?? 0, total: 10000, mine: false });
    return el('div', { class: 'overlay' }, card);
  }

  // ---------- chat ----------
  private mySeatView() { return this.st?.room.seats[this.me] ?? null; }

  private chatButton(): HTMLElement {
    const chat = this.st!.room.chat;
    const unread = this.chatOpen ? 0 : chat.filter((c) => c.t > this.chatSeen && c.seat !== this.me).length;
    return el('button', { class: 'icon chatbtn', title: 'Sohbet', onclick: () => { this.chatOpen = !this.chatOpen; if (!this.chatOpen) this.chatEl = null; this.render(); } }, '💬',
      unread ? el('span', { class: 'unread' }, unread > 9 ? '9+' : String(unread)) : null);
  }

  /** The chat panel is built once and kept while open, so typing survives the frequent re-renders. */
  private chatPanel(): HTMLElement {
    const chat = this.st!.room.chat;
    if (chat.length) this.chatSeen = Math.max(this.chatSeen, chat[chat.length - 1].t);
    if (!this.chatEl) {
      const input = el('input', { class: 'chatin', maxlength: 80, placeholder: 'Mesaj yaz…', enterkeyhint: 'send' }) as HTMLInputElement;
      const sendText = () => { const t = input.value.trim(); if (!t) return; this.d.chat(t); input.value = ''; input.focus(); };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') sendText(); });
      const close = () => { this.chatOpen = false; this.chatEl = null; this.render(); };
      const list = el('div', { class: 'cllist' });
      const panel = el('div', { class: 'chatpanel' },
        el('div', { class: 'chead' }, el('b', {}, 'Sohbet'), el('button', { class: 'btn ghost small', onclick: close }, '✕')),
        list,
        el('div', { class: 'quick' }, ...QUICK.map((q) => el('button', { class: 'q', onclick: () => this.d.chat(q) }, q))),
        el('div', { class: 'row' }, input, el('button', { class: 'btn primary', onclick: sendText }, 'Gönder')),
      );
      this.chatEl = { panel, list, n: -1 };
    }
    const key = chat.length ? chat[chat.length - 1].t + chat.length : 0;
    if (this.chatEl.n !== key) {
      this.chatEl.n = key;
      const { list } = this.chatEl;
      list.replaceChildren(...(chat.length ? chat : [{ seat: -1, name: '', text: 'Henüz mesaj yok. Selam ver!', t: 0 }]).map((c) =>
        el('div', { class: `cl${c.seat < 0 ? ' sys' : ''}${c.seat === this.me ? ' mine' : ''}` }, c.seat >= 0 ? el('b', {}, c.seat === this.me ? 'Sen' : c.name) : null, c.seat >= 0 ? ': ' : '', c.text)));
      requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
    }
    return this.chatEl.panel;
  }

  // ---------- discard history ----------
  private openPiles() { this.pilesOpen = true; this.pilesScroll = 0; this.render(); }

  private pilesOverlay(): HTMLElement {
    const h = this.h;
    const close = () => { this.pilesOpen = false; this.render(); };
    // play order starting with me: me -> right -> top -> left
    const order = [0, 1, 2, 3].map((k) => (this.me + k) % 4);
    const rows = order.map((seat) => {
      const sv = this.st!.room.seats[seat];
      const pile = h.discards[seat];
      return el('div', { class: 'prow' },
        el('div', { class: 'pname' }, seat === this.me ? 'Sen' : sv?.name ?? '—', el('small', { class: 'dim' }, ` ${pile.length}`)),
        el('div', { class: 'ptiles' }, ...(pile.length ? pile.map((d) => {
          const t = tileEl(d.tile, { okey: h.okey, small: true });
          if (d.penalized) t.classList.add('penal');
          if (d.returned) t.classList.add('gone');
          return t;
        }) : [el('span', { class: 'dim' }, 'henüz atmadı')])));
    });
    // how many copies of each tile are out of play (discarded, on the table, gösterge)
    const seen = new Map<string, number>();
    const add = (t: Tile) => { const id = identityOf(t, h.okey); const k = `${id.color}${id.number}`; seen.set(k, (seen.get(k) ?? 0) + 1); };
    for (const pile of h.discards) for (const d of pile) if (!d.returned) add(d.tile);
    for (const m of h.melds) for (const mt of m.tiles) add(mt.tile);
    add(h.gosterge);
    const colors = ['red', 'yellow', 'blue', 'black'] as const;
    const grid = el('div', { class: 'seengrid' }, ...colors.map((c) => el('div', { class: 'srow' }, ...Array.from({ length: 13 }, (_, i) => {
      const n = seen.get(`${c}${i + 1}`) ?? 0;
      const isOkey = h.okey.color === c && h.okey.number === i + 1;
      return el('div', { class: `scell c-${c} s${Math.min(n, 2)}${isOkey ? ' okey' : ''}`, title: `${n}/2 görünüyor` }, String(i + 1));
    }))));
    const card = el('div', { class: 'card piles', onscroll: () => { this.pilesScroll = card.scrollTop; } },
        el('div', { class: 'chead' }, el('b', {}, 'Atılan taşlar'), el('button', { class: 'btn ghost small', onclick: close }, '✕')),
        ...rows,
        el('div', { class: 'chead' }, el('b', {}, 'Görünen taşlar'), el('small', { class: 'dim' }, 'soluk: 1 tanesi çıktı · üstü çizili: ikisi de çıktı (atılan, masada, gösterge)')),
        grid);
    requestAnimationFrame(() => { card.scrollTop = this.pilesScroll; });
    return el('div', { class: 'overlay', onclick: (e: Event) => { if (e.target === e.currentTarget) close(); } }, card);
  }

  private chatBubbles() {
    const now = Date.now() + this.d.clockOffset();
    const recent = this.st!.room.chat.filter((c) => c.seat >= 0 && now - c.t < 5000);
    for (const c of recent) {
      const target = this.root.querySelector(`[data-seat="${c.seat}"]`);
      if (!target) continue;
      target.querySelector('.bubble')?.remove();
      target.append(el('div', { class: 'bubble' }, c.text));
      if (c.t > this.lastChatT) { this.lastChatT = c.t; if (c.seat !== this.me) { sfx.tick(); vibrate(10); } }
    }
  }

  // ---------- timers ----------
  private tick(force = false) {
    if (!this.st?.view?.hand) return;
    const now = Date.now() + this.d.clockOffset();
    for (const t of this.timerEls) {
      const left = Math.max(0, t.deadline - now);
      if (t.el.classList.contains('ring')) t.el.style.setProperty('--p', String(Math.min(1, left / t.total)));
      else if (t.el.classList.contains('tbar') || t.el.classList.contains('turnline')) {
        (t.el.firstElementChild as HTMLElement).style.width = `${Math.min(100, (left / t.total) * 100)}%`;
        t.el.classList.toggle('low', left < 8000);
        const sec = Math.ceil(left / 1000);
        if (t.mine && sec <= 5 && sec > 0 && sec !== this.lastTick) { this.lastTick = sec; sfx.tick(); }
      } else t.el.textContent = `Sonraki el ${Math.ceil(left / 1000)} sn içinde başlıyor…`;
    }
    void force;
  }
}

export function roomTitle(r: RoomView) { return `Oda ${r.code}`; }
export { tileText };
