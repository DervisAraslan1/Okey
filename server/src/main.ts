// HTTP (static web app) + WebSocket game server.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { EngineError } from '@okey/engine';
import type { ClientMsg, ServerMsg } from '@okey/shared';
import { Rooms } from './rooms';

const PORT = Number(process.env.PORT ?? 8787);
const PUBLIC_DIR = resolve(process.env.PUBLIC_DIR ?? join(process.cwd(), '../web/dist'));
const DATA_DIR = resolve(process.env.DATA_DIR ?? join(process.cwd(), 'data'));
const ROOMS_FILE = join(DATA_DIR, 'rooms.json');

// ---------- connections ----------
interface Conn { ws: WebSocket; uid: string | null; name: string; times: number[] }
const conns = new Set<Conn>();

function send(uid: string, msg: ServerMsg) {
  const data = JSON.stringify(msg);
  for (const c of conns) if (c.uid === uid && c.ws.readyState === c.ws.OPEN) c.ws.send(data);
}
function reply(c: Conn, msg: ServerMsg) { if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(msg)); }

// ---------- persistence ----------
let saveTimer: NodeJS.Timeout | null = null;
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      mkdirSync(DATA_DIR, { recursive: true });
      writeFileSync(ROOMS_FILE + '.tmp', rooms.dump());
      renameSync(ROOMS_FILE + '.tmp', ROOMS_FILE);
    } catch (e) { console.error('save failed', e); }
  }, 1500);
}

const rooms = new Rooms(send, saveSoon);
if (existsSync(ROOMS_FILE)) {
  try { rooms.load(readFileSync(ROOMS_FILE, 'utf8')); console.log(`loaded ${rooms.rooms.size} room(s)`); }
  catch (e) { console.error('could not load rooms', e); }
}
setInterval(() => rooms.sweep(45 * 60_000), 60_000);

// ---------- static files ----------
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon',
  '.woff2': 'font/woff2', '.mp3': 'audio/mpeg', '.txt': 'text/plain; charset=utf-8',
};

function serveStatic(req: IncomingMessage, res: ServerResponse) {
  try { serveFile(req, res); }
  catch (e) {
    // hostile or malformed URLs must never take the game server down
    if (!res.headersSent) res.writeHead(400);
    res.end();
    if (!(e instanceof URIError)) console.warn('static error', req.url, e instanceof Error ? e.message : e);
  }
}

function serveFile(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  const rawPath = (req.url ?? '/').split('?')[0].split('#')[0];
  if (rawPath === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return; }
  const decoded = decodeURIComponent(rawPath);
  if (decoded.includes('\0') || decoded.includes('..')) { res.writeHead(404); res.end(); return; }
  let path = normalize(join(PUBLIC_DIR, decoded));
  if (!path.startsWith(PUBLIC_DIR)) { res.writeHead(404); res.end(); return; }
  if (!existsSync(path) || statSync(path).isDirectory()) path = join(PUBLIC_DIR, 'index.html'); // SPA: /ABCDE links
  if (!existsSync(path)) { res.writeHead(404); res.end('web app not built'); return; }
  const ext = extname(path);
  const cache = path.includes(`${join(PUBLIC_DIR, 'assets')}`) ? 'public, max-age=31536000, immutable' : 'no-cache';
  res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream', 'cache-control': cache });
  res.end(readFileSync(path));
}

const server = createServer(serveStatic);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 16 * 1024 });

const cleanName = (s: unknown) => String(s ?? '').replace(/[\u0000-\u001f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16) || 'Oyuncu';

wss.on('connection', (ws) => {
  const c: Conn = { ws, uid: null, name: 'Oyuncu', times: [] };
  conns.add(c);
  ws.on('error', (e) => console.warn('ws error', e.message));
  let alive = true;
  ws.on('pong', () => { alive = true; });
  const hb = setInterval(() => { if (!alive) { ws.terminate(); return; } alive = false; ws.ping(); }, 20_000);

  ws.on('message', (raw) => {
    const now = Date.now();
    c.times = c.times.filter((t) => now - t < 2000);
    c.times.push(now);
    if (c.times.length > 40) { reply(c, { t: 'error', code: 'RATE' }); return; }
    let msg: ClientMsg;
    try { msg = JSON.parse(String(raw)); } catch { reply(c, { t: 'error', code: 'BAD_MESSAGE' }); return; }
    try { handle(c, msg); }
    catch (e) {
      if (e instanceof EngineError) reply(c, { t: 'error', code: e.code, message: e.message });
      else { console.error('handler error', e); reply(c, { t: 'error', code: 'SERVER' }); }
    }
  });

  ws.on('close', () => {
    clearInterval(hb);
    conns.delete(c);
    if (c.uid && ![...conns].some((o) => o.uid === c.uid)) rooms.disconnect(c.uid);
  });
});

function handle(c: Conn, msg: ClientMsg) {
  if (msg.t === 'ping') { reply(c, { t: 'pong', now: Date.now() }); return; }
  if (msg.t === 'hello') {
    if (typeof msg.token !== 'string' || msg.token.length < 16) throw new EngineError('BAD_MESSAGE');
    c.uid = createHash('sha256').update('okey:' + msg.token).digest('hex').slice(0, 20);
    c.name = cleanName(msg.name);
    const room = rooms.roomOf(c.uid);
    reply(c, { t: 'hello', uid: c.uid, room: room?.code ?? null });
    if (room) rooms.connect(c.uid, c.name);
    return;
  }
  if (!c.uid) throw new EngineError('BAD_MESSAGE');
  const uid = c.uid;
  switch (msg.t) {
    case 'create': rooms.create(uid, c.name, msg.settings); break;
    case 'join': rooms.join(uid, c.name, String(msg.code ?? '')); break;
    case 'leave': rooms.leave(uid); break;
    case 'settings': rooms.setSettings(uid, msg.settings ?? {}); break;
    case 'addBot': rooms.addBot(uid); break;
    case 'removeSeat': rooms.removeSeat(uid, Number(msg.seat)); break;
    case 'swapSeats': rooms.swapSeats(uid, Number(msg.a), Number(msg.b)); break;
    case 'start': rooms.start(uid); break;
    case 'again': rooms.again(uid); break;
    case 'act': if (!msg.action || typeof msg.action !== 'object') throw new EngineError('BAD_MESSAGE'); rooms.act(uid, msg.action); break;
    case 'chat': rooms.chat(uid, String(msg.text ?? '')); break;
    case 'auto': rooms.setAuto(uid, msg.on === true); break;
    default: throw new EngineError('BAD_MESSAGE');
  }
}

server.on('clientError', (_e, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); } catch { /* ignore */ } });
wss.on('error', (e) => console.error('wss error', e));
process.on('uncaughtException', (e) => console.error('uncaught', e));
process.on('unhandledRejection', (e) => console.error('unhandled', e));

server.listen(PORT, () => console.log(`okey server on :${PORT}, web from ${PUBLIC_DIR}`));

function shutdown() {
  try { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(ROOMS_FILE, rooms.dump()); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
