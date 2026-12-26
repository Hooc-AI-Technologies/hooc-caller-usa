import { mock, test } from 'node:test';
import assert from 'node:assert/strict';

let rows = [], history = {};
mock.module('../src/excelStore.js', { namedExports: { excelStore: { getClients: () => rows } } });
mock.module('../src/callMemory.js', { namedExports: {
  getCallMemory: () => [], getAllCallMemory: () => history,
} });
let connected = false, calendarFailure = false;
const bookings = [];
mock.module('../src/googleCalendar.js', { namedExports: {
  isGoogleConnected: () => connected,
  checkCalendarAvailability: async date => {
    if (calendarFailure) throw new Error('Calendar offline');
    return { date, busySlots: [] };
  },
  createGoogleMeetEvent: async args => {
    bookings.push(args);
    if (calendarFailure) throw new Error('Timeout');
    return { start: args.startIso, meetLink: 'https://meet.invalid/test' };
  },
} });
const { createGeminiLiveCallSession } = await import('../src/geminiLive.js');
const { createDuplexMic } = await import('../src/duplexMic.js');
const { salesBasics, salesGuidance } = await import('../src/salesGuidance.js');
const { createSlotPicker } = await import('../src/meetingSlots.js');
const { speakerGrammar } = await import('../src/voicePreview.js');

test('Aoede uses feminine self-reference in both Hindi scripts', () => {
  const script = speakerGrammar('Aoede');
  assert.match(script, /मैं बता सकती हूँ/);
  assert.match(script, /guide kar paungi/);
  assert.match(script, /jaan sakti hoon/);
  assert.doesNotMatch(script, /paunga|sakta hoon/);
  assert.match(speakerGrammar('Puck'), /masculine/);
});

test('Sunday midnight immediate Meet, two alternatives, then customer choice regardless of dialing hours', async () => {
  const now = () => Date.parse('2026-12-27T00:00:00+05:30');
  const suggest = createSlotPicker({ now, calendar: async day => ({ busySlots: [
    { startIso: day + 'T01:00:00+05:30', endIso: day + 'T01:45:00+05:30' },
  ] }) });
  const first = await suggest(0);
  assert.equal(first.timestamp, now());
  assert.equal(first.start_iso, 'now');
  assert.deepEqual(await suggest(0), first);
  assert.equal((await suggest(1)).timestamp, Date.parse('2026-12-27T02:00:00+05:30'));
  assert.equal((await suggest(2)).timestamp, Date.parse('2026-12-27T04:00:00+05:30'));
  assert.equal((await suggest(3)).ask_client, true);
});
test('accepted immediate Meet uses current time and repeated requests do not duplicate it', async t => {
  connected = true;
  t.after(() => { connected = false; bookings.length = 0; });
  const { tool } = await fake(t);
  const before = Date.now();
  await tool('suggest_meeting_time', { declined: 0 });
  assert.equal(bookings.length, 0);
  const args = { start_iso: 'now', summary: 'Team' };
  await tool('schedule_google_meet', args);
  await tool('schedule_google_meet', args);
  assert.equal(bookings.length, 1);
  assert.ok(Date.parse(bookings[0].startIso) >= before);
});
const { callScheduler, parseCallbackDueDate, isWithinScheduleWindow } = await import('../src/callScheduler.js');
const { buildCallReport } = await import('../src/reports.js');
function settle() { return new Promise(resolve => setImmediate(resolve)); }

async function fake(t, testMode = false) {
  const sessions = [], updates = [], ended = [], marks = [], audio = [], responses = [];
  const metrics = { startedAt: Date.now(), transfers: 0, reconnects: 0, playbackTimeouts: 0 };
  const live = await createGeminiLiveCallSession({
    client: { id: 1, Name: 'Example', Phone: 'fake' }, test: testMode, metrics,
    opening: { line: 'Test greeting', audio: Promise.resolve(Buffer.alloc(64)) },
    onAudio() {}, onMark: mark => marks.push(mark), onInterrupt() {}, onTranscript() {},
    onUpdate: patch => updates.push(patch), onError() {}, onEndCall: status => ended.push(status),
    connect: async params => {
      const s = { ...params, sendRealtimeInput: input => audio.push(input), close() {},
        sendToolResponse: data => responses.push(data.functionResponses[0].response.output) };
      sessions.push(s);
      return s;
    },
  });
  t.after(() => live.close());
  const message = data => sessions.at(-1).callbacks.onmessage(data);
  const tool = async (name, args) => {
    message({ toolCall: { functionCalls: [{ name, args }] } });
    await settle();
    return responses.at(-1);
  };
  message({ serverContent: { inputTranscription: { text: 'I need an app' } } });
  return { live, sessions, updates, ended, tool, audio, metrics };
}

function checkMeetHandoff(prompt) {
  assert.ok(prompt.includes(salesBasics));
  assert.match(prompt, /say yes to exploring their specific idea/);
  assert.match(prompt, /Never dismiss a project/);
  assert.doesNotMatch(prompt, /Decline explicit|prohibited request/);
  assert.match(prompt, /Ask their budget once/);
  assert.match(prompt, /Stop speaking immediately after each question/);
  assert.match(prompt, /Never substitute a familiar name/);
  assert.match(prompt, /If asked for our price, explain.*team.*offer a Google Meet/);
  assert.match(prompt, /After three rejected times, ask for their preferred day and time/);
  assert.doesNotMatch(prompt, /Collect [^.]*budget/i);
}

test('standard sessions and reconnects keep the no-quote rule', async t => {
  const { sessions } = await fake(t);
  sessions[0].callbacks.onclose({ code: 1011 });
  await settle();
  assert.equal(sessions.length, 2);
  for (const { config } of sessions) {
    assert.ok(config.systemInstruction.parts[0].text.includes(salesGuidance));
    assert.match(config.systemInstruction.parts[0].text, /Speak only natural American English/);
    assert.doesNotMatch(config.systemInstruction.parts[0].text, /[\u0900-\u097F]|Hinglish grammar|banwane|hazaar|₹/);
    checkMeetHandoff(config.systemInstruction.parts[0].text);
    assert.match(config.systemInstruction.parts[0].text, /Calendar is offline. Still offer Google Meet/);
    assert.doesNotMatch(JSON.stringify(config.tools), /schedule_google_meet/);
  }
});

for (const active of [false, true]) {
  test(`Duplex ${active ? 'active' : 'natural'} keeps the seller role, short answers and no estimates or fake lookups`, async t => {
    const original = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = 'mock';
    t.after(() => {
      if (original === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = original;
    });
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (options.method === 'DELETE') return Response.json({});
      requests.push(JSON.parse(options.body));
      return Response.json(url.endsWith('/auth_tokens') ? { auth_token: 'auth_tokens/mock' } : { id: 'local' });
    });
    const controller = new AbortController();
    const { times } = await createDuplexMic({ client: { Name: 'Test' }, language: 'hi', active, signal: controller.signal });
    controller.abort();
    const { system_instruction: prompt, tools, input } = requests[0];
    assert.deepEqual(tools.map(tool => tool.name), ['save_lead_details']);
    assert.ok(tools.every(t => t.type === 'function' && t.parameters.type === 'object'));
    assert.equal(input, undefined);
    assert.match(prompt, /Speak only natural American English/);
    assert.equal(requests[0].generation_config.speech_config[0].language, 'en-US');
    checkMeetHandoff(prompt);
    assert.doesNotMatch(prompt, /[\u0900-\u097F]|banwane|hazaar|₹|kya yeh sahi/);
    assert.match(prompt, /Google Meet/);
    assert.equal(new Set(times).size, 2);
    assert.ok(times.every(slot => slot.includes('IST') && prompt.includes(slot)));
    assert.doesNotMatch(prompt, /suggest_meeting_time|Use tool results only/);
    assert.match(prompt, /Answer first/);
    assert.match(prompt, /project and its purpose, then their name if unknown, the target delivery timeline and their budget/);
    assert.doesNotMatch(prompt, /request_team_meeting/);
    assert.ok(tools[0].parameters.properties.budget);
    assert.ok(tools[0].parameters.properties.preferred_time);
    assert.match(prompt, /Never assume a website/);
    assert.match(prompt, /Never claim availability, a booking or a sent invitation/);
    assert.match(prompt, /Never give or endorse a price, estimate, range/);
    assert.match(prompt, /Never claim to look up costs/);
    assert.match(prompt, /Never simulate a search/);
    assert.match(prompt, /one or two short sentences/);
    assert.match(prompt, /Speak only as the caller/);
  });
}

test('partial updates keep qualification and callback fields intact', async t => {
  const { tool, updates } = await fake(t);
  await tool('save_lead_details', { service_type: 'App', budget: '100', requirements: 'Android', timeline: 'April' });
  await tool('save_lead_details', { call_rating: 'great', budget: '', requirements: 'Unknown' });
  assert.deepEqual(updates[1], { Rating: 'great', Rating_Asked: 'true' });
  assert.equal(Object.assign({}, ...updates).Budget, '100');
});
test('calendar-connected calls can schedule an agreed Meet and save the link once', async t => {
  connected = true;
  t.after(() => { connected = false; bookings.length = 0; });
  const { tool, updates, sessions } = await fake(t);
  const { config } = sessions[0];
  checkMeetHandoff(config.systemInstruction.parts[0].text);
  assert.match(JSON.stringify(config.tools), /schedule_google_meet/);
  const start_iso = '2099-05-01T11:00:00+05:30';
  await tool('check_calendar_availability', { date: '2099-05-01' });
  const args = { start_iso, summary: 'Team discussion', client_email: 'test@example.invalid' };
  await tool('schedule_google_meet', args);
  await tool('schedule_google_meet', args);
  assert.equal(bookings.length, 1);
  assert.equal(bookings[0].attendeeEmail, args.client_email);
  assert.equal(updates[0].Meeting_Link, 'https://meet.invalid/test');
  assert.equal(updates[0].Interested, 'Yes');
});
test('preferred Meet time survives lead updates without recording a booking', async t => {
  const { tool, updates, sessions } = await fake(t);
  assert.match(JSON.stringify(sessions[0].config.tools), /request_team_meeting/);
  assert.equal((await tool('request_team_meeting', {})).ok, false);
  assert.equal(updates.length, 0);
  const response = await tool('request_team_meeting', { preferred_time: 'Monday after 3 pm IST' });
  assert.equal(response.booked, false);
  await tool('save_lead_details', { call_summary: 'Customer wants a custom game' });
  const lead = Object.assign({}, ...updates);
  assert.equal(lead.Interested, 'Yes');
  assert.match(lead.Call_Summary, /Monday after 3 pm IST.*custom game/);
  assert.equal(lead.Meeting_Time, undefined);
  assert.equal(lead.Meeting_Link, undefined);
  await tool('save_lead_details', { interested: 'No', call_summary: 'Declined further contact' });
  assert.equal(updates.at(-1).Call_Summary, 'Declined further contact');
});
test('calendar outage retains the accepted time and email for the team without duplicate invitations', async t => {
  connected = calendarFailure = true;
  t.after(() => { connected = calendarFailure = false; bookings.length = 0; });
  const { tool, updates } = await fake(t);
  const availability = await tool('check_calendar_availability', { date: '2099-05-01' });
  assert.match(availability.next, /request_team_meeting/);
  const args = { start_iso: '2099-05-01T11:00:00+05:30', summary: 'Team', client_email: 'test@example.invalid' };
  const response = await tool('schedule_google_meet', args);
  assert.equal(response.ok, false);
  assert.equal(response.booked, false);
  assert.equal(response.pending, true);
  await tool('schedule_google_meet', args);
  assert.equal(bookings.length, 1);
  assert.equal(updates[0].Email, args.client_email);
  assert.equal(updates[0].Interested, 'Yes');
  assert.match(updates[0].Call_Summary, /pending team confirmation.*2099.*IST/);
  assert.equal(updates[0].Meeting_Link, undefined);
});
test('mic tests never persist changes and do not offer calendar tools', async t => {
  connected = true;
  t.after(() => { connected = false; });
  const { tool, updates, sessions } = await fake(t, true);
  checkMeetHandoff(sessions[0].config.systemInstruction.parts[0].text);
  assert.match(sessions[0].config.systemInstruction.parts[0].text, /Never claim availability/);
  const request = await tool('request_team_meeting', { preferred_time: 'Friday at 11 AM IST' });
  assert.equal(request.pending, true);
  assert.equal(request.booked, false);
  await tool('schedule_google_meet', { start_iso: '2099-05-01T11:00:00+05:30', summary: 'Test' });
  assert.equal(bookings.length, 0);
  await tool('save_lead_details', { interested: 'No' });
  assert.equal(updates.length, 0);
  assert.ok(!JSON.stringify(sessions[0].config.tools).includes('schedule_google_meet'));
});
test('reconnect once, ignore stale socket events, then fail cleanly', async t => {
  const { sessions, live, audio, ended } = await fake(t);
  sessions[0].callbacks.onclose({ code: 1011 });
  live.sendPcm16k(Buffer.alloc(640));
  await settle();
  assert.equal(sessions.length, 2);
  assert.ok(audio[0].audio.data);
  sessions[0].callbacks.onclose({ code: 1011 });
  assert.deepEqual(ended, []);
  sessions[1].callbacks.onclose({ code: 1011 });
  assert.deepEqual(ended, ['Failed']);
});
test('IST callbacks use full dates and reject vague input', () => {
  const last = '13/12/2026, 9:00:00 pm';
  assert.equal(parseCallbackDueDate('14/12/2026 11:00 AM', last).toISOString(), '2026-12-14T05:30:00.000Z');
  assert.equal(parseCallbackDueDate('in 10 minutes', last).toISOString(), '2026-12-13T15:40:00.000Z');
  assert.equal(parseCallbackDueDate('maybe 5', last), null);
  assert.equal(isWithinScheduleWindow({ days: [1], startTime: '22:00', endTime: '04:00' }, new Date('2026-12-15T02:00:00+05:30')), true);
});
test('disabled and closed schedules cannot make callbacks', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-14T11:02:00+05:30') });
  rows = [{ id: 1, Status: 'Completed', Interested: 'Callback', Last_Called: '13/12/2026, 9:00:00 pm', Callback_Time: 'Tomorrow 11 AM' }];
  callScheduler.config = { enabled: false, maxConcurrent: 1, days: [1], startTime: '10:00', endTime: '12:00' };
  let count = 0;
  callScheduler.dialer = async () => count++;
  await callScheduler.tick();
  callScheduler.config.enabled = true;
  callScheduler.config.days = [];
  await callScheduler.tick();
  assert.equal(count, 0);
  callScheduler.config.days = [1];
  await callScheduler.tick();
  assert.equal(count, 1);
});
test('repeated attempts and legacy provider labels reconcile without double counting', () => {
  const timestamp = '14/12/2026, 11:00:00 am';
  rows = ['Completed', 'No User Response', 'Normal Clearing'].map((Status, i) => ({
    Last_Called: timestamp, Phone: String(100 + i), Status, Interested: '',
  }));
  history = { '100': [{ timestamp, attemptId: 'a', status: 'IVR' }, { timestamp, attemptId: 'b', status: 'Completed' }] };
  const { summary } = buildCallReport({ period: 'custom', from: '2026-12-14', to: '2026-12-14' });
  assert.equal(summary.totalCallAttempts, 4);
  assert.equal(summary.noAnswer, 1);
  assert.equal(summary.outcomes.IVR, 1);
  assert.equal(summary.outcomes['Unclassified disconnect'], 1);
});

test('a later redial does not erase earlier report rows or substitute newer details', () => {
  rows = [{ Phone: '100', Status: 'Failed', Last_Called: '15/12/2026, 11:00:00 am' }];
  history = { '100': [{ timestamp: '14/12/2026, 9:00:00 am', status: 'Completed',
    attemptId: 'prior', lead: { Interested: 'Yes', Budget: '100' }, meetingBooked: true }] };
  const report = buildCallReport({ period: 'custom', from: '2026-12-14', to: '2026-12-14' });
  assert.equal(report.summary.totalLeadsCalled, 1);
  assert.equal(report.summary.meetingsBooked, 1);
  assert.equal(report.rows[0].Budget, '100');
  assert.equal(report.rows[0].Status, 'Completed');
});
