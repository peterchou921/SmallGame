const TARGET_SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 640; // 40ms at 16kHz
const PACKET_TYPE_AUDIO = 0x01;
const MAX_CLIP_FRAMES = 1500; // 60s max RAM-only replay buffer
const BIAS = 0x84;
const CLIP = 32635;
const SEG_END = [0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff, 0x1fff, 0x3fff, 0x7fff];

export const START_TONE_OPTIONS = [
  { id: 'classic_chirp', label: '預設雙音啟動聲' },
  { id: 'motorola_mdc', label: 'Motorola 開頭拍碼聲 (MDC-1200)' },
  { id: 'motorola_talk_permit', label: 'Motorola 允許發話三連音' },
  { id: 'squelch_open', label: '類比靜噪開啟聲' },
  { id: 'none', label: '無開頭音（靜音）' },
];

export const ROGER_TONE_OPTIONS = [
  { id: 'motorola_mdc', label: 'Motorola 拍碼聲 (MDC-1200)' },
  { id: 'motorola_talk_permit', label: 'Motorola 數位三連音' },
  { id: 'nextel_chirp', label: 'Nextel 經典雙嗶聲' },
  { id: 'roger_classic', label: '經典對講機雙音 (Roger Beep)' },
  { id: 'nasa_quindar', label: 'NASA 太空通訊音 (Quindar)' },
  { id: 'kenwood_kpt', label: '業餘無線電三音 (K-Tone)' },
  { id: 'squelch_tail', label: '類比靜噪沙沙聲 (Squelch)' },
  { id: 'none', label: '無結束音（靜音）' },
];

export const NOISE_GATE_OPTIONS = [
  { level: 0, label: '關閉（自然收音）', threshold: 0 },
  { level: 1, label: '輕度（過濾底噪）', threshold: 0.012 },
  { level: 2, label: '中度（室內吵雜 / 車內）', threshold: 0.028 },
  { level: 3, label: '強度（戶外強風）', threshold: 0.055 },
];

function buildMulawDecodeTable() {
  const table = new Float32Array(256);
  for (let u = 0; u < 256; u += 1) {
    const val = ~u & 0xff;
    let t = ((val & 0x0f) << 3) + BIAS;
    t <<= (val & 0x70) >> 4;
    const pcm = (val & 0x80) !== 0 ? BIAS - t : t - BIAS;
    table[u] = pcm / 32768;
  }
  return table;
}

const MULAW_DECODE = buildMulawDecodeTable();

function linearToMulaw(sample) {
  let pcm = Math.max(-1, Math.min(1, sample)) * 32767;
  let mask;
  if (pcm < 0) {
    pcm = -pcm;
    mask = 0x7f;
  } else {
    mask = 0xff;
  }
  if (pcm > CLIP) pcm = CLIP;
  pcm += BIAS;

  let seg = 0;
  while (seg < 8 && pcm > SEG_END[seg]) {
    seg += 1;
  }
  if (seg >= 8) {
    return 0x7f ^ mask;
  }
  const uval = (seg << 4) | ((pcm >> (seg + 3)) & 0x0f);
  return uval ^ mask;
}

export class WalkieAudioEngine {
  constructor() {
    this.ctx = null;
    this.micStream = null;
    this.micSource = null;
    this.captureNode = null;
    this.silentGain = null;
    this.workletReady = false;
    this.micInitPromise = null;

    this.highpass = null;
    this.lowpass = null;
    this.receiveGain = null;
    this.bypassGain = null;
    this.filterGain = null;

    this.nextPlayTime = 0;
    this.txActive = false;
    this.onFrame = null;
    this.seq = 0;

    this.beepsEnabled = true;
    this.radioFilterEnabled = false;
    this.muted = false;
    this.receiveVolume = 1.0;
    this.noiseGateLevel = 0;
    this.noiseGateThreshold = 0;

    // Car / Bluetooth auto-release mic timer
    this.autoReleaseMic = false;
    this.micReleaseTimer = null;

    // RAM-only last received clip replay buffer
    this.activeClip = null; // { speakerName, frames: ArrayBuffer[] }
    this.lastClip = null;   // { speakerName, frames: ArrayBuffer[], durationSec }
    this.replaySources = [];
    this.replayLevelTimer = null;
    this.isReplaying = false;

    // Fallback ScriptProcessor state
    this.fbCursor = 0;
    this.fbPrev = 0;
    this.fbFrame = new Uint8Array(FRAME_SAMPLES);
    this.fbOffset = 0;
    this.fbSumSq = 0;
  }

  hasMicPermission() {
    return Boolean(this.micStream && this.micStream.active && this.captureNode);
  }

  async unlock() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (!AudioCtx) {
        throw new Error('此瀏覽器不支援即時音訊功能');
      }
      this.ctx = new AudioCtx({ latencyHint: 'interactive' });
      this.setupOutputGraph();
    }
    if (this.ctx.state === 'suspended') {
      await this.ctx.resume();
    }
  }

  setupOutputGraph() {
    const ctx = this.ctx;
    this.receiveGain = ctx.createGain();
    this.receiveGain.gain.value = this.muted ? 0 : this.receiveVolume;

    this.bypassGain = ctx.createGain();
    this.filterGain = ctx.createGain();

    this.highpass = ctx.createBiquadFilter();
    this.highpass.type = 'highpass';
    this.highpass.frequency.value = 300;
    this.highpass.Q.value = 0.7;

    this.lowpass = ctx.createBiquadFilter();
    this.lowpass.type = 'lowpass';
    this.lowpass.frequency.value = 3200;
    this.lowpass.Q.value = 0.9;

    this.bypassGain.connect(this.receiveGain);
    this.highpass.connect(this.lowpass);
    this.lowpass.connect(this.filterGain);
    this.filterGain.connect(this.receiveGain);
    this.receiveGain.connect(ctx.destination);

    this.applyFilterState();
  }

  applyFilterState() {
    if (!this.bypassGain || !this.filterGain || !this.ctx) return;
    const now = this.ctx.currentTime;
    this.bypassGain.gain.setTargetAtTime(this.radioFilterEnabled ? 0 : 1, now, 0.015);
    this.filterGain.gain.setTargetAtTime(this.radioFilterEnabled ? 1.15 : 0, now, 0.015);
  }

  applyOutputGain() {
    if (!this.receiveGain || !this.ctx) return;
    const target = this.muted ? 0 : this.receiveVolume;
    this.receiveGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.015);
  }

  setBeepsEnabled(enabled) {
    this.beepsEnabled = Boolean(enabled);
  }

  setRadioFilterEnabled(enabled) {
    this.radioFilterEnabled = Boolean(enabled);
    this.applyFilterState();
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    this.applyOutputGain();
  }

  setReceiveVolume(vol) {
    const num = Number(vol);
    this.receiveVolume = Number.isFinite(num) ? Math.max(0, Math.min(1.5, num)) : 1.0;
    this.applyOutputGain();
  }

  setNoiseGateLevel(level) {
    const opt = NOISE_GATE_OPTIONS.find((o) => o.level === Number(level)) || NOISE_GATE_OPTIONS[0];
    this.noiseGateLevel = opt.level;
    this.noiseGateThreshold = opt.threshold;
    if (this.captureNode && this.captureNode.port) {
      this.captureNode.port.postMessage({ type: 'set-noise-gate', threshold: opt.threshold });
    }
  }

  setAutoReleaseMic(enabled) {
    this.autoReleaseMic = Boolean(enabled);
    if (!this.autoReleaseMic && this.micReleaseTimer) {
      clearTimeout(this.micReleaseTimer);
      this.micReleaseTimer = null;
    }
  }

  cancelMicReleaseTimer() {
    if (this.micReleaseTimer) {
      clearTimeout(this.micReleaseTimer);
      this.micReleaseTimer = null;
    }
  }

  scheduleMicRelease() {
    this.cancelMicReleaseTimer();
    if (!this.autoReleaseMic) return;
    this.micReleaseTimer = setTimeout(() => {
      this.micReleaseTimer = null;
      if (!this.txActive) {
        this.releaseMicrophoneOnly();
      }
    }, 3000);
  }

  releaseMicrophoneOnly() {
    this.cancelMicReleaseTimer();
    if (this.captureNode) {
      try {
        this.captureNode.disconnect();
      } catch {
        // ignore
      }
      this.captureNode = null;
    }
    if (this.micSource) {
      try {
        this.micSource.disconnect();
      } catch {
        // ignore
      }
      this.micSource = null;
    }
    if (this.silentGain) {
      try {
        this.silentGain.disconnect();
      } catch {
        // ignore
      }
      this.silentGain = null;
    }
    if (this.micStream) {
      for (const track of this.micStream.getTracks()) {
        track.stop();
      }
      this.micStream = null;
    }
  }

  async ensureMicrophone() {
    this.cancelMicReleaseTimer();
    await this.unlock();
    if (this.hasMicPermission()) return true;
    if (this.micInitPromise) return this.micInitPromise;

    this.micInitPromise = (async () => {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('無法存取麥克風，請確認使用 HTTPS 網址並允許瀏覽器權限');
      }

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
        video: false,
      });

      this.micStream = stream;
      this.micSource = this.ctx.createMediaStreamSource(stream);
      this.silentGain = this.ctx.createGain();
      this.silentGain.gain.value = 0;

      let usedWorklet = false;
      if (this.ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
        try {
          if (!this.workletReady) {
            await this.ctx.audioWorklet.addModule('/pcm-worklet.js');
            this.workletReady = true;
          }
          const workletNode = new AudioWorkletNode(this.ctx, 'pcm-capture-processor', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            channelCount: 1,
            processorOptions: {
              targetSampleRate: TARGET_SAMPLE_RATE,
              frameSamples: FRAME_SAMPLES,
            },
          });
          workletNode.port.postMessage({ type: 'set-noise-gate', threshold: this.noiseGateThreshold });
          workletNode.port.onmessage = (event) => {
            if (!this.txActive || !this.onFrame) return;
            const { buffer, level } = event.data || {};
            if (!buffer) return;
            this.emitEncodedFrame(new Uint8Array(buffer), level || 0);
          };
          this.captureNode = workletNode;
          this.micSource.connect(workletNode);
          workletNode.connect(this.silentGain);
          this.silentGain.connect(this.ctx.destination);
          usedWorklet = true;
        } catch {
          usedWorklet = false;
        }
      }

      if (!usedWorklet) {
        const processor = this.ctx.createScriptProcessor(2048, 1, 1);
        const ratio = this.ctx.sampleRate / TARGET_SAMPLE_RATE;
        processor.onaudioprocess = (event) => {
          if (!this.txActive || !this.onFrame) return;
          const channel = event.inputBuffer.getChannelData(0);
          const len = channel.length;
          while (this.fbCursor < len) {
            const idx = Math.floor(this.fbCursor);
            const frac = this.fbCursor - idx;
            const s0 = idx === 0 ? this.fbPrev : channel[idx - 1];
            const s1 = channel[idx];
            const interpolated = s0 + (s1 - s0) * frac;
            this.fbSumSq += interpolated * interpolated;
            this.fbFrame[this.fbOffset] = linearToMulaw(interpolated);
            this.fbOffset += 1;
            if (this.fbOffset >= FRAME_SAMPLES) {
              const rms = Math.sqrt(this.fbSumSq / FRAME_SAMPLES);
              if (this.noiseGateThreshold > 0 && rms < this.noiseGateThreshold) {
                const silence = new Uint8Array(FRAME_SAMPLES);
                silence.fill(0xff);
                this.emitEncodedFrame(silence, 0);
              } else {
                const level = Math.min(255, Math.round(rms * 680));
                this.emitEncodedFrame(this.fbFrame.slice(), level);
              }
              this.fbOffset = 0;
              this.fbSumSq = 0;
            }
            this.fbCursor += ratio;
          }
          this.fbCursor -= len;
          this.fbPrev = channel[len - 1];
        };
        this.captureNode = processor;
        this.micSource.connect(processor);
        processor.connect(this.silentGain);
        this.silentGain.connect(this.ctx.destination);
      }

      return true;
    })();

    try {
      return await this.micInitPromise;
    } finally {
      this.micInitPromise = null;
    }
  }

  emitEncodedFrame(mulawBytes, level) {
    if (!this.onFrame) return;
    const clampedLevel = Math.max(0, Math.min(255, level | 0));
    const seq = this.seq & 0xffff;
    this.seq = (this.seq + 1) & 0xffff;

    const packet = new Uint8Array(4 + mulawBytes.length);
    packet[0] = PACKET_TYPE_AUDIO;
    packet[1] = clampedLevel;
    packet[2] = (seq >> 8) & 0xff;
    packet[3] = seq & 0xff;
    packet.set(mulawBytes, 4);
    this.onFrame(packet.buffer, clampedLevel);
  }

  startTransmit(onFrame) {
    this.cancelMicReleaseTimer();
    this.stopReplay();
    this.onFrame = onFrame;
    this.txActive = true;
    this.fbCursor = 0;
    this.fbPrev = 0;
    this.fbOffset = 0;
    this.fbSumSq = 0;
    if (this.captureNode && this.captureNode.port) {
      this.captureNode.port.postMessage({ type: 'set-active', active: true });
    }
  }

  stopTransmit() {
    this.txActive = false;
    this.onFrame = null;
    if (this.captureNode && this.captureNode.port) {
      this.captureNode.port.postMessage({ type: 'set-active', active: false });
    }
    if (this.autoReleaseMic && this.hasMicPermission()) {
      this.scheduleMicRelease();
    }
  }

  resetPlayback() {
    this.nextPlayTime = 0;
  }

  playFrame(arrayBuffer) {
    if (!this.ctx || !this.bypassGain || !this.highpass) return 0;
    const bytes = new Uint8Array(arrayBuffer);
    if (bytes.length < 5 || bytes[0] !== PACKET_TYPE_AUDIO) return 0;

    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }

    const level = bytes[1];
    const sampleCount = bytes.length - 4;
    const audioBuffer = this.ctx.createBuffer(1, sampleCount, TARGET_SAMPLE_RATE);
    const output = audioBuffer.getChannelData(0);
    for (let i = 0; i < sampleCount; i += 1) {
      output[i] = MULAW_DECODE[bytes[4 + i]];
    }

    const now = this.ctx.currentTime;
    if (this.nextPlayTime < now + 0.015) {
      this.nextPlayTime = now + 0.08;
    } else if (this.nextPlayTime - now > 0.35) {
      this.nextPlayTime = now + 0.12;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = audioBuffer;
    src.connect(this.bypassGain);
    src.connect(this.highpass);
    src.start(this.nextPlayTime);
    this.nextPlayTime += audioBuffer.duration;
    return level;
  }

  // RAM-only last received voice clip capture & replay
  beginClipCapture(speakerName) {
    this.stopReplay();
    this.activeClip = {
      speakerName: speakerName || '成員',
      frames: [],
    };
  }

  appendClipFrame(arrayBuffer) {
    if (!this.activeClip) return;
    if (this.activeClip.frames.length >= MAX_CLIP_FRAMES) return;
    this.activeClip.frames.push(arrayBuffer.slice(0));
  }

  finishClipCapture() {
    if (!this.activeClip) return this.getLastClipInfo();
    const { speakerName, frames } = this.activeClip;
    this.activeClip = null;
    if (frames.length === 0) {
      return this.getLastClipInfo();
    }
    const durationSec = Math.max(1, Math.round((frames.length * FRAME_SAMPLES) / TARGET_SAMPLE_RATE));
    this.lastClip = { speakerName, frames, durationSec };
    return this.getLastClipInfo();
  }

  getLastClipInfo() {
    if (!this.lastClip || this.lastClip.frames.length === 0) return null;
    return {
      speakerName: this.lastClip.speakerName,
      durationSec: this.lastClip.durationSec,
      frameCount: this.lastClip.frames.length,
    };
  }

  clearLastClip() {
    this.stopReplay();
    this.activeClip = null;
    this.lastClip = null;
  }

  async playLastClip({ onLevel, onEnd } = {}) {
    if (!this.lastClip || this.lastClip.frames.length === 0) return false;
    await this.unlock();
    this.stopReplay();

    const { frames } = this.lastClip;
    const baseTime = this.ctx.currentTime + 0.04;
    let t = baseTime;
    const levels = [];
    this.isReplaying = true;

    for (let f = 0; f < frames.length; f += 1) {
      const bytes = new Uint8Array(frames[f]);
      if (bytes.length < 5 || bytes[0] !== PACKET_TYPE_AUDIO) continue;
      levels.push(bytes[1]);
      const sampleCount = bytes.length - 4;
      const audioBuffer = this.ctx.createBuffer(1, sampleCount, TARGET_SAMPLE_RATE);
      const output = audioBuffer.getChannelData(0);
      for (let i = 0; i < sampleCount; i += 1) {
        output[i] = MULAW_DECODE[bytes[4 + i]];
      }
      const src = this.ctx.createBufferSource();
      src.buffer = audioBuffer;
      src.connect(this.bypassGain);
      src.connect(this.highpass);
      src.start(t);
      t += audioBuffer.duration;
      this.replaySources.push(src);
    }

    const totalMs = Math.max(80, Math.round((t - baseTime) * 1000));
    let idx = 0;
    this.replayLevelTimer = setInterval(() => {
      if (!this.isReplaying) return;
      if (idx < levels.length) {
        if (typeof onLevel === 'function') onLevel(levels[idx]);
        idx += 1;
      } else {
        this.stopReplay();
        if (typeof onEnd === 'function') onEnd();
      }
    }, Math.round((FRAME_SAMPLES / TARGET_SAMPLE_RATE) * 1000));

    this.replayEndTimer = setTimeout(() => {
      if (this.isReplaying) {
        this.stopReplay();
        if (typeof onEnd === 'function') onEnd();
      }
    }, totalMs + 120);

    return true;
  }

  stopReplay() {
    this.isReplaying = false;
    if (this.replayLevelTimer) {
      clearInterval(this.replayLevelTimer);
      this.replayLevelTimer = null;
    }
    if (this.replayEndTimer) {
      clearTimeout(this.replayEndTimer);
      this.replayEndTimer = null;
    }
    for (const src of this.replaySources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // already stopped
      }
    }
    this.replaySources = [];
  }

  playTone(steps, { force = false, bandpassFreq = 0, bandpassQ = 1.5 } = {}) {
    if ((!force && (!this.beepsEnabled || this.muted)) || !this.ctx) return;
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    const base = this.ctx.currentTime;
    let outNode = this.ctx.destination;
    if (bandpassFreq > 0) {
      const filter = this.ctx.createBiquadFilter();
      filter.type = 'bandpass';
      filter.frequency.value = bandpassFreq;
      filter.Q.value = bandpassQ;
      filter.connect(this.ctx.destination);
      outNode = filter;
    }

    for (const step of steps) {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = step.type || 'sine';
      osc.frequency.setValueAtTime(step.freq, base + step.start);
      gain.gain.setValueAtTime(0.0001, base + step.start);
      gain.gain.exponentialRampToValueAtTime(step.vol || 0.09, base + step.start + (step.attack || 0.006));
      gain.gain.exponentialRampToValueAtTime(0.0001, base + step.start + step.dur);
      osc.connect(gain);
      gain.connect(outNode);
      osc.start(base + step.start);
      osc.stop(base + step.start + step.dur + 0.015);
    }
  }

  playMotorolaMdc({ force = false, variant = 'end' } = {}) {
    if ((!force && (!this.beepsEnabled || this.muted)) || !this.ctx) return;
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    // 1200-baud MSK burst approximating classic MDC-1200 preamble/ID squawk
    const bits = variant === 'start'
      ? [1, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 1, 0, 1, 0, 1, 1, 0]
      : [1, 0, 1, 0, 1, 0, 1, 1, 0, 0, 1, 0, 1, 1, 1, 0, 0, 1, 0, 1];
    const bitDur = 0.0062;
    const base = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();

    osc.type = 'square';
    filter.type = 'bandpass';
    filter.frequency.value = 1500;
    filter.Q.value = 1.8;

    let t = base;
    for (let i = 0; i < bits.length; i += 1) {
      const freq = bits[i] ? 1800 : 1200;
      osc.frequency.setValueAtTime(freq, t);
      t += bitDur;
    }

    const totalDur = bits.length * bitDur;
    gain.gain.setValueAtTime(0.0001, base);
    gain.gain.exponentialRampToValueAtTime(0.11, base + 0.004);
    gain.gain.setValueAtTime(0.11, base + totalDur - 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, base + totalDur);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(base);
    osc.stop(base + totalDur + 0.015);
  }

  playSquelchTail({ force = false, dur = 0.11, freq = 1600 } = {}) {
    if ((!force && (!this.beepsEnabled || this.muted)) || !this.ctx) return;
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    const length = Math.floor(this.ctx.sampleRate * dur);
    const buffer = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i += 1) {
      data[i] = Math.random() * 2 - 1;
    }

    const src = this.ctx.createBufferSource();
    src.buffer = buffer;

    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = freq;
    filter.Q.value = 0.9;

    const gain = this.ctx.createGain();
    const base = this.ctx.currentTime;
    gain.gain.setValueAtTime(0.12, base);
    gain.gain.exponentialRampToValueAtTime(0.0001, base + dur);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.ctx.destination);
    src.start(base);
    src.stop(base + dur + 0.01);
  }

  playPttStartBeep(toneId = 'classic_chirp', { force = false } = {}) {
    if (toneId === 'none') return;
    switch (toneId) {
      case 'motorola_mdc':
        this.playMotorolaMdc({ force, variant: 'start' });
        break;
      case 'motorola_talk_permit':
        this.playTone([
          { freq: 1200, start: 0, dur: 0.04, vol: 0.085, type: 'triangle' },
          { freq: 1600, start: 0.04, dur: 0.04, vol: 0.09, type: 'triangle' },
          { freq: 2100, start: 0.08, dur: 0.06, vol: 0.095, type: 'sine' },
        ], { force });
        break;
      case 'squelch_open':
        this.playSquelchTail({ force, dur: 0.075, freq: 1900 });
        break;
      case 'classic_chirp':
      default:
        this.playTone([
          { freq: 880, start: 0, dur: 0.055, vol: 0.08 },
          { freq: 1175, start: 0.055, dur: 0.065, vol: 0.09 },
        ], { force });
        break;
    }
  }

  playRogerBeep(toneId = 'roger_classic', { force = false } = {}) {
    if (toneId === 'none') return;
    switch (toneId) {
      case 'motorola_mdc':
        this.playMotorolaMdc({ force, variant: 'end' });
        break;
      case 'motorola_talk_permit':
        this.playTone([
          { freq: 1200, start: 0, dur: 0.045, vol: 0.085, type: 'triangle' },
          { freq: 1600, start: 0.045, dur: 0.045, vol: 0.09, type: 'triangle' },
          { freq: 2100, start: 0.09, dur: 0.072, vol: 0.095, type: 'sine' },
        ], { force });
        break;
      case 'nextel_chirp':
        this.playTone([
          { freq: 1800, start: 0, dur: 0.042, vol: 0.14, type: 'square', attack: 0.003 },
          { freq: 1800, start: 0.068, dur: 0.042, vol: 0.14, type: 'square', attack: 0.003 },
          { freq: 2400, start: 0.11, dur: 0.04, vol: 0.13, type: 'square', attack: 0.003 },
        ], { force, bandpassFreq: 2000, bandpassQ: 1.4 });
        break;
      case 'nasa_quindar':
        this.playTone([
          { freq: 2475, start: 0, dur: 0.21, vol: 0.08, type: 'sine', attack: 0.008 },
        ], { force });
        break;
      case 'kenwood_kpt':
        this.playTone([
          { freq: 1568, start: 0, dur: 0.045, vol: 0.08, type: 'sine' },
          { freq: 1175, start: 0.048, dur: 0.045, vol: 0.08, type: 'sine' },
          { freq: 880, start: 0.096, dur: 0.082, vol: 0.085, type: 'sine' },
        ], { force });
        break;
      case 'squelch_tail':
        this.playSquelchTail({ force });
        break;
      case 'roger_classic':
      default:
        this.playTone([
          { freq: 1320, start: 0, dur: 0.055, vol: 0.08 },
          { freq: 988, start: 0.065, dur: 0.09, vol: 0.07 },
        ], { force });
        break;
    }
  }

  playStatusChime() {
    this.playTone([
      { freq: 784, start: 0, dur: 0.05, vol: 0.06, type: 'sine' },
      { freq: 1046, start: 0.055, dur: 0.07, vol: 0.06, type: 'sine' },
    ]);
  }

  async previewStartTone(toneId) {
    await this.unlock();
    this.playPttStartBeep(toneId, { force: true });
  }

  async previewTone(toneId) {
    await this.unlock();
    this.playRogerBeep(toneId, { force: true });
  }

  playBusyBeep() {
    this.playTone([
      { freq: 340, start: 0, dur: 0.09, vol: 0.1, type: 'square' },
      { freq: 290, start: 0.12, dur: 0.11, vol: 0.1, type: 'square' },
    ]);
  }

  dispose() {
    this.stopTransmit();
    this.clearLastClip();
    this.resetPlayback();
    this.releaseMicrophoneOnly();
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.workletReady = false;
  }
}
