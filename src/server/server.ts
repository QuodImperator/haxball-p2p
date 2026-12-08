// One Node server with two jobs:
//  1. serve the web app (public/ folder);
//  2. signaling on /ws: rooms, relay WebRTC offers/answers and ICE candidates.

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { networkInterfaces } from 'node:os';
import { extname, resolve, sep } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { MAX_PLAYERS } from '../shared/protocol.js';
import {
  ROOM_CODE_ALPHABET,
  ROOM_CODE_LENGTH,
  normalizeRoomCode,
  type ClientToServer,
  type ServerToClient,
} from '../shared/signaling.js';

interface Room {
  code: string;
  hostId: string;
  peers: Map<string, WebSocket>;
}

export interface RunningServer {
  port: number;
  rooms: ReadonlyMap<string, Room>;
  close(): Promise<void>;
}

export interface ServerOptions {
  port?: number;
  host?: string;
  publicDir: string;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};
const SIGNAL_KINDS = new Set(['offer', 'answer', 'ice']);

// ---- LAN address ----
export function lanOrigins(port: number): string[] {
  return Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal)
    .map((a) => `http://${a!.address}:${port}`);
}

export function startServer(opts: ServerOptions): Promise<RunningServer> {
  const publicDir = resolve(opts.publicDir);
  const rooms = new Map<string, Room>();
  const membership = new Map<WebSocket, { room: Room; peerId: string }>();
  let actualPort = opts.port ?? 0;

  // ---- HTTP ----
  async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    if (url.pathname === '/api/info') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ lanOrigins: lanOrigins(actualPort) }));
      return;
    }
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const file = resolve(publicDir, '.' + (path === '/' ? '/index.html' : path));
    if (file !== publicDir && !file.startsWith(publicDir + sep)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, {
        'content-type': CONTENT_TYPES[extname(file)] ?? 'application/octet-stream',
        'cache-control': 'no-cache',
      });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }).end('Not found');
    }
  }

  const http = createServer((req, res) => {
    handleHttp(req, res).catch(() => res.writeHead(500).end());
  });

  // ---- Signaling ----
  const wss = new WebSocketServer({ server: http, path: '/ws' });

  const send = (ws: WebSocket, msg: ServerToClient) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
  };

  const newCode = () => {
    let code: string;
    do {
      code = Array.from(randomBytes(ROOM_CODE_LENGTH), (b) => ROOM_CODE_ALPHABET[b % ROOM_CODE_ALPHABET.length]).join('');
    } while (rooms.has(code));
    return code;
  };

  const leaveRoom = (ws: WebSocket) => {
    const m = membership.get(ws);
    if (!m) return;
    membership.delete(ws);
    const { room, peerId } = m;
    room.peers.delete(peerId);
    if (peerId === room.hostId) {
      for (const other of room.peers.values()) {
        membership.delete(other);
        send(other, { type: 'room_closed' });
      }
      rooms.delete(room.code);
    } else {
      for (const other of room.peers.values()) send(other, { type: 'peer_left', peerId });
    }
  };

  const handle = (ws: WebSocket, msg: ClientToServer) => {
    switch (msg.type) {
      case 'create_room': {
        leaveRoom(ws);
        const peerId = randomBytes(6).toString('hex');
        const room: Room = { code: newCode(), hostId: peerId, peers: new Map([[peerId, ws]]) };
        rooms.set(room.code, room);
        membership.set(ws, { room, peerId });
        return send(ws, { type: 'room_created', code: room.code, peerId });
      }
      case 'join_room': {
        const room = typeof msg.code === 'string' ? rooms.get(normalizeRoomCode(msg.code)) : undefined;
        if (!room) return send(ws, { type: 'error', reason: 'unknown_room' });
        if (room.peers.size >= MAX_PLAYERS) return send(ws, { type: 'error', reason: 'room_full' });
        leaveRoom(ws);
        const peerId = randomBytes(6).toString('hex');
        const peers = [...room.peers.keys()];
        for (const other of room.peers.values()) send(other, { type: 'peer_joined', peerId });
        room.peers.set(peerId, ws);
        membership.set(ws, { room, peerId });
        return send(ws, { type: 'room_joined', code: room.code, peerId, hostId: room.hostId, peers });
      }
      case 'signal': {
        const m = membership.get(ws);
        if (!m) return send(ws, { type: 'error', reason: 'not_in_room' });
        if (!SIGNAL_KINDS.has(msg.kind)) return send(ws, { type: 'error', reason: 'bad_message' });
        const target = m.room.peers.get(msg.to);
        if (!target) return send(ws, { type: 'error', reason: 'unknown_peer' });
        return send(target, { type: 'signal', from: m.peerId, kind: msg.kind, data: msg.data });
      }
      case 'leave':
        return leaveRoom(ws);
      default:
        return send(ws, { type: 'error', reason: 'bad_message' });
    }
  };

  wss.on('connection', (ws) => {
    ws.on('message', (raw) => {
      let msg: unknown;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return send(ws, { type: 'error', reason: 'bad_message' });
      }
      if (!msg || typeof msg !== 'object' || typeof (msg as { type?: unknown }).type !== 'string') {
        return send(ws, { type: 'error', reason: 'bad_message' });
      }
      handle(ws, msg as ClientToServer);
    });
    ws.on('close', () => leaveRoom(ws));
  });

  return new Promise((resolvePromise, reject) => {
    http.once('error', reject);
    http.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', () => {
      const addr = http.address();
      actualPort = typeof addr === 'object' && addr ? addr.port : actualPort;
      resolvePromise({
        port: actualPort,
        rooms,
        close: () =>
          new Promise<void>((done) => {
            for (const c of wss.clients) c.terminate();
            wss.close();
            http.close(() => done());
          }),
      });
    });
  });
}
