import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { isS3Configured, uploadRecordingToS3 } from './s3Client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const RECORDINGS_DIR = path.resolve(__dirname, '../data/recordings');
const SAMPLE_RATE = 16000;
const MAX_DURATION_SEC = 15 * 60; // safety cap: 15 mins

function buildWavHeader(pcmByteLength, sampleRate = SAMPLE_RATE) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmByteLength, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // PCM format
  header.writeUInt16LE(1, 22); // Mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // Byte rate
  header.writeUInt16LE(2, 32); // Block align
  header.writeUInt16LE(16, 34); // Bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcmByteLength, 40);
  return header;
}

/**
 * Lightweight time-aligned 16kHz mono PCM call recorder.
 * Mixes Client + AI audio at their real-time offsets without blocking the audio loop.
 */
export function createCallRecorder({ clientId }) {
  const startedAt = Date.now();
  const chunks = []; // { offsetSample, pcmBuffer }
  let clientCursor = 0;
  let aiCursor = 0;
  let totalSamples = 0;
  let finalized = false;

  function recordTrack(pcmBuffer, isAi) {
    if (finalized || !pcmBuffer || pcmBuffer.length < 2) return;
    const sampleCount = Math.floor(pcmBuffer.length / 2);
    const wallOffset = Math.max(
      0,
      Math.floor(((Date.now() - startedAt) / 1000) * SAMPLE_RATE)
    );

    let cursor = isAi ? aiCursor : clientCursor;
    // Snap cursor forward if there was silence > 120ms, otherwise append seamlessly
    if (wallOffset - cursor > SAMPLE_RATE * 0.12) {
      cursor = wallOffset;
    }

    if (cursor + sampleCount > MAX_DURATION_SEC * SAMPLE_RATE) return;

    chunks.push({ isAi, offsetSample: cursor, pcmBuffer: Buffer.from(pcmBuffer) });
    cursor += sampleCount;
    if (isAi) aiCursor = cursor;
    else clientCursor = cursor;
    if (cursor > totalSamples) totalSamples = cursor;
  }

  return {
    addClientPcm16k(pcmBuffer) {
      recordTrack(pcmBuffer, false);
    },
    addAiPcm16k(pcmBuffer) {
      recordTrack(pcmBuffer, true);
    },
    interruptAi() {
      const now = Math.max(0, Math.floor((Date.now() - startedAt) * SAMPLE_RATE / 1000));
      for (let i = chunks.length - 1; i >= 0; i--) {
        const c = chunks[i];
        if (!c.isAi) continue;
        if (c.offsetSample + c.pcmBuffer.length / 2 <= now) break;
        c.pcmBuffer = c.pcmBuffer.subarray(0, Math.max(0, now - c.offsetSample) * 2);
      }
      aiCursor = Math.min(aiCursor, now);
      totalSamples = Math.max(aiCursor, clientCursor);
    },
    finalize() {
      if (finalized) return null;
      finalized = true;
      this.interruptAi();
      // Skip empty/tiny recordings (< 0.5s)
      if (totalSamples < SAMPLE_RATE * 0.5) return null;

      const mixed = new Int16Array(totalSamples);
      for (const { offsetSample, pcmBuffer } of chunks) {
        const len = Math.floor(pcmBuffer.length / 2);
        for (let i = 0; i < len && offsetSample + i < totalSamples; i++) {
          const s = pcmBuffer.readInt16LE(i * 2);
          const sum = mixed[offsetSample + i] + s;
          mixed[offsetSample + i] = Math.max(-32768, Math.min(32767, sum));
        }
      }

      if (!fs.existsSync(RECORDINGS_DIR)) {
        fs.mkdirSync(RECORDINGS_DIR, { recursive: true });
      }
      const filename = `call_${clientId}_${startedAt}.wav`;
      const outPath = path.join(RECORDINGS_DIR, filename);
      const pcmOut = Buffer.from(mixed.buffer, mixed.byteOffset, mixed.byteLength);
      const wav = Buffer.concat([buildWavHeader(pcmOut.length), pcmOut]);
      fs.writeFileSync(outPath, wav);

      if (isS3Configured()) {
        uploadRecordingToS3(filename, wav)
          .then((s3Key) => {
            if (s3Key && fs.existsSync(outPath)) {
              fs.unlinkSync(outPath);
            }
          })
          .catch((err) => {
            console.error('[S3] Recording upload failed (kept local copy):', err.message);
          });
      }

      return filename;
    },
  };
}

export function getRecordingPath(filename) {
  const safeName = path.basename(String(filename || ''));
  if (!safeName.endsWith('.wav')) return null;
  const full = path.join(RECORDINGS_DIR, safeName);
  return fs.existsSync(full) ? full : null;
}
