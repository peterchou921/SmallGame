import { WalkieAudioEngine } from './audio-engine.js';

const NICKNAME_STORAGE_KEY = 'walkie_talkie_nickname';
const BAR_COUNT = 16;

const state = {
  session: null, // { roomId, roomName, pin, peerId, nickname, isHost, token, maxTalkMs }
  ws: null,
  connected: false,
  intentionalLeave: false,
  reconnectAttempt: 0,
  reconnectTimer: null,
  pingTimer: null,

  members: [],
  hostPeerId: null,
  maxMembers: 20,
  speaker: null, // { peerId, nickname, startedAt? }

  talkMode: 'hold', // 'hold' | 'toggle'
  pttPending: false,
  txActive: false,
  txStartedAt: 0,
  txTimerId: null,
  pointerDownId: null,
  spaceHeld: false,
  busyFlashUntil: 0,
  busyMessage: '',
  busyTimerId: null,

  pinRevealed: false,
  beepsEnabled: true,
  radioFilterEnabled: false,
  muted: false,

  wakeLock: null,
  meterLevel: 0,
  meterDecayId: null,
  toastTimerId: null,
};

const audio = new WalkieAudioEngine();

const els = {
  lobbyView: document.getElementById('lobbyView'),
  roomView: document.getElementById('roomView'),
  inviteBanner: document.getElementById('inviteBanner'),
  inviteBannerTitle: document.getElementById('inviteBannerTitle'),
  inviteBannerSub: document.getElementById('inviteBannerSub'),
  tabCreate: document.getElementById('tabCreate'),
  tabJoin: document.getElementById('tabJoin'),
  lobbyError: document.getElementById('lobbyError'),

  createForm: document.getElementById('createForm'),
  createNickname: document.getElementById('createNickname'),
  createRoomName: document.getElementById('createRoomName'),
  createPin: document.getElementById('createPin'),
  rerollPinBtn: document.getElementById('rerollPinBtn'),
  createSubmitBtn: document.getElementById('createSubmitBtn'),

  joinForm: document.getElementById('joinForm'),
  joinRoomId: document.getElementById('joinRoomId'),
  joinPin: document.getElementById('joinPin'),
  joinNickname: document.getElementById('joinNickname'),
  joinSubmitBtn: document.getElementById('joinSubmitBtn'),

  connDot: document.getElementById('connDot'),
  connText: document.getElementById('connText'),
  roomIdBadge: document.getElementById('roomIdBadge'),
  roomNameDisplay: document.getElementById('roomNameDisplay'),
  closeRoomBtn: document.getElementById('closeRoomBtn'),
  leaveRoomBtn: document.getElementById('leaveRoomBtn'),

  roomPinText: document.getElementById('roomPinText'),
  togglePinBtn: document.getElementById('togglePinBtn'),
  copyLinkBtn: document.getElementById('copyLinkBtn'),
  copyInviteBtn: document.getElementById('copyInviteBtn'),

  lcdScreen: document.getElementById('lcdScreen'),
  lcdModeTag: document.getElementById('lcdModeTag'),
  lcdTimer: document.getElementById('lcdTimer'),
  lcdStatusMain: document.getElementById('lcdStatusMain'),
  lcdStatusSub: document.getElementById('lcdStatusSub'),
  meterBars: document.getElementById('meterBars'),

  pttBtn: document.getElementById('pttBtn'),
  pttLabel: document.getElementById('pttLabel'),
  pttHint: document.getElementById('pttHint'),
  modeHoldBtn: document.getElementById('modeHoldBtn'),
  modeToggleBtn: document.getElementById('modeToggleBtn'),

  beepsToggleBtn: document.getElementById('beepsToggleBtn'),
  filterToggleBtn: document.getElementById('filterToggleBtn'),
  muteToggleBtn: document.getElementById('muteToggleBtn'),
  micStatusBtn: document.getElementById('micStatusBtn'),
  micStatusText: document.getElementById('micStatusText'),

  memberCountBadge: document.getElementById('memberCountBadge'),
  membersList: document.getElementById('membersList'),
  toast: document.getElementById('toast'),
};

const barElements = [];
for (let i = 0; i < BAR_COUNT; i += 1) {
  const bar = document.createElement('div');
  bar.className = 'meter-bar';
  els.meterBars.appendChild(bar);
  barElements.push(bar);
}

function generateRandomPin() {
  const arr = new Uint32Array(1);
  crypto.getRandomValues(arr);
  return String(arr[0] % 1_000_000).padStart(6, '0');
}

function showToast(message, durationMs = 2400) {
  els.toast.textContent = message;
  els.toast.classList.remove('hidden');
  clearTimeout(state.toastTimerId);
  state.toastTimerId = setTimeout(() => {
    els.toast.classList.add('hidden');
  }, durationMs);
}

function vibrate(pattern) {
  if (typeof navigator.vibrate === 'function') {
    try {
      navigator.vibrate(pattern);
    } catch {
      // ignore unsupported environments
    }
  }
}

function showLobbyError(message) {
  if (!message) {
    els.lobbyError.classList.add('hidden');
    els.lobbyError.textContent = '';
    return;
  }
  els.lobbyError.textContent = message;
  els.lobbyError.classList.remove('hidden');
}

function switchLobbyTab(tab) {
  showLobbyError('');
  const isCreate = tab === 'create';
  els.tabCreate.classList.toggle('active', isCreate);
  els.tabCreate.setAttribute('aria-selected', String(isCreate));
  els.tabJoin.classList.toggle('active', !isCreate);
  els.tabJoin.setAttribute('aria-selected', String(!isCreate));
  els.createForm.classList.toggle('hidden', !isCreate);
  els.joinForm.classList.toggle('hidden', isCreate);
}

function formatDuration(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const s = String(totalSec % 60).padStart(2, '0');
  return `${m}:${s}`;
}

function saveNickname(value) {
  const cleaned = value.trim();
  if (cleaned) {
    try {
      localStorage.setItem(NICKNAME_STORAGE_KEY, cleaned);
    } catch {
      // ignore storage errors
    }
  }
}

function loadNickname() {
  try {
    return localStorage.getItem(NICKNAME_STORAGE_KEY) || '';
  } catch {
    return '';
  }
}

function sanitizePinInput(input) {
  input.value = input.value.replace(/\D/g, '').slice(0, 6);
}

function getInviteUrl(roomId) {
  const url = new URL(window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('room', roomId);
  return url.toString();
}

async function copyText(text) {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // fall through
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(textarea);
  return ok;
}

async function requestWakeLock() {
  if (!('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
  if (state.wakeLock) return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    state.wakeLock = lock;
    lock.addEventListener('release', () => {
      if (state.wakeLock === lock) state.wakeLock = null;
    });
  } catch {
    // ignore unsupported or denied wake lock
  }
}

function releaseWakeLock() {
  if (state.wakeLock) {
    state.wakeLock.release().catch(() => {});
    state.wakeLock = null;
  }
}

function updateMeter(level) {
  state.meterLevel = Math.max(0, Math.min(255, level));
  renderMeterBars();
}

function renderMeterBars() {
  const normalized = state.meterLevel / 255;
  const activeCount = Math.round(normalized * BAR_COUNT);
  for (let i = 0; i < BAR_COUNT; i += 1) {
    const bar = barElements[i];
    const lit = i < activeCount && (state.txActive || isRemoteSpeaking());
    bar.classList.toggle('lit', lit);
    if (lit) {
      const wave = 0.65 + 0.35 * Math.sin(Date.now() / 80 + i * 0.7);
      const px = Math.max(6, Math.round((8 + (i / BAR_COUNT) * 18) * wave));
      bar.style.height = `${px}px`;
    } else {
      bar.style.height = '4px';
    }
  }
}

function startMeterDecayLoop() {
  if (state.meterDecayId) return;
  state.meterDecayId = setInterval(() => {
    if (state.meterLevel > 0) {
      state.meterLevel = Math.max(0, state.meterLevel - 22);
      renderMeterBars();
    }
  }, 60);
}

function stopMeterDecayLoop() {
  if (state.meterDecayId) {
    clearInterval(state.meterDecayId);
    state.meterDecayId = null;
  }
}

function isSelfSpeaking() {
  return Boolean(state.txActive || (state.speaker && state.session && state.speaker.peerId === state.session.peerId));
}

function isRemoteSpeaking() {
  return Boolean(state.speaker && state.session && state.speaker.peerId !== state.session.peerId);
}

function updatePinDisplay() {
  if (!state.session) return;
  els.roomPinText.textContent = state.pinRevealed ? state.session.pin : '••••••';
  els.togglePinBtn.setAttribute('aria-label', state.pinRevealed ? '隱藏密碼' : '顯示密碼');
}

function updateMicStatus() {
  const ready = audio.hasMicPermission();
  els.micStatusBtn.classList.toggle('active', ready);
  els.micStatusText.textContent = ready ? '麥克風就緒' : '啟用麥克風';
}

function updateTimerText() {
  const maxMs = state.session?.maxTalkMs || 60_000;
  const maxText = formatDuration(maxMs);
  if (state.txActive && state.txStartedAt > 0) {
    const elapsed = Date.now() - state.txStartedAt;
    els.lcdTimer.textContent = `${formatDuration(elapsed)} / ${maxText}`;
    els.lcdTimer.classList.toggle('warn', elapsed >= maxMs - 10_000);
  } else if (isRemoteSpeaking() && state.speaker?.startedAt) {
    const elapsed = Date.now() - state.speaker.startedAt;
    els.lcdTimer.textContent = `${formatDuration(elapsed)} / ${maxText}`;
    els.lcdTimer.classList.remove('warn');
  } else {
    els.lcdTimer.textContent = `00:00 / ${maxText}`;
    els.lcdTimer.classList.remove('warn');
  }
}

function syncTxTimerInterval() {
  if (state.txActive || isRemoteSpeaking()) {
    if (!state.txTimerId) {
      state.txTimerId = setInterval(updateTimerText, 250);
    }
  } else if (state.txTimerId) {
    clearInterval(state.txTimerId);
    state.txTimerId = null;
  }
  updateTimerText();
}

function renderMembers() {
  els.memberCountBadge.textContent = `${state.members.length} / ${state.maxMembers}`;
  els.membersList.replaceChildren();

  for (const member of state.members) {
    const isSelf = state.session && member.peerId === state.session.peerId;
    const isSpeaker = state.speaker && state.speaker.peerId === member.peerId;

    const li = document.createElement('li');
    li.className = 'member-item';
    if (isSpeaker) {
      li.classList.add('speaking');
      if (isSelf) li.classList.add('self');
    }

    const left = document.createElement('div');
    left.className = 'member-left';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'member-name';
    nameSpan.textContent = isSelf ? `${member.nickname}（我）` : member.nickname;
    left.appendChild(nameSpan);

    const tags = document.createElement('div');
    tags.className = 'member-tags';

    if (member.peerId === state.hostPeerId) {
      const hostTag = document.createElement('span');
      hostTag.className = 'tag-pill host';
      hostTag.textContent = '房主';
      tags.appendChild(hostTag);
    }

    if (isSpeaker) {
      const spkTag = document.createElement('span');
      spkTag.className = isSelf ? 'tag-pill speaking-self' : 'tag-pill speaking';
      spkTag.textContent = isSelf ? '發話中' : '接收中';
      tags.appendChild(spkTag);
    }

    li.appendChild(left);
    li.appendChild(tags);
    els.membersList.appendChild(li);
  }
}

function renderRoomState() {
  if (!state.session) return;

  els.roomNameDisplay.textContent = state.session.roomName;
  els.roomIdBadge.textContent = state.session.roomId;

  const isHost = state.hostPeerId === state.session.peerId;
  els.closeRoomBtn.classList.toggle('hidden', !isHost);

  els.connDot.classList.toggle('online', state.connected);
  els.connDot.classList.toggle('offline', !state.connected && state.reconnectAttempt > 0);
  els.connText.textContent = state.connected ? '已連線' : '重連中…';

  const now = Date.now();
  const showBusy = now < state.busyFlashUntil;

  els.lcdScreen.classList.remove('state-idle', 'state-tx', 'state-rx', 'state-busy');
  els.pttBtn.classList.remove('state-idle', 'state-tx', 'state-rx', 'state-offline');

  if (!state.connected) {
    els.pttBtn.classList.add('state-offline');
  }

  if (state.txActive) {
    els.lcdScreen.classList.add('state-tx');
    els.pttBtn.classList.add('state-tx');
    els.lcdModeTag.textContent = 'TX · 發話中';
    els.lcdStatusMain.textContent = '你正在對全體成員發話';
    els.lcdStatusSub.textContent = state.talkMode === 'hold' ? '放開按鈕即結束發話' : '再點一次按鈕即結束發話';
    els.pttLabel.textContent = '發話中';
    els.pttHint.textContent = state.talkMode === 'hold' ? '放開結束通話' : '點擊結束通話';
  } else if (isRemoteSpeaking()) {
    els.lcdScreen.classList.add('state-rx');
    els.pttBtn.classList.add('state-rx');
    els.lcdModeTag.textContent = 'RX · 接收中';
    els.lcdStatusMain.textContent = `${state.speaker.nickname} 正在發話`;
    els.lcdStatusSub.textContent = state.muted ? '目前已開啟收聽靜音' : '請等待對方講完再按下發話';
    els.pttLabel.textContent = '頻道使用中';
    els.pttHint.textContent = `${state.speaker.nickname} 發話中`;
  } else if (showBusy) {
    els.lcdScreen.classList.add('state-busy');
    els.pttBtn.classList.add('state-idle');
    els.lcdModeTag.textContent = 'BUSY · 忙碌';
    els.lcdStatusMain.textContent = state.busyMessage || '頻道忙碌中';
    els.lcdStatusSub.textContent = '請稍候片刻再試';
    els.pttLabel.textContent = state.talkMode === 'hold' ? '按住說話' : '點擊開麥';
    els.pttHint.textContent = '頻道忙碌中';
  } else if (state.pttPending) {
    els.lcdScreen.classList.add('state-idle');
    els.pttBtn.classList.add('state-idle');
    els.lcdModeTag.textContent = 'REQUEST · 連線';
    els.lcdStatusMain.textContent = '正在取得頻道…';
    els.lcdStatusSub.textContent = '請稍候';
    els.pttLabel.textContent = '連接中';
    els.pttHint.textContent = '等待頻道回應';
  } else {
    els.lcdScreen.classList.add('state-idle');
    els.pttBtn.classList.add('state-idle');
    els.lcdModeTag.textContent = 'STANDBY · 待命';
    els.lcdStatusMain.textContent = state.connected ? '頻道空閒，按下即可發話' : '正在重新連線…';
    els.lcdStatusSub.textContent = '同時僅限一人說話，音質清晰低延遲';
    els.pttLabel.textContent = state.talkMode === 'hold' ? '按住說話' : '點擊開麥';
    els.pttHint.textContent = state.talkMode === 'hold' ? '放開結束 · 支援空白鍵' : '點擊開始 / 結束';
  }

  els.modeHoldBtn.classList.toggle('active', state.talkMode === 'hold');
  els.modeToggleBtn.classList.toggle('active', state.talkMode === 'toggle');
  els.beepsToggleBtn.classList.toggle('active', state.beepsEnabled);
  els.filterToggleBtn.classList.toggle('active', state.radioFilterEnabled);
  els.muteToggleBtn.classList.toggle('muted-active', state.muted);

  updatePinDisplay();
  updateMicStatus();
  renderMembers();
  syncTxTimerInterval();
  renderMeterBars();
}

function sendJson(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function flashBusy(message) {
  state.busyMessage = message;
  state.busyFlashUntil = Date.now() + 1800;
  clearTimeout(state.busyTimerId);
  state.busyTimerId = setTimeout(() => {
    renderRoomState();
  }, 1850);
  renderRoomState();
}

function stopLocalTransmit({ notifyServer = true, playBeep = false } = {}) {
  const wasActive = state.txActive;
  const wasPending = state.pttPending;
  state.txActive = false;
  state.pttPending = false;
  state.txStartedAt = 0;
  audio.stopTransmit();
  if (wasActive || wasPending) {
    updateMeter(0);
  }
  if (notifyServer && (wasActive || wasPending)) {
    sendJson({ type: 'ptt_end' });
  }
  if (playBeep && wasActive) {
    audio.playRogerBeep();
  }
  renderRoomState();
}

async function beginPttRequest(triggerType) {
  if (!state.session || !state.connected) {
    showToast('連線尚未就緒，請稍候');
    return;
  }
  if (state.txActive || state.pttPending) return;

  if (isRemoteSpeaking()) {
    audio.playBusyBeep();
    vibrate([35, 35, 35]);
    flashBusy(`目前由 ${state.speaker.nickname} 發話中`);
    return;
  }

  try {
    await audio.unlock();
  } catch (err) {
    showToast(err.message || '無法啟用音訊播放');
    return;
  }

  if (!audio.hasMicPermission()) {
    try {
      await audio.ensureMicrophone();
      updateMicStatus();
    } catch (err) {
      showToast(err.name === 'NotAllowedError' ? '請允許瀏覽器使用麥克風權限' : (err.message || '無法啟動麥克風'));
      return;
    }

    // If user released button/key during permission prompt in hold mode, avoid getting stuck transmitting
    if (state.talkMode === 'hold') {
      const stillHeld = (triggerType === 'pointer' && state.pointerDownId !== null) || (triggerType === 'key' && state.spaceHeld);
      if (!stillHeld) {
        showToast('麥克風已就緒，再按一次即可發話！');
        return;
      }
    }
  }

  state.pttPending = true;
  renderRoomState();
  sendJson({ type: 'ptt_start' });
}

function handlePttGranted(msg) {
  // If user already released in hold mode while waiting for server response, immediately release floor
  if (state.talkMode === 'hold' && state.pointerDownId === null && !state.spaceHeld) {
    state.pttPending = false;
    sendJson({ type: 'ptt_end' });
    renderRoomState();
    return;
  }

  state.pttPending = false;
  state.txActive = true;
  state.txStartedAt = Date.now();
  if (state.session) {
    state.speaker = {
      peerId: state.session.peerId,
      nickname: state.session.nickname,
      startedAt: msg.startedAt || state.txStartedAt,
    };
  }
  audio.playPttStartBeep();
  vibrate(25);
  audio.startTransmit((packetBuffer, level) => {
    if (state.ws && state.ws.readyState === WebSocket.OPEN && state.txActive) {
      state.ws.send(packetBuffer);
    }
    updateMeter(level);
  });
  renderRoomState();
}

function connectWebSocket() {
  if (!state.session || state.intentionalLeave) return;
  if (state.ws) {
    try {
      state.ws.close();
    } catch {
      // ignore
    }
    state.ws = null;
  }

  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsUrl = `${proto}//${window.location.host}/ws?room=${encodeURIComponent(state.session.roomId)}&token=${encodeURIComponent(state.session.token)}`;
  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';
  state.ws = ws;

  ws.addEventListener('open', () => {
    if (state.ws !== ws) return;
    state.connected = true;
    state.reconnectAttempt = 0;
    clearInterval(state.pingTimer);
    state.pingTimer = setInterval(() => {
      sendJson({ type: 'ping' });
    }, 20_000);
    renderRoomState();
  });

  ws.addEventListener('message', (event) => {
    if (state.ws !== ws) return;
    if (event.data instanceof ArrayBuffer) {
      const level = audio.playFrame(event.data);
      updateMeter(level);
      return;
    }

    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'welcome':
        state.session.roomName = msg.roomName || state.session.roomName;
        if (msg.pin) state.session.pin = msg.pin;
        if (msg.maxTalkMs) state.session.maxTalkMs = msg.maxTalkMs;
        state.hostPeerId = msg.hostPeerId || null;
        state.maxMembers = msg.maxMembers || 20;
        state.members = Array.isArray(msg.members) ? msg.members : [];
        state.speaker = msg.speaker || null;
        renderRoomState();
        break;

      case 'members_update':
        state.members = Array.isArray(msg.members) ? msg.members : [];
        if (msg.hostPeerId) state.hostPeerId = msg.hostPeerId;
        if (msg.maxMembers) state.maxMembers = msg.maxMembers;
        renderRoomState();
        break;

      case 'ptt_granted':
        handlePttGranted(msg);
        break;

      case 'floor_acquired':
        state.speaker = {
          peerId: msg.speaker.peerId,
          nickname: msg.speaker.nickname,
          startedAt: msg.startedAt || Date.now(),
        };
        if (state.session && msg.speaker.peerId !== state.session.peerId) {
          audio.resetPlayback();
        }
        renderRoomState();
        break;

      case 'floor_released': {
        const wasSelf = state.session && msg.previousSpeaker?.peerId === state.session.peerId;
        const wasTx = state.txActive;
        state.speaker = null;
        if (wasSelf && (state.txActive || state.pttPending)) {
          stopLocalTransmit({ notifyServer: false, playBeep: wasTx });
          if (msg.reason === 'timeout') {
            showToast('已達單次 60 秒上限，自動結束發話');
          } else if (msg.reason === 'silence') {
            showToast('偵測不到音訊輸入，已自動釋放麥克風');
          }
        } else {
          if (!wasSelf) {
            audio.playRogerBeep();
            audio.resetPlayback();
          }
          updateMeter(0);
          renderRoomState();
        }
        break;
      }

      case 'floor_busy':
        state.pttPending = false;
        audio.playBusyBeep();
        vibrate([35, 35, 35]);
        flashBusy(`目前由 ${msg.speaker?.nickname || '其他成員'} 發話中`);
        break;

      case 'room_closed':
        exitToLobby('房主已解散此房間');
        break;

      case 'error':
        showToast(msg.message || '發生錯誤');
        break;

      default:
        break;
    }
  });

  ws.addEventListener('close', (event) => {
    if (state.ws !== ws) return;
    state.ws = null;
    state.connected = false;
    clearInterval(state.pingTimer);
    state.pingTimer = null;

    if (state.txActive || state.pttPending) {
      stopLocalTransmit({ notifyServer: false, playBeep: false });
    }
    state.speaker = null;

    if (state.intentionalLeave) return;

    if (event.code === 4001) {
      exitToLobby('連線驗證已失效，請重新加入房間');
      return;
    }
    if (event.code === 4003) {
      exitToLobby('此房間已關閉');
      return;
    }
    if (event.code === 4004) {
      exitToLobby('此房間人數已滿');
      return;
    }
    if (event.code === 4002) {
      return;
    }

    state.reconnectAttempt += 1;
    const delay = Math.min(8000, 600 * Math.pow(1.6, state.reconnectAttempt - 1));
    renderRoomState();
    clearTimeout(state.reconnectTimer);
    state.reconnectTimer = setTimeout(connectWebSocket, delay);
  });
}

function enterRoom(session) {
  state.session = session;
  state.intentionalLeave = false;
  state.reconnectAttempt = 0;
  state.pinRevealed = false;
  state.speaker = null;
  state.members = [];
  state.hostPeerId = session.isHost ? session.peerId : null;
  state.txActive = false;
  state.pttPending = false;

  els.lobbyView.classList.add('hidden');
  els.roomView.classList.remove('hidden');

  const url = new URL(window.location.href);
  url.searchParams.set('room', session.roomId);
  window.history.replaceState({}, '', url.toString());

  startMeterDecayLoop();
  requestWakeLock();
  renderRoomState();
  connectWebSocket();
}

function exitToLobby(toastMessage = '') {
  state.intentionalLeave = true;
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  clearInterval(state.pingTimer);
  state.pingTimer = null;
  stopLocalTransmit({ notifyServer: false, playBeep: false });
  stopMeterDecayLoop();
  releaseWakeLock();

  if (state.ws) {
    try {
      state.ws.close(1000, 'Exit');
    } catch {
      // ignore
    }
    state.ws = null;
  }

  audio.dispose();

  state.session = null;
  state.connected = false;
  state.members = [];
  state.speaker = null;
  state.hostPeerId = null;
  state.pointerDownId = null;
  state.spaceHeld = false;

  els.roomView.classList.add('hidden');
  els.lobbyView.classList.remove('hidden');
  els.createPin.value = generateRandomPin();

  const url = new URL(window.location.href);
  url.searchParams.delete('room');
  window.history.replaceState({}, '', url.toString());
  els.inviteBanner.classList.add('hidden');

  if (toastMessage) {
    showToast(toastMessage, 3200);
  }
}

// Lobby events
els.tabCreate.addEventListener('click', () => switchLobbyTab('create'));
els.tabJoin.addEventListener('click', () => switchLobbyTab('join'));

els.rerollPinBtn.addEventListener('click', () => {
  els.createPin.value = generateRandomPin();
  vibrate(15);
});

els.createPin.addEventListener('input', () => sanitizePinInput(els.createPin));
els.joinPin.addEventListener('input', () => sanitizePinInput(els.joinPin));
els.joinRoomId.addEventListener('input', () => {
  els.joinRoomId.value = els.joinRoomId.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
});

els.createForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  showLobbyError('');

  const pin = els.createPin.value.trim();
  if (!/^\d{6}$/.test(pin)) {
    showLobbyError('請輸入 6 位數字密碼');
    els.createPin.focus();
    return;
  }

  const nickname = els.createNickname.value.trim();
  const roomName = els.createRoomName.value.trim();
  saveNickname(nickname);

  els.createSubmitBtn.disabled = true;
  try {
    await audio.unlock().catch(() => {});
    const res = await fetch('/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomName, pin, nickname }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || '建立房間失敗');
    }
    enterRoom(data);
    showToast(`已建立房間 ${data.roomId}，可複製連結邀請朋友`);
  } catch (err) {
    showLobbyError(err.message || '建立房間失敗，請稍後再試');
  } finally {
    els.createSubmitBtn.disabled = false;
  }
});

els.joinForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  showLobbyError('');

  const roomId = els.joinRoomId.value.trim().toUpperCase();
  const pin = els.joinPin.value.trim();
  const nickname = els.joinNickname.value.trim();

  if (roomId.length !== 4) {
    showLobbyError('請輸入 4 碼房間編號');
    els.joinRoomId.focus();
    return;
  }
  if (!/^\d{6}$/.test(pin)) {
    showLobbyError('請輸入 6 位數字密碼');
    els.joinPin.focus();
    return;
  }
  saveNickname(nickname);

  els.joinSubmitBtn.disabled = true;
  try {
    await audio.unlock().catch(() => {});
    const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin, nickname }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || '加入房間失敗');
    }
    enterRoom(data);
    showToast(`已加入「${data.roomName}」`);
  } catch (err) {
    showLobbyError(err.message || '加入房間失敗，請稍後再試');
  } finally {
    els.joinSubmitBtn.disabled = false;
  }
});

// Room header & sharing
els.leaveRoomBtn.addEventListener('click', () => {
  sendJson({ type: 'leave' });
  exitToLobby('已離開房間');
});

els.closeRoomBtn.addEventListener('click', () => {
  if (!window.confirm('確定要解散此房間並結束所有成員的通話嗎？')) return;
  sendJson({ type: 'close_room' });
});

els.togglePinBtn.addEventListener('click', () => {
  state.pinRevealed = !state.pinRevealed;
  updatePinDisplay();
});

els.copyLinkBtn.addEventListener('click', async () => {
  if (!state.session) return;
  const link = getInviteUrl(state.session.roomId);
  const ok = await copyText(link);
  showToast(ok ? '已複製邀請連結（不含密碼）' : '複製失敗，請手動複製網址');
});

els.copyInviteBtn.addEventListener('click', async () => {
  if (!state.session) return;
  const link = getInviteUrl(state.session.roomId);
  const text = [
    `【線上對講機邀請】`,
    `房間：${state.session.roomName}`,
    `房號：${state.session.roomId}`,
    `密碼：${state.session.pin}`,
    `連結：${link}`,
  ].join('\n');
  const ok = await copyText(text);
  showToast(ok ? '已複製完整邀請資訊' : '複製失敗，請手動複製');
});

// PTT pointer & keyboard controls
els.pttBtn.addEventListener('contextmenu', (e) => e.preventDefault());

els.pttBtn.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 && event.pointerType === 'mouse') return;
  event.preventDefault();

  if (state.talkMode === 'toggle') {
    if (state.txActive || state.pttPending) {
      stopLocalTransmit({ notifyServer: true, playBeep: state.txActive });
    } else {
      beginPttRequest('toggle');
    }
    return;
  }

  state.pointerDownId = event.pointerId;
  try {
    els.pttBtn.setPointerCapture(event.pointerId);
  } catch {
    // ignore
  }
  beginPttRequest('pointer');
});

function handlePointerRelease(event) {
  if (state.talkMode !== 'hold') return;
  if (state.pointerDownId === null || (event && event.pointerId !== state.pointerDownId)) return;
  state.pointerDownId = null;
  stopLocalTransmit({ notifyServer: true, playBeep: state.txActive });
}

els.pttBtn.addEventListener('pointerup', handlePointerRelease);
els.pttBtn.addEventListener('pointercancel', handlePointerRelease);
els.pttBtn.addEventListener('lostpointercapture', handlePointerRelease);

window.addEventListener('blur', () => {
  if (state.talkMode === 'hold' && (state.pointerDownId !== null || state.spaceHeld)) {
    state.pointerDownId = null;
    state.spaceHeld = false;
    stopLocalTransmit({ notifyServer: true, playBeep: state.txActive });
  }
});

window.addEventListener('keydown', (event) => {
  if (!state.session || event.code !== 'Space' || event.repeat) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON') return;
  event.preventDefault();

  if (state.talkMode === 'toggle') {
    if (state.txActive || state.pttPending) {
      stopLocalTransmit({ notifyServer: true, playBeep: state.txActive });
    } else {
      beginPttRequest('toggle');
    }
    return;
  }

  state.spaceHeld = true;
  beginPttRequest('key');
});

window.addEventListener('keyup', (event) => {
  if (!state.session || event.code !== 'Space') return;
  if (state.talkMode === 'hold' && state.spaceHeld) {
    state.spaceHeld = false;
    stopLocalTransmit({ notifyServer: true, playBeep: state.txActive });
  }
});

// Mode switch & utility controls
els.modeHoldBtn.addEventListener('click', () => {
  if (state.talkMode === 'hold') return;
  if (state.txActive || state.pttPending) {
    stopLocalTransmit({ notifyServer: true, playBeep: state.txActive });
  }
  state.talkMode = 'hold';
  renderRoomState();
});

els.modeToggleBtn.addEventListener('click', () => {
  if (state.talkMode === 'toggle') return;
  if (state.txActive || state.pttPending) {
    stopLocalTransmit({ notifyServer: true, playBeep: state.txActive });
  }
  state.talkMode = 'toggle';
  state.pointerDownId = null;
  state.spaceHeld = false;
  renderRoomState();
});

els.beepsToggleBtn.addEventListener('click', () => {
  state.beepsEnabled = !state.beepsEnabled;
  audio.setBeepsEnabled(state.beepsEnabled);
  renderRoomState();
});

els.filterToggleBtn.addEventListener('click', () => {
  state.radioFilterEnabled = !state.radioFilterEnabled;
  audio.setRadioFilterEnabled(state.radioFilterEnabled);
  showToast(state.radioFilterEnabled ? '已開啟復古對講機濾波' : '已切換為清晰語音');
  renderRoomState();
});

els.muteToggleBtn.addEventListener('click', () => {
  state.muted = !state.muted;
  audio.setMuted(state.muted);
  renderRoomState();
});

els.micStatusBtn.addEventListener('click', async () => {
  if (audio.hasMicPermission()) {
    showToast('麥克風已就緒');
    return;
  }
  try {
    await audio.ensureMicrophone();
    updateMicStatus();
    showToast('麥克風已就緒，可以開始發話！');
  } catch (err) {
    showToast(err.name === 'NotAllowedError' ? '請允許瀏覽器使用麥克風權限' : (err.message || '無法啟動麥克風'));
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.session) {
    requestWakeLock();
    if (!state.connected && !state.intentionalLeave && !state.ws) {
      connectWebSocket();
    }
  }
});

// Initialize lobby defaults & invite detection
(async function init() {
  const savedNick = loadNickname();
  els.createNickname.value = savedNick;
  els.joinNickname.value = savedNick;
  els.createPin.value = generateRandomPin();

  const params = new URLSearchParams(window.location.search);
  const invitedRoom = (params.get('room') || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  if (invitedRoom.length === 4) {
    switchLobbyTab('join');
    els.joinRoomId.value = invitedRoom;
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(invitedRoom)}/meta`);
      if (res.ok) {
        const meta = await res.json();
        els.inviteBannerTitle.textContent = `邀請加入：${meta.roomName}（${meta.roomId}）`;
        els.inviteBannerSub.textContent = `目前在線 ${meta.memberCount} / ${meta.maxMembers} 人，請輸入 6 位數密碼`;
        els.inviteBanner.classList.remove('hidden');
        els.joinPin.focus();
      } else {
        showLobbyError('邀請連結中的房間目前不存在，可能已關閉或逾時回收');
      }
    } catch {
      // Ignore transient network errors during meta check
    }
  }
})();
