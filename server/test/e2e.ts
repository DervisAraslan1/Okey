// End-to-end: real server process + one WebSocket "human" vs 3 bots for a whole match.
// Also checks: rack never leaks, disconnect -> bot plays, reconnect -> seat back.
// Usage: npx tsx server/test/e2e.ts [port]
import { spawn } from 'node:child_process';
import WebSocket from 'ws';
import { isOkeyTile } from '@okey/engine';
import type { ServerMsg } from '@okey/shared';

const PORT = Number(process.argv[2] ?? 8799);
const REMOTE = process.env.E2E_URL; // e.g. wss://okey.voidsoft.com.tr/ws -> test a deployed server
const srv = REMOTE ? { kill() {}, stderr: { on() {} } } : spawn(process.execPath, ['--import', 'tsx', 'server/src/main.ts'], {
  env: { ...process.env, PORT: String(PORT), DATA_DIR: `server/test/.data-e2e-${Date.now()}` },
  stdio: ['ignore', 'pipe', 'pipe'],
});
srv.stderr.on('data', (d) => process.stderr.write('[srv] ' + d));
const fail = (m: string) => { console.error('FAIL', m); srv.kill(); process.exit(1); };
setTimeout(() => fail('timeout'), REMOTE ? 900_000 : 280_000);

function client(token: string) {
  const ws = new WebSocket(REMOTE ?? `ws://127.0.0.1:${PORT}/ws`);
  const handlers: ((m: ServerMsg) => void)[] = [];
  ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.t === 'state' && JSON.stringify(m.view).includes('"rack"')) fail('rack leaked in public view');
    handlers.forEach((h) => h(m));
  });
  const ready = new Promise<void>((r) => ws.on('open', () => { ws.send(JSON.stringify({ t: 'hello', token, name: 'Test' })); r(); }));
  return { ws, on: (h: (m: ServerMsg) => void) => handlers.push(h), send: (o: object) => ws.send(JSON.stringify(o)), ready };
}

if (!REMOTE) await new Promise((r) => setTimeout(r, 1500));
const token = 'e2e-token-' + Math.random().toString(36).slice(2) + 'xxxxxxxx';
let c = client(token);
await c.ready;
let lastState: Extract<ServerMsg, { t: 'state' }> | null = null;
let sentFor = '';
let errors = 0;
let disconnectedOnce = false;
let botPlayedForMe = false;
let code = '';
const done = new Promise<void>((resolve) => {
  const attach = () => c.on((m) => {
    if (m.t === 'error') { errors++; console.log('error', m.code); return; }
    if (m.t !== 'state') return;
    lastState = m;
    code = m.room.code;
    if (m.room.phase === 'lobby') { c.send({ t: 'settings', settings: { hands: 5, turnSeconds: 20 } }); c.send({ t: 'start' }); return; }
    if (m.room.phase === 'finished') { console.log('MATCH FINISHED totals', m.view!.totals, 'winner', m.view!.winner); resolve(); return; }
    const h = m.view!.hand!;
    if (h.phase === 'finished' || h.turnSeat !== m.seat) return;
    const key = `${h.handNumber}:${h.turnIndex}:${h.phase}`;
    if (sentFor === key) return;
    sentFor = key;
    // once, mid-match: drop the connection on our turn, let the bot play, then come back
    if (!disconnectedOnce && h.handNumber === 2 && h.phase === 'draw') {
      disconnectedOnce = true;
      const turnAt = h.turnIndex;
      c.ws.close();
      setTimeout(async () => {
        c = client(token); attach(); await c.ready;
        setTimeout(() => {
          const hh = lastState!.view!.hand!;
          botPlayedForMe = hh.turnIndex > turnAt || hh.handNumber > 2;
          console.log('reconnected; bot played for me:', botPlayedForMe);
        }, 300);
      }, 7000);
      return;
    }
    setTimeout(() => {
      if (h.phase === 'draw') c.send({ t: 'act', action: { type: 'draw' } });
      else {
        const r = m.priv!.rack;
        const t = r.find((x) => !isOkeyTile(x, h.okey)) ?? r[0];
        c.send({ t: 'act', action: { type: 'discard', tileId: t.id } });
      }
    }, 100);
  });
  attach();
  c.send({ t: 'create' });
});
await done;
console.log('room', code, 'errors', errors);
if (!disconnectedOnce || !botPlayedForMe) fail('disconnect takeover not verified');
console.log('E2E OK');
srv.kill();
process.exit(0);
