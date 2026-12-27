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

const VALID_ROGER_TONES = new Set([
  'motorola_mdc',
  'motorola_talk_permit',
  'nextel_chirp',
  'roger_classic',
  'nasa_quindar',
  'kenwood_kpt',
  'squelch_tail',
  'none',
]);

const VALID_START_TONES = new Set([
  'classic_chirp',
  'motorola_mdc',
  'motorola_talk_permit',
  'squelch_open',
  'none',
]);

const QUICK_STATUS_MAP = {
  roger: '收到 👍',
  wait: '等我一下 ✋',
  traffic: '前面塞車 🚗',
  pullover: '先靠邊停 🅿️',
  onway: '已在路上 🏃',
};

function normalizeRogerTone(raw, fallback = 'roger_classic') {
  if (typeof raw === 'string' && VALID_ROGER_TONES.has(raw)) {
    return raw;
  }
  return fallback;
}

function normalizeStartTone(raw, fallback = 'classic_chirp') {
  if (typeof raw === 'string' && VALID_START_TONES.has(raw)) {
    return raw;
  }
  return fallback;
}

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
  locationMinIntervalMs: 2_000,
  staleLocationMs: 300_000,
  quickStatusCooldownMs: 1_500,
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

function isValidLatLng(lat, lng) {
  return (
    typeof lat === 'number' && Number.isFinite(lat) && lat >= -90 && lat <= 90 &&
    typeof lng === 'number' && Number.isFinite(lng) && lng >= -180 && lng <= 180
  );
}

function safeSendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function serializeStaleLocation(entry) {
  return {
    peerId: entry.peerId,
    nickname: entry.nickname,
    isHost: entry.isHost,
    lat: entry.lat,
    lng: entry.lng,
    accuracy: entry.accuracy,
    speed: entry.speed,
    heading: entry.heading,
    updatedAt: entry.updatedAt,
    offlineAt: entry.offlineAt,
    stale: true,
  };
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
    // Required by OpenStreetMap tile usage policy without leaking query strings
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  app.use(express.json({ limit: '16kb' }));
  app.use(
    '/vendor/leaflet',
    express.static(path.join(__dirname, 'node_modules/leaflet/dist')),
  );
  app.use(express.static(path.join(__dirname, 'public')));

  app.get('/api/maps-config', (_req, res) => {
    res.json({ provider: 'osm' });
  });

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

  function clearStaleLocation(room, peerId) {
    const stale = room.staleLocations.get(peerId);
    if (!stale) return false;
    if (stale.timer) {
      clearTimeout(stale.timer);
      stale.timer = null;
    }
    room.staleLocations.delete(peerId);
    return true;
  }

  function clearAllStaleLocations(room) {
    for (const stale of room.staleLocations.values()) {
      if (stale.timer) {
        clearTimeout(stale.timer);
        stale.timer = null;
      }
    }
    room.staleLocations.clear();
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
        clearAllStaleLocations(room);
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
      startTone: room.speaker.startTone || 'classic_chirp',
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
        sharingLocation: Boolean(peer.location),
        joinedAt: peer.joinedAt,
      });
    }
    list.sort((a, b) => a.joinedAt - b.joinedAt);
    return list;
  }

  function listLocations(room) {
    const list = [];
    for (const peer of room.peers.values()) {
      if (!peer.location) continue;
      list.push({
        peerId: peer.id,
        nickname: peer.nickname,
        isHost: peer.id === room.hostPeerId,
        ...peer.location,
        stale: false,
      });
    }
    for (const stale of room.staleLocations.values()) {
      if (room.peers.get(stale.peerId)?.location) continue;
      list.push(serializeStaleLocation(stale));
    }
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

  function releaseFloor(room, reason = 'released', extra = {}) {
    if (!room.speaker) return;
    const previous = {
      peerId: room.speaker.peerId,
      nickname: room.speaker.nickname,
    };
    const rogerTone = room.speaker.rogerTone || 'roger_classic';
    clearSpeakerTimers(room);
    room.speaker = null;
    broadcastJson(room, {
      type: 'floor_released',
      previousSpeaker: previous,
      reason,
      rogerTone,
      ...extra,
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

  function acquireFloor(room, peer, opts = {}) {
    const startTone = normalizeStartTone(opts.startTone, 'classic_chirp');
    const rogerTone = normalizeRogerTone(opts.rogerTone, 'roger_classic');
    const priority = Boolean(opts.priority);

    if (room.speaker) {
      if (room.speaker.peerId === peer.id) {
        room.speaker.startTone = startTone;
        room.speaker.rogerTone = rogerTone;
        safeSendJson(peer.ws, {
          type: 'ptt_granted',
          startedAt: room.speaker.startedAt,
          maxTalkMs: cfg.maxTalkMs,
          startTone,
        });
        return;
      }

      if (priority && peer.id === room.hostPeerId) {
        releaseFloor(room, 'preempted', { preemptedBy: peer.nickname });
      } else {
        safeSendJson(peer.ws, {
          type: 'floor_busy',
          speaker: {
            peerId: room.speaker.peerId,
            nickname: room.speaker.nickname,
          },
        });
        return;
      }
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
      startTone,
      rogerTone,
      maxTimer,
      watchdogTimer: null,
    };
    resetSilenceWatchdog(room);

    safeSendJson(peer.ws, {
      type: 'ptt_granted',
      startedAt,
      maxTalkMs: cfg.maxTalkMs,
      startTone,
    });
    broadcastJson(room, {
      type: 'floor_acquired',
      speaker: { peerId: peer.id, nickname: peer.nickname },
      startedAt,
      maxTalkMs: cfg.maxTalkMs,
      startTone,
    });
  }

  function removePeer(room, peerId, revokeToken) {
    const existing = room.peers.get(peerId);
    const hadLiveLocation = Boolean(existing?.location);
    if (room.speaker?.peerId === peerId) {
      releaseFloor(room, 'disconnected');
    }
    if (existing) {
      room.peers.delete(peerId);
    }

    if (revokeToken) {
      const hadStale = clearStaleLocation(room, peerId);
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
        for (const stale of room.staleLocations.values()) {
          stale.isHost = stale.peerId === room.hostPeerId;
        }
      }
      if (room.peers.size > 0) {
        if (hadLiveLocation || hadStale) {
          broadcastJson(room, { type: 'location_removed', peerId });
        }
        broadcastMembersUpdate(room);
      } else {
        scheduleRoomCleanup(room);
      }
      return;
    }

    // Unexpected disconnect: keep last known location as stale briefly
    let staleSnapshot = null;
    if (hadLiveLocation && existing) {
      clearStaleLocation(room, peerId);
      const timer = setTimeout(() => {
        if (!rooms.has(room.id)) return;
        const removed = clearStaleLocation(room, peerId);
        if (removed && room.peers.size > 0) {
          broadcastJson(room, { type: 'location_removed', peerId });
        }
      }, cfg.staleLocationMs);
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      const entry = {
        peerId: existing.id,
        nickname: existing.nickname,
        isHost: existing.id === room.hostPeerId,
        lat: existing.location.lat,
        lng: existing.location.lng,
        accuracy: existing.location.accuracy,
        speed: existing.location.speed,
        heading: existing.location.heading,
        updatedAt: existing.location.updatedAt,
        offlineAt: Date.now(),
        stale: true,
        timer,
      };
      room.staleLocations.set(peerId, entry);
      staleSnapshot = serializeStaleLocation(entry);
    }

    if (room.peers.size > 0) {
      if (staleSnapshot) {
        broadcastJson(room, { type: 'location_stale', location: staleSnapshot });
      }
      broadcastMembersUpdate(room);
    } else {
      scheduleRoomCleanup(room);
    }
  }

  function closeRoom(room, reason = 'host_closed') {
    clearRoomCleanupTimer(room);
    clearSpeakerTimers(room);
    clearAllStaleLocations(room);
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
      locked: room.locked,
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
      locked: false,
      waypoint: null,
      createdAt: now,
      tokens: new Map([
        [token, { peerId, nickname, isHost: true, joinedAt: now }],
      ]),
      peers: new Map(),
      staleLocations: new Map(),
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

    if (room.locked) {
      return res.status(423).json({ error: '此房間目前已由房主鎖定，暫停新成員加入' });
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
      location: existing ? existing.location : null,
      lastQuickStatusAt: existing ? existing.lastQuickStatusAt : 0,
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
      locked: room.locked,
      waypoint: room.waypoint,
      self: {
        peerId: peer.id,
        nickname: peer.nickname,
        isHost: peer.id === room.hostPeerId,
      },
      members: listMembers(room),
      locations: listLocations(room),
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
          acquireFloor(room, peer, {
            startTone: msg.startTone,
            rogerTone: msg.rogerTone,
            priority: msg.priority,
          });
          break;
        case 'ptt_end':
          if (room.speaker?.peerId === peer.id) {
            if (typeof msg.rogerTone === 'string' && VALID_ROGER_TONES.has(msg.rogerTone)) {
              room.speaker.rogerTone = msg.rogerTone;
            }
            releaseFloor(room, 'released');
          }
          break;
        case 'location_update': {
          const { lat, lng } = msg;
          if (!isValidLatLng(lat, lng)) return;

          const now = Date.now();
          if (peer.location && now - peer.location.updatedAt < cfg.locationMinIntervalMs) {
            return;
          }
          let accuracy = null;
          if (typeof msg.accuracy === 'number' && Number.isFinite(msg.accuracy) && msg.accuracy >= 0) {
            accuracy = Math.round(Math.min(msg.accuracy, 100_000) * 10) / 10;
          }
          let speed = null;
          if (typeof msg.speed === 'number' && Number.isFinite(msg.speed) && msg.speed >= 0) {
            speed = Math.round(Math.min(msg.speed, 200) * 10) / 10;
          }
          let heading = null;
          if (typeof msg.heading === 'number' && Number.isFinite(msg.heading) && msg.heading >= 0 && msg.heading <= 360) {
            heading = Math.round(msg.heading);
          }

          clearStaleLocation(room, peer.id);
          const wasSharing = Boolean(peer.location);
          peer.location = { lat, lng, accuracy, speed, heading, updatedAt: now };
          broadcastJson(room, {
            type: 'location_updated',
            location: {
              peerId: peer.id,
              nickname: peer.nickname,
              isHost: peer.id === room.hostPeerId,
              ...peer.location,
              stale: false,
            },
          });
          if (!wasSharing) {
            broadcastMembersUpdate(room);
          }
          break;
        }
        case 'location_clear': {
          const hadLive = peer.location !== null;
          peer.location = null;
          const hadStale = clearStaleLocation(room, peer.id);
          if (hadLive || hadStale) {
            broadcastJson(room, { type: 'location_removed', peerId: peer.id });
            broadcastMembersUpdate(room);
          }
          break;
        }
        case 'quick_status': {
          const code = typeof msg.code === 'string' ? msg.code : '';
          const text = QUICK_STATUS_MAP[code];
          if (!text) return;
          const now = Date.now();
          if (now - peer.lastQuickStatusAt < cfg.quickStatusCooldownMs) return;
          peer.lastQuickStatusAt = now;
          broadcastJson(room, {
            type: 'quick_status',
            peerId: peer.id,
            nickname: peer.nickname,
            code,
            text,
            ts: now,
          });
          break;
        }
        case 'set_waypoint': {
          if (room.hostPeerId !== peer.id) {
            safeSendJson(ws, { type: 'error', message: '只有房主可以設定集合點' });
            return;
          }
          const { lat, lng } = msg;
          if (!isValidLatLng(lat, lng)) {
            safeSendJson(ws, { type: 'error', message: '集合點座標無效' });
            return;
          }
          const label = sanitizeText(msg.label, '集合點', 30);
          room.waypoint = {
            lat,
            lng,
            label,
            setBy: peer.nickname,
            updatedAt: Date.now(),
          };
          broadcastJson(room, { type: 'waypoint_updated', waypoint: room.waypoint });
          break;
        }
        case 'clear_waypoint':
          if (room.hostPeerId !== peer.id) {
            safeSendJson(ws, { type: 'error', message: '只有房主可以清除集合點' });
            return;
          }
          room.waypoint = null;
          broadcastJson(room, { type: 'waypoint_updated', waypoint: null });
          break;
        case 'set_room_lock':
          if (room.hostPeerId !== peer.id) {
            safeSendJson(ws, { type: 'error', message: '只有房主可以鎖定或解鎖房間' });
            return;
          }
          room.locked = Boolean(msg.locked);
          broadcastJson(room, { type: 'room_meta_update', locked: room.locked });
          break;
        case 'kick_peer': {
          if (room.hostPeerId !== peer.id) {
            safeSendJson(ws, { type: 'error', message: '只有房主可以移出成員' });
            return;
          }
          const targetId = typeof msg.targetPeerId === 'string' ? msg.targetPeerId : '';
          if (!targetId || targetId === peer.id || !room.peers.has(targetId)) {
            return;
          }
          const target = room.peers.get(targetId);
          target.explicitlyLeft = true;
          safeSendJson(target.ws, { type: 'kicked', reason: '你已被房主移出房間' });
          removePeer(room, targetId, true);
          try {
            target.ws.close(4005, 'Kicked');
          } catch {
            target.ws.terminate();
          }
          break;
        }
        case 'transfer_host': {
          if (room.hostPeerId !== peer.id) {
            safeSendJson(ws, { type: 'error', message: '只有房主可以移交權限' });
            return;
          }
          const targetId = typeof msg.targetPeerId === 'string' ? msg.targetPeerId : '';
          if (!targetId || targetId === peer.id || !room.peers.has(targetId)) {
            return;
          }
          const target = room.peers.get(targetId);
          room.hostPeerId = targetId;
          for (const tokSession of room.tokens.values()) {
            tokSession.isHost = tokSession.peerId === room.hostPeerId;
          }
          for (const stale of room.staleLocations.values()) {
            stale.isHost = stale.peerId === room.hostPeerId;
          }
          broadcastMembersUpdate(room);
          broadcastJson(room, {
            type: 'host_changed',
            hostPeerId: targetId,
            hostNickname: target.nickname,
          });
          break;
        }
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
          safeSendJson(ws, {
            type: 'pong',
            ts: Date.now(),
            clientTs: typeof msg.clientTs === 'number' && Number.isFinite(msg.clientTs) ? msg.clientTs : null,
          });
          break;
        default:
          break;
      }
    });

    ws.on('close', () => {
      // Ignore if superseded by reconnect socket or already handled by leave/kick/close_room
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
      clearAllStaleLocations(room);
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
