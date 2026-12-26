import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { once, EventEmitter } from 'node:events';
import http from 'node:http';
import { WebSocket } from 'ws';
import { setTimeout as sleep } from 'node:timers/promises';
import { GoogleGenAI } from '@google/genai';

// Real HTTP and WS on loopback only. No .env, external SDK calls or disk persistence.
mock.module('dotenv/config', {});
Object.assign(process.env, {
  MONGODB_URI: '', GEMINI_API_KEY: 'test', GEMINI_LIVE_MODEL: 'gemini-3.1-flash-live-preview', PUBLIC_URL: 'https://example.invalid',
  PLIVO_AUTH_ID: 'test', PLIVO_AUTH_TOKEN: 'test', PLIVO_PHONE_NUMBER: 'test',
  TELEPHONY_PROVIDER: 'plivo', GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '',
});
const stub = (file, namedExports) => mock.module('../src/' + file + '.js', { namedExports });
let row = { id: 1, Name: 'Test', Phone: '5550000000', Status: 'Pending' };
const attempts = [], webhooks = [], provider = [], sessions = [], previews = [];
const store = Object.assign(new EventEmitter(), {
  getClientById: () => ({ ...row }), getClients: () => [{ ...row }],
  updateClient: (id, patch) => Object.assign(row, patch),
});
stub('excelStore', { excelStore: store });
stub('callMemory', {
  getCallMemory: () => [], getAllCallMemory: () => ({}), initCallMemoryFromMongo() {},
  appendCallMemory: (phone, entry) => attempts.push(entry),
});
stub('callRecorder', { createCallRecorder: () => null, getRecordingPath() {} });
stub('apiConfig', {
  getApiConfig() {}, initApiConfigFromMongo() {}, regenerateApiKey() {}, setCallWebhook() {},
  updateApiConfig() {}, verifyApiKeyRequest: () => false, dispatchCallCompletedWebhook: e => webhooks.push(e),
});
stub('twilioClient', {
  isTwilioConfigured: () => true, placeTwilioCall: async () => ({ sid: 'CA-test' }),
  hangupTwilioCall: async (sid, pending) => provider.push({ sid, pending }),
  buildStreamTwiml: () => '<Response/>',
});
let failDelete = false, failPreview = false, holdPreview = false;
const preparing = Promise.withResolvers();
const release = Promise.withResolvers();
const localFetch = globalThis.fetch;
const duplexRequests = [];
let duplexStatus = 200;
mock.method(globalThis, 'fetch', async (url, options) => {
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions';
  if (url.startsWith(endpoint)) {
    const path = url.slice(endpoint.length);
    duplexRequests.push({ path, options });
    if (options.method === 'DELETE') return new Response('{}');
    return Response.json(duplexStatus === 429 ? { error: { message: 'RequestsPerDay' } } :
      path ? { auth_token: 'auth_tokens/mock-token' } : { id: 'fake-session' },
      { status: duplexStatus });
  }
  assert.ok(url.startsWith('https://api.plivo.com/'));
  provider.push({ url, options });
  return new Response(JSON.stringify({ request_uuid: 'req' }), {
    status: failDelete && options.method === 'DELETE' ? 503 : 200,
  });
});
mock.method(Object.getPrototypeOf(new GoogleGenAI({ apiKey: 'test' }).live), 'connect', async params => {
  const s = { ...params, inputs: [], closed: false,
    close() { this.closed = true; },
    sendRealtimeInput(data) { this.inputs.push(data); },
    sendClientContent() {
      if (failPreview) return this.callbacks.onerror(new Error('Preview failed'));
      if (holdPreview) {
        preparing.resolve();
        release.promise.then(() => this.sendClientContent());
        return;
      }
      this.callbacks.onmessage({ serverContent: {
        modelTurn: { parts: [{ inlineData: { data: 'AAAAAA==' } }] }, turnComplete: true,
      } });
    },
  };
  if (params.config.inputAudioTranscription) {
    sessions.push(s);
    await sleep(60);
  } else previews.push(s);
  return s;
});
const waitFor = async check => {
  for (let i = 0; i < 100; i++) { if (check()) return; await sleep(20); }
  assert.fail('Timed out waiting for local bridge');
};

test('local HTTP, provider callbacks, websocket startup and hangup', { timeout: 15000 }, async t => {
  const { createSessionToken } = await import('../src/auth.js');
  const { callScheduler } = await import('../src/callScheduler.js');
  callScheduler.config.enabled = false;
  let server;
  const listen = http.Server.prototype.listen;
  mock.method(http.Server.prototype, 'listen', function () {
    server = this;
    return listen.call(this, 0, '127.0.0.1');
  });
  await import('../src/server.js');
  t.after(() => {
    clearInterval(callScheduler.interval);
    server?.closeAllConnections();
    server?.close();
  });
  if (!server.listening) await once(server, 'listening');
  const host = '127.0.0.1:' + server.address().port;
  const token = createSessionToken('test');
  const post = (path, data = {}) => localFetch('http://' + host + path, {
    method: 'POST', headers: { Cookie: 'hooc_session=' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  async function socket(path) {
    const ws = new WebSocket('ws://' + host + path);
    t.after(() => ws.terminate());
    await once(ws, 'open');
    return ws;
  }
  const start = () => post('/api/calls/start/1');
  const hangup = () => post('/api/calls/hangup/1');
  holdPreview = true;
  const initial = start();
  await preparing.promise;
  assert.equal(provider.length, 0);
  holdPreview = false;
  release.resolve();
  const first = await (await initial).json();
  assert.ok(first.attemptId);
  assert.equal((await start()).status, 400);
  const query = '?clientId=1&attempt=' + first.attemptId;
  const xml = await (await post('/plivo/answer' + query, { CallUUID: 'live' })).text();
  assert.ok(xml.includes('/ws/plivo/1/' + first.attemptId));
  const ws = await socket('/ws/plivo/1/' + first.attemptId);
  const messages = [];
  ws.on('message', data => messages.push(JSON.parse(data)));
  ws.send(JSON.stringify({ event: 'start', start: { streamId: 's', callId: 'live' } }));
  ws.send(JSON.stringify({ event: 'media', media: { payload: Buffer.alloc(640).toString('base64') } }));
  await waitFor(() => sessions[0]?.inputs.length);
  assert.equal(row.Status, 'In Progress');
  await waitFor(() => messages.some(m => m.event === 'checkpoint'));
  ws.send(JSON.stringify({ event: 'playedStream', name: messages.at(-1).name }));
  failDelete = true;
  assert.equal((await hangup()).status, 502);
  assert.equal(row.Status, 'In Progress');
  failDelete = false;
  assert.equal((await hangup()).status, 200);
  assert.ok(provider.at(-1).url.endsWith('/Call/live/'));
  assert.equal(attempts.length, 1);
  assert.equal(webhooks.length, 1);
  await start();
  await post('/plivo/hangup' + query, { HangupCause: 'NORMAL_CLEARING' });
  assert.equal(row.Status, 'Calling');
  await hangup();
  assert.ok(provider.at(-1).url.endsWith('/Request/req/'));
  assert.equal(row.Status, 'Canceled');
  process.env.TELEPHONY_PROVIDER = 'twilio';
  const next = await (await start()).json();
  const twilio = await socket('/ws/twilio');
  twilio.send(JSON.stringify({ event: 'start', start: { streamSid: 's', callSid: 'CA-test',
    customParameters: { clientId: '1', attempt: next.attemptId } } }));
  await waitFor(() => sessions.length === 2);
  await hangup();
  await waitFor(() => sessions[1].closed);
  assert.deepEqual(provider.at(-1), { sid: 'CA-test', pending: false });
  assert.equal(callScheduler.activeCalls.size, 0);
  const before = { ...row };
  const mic = await socket('/ws/browser-test?clientId=1&token=' + token);
  await waitFor(() => sessions.length === 3);
  mic.close();
  await waitFor(() => sessions[2].closed);
  const micPath = '/ws/browser-test?clientId=1&token=' + token + '&lang=hi&model=';
  async function openTest(model) {
    const socket = new WebSocket('ws://' + host + micPath + model);
    t.after(() => socket.terminate());
    const [message] = await once(socket, 'message');
    return { socket, data: JSON.parse(message) };
  }
  assert.equal((await openTest('invalid')).data.type, 'error');
  assert.equal(duplexRequests.length, 0);
  const duplex = await openTest('gemini-live-duplex-1');
  assert.deepEqual(duplex.data, { type: 'duplex', interactionId: 'fake-session', authToken: 'auth_tokens/mock-token' });
  assert.equal(duplexRequests[0].options.headers['x-goog-api-key'], 'test');
  const payload = JSON.parse(duplexRequests[0].options.body);
  assert.equal(payload.model, 'gemini-live-duplex-1');
  assert.equal(payload.store, false);
  assert.equal(payload.generation_config.speech_config[0].language, 'hi-IN');
  assert.match(payload.system_instruction, /Model backchannel frequency: HIGH/);
  assert.match(payload.system_instruction, /Model interruption frequency: HIGH/);
  assert.doesNotMatch(payload.system_instruction, /5550000000/);
  assert.equal(duplexRequests[1].path, '/fake-session/auth_tokens');
  duplex.socket.send(JSON.stringify({ type: 'connected' }));
  async function practice(call_id, name, args) {
    duplex.socket.send(JSON.stringify({ type: 'function_call', call_id, name, arguments: args }));
    const [raw] = await once(duplex.socket, 'message');
    const reply = JSON.parse(raw);
    assert.equal(reply.event_type, 'function_result');
    assert.equal(reply.call_id, call_id);
    assert.equal(reply.name, name);
    return reply.result;
  }
  const lead = await practice('a', 'save_lead_details', { interested: 'Yes', requirements: 'App' });
  assert.deepEqual(lead.updated, ['requirements', 'interested']);
  assert.deepEqual(await practice('a', 'save_lead_details', {}), lead);
  assert.ok((await practice('b', 'suggest_meeting_time', { declined: 0 })).error);
  assert.doesNotMatch(payload.system_instruction, /suggest_meeting_time/);
  const requested = await practice('e', 'save_lead_details', { preferred_time: 'Friday 4pm IST', budget: 'As specified by caller', client_name: 'Test', timeline: 'May' });
  assert.deepEqual(requested.updated, ['client_name', 'timeline', 'budget', 'preferred_time', 'interested']);
  assert.equal(requested.booked, false);
  assert.equal(requested.simulated, true);
  assert.ok((await practice('f', 'schedule_google_meet', {})).error);
  duplex.socket.send(JSON.stringify({ type: 'transcript', speaker: 'client', text: 'Test' }));
  assert.equal((await openTest('gemini-live-duplex-1')).data.message, 'Number already active');
  duplex.socket.close();
  await waitFor(() => duplexRequests.length === 3);
  assert.equal(duplexRequests[2].options.method, 'DELETE');
  assert.equal(duplexRequests[2].path, '/fake-session/auth_tokens/mock-token');
  const natural = await openTest('gemini-live-duplex-1&style=natural');
  assert.doesNotMatch(JSON.parse(duplexRequests[3].options.body).system_instruction, /frequency: HIGH/);
  natural.socket.close();
  await waitFor(() => duplexRequests.length === 6);
  duplexStatus = 429;
  const rejected = await openTest('gemini-live-duplex-1');
  assert.match(rejected.data.message, /daily quota/);
  assert.equal(sessions.length, 3);
  // Same client, voice and script as the cached phone greeting. A model
  // change must generate a fresh greeting and keep that model for the call.
  const count = previews.length;
  const four = await openTest('gemini-4-live');
  assert.equal(four.data.type, 'micReady');
  assert.equal(four.data.model, 'gemini-4-live');
  assert.equal(previews.length, count + 1);
  assert.equal(sessions[2].model, 'gemini-3.1-flash-live-preview');
  for (const connection of [previews.at(-1), sessions[3]]) {
    assert.equal(connection.model, 'gemini-4-live');
    assert.equal(connection.config.speechConfig.languageCode, 'hi-IN');
    assert.equal(connection.config.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, four.data.voice);
    assert.equal(connection.config.thinkingConfig, undefined);
  }
  assert.match(sessions[3].config.systemInstruction.parts[0].text, /offer a Google Meet/);
  assert.doesNotMatch(JSON.stringify(sessions[3].config.tools), /schedule_google_meet/);
  four.socket.send(Buffer.alloc(640));
  await waitFor(() => sessions[3].inputs.some(input => input.audio));
  four.socket.close();
  await waitFor(() => sessions[3].closed);
  const flash = await openTest('gemini-3.1-flash-live-preview');
  assert.equal(flash.data.model, 'gemini-3.1-flash-live-preview');
  assert.equal(sessions[4].config.thinkingConfig.thinkingBudget, 0);
  assert.equal(previews.length, count + 1);
  flash.socket.close();
  await waitFor(() => sessions[4].closed);
  assert.deepEqual(row, before);
  assert.equal(attempts.length, 3);
  assert.equal(webhooks.length, 3);
  const beforeFailure = provider.length;
  row.Name = 'Different lead';
  process.env.TELEPHONY_PROVIDER = 'plivo';
  failPreview = true;
  const failed = await start();
  assert.equal(failed.status, 400);
  assert.match((await failed.json()).error, /before dialing: Preview failed/);
  assert.equal(provider.length, beforeFailure);
  assert.equal(callScheduler.activeCalls.size, 0);
});
