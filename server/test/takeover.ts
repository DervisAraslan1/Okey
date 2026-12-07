// Drop the connection on our turn and watch (from a second seat) whether the bot plays for us.
import WebSocket from 'ws';
const URL = process.env.E2E_URL ?? 'ws://127.0.0.1:8787/ws';
const tok = () => 'tk-' + Math.random().toString(36).slice(2) + 'xxxxxxxxxxxxxxxx';
function cl(token: string, name: string) {
  const ws = new WebSocket(URL);
  const on: ((m: any) => void)[] = [];
  ws.on('message', (d) => { const m = JSON.parse(String(d)); on.forEach((f) => f(m)); });
  return new Promise<{ ws: WebSocket; on: typeof on; send: (o: object) => void }>((r) => ws.on('open', () => { ws.send(JSON.stringify({ t: 'hello', token, name })); r({ ws, on, send: (o) => ws.send(JSON.stringify(o)) }); }));
}
const a = await cl(tok(), 'A');
const t0 = Date.now();
const log = (s: string) => console.log(((Date.now() - t0) / 1000).toFixed(1).padStart(6), s);
let code = '';
await new Promise<void>((r) => { a.on.push((m) => { if (m.t === 'state' && !code) { code = m.room.code; r(); } }); a.send({ t: 'create' }); });
const b = await cl(tok(), 'B');
let mySeatA = -1;
let dropped = false;
b.on.push((m) => {
  if (m.t !== 'state' || !m.view?.hand) return;
  const h = m.view.hand;
  log(`turn seat ${h.turnSeat} idx ${h.turnIndex} ${h.phase} | A away=${m.room.seats[mySeatA]?.away}`);
  if (h.turnSeat === m.seat && h.phase !== 'finished') {
    setTimeout(() => b.send({ t: 'act', action: { type: h.phase === 'draw' ? 'draw' : 'discard', tileId: m.priv.rack[0].id } }), 200);
  }
});
a.on.push((m) => {
  if (m.t !== 'state' || !m.view?.hand) return;
  mySeatA = m.seat;
  const h = m.view.hand;
  if (!dropped && h.turnSeat === m.seat && h.phase === 'draw') { dropped = true; log('A drops connection on its draw turn'); a.ws.terminate(); }
  else if (!dropped && h.turnSeat === m.seat) setTimeout(() => a.send({ t: 'act', action: { type: 'discard', tileId: m.priv.rack[0].id } }), 200);
});
b.send({ t: 'join', code });
setTimeout(() => a.send({ t: 'start' }), 500);
setTimeout(() => process.exit(0), 40000);
