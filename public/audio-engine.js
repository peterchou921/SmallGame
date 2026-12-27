const TARGET_SAMPLE_RATE = 16000;
const FRAME_SAMPLES = 640; // 40ms at 16kHz
const PACKET_TYPE_AUDIO = 0x01;
const BIAS = 0x84;
const CLIP = 32635;
const SEG_END = [0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff, 0x1fff, 0x3fff, 0x7fff];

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
    this.receiveGain.gain.value = this.muted ? 0 : 1;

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

  setBeepsEnabled(enabled) {
    this.beepsEnabled = Boolean(enabled);
  }

  setRadioFilterEnabled(enabled) {
    this.radioFilterEnabled = Boolean(enabled);
    this.applyFilterState();
  }

  setMuted(muted) {
    this.muted = Boolean(muted);
    if (this.receiveGain && this.ctx) {
      this.receiveGain.gain.setTargetAtTime(this.muted ? 0 : 1, this.ctx.currentTime, 0.015);
    }
  }

  async ensureMicrophone() {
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
              const level = Math.min(255, Math.round(rms * 680));
              this.emitEncodedFrame(this.fbFrame.slice(), level);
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
      // Adaptive initial jitter buffer lead
      this.nextPlayTime = now + 0.08;
    } else if (this.nextPlayTime - now > 0.35) {
      // Prevent runaway playback latency after network burst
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

  playTone(steps) {
    if (!this.beepsEnabled || !this.ctx || this.muted) return;
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    const base = this.ctx.currentTime;
    for (const step of steps) {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = step.type || 'sine';
      osc.frequency.setValueAtTime(step.freq, base + step.start);
      gain.gain.setValueAtTime(0.0001, base + step.start);
      gain.gain.exponentialRampToValueAtTime(step.vol || 0.09, base + step.start + 0.008);
      gain.gain.exponentialRampToValueAtTime(0.0001, base + step.start + step.dur);
      osc.connect(gain);
      gain.connect(this.ctx.destination);
      osc.start(base + step.start);
      osc.stop(base + step.start + step.dur + 0.01);
    }
  }

  playPttStartBeep() {
    this.playTone([
      { freq: 880, start: 0, dur: 0.055, vol: 0.08 },
      { freq: 1175, start: 0.055, dur: 0.065, vol: 0.09 },
    ]);
  }

  playRogerBeep() {
    this.playTone([
      { freq: 1320, start: 0, dur: 0.055, vol: 0.08 },
      { freq: 988, start: 0.065, dur: 0.09, vol: 0.07 },
    ]);
  }

  playBusyBeep() {
    this.playTone([
      { freq: 340, start: 0, dur: 0.09, vol: 0.1, type: 'square' },
      { freq: 290, start: 0.12, dur: 0.11, vol: 0.1, type: 'square' },
    ]);
  }

  dispose() {
    this.stopTransmit();
    this.resetPlayback();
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
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
    this.workletReady = false;
  }
}
