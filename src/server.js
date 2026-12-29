import 'dotenv/config';
import { getGeminiApiKeys, hasGeminiApiKey } from './geminiKeys.js';
import { randomUUID } from 'node:crypto';
import { createInputQueue } from './media.js';
import http from 'http';
import path from 'path';
import express from 'express';
import multer from 'multer';
import { WebSocketServer, WebSocket } from 'ws';
import { excelStore } from './excelStore.js';
import { normalizeImportedPhone } from './phone.js';
import {
  appendCallMemory,
  getAllCallMemory,
  getCallMemory,
  initCallMemoryFromMongo,
} from './callMemory.js';
import {
  dispatchCallCompletedWebhook,
  getApiConfig,
  initApiConfigFromMongo,
  regenerateApiKey,
  setCallWebhook,
  updateApiConfig,
  verifyApiKeyRequest,
} from './apiConfig.js';
import {
  initMongo,
  loadSettingFromMongo,
  saveSettingToMongo,
} from './mongoStore.js';
import {
  GEMINI_VOICES,
  generateVoicePreviewWav,
  isValidGeminiVoice,
} from './voicePreview.js';
import {
  getAgentConfig,
  initAgentConfigFromMongo,
  resetAgentConfig,
  updateAgentConfig,
} from './agentConfig.js';
import { callScheduler } from './callScheduler.js';
import { buildCallReport } from './reports.js';
import { createCallRecorder, getRecordingPath } from './callRecorder.js';
import { isS3Configured, getRecordingSignedUrl } from './s3Client.js';
import { createGeminiLiveCallSession, prepareOpening } from './geminiLive.js';
import { createDuplexMic, DUPLEX_MODEL } from './duplexMic.js';
import { createDuplexPractice } from './duplexSales.js';
import { FLASH_LIVE, GEMINI_4_LIVE, phoneModel } from './liveModels.js';
import {
  twilioMulawToGeminiPcm16,
  createTwilioOutputConverter,
  resamplePcm16,
} from './audioUtils.js';
import {
  isTwilioConfigured,
  placeTwilioCall,
  hangupTwilioCall,
  buildStreamTwiml,
  placeManualAgentCall,
  buildManualBridgeTwiml,
} from './twilioClient.js';
import {
  isPlivoConfigured,
  placePlivoCall,
  hangupPlivoCall,
  buildPlivoStreamXml,
  placePlivoManualAgentCall,
  buildPlivoManualBridgeXml,
} from './plivoClient.js';
import {
  clearSessionCookie,
  createSessionToken,
  getAuthenticatedUser,
  requireAuth,
  setSessionCookie,
  verifyCredentials,
} from './auth.js';

const PORT = Number(process.env.PORT || 3001);
const app = express();
app.set('trust proxy', 1);
const upload = multer({ storage: multer.memoryStorage() });

const ALLOWED_ORIGINS = new Set(
  [
    'https://aisalesagent.hoocaitechnologies.com',
    'http://aisalesagent.hoocaitechnologies.com',
    'http://localhost:3000',
    'http://127.0.0.1:3000',
    process.env.FRONTEND_URL,
    process.env.PUBLIC_URL,
    ...(process.env.CORS_ORIGINS || '').split(','),
  ]
    .map((s) => String(s || '').trim().replace(/\/+$/, ''))
    .filter(Boolean)
);

app.use((req, res, next) => {
  const origin = String(req.headers.origin || '').trim().replace(/\/+$/, '');
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader(
      'Access-Control-Allow-Methods',
      'GET, POST, PUT, PATCH, DELETE, OPTIONS'
    );
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Content-Type, Authorization, X-API-Key'
    );
  }
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  return next();
});

app.use(express.json());
app.use(express.urlencoded({ extended: false }));
app.use(
  express.static(path.resolve('public'), {
    etag: false,
    lastModified: false,
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'no-store');
    },
  })
);

const server = http.createServer(app);

// WebSocket servers (routed manually on HTTP upgrade)
const dashboardWss = new WebSocketServer({ noServer: true });
const twilioWss = new WebSocketServer({ noServer: true });
const plivoWss = new WebSocketServer({ noServer: true });
const browserTestWss = new WebSocketServer({ noServer: true });
const monitorWss = new WebSocketServer({ noServer: true });

// clientId (string) -> Set<WebSocket> for live audio listen-in
const liveMonitors = new Map();

function broadcastLiveAudio(clientId, trackByte, pcm16kBuffer) {
  const key = String(clientId || '');
  const listeners = liveMonitors.get(key);
  if (!listeners || listeners.size === 0 || !pcm16kBuffer?.length) return;

  const frame = Buffer.allocUnsafe(1 + pcm16kBuffer.length);
  frame[0] = trackByte; // 1 = Client, 2 = AI
  pcm16kBuffer.copy(frame, 1);

  for (const ws of listeners) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(frame, { binary: true });
    }
  }
}

const activeCallSessions = new Map();
const phoneKey = phone => String(phone || '').replace(/\D/g, '').slice(-10);

// Manual (human, no AI) calls: clientId -> { token, client, agentPhone, sid, startedAt, answeredAt, dial, timer }
const manualCalls = new Map();
const MANUAL_STATUS = 'Manual Call';

function isBusy(client) {
  return activeCallSessions.has(Number(client.id)) || manualCalls.has(Number(client.id)) ||
    [...activeCallSessions.values(), ...manualCalls.values()]
      .some(a => phoneKey(a.client.Phone) === phoneKey(client.Phone));
}

function findAttempt(id, token, provider) {
  const a = activeCallSessions.get(Number(id));
  return a && a.token === token && a.provider === provider ? a : null;
}

function begin(client, provider, _language, direction = 'outbound', micModel) {
  const language = 'en'; // English only (US market), whatever the caller or dashboard requested
  if (isBusy(client)) throw new Error('This number already has an active call.');
  const test = provider === 'browser';
  const a = {
    token: randomUUID(), client, provider, direction, language, test,
    metrics: { startedAt: Date.now(), transfers: 0, reconnects: 0, playbackTimeouts: 0 },
    abort: new AbortController(), lines: [], patch: {},
  };
  activeCallSessions.set(client.id, a);
  a.log = (speaker, text) => {
    if (a.done) return;
    const prefix = speaker === 'client' ? 'Client: ' : speaker === 'ai' ? 'AI: ' : '[System] ';
    if (speaker !== 'system' && a.lines.at(-1)?.startsWith(prefix)) a.lines[a.lines.length - 1] += text;
    else a.lines.push(prefix + text);
    broadcastDashboard({ type: 'transcript', clientId: client.id, speaker, text });
  };
  if (!test || micModel !== DUPLEX_MODEL) {
    a.opening = prepareOpening(client, language, direction, test && micModel ? micModel : phoneModel());
  }
  if (!test) {
    callScheduler.markCallStarted(client, provider);
    excelStore.updateClient(client.id, { Status: 'Calling' });
    a.startTimer = setTimeout(() => terminate(a, 'Failed', 'No media stream received'), 95000);
  }
  return a;
}

function finish(a, status, reason) {
  if (!a || a.done) return;
  const { client, metrics } = a;
  const human = a.live?.human;
  if (!status) {
    if (a.live?.state === 'transfer') status = 'No Answer';
    else if (a.live?.state === 'hold') status = 'On Hold';
    else if (!a.live) status = 'Failed';
    else status = human ? 'Completed' : 'No Response';
  }
  a.log('system', 'Call ended: ' + status + (reason ? ' — ' + reason : ''));
  a.done = true;
  for (const timer of [a.startTimer, a.setupTimer, a.maxTimer]) clearTimeout(timer);
  a.input?.stop();
  a.abort.abort();
  a.live?.close();
  if (a.ws?.readyState === WebSocket.OPEN) a.ws.close();
  activeCallSessions.delete(client.id);
  for (const ws of liveMonitors.get(String(client.id)) || []) ws.close();
  if (a.test) return;
  metrics.durationMs = Date.now() - metrics.startedAt;
  const transcript = a.lines.join('\n');
  const lastWords = a.lines.filter(l => l.startsWith('Client: ')).slice(-2).join(' ').slice(-350);
  const summary = a.patch.Call_Summary || [reason || status, lastWords].filter(Boolean).join(' — ');
  const lastCalled = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  const patch = { Status: status, Last_Called: lastCalled, Call_Summary: summary };
  const snapshot = { ...client, ...a.patch, ...patch };
  let recordingFile;
  try { recordingFile = a.recorder?.finalize(); } catch (err) { console.error('Recording failed', err.message); }
  try {
    appendCallMemory(client.Phone, {
      attemptId: a.token, clientName: snapshot.Name, clientId: client.id, timestamp: lastCalled,
      status, reason, provider: a.provider, direction: a.direction, metrics, summary, transcript,
      recordingFile, interested: a.patch.Interested || '', service: a.patch.Service_Type || '',
      meetingBooked: Boolean(a.patch.Meeting_Link),
      lead: Object.fromEntries(['Name', 'Phone', 'Email', 'Company', 'Interested', 'Service_Type',
        'Budget', 'Timeline', 'Callback_Time', 'Meeting_Time', 'Meeting_Link', 'Requirements']
        .map(key => [key, snapshot[key] || ''])),
    });
  } catch (err) {
    console.error('[History] Could not save call:', err.message);
  }
  broadcastDashboard({
    type: 'callEnded', clientId: client.id, attemptId: a.token, status, reason,
    recordingFile: recordingFile || null, durationMs: metrics.durationMs,
  });
  try {
    excelStore.updateClient(client.id, patch);
    dispatchCallCompletedWebhook({ client: snapshot, summary, transcript });
  } finally {
    callScheduler.markCallEnded(client.id, { failed: status === 'Failed' });
  }
}

async function requestHangup(a) {
  if (a.dialing) await a.dialing;
  if (a.done || a.test || a.preparing) return;
  if (!a.callUuid && !a.requestUuid) throw new Error('Waiting for provider call ID');
  if (a.provider === 'twilio') await hangupTwilioCall(a.callUuid, !a.answered);
  else if (!await hangupPlivoCall(a.callUuid || a.requestUuid, !a.callUuid)) {
    throw new Error('Plivo hangup not confirmed');
  }
}

async function terminate(a, status, reason, manual = false) {
  if (a.done) return;
  if (a.ending) {
    if (manual) throw new Error('Hangup already in progress');
    return;
  }
  a.ending = { status, reason };
  try {
    await requestHangup(a);
  } catch (err) {
    if (a.done) return;
    a.log('system', 'Provider hangup failed: ' + err.message);
    if (manual) { a.ending = null; throw err; }
    status = 'Failed';
    reason = 'Provider hangup unconfirmed. ' + reason;
  }
  finish(a, status, reason);
}

function getActiveTelephonyProvider() {
  const pref = (process.env.TELEPHONY_PROVIDER || '').toLowerCase();
  if (pref === 'plivo' && isPlivoConfigured()) return 'plivo';
  if (pref === 'twilio' && isTwilioConfigured()) return 'twilio';
  if (isPlivoConfigured()) return 'plivo';
  if (isTwilioConfigured()) return 'twilio';
  return null;
}

function broadcastDashboard(payload) {
  const data = JSON.stringify(payload);
  for (const ws of dashboardWss.clients) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(data);
    }
  }
}

excelStore.on('change', (clients) => {
  broadcastDashboard({ type: 'clients', clients });
});

async function dialClient(client, languageMode = getAgentConfig().defaultLanguageMode, webhookUrl) {
  const provider = getActiveTelephonyProvider();
  if (!provider || !hasGeminiApiKey()) {
    throw new Error('Configure telephony and Gemini before dialing.');
  }
  if (!phoneKey(client.Phone)) throw new Error('Missing phone number');
  const a = begin(client, provider, languageMode);
  if (webhookUrl) setCallWebhook(client.id, webhookUrl);
  a.preparing = true;
  a.log('system', 'Preparing sales greeting before dialing…');
  const place = provider === 'plivo' ? placePlivoCall : placeTwilioCall;
  try {
    await a.opening.audio;
    if (a.done || a.ending) throw new Error('Call canceled before dialing');
    a.preparing = false;
    a.metrics.preparationMs = Date.now() - a.metrics.startedAt;
    a.log('system', 'Dialing ' + (client.Name || client.Phone) + ' via ' + provider);
    a.dialing = place({ clientId: client.id, attempt: a.token, toNumber: normalizeImportedPhone(client.Phone), languageMode })
      .then(call => {
        if (provider === 'plivo') a.requestUuid = call.request_uuid;
        a.callUuid = provider === 'plivo' ? call.call_uuid : call.sid;
        if (!a.callUuid && !a.requestUuid) throw new Error('Provider returned no call ID');
      });
    await a.dialing;
    return { provider, callSid: a.callUuid || a.requestUuid, attemptId: a.token };
  } catch (err) {
    const failure = a.preparing && !a.done && !a.ending
      ? new Error('Greeting preparation failed before dialing: ' + err.message)
      : err;
    if (!a.ending) finish(a, 'Failed', failure.message);
    throw failure;
  } finally { a.dialing = null; }
}

callScheduler.on('change', (state) => {
  broadcastDashboard({ type: 'scheduler', state });
});

callScheduler.on('queueFinished', () => {
  broadcastDashboard({
    type: 'queue',
    active: false,
    message: 'All pending calls finished.',
  });
});

import {
  disconnectGoogle,
  exchangeCodeForTokens,
  getGoogleAuthUrl,
  getGoogleStatus,
  initGoogleTokensFromMongo,
} from './googleCalendar.js';

app.get('/health', (_req, res) => {
  res.json({ ok: true, status: 'healthy', uptime: Math.round(process.uptime()) });
});

app.post('/api/auth/login', (req, res) => {
  const { username = '', password = '' } = req.body || {};
  if (!verifyCredentials(username, password)) {
    return res.status(401).json({ error: 'Invalid login ID or password.' });
  }
  const token = createSessionToken(username);
  setSessionCookie(res, token, req);
  res.json({ ok: true, user: username, wsToken: token });
});

app.post('/api/auth/logout', (req, res) => {
  clearSessionCookie(res, req);
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const user = getAuthenticatedUser(req);
  if (!user) return res.status(401).json({ authenticated: false });
  res.json({ authenticated: true, user, wsToken: createSessionToken(user) });
});

// CORS for external /api/v1/* integrations
app.use('/api/v1', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, x-api-key, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  if (!verifyApiKeyRequest(req) && !getAuthenticatedUser(req)) {
    return res.status(401).json({ error: 'Invalid or missing API key (x-api-key).' });
  }
  next();
});

// Protect all other /api/* routes (keep /twiml, /call-status public for telephony webhooks)
app.use('/api', (req, res, next) => {
  if (
    req.path.startsWith('/auth') ||
    req.path.startsWith('/v1') ||
    req.path === '/google/callback'
  ) {
    return next();
  }
  return requireAuth(req, res, next);
});

// ---------------- EXTERNAL PUBLIC API (/api/v1/*) ----------------

app.post('/api/v1/calls', async (req, res) => {
  try {
    const {
      phone,
      name = '',
      email = '',
      company = '',
      notes = '',
      languageMode = getAgentConfig().defaultLanguageMode,
      webhookUrl,
    } = req.body || {};

    if (!phone) {
      return res.status(400).json({ error: 'phone is required (e.g. "+919876543210").' });
    }

    const formattedPhone = String(phone).trim();
    let client = excelStore.findClientByPhone(formattedPhone);
    if (client && isBusy(client)) throw new Error("Number already active");
    if (!client) {
      client = excelStore.addClient({
        Name: name,
        Phone: formattedPhone,
        Email: email,
        Company: company,
        Notes: notes,
      });
    } else if (name || email || company || notes) {
      client = excelStore.updateClient(client.id, {
        ...(name ? { Name: name } : {}),
        ...(email ? { Email: email } : {}),
        ...(company ? { Company: company } : {}),
        ...(notes ? { Notes: notes } : {}),
      });
    }

    const result = await dialClient(client, languageMode, webhookUrl);
    res.status(201).json({
      ok: true,
      clientId: client.id,
      status: 'Calling',
      pollUrl: `/api/v1/calls/${client.id}`,
      ...result,
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/v1/calls/:clientId', (req, res) => {
  const client = excelStore.getClientById(req.params.clientId);
  if (!client) return res.status(404).json({ error: 'Client not found.' });
  const history = getCallMemory(client.Phone);
  res.json({ ok: true, client, history });
});

app.get('/api/v1/leads', (_req, res) => {
  res.json({ ok: true, leads: excelStore.getClients() });
});

app.post('/api/v1/leads', (req, res) => {
  const { phone, name = '', email = '', company = '', notes = '' } = req.body || {};
  if (!phone) return res.status(400).json({ error: 'phone is required.' });
  const lead = excelStore.addClient({
    Name: name,
    Phone: String(phone).trim(),
    Email: email,
    Company: company,
    Notes: notes,
  });
  res.status(201).json({ ok: true, lead });
});

app.post('/api/v1/queue/start', (req, res) => {
  if (!getActiveTelephonyProvider()) {
    return res.status(400).json({ error: 'No telephony provider configured.' });
  }
  const { languageMode, maxConcurrent } = req.body || {};
  const state = callScheduler.startManualQueue({ languageMode, maxConcurrent });
  res.json({ ok: true, state });
});

app.patch('/api/v1/scheduler', (req, res) => {
  const state = callScheduler.updateConfig(req.body || {});
  res.json({ ok: true, state });
});

// ---------------- INTEGRATIONS MANAGEMENT ----------------

app.get('/api/integrations', (_req, res) => {
  res.json(getApiConfig());
});

app.post('/api/integrations/regenerate-key', (_req, res) => {
  res.json(regenerateApiKey());
});

app.patch('/api/integrations', (req, res) => {
  res.json(updateApiConfig(req.body || {}));
});

app.get('/api/google/status', (_req, res) => {
  res.json(getGoogleStatus());
});

app.get('/api/google/auth', (_req, res) => {
  try {
    const url = getGoogleAuthUrl();
    res.json({ url });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/google/callback', async (req, res) => {
  const code = req.query.code;
  const errParam = req.query.error;
  if (errParam) {
    return res.redirect(`/?google_error=${encodeURIComponent(String(errParam))}`);
  }
  if (!code) {
    return res.status(400).send('Missing OAuth code.');
  }
  try {
    await exchangeCodeForTokens(String(code));
    res.redirect('/?google=connected');
  } catch (err) {
    res.redirect(`/?google_error=${encodeURIComponent(err.message)}`);
  }
});

app.post('/api/google/disconnect', (_req, res) => {
  disconnectGoogle();
  res.json({ ok: true });
});

app.get('/api/voices', (_req, res) => {
  res.json({
    voices: GEMINI_VOICES,
    activeVoice: getAgentConfig().voiceName || 'Sulafat',
  });
});

app.post('/api/voices/preview', async (req, res) => {
  try {
    const { voiceName, text } = req.body || {};
    const wav = await generateVoicePreviewWav({
      voiceName: String(voiceName || '').trim(),
      sampleText: text,
    });
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Cache-Control', 'no-store');
    res.send(wav);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/voices/active', (req, res) => {
  const voiceName = String(req.body?.voiceName || '').trim();
  if (!isValidGeminiVoice(voiceName)) {
    return res.status(400).json({ error: 'Invalid Gemini voice name.' });
  }
  const updated = updateAgentConfig({ voiceName });
  saveSettingToMongo('gemini_voice', voiceName);
  res.json({ ok: true, activeVoice: updated.voiceName });
});

app.get('/api/agent-config', (_req, res) => {
  res.json({
    config: getAgentConfig(),
    voices: GEMINI_VOICES,
  });
});

app.put('/api/agent-config', (req, res) => {
  const updated = updateAgentConfig(req.body || {});
  if (req.body?.defaultLanguageMode) {
    callScheduler.updateConfig({ languageMode: updated.defaultLanguageMode });
  }
  res.json({ ok: true, config: updated });
});

app.post('/api/agent-config/reset', (_req, res) => {
  const updated = resetAgentConfig();
  callScheduler.updateConfig({ languageMode: updated.defaultLanguageMode });
  res.json({ ok: true, config: updated });
});

app.get('/api/config', (_req, res) => {
  const geminiConfigured = hasGeminiApiKey();
  const google = getGoogleStatus();
  const agentCfg = getAgentConfig();
  res.json({
    geminiConfigured,
    twilioConfigured: Boolean(getActiveTelephonyProvider()),
    telephonyProvider: getActiveTelephonyProvider() || 'none',
    googleConfigured: google.configured,
    googleConnected: google.connected,
    googleEmail: google.email,
    agencyName: agentCfg.agencyName,
    agentName: agentCfg.agentName,
    defaultLanguageMode: agentCfg.defaultLanguageMode,
    model: phoneModel(),
    voice: agentCfg.voiceName,
    queueActive: callScheduler.manualQueueActive,
    agentPhone: process.env.AGENT_PHONE || '',
  });
});

app.get('/api/clients', (_req, res) => {
  res.json({ clients: excelStore.getClients() });
});

app.get('/api/calls/history', (_req, res) => {
  res.json({ history: getAllCallMemory() });
});

app.get('/api/recordings/:filename', async (req, res) => {
  const safeName = path.basename(String(req.params.filename || ''));
  const filePath = getRecordingPath(safeName);
  if (filePath) return res.sendFile(filePath);

  if (isS3Configured() && safeName.endsWith('.wav')) {
    try {
      const signedUrl = await getRecordingSignedUrl(safeName);
      if (signedUrl) return res.redirect(302, signedUrl);
    } catch (err) {
      console.error('[S3] Signed URL error:', err.message);
    }
  }

  return res.status(404).json({ error: 'Recording not found.' });
});

app.get('/api/reports', (req, res) => {
  const { period = 'daily', from, to } = req.query;
  const report = buildCallReport({
    period: String(period),
    from: from ? String(from) : undefined,
    to: to ? String(to) : undefined,
  });
  res.json(report);
});

app.post('/api/clients', (req, res) => {
  const { Name = '', Phone, Email = '', Company = '', Notes = '' } = req.body || {};
  if (!Phone) {
    return res.status(400).json({ error: 'Phone is required.' });
  }
  const created = excelStore.addClient({ Name, Phone, Email, Company, Notes });
  res.status(201).json({ client: created });
});

app.patch('/api/clients/:id', (req, res) => {
  if (activeCallSessions.has(Number(req.params.id))) return res.status(409).json({ error: 'Lead is on a call.' });
  const updated = excelStore.updateClient(req.params.id, req.body || {});
  if (!updated) return res.status(404).json({ error: 'Client not found.' });
  res.json({ client: updated });
});

// Delete one lead (DELETE /api/clients/:id) or several (POST /api/clients/delete { ids }).
// Leads on a call are skipped. Call history and recordings are kept.
function deleteLeads(ids) {
  const wanted = [...new Set((ids || []).map(Number).filter(Number.isFinite))];
  const skipped = wanted.filter(id => activeCallSessions.has(id) || manualCalls.has(id));
  const removed = excelStore.deleteClients(wanted.filter(id => !skipped.includes(id)));
  return { deleted: removed.length, skipped };
}
app.delete('/api/clients/:id', (req, res) => {
  const { deleted, skipped } = deleteLeads([req.params.id]);
  if (skipped.length) return res.status(409).json({ error: 'Lead is on a call.' });
  if (!deleted) return res.status(404).json({ error: 'Client not found.' });
  res.json({ ok: true, deleted });
});
app.post('/api/clients/delete', (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids : [];
  if (!ids.length) return res.status(400).json({ error: 'No leads selected.' });
  if (ids.length > 1000) return res.status(400).json({ error: 'Too many leads at once.' });
  res.json({ ok: true, ...deleteLeads(ids) });
});
app.post('/api/excel/upload', upload.single('file'), (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No Excel file uploaded.' });
    }
    const mode = req.query.mode === 'append' ? 'append' : 'replace';
    if (mode === 'replace' && activeCallSessions.size) return res.status(409).json({ error: 'Wait for active calls to finish.' });
    const { clients, addedCount } = excelStore.importFromBuffer(req.file.buffer, { mode });
    res.json({ clients, count: addedCount });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/excel/export', (_req, res) => {
  const buf = excelStore.exportToBuffer();
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader('Content-Disposition', 'attachment; filename="clients_updated.xlsx"');
  res.send(buf);
});

app.get('/api/excel/template', (_req, res) => {
  const buf = excelStore.createTemplateBuffer();
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader('Content-Disposition', 'attachment; filename="clients_template.xlsx"');
  res.send(buf);
});

app.post('/api/calls/start/:id', async (req, res) => {
  try {
    const client = excelStore.getClientById(req.params.id);
    if (!client) return res.status(404).json({ error: 'Client not found.' });
    const languageMode = req.body?.languageMode || getAgentConfig().defaultLanguageMode;
    const result = await dialClient(client, languageMode);
    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/scheduler', (_req, res) => {
  res.json(callScheduler.getState());
});

app.patch('/api/scheduler', (req, res) => {
  const state = callScheduler.updateConfig(req.body || {});
  res.json(state);
});

app.post('/api/calls/start-queue', (req, res) => {
  if (!getActiveTelephonyProvider()) {
    return res.status(400).json({
      error: 'No telephony provider (Twilio) is configured in .env. Use Browser Mic Test mode or add credentials.',
    });
  }
  const { languageMode, maxConcurrent } = req.body || {};
  const state = callScheduler.startManualQueue({ languageMode, maxConcurrent });
  broadcastDashboard({ type: 'queue', active: state.manualQueueActive });
  res.json({ ok: true, queueActive: state.manualQueueActive, state });
});

app.post('/api/calls/stop-queue', (_req, res) => {
  const state = callScheduler.stopManualQueue();
  broadcastDashboard({ type: 'queue', active: false });
  res.json({ ok: true, queueActive: false, state });
});

app.post('/api/calls/hangup/:id', async (req, res) => {
  const a = activeCallSessions.get(Number(req.params.id));
  if (!a || a.test) return res.status(404).json({ error: 'No active phone call.' });
  try {
    await terminate(a, a.answered ? undefined : 'Canceled', 'Manual hangup', true);
    res.json({ ok: true });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

const publicBase = () => process.env.PUBLIC_URL.replace(/\/+$/, '');
const wsBase = () => publicBase().replace(/^http/, 'ws');
const rejectCall = res => res.type('text/xml').send('<Response><Hangup/></Response>');
function webhook(req, provider) {
  return findAttempt(req.query.clientId, req.query.attempt, provider);
}

app.all('/twiml', (req, res) => {
  const a = webhook(req, 'twilio');
  if (!a || a.ending) return rejectCall(res);
  a.answered = true;
  a.callUuid = req.body?.CallSid || a.callUuid;
  res.type('text/xml').send(buildStreamTwiml({
    wsUrl: wsBase() + '/ws/twilio', clientId: a.client.id, languageMode: a.language,
    attempt: a.token, statusCallbackUrl: publicBase() + '/stream-status?clientId=' + a.client.id + '&attempt=' + a.token,
  }));
});

app.all('/stream-status', (req, res) => {
  const a = webhook(req, 'twilio');
  if (a && req.body?.StreamEvent === 'stream-error') terminate(a, 'Failed', 'Twilio stream error');
  res.sendStatus(200);
});

app.all('/call-status', (req, res) => {
  const a = webhook(req, 'twilio');
  const status = req.body?.CallStatus;
  if (a && ['completed', 'no-answer', 'busy', 'failed', 'canceled'].includes(status)) {
    const mapped = { 'no-answer': 'No Answer', busy: 'User Busy', failed: 'Failed', canceled: 'Canceled' };
    finish(a, a.ending?.status || mapped[status], a.ending?.reason || 'Twilio ' + status);
  }
  res.sendStatus(200);
});

app.all('/twiml/incoming', (req, res) => {
  const from = String(req.body?.From || req.query.From || '').replace(/\D/g, '');
  const sid = req.body?.CallSid || req.query.CallSid;
  if (!from || !sid) return rejectCall(res);
  const phone = '+' + from;
  const client = excelStore.findClientByPhone(phone) ||
    excelStore.addClient({ Name: 'Inbound Caller', Phone: phone, Notes: 'Incoming call', Status: 'Calling' });
  if (isBusy(client)) return rejectCall(res);
  const a = begin(client, 'twilio', getAgentConfig().defaultLanguageMode, 'inbound');
  a.answered = true;
  a.callUuid = sid;
  a.log('system', 'Incoming call from ' + phone);
  res.type('text/xml').send(buildStreamTwiml({
    wsUrl: wsBase() + '/ws/twilio', clientId: client.id, languageMode: a.language,
    attempt: a.token, statusCallbackUrl: publicBase() + '/stream-status?clientId=' + client.id + '&attempt=' + a.token,
  }));
});

function plivoResponse(res, a) {
  const wsUrl = wsBase() + '/ws/plivo/' + a.client.id + '/' + a.token;
  res.type('text/xml').send(buildPlivoStreamXml({ wsUrl }));
}

app.all('/plivo/answer', (req, res) => {
  const a = webhook(req, 'plivo');
  if (!a || a.ending) return rejectCall(res);
  a.answered = true;
  a.callUuid = req.body?.CallUUID || req.query.CallUUID || a.callUuid;
  plivoResponse(res, a);
});

app.all('/plivo/incoming', (req, res) => {
  const from = String(req.body?.From || req.query.From || '').replace(/\D/g, '');
  const uuid = req.body?.CallUUID || req.query.CallUUID;
  if (!from || !uuid) return rejectCall(res);
  const phone = '+' + from;
  const client = excelStore.findClientByPhone(phone) ||
    excelStore.addClient({ Name: 'Inbound Caller', Phone: phone, Notes: 'Incoming call', Status: 'Calling' });
  if (isBusy(client)) return rejectCall(res);
  const a = begin(client, 'plivo', getAgentConfig().defaultLanguageMode, 'inbound');
  a.answered = true;
  a.callUuid = uuid;
  a.log('system', 'Incoming call from ' + phone);
  plivoResponse(res, a);
});

app.all('/plivo/hangup', (req, res) => {
  const a = webhook(req, 'plivo');
  const cause = String(req.body?.HangupCause || req.query.HangupCause || '').toUpperCase();
  if (a) {
    const mapped = { NO_ANSWER: 'No Answer', NO_USER_RESPONSE: 'No Answer', USER_BUSY: 'User Busy',
      CALL_REJECTED: 'Rejected', ORIGINATOR_CANCEL: 'Canceled', NORMAL_CLEARING: undefined };
    const outcome = Object.hasOwn(mapped, cause) ? mapped[cause] : 'Failed';
    finish(a, a.ending?.status || outcome, a.ending?.reason || 'Plivo ' + cause);
  }
  res.sendStatus(200);
});

// ---------------- MANUAL CALLS (agent talks, no AI) ----------------
// Twilio rings the agent's phone, then bridges to the lead. Not recorded:
// several US states (including Illinois) require every party's consent.
const DIAL_RESULT = { completed: 'Completed', answered: 'Completed', 'no-answer': 'No Answer', busy: 'User Busy', failed: 'Failed', canceled: 'Canceled' };
function manualFor(req) {
  const m = manualCalls.get(Number(req.query.clientId));
  return m && m.token === req.query.token ? m : null;
}
function finishManual(m, agentStatus) {
  if (!m || m.done) return;
  m.done = true;
  clearTimeout(m.timer);
  manualCalls.delete(m.client.id);
  const now = new Date();
  const lastCalled = now.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
  const secs = Number(m.dial?.duration || 0);
  const dur = secs ? ` (${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, '0')}s)` : '';
  let status, summary;
  if (!m.dial) {
    // The agent never picked up, so the lead was not called. Put it back as it was.
    status = m.previousStatus || 'Pending';
    summary = m.client.Call_Summary || '';
    m.log('Your phone was not answered (' + (agentStatus || 'no answer') + '). The lead was not called.');
  } else {
    status = DIAL_RESULT[m.dial.status] || 'Failed';
    summary = 'Manual call by agent: ' + (status === 'Completed' ? 'connected' + dur : status.toLowerCase());
    m.log('Call ended: ' + status + dur);
  }
  const patch = m.dial ? { Status: status, Last_Called: lastCalled, Call_Summary: summary } : { Status: status };
  excelStore.updateClient(m.client.id, patch);
  if (m.dial) {
    try {
      appendCallMemory(m.client.Phone, {
        attemptId: m.token, clientName: m.client.Name, clientId: m.client.id, timestamp: lastCalled,
        status, reason: 'Manual call', provider: 'manual', direction: 'outbound',
        metrics: { startedAt: m.startedAt, durationMs: secs * 1000 }, summary,
        transcript: m.lines.join('\n'),
      });
    } catch (err) { console.error('[History] Could not save manual call:', err.message); }
  }
  broadcastDashboard({ type: 'callEnded', clientId: m.client.id, attemptId: m.token, status, reason: 'Manual call', manual: true });
}

app.post('/api/calls/manual/:id', async (req, res) => {
  try {
    const provider = getActiveTelephonyProvider();
    if (!provider) return res.status(400).json({ error: 'No telephony provider is configured.' });
    const client = excelStore.getClientById(req.params.id);
    if (!client) return res.status(404).json({ error: 'Lead not found.' });
    if (isBusy(client)) return res.status(409).json({ error: 'This lead is already on a call.' });
    const raw = String(req.body?.agentPhone || process.env.AGENT_PHONE || '').trim();
    if (!raw.startsWith('+')) return res.status(400).json({ error: 'Enter your phone with country code, e.g. +919876543210 or +13125550100.' });
    const agentPhone = normalizeImportedPhone(raw);
    if (!/^\+\d{8,15}$/.test(agentPhone)) return res.status(400).json({ error: 'Your phone number is not valid.' });
    const leadPhone = normalizeImportedPhone(client.Phone);
    if (!/^\+\d{8,15}$/.test(leadPhone)) return res.status(400).json({ error: 'The lead phone number is not valid: ' + client.Phone });
    if (phoneKey(agentPhone) === phoneKey(leadPhone)) return res.status(400).json({ error: 'Your phone and the lead phone are the same.' });

    const token = randomUUID();
    const m = { token, provider, client, agentPhone, leadPhone, startedAt: Date.now(), previousStatus: client.Status, lines: [] };
    m.log = text => {
      m.lines.push('[System] ' + text);
      broadcastDashboard({ type: 'transcript', clientId: client.id, speaker: 'system', text });
    };
    manualCalls.set(client.id, m);
    // Safety net if provider never reports the end of the call.
    m.timer = setTimeout(() => finishManual(m, 'timeout'), 3 * 60 * 60 * 1000);
    excelStore.updateClient(client.id, { Status: MANUAL_STATUS });
    m.log('Manual call: ringing your phone ' + agentPhone + '. Answer it to be connected to ' + (client.Company || client.Name || leadPhone) + '.');
    const q = '?clientId=' + client.id + '&token=' + token;
    try {
      if (provider === 'plivo') {
        const call = await placePlivoManualAgentCall({
          agentPhone,
          answerUrl: publicBase() + '/plivo/manual' + q,
          hangupUrl: publicBase() + '/plivo/manual-hangup' + q,
        });
        m.requestUuid = call.request_uuid;
        m.callUuid = call.call_uuid;
      } else {
        const call = await placeManualAgentCall({
          agentPhone,
          twimlUrl: publicBase() + '/twiml/manual' + q,
          statusCallbackUrl: publicBase() + '/manual-status' + q,
        });
        m.sid = call.sid;
      }
    } catch (err) {
      m.log('Could not ring your phone: ' + err.message);
      finishManual(m, 'failed');
      return res.status(502).json({ error: 'Could not ring your phone: ' + err.message });
    }
    res.json({ ok: true, provider, agentPhone, callSid: m.sid || m.callUuid || m.requestUuid });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/calls/manual/:id/hangup', async (req, res) => {
  const m = manualCalls.get(Number(req.params.id));
  if (!m) return res.status(404).json({ error: 'No manual call for this lead.' });
  try {
    if (m.provider === 'plivo') {
      if (m.callUuid || m.requestUuid) await hangupPlivoCall(m.callUuid || m.requestUuid, !m.callUuid);
      else finishManual(m, 'canceled');
    } else if (m.sid) {
      await hangupTwilioCall(m.sid, !m.answeredAt);
    } else {
      finishManual(m, 'canceled');
    }
    res.json({ ok: true });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

app.all('/plivo/manual', (req, res) => {
  const m = manualFor(req);
  if (!m || m.done) return rejectCall(res);
  m.answeredAt = Date.now();
  m.callUuid = req.body?.CallUUID || req.query.CallUUID || m.callUuid;
  m.log('You answered. Dialing ' + m.leadPhone + '…');
  const q = '?clientId=' + m.client.id + '&token=' + m.token;
  res.type('text/xml').send(buildPlivoManualBridgeXml({
    leadPhone: m.leadPhone,
    leadLabel: String(m.client.Company || m.client.Name || 'the lead').replace(/[<>&]/g, ''),
    actionUrl: publicBase() + '/plivo/manual-dial-done' + q,
  }));
});

app.all('/plivo/manual-dial-done', (req, res) => {
  const m = manualFor(req);
  if (m && !m.done) {
    const rawSt = String(req.body?.DialBLegStatus || req.body?.DialStatus || req.query?.DialStatus || 'failed').toLowerCase();
    const mapped = { completed: 'completed', answer: 'completed', answered: 'completed', 'no-answer': 'no-answer', no_answer: 'no-answer', busy: 'busy', cancel: 'canceled', canceled: 'canceled' };
    m.dial = {
      status: mapped[rawSt] || 'failed',
      duration: Number(req.body?.DialBLegDuration || req.body?.Duration || req.query?.Duration || 0),
    };
    m.log('Lead call result: ' + m.dial.status + '.');
  }
  res.type('text/xml').send('<Response><Hangup/></Response>');
});

app.all('/plivo/manual-hangup', (req, res) => {
  const m = manualFor(req);
  const cause = String(req.body?.HangupCause || req.query?.HangupCause || '').toUpperCase();
  if (m && !m.done) {
    const mapped = {
      NORMAL_CLEARING: 'completed',
      NO_ANSWER: 'no-answer',
      NO_USER_RESPONSE: 'no-answer',
      USER_BUSY: 'busy',
      ORIGINATOR_CANCEL: 'canceled',
    };
    const st = mapped[cause] || 'failed';
    if (m.answeredAt && !m.dial) setTimeout(() => finishManual(m, st), 4000);
    else finishManual(m, st);
  }
  res.sendStatus(200);
});

// Agent answered: announce the lead, then dial and bridge.
app.all('/twiml/manual', (req, res) => {
  const m = manualFor(req);
  if (!m || m.done) return rejectCall(res);
  m.answeredAt = Date.now();
  m.log('You answered. Dialing ' + m.leadPhone + '…');
  const q = '?clientId=' + m.client.id + '&token=' + m.token;
  res.type('text/xml').send(buildManualBridgeTwiml({
    leadPhone: m.leadPhone,
    leadLabel: String(m.client.Company || m.client.Name || 'the lead').replace(/[<>&]/g, ''),
    actionUrl: publicBase() + '/manual-dial-done' + q,
  }));
});

// The lead leg finished (answered and hung up, busy, no answer, ...).
app.all('/manual-dial-done', (req, res) => {
  const m = manualFor(req);
  if (m && !m.done) {
    m.dial = { status: req.body?.DialCallStatus || 'failed', duration: req.body?.DialCallDuration || 0 };
    m.log('Lead call result: ' + m.dial.status + '.');
  }
  res.type('text/xml').send('<Response><Hangup/></Response>');
});

// Agent leg status. "completed" (or a failure) closes the manual call.
app.all('/manual-status', (req, res) => {
  const m = manualFor(req);
  const st = req.body?.CallStatus;
  if (m && !m.done) {
    if (st === 'in-progress' && !m.answeredAt) m.answeredAt = Date.now();
    if (['completed', 'no-answer', 'busy', 'failed', 'canceled'].includes(st)) {
      // If the agent answered, the Dial result may arrive just after this
      // callback. Give it a moment so the lead outcome is not lost.
      if (m.answeredAt && !m.dial) setTimeout(() => finishManual(m, st), 4000);
      else finishManual(m, st);
    }
  }
  res.sendStatus(200);
});

// ---------------- WEBSOCKET ROUTING ----------------

server.on('upgrade', (request, socket, head) => {
  const url = new URL(request.url, `http://${request.headers.host}`);

  if (url.pathname === '/ws/dashboard') {
    if (!getAuthenticatedUser(request)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    dashboardWss.handleUpgrade(request, socket, head, (ws) => {
      dashboardWss.emit('connection', ws, request);
    });
  } else if (url.pathname === '/ws/twilio') {
    twilioWss.handleUpgrade(request, socket, head, (ws) => {
      twilioWss.emit('connection', ws, request);
    });
  } else if (url.pathname.startsWith('/ws/plivo')) {
    plivoWss.handleUpgrade(request, socket, head, (ws) => {
      plivoWss.emit('connection', ws, request, url);
    });
  } else if (url.pathname === '/ws/browser-test') {
    if (!getAuthenticatedUser(request)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    browserTestWss.handleUpgrade(request, socket, head, (ws) => {
      browserTestWss.emit('connection', ws, request, url);
    });
  } else if (url.pathname === '/ws/monitor') {
    if (!getAuthenticatedUser(request)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    monitorWss.handleUpgrade(request, socket, head, (ws) => {
      monitorWss.emit('connection', ws, request, url);
    });
  } else {
    socket.destroy();
  }
});

dashboardWss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'clients', clients: excelStore.getClients() }));
  ws.send(JSON.stringify({ type: 'scheduler', state: callScheduler.getState() }));
});

// Attach error, media and teardown handlers before waiting for the model.
function attachBridge(ws, provider, initial) {
  let a = initial, streamId, started = false;
  const plivo = provider === 'plivo', browser = provider === 'browser';
  const send = message => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); };
  const timer = setTimeout(() => { if (!started) ws.close(); }, 10000);
  function detached(reason) {
    clearTimeout(timer);
    if (a?.ws === ws && !a.done) finish(a, a.ending?.status, a.ending?.reason || reason);
  }
  ws.on('close', () => detached('Stream closed'));
  ws.on('error', () => {
    if (a?.ws === ws && !a.ending) a.ending = { status: 'Failed', reason: 'Stream error' };
    detached('Stream error');
    ws.terminate();
  });

  function start() {
    if (started || !a || a.done || a.ws || a.ending) { ws.close(); return; }
    started = true;
    clearTimeout(timer);
    clearTimeout(a.startTimer);
    a.ws = ws;
    a.answered = true;
    const { client, test, metrics } = a;
    const id = client.id;
    const startTime = Date.now();
    a.setupTimer = setTimeout(() => terminate(a, 'Failed', 'Voice setup timeout'), 10000);
    const maxSeconds = Number(process.env.CALL_MAX_DURATION_SEC || 900);
    if (maxSeconds > 0) a.maxTimer = setTimeout(() => terminate(a, undefined, 'Call duration limit'), maxSeconds * 1000);
    if (!test) a.recorder = createCallRecorder({ clientId: id });
    a.input = createInputQueue(pcm => a.live.sendPcm16k(pcm), reason => terminate(a, 'Failed', reason));
    const toTwilio = createTwilioOutputConverter();
    createGeminiLiveCallSession({
      client, languageMode: a.language, direction: a.direction, opening: a.opening,
      signal: a.abort.signal, test, metrics, onTranscript: a.log,
      onUpdate(patch) {
        if (a.done) return;
        Object.assign(a.patch, patch);
        excelStore.updateClient(id, patch);
      },
      onAudio(pcm) {
        if (a.done || ws.readyState !== WebSocket.OPEN) return;
        metrics.firstAudioMs ??= Date.now() - startTime;
        const pcm16 = resamplePcm16(pcm, 24000, 16000);
        broadcastLiveAudio(id, 2, pcm16);
        a.recorder?.addAiPcm16k(pcm16);
        if (browser) ws.send(pcm, { binary: true });
        else if (plivo) send({ event: 'playAudio', streamId,
          media: { contentType: 'audio/x-l16', sampleRate: 16000, payload: pcm16.toString('base64') } });
        else {
          const payload = toTwilio(pcm);
          if (payload) send({ event: 'media', streamSid: streamId, media: { payload } });
        }
      },
      onMark(name) {
        if (browser) send({ type: 'mark', name });
        else if (plivo) send({ event: 'checkpoint', streamId, name });
        else send({ event: 'mark', streamSid: streamId, mark: { name } });
      },
      onInterrupt() {
        a.recorder?.interruptAi();
        for (const listener of liveMonitors.get(String(id)) || []) {
          if (listener.readyState === WebSocket.OPEN) listener.send('clear');
        }
        if (browser) send({ type: 'interrupt' });
        else if (plivo) send({ event: 'clearAudio', streamId });
        else send({ event: 'clear', streamSid: streamId });
      },
      onEndCall(status, reason) {
        if (browser && status === 'Failed') send({ type: 'error', message: reason });
        terminate(a, status, reason || 'Conversation ended');
      },
      onError(err) {
        a.log('system', 'Voice error: ' + err.message);
        if (browser) send({ type: 'error', message: err.message });
      },
    }).then(live => {
      if (a.done || ws.readyState !== WebSocket.OPEN) { live.close(); return; }
      clearTimeout(a.setupTimer);
      metrics.setupMs = Date.now() - startTime;
      a.live = live;
      if (browser) send({ type: 'micReady', model: a.opening.model, voice: a.opening.voiceName });
      if (!test) excelStore.updateClient(id, { Status: 'In Progress' });
      a.input.start();
    }).catch(err => {
      if (a.done) return;
      if (browser) send({ type: 'error', message: err.message });
      terminate(a, 'Failed', 'Voice setup failed: ' + err.message);
    });
  }

  ws.on('message', (raw, binary) => {
    try {
      if (a?.done) return;
      const msg = binary ? null : JSON.parse(raw.toString());
      if (msg?.event === 'start' && !browser && !started) {
        if (!plivo) {
          const params = msg.start.customParameters;
          a = findAttempt(params?.clientId, params?.attempt, 'twilio');
          if (!a || a.ws) return ws.close();
        }
        streamId = plivo ? msg.start?.streamId || msg.streamId : msg.start.streamSid;
        if (!streamId) return ws.close();
        a.callUuid = msg.start?.callId || msg.start?.callSid || a.callUuid;
        start();
      } else if (started && !a.done) {
        if (msg?.event === 'stop') { detached('Stream stopped'); ws.close(); return; }
        if (msg?.event === 'playedStream' || msg?.event === 'mark' || (browser && msg?.type === 'played')) {
          a.live?.acknowledge(msg.name || msg.mark?.name);
          return;
        }
        let pcm;
        if (browser && binary) pcm = Buffer.from(raw);
        else if (!browser && msg?.event === 'media' && msg.media?.payload) {
          pcm = plivo ? Buffer.from(msg.media.payload, 'base64') : twilioMulawToGeminiPcm16(msg.media.payload);
        }
        if (pcm?.length && pcm.length % 2 === 0) {
          broadcastLiveAudio(a.client.id, 1, pcm);
          a.recorder?.addClientPcm16k(pcm);
          a.input.push(pcm);
        }
      }
    } catch (err) { console.warn('Invalid media frame:', err.message); }
  });
  if (browser) start();
}

twilioWss.on('connection', ws => attachBridge(ws, 'twilio'));
plivoWss.on('connection', (ws, req, url) => {
  const [, , , id, token] = url.pathname.split('/');
  const a = findAttempt(id, token, 'plivo');
  if (!a || a.ws) return ws.close();
  attachBridge(ws, 'plivo', a);
});

// WebRTC carries both audio tracks. Keep the authenticated control socket for
// call ownership, setup, transcripts and hangup, outside the PCM turn engine.
async function attachDuplexMic(ws, a, active) {
  a.ws = ws;
  const practice = createDuplexPractice(text => a.log('system', 'Mic Test · ' + text));
  let times = [];
  let ready = false;
  const fail = message => {
    if (a.done) return;
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'error', message }));
    finish(a, 'Failed', message);
  };
  ws.on('error', () => fail('Duplex control connection failed.'));
  ws.on('close', () => finish(a, ready ? 'Completed' : 'Canceled', 'Mic test closed'));
  a.setupTimer = setTimeout(() => fail('Duplex connection timed out.'), 45000);
  ws.on('message', (raw, binary) => {
    if (binary || raw.length > 16384 || a.done) return;
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg?.type === 'connected' && !ready) {
      ready = true;
      clearTimeout(a.setupTimer);
      const limit = Number(process.env.CALL_MAX_DURATION_SEC || 900);
      if (limit > 0) a.maxTimer = setTimeout(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ended' }));
        finish(a, 'Completed', 'Call duration limit');
      }, limit * 1000);
      a.log('system', `Connected to Gemini Live Duplex 1 (${a.language}, ${active ? 'active' : 'natural'})`);
      a.log('system', 'Mic Test · Meet options ready · Now · ' + times.join(' · '));
    } else if (ready && msg?.type === 'function_call' && typeof msg.call_id === 'string' && msg.call_id
      && typeof msg.name === 'string') {
      practice(msg).then(result => {
        if (!a.done && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(result));
      });
    } else if (ready && msg?.type === 'transcript' && ['ai', 'client'].includes(msg.speaker)
      && typeof msg.text === 'string' && msg.text) {
      a.log(msg.speaker, msg.text);
    }
  });
  try {
    const { times: options, ...credentials } = await createDuplexMic({
      client: a.client, language: a.language, active, signal: a.abort.signal,
    });
    if (!a.done && ws.readyState === WebSocket.OPEN) {
      times = options;
      ws.send(JSON.stringify({ type: 'duplex', ...credentials }));
    }
  } catch (err) {
    fail(err.message);
  }
}

browserTestWss.on('connection', (ws, req, url) => {
  const client = excelStore.getClientById(url.searchParams.get('clientId'));
  if (!client || isBusy(client)) {
    ws.send(JSON.stringify({ type: 'error', message: client ? 'Number already active' : 'Lead not found' }));
    return ws.close();
  }
  const model = url.searchParams.get('model');
  const language = url.searchParams.get('lang') || getAgentConfig().defaultLanguageMode;
  if ((model && ![DUPLEX_MODEL, GEMINI_4_LIVE, FLASH_LIVE, phoneModel()].includes(model))
    || !['auto', 'hi', 'en'].includes(language)) {
    ws.send(JSON.stringify({ type: 'error', message: 'Unknown Mic Test model or language.' }));
    return ws.close();
  }
  const a = begin(client, 'browser', language, 'outbound', model);
  if (model === DUPLEX_MODEL) return attachDuplexMic(ws, a, url.searchParams.get('style') !== 'natural');
  attachBridge(ws, 'browser', a);
});

// Live Audio Listen-In Monitor (/ws/monitor?clientId=...)
monitorWss.on('connection', (ws, _req, url) => {
  const clientId = String(url.searchParams.get('clientId') || '').trim();
  if (!clientId) {
    ws.close();
    return;
  }
  if (!liveMonitors.has(clientId)) {
    liveMonitors.set(clientId, new Set());
  }
  const set = liveMonitors.get(clientId);
  set.add(ws);

  ws.on('close', () => {
    set.delete(ws);
    if (set.size === 0) {
      liveMonitors.delete(clientId);
    }
  });
});

async function startServer() {
  const mongoOk = await initMongo();
  if (mongoOk) {
    await Promise.all([
      excelStore.initFromMongo(),
      initCallMemoryFromMongo(),
      callScheduler.initFromMongo(),
      initApiConfigFromMongo(),
      initGoogleTokensFromMongo(),
      initAgentConfigFromMongo(),
      loadSettingFromMongo('gemini_voice').then((v) => {
        if (typeof v === 'string' && isValidGeminiVoice(v)) {
          process.env.GEMINI_VOICE = v;
        }
      }),
    ]);
  }

  // Clean up any stale Calling / In Progress rows left over from a previous run
  for (const row of excelStore.getClients()) {
    if (row.Status === MANUAL_STATUS) {
      excelStore.updateClient(row.id, { Status: 'Pending' });
      continue;
    }
    if (row.Status === 'Calling' || row.Status === 'In Progress') {
      const timestamp = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
      const summary = 'Call interrupted by server restart';
      appendCallMemory(row.Phone, { timestamp, summary, clientId: row.id, status: 'Failed', attemptId: randomUUID() });
      excelStore.updateClient(row.id, { Status: 'Failed', Call_Summary: summary, Last_Called: timestamp });
    }
  }

  callScheduler.init(dialClient, isBusy);
  server.listen(PORT, () => {
    console.log(`\n🚀 Realtime AI Caller running at http://localhost:${PORT}`);
    console.log(`   - Gemini Live: ${hasGeminiApiKey() ? `Configured (${getGeminiApiKeys().length} key${getGeminiApiKeys().length > 1 ? 's' : ''})` : 'Missing GEMINI_API_KEY in .env'}`);
    console.log(`   - Plivo:       ${isPlivoConfigured() ? 'Configured' : 'Not configured'}`);
    console.log(`   - Twilio:      ${isTwilioConfigured() ? 'Configured' : 'Not configured'}`);
    console.log(`   - MongoDB:     ${mongoOk ? 'Connected' : 'Local file mode'}`);
    console.log(`   - S3 Audio:    ${isS3Configured() ? 'Configured' : 'Local recordings mode'}\n`);
  });
}

startServer();
