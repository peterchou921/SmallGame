import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket from 'ws';
import { createWalkieTalkieServer } from '../server.js';

async function startTestServer(options = {}) {
  const instance = createWalkieTalkieServer({
    heartbeatIntervalMs: 60_000,
    ...options,
  });
  const addr = await instance.start(0, '127.0.0.1');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsBase = `ws://127.0.0.1:${addr.port}`;
  return { instance, baseUrl, wsBase };
}

function connectWs(wsBase, roomId, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws?room=${encodeURIComponent(roomId)}&token=${encodeURIComponent(token)}`);
    const queue = [];
    const waiters = [];

    const pushItem = (item) => {
      if (waiters.length > 0) {
        const idx = waiters.findIndex((w) => !w.predicate || w.predicate(item));
        if (idx !== -1) {
          const waiter = waiters.splice(idx, 1)[0];
          clearTimeout(waiter.timer);
          waiter.resolve(item);
          return;
        }
      }
      queue.push(item);
    };

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        pushItem({ kind: 'binary', data: Buffer.from(data) });
      } else {
        pushItem({ kind: 'json', data: JSON.parse(data.toString('utf8')) });
      }
    });

    const closePromise = new Promise((resClose) => {
      ws.on('close', (code, reason) => resClose({ code, reason: reason.toString() }));
    });

    const waitFor = (predicate, timeoutMs = 2000) => {
      const idx = queue.findIndex((item) => predicate(item));
      if (idx !== -1) {
        return Promise.resolve(queue.splice(idx, 1)[0]);
      }
      return new Promise((res, rej) => {
        const timer = setTimeout(() => {
          rej(new Error(`Timed out waiting for WS message. Queue=${JSON.stringify(queue)}`));
        }, timeoutMs);
        waiters.push({ predicate, resolve: res, reject: rej, timer });
      });
    };

    const expectNoMessage = (predicate, waitMs = 150) =>
      new Promise((res, rej) => {
        const existing = queue.find((item) => predicate(item));
        if (existing) {
          rej(new Error(`Unexpected message already queued: ${JSON.stringify(existing)}`));
          return;
        }
        const timer = setTimeout(() => {
          const hit = queue.find((item) => predicate(item));
          if (hit) {
            rej(new Error(`Unexpected message received: ${JSON.stringify(hit)}`));
          } else {
            res();
          }
        }, waitMs);
        if (typeof timer.unref === 'function') timer.unref();
      });

    ws.once('open', () => resolve({ ws, waitFor, expectNoMessage, closePromise }));
    ws.once('error', reject);
  });
}

async function createRoom(baseUrl, body = {}) {
  const res = await fetch(`${baseUrl}/api/rooms`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

async function joinRoom(baseUrl, roomId, body = {}) {
  const res = await fetch(`${baseUrl}/api/rooms/${encodeURIComponent(roomId)}/join`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

test('health, room creation, random/custom PIN, meta privacy, and validation', async () => {
  const { instance, baseUrl } = await startTestServer();
  try {
    const health = await fetch(`${baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, rooms: 0 });

    const createdRandom = await createRoom(baseUrl, { nickname: 'Alice', roomName: '露營頻道' });
    assert.equal(createdRandom.status, 201);
    assert.match(createdRandom.data.roomId, /^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$/);
    assert.match(createdRandom.data.pin, /^\d{6}$/);
    assert.equal(createdRandom.data.isHost, true);

    const createdCustom = await createRoom(baseUrl, { nickname: 'Bob', pin: '012345' });
    assert.equal(createdCustom.status, 201);
    assert.equal(createdCustom.data.pin, '012345');

    const badPin = await createRoom(baseUrl, { nickname: 'Bad', pin: '12ab56' });
    assert.equal(badPin.status, 400);

    const metaRes = await fetch(`${baseUrl}/api/rooms/${createdRandom.data.roomId}/meta`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.equal(meta.exists, true);
    assert.equal(meta.roomName, '露營頻道');
    assert.equal(meta.locked, false);
    assert.equal(meta.pin, undefined);
    assert.equal(meta.members, undefined);

    const missingMeta = await fetch(`${baseUrl}/api/rooms/ZZZZ/meta`);
    assert.equal(missingMeta.status, 404);
  } finally {
    await instance.close();
  }
});

test('join PIN verification and rate limiting after 5 failures', async () => {
  const { instance, baseUrl } = await startTestServer({
    rateLimitMaxFailures: 5,
    rateLimitWindowMs: 5_000,
  });
  try {
    const { data: room } = await createRoom(baseUrl, { nickname: 'Host', pin: '654321' });

    for (let i = 0; i < 4; i += 1) {
      const fail = await joinRoom(baseUrl, room.roomId, { pin: '000000', nickname: 'Try' });
      assert.equal(fail.status, 403);
    }

    const fifthFail = await joinRoom(baseUrl, room.roomId, { pin: '000000', nickname: 'Try' });
    assert.equal(fifthFail.status, 429);

    const blockedEvenIfCorrect = await joinRoom(baseUrl, room.roomId, { pin: '654321', nickname: 'Real' });
    assert.equal(blockedEvenIfCorrect.status, 429);

    const otherRoom = await createRoom(baseUrl, { nickname: 'Host2', pin: '112233' });
    const joinOther = await joinRoom(baseUrl, otherRoom.data.roomId, { pin: '112233', nickname: 'Guest' });
    assert.equal(joinOther.status, 200);
    assert.equal(joinOther.data.isHost, false);
  } finally {
    await instance.close();
  }
});

test('WebSocket rejects invalid token and relays audio only from active speaker', async () => {
  const { instance, baseUrl, wsBase } = await startTestServer();
  try {
    const { data: hostSession } = await createRoom(baseUrl, { nickname: 'Host', pin: '123456' });
    const { data: guestSession } = await joinRoom(baseUrl, hostSession.roomId, {
      nickname: 'Guest',
      pin: '123456',
    });

    const bad = await connectWs(wsBase, hostSession.roomId, 'invalid-token');
    const badClose = await bad.closePromise;
    assert.equal(badClose.code, 4001);

    const host = await connectWs(wsBase, hostSession.roomId, hostSession.token);
    const hostWelcome = await host.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');
    assert.equal(hostWelcome.data.pin, '123456');
    assert.equal(hostWelcome.data.members.length, 1);

    const guest = await connectWs(wsBase, hostSession.roomId, guestSession.token);
    await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');
    const updated = await host.waitFor((m) => m.kind === 'json' && m.data.type === 'members_update' && m.data.members.length === 2);
    assert.equal(updated.data.memberCount, 2);

    host.ws.send(JSON.stringify({ type: 'ptt_start' }));
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'ptt_granted');
    const acq = await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_acquired');
    assert.equal(acq.data.speaker.peerId, hostSession.peerId);

    guest.ws.send(JSON.stringify({ type: 'ptt_start' }));
    const busy = await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_busy');
    assert.equal(busy.data.speaker.peerId, hostSession.peerId);

    const guestAudio = Buffer.from([0x01, 0x20, 0x00, 0x01, 0xaa, 0xbb]);
    guest.ws.send(guestAudio, { binary: true });
    await host.expectNoMessage((m) => m.kind === 'binary', 120);

    const hostAudio = Buffer.from([0x01, 0x40, 0x00, 0x02, 0x11, 0x22, 0x33]);
    host.ws.send(hostAudio, { binary: true });
    const received = await guest.waitFor((m) => m.kind === 'binary');
    assert.deepEqual(received.data, hostAudio);
    await host.expectNoMessage((m) => m.kind === 'binary', 120);

    host.ws.send(JSON.stringify({ type: 'ptt_end' }));
    const relHost = await host.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_released');
    const relGuest = await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_released');
    assert.equal(relHost.data.reason, 'released');
    assert.equal(relGuest.data.reason, 'released');

    host.ws.close();
    guest.ws.close();
    await Promise.all([host.closePromise, guest.closePromise]);
  } finally {
    await instance.close();
  }
});

test('maxTalkMs timeout and speaker disconnect auto-release floor', async () => {
  const { instance, baseUrl, wsBase } = await startTestServer({
    maxTalkMs: 120,
    silenceWatchdogMs: 500,
  });
  try {
    const { data: hostSession } = await createRoom(baseUrl, { nickname: 'Host', pin: '222333' });
    const { data: guestSession } = await joinRoom(baseUrl, hostSession.roomId, {
      nickname: 'Guest',
      pin: '222333',
    });

    const host = await connectWs(wsBase, hostSession.roomId, hostSession.token);
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');
    const guest = await connectWs(wsBase, hostSession.roomId, guestSession.token);
    await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');

    host.ws.send(JSON.stringify({ type: 'ptt_start' }));
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'ptt_granted');
    const timeoutMsg = await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_released', 1000);
    const hostTimeoutMsg = await host.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_released', 1000);
    assert.equal(timeoutMsg.data.reason, 'timeout');
    assert.equal(hostTimeoutMsg.data.reason, 'timeout');

    guest.ws.send(JSON.stringify({ type: 'ptt_start' }));
    await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'ptt_granted');
    guest.ws.terminate();

    const discMsg = await host.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_released', 1000);
    assert.equal(discMsg.data.reason, 'disconnected');

    host.ws.close();
    await host.closePromise;
  } finally {
    await instance.close();
  }
});

test('grace-period room cleanup and host close_room', async () => {
  const { instance, baseUrl, wsBase } = await startTestServer({
    roomGraceMs: 120,
  });
  try {
    const { data: tempRoom } = await createRoom(baseUrl, { nickname: 'Temp', pin: '444555' });
    const tempWs = await connectWs(wsBase, tempRoom.roomId, tempRoom.token);
    await tempWs.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');
    tempWs.ws.close();
    await tempWs.closePromise;

    await new Promise((r) => setTimeout(r, 220));
    const afterCleanup = await fetch(`${baseUrl}/api/rooms/${tempRoom.roomId}/meta`);
    assert.equal(afterCleanup.status, 404);

    const { data: hostSession } = await createRoom(baseUrl, { nickname: 'Boss', pin: '888999' });
    const { data: guestSession } = await joinRoom(baseUrl, hostSession.roomId, {
      nickname: 'Member',
      pin: '888999',
    });

    const host = await connectWs(wsBase, hostSession.roomId, hostSession.token);
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');
    const guest = await connectWs(wsBase, hostSession.roomId, guestSession.token);
    await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');

    guest.ws.send(JSON.stringify({ type: 'close_room' }));
    const errMsg = await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'error');
    assert.ok(errMsg.data.message);

    host.ws.send(JSON.stringify({ type: 'close_room' }));
    const closedNotice = await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'room_closed');
    assert.equal(closedNotice.data.reason, 'host_closed');
    const guestClose = await guest.closePromise;
    assert.equal(guestClose.code, 4003);

    const metaAfterClose = await fetch(`${baseUrl}/api/rooms/${hostSession.roomId}/meta`);
    assert.equal(metaAfterClose.status, 404);
  } finally {
    await instance.close();
  }
});

test('maps config endpoint reports free osm provider and Referrer-Policy header', async () => {
  const { instance, baseUrl } = await startTestServer();
  try {
    const res = await fetch(`${baseUrl}/api/maps-config`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    const body = await res.json();
    assert.deepEqual(body, { provider: 'osm' });
  } finally {
    await instance.close();
  }
});

test('ping RTT echo, start/roger tones propagation, sanitization, and quick_status', async () => {
  const { instance, baseUrl, wsBase } = await startTestServer({
    quickStatusCooldownMs: 0,
  });
  try {
    const { data: hostSession } = await createRoom(baseUrl, { nickname: 'Host', pin: '135790' });
    const { data: guestSession } = await joinRoom(baseUrl, hostSession.roomId, {
      nickname: 'Guest',
      pin: '135790',
    });

    const host = await connectWs(wsBase, hostSession.roomId, hostSession.token);
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');
    const guest = await connectWs(wsBase, hostSession.roomId, guestSession.token);
    await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');

    // Ping echoes clientTs
    host.ws.send(JSON.stringify({ type: 'ping', clientTs: 1234567 }));
    const pong = await host.waitFor((m) => m.kind === 'json' && m.data.type === 'pong');
    assert.equal(pong.data.clientTs, 1234567);

    // Valid Motorola start & end tones
    host.ws.send(JSON.stringify({ type: 'ptt_start', startTone: 'motorola_mdc', rogerTone: 'motorola_mdc' }));
    const granted = await host.waitFor((m) => m.kind === 'json' && m.data.type === 'ptt_granted');
    const acq = await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_acquired');
    assert.equal(granted.data.startTone, 'motorola_mdc');
    assert.equal(acq.data.startTone, 'motorola_mdc');

    host.ws.send(JSON.stringify({ type: 'ptt_end', rogerTone: 'motorola_mdc' }));
    const rel1 = await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_released');
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_released');
    assert.equal(rel1.data.rogerTone, 'motorola_mdc');

    // Invalid start/end tones sanitize to defaults
    guest.ws.send(JSON.stringify({ type: 'ptt_start', startTone: 'fake_start', rogerTone: 'bogus_tone' }));
    const gGranted = await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'ptt_granted');
    assert.equal(gGranted.data.startTone, 'classic_chirp');
    guest.ws.send(JSON.stringify({ type: 'ptt_end', rogerTone: 'also_invalid' }));
    const rel2 = await host.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_released');
    assert.equal(rel2.data.rogerTone, 'roger_classic');

    // Quick status allowlist broadcast & invalid code ignored
    guest.ws.send(JSON.stringify({ type: 'quick_status', code: 'invalid_code' }));
    await host.expectNoMessage((m) => m.kind === 'json' && m.data.type === 'quick_status', 100);

    guest.ws.send(JSON.stringify({ type: 'quick_status', code: 'traffic' }));
    const qs = await host.waitFor((m) => m.kind === 'json' && m.data.type === 'quick_status');
    assert.equal(qs.data.code, 'traffic');
    assert.equal(qs.data.text, '前面塞車 🚗');

    host.ws.close();
    guest.ws.close();
    await Promise.all([host.closePromise, guest.closePromise]);
  } finally {
    await instance.close();
  }
});

test('location speed/heading, stale retention on disconnect, expiry, and location_clear', async () => {
  const { instance, baseUrl, wsBase } = await startTestServer({
    locationMinIntervalMs: 0,
    staleLocationMs: 180,
  });
  try {
    const { data: hostSession } = await createRoom(baseUrl, { nickname: 'Host', pin: '246810' });
    const { data: guest1Session } = await joinRoom(baseUrl, hostSession.roomId, {
      nickname: 'Guest1',
      pin: '246810',
    });

    const host = await connectWs(wsBase, hostSession.roomId, hostSession.token);
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');
    const guest1 = await connectWs(wsBase, hostSession.roomId, guest1Session.token);
    await guest1.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');

    // Out-of-bounds latitude ignored
    host.ws.send(JSON.stringify({ type: 'location_update', lat: 999, lng: 121.5 }));
    await guest1.expectNoMessage((m) => m.kind === 'json' && m.data.type === 'location_updated', 100);

    // Valid location with speed and heading
    host.ws.send(JSON.stringify({ type: 'location_update', lat: 25.0339, lng: 121.5645, accuracy: 12.34, speed: 15.67, heading: 92.4 }));
    const locMsg = await guest1.waitFor((m) => m.kind === 'json' && m.data.type === 'location_updated');
    assert.equal(locMsg.data.location.accuracy, 12.3);
    assert.equal(locMsg.data.location.speed, 15.7);
    assert.equal(locMsg.data.location.heading, 92);
    assert.equal(locMsg.data.location.stale, false);

    // Disconnect keeps stale location briefly then expires
    guest1.ws.send(JSON.stringify({ type: 'location_update', lat: 24.1477, lng: 120.6736 }));
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'location_updated' && m.data.location.peerId === guest1Session.peerId);
    guest1.ws.terminate();

    const staleMsg = await host.waitFor((m) => m.kind === 'json' && m.data.type === 'location_stale' && m.data.location.peerId === guest1Session.peerId);
    assert.equal(staleMsg.data.location.stale, true);

    // New joiner receives active AND stale locations inside welcome
    const { data: guest2Session } = await joinRoom(baseUrl, hostSession.roomId, {
      nickname: 'Guest2',
      pin: '246810',
    });
    const guest2 = await connectWs(wsBase, hostSession.roomId, guest2Session.token);
    const g2Welcome = await guest2.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');
    assert.equal(g2Welcome.data.locations.length, 2);

    // Wait for stale location expiry removal
    const expiredMsg = await host.waitFor((m) => m.kind === 'json' && m.data.type === 'location_removed' && m.data.peerId === guest1Session.peerId, 800);
    assert.equal(expiredMsg.data.peerId, guest1Session.peerId);

    // Explicit location_clear removes immediately
    host.ws.send(JSON.stringify({ type: 'location_clear' }));
    const clearedMsg = await guest2.waitFor((m) => m.kind === 'json' && m.data.type === 'location_removed' && m.data.peerId === hostSession.peerId);
    assert.equal(clearedMsg.data.peerId, hostSession.peerId);

    host.ws.close();
    guest2.ws.close();
    await Promise.all([host.closePromise, guest2.closePromise]);
  } finally {
    await instance.close();
  }
});

test('host priority interrupt, waypoint, room lock, kick_peer, and transfer_host', async () => {
  const { instance, baseUrl, wsBase } = await startTestServer({
    locationMinIntervalMs: 0,
  });
  try {
    const { data: hostSession } = await createRoom(baseUrl, { nickname: 'Lead', pin: '314159' });
    const { data: g1Session } = await joinRoom(baseUrl, hostSession.roomId, { nickname: 'Car1', pin: '314159' });
    const { data: g2Session } = await joinRoom(baseUrl, hostSession.roomId, { nickname: 'Car2', pin: '314159' });

    const host = await connectWs(wsBase, hostSession.roomId, hostSession.token);
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');
    const g1 = await connectWs(wsBase, hostSession.roomId, g1Session.token);
    await g1.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');
    const g2 = await connectWs(wsBase, hostSession.roomId, g2Session.token);
    await g2.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');

    // Host priority interrupts g1
    g1.ws.send(JSON.stringify({ type: 'ptt_start' }));
    await g1.waitFor((m) => m.kind === 'json' && m.data.type === 'ptt_granted');
    host.ws.send(JSON.stringify({ type: 'ptt_start', priority: true, startTone: 'motorola_talk_permit' }));
    const preempted = await g1.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_released');
    assert.equal(preempted.data.reason, 'preempted');
    assert.equal(preempted.data.preemptedBy, 'Lead');
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'ptt_granted');
    host.ws.send(JSON.stringify({ type: 'ptt_end' }));
    await g1.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_released');

    // Non-host cannot set waypoint
    g1.ws.send(JSON.stringify({ type: 'set_waypoint', lat: 25.0, lng: 121.5, label: 'Nope' }));
    await g1.waitFor((m) => m.kind === 'json' && m.data.type === 'error');

    // Host sets & clears waypoint
    host.ws.send(JSON.stringify({ type: 'set_waypoint', lat: 24.99, lng: 121.45, label: '關西休息站' }));
    const wpSet = await g2.waitFor((m) => m.kind === 'json' && m.data.type === 'waypoint_updated');
    assert.equal(wpSet.data.waypoint.label, '關西休息站');
    host.ws.send(JSON.stringify({ type: 'clear_waypoint' }));
    const wpClear = await g2.waitFor((m) => m.kind === 'json' && m.data.type === 'waypoint_updated' && m.data.waypoint === null);
    assert.equal(wpClear.data.waypoint, null);

    // Room lock blocks new joins with 423
    host.ws.send(JSON.stringify({ type: 'set_room_lock', locked: true }));
    const lockedNotice = await g1.waitFor((m) => m.kind === 'json' && m.data.type === 'room_meta_update');
    assert.equal(lockedNotice.data.locked, true);
    const blockedJoin = await joinRoom(baseUrl, hostSession.roomId, { nickname: 'Late', pin: '314159' });
    assert.equal(blockedJoin.status, 423);

    host.ws.send(JSON.stringify({ type: 'set_room_lock', locked: false }));
    await g1.waitFor((m) => m.kind === 'json' && m.data.type === 'room_meta_update' && m.data.locked === false);
    const allowedJoin = await joinRoom(baseUrl, hostSession.roomId, { nickname: 'Late', pin: '314159' });
    assert.equal(allowedJoin.status, 200);

    // Host kicks g1 while g1 shares location
    g1.ws.send(JSON.stringify({ type: 'location_update', lat: 25.01, lng: 121.5 }));
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'location_updated' && m.data.location.peerId === g1Session.peerId);
    host.ws.send(JSON.stringify({ type: 'kick_peer', targetPeerId: g1Session.peerId }));
    await g1.waitFor((m) => m.kind === 'json' && m.data.type === 'kicked');
    const g1Close = await g1.closePromise;
    assert.equal(g1Close.code, 4005);
    const g1LocRemoved = await host.waitFor((m) => m.kind === 'json' && m.data.type === 'location_removed' && m.data.peerId === g1Session.peerId);
    assert.equal(g1LocRemoved.data.peerId, g1Session.peerId);

    // Transfer host to g2
    host.ws.send(JSON.stringify({ type: 'transfer_host', targetPeerId: g2Session.peerId }));
    const hostChanged = await g2.waitFor((m) => m.kind === 'json' && m.data.type === 'host_changed');
    assert.equal(hostChanged.data.hostPeerId, g2Session.peerId);

    // Former host can no longer close room
    host.ws.send(JSON.stringify({ type: 'close_room' }));
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'error');

    // New host closes room cleanly
    g2.ws.send(JSON.stringify({ type: 'close_room' }));
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'room_closed');
    await host.closePromise;
  } finally {
    await instance.close();
  }
});
