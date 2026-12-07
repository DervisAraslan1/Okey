// Plays N full matches on a server with all four seats played by bots
// (one connected client per room hands its seat to the bot), then prints a report.
// Usage: E2E_URL=wss://host/ws npx tsx server/test/matches.ts [count] [hands]
import WebSocket from 'ws';
import type { HandResult } from '@okey/engine';

const URL = process.env.E2E_URL ?? 'ws://127.0.0.1:8787/ws';
const COUNT = Number(process.argv[2] ?? 10);
const HANDS = Number(process.argv[3] ?? 9);
const t0 = Date.now();
const secs = () => ((Date.now() - t0) / 1000).toFixed(0).padStart(5) + 's';

interface Report { n: number; code: string; ok: boolean; why?: string; ms: number; results: HandResult[]; totals: number[]; winner: number[]; names: string[]; errors: string[]; reconnects: number; stateMsgs: number }

function playOne(n: number): Promise<Report> {
  return new Promise((resolve) => {
    const token = `sim-${n}-${Math.random().toString(36).slice(2)}xxxxxxxxxxxx`;
    const start = Date.now();
    const rep: Report = { n, code: '', ok: false, ms: 0, results: [], totals: [], winner: [], names: [], errors: [], reconnects: 0, stateMsgs: 0 };
    let ws: WebSocket;
    let autoSent = false;
    let lastHand = 0;
    let finished = false;
    const finish = (ok: boolean, why?: string) => {
      if (finished) return; finished = true;
      rep.ok = ok; rep.why = why; rep.ms = Date.now() - start;
      try { ws.send(JSON.stringify({ t: 'leave' })); } catch { /* */ }
      setTimeout(() => { try { ws.close(); } catch { /* */ } resolve(rep); }, 300);
    };
    const guard = setTimeout(() => finish(false, 'timeout'), 60 * 60_000);
    const open = () => {
      ws = new WebSocket(URL);
      ws.on('open', () => ws.send(JSON.stringify({ t: 'hello', token, name: `Sim${n}` })));
      ws.on('message', (d) => {
        const m = JSON.parse(String(d));
        if (m.t === 'hello' && !m.room) ws.send(JSON.stringify({ t: 'create', settings: { hands: HANDS } }));
        if (m.t === 'error') { rep.errors.push(m.code); return; }
        if (m.t !== 'state') return;
        rep.stateMsgs++;
        rep.code = m.room.code;
        if (m.room.phase === 'lobby') { ws.send(JSON.stringify({ t: 'start' })); return; }
        if (!autoSent && m.room.phase === 'playing') { autoSent = true; ws.send(JSON.stringify({ t: 'auto', on: true })); }
        const v = m.view;
        rep.names = m.room.seats.map((s: { name: string }) => s.name);
        if (v.results.length > lastHand) { lastHand = v.results.length; console.log(secs(), `maç ${n} (${rep.code}) el ${lastHand}/${m.room.settings.hands} bitti`); }
        if (m.room.phase === 'finished') {
          clearTimeout(guard);
          rep.results = v.results; rep.totals = v.totals; rep.winner = v.winner?.seats ?? [];
          finish(true);
        }
      });
      ws.on('close', () => { if (!finished) { rep.reconnects++; setTimeout(open, 1000); } });
      ws.on('error', () => { /* close follows */ });
    };
    open();
  });
}

const reports = await Promise.all(Array.from({ length: COUNT }, (_, i) => new Promise<Report>((r) => setTimeout(() => playOne(i + 1).then(r), i * 400))));

// ---------- report ----------
const reasons: Record<string, number> = {};
let hands = 0, pairsFin = 0, okeyFin = 0, eldenFin = 0, exhausted = 0, penalties = 0;
for (const r of reports) for (const h of r.results) {
  hands++;
  if (h.deckExhausted) exhausted++;
  if (h.finish?.pairs) pairsFin++;
  if (h.finish?.okey) okeyFin++;
  if (h.finish?.elden) eldenFin++;
  for (const s of h.seats) {
    reasons[s.reason] = (reasons[s.reason] ?? 0) + 1;
    if (s.inGame > 0) penalties++;
  }
}
console.log('\n===== RAPOR =====');
for (const r of reports) {
  const w = r.winner.map((s) => r.names[s]).join(', ');
  console.log(`maç ${String(r.n).padStart(2)} ${r.code} ${r.ok ? 'bitti' : 'HATA ' + r.why} ${(r.ms / 60000).toFixed(1)} dk, ${r.results.length} el, kazanan: ${w || '-'}, puanlar: ${r.totals.join(' / ')}${r.errors.length ? ', hatalar: ' + r.errors.join(',') : ''}${r.reconnects ? ', yeniden bağlanma: ' + r.reconnects : ''}`);
}
console.log(`\nToplam ${hands} el. Bitiş: ${hands - exhausted} (çift ${pairsFin}, okeyle ${okeyFin}, elden ${eldenFin}), deste bitti: ${exhausted}`);
console.log('Oyuncu sonuçları:', reasons);
console.log("El içinde ceza yiyen oyuncu-el:", penalties);
console.log(`Süre: ${secs()}`);
process.exit(reports.every((r) => r.ok) ? 0 : 1);
