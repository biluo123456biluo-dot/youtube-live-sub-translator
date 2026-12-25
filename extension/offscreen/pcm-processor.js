/**
 * AudioWorkletProcessor: mixes multichannel tab audio to mono, downsamples cleanly
 * from AudioContext sampleRate (48kHz / 44.1kHz) to 16kHz Int16 PCM in 100ms frames.
 */
const TARGET_SAMPLE_RATE = 16000;
const CHUNK_SAMPLES = 1600; // 100ms @ 16kHz

class PcmDownsamplerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._ratio = sampleRate / TARGET_SAMPLE_RATE;
    this._pos = 0;
    this._sum = 0;
    this._count = 0;
    this._out = new Int16Array(CHUNK_SAMPLES);
    this._outIdx = 0;
    this._rmsSq = 0;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) {
      return true;
    }

    const numChannels = input.length;
    const ch0 = input[0];
    if (!ch0 || ch0.length === 0) {
      return true;
    }

    const frameLen = ch0.length;
    for (let i = 0; i < frameLen; i++) {
      let sample = ch0[i];
      if (numChannels > 1) {
        for (let c = 1; c < numChannels; c++) {
          sample += input[c][i];
        }
        sample /= numChannels;
      }

      this._sum += sample;
      this._count += 1;
      this._pos += 1;

      if (this._pos >= this._ratio) {
        const avg = this._sum / this._count;
        const clamped = avg > 1 ? 1 : avg < -1 ? -1 : avg;
        this._out[this._outIdx++] = clamped < 0 ? clamped * 32768 : clamped * 32767;
        this._rmsSq += clamped * clamped;

        this._pos -= this._ratio;
        this._sum = 0;
        this._count = 0;

        if (this._outIdx >= CHUNK_SAMPLES) {
          const rms = Math.sqrt(this._rmsSq / CHUNK_SAMPLES);
          const payload = this._out.buffer;
          this.port.postMessage({ pcm: payload, rms }, [payload]);
          this._out = new Int16Array(CHUNK_SAMPLES);
          this._outIdx = 0;
          this._rmsSq = 0;
        }
      }
    }

    return true;
  }
}

registerProcessor('pcm-downsampler', PcmDownsamplerProcessor);
