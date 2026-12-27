const BIAS = 0x84;
const CLIP = 32635;
const SEG_END = [0xff, 0x1ff, 0x3ff, 0x7ff, 0xfff, 0x1fff, 0x3fff, 0x7fff];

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

class PcmCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.targetSampleRate = opts.targetSampleRate || 16000;
    this.frameSamples = opts.frameSamples || 640;
    this.ratio = sampleRate / this.targetSampleRate;
    this.active = false;
    this.noiseGateThreshold = 0;
    this.inputCursor = 0;
    this.prevSample = 0;
    this.frameBuf = new Uint8Array(this.frameSamples);
    this.frameOffset = 0;
    this.sumSquares = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'set-active') {
        const nextActive = Boolean(msg.active);
        if (nextActive && !this.active) {
          this.frameOffset = 0;
          this.sumSquares = 0;
          this.inputCursor = 0;
          this.prevSample = 0;
        }
        this.active = nextActive;
      } else if (msg.type === 'set-noise-gate') {
        this.noiseGateThreshold = typeof msg.threshold === 'number' && msg.threshold > 0 ? msg.threshold : 0;
      }
    };
  }

  process(inputs) {
    if (!this.active) return true;
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;

    const channel = input[0];
    const len = channel.length;

    while (this.inputCursor < len) {
      const idx = Math.floor(this.inputCursor);
      const frac = this.inputCursor - idx;
      const s0 = idx === 0 ? this.prevSample : channel[idx - 1];
      const s1 = channel[idx];
      const interpolated = s0 + (s1 - s0) * frac;

      this.sumSquares += interpolated * interpolated;
      this.frameBuf[this.frameOffset] = linearToMulaw(interpolated);
      this.frameOffset += 1;

      if (this.frameOffset >= this.frameSamples) {
        const rms = Math.sqrt(this.sumSquares / this.frameSamples);
        let out;
        let level;
        if (this.noiseGateThreshold > 0 && rms < this.noiseGateThreshold) {
          out = new Uint8Array(this.frameSamples);
          out.fill(0xff); // G.711 mu-law silence
          level = 0;
        } else {
          out = this.frameBuf.slice();
          level = Math.min(255, Math.round(rms * 680));
        }
        this.port.postMessage({ buffer: out.buffer, level }, [out.buffer]);
        this.frameOffset = 0;
        this.sumSquares = 0;
      }

      this.inputCursor += this.ratio;
    }

    this.inputCursor -= len;
    this.prevSample = channel[len - 1];
    return true;
  }
}

registerProcessor('pcm-capture-processor', PcmCaptureProcessor);
