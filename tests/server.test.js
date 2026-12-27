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
        const waiter = waiters.shift();
        if (!waiter.predicate || waiter.predicate(item)) {
          clearTimeout(waiter.timer);
          waiter.resolve(item);
          return;
        }
        waiters.unshift(waiter);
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

    // Invalid token closes with 4001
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

    // Host acquires floor
    host.ws.send(JSON.stringify({ type: 'ptt_start' }));
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'ptt_granted');
    const acq = await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_acquired');
    assert.equal(acq.data.speaker.peerId, hostSession.peerId);

    // Guest gets floor_busy when trying to talk
    guest.ws.send(JSON.stringify({ type: 'ptt_start' }));
    const busy = await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'floor_busy');
    assert.equal(busy.data.speaker.peerId, hostSession.peerId);

    // Guest binary frame is dropped
    const guestAudio = Buffer.from([0x01, 0x20, 0x00, 0x01, 0xaa, 0xbb]);
    guest.ws.send(guestAudio, { binary: true });
    await host.expectNoMessage((m) => m.kind === 'binary', 120);

    // Host binary frame is relayed to guest and not echoed to host
    const hostAudio = Buffer.from([0x01, 0x40, 0x00, 0x02, 0x11, 0x22, 0x33]);
    host.ws.send(hostAudio, { binary: true });
    const received = await guest.waitFor((m) => m.kind === 'binary');
    assert.deepEqual(received.data, hostAudio);
    await host.expectNoMessage((m) => m.kind === 'binary', 120);

    // Host releases floor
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

    // Now guest acquires floor and disconnects abruptly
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
    // 1. Grace-period cleanup after last peer disconnects
    const { data: tempRoom } = await createRoom(baseUrl, { nickname: 'Temp', pin: '444555' });
    const tempWs = await connectWs(wsBase, tempRoom.roomId, tempRoom.token);
    await tempWs.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');
    tempWs.ws.close();
    await tempWs.closePromise;

    await new Promise((r) => setTimeout(r, 220));
    const afterCleanup = await fetch(`${baseUrl}/api/rooms/${tempRoom.roomId}/meta`);
    assert.equal(afterCleanup.status, 404);

    // 2. Host close_room immediately closes sockets with 4003 and deletes room
    const { data: hostSession } = await createRoom(baseUrl, { nickname: 'Boss', pin: '888999' });
    const { data: guestSession } = await joinRoom(baseUrl, hostSession.roomId, {
      nickname: 'Member',
      pin: '888999',
    });

    const host = await connectWs(wsBase, hostSession.roomId, hostSession.token);
    await host.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');
    const guest = await connectWs(wsBase, hostSession.roomId, guestSession.token);
    await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'welcome');

    // Non-host cannot close room
    guest.ws.send(JSON.stringify({ type: 'close_room' }));
    const errMsg = await guest.waitFor((m) => m.kind === 'json' && m.data.type === 'error');
    assert.ok(errMsg.data.message);

    // Host closes room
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
