import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConversation } from '../src/conversation.js';
import { createInputQueue } from '../src/media.js';

async function setup(t, prepared = Promise.resolve(Buffer.alloc(1920)), opener = 'Calling about your website') {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10000 });
  const metrics = { startedAt: Date.now(), transfers: 0, playbackTimeouts: 0 };
  const events = [], marks = [];
  const capture = name => (...args) => events.push([name, ...args]);
  const flow = createConversation({
    outbound: true, metrics, opener,
    speak: capture('prompt'), send: capture('audio'), mark: name => marks.push(name),
    clear: capture('clear'), end: capture('end'), log: capture('log'), transcript: capture('text'),
  });
  flow.start(prepared);
  await Promise.resolve();
  return {
    flow, metrics, marks, events,
    tick: ms => t.mock.timers.tick(ms),
    input: text => flow.receive({ inputTranscription: { text } }),
    answer: text => flow.receive({ outputTranscription: { text },
      modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm', data: 'AAAAAA==' } }] }, turnComplete: true }),
    count: name => events.filter(e => e[0] === name).length,
  };
}

test('ordinary hello cannot interrupt introduction, busy caller can', async t => {
  const { flow, input, tick, count } = await setup(t);
  tick(550);
  flow.receive({ interrupted: true });
  input('हेलो');
  assert.equal(count('clear'), 0);
  assert.equal(flow.state, 'intro');
  input(' अभी बिजी हूँ');
  assert.equal(count('clear'), 1);
  assert.equal(flow.state, 'listening');
  tick(2500);
  assert.equal(count('audio'), 1);
});

test('Justdial connects, announces recording, rings again, then a person picks up', async t => {
  const { flow, input, answer, tick, count, marks, metrics } = await setup(t);
  tick(550);
  flow.acknowledge(marks[0]);
  input('Welcome to Just');
  input('dial. This call may be recorded');
  input(' for quality and training purposes.');
  assert.equal(flow.state, 'transfer');
  tick(12000);
  answer('Haan bataiye kya kaam hai aapko?');
  assert.equal(count('prompt'), 0);
  assert.equal(count('audio'), 1);
  input('हैलो');
  tick(350);
  assert.equal(metrics.transfers, 1);
  assert.equal(flow.state, 'intro');
  assert.equal(count('audio'), 2);
  flow.acknowledge(marks[0]);
  assert.equal(flow.state, 'intro');
  flow.acknowledge(marks[1]);
  assert.equal(flow.state, 'listening');
  input('जी बोलिए');
  answer('I called about your business.');
  assert.equal(count('audio'), 3);
  assert.equal(count('end'), 0);
});

test('bridge before greeting stays quiet and times out as no answer', async t => {
  const { input, tick, count, events } = await setup(t);
  input('Connecting your call');
  tick(60000);
  assert.equal(count('audio'), 0);
  assert.equal(events.at(-1)[1], 'No Answer');
});

test('voicemail and menu are distinct from transfers', async t => {
  const { input, events } = await setup(t);
  input('Please leave a message after the tone');
  assert.equal(events.at(-1)[1], 'Voicemail');
});
test('menu requires supporting evidence', async t => {
  const { input, events } = await setup(t);
  input('For English press one');
  assert.equal(events.at(-1)[1], 'IVR');
});

test('confirmed goodbye drains playback before hangup', async t => {
  const { flow, input, answer, tick, count, marks } = await setup(t);
  tick(550);
  flow.acknowledge(marks[0]);
  input('Thank you bye');
  answer('Goodbye');
  flow.closeAfterSpeech();
  tick(500);
  assert.equal(count('end'), 0);
  flow.acknowledge(marks[1]);
  assert.equal(count('end'), 1);
  tick(65000);
  assert.equal(count('end'), 1);
});

test('startup audio is delivered in order without a combined burst', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const frames = [];
  const q = createInputQueue(b => frames.push(b[0]), assert.fail);
  for (let i = 0; i < 50; i++) q.push(Buffer.alloc(640, i));
  assert.equal(frames.length, 0);
  q.start();
  assert.deepEqual(frames, [0]);
  for (let i = 0; i < 50; i++) t.mock.timers.tick(20);
  assert.deepEqual(frames, Array.from({ length: 50 }, (_, i) => i));
});

test('split Hindi recording disclaimer waits for the person before introduction', async t => {
  const { flow, tick, count, input, marks, answer } = await setup(t);
  input('जस्ट');
  input(' डायल में आपका स्वागत है।');
  input('आपकी कॉल रिकॉर्ड की जा रही है।');
  tick(18000);
  assert.equal(flow.state, 'transfer');
  assert.equal(count('audio'), 0);
  input('हाँ जी बोलिए');
  tick(350);
  assert.equal(flow.state, 'intro');
  answer('Haan bataiye');
  assert.equal(count('audio'), 1);
  flow.acknowledge(marks[0]);
  assert.equal(flow.state, 'listening');
});

test('acknowledgment waits for playback and a new customer question cancels the follow-up', async t => {
  const { flow, tick, count, input, marks } = await setup(t);
  tick(550);
  input('haan bataiye');
  tick(900);
  assert.equal(count('clear'), 0);
  assert.equal(count('prompt'), 0);
  flow.acknowledge(marks[0]);
  tick(300);
  input('Kaun bol raha hai?');
  tick(2000);
  assert.equal(count('prompt'), 0);
  assert.equal(flow.human, true);
});

test('missing playback mark falls back once without a second intro', async t => {
  const { flow, tick, count, metrics } = await setup(t);
  tick(550);
  tick(2500);
  assert.equal(metrics.playbackTimeouts, 1);
  assert.equal(flow.state, 'listening');
  assert.equal(count('audio'), 1);
});

test('ordinary customer mention of Justdial does not end the call', async t => {
  const { flow, input, tick, marks, count } = await setup(t);
  tick(550);
  flow.acknowledge(marks[0]);
  input('Aapko mera number Justdial se mila?');
  tick(2000);
  assert.equal(flow.state, 'listening');
  assert.equal(count('end'), 0);
});

test('a slow sales greeting stays protected and plays once without an extra question', async t => {
  const { promise, resolve } = Promise.withResolvers();
  const opener = 'Kya aapko website, app, ya tech solution ki zaroorat hai?';
  const { tick, count, input, answer, marks, events, flow } = await setup(t, promise, opener);
  tick(550);
  input('hello');
  tick(5500);
  assert.equal(flow.state, 'pickup');
  assert.equal(count('prompt'), 0);
  resolve(Buffer.alloc(1920));
  await Promise.resolve();
  assert.equal(flow.state, 'intro');
  assert.equal(count('audio'), 1);
  input('haan ji');
  flow.acknowledge(marks[0]);
  answer('Kya aapke paas thoda samay hai?');
  tick(3000);
  assert.equal(count('prompt'), 0);
  assert.equal(count('audio'), 1);
  assert.deepEqual(events.filter(e => e[1] === 'ai'), [['text', 'ai', opener]]);
  input('Mujhe app chahiye');
  answer('Kis type ki app?');
  assert.equal(count('audio'), 2);
});

test('a question blocks extra turns and allows just one delayed connection check', async t => {
  const { tick, count, input, answer, marks, flow } = await setup(t);
  tick(550);
  flow.acknowledge(marks[0]);
  input('I want an app');
  answer('What should it do?');
  flow.acknowledge(marks[1]);
  answer('When is your deadline?');
  assert.equal(count('audio'), 2);
  tick(14999);
  assert.equal(count('prompt'), 0);
  tick(1);
  assert.equal(count('prompt'), 1);
  tick(16000);
  assert.equal(count('prompt'), 1);
  input('It should take orders');
  answer('What is your name?');
  assert.equal(count('audio'), 3);
});

test('render errors surface instead of sending an improvised prompt', async t => {
  const { promise, reject } = Promise.withResolvers();
  const { events, tick, count } = await setup(t, promise);
  reject(new Error('Voice preview timed out'));
  await Promise.resolve();
  await Promise.resolve();
  tick(3000);
  assert.equal(count('prompt'), 0);
  assert.equal(count('audio'), 0);
  assert.deepEqual(events.at(-1), ['end', 'Failed', 'Greeting preparation failed: Voice preview timed out']);
});
