import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import express from 'express';
import { WebSocket, WebSocketServer } from 'ws';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ROOM_ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const ROOM_ID_LENGTH = 4;
const PIN_REGEX = /^\d{6}$/;

const DEFAULTS = {
  maxRooms: 500,
  maxPeersPerRoom: 20,
  maxTalkMs: 60_000,
  silenceWatchdogMs: 4_000,
  roomGraceMs: 180_000,
  heartbeatIntervalMs: 25_000,
  maxAudioFrameBytes: 4096,
  maxBufferedAmount: 65_536,
  rateLimitMaxFailures: 5,
  rateLimitWindowMs: 60_000,
};

function generateRoomId(existingRooms) {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    let id = '';
    for (let i = 0; i < ROOM_ID_LENGTH; i += 1) {
      id += ROOM_ID_ALPHABET[crypto.randomInt(0, ROOM_ID_ALPHABET.length)];
    }
    if (!existingRooms.has(id)) {
      return id;
    }
  }
  throw new Error('Unable to allocate unique room ID');
}

function generatePin() {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
}

function hashPin(pin, saltHex) {
  return crypto.createHash('sha256').update(`${saltHex}:${pin}`).digest();
}

function verifyPin(pin, saltHex, expectedHash) {
  if (typeof pin !== 'string' || !PIN_REGEX.test(pin)) {
    return false;
  }
  const actualHash = hashPin(pin, saltHex);
  if (actualHash.length !== expectedHash.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualHash, expectedHash);
}

function normalizeRoomId(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function sanitizeText(raw, fallback, maxLen) {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim();
  if (!cleaned) return fallback;
  return Array.from(cleaned).slice(0, maxLen).join('');
}

function safeSendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

export function createWalkieTalkieServer(options = {}) {
  const cfg = { ...DEFAULTS, ...options };
  const rooms = new Map();
  const pinFailures = new Map();

  const app = express();
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });

  app.use(express.json({ limit: '16kb' }));
  app.use(express.static(path.join(__dirname, 'public')));

  function pruneRateLimits(now = Date.now()) {
    for (const [key, entry] of pinFailures.entries()) {
      if (now >= entry.resetAt) {
        pinFailures.delete(key);
      }
    }
  }

  function getRateLimitKey(req, roomId) {
    const ip = req.ip || req.socket?.remoteAddress || 'unknown';
    return `${ip}:${roomId}`;
  }

  function isRateLimited(key) {
    const now = Date.now();
    const entry = pinFailures.get(key);
    if (!entry) return { limited: false, retryAfterSec: 0 };
    if (now >= entry.resetAt) {
      pinFailures.delete(key);
      return { limited: false, retryAfterSec: 0 };
    }
    if (entry.count >= cfg.rateLimitMaxFailures) {
      return {
        limited: true,
        retryAfterSec: Math.max(1, Math.ceil((entry.resetAt - now) / 1000)),
      };
    }
    return { limited: false, retryAfterSec: 0 };
  }

  function recordPinFailure(key) {
    const now = Date.now();
    const entry = pinFailures.get(key);
    if (!entry || now >= entry.resetAt) {
      pinFailures.set(key, { count: 1, resetAt: now + cfg.rateLimitWindowMs });
      return;
    }
    entry.count += 1;
  }

  function clearPinFailures(key) {
    pinFailures.delete(key);
  }

  function clearSpeakerTimers(room) {
    if (!room.speaker) return;
    if (room.speaker.maxTimer) {
      clearTimeout(room.speaker.maxTimer);
      room.speaker.maxTimer = null;
    }
    if (room.speaker.watchdogTimer) {
      clearTimeout(room.speaker.watchdogTimer);
      room.speaker.watchdogTimer = null;
    }
  }

  function clearRoomCleanupTimer(room) {
    if (room.cleanupTimer) {
      clearTimeout(room.cleanupTimer);
      room.cleanupTimer = null;
    }
  }

  function scheduleRoomCleanup(room) {
    clearRoomCleanupTimer(room);
    room.cleanupTimer = setTimeout(() => {
      if (room.peers.size === 0) {
        clearSpeakerTimers(room);
        rooms.delete(room.id);
      }
    }, cfg.roomGraceMs);
    if (typeof room.cleanupTimer.unref === 'function') {
      room.cleanupTimer.unref();
    }
  }

  function serializeSpeaker(room) {
    if (!room.speaker) return null;
    return {
      peerId: room.speaker.peerId,
      nickname: room.speaker.nickname,
      startedAt: room.speaker.startedAt,
    };
  }

  function listMembers(room) {
    const list = [];
    for (const peer of room.peers.values()) {
      list.push({
        peerId: peer.id,
        nickname: peer.nickname,
        isHost: peer.id === room.hostPeerId,
        isSpeaking: room.speaker?.peerId === peer.id,
        joinedAt: peer.joinedAt,
      });
    }
    list.sort((a, b) => a.joinedAt - b.joinedAt);
    return list;
  }

  function broadcastJson(room, payload, excludePeerId = null) {
    const text = JSON.stringify(payload);
    for (const peer of room.peers.values()) {
      if (excludePeerId && peer.id === excludePeerId) continue;
      if (peer.ws.readyState === WebSocket.OPEN) {
        peer.ws.send(text);
      }
    }
  }

  function broadcastMembersUpdate(room) {
    broadcastJson(room, {
      type: 'members_update',
      members: listMembers(room),
      memberCount: room.peers.size,
      maxMembers: cfg.maxPeersPerRoom,
      hostPeerId: room.hostPeerId,
    });
  }

  function releaseFloor(room, reason = 'released') {
    if (!room.speaker) return;
    const previous = {
      peerId: room.speaker.peerId,
      nickname: room.speaker.nickname,
    };
    clearSpeakerTimers(room);
    room.speaker = null;
    broadcastJson(room, {
      type: 'floor_released',
      previousSpeaker: previous,
      reason,
    });
  }

  function resetSilenceWatchdog(room) {
    if (!room.speaker) return;
    if (room.speaker.watchdogTimer) {
      clearTimeout(room.speaker.watchdogTimer);
    }
    const activePeerId = room.speaker.peerId;
    room.speaker.watchdogTimer = setTimeout(() => {
      if (room.speaker && room.speaker.peerId === activePeerId) {
        releaseFloor(room, 'silence');
      }
    }, cfg.silenceWatchdogMs);
    if (typeof room.speaker.watchdogTimer.unref === 'function') {
      room.speaker.watchdogTimer.unref();
    }
  }

  function acquireFloor(room, peer) {
    if (room.speaker) {
      if (room.speaker.peerId === peer.id) {
        safeSendJson(peer.ws, {
          type: 'ptt_granted',
          startedAt: room.speaker.startedAt,
          maxTalkMs: cfg.maxTalkMs,
        });
        return;
      }
      safeSendJson(peer.ws, {
        type: 'floor_busy',
        speaker: {
          peerId: room.speaker.peerId,
          nickname: room.speaker.nickname,
        },
      });
      return;
    }

    const startedAt = Date.now();
    const maxTimer = setTimeout(() => {
      if (room.speaker && room.speaker.peerId === peer.id) {
        releaseFloor(room, 'timeout');
      }
    }, cfg.maxTalkMs);
    if (typeof maxTimer.unref === 'function') {
      maxTimer.unref();
    }

    room.speaker = {
      peerId: peer.id,
      nickname: peer.nickname,
      startedAt,
      maxTimer,
      watchdogTimer: null,
    };
    resetSilenceWatchdog(room);

    safeSendJson(peer.ws, {
      type: 'ptt_granted',
      startedAt,
      maxTalkMs: cfg.maxTalkMs,
    });
    broadcastJson(room, {
      type: 'floor_acquired',
      speaker: { peerId: peer.id, nickname: peer.nickname },
      startedAt,
      maxTalkMs: cfg.maxTalkMs,
    });
  }

  function removePeer(room, peerId, revokeToken) {
    const existing = room.peers.get(peerId);
    if (room.speaker?.peerId === peerId) {
      releaseFloor(room, 'disconnected');
    }
    if (existing) {
      room.peers.delete(peerId);
    }
    if (revokeToken) {
      for (const [tok, session] of room.tokens.entries()) {
        if (session.peerId === peerId) {
          room.tokens.delete(tok);
        }
      }
      if (room.hostPeerId === peerId && room.peers.size > 0) {
        const nextMembers = listMembers(room);
        room.hostPeerId = nextMembers[0].peerId;
        for (const session of room.tokens.values()) {
          session.isHost = session.peerId === room.hostPeerId;
        }
      }
    }
    if (room.peers.size > 0) {
      broadcastMembersUpdate(room);
    } else {
      scheduleRoomCleanup(room);
    }
  }

  function closeRoom(room, reason = 'host_closed') {
    clearRoomCleanupTimer(room);
    clearSpeakerTimers(room);
    room.speaker = null;
    broadcastJson(room, { type: 'room_closed', reason });
    for (const peer of room.peers.values()) {
      try {
        peer.ws.close(4003, 'Room closed');
      } catch {
        peer.ws.terminate();
      }
    }
    room.peers.clear();
    room.tokens.clear();
    rooms.delete(room.id);
  }

  // REST API routes
  app.get('/health', (_req, res) => {
    res.json({ ok: true, rooms: rooms.size });
  });

  app.get('/api/rooms/:roomId/meta', (req, res) => {
    const roomId = normalizeRoomId(req.params.roomId);
    const room = rooms.get(roomId);
    if (!room) {
      return res.status(404).json({ exists: false, error: '找不到此房間，可能已關閉或逾時回收' });
    }
    return res.json({
      exists: true,
      roomId: room.id,
      roomName: room.name,
      memberCount: room.peers.size,
      maxMembers: cfg.maxPeersPerRoom,
    });
  });

  app.post('/api/rooms', (req, res) => {
    if (rooms.size >= cfg.maxRooms) {
      return res.status(503).json({ error: '目前頻道數量已達上限，請稍後再試' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const rawPin = body.pin === undefined || body.pin === null ? '' : String(body.pin).trim();
    if (rawPin !== '' && !PIN_REGEX.test(rawPin)) {
      return res.status(400).json({ error: '房間密碼必須為 6 位數字' });
    }

    const pin = rawPin === '' ? generatePin() : rawPin;
    const roomId = generateRoomId(rooms);
    const roomName = sanitizeText(body.roomName, '對講頻道', 32);
    const nickname = sanitizeText(body.nickname, '房主', 24);
    const saltHex = crypto.randomBytes(16).toString('hex');
    const pinHash = hashPin(pin, saltHex);

    const peerId = crypto.randomUUID();
    const token = crypto.randomBytes(24).toString('base64url');
    const now = Date.now();

    const room = {
      id: roomId,
      name: roomName,
      pinSalt: saltHex,
      pinHash,
      pinPlain: pin,
      hostPeerId: peerId,
      createdAt: now,
      tokens: new Map([
        [token, { peerId, nickname, isHost: true, joinedAt: now }],
      ]),
      peers: new Map(),
      speaker: null,
      cleanupTimer: null,
    };

    rooms.set(roomId, room);
    scheduleRoomCleanup(room);

    return res.status(201).json({
      roomId,
      roomName,
      pin,
      peerId,
      nickname,
      isHost: true,
      token,
      maxTalkMs: cfg.maxTalkMs,
    });
  });

  app.post('/api/rooms/:roomId/join', (req, res) => {
    const roomId = normalizeRoomId(req.params.roomId);
    const limitKey = getRateLimitKey(req, roomId);
    const limitState = isRateLimited(limitKey);
    if (limitState.limited) {
      res.setHeader('Retry-After', String(limitState.retryAfterSec));
      return res.status(429).json({
        error: `密碼錯誤次數過多，請於 ${limitState.retryAfterSec} 秒後再試`,
        retryAfterSec: limitState.retryAfterSec,
      });
    }

    const room = rooms.get(roomId);
    if (!room) {
      return res.status(404).json({ error: '找不到此房間，請確認房號是否正確' });
    }

    if (room.peers.size >= cfg.maxPeersPerRoom) {
      return res.status(409).json({ error: '此房間人數已滿（上限 20 人）' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const pin = body.pin === undefined || body.pin === null ? '' : String(body.pin).trim();
    if (!PIN_REGEX.test(pin)) {
      recordPinFailure(limitKey);
      return res.status(403).json({ error: '密碼錯誤，請輸入正確的 6 位數密碼' });
    }

    if (!verifyPin(pin, room.pinSalt, room.pinHash)) {
      recordPinFailure(limitKey);
      const after = isRateLimited(limitKey);
      if (after.limited) {
        res.setHeader('Retry-After', String(after.retryAfterSec));
        return res.status(429).json({
          error: `密碼錯誤次數過多，請於 ${after.retryAfterSec} 秒後再試`,
          retryAfterSec: after.retryAfterSec,
        });
      }
      return res.status(403).json({ error: '密碼錯誤，請再確認一次' });
    }

    clearPinFailures(limitKey);

    const nickname = sanitizeText(body.nickname, `成員 ${room.peers.size + 1}`, 24);
    const peerId = crypto.randomUUID();
    const token = crypto.randomBytes(24).toString('base64url');
    const joinedAt = Date.now();

    room.tokens.set(token, { peerId, nickname, isHost: false, joinedAt });

    return res.status(200).json({
      roomId: room.id,
      roomName: room.name,
      pin: room.pinPlain,
      peerId,
      nickname,
      isHost: false,
      token,
      maxTalkMs: cfg.maxTalkMs,
    });
  });

  // Handle malformed JSON gracefully
  app.use((err, _req, res, next) => {
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: '請求格式錯誤' });
    }
    return next(err);
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: cfg.maxAudioFrameBytes + 1024 });

  server.on('upgrade', (request, socket, head) => {
    let url;
    try {
      url = new URL(request.url || '/', 'http://localhost');
    } catch {
      socket.destroy();
      return;
    }

    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }

    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request, url);
    });
  });

  wss.on('connection', (ws, _request, parsedUrl) => {
    const url = parsedUrl || new URL('http://localhost/ws');
    const roomId = normalizeRoomId(url.searchParams.get('room') || '');
    const token = url.searchParams.get('token') || '';

    const room = rooms.get(roomId);
    const session = room ? room.tokens.get(token) : null;
    if (!room || !session) {
      ws.close(4001, 'Unauthorized');
      return;
    }

    if (!room.peers.has(session.peerId) && room.peers.size >= cfg.maxPeersPerRoom) {
      ws.close(4004, 'Room full');
      return;
    }

    clearRoomCleanupTimer(room);

    const existing = room.peers.get(session.peerId);
    const isReconnect = Boolean(existing);
    if (existing) {
      try {
        existing.ws.close(4002, 'Replaced by new connection');
      } catch {
        existing.ws.terminate();
      }
    }

    const peer = {
      id: session.peerId,
      nickname: session.nickname,
      joinedAt: existing ? existing.joinedAt : session.joinedAt,
      ws,
      explicitlyLeft: false,
    };

    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    room.peers.set(peer.id, peer);

    safeSendJson(ws, {
      type: 'welcome',
      roomId: room.id,
      roomName: room.name,
      pin: room.pinPlain,
      self: {
        peerId: peer.id,
        nickname: peer.nickname,
        isHost: peer.id === room.hostPeerId,
      },
      members: listMembers(room),
      memberCount: room.peers.size,
      maxMembers: cfg.maxPeersPerRoom,
      hostPeerId: room.hostPeerId,
      speaker: serializeSpeaker(room),
      maxTalkMs: cfg.maxTalkMs,
    });

    if (!isReconnect) {
      broadcastMembersUpdate(room);
    }

    ws.on('message', (data, isBinary) => {
      // Ignore messages from superseded sockets
      if (room.peers.get(peer.id)?.ws !== ws) return;

      if (isBinary) {
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        if (buf.length < 5 || buf.length > cfg.maxAudioFrameBytes) return;
        if (buf[0] !== 0x01) return;
        if (!room.speaker || room.speaker.peerId !== peer.id) return;

        resetSilenceWatchdog(room);

        for (const other of room.peers.values()) {
          if (other.id === peer.id) continue;
          if (other.ws.readyState === WebSocket.OPEN && other.ws.bufferedAmount < cfg.maxBufferedAmount) {
            other.ws.send(buf, { binary: true });
          }
        }
        return;
      }

      let msg;
      try {
        msg = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      switch (msg.type) {
        case 'ptt_start':
          acquireFloor(room, peer);
          break;
        case 'ptt_end':
          if (room.speaker?.peerId === peer.id) {
            releaseFloor(room, 'released');
          }
          break;
        case 'leave':
          peer.explicitlyLeft = true;
          removePeer(room, peer.id, true);
          ws.close(1000, 'Left room');
          break;
        case 'close_room':
          if (room.hostPeerId !== peer.id) {
            safeSendJson(ws, { type: 'error', message: '只有房主可以關閉房間' });
            return;
          }
          closeRoom(room, 'host_closed');
          break;
        case 'ping':
          safeSendJson(ws, { type: 'pong', ts: Date.now() });
          break;
        default:
          break;
      }
    });

    ws.on('close', () => {
      // Ignore if superseded by reconnect socket or already handled by leave/close_room
      const current = room.peers.get(peer.id);
      if (!current || current.ws !== ws) return;
      if (peer.explicitlyLeft) return;
      if (!rooms.has(room.id)) return;
      removePeer(room, peer.id, false);
    });

    ws.on('error', () => {
      // Errors are followed by close event
    });
  });

  const heartbeatInterval = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }
  }, cfg.heartbeatIntervalMs);
  if (typeof heartbeatInterval.unref === 'function') {
    heartbeatInterval.unref();
  }

  const rateLimitPruneInterval = setInterval(() => {
    pruneRateLimits();
  }, Math.max(cfg.rateLimitWindowMs, 10_000));
  if (typeof rateLimitPruneInterval.unref === 'function') {
    rateLimitPruneInterval.unref();
  }

  function start(port = 8080, host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve(server.address());
      });
    });
  }

  function close() {
    clearInterval(heartbeatInterval);
    clearInterval(rateLimitPruneInterval);
    for (const room of rooms.values()) {
      clearRoomCleanupTimer(room);
      clearSpeakerTimers(room);
      for (const peer of room.peers.values()) {
        try {
          peer.ws.terminate();
        } catch {
          // ignore
        }
      }
      room.peers.clear();
    }
    rooms.clear();
    pinFailures.clear();
    return new Promise((resolve) => {
      wss.close(() => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
    });
  }

  return { app, server, wss, rooms, start, close };
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  const port = Number(process.env.PORT) || 8080;
  const host = process.env.K_SERVICE ? '0.0.0.0' : '127.0.0.1';
  const instance = createWalkieTalkieServer();
  instance.start(port, host).then(() => {
    console.log(`Walkie-Talkie server listening at http://localhost:${port}`);
  });

  const shutdown = () => {
    instance.close().then(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
