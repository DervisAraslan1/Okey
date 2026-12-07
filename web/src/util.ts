// Small DOM helpers, tile rendering, sounds, local settings.
import { identityOf, isOkeyTile, type Tile, type TileIdentity } from '@okey/engine';

type Attrs = Record<string, unknown> & { class?: string; style?: string };
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...kids: (Node | string | null | undefined | false)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v as EventListener);
    else if (k === 'class') e.className = String(v);
    else if (k === 'style') e.setAttribute('style', String(v));
    else if (k in e && typeof v !== 'string') (e as unknown as Record<string, unknown>)[k] = v;
    else e.setAttribute(k, String(v));
  }
  for (const kid of kids) if (kid !== null && kid !== undefined && kid !== false) e.append(kid);
  return e;
}

export const COLOR_NAME: Record<string, string> = { red: 'Kırmızı', yellow: 'Sarı', blue: 'Mavi', black: 'Siyah' };

export interface TileOpts { okey?: TileIdentity; joker?: boolean; small?: boolean; selected?: boolean; back?: boolean; hint?: boolean }

export function tileEl(t: Tile | null, o: TileOpts = {}): HTMLDivElement {
  const d = el('div', { class: `tile${o.small ? ' sm' : ''}${o.selected ? ' sel' : ''}${o.back || !t ? ' back' : ''}${o.hint ? ' hint' : ''}` });
  if (!t || o.back) return d;
  d.dataset.id = String(t.id);
  if (t.color === 'fake') {
    d.classList.add('fake');
    d.append(el('span', { class: 'num' }, '★'));
    if (o.okey) d.append(el('span', { class: 'sub c-' + o.okey.color }, String(o.okey.number)));
    return d;
  }
  d.classList.add('c-' + t.color);
  d.append(el('span', { class: 'num' }, String(t.number)), el('span', { class: 'dot' }));
  if (o.okey && isOkeyTile(t, o.okey)) d.classList.add('okey');
  if (o.joker) d.classList.add('joker');
  return d;
}

export function tileText(t: Tile, okey?: TileIdentity): string {
  if (t.color === 'fake') return okey ? `sahte okey (${COLOR_NAME[okey.color]} ${okey.number})` : 'sahte okey';
  const id = okey ? identityOf(t, okey) : { color: t.color, number: t.number };
  return `${COLOR_NAME[id.color]} ${id.number}`;
}

// ---------- local prefs ----------
export const prefs = {
  get name(): string { return localStorage.getItem('okey.name') ?? ''; },
  set name(v: string) { localStorage.setItem('okey.name', v); },
  get theme(): string { return localStorage.getItem('okey.theme') ?? 'kahvehane'; },
  set theme(v: string) { localStorage.setItem('okey.theme', v); document.documentElement.dataset.theme = v; },
  get sound(): boolean { return localStorage.getItem('okey.sound') !== '0'; },
  set sound(v: boolean) { localStorage.setItem('okey.sound', v ? '1' : '0'); },
  get token(): string {
    let t = localStorage.getItem('okey.token');
    if (!t) { t = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join(''); localStorage.setItem('okey.token', t); }
    return t;
  },
};

export const THEMES = [
  { id: 'kahvehane', name: 'Kahvehane' },
  { id: 'gece', name: 'Gece' },
  { id: 'ahsap', name: 'Ahşap' },
  { id: 'minimal', name: 'Minimal' },
];

// ---------- sounds (synthesized, no files) ----------
let ac: AudioContext | null = null;
function ctx(): AudioContext | null {
  if (!prefs.sound) return null;
  try { ac ??= new AudioContext(); if (ac.state === 'suspended') void ac.resume(); return ac; } catch { return null; }
}
function blip(freq: number, dur: number, type: OscillatorType = 'sine', gain = 0.08, delay = 0) {
  const a = ctx(); if (!a) return;
  const o = a.createOscillator(); const g = a.createGain();
  o.type = type; o.frequency.value = freq;
  const t0 = a.currentTime + delay;
  g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(gain, t0 + 0.005); g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
  o.connect(g).connect(a.destination); o.start(t0); o.stop(t0 + dur + 0.02);
}
/** Wooden tile knock: a short filtered click on top of a low thump. */
function knock(gain = 0.5, pitch = 1) {
  const a = ctx(); if (!a) return;
  const t0 = a.currentTime;
  const len = Math.floor(a.sampleRate * 0.06);
  const buf = a.createBuffer(1, len, a.sampleRate); const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 8);
  const n = a.createBufferSource(); n.buffer = buf;
  const f = a.createBiquadFilter(); f.type = 'bandpass'; f.frequency.value = 1700 * pitch; f.Q.value = 2.5;
  const ng = a.createGain(); ng.gain.value = gain;
  n.connect(f).connect(ng).connect(a.destination); n.start(t0);
  const o = a.createOscillator(); const og = a.createGain();
  o.type = 'sine'; o.frequency.setValueAtTime(260 * pitch, t0); o.frequency.exponentialRampToValueAtTime(110 * pitch, t0 + 0.08);
  og.gain.setValueAtTime(gain * 0.9, t0); og.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.1);
  o.connect(og).connect(a.destination); o.start(t0); o.stop(t0 + 0.12);
}
export const sfx = {
  /** tile put down on the table */
  tile: () => knock(0.55, 1),
  /** tile picked up (deck or side) */
  draw: () => { knock(0.32, 1.45); },
  /** your turn: a clear two-tone bell */
  turn: () => { blip(784, 0.18, 'triangle', 0.16); blip(1175, 0.32, 'triangle', 0.16, 0.13); },
  open: () => { blip(523, 0.12, 'triangle', 0.12); blip(659, 0.12, 'triangle', 0.12, 0.09); blip(784, 0.22, 'triangle', 0.12, 0.18); },
  bad: () => blip(180, 0.25, 'sawtooth', 0.07),
  win: () => [523, 659, 784, 1046].forEach((f, i) => blip(f, 0.24, 'triangle', 0.12, i * 0.12)),
  tick: () => blip(1200, 0.04, 'square', 0.04),
  unlock: () => { ctx(); },
};

export function toast(text: string, kind: 'info' | 'bad' | 'good' = 'info', ms = 2600) {
  let box = document.getElementById('toasts');
  if (!box) { box = el('div', { id: 'toasts' }); document.body.append(box); }
  const t = el('div', { class: `toast ${kind}` }, text);
  box.append(t);
  while (box.children.length > 3) box.firstElementChild!.remove();
  setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 300); }, ms);
}

export function vibrate(ms = 15) { try { navigator.vibrate?.(ms); } catch { /* ignore */ } }

/** Small in-page confirm (native confirm() looks odd in fullscreen PWAs). */
export function ask(text: string, okLabel = 'Tamam', cancelLabel = 'Vazgeç'): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (v: boolean) => { ov.remove(); resolve(v); };
    const ov = el('div', { class: 'overlay', onclick: (e: Event) => { if (e.target === ov) done(false); } },
      el('div', { class: 'card ask' }, el('p', {}, text),
        el('div', { class: 'row end' },
          el('button', { class: 'btn ghost', onclick: () => done(false) }, cancelLabel),
          el('button', { class: 'btn warn', onclick: () => done(true) }, okLabel))));
    document.body.append(ov);
  });
}
