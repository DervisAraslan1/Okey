// App shell: connection, home, lobby, settings; hands the table to Table.
import './style.css';
import type { TableSettings } from '@okey/engine';
import { RULES, errorText, type ClientMsg, type ServerMsg } from '@okey/shared';
import { Table } from './table';
import { el, prefs, sfx, THEMES, toast } from './util';

type State = Extract<ServerMsg, { t: 'state' }>;

const app = document.getElementById('app')!;
document.documentElement.dataset.theme = prefs.theme;

// ---------- connection ----------
let ws: WebSocket | null = null;
let queue: ClientMsg[] = [];
let retry = 0;
let online = false;
let offset = 0; // server clock - local clock
let state: State | null = null;
let inRoom: string | null = null;
let table: Table | null = null;
let helloDone = false;

function connect() {
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  ws = new WebSocket(url);
  ws.onopen = () => {
    online = true; retry = 0;
    ws!.send(JSON.stringify({ t: 'hello', token: prefs.token, name: prefs.name || 'Oyuncu' } satisfies ClientMsg));
    const q = queue; queue = [];
    for (const m of q) ws!.send(JSON.stringify(m));
    netBadge();
  };
  ws.onmessage = (e) => onMsg(JSON.parse(e.data) as ServerMsg);
  ws.onclose = () => {
    online = false; netBadge();
    setTimeout(connect, Math.min(8000, 500 * 2 ** retry++));
  };
}

function send(m: ClientMsg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  else queue.push(m);
}

function netBadge() {
  let b = document.getElementById('net');
  if (online) { b?.remove(); return; }
  if (!b) { b = el('div', { id: 'net' }, 'Bağlantı koptu, yeniden bağlanıyor…'); document.body.append(b); }
}

setInterval(() => { if (online) send({ t: 'ping' }); }, 25_000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && ws && ws.readyState !== WebSocket.OPEN) { try { ws.close(); } catch { /* */ } } });

function onMsg(m: ServerMsg) {
  switch (m.t) {
    case 'hello':
      helloDone = true;
      inRoom = m.room;
      if (!m.room) {
        const code = codeFromUrl();
        if (code && prefs.name) send({ t: 'join', code });
        else render();
      }
      break;
    case 'state':
      offset = m.now - Date.now();
      state = m;
      inRoom = m.room.code;
      // the host's ticks are remembered in this browser for the next room
      if (m.host) { try { localStorage.setItem('okey.settings', JSON.stringify(m.room.settings)); } catch { /* private mode */ } }
      if (location.pathname !== '/' + m.room.code) history.replaceState(null, '', '/' + m.room.code);
      render();
      break;
    case 'left':
      state = null; inRoom = null;
      history.replaceState(null, '', '/');
      render();
      break;
    case 'error':
      toast(errorText(m.code), 'bad');
      sfx.bad();
      if (m.code === 'ROOM_NOT_FOUND') { history.replaceState(null, '', '/'); render(); }
      break;
    case 'pong':
      offset = m.now - Date.now();
      break;
  }
}

function codeFromUrl(): string | null {
  const c = location.pathname.replace(/^\//, '').toUpperCase();
  return /^[A-Z0-9]{5}$/.test(c) ? c : null;
}

// ---------- screens ----------
let swapPick: number | null = null;

function savedSettings(): Partial<TableSettings> | undefined {
  try { const s = localStorage.getItem('okey.settings'); return s ? JSON.parse(s) : undefined; } catch { return undefined; }
}

function render() {
  if (!helloDone) { app.replaceChildren(el('div', { class: 'splash' }, el('div', { class: 'logo' }, '101'), el('p', {}, 'Bağlanıyor…'))); return; }
  if (!state || !inRoom) { destroyTable(); app.replaceChildren(home()); return; }
  if (state.room.phase === 'lobby') { destroyTable(); app.replaceChildren(lobby(state)); return; }
  if (!table) {
    table = new Table({
      send: (action) => send({ t: 'act', action }),
      leave: () => leave(),
      again: () => send({ t: 'again' }),
      chat: (text) => send({ t: 'chat', text }),
      setAuto: (on) => send({ t: 'auto', on }),
      openSettings: () => settingsModal(true),
      clockOffset: () => offset,
    });
  }
  table.update(state);
  if (app.firstElementChild !== table.root) app.replaceChildren(table.root);
}

function destroyTable() { table?.destroy(); table = null; }

function leave() {
  if (state?.room.phase === 'playing' && !confirm('Oyundan çıkarsan yerine bot oynar. Çıkılsın mı?')) return;
  send({ t: 'leave' });
}

function nameInput(): HTMLInputElement {
  const i = el('input', { class: 'name', maxlength: 16, placeholder: 'Adın', value: prefs.name, autocomplete: 'nickname' }) as HTMLInputElement;
  i.addEventListener('input', () => { prefs.name = i.value.trim(); });
  return i;
}

function needName(i: HTMLInputElement): boolean {
  const n = i.value.trim();
  if (!n) { toast('Önce adını yaz', 'bad'); i.focus(); return true; }
  prefs.name = n;
  send({ t: 'hello', token: prefs.token, name: n });
  return false;
}

function home(): HTMLElement {
  const name = nameInput();
  const urlCode = codeFromUrl();
  const code = el('input', { class: 'code', maxlength: 5, placeholder: 'ODA KODU', value: urlCode ?? '', autocapitalize: 'characters' }) as HTMLInputElement;
  code.addEventListener('input', () => { code.value = code.value.toUpperCase().replace(/[^A-Z0-9]/g, ''); });
  const join = () => { sfx.unlock(); if (needName(name)) return; if (code.value.length !== 5) { toast('5 haneli oda kodunu yaz', 'bad'); code.focus(); return; } send({ t: 'join', code: code.value }); };
  const create = () => { sfx.unlock(); if (needName(name)) return; send({ t: 'create', settings: savedSettings() }); };
  code.addEventListener('keydown', (e) => { if (e.key === 'Enter') join(); });
  return el('div', { class: 'home' },
    el('div', { class: 'brand' }, el('div', { class: 'logo' }, '101'), el('h1', {}, 'Okey'), el('p', { class: 'dim' }, 'Arkadaşlarınla 101 okey. Eksik kalırsa botlar oturur.')),
    el('div', { class: 'card form' },
      el('label', {}, 'Adın'), name,
      urlCode
        ? el('button', { class: 'btn primary big', onclick: join }, `${urlCode} odasına katıl`)
        : el('button', { class: 'btn primary big', onclick: create }, 'Oda kur'),
      el('div', { class: 'or' }, el('span', {}, urlCode ? 'ya da' : 'ya da koda katıl')),
      urlCode ? el('button', { class: 'btn ghost', onclick: () => { history.replaceState(null, '', '/'); render(); } }, 'Yeni oda kur') : el('div', { class: 'row' }, code, el('button', { class: 'btn', onclick: join }, 'Katıl')),
    ),
    installCard(),
    el('button', { class: 'btn ghost small', onclick: () => settingsModal(false) }, '⚙ Ayarlar'),
  );
}

// ---------- install as an app ----------
type InstallPrompt = Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> };
let installEvt: InstallPrompt | null = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e as InstallPrompt; if (!state?.room) render(); });
window.addEventListener('appinstalled', () => { installEvt = null; toast('Okey yüklendi, ana ekrandan açabilirsin', 'good', 4000); if (!state?.room) render(); });
const isStandalone = () => (navigator as Navigator & { standalone?: boolean }).standalone === true || matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;
const isIOS = () => /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

async function installApp() {
  if (installEvt) {
    const e = installEvt; installEvt = null;
    await e.prompt();
    const r = await e.userChoice.catch(() => ({ outcome: 'dismissed' }));
    if (r.outcome !== 'accepted') installEvt = e;
    return;
  }
  if (isIOS()) toast('Safari’de alttaki Paylaş ⬆ → Ana Ekrana Ekle', 'info', 6000);
  else if (!navigator.onLine) toast('Yüklemek için internete bağlı olman lazım', 'bad', 5000);
  else toast('Chrome menüsü ⋮ → “Uygulamayı yükle” ya da “Ana ekrana ekle”', 'info', 6000);
}

/** "Install" card on the home screen; hidden once the game runs as an app. */
function installCard(): HTMLElement | null {
  if (isStandalone()) return null;
  if (isIOS()) return iosHint();
  return el('div', { class: 'card ioshint' },
    el('b', {}, 'Uygulama olarak yükle'),
    el('span', {}, 'Ana ekrandan tek dokunuşla, adres çubuğu olmadan tam ekran açılır.'),
    el('button', { class: 'btn primary', onclick: () => void installApp() }, '📲 Uygulamayı yükle'));
}

/** iPhone Safari has no fullscreen API; added to the home screen the game opens fullscreen. */
function iosHint(): HTMLElement | null {
  const ios = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = (navigator as Navigator & { standalone?: boolean }).standalone || matchMedia('(display-mode: standalone)').matches;
  if (!ios || standalone) return null;
  return el('div', { class: 'card ioshint' }, el('b', {}, 'iPhone’da tam ekran için'), el('span', {}, 'Safari’de alttaki Paylaş ', el('b', {}, '⬆'), ' düğmesine dokun → ', el('b', {}, 'Ana Ekrana Ekle'), '. Oyunu oradan açınca adres çubuğu olmadan tam ekran açılır.'));
}

function lobby(st: State): HTMLElement {
  const r = st.room;
  const host = st.host;
  const link = `${location.origin}/${r.code}`;
  const share = async () => {
    const text = `101 okey oynuyoruz, gel: ${link}`;
    if (navigator.share) { try { await navigator.share({ title: 'Okey', text, url: link }); return; } catch { /* cancelled */ } }
    try { await navigator.clipboard.writeText(link); toast('Bağlantı kopyalandı', 'good'); } catch { prompt('Bağlantıyı kopyala:', link); }
  };
  const teams = r.settings.mode === 'teams';
  const seatEl = (s: (typeof r.seats)[number], i: number) => el('div', { class: `seat${s ? '' : ' empty'}${i === st.seat ? ' me' : ''}${teams ? ` team${i % 2}` : ''}${swapPick === i ? ' pick' : ''}`,
      onclick: host && teams ? () => { if (swapPick === null) { swapPick = i; render(); } else { const a = swapPick; swapPick = null; if (a !== i) send({ t: 'swapSeats', a, b: i }); else render(); } } : undefined },
    el('div', { class: 'avatar' }, el('span', {}, s ? s.name.replace(/^Bot /, '').slice(0, 1).toUpperCase() : '+')),
    el('div', { class: 'sname' }, s ? s.name : 'Boş koltuk', s?.host ? el('span', { class: 'tag' }, 'oda sahibi') : null, s?.bot ? el('span', { class: 'tag' }, 'bot') : null, i === st.seat ? el('span', { class: 'tag me' }, 'sen') : null),
    host && s && i !== st.seat ? el('button', { class: 'btn ghost small', onclick: (e: Event) => { e.stopPropagation(); send({ t: 'removeSeat', seat: i }); } }, s.bot ? 'Botu kaldır' : 'Çıkar') : null,
  );
  const seats: HTMLElement[] = teams
    ? [0, 1].map((tm) => el('div', { class: `teambox team${tm}` }, el('div', { class: 'tlabel' }, `Takım ${tm + 1}`), seatEl(r.seats[tm], tm), seatEl(r.seats[tm + 2], tm + 2)))
    : r.seats.map(seatEl);
  if (teams && host) seats.push(el('p', { class: 'dim small' }, swapPick === null ? 'Eşleri değiştirmek için iki koltuğa sırayla dokun.' : 'Şimdi yer değiştireceği koltuğa dokun.'));
  const set = (patch: Partial<TableSettings>) => send({ t: 'settings', settings: patch });
  const s = r.settings;
  const opt = <T extends string | number>(label: string, cur: T, vals: [T, string][], f: (v: T) => void) =>
    el('div', { class: 'opt' }, el('span', { class: 'olabel' }, label), el('div', { class: 'seg' }, ...vals.map(([v, t]) => el('button', { class: cur === v ? 'on' : '', disabled: !host, onclick: () => f(v) }, t))));
  const rules = RULES.map((ru) => el('label', { class: `rule${s.rules[ru.key] ? ' on' : ''}` },
    el('input', { type: 'checkbox', checked: s.rules[ru.key], disabled: !host, onchange: (e: Event) => set({ rules: { ...s.rules, [ru.key]: (e.target as HTMLInputElement).checked } }) }),
    el('span', { class: 'rt' }, el('b', {}, ru.title), el('small', {}, ru.desc))));
  const empty = r.seats.filter((x) => !x).length;
  return el('div', { class: 'lobby' },
    el('div', { class: 'lhead' },
      el('button', { class: 'btn ghost small', onclick: () => leave() }, '← Çık'),
      el('div', { class: 'codebox' }, el('span', { class: 'dim' }, 'Oda kodu'), el('b', {}, r.code)),
      el('button', { class: 'btn', onclick: share }, 'Davet et'),
    ),
    el('div', { class: 'lgrid' },
      el('div', { class: 'card' }, el('h3', {}, 'Masa'), el('div', { class: 'seats' }, ...seats),
        host && empty ? el('button', { class: 'btn ghost', onclick: () => send({ t: 'addBot' }) }, '+ Bot ekle') : null,
        host ? el('button', { class: 'btn primary big', onclick: () => send({ t: 'start' }) }, empty ? `Başlat (${empty} boş yere bot oturur)` : 'Başlat') : el('p', { class: 'dim' }, 'Oda sahibinin başlatması bekleniyor…'),
      ),
      el('div', { class: 'card' }, el('h3', {}, 'Ayarlar', host ? null : el('small', { class: 'dim' }, ' (oda sahibi değiştirir)')),
        opt('El sayısı', s.hands, [[5, '5'], [7, '7'], [9, '9'], [11, '11']], (v) => set({ hands: v as TableSettings['hands'] })),
        opt('Tur süresi', s.turnSeconds, [[20, '20 sn'], [30, '30 sn'], [45, '45 sn'], [60, '60 sn']], (v) => set({ turnSeconds: v })),
        opt('Mod', s.mode, [['single', 'Tekli'], ['teams', 'Eşli']], (v) => set({ mode: v as TableSettings['mode'] })),
        opt('Açma', s.rules.k4 ? 'on' : 'off', [['off', 'Katlamasız'], ['on', 'Katlamalı']], (v) => set({ rules: { ...s.rules, k4: v === 'on' } })),
        s.rules.k4 && s.mode === 'teams' ? opt('Eşe katlama', s.k4Team === false ? 'off' : 'on', [['on', 'Var'], ['off', 'Yok']], (v) => set({ k4Team: v === 'on' })) : null,
        s.rules.k4 ? el('p', { class: 'dim small' }, s.mode === 'teams' ? (s.k4Team === false ? 'Katlamalı: sonra açan, rakiplerin en yüksek açılışından 1 fazlasıyla açar; eşinin açılışı barajını yükseltmez.' : 'Katlamalı: sonra açan, masadaki en yüksek açılıştan 1 fazlasıyla açar (eşininki dahil).') : 'Katlamalı: sonra açan, masadaki en yüksek açılıştan 1 fazlasıyla açar (112 açıldıysa 113).') : null,
        opt('Yardım', s.assist === false ? 'off' : 'on', [['on', 'Yardımlı'], ['off', 'Yardımsız']], (v) => set({ assist: v === 'on' })),
        el('p', { class: 'dim small' }, s.assist === false ? 'Yardımsız: Seri diz, sayaçlar, İşle düğmeleri ve uyarılar yok, her şeyi sen yaparsın.' : 'Yardımlı: otomatik dizme, açma sayacı, İşle düğmesi, işlek taş işareti ve ceza uyarıları açık.'),
        el('details', { class: 'rules' }, el('summary', {}, `Ev kuralları (${RULES.filter((ru) => s.rules[ru.key]).length} açık)`), ...rules),
      ),
      lobbyChat(st),
    ),
  );
}

let lobbyDraft = '';
function lobbyChat(st: State): HTMLElement {
  const lines = st.room.chat.map((c) => el('div', { class: `cl${c.seat < 0 ? ' sys' : ''}${c.seat === st.seat ? ' mine' : ''}` },
    c.seat >= 0 ? el('b', {}, c.seat === st.seat ? 'Sen' : c.name) : null, c.seat >= 0 ? ': ' : '', c.text));
  const list = el('div', { class: 'cllist tall' }, ...(lines.length ? lines : [el('div', { class: 'cl sys' }, 'Arkadaşların gelene kadar burada yazışabilirsiniz.')]));
  const input = el('input', { class: 'chatin', maxlength: 80, placeholder: 'Mesaj yaz…', value: lobbyDraft, enterkeyhint: 'send' }) as HTMLInputElement;
  input.addEventListener('input', () => { lobbyDraft = input.value; });
  const go = () => { const t = input.value.trim(); if (!t) return; send({ t: 'chat', text: t }); lobbyDraft = ''; input.value = ''; };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
  const focused = document.activeElement?.classList.contains('chatin');
  requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; if (focused) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); } });
  return el('div', { class: 'card lchat' }, el('h3', {}, 'Sohbet'), list, el('div', { class: 'row' }, input, el('button', { class: 'btn primary', onclick: go }, 'Gönder')));
}

function settingsModal(inGame: boolean) {
  const close = () => ov.remove();
  const name = nameInput();
  const ov = el('div', { class: 'overlay', onclick: (e: Event) => { if (e.target === ov) close(); } },
    el('div', { class: 'card settings' },
      el('h2', {}, 'Ayarlar'),
      el('label', {}, 'Adın'), name,
      el('label', {}, 'Tema'),
      el('div', { class: 'themes' }, ...THEMES.map((t) => el('button', { class: `theme t-${t.id}${prefs.theme === t.id ? ' on' : ''}`, onclick: (e: Event) => { prefs.theme = t.id; ov.querySelectorAll('.theme').forEach((b) => b.classList.remove('on')); (e.currentTarget as HTMLElement).classList.add('on'); } }, el('i'), t.name))),
      el('label', { class: 'check' }, el('input', { type: 'checkbox', checked: prefs.sound, onchange: (e: Event) => { prefs.sound = (e.target as HTMLInputElement).checked; } }), ' Ses'),
      el('div', { class: 'row' },
        document.fullscreenEnabled ? el('button', { class: 'btn ghost', onclick: () => fullscreen() }, 'Tam ekran') : null,
        isStandalone() ? null : el('button', { class: 'btn ghost', onclick: () => void installApp() }, '📲 Yükle'),
        inGame && state?.room.phase === 'playing' && state.seat !== null && !state.room.seats[state.seat]?.auto
          ? el('button', { class: 'btn ghost', title: 'Kısa bir ara: bot senin yerine oynar, istediğinde dönersin', onclick: () => { send({ t: 'auto', on: true }); close(); } }, '🤖 Bota devret') : null,
        inGame ? el('button', { class: 'btn ghost', onclick: () => { close(); leave(); } }, 'Masadan kalk') : null,
        el('button', { class: 'btn primary', onclick: () => { if (prefs.name) send({ t: 'hello', token: prefs.token, name: prefs.name }); close(); } }, 'Tamam'),
      ),
      el('p', { class: 'dim small' }, 'Telefonu yan çevir. Ana ekrana ekleyince uygulama gibi açılır.'),
    ),
  );
  document.body.append(ov);
}

async function fullscreen() {
  try {
    await document.documentElement.requestFullscreen();
    const o = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
    await o.lock?.('landscape').catch(() => undefined);
  } catch { /* not supported */ }
}

if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('/sw.js').catch(() => undefined);

render();
connect();

// browsers only start sound after a touch; do it on every touch (cheap) so a page opened from a link also has sound
window.addEventListener('pointerdown', () => sfx.unlock(), { passive: true });
