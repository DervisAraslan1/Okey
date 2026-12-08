// Rooms: seats, match state, bots and timers. All game rules live in the engine.
import { applyAction, DEFAULT_SETTINGS, EngineError, privateView, publicView, startMatch, type Action, type MatchState, type TableSettings } from '@okey/engine';
import { decide, fallbackDiscard, shouldPressIslek } from '@okey/bot';
import type { ChatLine, RoomView, ServerMsg } from '@okey/shared';

export interface Occupant {
  uid: string;
  name: string;
  bot: boolean;
  connected: boolean;
  left: boolean;      // left mid-game: bot plays until they come back
  auto?: boolean;     // player handed their seat to the bot ("bota devret")
  lastSeen: number;
}

export interface Room {
  code: string;
  hostUid: string;
  settings: TableSettings;
  seats: (Occupant | null)[];
  match: MatchState | null;
  chat: ChatLine[];
  updatedAt: number;
}

const GRACE_MS = 4000;            // a disconnected player keeps the turn this long
/** Bot thinking pause multiplier; 1 in production, smaller for local test runs (BOT_PACE=0.15). */
const BOT_PACE = Math.min(1, Math.max(0.05, Number(process.env.BOT_PACE ?? 1) || 1));
const BOT_NAMES = ['Bot Ayşe', 'Bot Cemil', 'Bot Nuri', 'Bot Sevim', 'Bot Rıza', 'Bot Hülya'];
const CODE_ABC = 'ABCDEFGHJKLMNPRSTUVYZ23456789';

export type Send = (uid: string, msg: ServerMsg) => void;

export class Rooms {
  rooms = new Map<string, Room>();
  private timers = new Map<string, NodeJS.Timeout>();
  private islekTimers = new Map<string, NodeJS.Timeout>();
  constructor(private send: Send, private onChange: () => void) {}

  // ---------- lookups ----------
  roomOf(uid: string): Room | null {
    for (const r of this.rooms.values()) if (r.seats.some((s) => s && !s.bot && s.uid === uid)) return r;
    return null;
  }
  seatOf(room: Room, uid: string): number | null {
    const i = room.seats.findIndex((s) => s && !s.bot && s.uid === uid);
    return i < 0 ? null : i;
  }

  // ---------- lobby ----------
  create(uid: string, name: string, settings?: Partial<TableSettings>): Room {
    this.leave(uid);
    let code = '';
    do { code = Array.from({ length: 5 }, () => CODE_ABC[Math.floor(Math.random() * CODE_ABC.length)]).join(''); } while (this.rooms.has(code));
    const room: Room = {
      code, hostUid: uid, settings: sanitizeSettings(settings ?? {}, DEFAULT_SETTINGS),
      seats: [human(uid, name), null, null, null], match: null, chat: [], updatedAt: Date.now(),
    };
    this.rooms.set(code, room);
    this.changed(room);
    return room;
  }

  join(uid: string, name: string, code: string): Room {
    const room = this.rooms.get(code.trim().toUpperCase());
    if (!room) throw new EngineError('ROOM_NOT_FOUND');
    const mine = this.seatOf(room, uid);
    if (mine !== null) { this.connect(uid, name); return room; }
    const current = this.roomOf(uid);
    if (current && current !== room) this.leave(uid);
    const playing = room.match?.status === 'playing';
    // lobby: empty seat first, then a bot seat; mid-game: take over a bot seat
    let seat = playing ? -1 : room.seats.findIndex((s) => s === null);
    if (seat < 0) seat = room.seats.findIndex((s) => s?.bot);
    if (seat < 0) seat = room.seats.findIndex((s) => s && s.left && !s.connected && playing);
    if (seat < 0) throw new EngineError('ROOM_FULL');
    room.seats[seat] = human(uid, name);
    if (room.match) room.match.seats[seat] = { uid, name };
    this.sysChat(room, `${name} masaya oturdu`);
    this.changed(room);
    return room;
  }

  leave(uid: string) {
    const room = this.roomOf(uid);
    if (!room) return;
    const seat = this.seatOf(room, uid)!;
    const occ = room.seats[seat]!;
    if (room.match?.status === 'playing') {
      occ.left = true; occ.connected = false;
      this.sysChat(room, `${occ.name} ayrıldı, yerine bot oynuyor`);
    } else {
      room.seats[seat] = null;
      this.sysChat(room, `${occ.name} ayrıldı`);
    }
    this.send(uid, { t: 'left' });
    this.fixHost(room);
    if (!room.seats.some((s) => s && !s.bot && !s.left)) { this.drop(room); return; }
    this.changed(room);
  }

  connect(uid: string, name?: string) {
    const room = this.roomOf(uid);
    if (!room) return;
    const occ = room.seats[this.seatOf(room, uid)!]!;
    const wasAway = occ.left || !occ.connected;
    occ.connected = true; occ.left = false; occ.lastSeen = Date.now();
    if (name) { occ.name = name; if (room.match) room.match.seats[room.seats.indexOf(occ)].name = name; }
    if (wasAway && room.match?.status === 'playing') this.sysChat(room, `${occ.name} geri döndü`);
    this.changed(room);
  }

  disconnect(uid: string) {
    const room = this.roomOf(uid);
    if (!room) return;
    const occ = room.seats[this.seatOf(room, uid)!]!;
    occ.connected = false; occ.lastSeen = Date.now();
    this.changed(room);
  }

  setSettings(uid: string, s: Partial<TableSettings>) {
    const room = this.hostRoom(uid);
    if (room.match?.status === 'playing') throw new EngineError('ALREADY_STARTED');
    room.settings = sanitizeSettings(s, room.settings);
    this.changed(room);
  }

  addBot(uid: string) {
    const room = this.hostRoom(uid);
    if (room.match?.status === 'playing') throw new EngineError('ALREADY_STARTED');
    const seat = room.seats.findIndex((s) => s === null);
    if (seat < 0) throw new EngineError('ROOM_FULL');
    room.seats[seat] = this.newBot(room);
    this.changed(room);
  }

  removeSeat(uid: string, seat: number) {
    const room = this.hostRoom(uid);
    if (room.match?.status === 'playing') throw new EngineError('ALREADY_STARTED');
    const occ = room.seats[seat];
    if (!occ || (!occ.bot && occ.uid === uid)) return;
    room.seats[seat] = null;
    if (!occ.bot) { this.send(occ.uid, { t: 'left' }); this.sysChat(room, `${occ.name} masadan çıkarıldı`); }
    this.changed(room);
  }

  /** Host swaps two seats in the lobby (who partners whom in teams mode: seats 0+2 vs 1+3). */
  swapSeats(uid: string, a: number, b: number) {
    const room = this.hostRoom(uid);
    if (room.match?.status === 'playing') throw new EngineError('ALREADY_STARTED');
    if (![a, b].every((x) => Number.isInteger(x) && x >= 0 && x < 4) || a === b) return;
    [room.seats[a], room.seats[b]] = [room.seats[b], room.seats[a]];
    this.changed(room);
  }

  start(uid: string) {
    const room = this.hostRoom(uid);
    if (room.match?.status === 'playing') throw new EngineError('ALREADY_STARTED');
    for (let i = 0; i < 4; i++) if (!room.seats[i]) room.seats[i] = this.newBot(room);
    const seats = room.seats.map((s) => ({ uid: s!.uid, name: s!.name }));
    room.match = startMatch(room.settings, seats, (Math.random() * 2 ** 31) >>> 0, Date.now());
    room.chat = room.chat.slice(-5);
    this.sysChat(room, 'Oyun başladı, iyi şanslar!');
    this.changed(room);
  }

  again(uid: string) {
    const room = this.hostRoom(uid);
    if (room.match?.status === 'playing') throw new EngineError('ALREADY_STARTED');
    room.match = null;
    room.seats = room.seats.map((s) => (s && !s.bot && s.left ? null : s));
    for (const s of room.seats) if (s) s.auto = false;
    this.changed(room);
  }

  act(uid: string, action: Action) {
    const room = this.roomOf(uid);
    if (!room || !room.match) throw new EngineError('NOT_PLAYING');
    if (action.type === 'nextHand' || action.type === 'timeout') throw new EngineError('BAD_MESSAGE');
    const seat = this.seatOf(room, uid)!;
    room.seats[seat]!.lastSeen = Date.now();
    if (room.seats[seat]!.auto) { room.seats[seat]!.auto = false; this.sysChat(room, `${room.seats[seat]!.name} masaya döndü`); }
    applyAction(room.match, action, { now: Date.now(), seat });
    this.changed(room);
  }

  setAuto(uid: string, on: boolean) {
    const room = this.roomOf(uid);
    if (!room || room.match?.status !== 'playing') throw new EngineError('NOT_PLAYING');
    const occ = room.seats[this.seatOf(room, uid)!]!;
    if (!!occ.auto === on) return;
    occ.auto = on;
    occ.lastSeen = Date.now();
    this.sysChat(room, on ? `${occ.name} yerine bot oynuyor` : `${occ.name} masaya döndü`);
    this.changed(room);
  }

  chat(uid: string, text: string) {
    const room = this.roomOf(uid);
    if (!room) throw new EngineError('NOT_IN_ROOM');
    const seat = this.seatOf(room, uid)!;
    const clean = text.replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!clean) return;
    room.chat.push({ seat, name: room.seats[seat]!.name, text: clean, t: Date.now() });
    room.chat = room.chat.slice(-30);
    this.changed(room);
  }

  // ---------- views ----------
  roomView(room: Room): RoomView {
    return {
      code: room.code,
      settings: room.settings,
      seats: room.seats.map((s) => s && ({ name: s.name, bot: s.bot, away: !s.bot && (s.left || !s.connected), auto: !!s.auto, host: !s.bot && s.uid === room.hostUid })),
      phase: !room.match ? 'lobby' : room.match.status === 'playing' ? 'playing' : 'finished',
      chat: room.chat,
    };
  }

  broadcast(room: Room) {
    const rv = this.roomView(room);
    const pub = room.match ? publicView(room.match) : null;
    room.seats.forEach((s, seat) => {
      if (!s || s.bot || !s.connected) return;
      this.send(s.uid, {
        t: 'state', room: rv, view: pub, seat, host: s.uid === room.hostUid,
        priv: room.match ? privateView(room.match, seat) : null, now: Date.now(),
      });
    });
  }

  sendState(uid: string) {
    const room = this.roomOf(uid);
    if (room) this.broadcast(room);
  }

  // ---------- timers / bots ----------
  private botControlled(room: Room, seat: number, now: number): boolean {
    const s = room.seats[seat];
    if (!s || s.bot || s.left || s.auto) return true;
    return !s.connected && now - s.lastSeen >= GRACE_MS;
  }

  schedule(room: Room) {
    const old = this.timers.get(room.code);
    if (old) clearTimeout(old);
    this.timers.delete(room.code);
    const m = room.match;
    if (!m || m.status !== 'playing' || !m.hand) return;
    const now = Date.now();
    const h = m.hand;
    let delay: number;
    let job: () => void;
    if (h.phase === 'finished') {
      delay = Math.max(0, (m.nextHandAt ?? now) - now) + 60; // setTimeout may fire a few ms early -> TOO_EARLY
      job = () => this.safe(room, () => applyAction(m, { type: 'nextHand' }, { now: Date.now(), seat: null }));
    } else if (this.botControlled(room, h.turnSeat, now)) {
      delay = (h.phase === 'draw' ? 900 + Math.random() * 700 : 650 + Math.random() * 450) * BOT_PACE;
      job = () => this.botStep(room);
    } else {
      const s = room.seats[h.turnSeat]!;
      const graceEnd = s.connected ? Infinity : s.lastSeen + GRACE_MS;
      const deadline = h.turnDeadline + 300;
      delay = Math.max(0, Math.min(deadline, graceEnd) - now);
      job = () => {
        if (Date.now() >= m.hand!.turnDeadline) this.safe(room, () => applyAction(m, { type: 'timeout' }, { now: Date.now(), seat: null }));
        else this.schedule(room);
      };
    }
    this.timers.set(room.code, setTimeout(job, delay));
    this.scheduleIslek(room);
  }

  private scheduleIslek(room: Room) {
    const m = room.match!;
    if (!m.settings.rules.k9 || !m.hand?.islekWindow || this.islekTimers.has(room.code)) return;
    const window = m.hand.islekWindow;
    const t = setTimeout(() => {
      this.islekTimers.delete(room.code);
      if (m.hand?.islekWindow !== window) return;
      const now = Date.now();
      for (let s = 0; s < 4; s++) {
        if (this.botControlled(room, s, now) && shouldPressIslek(m, s)) {
          this.safe(room, () => applyAction(m, { type: 'pressIslek' }, { now, seat: s }));
          return;
        }
      }
    }, 500 + Math.random() * 600);
    this.islekTimers.set(room.code, t);
  }

  private botStep(room: Room) {
    const m = room.match;
    if (!m || m.status !== 'playing' || !m.hand || m.hand.phase === 'finished') return this.schedule(room);
    const seat = m.hand.turnSeat;
    const now = Date.now();
    let action = decide(m, seat);
    try { applyAction(m, action, { now, seat }); }
    catch (e) {
      console.warn(`[${room.code}] bot ${seat} ${action.type} rejected:`, e instanceof EngineError ? e.code : e);
      try { action = fallbackDiscard(m, seat); applyAction(m, action, { now, seat }); }
      catch { try { applyAction(m, { type: 'timeout' }, { now: m.hand.turnDeadline + 1, seat: null }); } catch (e3) { console.error('bot stuck', e3); } }
    }
    this.changed(room);
  }

  private safe(room: Room, fn: () => void) {
    try { fn(); } catch (e) { console.warn(`[${room.code}] timer action failed:`, e instanceof EngineError ? e.code : e); }
    this.changed(room);
  }

  // ---------- helpers ----------
  private hostRoom(uid: string): Room {
    const room = this.roomOf(uid);
    if (!room) throw new EngineError('NOT_IN_ROOM');
    if (room.hostUid !== uid) throw new EngineError('NOT_HOST');
    return room;
  }

  private fixHost(room: Room) {
    const host = room.seats.find((s) => s && !s.bot && s.uid === room.hostUid && !s.left);
    if (host) return;
    const next = room.seats.find((s) => s && !s.bot && !s.left);
    if (next) room.hostUid = next.uid;
  }

  private newBot(room: Room): Occupant {
    const used = new Set(room.seats.filter(Boolean).map((s) => s!.name));
    const name = BOT_NAMES.find((n) => !used.has(n)) ?? `Bot ${Math.floor(Math.random() * 100)}`;
    return { uid: `bot-${Math.random().toString(36).slice(2, 10)}`, name, bot: true, connected: true, left: false, lastSeen: Date.now() };
  }

  private sysChat(room: Room, text: string) {
    room.chat.push({ seat: -1, name: '', text, t: Date.now() });
    room.chat = room.chat.slice(-30);
  }

  private drop(room: Room) {
    const t = this.timers.get(room.code); if (t) clearTimeout(t);
    const i = this.islekTimers.get(room.code); if (i) clearTimeout(i);
    this.timers.delete(room.code); this.islekTimers.delete(room.code);
    this.rooms.delete(room.code);
    this.onChange();
  }

  changed(room: Room) {
    room.updatedAt = Date.now();
    this.broadcast(room);
    this.schedule(room);
    this.onChange();
  }

  /** Remove rooms nobody has looked at for a while. */
  sweep(maxIdleMs: number) {
    const now = Date.now();
    for (const room of [...this.rooms.values()]) {
      const anyone = room.seats.some((s) => s && !s.bot && s.connected);
      if (!anyone && now - room.updatedAt > maxIdleMs) this.drop(room);
    }
  }

  // ---------- persistence ----------
  dump(): string { return JSON.stringify([...this.rooms.values()]); }
  load(json: string) {
    const list = JSON.parse(json) as Room[];
    for (const r of list) {
      r.seats.forEach((s) => { if (s && !s.bot) { s.connected = false; s.lastSeen = Date.now(); } });
      if (r.match?.hand && r.match.status === 'playing') {
        // give everyone a fresh clock after a restart
        const h = r.match.hand;
        if (h.phase !== 'finished') h.turnDeadline = Date.now() + r.match.settings.turnSeconds * 1000;
        else r.match.nextHandAt = Date.now() + 5000;
      }
      this.rooms.set(r.code, r);
      this.schedule(r);
    }
  }
}

function human(uid: string, name: string): Occupant {
  return { uid, name, bot: false, connected: true, left: false, lastSeen: Date.now() };
}

export function sanitizeSettings(s: Partial<TableSettings>, base: TableSettings): TableSettings {
  const out: TableSettings = { ...base, rules: { ...base.rules } };
  if (s.mode === 'single' || s.mode === 'teams') out.mode = s.mode;
  if ([5, 7, 9, 11].includes(s.hands as number)) out.hands = s.hands!;
  if (typeof s.turnSeconds === 'number') out.turnSeconds = Math.min(120, Math.max(15, Math.round(s.turnSeconds)));
  if (s.finishReward === 'finisher' || s.finishReward === 'opponents') out.finishReward = s.finishReward;
  if (s.k6Mode === 'self' || s.k6Mode === 'others') out.k6Mode = s.k6Mode;
  if (typeof s.assist === 'boolean') out.assist = s.assist;
  if (typeof s.k4Team === 'boolean') out.k4Team = s.k4Team;
  if (s.rules) for (const k of Object.keys(out.rules) as (keyof TableSettings['rules'])[]) if (typeof s.rules[k] === 'boolean') out.rules[k] = s.rules[k];
  return out;
}
