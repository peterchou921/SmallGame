const DEFAULT_CENTER = [23.973875, 120.982024];
const DEFAULT_ZOOM = 7;

const TILE_LAYERS = {
  standard: {
    url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors',
    maxZoom: 19,
  },
  dark: {
    url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors &copy; <a href="https://carto.com/attributions" target="_blank" rel="noopener noreferrer">CARTO</a>',
    maxZoom: 19,
  },
};

export function calcDistanceMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLng = (lng2 - lng1) * toRad;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) *
    Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function formatDistance(meters) {
  if (!Number.isFinite(meters) || meters < 0) return '';
  if (meters < 1000) return `${Math.round(meters)} m`;
  if (meters < 10000) return `${(meters / 1000).toFixed(1)} km`;
  return `${Math.round(meters / 1000)} km`;
}

export function calcBearingLabel(lat1, lng1, lat2, lng2) {
  const toRad = Math.PI / 180;
  const y = Math.sin((lng2 - lng1) * toRad) * Math.cos(lat2 * toRad);
  const x =
    Math.cos(lat1 * toRad) * Math.sin(lat2 * toRad) -
    Math.sin(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.cos((lng2 - lng1) * toRad);
  const deg = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
  const dirs = ['北', '東北', '東', '東南', '南', '西南', '西', '西北'];
  return dirs[Math.round(deg / 45) % 8];
}

export function formatSpeedKmh(speedMps) {
  if (!Number.isFinite(speedMps) || speedMps < 0.8) return '';
  return `${Math.round(speedMps * 3.6)} km/h`;
}

function formatTime(ts) {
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

function formatRelativeAgo(ts) {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return `${diffSec} 秒前`;
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins} 分鐘前`;
  return `${Math.floor(mins / 60)} 小時前`;
}

export class RoomMapView {
  constructor({ containerEl, errorEl, onMapPickWaypoint }) {
    this.containerEl = containerEl;
    this.errorEl = errorEl;
    this.onMapPickWaypoint = onMapPickWaypoint;

    this.map = null;
    this.tileLayer = null;
    this.theme = 'standard';
    this.initialized = false;

    this.markers = new Map(); // peerId -> { marker, data, isSelf, isSpeaking, selfLoc }
    this.waypointMarker = null;
    this.waypointData = null;
    this.pendingSpeakerId = null;
    this.hasAutoFitted = false;
    this.pickWaypointMode = false;
    this.tileErrorCount = 0;
  }

  showError(message) {
    if (!this.errorEl) return;
    if (!message) {
      this.errorEl.textContent = '';
      this.errorEl.classList.add('hidden');
      return;
    }
    this.errorEl.textContent = message;
    this.errorEl.classList.remove('hidden');
  }

  ensureInitialized() {
    if (this.initialized && this.map) {
      this.invalidateSize();
      return true;
    }
    if (typeof window.L === 'undefined') {
      this.showError('地圖元件載入失敗，請重新整理頁面後再試。');
      return false;
    }

    try {
      const L = window.L;
      this.map = L.map(this.containerEl, {
        center: DEFAULT_CENTER,
        zoom: DEFAULT_ZOOM,
        zoomControl: true,
        attributionControl: true,
      });

      this.applyTileLayer(this.theme);

      this.map.on('click', (event) => {
        if (!this.pickWaypointMode) return;
        this.setPickWaypointMode(false);
        if (typeof this.onMapPickWaypoint === 'function') {
          this.onMapPickWaypoint({ lat: event.latlng.lat, lng: event.latlng.lng });
        }
      });

      this.initialized = true;
      this.invalidateSize();
      return true;
    } catch (err) {
      this.showError(`地圖初始化失敗：${err?.message || '請稍後再試'}`);
      return false;
    }
  }

  applyTileLayer(theme) {
    if (!this.map || typeof window.L === 'undefined') return;
    const cfg = TILE_LAYERS[theme] || TILE_LAYERS.standard;
    if (this.tileLayer) {
      this.map.removeLayer(this.tileLayer);
    }
    this.tileErrorCount = 0;
    const layer = window.L.tileLayer(cfg.url, {
      attribution: cfg.attribution,
      maxZoom: cfg.maxZoom,
    });
    layer.on('tileerror', () => {
      this.tileErrorCount += 1;
      if (this.tileErrorCount >= 3) {
        this.showError('地圖圖磚暫時無法載入，請檢查網路連線或切換底圖。');
      }
    });
    layer.on('tileload', () => {
      if (this.tileErrorCount > 0) {
        this.tileErrorCount = 0;
        this.showError('');
      }
    });
    layer.addTo(this.map);
    this.tileLayer = layer;
  }

  setTheme(theme) {
    this.theme = theme === 'dark' ? 'dark' : 'standard';
    if (this.initialized && this.map) {
      this.applyTileLayer(this.theme);
    }
  }

  invalidateSize() {
    if (!this.map) return;
    requestAnimationFrame(() => {
      if (this.map) {
        this.map.invalidateSize({ animate: false });
      }
    });
  }

  createMarkerIcon(loc, { isSelf, isSpeaking }) {
    const wrap = document.createElement('div');
    wrap.className = 'map-pin';
    if (isSelf) wrap.classList.add('self');
    if (isSpeaking && !loc.stale) wrap.classList.add('speaking');
    if (loc.stale) wrap.classList.add('stale');

    const dot = document.createElement('span');
    dot.className = 'map-pin-dot';

    const label = document.createElement('span');
    label.className = 'map-pin-label';
    if (isSelf) {
      label.textContent = `${loc.nickname}（我）`;
    } else if (loc.stale) {
      label.textContent = `${loc.nickname}（離線）`;
    } else {
      label.textContent = loc.nickname;
    }

    wrap.append(dot, label);
    return window.L.divIcon({
      className: 'walkie-leaflet-icon',
      html: wrap,
      iconSize: [0, 0],
      iconAnchor: [0, 14],
    });
  }

  buildPopupNode(entry) {
    const { data, isSelf, selfLoc } = entry;
    const wrap = document.createElement('div');
    wrap.className = 'map-info-content';

    const title = document.createElement('div');
    title.className = 'map-info-title';
    title.textContent = isSelf
      ? `${data.nickname}（我）`
      : data.stale
        ? `${data.nickname}（最後已知位置）`
        : data.nickname;
    wrap.appendChild(title);

    if (!isSelf && selfLoc && Number.isFinite(selfLoc.lat) && Number.isFinite(selfLoc.lng)) {
      const dist = calcDistanceMeters(selfLoc.lat, selfLoc.lng, data.lat, data.lng);
      const bearing = calcBearingLabel(selfLoc.lat, selfLoc.lng, data.lat, data.lng);
      const distLine = document.createElement('div');
      distLine.className = 'map-info-line map-info-highlight';
      distLine.textContent = `距離你 ${formatDistance(dist)}（往${bearing}）`;
      wrap.appendChild(distLine);
    }

    const speedText = formatSpeedKmh(data.speed);
    if (speedText && !data.stale) {
      const speedLine = document.createElement('div');
      speedLine.className = 'map-info-line';
      speedLine.textContent = `移動速度：約 ${speedText}`;
      wrap.appendChild(speedLine);
    }

    const coords = document.createElement('div');
    coords.className = 'map-info-line';
    coords.textContent = `${data.lat.toFixed(5)}, ${data.lng.toFixed(5)}`;
    wrap.appendChild(coords);

    const meta = document.createElement('div');
    meta.className = 'map-info-line';
    const accText = Number.isFinite(data.accuracy) ? `誤差約 ±${Math.round(data.accuracy)}m · ` : '';
    const timeText = data.stale
      ? `離線前更新：${formatRelativeAgo(data.updatedAt)}`
      : `更新於 ${formatTime(data.updatedAt)}`;
    meta.textContent = `${accText}${timeText}`;
    wrap.appendChild(meta);

    const link = document.createElement('a');
    link.className = 'map-info-link';
    link.href = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${data.lat},${data.lng}`)}`;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    link.textContent = '在 Google 地圖中開啟 ↗';
    wrap.appendChild(link);

    return wrap;
  }

  upsertLocation(loc, { isSelf = false, isSpeaking = false, selfLoc = null } = {}) {
    if (!this.initialized || !this.map || !loc) return;
    if (!Number.isFinite(loc.lat) || !Number.isFinite(loc.lng)) return;

    const activeSpeaking = (isSpeaking || this.pendingSpeakerId === loc.peerId) && !loc.stale;
    const latLng = [loc.lat, loc.lng];
    const icon = this.createMarkerIcon(loc, { isSelf, isSpeaking: activeSpeaking });

    const existing = this.markers.get(loc.peerId);
    if (existing) {
      existing.data = loc;
      existing.isSelf = isSelf;
      existing.isSpeaking = activeSpeaking;
      existing.selfLoc = selfLoc;
      existing.marker.setLatLng(latLng);
      existing.marker.setIcon(icon);
      if (existing.marker.isPopupOpen()) {
        existing.marker.setPopupContent(this.buildPopupNode(existing));
      }
      return;
    }

    const marker = window.L.marker(latLng, { icon }).addTo(this.map);
    const entry = {
      marker,
      data: loc,
      isSelf,
      isSpeaking: activeSpeaking,
      selfLoc,
    };
    marker.bindPopup(() => this.buildPopupNode(entry));
    this.markers.set(loc.peerId, entry);

    if (!this.hasAutoFitted) {
      this.hasAutoFitted = true;
      this.fitAll();
    }
  }

  removeLocation(peerId) {
    const entry = this.markers.get(peerId);
    if (!entry) return;
    if (this.map) {
      this.map.removeLayer(entry.marker);
    }
    this.markers.delete(peerId);
  }

  setSpeaker(peerId) {
    this.pendingSpeakerId = peerId || null;
    for (const [id, entry] of this.markers.entries()) {
      const nextSpeaking = id === this.pendingSpeakerId && !entry.data.stale;
      if (entry.isSpeaking !== nextSpeaking) {
        entry.isSpeaking = nextSpeaking;
        entry.marker.setIcon(this.createMarkerIcon(entry.data, {
          isSelf: entry.isSelf,
          isSpeaking: entry.isSpeaking,
        }));
      }
    }
  }

  setWaypoint(waypoint, { selfLoc = null } = {}) {
    this.waypointData = waypoint || null;
    if (!this.initialized || !this.map) return;

    if (!waypoint || !Number.isFinite(waypoint.lat) || !Number.isFinite(waypoint.lng)) {
      if (this.waypointMarker) {
        this.map.removeLayer(this.waypointMarker);
        this.waypointMarker = null;
      }
      return;
    }

    const pinWrap = document.createElement('div');
    pinWrap.className = 'map-waypoint-pin';
    const flag = document.createElement('span');
    flag.textContent = '🚩';
    const text = document.createElement('span');
    text.textContent = waypoint.label || '集合點';
    pinWrap.append(flag, text);

    const icon = window.L.divIcon({
      className: 'walkie-leaflet-icon',
      html: pinWrap,
      iconSize: [0, 0],
      iconAnchor: [0, 18],
    });

    const buildWpPopup = () => {
      const wrap = document.createElement('div');
      wrap.className = 'map-info-content';

      const title = document.createElement('div');
      title.className = 'map-info-title';
      title.textContent = `🚩 ${waypoint.label || '集合點'}`;
      wrap.appendChild(title);

      if (selfLoc && Number.isFinite(selfLoc.lat) && Number.isFinite(selfLoc.lng)) {
        const dist = calcDistanceMeters(selfLoc.lat, selfLoc.lng, waypoint.lat, waypoint.lng);
        const bearing = calcBearingLabel(selfLoc.lat, selfLoc.lng, waypoint.lat, waypoint.lng);
        const distLine = document.createElement('div');
        distLine.className = 'map-info-line map-info-highlight';
        distLine.textContent = `距離你 ${formatDistance(dist)}（往${bearing}）`;
        wrap.appendChild(distLine);
      }

      const sub = document.createElement('div');
      sub.className = 'map-info-line';
      sub.textContent = `由 ${waypoint.setBy || '成員'} 設定 · ${formatTime(waypoint.updatedAt)}`;
      wrap.appendChild(sub);

      const navLink = document.createElement('a');
      navLink.className = 'map-info-link';
      navLink.href = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(`${waypoint.lat},${waypoint.lng}`)}`;
      navLink.target = '_blank';
      navLink.rel = 'noopener noreferrer';
      navLink.textContent = '開啟導航 ↗';
      wrap.appendChild(navLink);
      return wrap;
    };

    if (this.waypointMarker) {
      this.waypointMarker.setLatLng([waypoint.lat, waypoint.lng]);
      this.waypointMarker.setIcon(icon);
      if (this.waypointMarker.isPopupOpen()) {
        this.waypointMarker.setPopupContent(buildWpPopup());
      }
    } else {
      this.waypointMarker = window.L.marker([waypoint.lat, waypoint.lng], { icon }).addTo(this.map);
      this.waypointMarker.bindPopup(buildWpPopup);
    }
  }

  setPickWaypointMode(active) {
    this.pickWaypointMode = Boolean(active);
    this.containerEl.classList.toggle('is-picking-waypoint', this.pickWaypointMode);
  }

  fitAll() {
    if (!this.map) return;
    const points = [];
    for (const entry of this.markers.values()) {
      points.push([entry.data.lat, entry.data.lng]);
    }
    if (this.waypointData && Number.isFinite(this.waypointData.lat) && Number.isFinite(this.waypointData.lng)) {
      points.push([this.waypointData.lat, this.waypointData.lng]);
    }
    if (points.length === 0) return;
    if (points.length === 1) {
      this.map.setView(points[0], 15, { animate: true });
      return;
    }
    const bounds = window.L.latLngBounds(points);
    this.map.fitBounds(bounds, { padding: [46, 46], maxZoom: 16 });
  }

  focusPeer(peerId) {
    if (!this.map) return;
    const entry = this.markers.get(peerId);
    if (!entry) return;
    this.map.setView([entry.data.lat, entry.data.lng], Math.max(this.map.getZoom() || 15, 15), { animate: true });
    entry.marker.openPopup();
  }

  focusWaypoint() {
    if (!this.map || !this.waypointMarker || !this.waypointData) return;
    this.map.setView([this.waypointData.lat, this.waypointData.lng], Math.max(this.map.getZoom() || 15, 15), { animate: true });
    this.waypointMarker.openPopup();
  }

  clearAll() {
    if (this.map) {
      for (const entry of this.markers.values()) {
        this.map.removeLayer(entry.marker);
      }
      if (this.waypointMarker) {
        this.map.removeLayer(this.waypointMarker);
        this.waypointMarker = null;
      }
    }
    this.markers.clear();
    this.waypointData = null;
    this.pendingSpeakerId = null;
    this.hasAutoFitted = false;
    this.setPickWaypointMode(false);
  }
}
