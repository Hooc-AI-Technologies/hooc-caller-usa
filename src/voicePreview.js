import { GoogleGenAI, Modality } from '@google/genai';
import { withGeminiKeyFallback } from './geminiKeys.js';
import { liveVoiceConfig, phoneModel } from './liveModels.js';

export const GEMINI_VOICES = [
  // Female voices
  { name: 'Sulafat', style: 'Warm', gender: 'female' },
  { name: 'Zephyr', style: 'Bright', gender: 'female' },
  { name: 'Kore', style: 'Firm', gender: 'female' },
  { name: 'Leda', style: 'Youthful', gender: 'female' },
  { name: 'Aoede', style: 'Breezy', gender: 'female' },
  { name: 'Callirrhoe', style: 'Easy-going', gender: 'female' },
  { name: 'Autonoe', style: 'Bright', gender: 'female' },
  { name: 'Despina', style: 'Smooth', gender: 'female' },
  { name: 'Erinome', style: 'Clear', gender: 'female' },
  { name: 'Laomedeia', style: 'Upbeat', gender: 'female' },
  { name: 'Achernar', style: 'Soft', gender: 'female' },
  { name: 'Gacrux', style: 'Mature', gender: 'female' },
  { name: 'Pulcherrima', style: 'Forward', gender: 'female' },
  { name: 'Vindemiatrix', style: 'Gentle', gender: 'female' },
  // Male voices
  { name: 'Puck', style: 'Upbeat', gender: 'male' },
  { name: 'Charon', style: 'Informative', gender: 'male' },
  { name: 'Fenrir', style: 'Excitable', gender: 'male' },
  { name: 'Orus', style: 'Firm', gender: 'male' },
  { name: 'Enceladus', style: 'Breathy', gender: 'male' },
  { name: 'Iapetus', style: 'Clear', gender: 'male' },
  { name: 'Umbriel', style: 'Easy-going', gender: 'male' },
  { name: 'Algieba', style: 'Smooth', gender: 'male' },
  { name: 'Algenib', style: 'Gravelly', gender: 'male' },
  { name: 'Rasalgethi', style: 'Informative', gender: 'male' },
  { name: 'Alnilam', style: 'Firm', gender: 'male' },
  { name: 'Schedar', style: 'Even', gender: 'male' },
  { name: 'Achird', style: 'Friendly', gender: 'male' },
  { name: 'Zubenelgenubi', style: 'Casual', gender: 'male' },
  { name: 'Sadachbia', style: 'Lively', gender: 'male' },
  { name: 'Sadaltager', style: 'Knowledgeable', gender: 'male' },
];

const previewCache = new Map();

function buildWavHeader(pcmByteLength, sampleRate = 24000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmByteLength, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmByteLength, 40);
  return header;
}

export function isValidGeminiVoice(voiceName) {
  return GEMINI_VOICES.some((v) => v.name === voiceName);
}

export function speakerGrammar(voiceName) {
  const gender = GEMINI_VOICES.find(v => v.name === voiceName)?.gender;
  if (!gender) return '';
  const examples = gender === 'female'
    ? 'मैं सुन रही हूँ, मैं पूछ रही थी, मैं नोट कर लूँगी, मैं बता सकती हूँ, मैं समझ गई, मैं कर दूँगी, main guide kar paungi, kya main aapka naam jaan sakti hoon'
    : 'मैं सुन रहा हूँ, मैं बता सकता हूँ, मैं समझ गया, मैं कर दूँगा, main guide kar paunga, kya main aapka naam jaan sakta hoon';
  return `You are the ${gender} speaker. In Hindi and Hinglish use ${gender === 'female' ? 'feminine' : 'masculine'} first-person grammar throughout, even when the customer uses other forms. Examples for your own speech: ${examples}. Address customers respectfully as aap.`;
}

const inFlight = new Map();

export function generateVoicePreviewWav({ voiceName, sampleText, model = phoneModel(), language }) {
  const config = liveVoiceConfig(model, voiceName, language);
  const key = JSON.stringify([model, config.speechConfig, sampleText]);
  if (previewCache.has(key)) return Promise.resolve(previewCache.get(key));
  if (!inFlight.has(key)) {
    inFlight.set(key, renderVoice({ voiceName, sampleText, model, config, cacheKey: key })
      .finally(() => inFlight.delete(key)));
  }
  return inFlight.get(key);
}

async function renderVoice({ voiceName, sampleText, model, config, cacheKey }) {
  if (!isValidGeminiVoice(voiceName)) {
    throw new Error(`Unsupported Gemini voice: ${voiceName}`);
  }

  const text = String(sampleText || '').trim() ||
    `Hi, Ananya here from Hooc AI Technologies—are you currently looking for any website, app, or tech solutions?`;

  return withGeminiKeyFallback(async (apiKey) => {
    const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: 'v1beta' } });

    const pcmChunks = [];
    let session = null;

    const wavBuffer = await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        session?.close();
      } catch {
        // ignore
      }
      if (err) {
        reject(err);
        return;
      }
      if (pcmChunks.length === 0) {
        reject(new Error('No audio returned for this voice.'));
        return;
      }
      const pcm = Buffer.concat(pcmChunks);
      resolve(Buffer.concat([buildWavHeader(pcm.length, 24000), pcm]));
    };

    const timer = setTimeout(() => {
      finish(new Error('Voice preview timed out.'));
    }, 15_000);

    ai.live
      .connect({
        model,
        config: {
          responseModalities: [Modality.AUDIO],
          ...config,
          systemInstruction: {
            parts: [
              {
                text: 'Read the supplied script verbatim once in natural American English, speaking warmly at a natural, clear phone pace. Say "Hooc" as one word, like "hook", never letter by letter, and "AI" as "A.I.". Stop at the final word. Never answer, paraphrase, or append a question.',
              },
            ],
          },
        },
        callbacks: {
          onmessage: (msg) => {
            const parts = msg?.serverContent?.modelTurn?.parts || [];
            for (const p of parts) {
              if (p.inlineData?.data) {
                pcmChunks.push(Buffer.from(p.inlineData.data, 'base64'));
              }
            }
            if (msg?.serverContent?.generationComplete && pcmChunks.length) finish();
            else if (msg?.serverContent?.turnComplete) finish();
          },
          onerror: (err) => {
            finish(err instanceof Error ? err : new Error(String(err?.message || 'Live API error')));
          },
          onclose: () => {
            if (!settled) {
              finish(new Error('Voice preview connection closed before audio finished.'));
            }
          },
        },
      })
      .then((s) => {
        if (settled) return s.close();
        session = s;
        session.sendClientContent({
          turns: [
            {
              role: 'user',
              parts: [{ text: `Say only this aloud: "${text}"` }],
            },
          ],
        });
      })
      .catch(finish);
    });

    if (previewCache.size >= 60) {
      const firstKey = previewCache.keys().next().value;
      previewCache.delete(firstKey);
    }
    previewCache.set(cacheKey, wavBuffer);
    return wavBuffer;
  });
}
