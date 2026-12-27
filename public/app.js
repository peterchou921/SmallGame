import {
  NOISE_GATE_OPTIONS,
  ROGER_TONE_OPTIONS,
  START_TONE_OPTIONS,
  WalkieAudioEngine,
} from './audio-engine.js';
import {
  RoomMapView,
  calcBearingLabel,
  calcDistanceMeters,
  formatDistance,
  formatSpeedKmh,
} from './map-view.js';

const STORAGE_KEYS = {
  nickname: 'walkie_talkie_nickname',
  startTone: 'walkie_talkie_start_tone',
  rogerTone: 'walkie_talkie_roger_tone',
  keepAwake: 'walkie_talkie_keep_awake',
  talkMode: 'walkie_talkie_talk_mode',
  beeps: 'walkie_talkie_beeps',
  radioFilter: 'walkie_talkie_radio_filter',
  receiveVolume: 'walkie_talkie_volume',
  noiseGate: 'walkie_talkie_noise_gate',
  autoReleaseMic: 'walkie_talkie_auto_release_mic',
  hostPriority: 'walkie_talkie_host_priority',
  mapTheme: 'walkie_talkie_map_theme',
  activeSession: 'walkie_talkie_active_session',
};

const DEFAULT_START_TONE = 'classic_chirp';
const DEFAULT_ROGER_TONE = 'motorola_mdc';
const LOCATION_INTERVAL_MS = 10_000;
const PING_INTERVAL_MS = 10_000;
const BAR_COUNT = 16;

const state = {
  session: null, // { roomId, roomName, pin, peerId, nickname, isHost, token, maxTalkMs }
  ws: null,
  connected: false,
  intentionalLeave: false,
  reconnectAttempt: 0,
  reconnectTimer: null,
  pingTimer: null,
  lastPingMs: null,

  members: [],
  hostPeerId: null,
  maxMembers: 20,
  roomLocked: false,
  waypoint: null, // { lat, lng, label, setBy, updatedAt }
  speaker: null, // { peerId, nickname, startedAt?, startTone? }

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
  micBadgeTimerId: null,

  settingsOpen: false,
  pinRevealed: false,
  beepsEnabled: true,
  radioFilterEnabled: false,
  muted: false,
  startTone: DEFAULT_START_TONE,
  rogerTone: DEFAULT_ROGER_TONE,
  receiveVolume: 1.0,
  noiseGateLevel: 0,
  autoReleaseMic: false,
  hostPriority: false,
  mapTheme: 'standard',

  sharingLocation: false,
  locationTimerId: null,
  locationInFlight: false,
  lastSentLocation: null,
  mapOpen: false,
  pickingWaypoint: false,
  locations: new Map(), // peerId -> { peerId, nickname, isHost, lat, lng, accuracy, speed, heading, updatedAt, stale? }

  quickTickerTimerId: null,
  replaying: false,

  keepScreenAwake: true,
  wakeLockSupported: 'wakeLock' in navigator,
  wakeLock: null,
  meterLevel: 0,
  meterDecayId: null,
  toastTimerId: null,
};

const audio = new WalkieAudioEngine();

const els = {
  lobbyView: document.getElementById('lobbyView'),
  roomView: document.getElementById('roomView'),
  settingsView: document.getElementById('settingsView'),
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
  settingsConnDot: document.getElementById('settingsConnDot'),
  settingsConnText: document.getElementById('settingsConnText'),
  pingBadge: document.getElementById('pingBadge'),
  pingMsText: document.getElementById('pingMsText'),
  awakeBadge: document.getElementById('awakeBadge'),
  mutedBadge: document.getElementById('mutedBadge'),
  lockedBadge: document.getElementById('lockedBadge'),
  roomIdBadge: document.getElementById('roomIdBadge'),
  roomNameDisplay: document.getElementById('roomNameDisplay'),
  openSettingsBtn: document.getElementById('openSettingsBtn'),
  closeSettingsBtn: document.getElementById('closeSettingsBtn'),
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
  quickStatusTicker: document.getElementById('quickStatusTicker'),
  meterBars: document.getElementById('meterBars'),
  replayClipBtn: document.getElementById('replayClipBtn'),

  pttBtn: document.getElementById('pttBtn'),
  pttLabel: document.getElementById('pttLabel'),
  pttHint: document.getElementById('pttHint'),
  talkModeBadge: document.getElementById('talkModeBadge'),
  quickChips: Array.from(document.querySelectorAll('.quick-chip')),

  modeHoldBtn: document.getElementById('modeHoldBtn'),
  modeToggleBtn: document.getElementById('modeToggleBtn'),
  volumeSlider: document.getElementById('volumeSlider'),
  volumeValueText: document.getElementById('volumeValueText'),
  muteToggleInput: document.getElementById('muteToggleInput'),
  noiseGateSelect: document.getElementById('noiseGateSelect'),
  autoReleaseMicToggle: document.getElementById('autoReleaseMicToggle'),
  micStatusBtn: document.getElementById('micStatusBtn'),
  micStatusText: document.getElementById('micStatusText'),

  beepsToggleInput: document.getElementById('beepsToggleInput'),
  startToneSelect: document.getElementById('startToneSelect'),
  previewStartToneBtn: document.getElementById('previewStartToneBtn'),
  rogerToneSelect: document.getElementById('rogerToneSelect'),
  previewToneBtn: document.getElementById('previewToneBtn'),
  filterToggleInput: document.getElementById('filterToggleInput'),

  keepAwakeToggle: document.getElementById('keepAwakeToggle'),
  wakeLockStatusText: document.getElementById('wakeLockStatusText'),

  hostControlsGroup: document.getElementById('hostControlsGroup'),
  lockRoomToggle: document.getElementById('lockRoomToggle'),
  hostPriorityToggle: document.getElementById('hostPriorityToggle'),
  closeRoomBtn: document.getElementById('closeRoomBtn'),

  shareLocationToggle: document.getElementById('shareLocationToggle'),
  locationStatusText: document.getElementById('locationStatusText'),
  toggleMapBtn: document.getElementById('toggleMapBtn'),
  mapSharingBadge: document.getElementById('mapSharingBadge'),
  waypointBanner: document.getElementById('waypointBanner'),
  waypointTitle: document.getElementById('waypointTitle'),
  waypointSub: document.getElementById('waypointSub'),
  focusWaypointBtn: document.getElementById('focusWaypointBtn'),
  navWaypointLink: document.getElementById('navWaypointLink'),

  mapPanel: document.getElementById('mapPanel'),
  mapErrorBanner: document.getElementById('mapErrorBanner'),
  mapPickHint: document.getElementById('mapPickHint'),
  mapToolbarText: document.getElementById('mapToolbarText'),
  mapThemeBtn: document.getElementById('mapThemeBtn'),
  refreshLocationBtn: document.getElementById('refreshLocationBtn'),
  fitMapBtn: document.getElementById('fitMapBtn'),
  hostWaypointToolbar: document.getElementById('hostWaypointToolbar'),
  setWaypointBtn: document.getElementById('setWaypointBtn'),
  clearWaypointBtn: document.getElementById('clearWaypointBtn'),
  leafletMapContainer: document.getElementById('leafletMapContainer'),

  memberCountBadge: document.getElementById('memberCountBadge'),
  membersList: document.getElementById('membersList'),
  toast: document.getElementById('toast'),
};

const mapView = new RoomMapView({
  containerEl: els.leafletMapContainer,
  errorEl: els.mapErrorBanner,
  onMapPickWaypoint: ({ lat, lng }) => {
    state.pickingWaypoint = false;
    els.mapPickHint.classList.add('hidden');
    els.setWaypointBtn.textContent = '🚩 設定集合點';
    const rawLabel = window.prompt('輸入集合點名稱（例如：休息站、營地入口）', '集合點');
    if (rawLabel === null) return;
    const label = rawLabel.trim() || '集合點';
    sendJson({ type: 'set_waypoint', lat, lng, label });
    showToast(`已設定集合點「${label}」`);
  },
});

const barElements = [];
for (let i = 0; i < BAR_COUNT; i += 1) {
  const bar = document.createElement('div');
  bar.className = 'meter-bar';
  els.meterBars.appendChild(bar);
  barElements.push(bar);
}

// Local & session storage helpers
function savePref(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // ignore storage errors
  }
}

function loadPref(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw !== null ? raw : fallback;
  } catch {
    return fallback;
  }
}

function saveBoolPref(key, value) {
  savePref(key, value ? '1' : '0');
}

function loadBoolPref(key, fallback) {
  const raw = loadPref(key, null);
  if (raw === '1') return true;
  if (raw === '0') return false;
  return fallback;
}

function saveActiveSession(session) {
  if (!session) return;
  try {
    // Never store PIN in sessionStorage; token is sufficient to resume on refresh
    const safeSession = {
      roomId: session.roomId,
      roomName: session.roomName,
      peerId: session.peerId,
      nickname: session.nickname,
      isHost: Boolean(session.isHost),
      token: session.token,
      maxTalkMs: session.maxTalkMs || 60_000,
    };
    sessionStorage.setItem(STORAGE_KEYS.activeSession, JSON.stringify(safeSession));
  } catch {
    // ignore
  }
}

function loadActiveSession() {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEYS.activeSession);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.roomId && parsed.token && parsed.peerId) {
      return { ...parsed, pin: '' };
    }
  } catch {
    // ignore
  }
  return null;
}

function clearActiveSession() {
  try {
    sessionStorage.removeItem(STORAGE_KEYS.activeSession);
  } catch {
    // ignore
  }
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

function formatClock(ts) {
  try {
    return new Date(ts).toLocaleTimeString('zh-TW', {
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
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

// Wake Lock management
function updateWakeLockStatus(note = '') {
  const active = Boolean(state.keepScreenAwake && state.wakeLock);
  els.awakeBadge.classList.toggle('hidden', !active);
  els.keepAwakeToggle.checked = state.keepScreenAwake;
  els.keepAwakeToggle.setAttribute('aria-checked', String(state.keepScreenAwake));
  els.keepAwakeToggle.disabled = !state.wakeLockSupported;
  const label = els.keepAwakeToggle.closest('.switch-label');
  if (label) label.classList.toggle('is-disabled', !state.wakeLockSupported);

  if (!state.wakeLockSupported) {
    els.wakeLockStatusText.textContent = '此瀏覽器不支援螢幕常亮';
    return;
  }
  if (note) {
    els.wakeLockStatusText.textContent = note;
    return;
  }
  if (!state.keepScreenAwake) {
    els.wakeLockStatusText.textContent = '已關閉 · 依系統設定休眠';
  } else if (state.wakeLock) {
    els.wakeLockStatusText.textContent = '已啟用 · 畫面將保持常亮';
  } else {
    els.wakeLockStatusText.textContent = '已開啟 · 返回對講畫面時自動啟用';
  }
}

async function requestWakeLock() {
  if (!state.wakeLockSupported) {
    updateWakeLockStatus();
    return false;
  }
  if (!state.session || !state.keepScreenAwake || document.visibilityState !== 'visible') {
    updateWakeLockStatus();
    return false;
  }
  if (state.wakeLock) {
    updateWakeLockStatus();
    return true;
  }
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (!state.keepScreenAwake || !state.session) {
      lock.release().catch(() => {});
      updateWakeLockStatus();
      return false;
    }
    state.wakeLock = lock;
    lock.addEventListener('release', () => {
      if (state.wakeLock === lock) {
        state.wakeLock = null;
        updateWakeLockStatus();
      }
    });
    updateWakeLockStatus();
    return true;
  } catch {
    updateWakeLockStatus('瀏覽器暫時拒絕常亮（可能處於省電模式）');
    return false;
  }
}

function releaseWakeLock() {
  if (state.wakeLock) {
    const lock = state.wakeLock;
    state.wakeLock = null;
    lock.release().catch(() => {});
  }
  updateWakeLockStatus();
}

async function setKeepScreenAwake(enabled) {
  state.keepScreenAwake = Boolean(enabled);
  saveBoolPref(STORAGE_KEYS.keepAwake, state.keepScreenAwake);
  if (state.keepScreenAwake) {
    const ok = await requestWakeLock();
    showToast(ok ? '已開啟保持螢幕常亮' : '已記住常亮設定');
  } else {
    releaseWakeLock();
    showToast('已關閉螢幕常亮，將依系統設定休眠');
  }
}

// Settings navigation
function openSettings() {
  if (!state.session) return;
  if (state.txActive || state.pttPending) {
    stopLocalTransmit({ notifyServer: true, playBeep: false });
  }
  state.pointerDownId = null;
  state.spaceHeld = false;
  state.settingsOpen = true;
  els.roomView.classList.add('hidden');
  els.settingsView.classList.remove('hidden');
  renderRoomState();
}

function closeSettings() {
  state.settingsOpen = false;
  els.settingsView.classList.add('hidden');
  if (state.session) {
    els.roomView.classList.remove('hidden');
    renderRoomState();
    if (state.mapOpen) {
      mapView.invalidateSize();
    }
  }
}

// Audio visualizer & replay controls
function updateMeter(level) {
  state.meterLevel = Math.max(0, Math.min(255, level));
  renderMeterBars();
}

function renderMeterBars() {
  const normalized = state.meterLevel / 255;
  const activeCount = Math.round(normalized * BAR_COUNT);
  const active = state.txActive || isRemoteSpeaking() || state.replaying;
  for (let i = 0; i < BAR_COUNT; i += 1) {
    const bar = barElements[i];
    const lit = i < activeCount && active;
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

function updateReplayButton() {
  const info = audio.getLastClipInfo();
  if (!info) {
    els.replayClipBtn.classList.add('hidden');
    els.replayClipBtn.classList.remove('is-playing');
    return;
  }
  els.replayClipBtn.classList.remove('hidden');
  els.replayClipBtn.classList.toggle('is-playing', state.replaying);
  els.replayClipBtn.textContent = state.replaying
    ? '■ 停止重聽'
    : `↺ 重聽上一句（${info.speakerName} · ${info.durationSec}s）`;
}

function updatePingUi() {
  if (!state.connected || state.lastPingMs === null) {
    els.pingBadge.classList.add('hidden');
    return;
  }
  const ms = state.lastPingMs;
  els.pingBadge.classList.remove('hidden', 'good', 'fair', 'poor');
  if (ms < 100) {
    els.pingBadge.classList.add('good');
  } else if (ms < 280) {
    els.pingBadge.classList.add('fair');
  } else {
    els.pingBadge.classList.add('poor');
  }
  els.pingMsText.textContent = `${ms}ms`;
}

function showQuickStatusTicker(nickname, text) {
  els.quickStatusTicker.textContent = `${nickname}：${text}`;
  els.quickStatusTicker.classList.remove('hidden');
  clearTimeout(state.quickTickerTimerId);
  state.quickTickerTimerId = setTimeout(() => {
    els.quickStatusTicker.classList.add('hidden');
  }, 4500);
}

function isRemoteSpeaking() {
  return Boolean(state.speaker && state.session && state.speaker.peerId !== state.session.peerId);
}

function getSelfLocation() {
  if (!state.session) return null;
  return state.locations.get(state.session.peerId) || state.lastSentLocation || null;
}

function updatePinDisplay() {
  if (!state.session) return;
  const pin = state.session.pin || '';
  els.roomPinText.textContent = state.pinRevealed ? (pin || '------') : '••••••';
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

// Map & location helpers
function showMapError(message) {
  mapView.showError(message);
  if (message) {
    els.mapPanel.classList.remove('hidden');
  }
}

function updateWaypointBanner() {
  const wp = state.waypoint;
  const isHost = Boolean(state.session && state.hostPeerId === state.session.peerId);
  els.clearWaypointBtn.classList.toggle('hidden', !(isHost && wp));

  if (!wp) {
    els.waypointBanner.classList.add('hidden');
    return;
  }
  els.waypointBanner.classList.remove('hidden');
  els.waypointTitle.textContent = `🚩 ${wp.label || '集合點'}`;

  const selfLoc = getSelfLocation();
  if (selfLoc && Number.isFinite(selfLoc.lat) && Number.isFinite(selfLoc.lng)) {
    const dist = calcDistanceMeters(selfLoc.lat, selfLoc.lng, wp.lat, wp.lng);
    const bearing = calcBearingLabel(selfLoc.lat, selfLoc.lng, wp.lat, wp.lng);
    els.waypointSub.textContent = `距離你 ${formatDistance(dist)}（往${bearing}） · ${wp.setBy || '房主'}設定`;
  } else {
    els.waypointSub.textContent = `由 ${wp.setBy || '房主'}設定`;
  }
  els.navWaypointLink.href = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${wp.lat},${wp.lng}`)}`;
}

function updateLocationSummary() {
  let liveCount = 0;
  let staleCount = 0;
  for (const loc of state.locations.values()) {
    if (loc.stale) staleCount += 1;
    else liveCount += 1;
  }
  const totalCount = liveCount + staleCount;

  els.mapSharingBadge.textContent = String(totalCount);
  els.mapSharingBadge.classList.toggle('hidden', totalCount === 0);

  const toggleTextSpan = els.toggleMapBtn.querySelector('span');
  if (toggleTextSpan) {
    toggleTextSpan.textContent = state.mapOpen ? '🗺 收合地圖' : '🗺 開啟地圖';
  }

  if (totalCount === 0) {
    els.mapToolbarText.textContent = '尚無成員分享位置';
  } else if (staleCount > 0) {
    els.mapToolbarText.textContent = `${liveCount} 人即時 · ${staleCount} 人離線暫存`;
  } else {
    els.mapToolbarText.textContent = `目前有 ${liveCount} 位成員分享位置`;
  }

  els.mapThemeBtn.textContent = state.mapTheme === 'dark' ? '☀️ 標準' : '🌙 深色';
  els.refreshLocationBtn.classList.toggle('hidden', !state.sharingLocation);
  els.shareLocationToggle.checked = state.sharingLocation;
  els.shareLocationToggle.setAttribute('aria-checked', String(state.sharingLocation));

  const isHost = Boolean(state.session && state.hostPeerId === state.session.peerId);
  els.hostWaypointToolbar.classList.toggle('hidden', !isHost);
  updateWaypointBanner();
}

function syncAllLocationsToMap() {
  if (!mapView.initialized) return;
  const selfId = state.session?.peerId || null;
  const speakerId = state.speaker?.peerId || null;
  const selfLoc = getSelfLocation();
  for (const loc of state.locations.values()) {
    mapView.upsertLocation(loc, {
      isSelf: loc.peerId === selfId,
      isSpeaking: loc.peerId === speakerId,
      selfLoc,
    });
  }
  mapView.setSpeaker(speakerId);
  mapView.setWaypoint(state.waypoint, { selfLoc });
}

function openMapPanel({ fit = false } = {}) {
  state.mapOpen = true;
  els.mapPanel.classList.remove('hidden');
  updateLocationSummary();
  const ok = mapView.ensureInitialized();
  if (ok) {
    mapView.setTheme(state.mapTheme);
    syncAllLocationsToMap();
    if (fit && (state.locations.size > 0 || state.waypoint)) {
      mapView.fitAll();
    }
  }
  return ok;
}

function closeMapPanel() {
  state.mapOpen = false;
  state.pickingWaypoint = false;
  els.mapPickHint.classList.add('hidden');
  els.setWaypointBtn.textContent = '🚩 設定集合點';
  mapView.setPickWaypointMode(false);
  els.mapPanel.classList.add('hidden');
  updateLocationSummary();
}

function focusMemberOnMap(peerId) {
  if (!state.locations.has(peerId)) {
    showToast('此成員目前未分享位置');
    return;
  }
  const ok = openMapPanel();
  if (ok) {
    mapView.focusPeer(peerId);
  }
}

function describeGeoError(err) {
  if (!err) return '無法取得目前位置，請確認裝置定位已開啟。';
  if (err.code === 1) return '定位權限被拒絕，請在瀏覽器設定中允許位置權限。';
  if (err.code === 2) return '暫時無法偵測到 GPS 或網路位置資訊。';
  if (err.code === 3) return '取得位置逾時，請移動到訊號較佳的位置後重試。';
  return '無法取得目前位置，請稍後再試。';
}

function sendCurrentLocationPayload(loc) {
  if (!state.connected) return;
  sendJson({
    type: 'location_update',
    lat: loc.lat,
    lng: loc.lng,
    accuracy: loc.accuracy,
    speed: loc.speed,
    heading: loc.heading,
  });
}

function fetchAndSendLocation({ isInitial = false } = {}) {
  if (state.locationInFlight || !navigator.geolocation) {
    return Promise.resolve(false);
  }
  state.locationInFlight = true;
  if (isInitial) {
    els.locationStatusText.textContent = '正在取得定位中…';
  }

  return new Promise((resolve) => {
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        state.locationInFlight = false;
        if (!state.sharingLocation && !isInitial) {
          resolve(false);
          return;
        }
        const loc = {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: Number.isFinite(pos.coords.accuracy) ? Math.round(pos.coords.accuracy * 10) / 10 : null,
          speed: Number.isFinite(pos.coords.speed) && pos.coords.speed >= 0 ? Math.round(pos.coords.speed * 10) / 10 : null,
          heading: Number.isFinite(pos.coords.heading) && pos.coords.heading >= 0 && pos.coords.heading <= 360 ? Math.round(pos.coords.heading) : null,
          updatedAt: Date.now(),
          stale: false,
        };
        state.lastSentLocation = loc;
        state.sharingLocation = true;
        mapView.showError('');

        const accText = Number.isFinite(loc.accuracy) ? ` · ±${Math.round(loc.accuracy)}m` : '';
        const speedText = formatSpeedKmh(loc.speed);
        const speedSuffix = speedText ? ` · ${speedText}` : '';
        els.locationStatusText.textContent = `分享中 · ${formatClock(loc.updatedAt)} 更新${accText}${speedSuffix}`;
        sendCurrentLocationPayload(loc);

        if (state.session) {
          const selfLoc = {
            peerId: state.session.peerId,
            nickname: state.session.nickname,
            isHost: state.hostPeerId === state.session.peerId,
            ...loc,
          };
          state.locations.set(selfLoc.peerId, selfLoc);
          if (mapView.initialized) {
            syncAllLocationsToMap();
          }
        }
        updateLocationSummary();
        renderMembers();

        if (isInitial) {
          openMapPanel({ fit: state.locations.size === 1 && !state.waypoint });
          showToast('已開啟位置分享，每 10 秒自動更新');
        }
        resolve(true);
      },
      (err) => {
        state.locationInFlight = false;
        const msg = describeGeoError(err);
        if (isInitial) {
          stopLocationSharing({ notifyServer: false, silent: true });
          els.locationStatusText.textContent = '未開啟 · 每 10 秒更新，僅房間成員可見';
          showMapError(msg);
          showToast(msg, 3200);
        } else {
          els.locationStatusText.textContent = '定位更新失敗，將於下個週期重試';
        }
        resolve(false);
      },
      {
        enableHighAccuracy: true,
        timeout: 10_000,
        maximumAge: 5_000,
      },
    );
  });
}

async function startLocationSharing() {
  if (!state.session) return;
  if (!navigator.geolocation) {
    const msg = '此瀏覽器不支援定位功能。';
    els.shareLocationToggle.checked = false;
    els.shareLocationToggle.setAttribute('aria-checked', 'false');
    showMapError(msg);
    showToast(msg, 3000);
    return;
  }

  state.sharingLocation = true;
  updateLocationSummary();
  const ok = await fetchAndSendLocation({ isInitial: true });
  if (!ok || !state.sharingLocation) return;

  clearInterval(state.locationTimerId);
  state.locationTimerId = setInterval(() => {
    if (state.sharingLocation && state.session) {
      fetchAndSendLocation({ isInitial: false });
    }
  }, LOCATION_INTERVAL_MS);
}

function stopLocationSharing({ notifyServer = true, silent = false } = {}) {
  const wasSharing = state.sharingLocation || Boolean(state.lastSentLocation);
  state.sharingLocation = false;
  state.locationInFlight = false;
  state.lastSentLocation = null;
  clearInterval(state.locationTimerId);
  state.locationTimerId = null;

  if (state.session) {
    state.locations.delete(state.session.peerId);
    mapView.removeLocation(state.session.peerId);
  }
  if (notifyServer && wasSharing) {
    sendJson({ type: 'location_clear' });
  }
  els.locationStatusText.textContent = wasSharing
    ? '已關閉位置分享'
    : '未開啟 · 每 10 秒更新，僅房間成員可見';
  updateLocationSummary();
  renderMembers();
  if (!silent && wasSharing) {
    showToast('已停止分享位置');
  }
}

function renderMembers() {
  els.memberCountBadge.textContent = `${state.members.length} / ${state.maxMembers}`;
  els.membersList.replaceChildren();
  const amHost = Boolean(state.session && state.hostPeerId === state.session.peerId);
  const selfLoc = getSelfLocation();

  for (const member of state.members) {
    const isSelf = state.session && member.peerId === state.session.peerId;
    const isSpeaker = state.speaker && state.speaker.peerId === member.peerId;
    const loc = state.locations.get(member.peerId) || null;
    const hasLocation = Boolean(member.sharingLocation || loc);

    const li = document.createElement('li');
    li.className = 'member-item member-item-wrap';
    if (isSpeaker) {
      li.classList.add('speaking');
      if (isSelf) li.classList.add('self');
    }

    const topRow = document.createElement('div');
    topRow.className = 'member-main-row';

    const left = document.createElement('div');
    left.className = 'member-left';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'member-name';
    nameSpan.textContent = isSelf ? `${member.nickname}（我）` : member.nickname;
    left.appendChild(nameSpan);

    const tags = document.createElement('div');
    tags.className = 'member-tags';

    if (hasLocation) {
      const locBtn = document.createElement('button');
      locBtn.type = 'button';
      locBtn.className = loc?.stale ? 'loc-pill-btn stale' : 'loc-pill-btn';
      const parts = [];
      if (loc?.stale) {
        parts.push('最後位置');
      } else if (!isSelf && selfLoc && loc && Number.isFinite(loc.lat) && Number.isFinite(loc.lng)) {
        parts.push(formatDistance(calcDistanceMeters(selfLoc.lat, selfLoc.lng, loc.lat, loc.lng)));
      } else {
        parts.push('位置');
      }
      const spd = loc && !loc.stale ? formatSpeedKmh(loc.speed) : '';
      if (spd) parts.push(spd);
      locBtn.textContent = `📍 ${parts.join(' · ')}`;
      locBtn.addEventListener('click', () => focusMemberOnMap(member.peerId));
      tags.appendChild(locBtn);
    }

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

    topRow.append(left, tags);
    li.appendChild(topRow);

    if (amHost && !isSelf) {
      const hostRow = document.createElement('div');
      hostRow.className = 'member-host-actions';

      const transferBtn = document.createElement('button');
      transferBtn.type = 'button';
      transferBtn.className = 'member-host-btn';
      transferBtn.textContent = '移交房主';
      transferBtn.addEventListener('click', () => {
        if (!window.confirm(`確定要將房主權限移交給「${member.nickname}」嗎？`)) return;
        sendJson({ type: 'transfer_host', targetPeerId: member.peerId });
      });

      const kickBtn = document.createElement('button');
      kickBtn.type = 'button';
      kickBtn.className = 'member-host-btn danger';
      kickBtn.textContent = '移出';
      kickBtn.addEventListener('click', () => {
        if (!window.confirm(`確定要將「${member.nickname}」移出房間嗎？`)) return;
        sendJson({ type: 'kick_peer', targetPeerId: member.peerId });
      });

      hostRow.append(transferBtn, kickBtn);
      li.appendChild(hostRow);
    }

    els.membersList.appendChild(li);
  }
}

function renderRoomState() {
  if (!state.session) return;

  els.roomNameDisplay.textContent = state.session.roomName;
  els.roomIdBadge.textContent = state.session.roomId;

  const isHost = state.hostPeerId === state.session.peerId;
  els.hostControlsGroup.classList.toggle('hidden', !isHost);
  els.hostWaypointToolbar.classList.toggle('hidden', !isHost);

  const connLabel = state.connected ? '已連線' : '重連中…';
  const isOffline = !state.connected && state.reconnectAttempt > 0;
  els.connDot.classList.toggle('online', state.connected);
  els.connDot.classList.toggle('offline', isOffline);
  els.connText.textContent = connLabel;
  els.settingsConnDot.classList.toggle('online', state.connected);
  els.settingsConnDot.classList.toggle('offline', isOffline);
  els.settingsConnText.textContent = connLabel;

  els.mutedBadge.classList.toggle('hidden', !state.muted);
  els.lockedBadge.classList.toggle('hidden', !state.roomLocked);
  els.lockRoomToggle.checked = state.roomLocked;
  els.lockRoomToggle.setAttribute('aria-checked', String(state.roomLocked));
  els.hostPriorityToggle.checked = state.hostPriority;
  els.hostPriorityToggle.setAttribute('aria-checked', String(state.hostPriority));

  updatePingUi();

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
    els.lcdStatusSub.textContent = state.muted
      ? '目前已開啟收聽靜音'
      : (isHost && state.hostPriority ? '已開啟房主插話優先權，按下可直接插話' : '請等待對方講完再按下發話');
    els.pttLabel.textContent = isHost && state.hostPriority ? '優先插話' : '頻道使用中';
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

  els.talkModeBadge.textContent = state.talkMode === 'hold'
    ? '目前模式：按住說話 (PTT)'
    : '目前模式：點擊鎖定開麥';

  els.modeHoldBtn.classList.toggle('active', state.talkMode === 'hold');
  els.modeToggleBtn.classList.toggle('active', state.talkMode === 'toggle');

  const volPct = Math.round(state.receiveVolume * 100);
  els.volumeSlider.value = String(volPct);
  els.volumeValueText.textContent = `${volPct}%`;

  els.beepsToggleInput.checked = state.beepsEnabled;
  els.beepsToggleInput.setAttribute('aria-checked', String(state.beepsEnabled));
  els.filterToggleInput.checked = state.radioFilterEnabled;
  els.filterToggleInput.setAttribute('aria-checked', String(state.radioFilterEnabled));
  els.muteToggleInput.checked = state.muted;
  els.muteToggleInput.setAttribute('aria-checked', String(state.muted));
  els.autoReleaseMicToggle.checked = state.autoReleaseMic;
  els.autoReleaseMicToggle.setAttribute('aria-checked', String(state.autoReleaseMic));

  updateWakeLockStatus();
  updatePinDisplay();
  updateMicStatus();
  updateReplayButton();
  updateLocationSummary();
  renderMembers();
  syncTxTimerInterval();
  renderMeterBars();
}

function sendJson(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function sendPing() {
  sendJson({ type: 'ping', clientTs: Date.now() });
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
  if (state.autoReleaseMic) {
    clearTimeout(state.micBadgeTimerId);
    state.micBadgeTimerId = setTimeout(updateMicStatus, 3250);
  }
  if (notifyServer && (wasActive || wasPending)) {
    sendJson({ type: 'ptt_end', rogerTone: state.rogerTone });
  } else if (playBeep && wasActive) {
    audio.playRogerBeep(state.rogerTone);
  }
  renderRoomState();
}

async function beginPttRequest(triggerType) {
  if (!state.session || !state.connected) {
    showToast('連線尚未就緒，請稍候');
    return;
  }
  if (state.txActive || state.pttPending) return;

  const isHost = state.hostPeerId === state.session.peerId;
  const allowPriority = Boolean(isHost && state.hostPriority);

  if (isRemoteSpeaking() && !allowPriority) {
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

  if (state.replaying) {
    audio.stopReplay();
    state.replaying = false;
    updateReplayButton();
  }

  if (!audio.hasMicPermission()) {
    try {
      await audio.ensureMicrophone();
      updateMicStatus();
    } catch (err) {
      showToast(err.name === 'NotAllowedError' ? '請允許瀏覽器使用麥克風權限' : (err.message || '無法啟動麥克風'));
      return;
    }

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
  sendJson({
    type: 'ptt_start',
    startTone: state.startTone,
    rogerTone: state.rogerTone,
    priority: allowPriority,
  });
}

function handlePttGranted(msg) {
  if (state.talkMode === 'hold' && state.pointerDownId === null && !state.spaceHeld) {
    state.pttPending = false;
    sendJson({ type: 'ptt_end', rogerTone: state.rogerTone });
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
      startTone: msg.startTone || state.startTone,
    };
    mapView.setSpeaker(state.session.peerId);
  }
  audio.playPttStartBeep(msg.startTone || state.startTone);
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
    sendPing();
    state.pingTimer = setInterval(sendPing, PING_INTERVAL_MS);
    if (state.sharingLocation) {
      if (state.lastSentLocation) {
        sendCurrentLocationPayload(state.lastSentLocation);
      } else {
        fetchAndSendLocation({ isInitial: false });
      }
    }
    renderRoomState();
  });

  ws.addEventListener('message', (event) => {
    if (state.ws !== ws) return;
    if (event.data instanceof ArrayBuffer) {
      if (state.replaying) {
        audio.stopReplay();
        state.replaying = false;
        updateReplayButton();
      }
      audio.appendClipFrame(event.data);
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
        if (msg.self) {
          state.session.nickname = msg.self.nickname || state.session.nickname;
          state.session.isHost = Boolean(msg.self.isHost);
        }
        state.hostPeerId = msg.hostPeerId || null;
        state.roomLocked = Boolean(msg.locked);
        state.waypoint = msg.waypoint || null;
        state.maxMembers = msg.maxMembers || 20;
        state.members = Array.isArray(msg.members) ? msg.members : [];
        state.speaker = msg.speaker || null;
        state.locations.clear();
        if (Array.isArray(msg.locations)) {
          for (const loc of msg.locations) {
            if (loc && loc.peerId) {
              state.locations.set(loc.peerId, loc);
            }
          }
        }
        saveActiveSession(state.session);
        if (mapView.initialized) {
          mapView.clearAll();
          syncAllLocationsToMap();
        }
        renderRoomState();
        break;

      case 'pong':
        if (typeof msg.clientTs === 'number' && Number.isFinite(msg.clientTs)) {
          state.lastPingMs = Math.max(1, Date.now() - msg.clientTs);
          updatePingUi();
        }
        break;

      case 'members_update':
        state.members = Array.isArray(msg.members) ? msg.members : [];
        if (msg.hostPeerId) state.hostPeerId = msg.hostPeerId;
        if (msg.maxMembers) state.maxMembers = msg.maxMembers;
        renderRoomState();
        break;

      case 'room_meta_update':
        if (typeof msg.locked === 'boolean') {
          state.roomLocked = msg.locked;
          showToast(state.roomLocked ? '房主已鎖定房間，暫停新成員加入' : '房主已解鎖房間');
          renderRoomState();
        }
        break;

      case 'host_changed':
        if (msg.hostPeerId) {
          state.hostPeerId = msg.hostPeerId;
          const amNewHost = Boolean(state.session && state.session.peerId === msg.hostPeerId);
          showToast(amNewHost ? '你現在是本房間的房主' : `房主已移交給「${msg.hostNickname || '成員'}」`, 3000);
          renderRoomState();
        }
        break;

      case 'waypoint_updated':
        state.waypoint = msg.waypoint || null;
        if (mapView.initialized) {
          mapView.setWaypoint(state.waypoint, { selfLoc: getSelfLocation() });
        }
        updateLocationSummary();
        if (state.waypoint) {
          showToast(`集合點已更新：${state.waypoint.label}`, 3000);
        }
        break;

      case 'quick_status':
        showQuickStatusTicker(msg.nickname || '成員', msg.text || '');
        if (!state.session || msg.peerId !== state.session.peerId) {
          audio.playStatusChime();
          vibrate(15);
        }
        break;

      case 'location_updated':
        if (msg.location && msg.location.peerId) {
          state.locations.set(msg.location.peerId, { ...msg.location, stale: false });
          if (mapView.initialized) {
            syncAllLocationsToMap();
          }
          updateLocationSummary();
          renderMembers();
        }
        break;

      case 'location_stale':
        if (msg.location && msg.location.peerId) {
          state.locations.set(msg.location.peerId, { ...msg.location, stale: true });
          if (mapView.initialized) {
            syncAllLocationsToMap();
          }
          updateLocationSummary();
          renderMembers();
        }
        break;

      case 'location_removed':
        if (msg.peerId) {
          state.locations.delete(msg.peerId);
          mapView.removeLocation(msg.peerId);
          updateLocationSummary();
          renderMembers();
        }
        break;

      case 'ptt_granted':
        handlePttGranted(msg);
        break;

      case 'floor_acquired':
        state.speaker = {
          peerId: msg.speaker.peerId,
          nickname: msg.speaker.nickname,
          startedAt: msg.startedAt || Date.now(),
          startTone: msg.startTone || 'classic_chirp',
        };
        mapView.setSpeaker(msg.speaker.peerId);
        if (state.session && msg.speaker.peerId !== state.session.peerId) {
          audio.resetPlayback();
          audio.beginClipCapture(msg.speaker.nickname);
          audio.playPttStartBeep(msg.startTone || 'classic_chirp');
          state.replaying = false;
        }
        renderRoomState();
        break;

      case 'floor_released': {
        const wasSelf = state.session && msg.previousSpeaker?.peerId === state.session.peerId;
        const wasTx = state.txActive;
        const toneId = msg.rogerTone || state.rogerTone;
        state.speaker = null;
        mapView.setSpeaker(null);
        if (wasSelf && (state.txActive || state.pttPending)) {
          stopLocalTransmit({ notifyServer: false, playBeep: false });
          if (wasTx) {
            audio.playRogerBeep(toneId);
          }
          if (msg.reason === 'timeout') {
            showToast('已達單次 60 秒上限，自動結束發話');
          } else if (msg.reason === 'silence') {
            showToast('偵測不到音訊輸入，已自動釋放麥克風');
          } else if (msg.reason === 'preempted') {
            showToast(`已被房主「${msg.preemptedBy || ''}」優先插話中斷`, 3200);
          }
        } else {
          audio.playRogerBeep(toneId);
          if (!wasSelf) {
            audio.finishClipCapture();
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

      case 'kicked':
        exitToLobby(msg.reason || '你已被房主移出房間');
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
    state.lastPingMs = null;
    clearInterval(state.pingTimer);
    state.pingTimer = null;

    if (state.txActive || state.pttPending) {
      stopLocalTransmit({ notifyServer: false, playBeep: false });
    }
    state.speaker = null;
    mapView.setSpeaker(null);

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
    if (event.code === 4005) {
      exitToLobby('你已被房主移出房間');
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
  state.lastPingMs = null;
  state.pinRevealed = false;
  state.speaker = null;
  state.members = [];
  state.roomLocked = false;
  state.waypoint = null;
  state.hostPeerId = session.isHost ? session.peerId : null;
  state.txActive = false;
  state.pttPending = false;
  state.replaying = false;
  audio.clearLastClip();
  els.quickStatusTicker.classList.add('hidden');
  state.locations.clear();
  state.sharingLocation = false;
  state.locationInFlight = false;
  state.lastSentLocation = null;
  clearInterval(state.locationTimerId);
  state.locationTimerId = null;
  mapView.clearAll();
  mapView.showError('');
  closeMapPanel();
  els.locationStatusText.textContent = '未開啟 · 每 10 秒更新，僅房間成員可見';
  updateLocationSummary();
  saveActiveSession(session);

  state.settingsOpen = false;
  els.lobbyView.classList.add('hidden');
  els.settingsView.classList.add('hidden');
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
  state.settingsOpen = false;
  clearActiveSession();
  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = null;
  clearInterval(state.pingTimer);
  state.pingTimer = null;
  clearTimeout(state.micBadgeTimerId);
  state.micBadgeTimerId = null;
  clearTimeout(state.quickTickerTimerId);
  state.quickTickerTimerId = null;
  stopLocalTransmit({ notifyServer: false, playBeep: false });
  stopLocationSharing({ notifyServer: false, silent: true });
  state.locations.clear();
  state.waypoint = null;
  state.roomLocked = false;
  state.lastPingMs = null;
  state.replaying = false;
  mapView.clearAll();
  mapView.showError('');
  closeMapPanel();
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
  els.settingsView.classList.add('hidden');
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
  if (nickname) savePref(STORAGE_KEYS.nickname, nickname);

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
  if (nickname) savePref(STORAGE_KEYS.nickname, nickname);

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

// Room header, settings & sharing
async function copyCompleteInvite() {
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
}

els.openSettingsBtn.addEventListener('click', openSettings);
els.closeSettingsBtn.addEventListener('click', closeSettings);

els.leaveRoomBtn.addEventListener('click', () => {
  sendJson({ type: 'leave' });
  exitToLobby('已離開房間');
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

els.copyInviteBtn.addEventListener('click', copyCompleteInvite);

// Replay clip & quick status
els.replayClipBtn.addEventListener('click', async () => {
  if (state.replaying) {
    audio.stopReplay();
    state.replaying = false;
    updateMeter(0);
    updateReplayButton();
    return;
  }
  if (state.txActive || isRemoteSpeaking()) {
    showToast('通話進行中，暫時無法重聽');
    return;
  }
  const ok = await audio.playLastClip({
    onLevel: (lvl) => updateMeter(lvl),
    onEnd: () => {
      state.replaying = false;
      updateMeter(0);
      updateReplayButton();
    },
  });
  if (ok) {
    state.replaying = true;
    updateReplayButton();
  }
});

for (const chip of els.quickChips) {
  chip.addEventListener('click', () => {
    const code = chip.dataset.code;
    if (!code || !state.connected) {
      showToast('連線尚未就緒');
      return;
    }
    sendJson({ type: 'quick_status', code });
    vibrate(15);
  });
}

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
  if (!state.session) return;
  if (event.code === 'Escape' && state.settingsOpen) {
    event.preventDefault();
    closeSettings();
    return;
  }
  if (state.settingsOpen || event.code !== 'Space' || event.repeat) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'SELECT') return;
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

// Settings controls
els.modeHoldBtn.addEventListener('click', () => {
  if (state.talkMode === 'hold') return;
  if (state.txActive || state.pttPending) {
    stopLocalTransmit({ notifyServer: true, playBeep: state.txActive });
  }
  state.talkMode = 'hold';
  savePref(STORAGE_KEYS.talkMode, 'hold');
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
  savePref(STORAGE_KEYS.talkMode, 'toggle');
  renderRoomState();
});

els.volumeSlider.addEventListener('input', () => {
  const pct = Number(els.volumeSlider.value);
  state.receiveVolume = pct / 100;
  els.volumeValueText.textContent = `${pct}%`;
  audio.setReceiveVolume(state.receiveVolume);
  savePref(STORAGE_KEYS.receiveVolume, String(state.receiveVolume));
});

els.muteToggleInput.addEventListener('change', () => {
  state.muted = els.muteToggleInput.checked;
  audio.setMuted(state.muted);
  renderRoomState();
});

els.noiseGateSelect.addEventListener('change', () => {
  state.noiseGateLevel = Number(els.noiseGateSelect.value);
  savePref(STORAGE_KEYS.noiseGate, String(state.noiseGateLevel));
  audio.setNoiseGateLevel(state.noiseGateLevel);
  const opt = NOISE_GATE_OPTIONS.find((o) => o.level === state.noiseGateLevel);
  showToast(`降噪門檻：${opt ? opt.label : ''}`);
});

els.autoReleaseMicToggle.addEventListener('change', () => {
  state.autoReleaseMic = els.autoReleaseMicToggle.checked;
  saveBoolPref(STORAGE_KEYS.autoReleaseMic, state.autoReleaseMic);
  audio.setAutoReleaseMic(state.autoReleaseMic);
  showToast(state.autoReleaseMic ? '已開啟車用／藍牙省麥模式' : '已關閉省麥模式（保持零延遲開麥）');
  renderRoomState();
});

els.beepsToggleInput.addEventListener('change', () => {
  state.beepsEnabled = els.beepsToggleInput.checked;
  saveBoolPref(STORAGE_KEYS.beeps, state.beepsEnabled);
  audio.setBeepsEnabled(state.beepsEnabled);
  renderRoomState();
});

els.startToneSelect.addEventListener('change', () => {
  state.startTone = els.startToneSelect.value;
  savePref(STORAGE_KEYS.startTone, state.startTone);
  const opt = START_TONE_OPTIONS.find((t) => t.id === state.startTone);
  showToast(`已選擇開頭音：${opt ? opt.label : state.startTone}`);
});

els.previewStartToneBtn.addEventListener('click', async () => {
  try {
    await audio.previewStartTone(state.startTone);
  } catch (err) {
    showToast(err.message || '無法播放試聽音效');
  }
});

els.rogerToneSelect.addEventListener('change', () => {
  state.rogerTone = els.rogerToneSelect.value;
  savePref(STORAGE_KEYS.rogerTone, state.rogerTone);
  const opt = ROGER_TONE_OPTIONS.find((t) => t.id === state.rogerTone);
  showToast(`已選擇結束音：${opt ? opt.label : state.rogerTone}`);
});

els.previewToneBtn.addEventListener('click', async () => {
  try {
    await audio.previewTone(state.rogerTone);
  } catch (err) {
    showToast(err.message || '無法播放試聽音效');
  }
});

els.filterToggleInput.addEventListener('change', () => {
  state.radioFilterEnabled = els.filterToggleInput.checked;
  saveBoolPref(STORAGE_KEYS.radioFilter, state.radioFilterEnabled);
  audio.setRadioFilterEnabled(state.radioFilterEnabled);
  showToast(state.radioFilterEnabled ? '已開啟復古對講機濾波' : '已切換為清晰語音');
  renderRoomState();
});

els.keepAwakeToggle.addEventListener('change', () => {
  setKeepScreenAwake(els.keepAwakeToggle.checked);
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

// Host management controls
els.lockRoomToggle.addEventListener('change', () => {
  sendJson({ type: 'set_room_lock', locked: els.lockRoomToggle.checked });
});

els.hostPriorityToggle.addEventListener('change', () => {
  state.hostPriority = els.hostPriorityToggle.checked;
  saveBoolPref(STORAGE_KEYS.hostPriority, state.hostPriority);
  showToast(state.hostPriority ? '已開啟房主緊急插話優先權' : '已關閉房主優先插話');
  renderRoomState();
});

els.closeRoomBtn.addEventListener('click', () => {
  if (!window.confirm('確定要解散此房間並結束所有成員的通話嗎？')) return;
  sendJson({ type: 'close_room' });
});

// Location & free map controls
els.shareLocationToggle.addEventListener('change', () => {
  if (els.shareLocationToggle.checked) {
    startLocationSharing();
  } else {
    stopLocationSharing({ notifyServer: true, silent: false });
  }
});

els.toggleMapBtn.addEventListener('click', () => {
  if (state.mapOpen) {
    closeMapPanel();
  } else {
    openMapPanel({ fit: state.locations.size > 0 || Boolean(state.waypoint) });
  }
});

els.mapThemeBtn.addEventListener('click', () => {
  state.mapTheme = state.mapTheme === 'dark' ? 'standard' : 'dark';
  savePref(STORAGE_KEYS.mapTheme, state.mapTheme);
  mapView.setTheme(state.mapTheme);
  updateLocationSummary();
});

els.fitMapBtn.addEventListener('click', () => {
  if (state.locations.size === 0 && !state.waypoint) {
    showToast('目前尚無成員位置或集合點');
    return;
  }
  mapView.fitAll();
});

els.refreshLocationBtn.addEventListener('click', async () => {
  if (!state.sharingLocation) return;
  const ok = await fetchAndSendLocation({ isInitial: false });
  if (ok) {
    showToast('已更新目前位置');
  }
});

els.focusWaypointBtn.addEventListener('click', () => {
  if (!state.waypoint) return;
  if (openMapPanel()) {
    mapView.focusWaypoint();
  }
});

els.setWaypointBtn.addEventListener('click', () => {
  if (!mapView.initialized) {
    openMapPanel();
  }
  state.pickingWaypoint = !state.pickingWaypoint;
  mapView.setPickWaypointMode(state.pickingWaypoint);
  els.mapPickHint.classList.toggle('hidden', !state.pickingWaypoint);
  els.setWaypointBtn.textContent = state.pickingWaypoint ? '取消選取' : '🚩 設定集合點';
});

els.clearWaypointBtn.addEventListener('click', () => {
  sendJson({ type: 'clear_waypoint' });
  showToast('已清除集合點');
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && state.session) {
    if (state.keepScreenAwake) {
      requestWakeLock();
    }
    if (!state.connected && !state.intentionalLeave && !state.ws) {
      connectWebSocket();
    }
    if (state.sharingLocation) {
      fetchAndSendLocation({ isInitial: false });
    }
  }
});

// Initialize app, preferences, PWA service worker & auto-rejoin
(async function init() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }

  const savedNick = loadPref(STORAGE_KEYS.nickname, '');
  els.createNickname.value = savedNick;
  els.joinNickname.value = savedNick;
  els.createPin.value = generateRandomPin();

  state.keepScreenAwake = loadBoolPref(STORAGE_KEYS.keepAwake, true);
  state.beepsEnabled = loadBoolPref(STORAGE_KEYS.beeps, true);
  state.radioFilterEnabled = loadBoolPref(STORAGE_KEYS.radioFilter, false);
  state.autoReleaseMic = loadBoolPref(STORAGE_KEYS.autoReleaseMic, false);
  state.hostPriority = loadBoolPref(STORAGE_KEYS.hostPriority, false);
  state.mapTheme = loadPref(STORAGE_KEYS.mapTheme, 'standard') === 'dark' ? 'dark' : 'standard';
  const savedVol = Number(loadPref(STORAGE_KEYS.receiveVolume, '1'));
  state.receiveVolume = Number.isFinite(savedVol) ? Math.max(0, Math.min(1.5, savedVol)) : 1.0;
  state.noiseGateLevel = Number(loadPref(STORAGE_KEYS.noiseGate, '0')) || 0;

  audio.setBeepsEnabled(state.beepsEnabled);
  audio.setRadioFilterEnabled(state.radioFilterEnabled);
  audio.setReceiveVolume(state.receiveVolume);
  audio.setNoiseGateLevel(state.noiseGateLevel);
  audio.setAutoReleaseMic(state.autoReleaseMic);
  mapView.setTheme(state.mapTheme);

  const savedMode = loadPref(STORAGE_KEYS.talkMode, 'hold');
  if (savedMode === 'hold' || savedMode === 'toggle') {
    state.talkMode = savedMode;
  }

  const savedStart = loadPref(STORAGE_KEYS.startTone, DEFAULT_START_TONE);
  state.startTone = START_TONE_OPTIONS.some((t) => t.id === savedStart) ? savedStart : DEFAULT_START_TONE;
  els.startToneSelect.replaceChildren();
  for (const tone of START_TONE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = tone.id;
    opt.textContent = tone.label;
    els.startToneSelect.appendChild(opt);
  }
  els.startToneSelect.value = state.startTone;

  const savedRoger = loadPref(STORAGE_KEYS.rogerTone, DEFAULT_ROGER_TONE);
  state.rogerTone = ROGER_TONE_OPTIONS.some((t) => t.id === savedRoger) ? savedRoger : DEFAULT_ROGER_TONE;
  els.rogerToneSelect.replaceChildren();
  for (const tone of ROGER_TONE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = tone.id;
    opt.textContent = tone.label;
    els.rogerToneSelect.appendChild(opt);
  }
  els.rogerToneSelect.value = state.rogerTone;

  els.noiseGateSelect.replaceChildren();
  for (const gate of NOISE_GATE_OPTIONS) {
    const opt = document.createElement('option');
    opt.value = String(gate.level);
    opt.textContent = gate.label;
    els.noiseGateSelect.appendChild(opt);
  }
  els.noiseGateSelect.value = String(state.noiseGateLevel);

  updateWakeLockStatus();

  const params = new URLSearchParams(window.location.search);
  const invitedRoom = (params.get('room') || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);

  // Auto-rejoin active room after accidental refresh (sessionStorage, no PIN stored)
  const storedSession = loadActiveSession();
  if (storedSession && (!invitedRoom || invitedRoom === storedSession.roomId)) {
    try {
      const check = await fetch(`/api/rooms/${encodeURIComponent(storedSession.roomId)}/meta`);
      if (check.ok) {
        enterRoom(storedSession);
        showToast(`已自動返回房間 ${storedSession.roomId}`);
        return;
      }
      clearActiveSession();
    } catch {
      // Fall through to lobby if check fails
    }
  }

  if (invitedRoom.length === 4) {
    switchLobbyTab('join');
    els.joinRoomId.value = invitedRoom;
    try {
      const res = await fetch(`/api/rooms/${encodeURIComponent(invitedRoom)}/meta`);
      if (res.ok) {
        const meta = await res.json();
        els.inviteBannerTitle.textContent = `邀請加入：${meta.roomName}（${meta.roomId}）`;
        els.inviteBannerSub.textContent = meta.locked
          ? '此房間目前已由房主鎖定，暫停加入'
          : `目前在線 ${meta.memberCount} / ${meta.maxMembers} 人，請輸入 6 位數密碼`;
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
