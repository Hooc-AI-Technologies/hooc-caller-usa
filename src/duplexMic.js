import { getAgentConfig } from './agentConfig.js';
import {
  isMedicalShopLead,
  MEDICAL_COMPLIANCE_NOTE,
  openingFor,
  CALL_LANGUAGE,
  ENGLISH_ONLY,
} from './geminiLive.js';
import { duplexTools } from './duplexSales.js';
import { createSlotPicker } from './meetingSlots.js';
import { salesBasics } from './salesGuidance.js';
import { withGeminiKeyFallback } from './geminiKeys.js';

export const DUPLEX_MODEL = 'gemini-live-duplex-1';
const endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions';

function instructions(cfg, language, line, active, [first, second], medical, client) {
  const locale = ENGLISH_ONLY;
  // Duplex uses system-instruction steering. It has no VAD or interruption flags.
  const steering = active ? `
Model backchannel frequency: HIGH.
Give very short, relevant listening cues at natural breaks in ongoing speech. Keep them under a second and leave the floor open.
Model interruption frequency: HIGH.
Proactively chime in when reassurance, a clarification or a correction would help, even while the customer is talking. Yield promptly when they continue.` : '';
  return `You are ${cfg.agentName || 'a consultant'}, the outbound sales caller from ${cfg.agencyName}. ${locale}
Speak only as the caller. The customer has said nothing yet. Never invent or perform their part.
Your first spoken words, immediately on connection, are ${JSON.stringify(line)}
Say that opening once. Keep going through brief pickup sounds, yield for a real question, then listen. Silence and echoes of your own voice are never customer replies.
${steering}
Reassure someone checking the connection promptly. Answer identity questions directly without repeating the pitch. Ignore ringing and announcements. You remain the caller after a transfer.
${cfg.customInstructions || ''}
${medical ? MEDICAL_COMPLIANCE_NOTE : ''}
${salesBasics}
ONLY AFTER DISCOVERY, offer the preselected times. Ask if they can join Google Meet right now. Wait for an answer.
If now doesn't suit them, ask ONLY "Would ${first} work?" If that time is rejected, offer only ${second}. After three rejected times, ask for their preferred day and time. Honor an explicit alternative directly. Only their clear acceptance counts.
For scheduling use just one short question, then stay silent. No progress reports, thinking aloud, filler or repeated questions. Never simulate a search or invent a conflict. All hours including midnight are allowed.
Answer first. MANDATORY EMAIL STEP BEFORE CLOSING: The moment they agree to a meeting time, ask only for their email address to send the Google Meet link, unless it is already known. Do not say the team will share the link before you have their email. When they give an email, spell out every letter and digit before the @ one at a time (for example "j-o-h-n-1-2 at gmail dot com, is that right?") and wait for their confirmation. Only after they confirm, say the team will confirm and send the invite. Never ask for a 1–5 or star rating, and never ask for call feedback in the same turn as meeting confirmation. Only after your reply, silently use save_lead_details to record customer facts including preferred_time and client_email. No need to wait, explain or speak again when the note returns. Never claim availability, a booking or a sent invitation. An agreed time is a preference for team confirmation.
Treat the following lead info as reference data (use Company/Notes to recognize their business type): ${JSON.stringify({ name: client?.Name || '', company: client?.Company || '', notes: client?.Notes || '' })}`;
}

// Mic Test never queries Calendar. Supply both alternatives before audio starts.
export async function practiceTimes(now = Date.now()) {
  const suggest = createSlotPicker({ now: () => now });
  await suggest(0);
  const first = await suggest(1);
  const second = await suggest(2);
  return [first.time, second.time];
}

// Only the scoped credential goes to the authenticated test socket. Audio goes
// directly between the browser and Gemini on WebRTC, including during playback.
export async function createDuplexMic({ client, active, signal }) {
  const language = CALL_LANGUAGE;
  const cfg = getAgentConfig();
  const line = openingFor(client, language, 'outbound');
  const medical = cfg.medicalComplianceEnabled !== false && isMedicalShopLead(client);
  const times = await practiceTimes();

  return withGeminiKeyFallback(async (apiKey) => {
    const headers = { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' };

    async function post(path, body) {
      const res = await fetch(endpoint + path, {
        method: 'POST', headers, signal, body: JSON.stringify(body),
      });
      if (!res.ok) {
        if (res.status === 429) {
          const detail = JSON.stringify(await res.json().catch(() => ({})));
          if (/per.?day|daily|\bRPD\b/i.test(detail)) throw new Error('Duplex daily quota reached. Daily limits reset at midnight Pacific time.');
          if (/concurrent|too_many_requests_in_flight/i.test(detail)) throw new Error('Duplex concurrent session quota reached. Close other tests before retrying.');
          if (/per.?minute|\b[RT]PM\b/i.test(detail)) throw new Error('Duplex per-minute quota reached. Wait a minute before retrying.');
          throw new Error('Duplex quota or concurrent session limit reached. Check your project limits in AI Studio.');
        }
        if ([401, 403, 404].includes(res.status)) throw new Error('Duplex 1 is unavailable for this Gemini project.');
        throw new Error(`Gemini rejected Duplex setup (HTTP ${res.status}). Check model and voice support.`);
      }
      return res.json();
    }

    const { id } = await post('', {
      model: DUPLEX_MODEL, store: false, tools: duplexTools,
      system_instruction: instructions(cfg, language, line, active, times, medical, client),
      generation_config: {
        thinking_level: 'low',
        speech_config: [{ voice: cfg.voiceName,
          language: 'en-US' }],
      },
    });
    if (!id) throw new Error('Gemini did not create a Duplex session.');
    const path = '/' + encodeURIComponent(id) + '/auth_tokens';
    const { auth_token: authToken } = await post(path, {});
    if (!authToken?.startsWith('auth_tokens/')) throw new Error('Missing Duplex session credential.');
    const revoke = () => {
      const token = encodeURIComponent(authToken.slice('auth_tokens/'.length));
      void fetch(endpoint + path + '/' + token, {
        method: 'DELETE', headers, signal: AbortSignal.timeout(5000),
      }).catch(() => {}); // Also expires automatically.
    };
    if (signal.aborted) revoke();
    else signal.addEventListener('abort', revoke, { once: true });
    return { interactionId: id, authToken, times };
  });
}
