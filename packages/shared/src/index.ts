// Messages between browser and server, plus labels both sides show.
import type { Action, PrivateHandView, PublicMatchView, RuleFlags, TableSettings } from '@okey/engine';

export interface SeatView {
  name: string;
  bot: boolean;        // a real bot seat
  away: boolean;       // human seat currently played by the bot (left / disconnected)
  auto: boolean;       // human handed the seat to the bot on purpose
  host: boolean;
}

export interface RoomView {
  code: string;
  settings: TableSettings;
  seats: (SeatView | null)[];
  phase: 'lobby' | 'playing' | 'finished';
  chat: ChatLine[];
}

export interface ChatLine { seat: number; name: string; text: string; t: number }

export type ClientMsg =
  | { t: 'hello'; token: string; name: string }
  | { t: 'create'; settings?: Partial<TableSettings> }
  | { t: 'join'; code: string }
  | { t: 'leave' }
  | { t: 'settings'; settings: Partial<TableSettings> }
  | { t: 'addBot' }
  | { t: 'removeSeat'; seat: number }
  | { t: 'swapSeats'; a: number; b: number }
  | { t: 'start' }
  | { t: 'again' }
  | { t: 'act'; action: Action }
  | { t: 'chat'; text: string }
  | { t: 'auto'; on: boolean }
  | { t: 'ping' };

export type ServerMsg =
  | { t: 'hello'; uid: string; room: string | null }
  | { t: 'state'; room: RoomView; view: PublicMatchView | null; seat: number | null; host: boolean; priv: PrivateHandView | null; now: number }
  | { t: 'left' }
  | { t: 'error'; code: string; message?: string }
  | { t: 'pong'; now: number };

export const RULES: { key: keyof RuleFlags; title: string; desc: string }[] = [
  { key: 'k1', title: 'İlk tur yandan alma yok', desc: 'Her elin ilk 4 atışı yandan alınamaz.' },
  { key: 'k2', title: 'Yandan açtırma cezası', desc: 'Yandan aldığın taşla açarsan, taşı atan puanın ×10 (çiftte ×20) ceza yer.' },
  { key: 'k3', title: 'Gösterge eşi çiftte joker', desc: 'Göstergenin eşi çift yaparken okey gibi davranır.' },
  { key: 'k4', title: 'Katlamalı açma', desc: 'Sonra açan, en yüksek açılıştan fazlasıyla açmalı.' },
  { key: 'k5', title: 'Çifte gitme', desc: 'Açmadan önce "çifte gidiyorum" denebilir; açamazsan 404.' },
  { key: 'k6', title: 'Yüksek açılış bonusu', desc: '150+ seri ya da 7+ çiftle açana -101.' },
  { key: 'k7', title: 'Üçlü sayma', desc: 'Puanlar "33 yan 2" gibi gösterilir.' },
  { key: 'k8', title: 'Çalınan okeyi sakla', desc: 'Yerden alınan okey aynı tur kullanılmak zorunda değil.' },
  { key: 'k9', title: 'İşlek okuma', desc: 'İşlek/okey atınca ceza ancak biri "İŞLEK!" derse yazılır.' },
  { key: 'k10', title: 'Cezasız iade', desc: 'Yandan alıp kullanamazsan ceza yok, taş geri konur.' },
];

export const ERRORS: Record<string, string> = {
  ROOM_NOT_FOUND: 'Oda bulunamadı',
  ROOM_FULL: 'Oda dolu',
  NOT_HOST: 'Bunu sadece oda sahibi yapabilir',
  NOT_IN_ROOM: 'Bir odada değilsin',
  ALREADY_STARTED: 'Oyun başladı',
  NOT_YOUR_TURN: 'Sıra sende değil',
  MUST_DRAW_FIRST: 'Önce taş çek',
  ALREADY_DREW: 'Zaten taş çektin',
  NO_SIDE_TILE: 'Yanda alınacak taş yok',
  NOT_LAST_DISCARD: 'Sadece son atılan taş alınır',
  SIDE_TILE_PENALIZED: 'Cezalı taş yandan alınamaz',
  K1_FIRST_ROUND: 'İlk turda yandan alınmaz',
  K5_BLOCKED: 'Çifte gidenin taşı alınamaz',
  ALREADY_OPENED: 'Zaten açtın',
  BELOW_THRESHOLD: 'Açmak için yetmiyor',
  INVALID_MELD: 'Geçersiz per',
  PAIR_IN_SERIES_OPEN: 'Seri açarken çift olmaz',
  NON_PAIR_IN_PAIRS_OPEN: 'Çift açarken sadece çift olur',
  NOT_OPENED: 'Önce açman lazım',
  NO_PAIR_OPENER: 'Çift açan yok, çift indiremezsin',
  PAIRS_OPENER_NO_MELD: 'Çift açan per indiremez',
  CANNOT_EXTEND: 'Bu taş buraya işlenmez',
  EXTEND_LIMIT: 'Bir uca turda en fazla 2 taş',
  CANNOT_STEAL: 'Okey bu taşla alınamaz',
  STOLEN_OKEY_MUST_BE_USED: 'Aldığın okeyi bu tur kullanmalısın',
  TILE_NOT_IN_RACK: 'Taş elinde değil',
  DUPLICATE_TILE: 'Aynı taş iki kez',
  EMPTY_MELD: 'Taş seçmedin',
  DECLARED_PAIRS_ONLY: 'Çifte gittin, sadece çift açabilirsin',
  NOTHING_TO_RETURN: 'Geri konacak taş yok',
  HAND_FINISHED: 'El bitti',
  NOT_PLAYING: 'Oyun yok',
  RATE: 'Çok hızlı',
  BAD_MESSAGE: 'Geçersiz istek',
};

export function errorText(code: string): string { return ERRORS[code] ?? code; }
