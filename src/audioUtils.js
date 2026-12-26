/**
 * Pure JS G.711 mu-law <-> 16-bit PCM conversion and linear resampling.
 * Twilio Media Streams uses 8kHz mu-law (PCMU).
 * Gemini Live API expects 16kHz PCM16 input and returns 24kHz PCM16 output.
 */

const MULAW_BIAS = 0x84;
const MULAW_CLIP = 32635;

// Precompute mu-law byte (0..255) -> signed 16-bit PCM sample
const MULAW_TO_PCM_TABLE = new Int16Array(256);
for (let i = 0; i < 256; i++) {
  let mulaw = ~i & 0xff;
  const sign = mulaw & 0x80;
  const exponent = (mulaw >> 4) & 0x07;
  const mantissa = mulaw & 0x0f;
  let sample = ((mantissa << 3) + MULAW_BIAS) << exponent;
  sample -= MULAW_BIAS;
  MULAW_TO_PCM_TABLE[i] = sign !== 0 ? -sample : sample;
}

function linearToMulawSample(sample) {
  let sign = 0;
  if (sample < 0) {
    sign = 0x80;
    sample = -sample;
  }
  if (sample > MULAW_CLIP) sample = MULAW_CLIP;
  sample += MULAW_BIAS;

  let exponent = 7;
  for (let expMask = 0x4000; (sample & expMask) === 0 && exponent > 0; exponent--, expMask >>= 1) {}

  const mantissa = (sample >> (exponent + 3)) & 0x0f;
  const mulawByte = ~(sign | (exponent << 4) | mantissa) & 0xff;
  return mulawByte;
}

export function mulawToPcm16(mulawBuffer) {
  const pcmBuffer = Buffer.allocUnsafe(mulawBuffer.length * 2);
  for (let i = 0; i < mulawBuffer.length; i++) {
    pcmBuffer.writeInt16LE(MULAW_TO_PCM_TABLE[mulawBuffer[i]], i * 2);
  }
  return pcmBuffer;
}

export function pcm16ToMulaw(pcmBuffer) {
  const sampleCount = Math.floor(pcmBuffer.length / 2);
  const mulawBuffer = Buffer.allocUnsafe(sampleCount);
  for (let i = 0; i < sampleCount; i++) {
    const sample = pcmBuffer.readInt16LE(i * 2);
    mulawBuffer[i] = linearToMulawSample(sample);
  }
  return mulawBuffer;
}

export function resamplePcm16(pcmBuffer, fromRate, toRate) {
  if (fromRate === toRate) return pcmBuffer;
  const inputSamples = Math.floor(pcmBuffer.length / 2);
  if (inputSamples === 0) return Buffer.alloc(0);

  const ratio = fromRate / toRate;
  const outputSamples = Math.max(1, Math.floor(inputSamples / ratio));
  const out = Buffer.allocUnsafe(outputSamples * 2);

  for (let i = 0; i < outputSamples; i++) {
    const srcPos = i * ratio;
    const idx = Math.floor(srcPos);
    const frac = srcPos - idx;
    const s0 = pcmBuffer.readInt16LE(Math.min(idx, inputSamples - 1) * 2);
    const s1 = pcmBuffer.readInt16LE(Math.min(idx + 1, inputSamples - 1) * 2);
    const interpolated = Math.round(s0 + (s1 - s0) * frac);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, interpolated)), i * 2);
  }
  return out;
}

export function twilioMulawToGeminiPcm16(mulawBase64) {
  const mulawBuf = Buffer.from(mulawBase64, 'base64');
  const pcm8k = mulawToPcm16(mulawBuf);
  return resamplePcm16(pcm8k, 8000, 16000);
}

// 24 kHz -> 8 kHz with a low-pass filter first. Plain linear interpolation
// folds 4-12 kHz speech energy back into the phone band, which sounds like
// harsh crackle. Windowed-sinc FIR, cutoff 3.6 kHz, 25 taps.
const DECIMATE_TAPS = (() => {
  const n = 25, mid = (n - 1) / 2, fc = 3600 / 24000;
  const taps = [];
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const x = i - mid;
    const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
    const win = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
    taps.push(sinc * win);
    sum += sinc * win;
  }
  return taps.map(t => t / sum);
})();

// Streaming 24 kHz -> 8 kHz decimator. Keeps filter history and leftover
// samples between chunks, so chunk boundaries never click and tiny chunks
// are carried over instead of producing empty output.
export function createDownsampler24kTo8k() {
  const taps = DECIMATE_TAPS.length;
  let history = new Float64Array(0); // trailing input samples not yet consumed
  return function downsample(pcmBuffer) {
    const n = Math.floor(pcmBuffer.length / 2);
    const buf = new Float64Array(history.length + n);
    buf.set(history);
    for (let i = 0; i < n; i++) buf[history.length + i] = pcmBuffer.readInt16LE(i * 2);
    const outputSamples = buf.length >= taps ? Math.floor((buf.length - taps) / 3) + 1 : 0;
    const out = Buffer.allocUnsafe(outputSamples * 2);
    for (let o = 0; o < outputSamples; o++) {
      let acc = 0;
      for (let t = 0; t < taps; t++) acc += DECIMATE_TAPS[t] * buf[o * 3 + t];
      out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(acc))), o * 2);
    }
    history = buf.slice(outputSamples * 3);
    return out;
  };
}

// Returns '' when there is not enough audio yet. Callers must skip sending then:
// Twilio closes the stream (error 31951) on an empty media payload.
export function createTwilioOutputConverter() {
  const downsample = createDownsampler24kTo8k();
  return pcm24kBuffer => {
    const pcm8k = downsample(pcm24kBuffer);
    return pcm8k.length ? pcm16ToMulaw(pcm8k).toString('base64') : '';
  };
}

export function geminiPcm24kToTwilioMulawBase64(pcm24kBuffer) {
  const pcm8k = resamplePcm16(pcm24kBuffer, 24000, 8000);
  return pcm16ToMulaw(pcm8k).toString('base64');
}
