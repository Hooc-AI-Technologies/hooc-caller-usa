import { createPlayback } from './media.js';

const normalize = text => text.toLowerCase().replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
const pickup = /^(?:(?:hello+|helo|hi|hey|yes|ji|haan?|han|haanji|boliye|bolie|bolo|bataiye|bataye|bataiyega|namaste|हेलो|हैलो|हलो|जी|हां|हाँ|बोलिए|बोलिये|बोलो|बताइए|बताइये|बताएं|बताएँ|नमस्ते)\s*)+$/u;
const transfer = /^(?:welcome to |thank you for calling )?(?:just\s*dial|जस्ट\s*डायल)(?:$| (?:is|में|से आपका|पर|connect|welcomes))|(?:your|this|the) call (?:is being|will be|may be|has been) (?:routed|transferred|recorded|forwarded|connected)|call (?:may be |is |will be )?recorded|quality (?:assurance|purpose)|training (?:and|purpose)|connecting (?:you|your)|(?:getting|being) (?:forwarded|connected)|connected (?:by|through|via) (?:just\s*dial|जस्ट\s*डायल)|please wait while|कॉल.{0,24}(?:रिकॉर्ड|कनेक्ट|जोड़|मिलाई|मिलाया)|जस्ट\s*डायल.{0,30}(?:स्वागत|कॉल)|(?:call|aapki call).{0,25}(?:record ki|connect ki)|कृपया प्रतीक्षा/u;
const voicemail = /(?:leave|record) (?:your |a )?(?:voice ?)?message|after (?:the )?(?:tone|beep)|mailbox is full|बीप के बाद|संदेश रिकॉर्ड/u;
const menu = /(?:press (?:\d|one|two|three)|\d दबा[एइ]).*(?:press|option|menu|language|दबा)|(?:for english|select (?:a |your )?language|हिंदी के लिए).*(?:press|दबा)/u;
const hold = /put (?:your|the) call on hold|please stay on the line|होल्ड पर रखा/u;
const meaningful = /busy|wrong number|who (?:is|are)|why (?:did|are)|kaun|kon bol|kya (?:kaam|kam)|not interested|don t call|stop calling|बिजी|व्यस्त|गलत नंबर|कौन|क्या काम|मत कर|नहीं चाहिए/u;

// Detect sustained narrowband ringback, never a single loud frame or a spoken hello.
function ringTone(pcm) {
  const n = pcm.length / 2;
  if (n < 240) return false;
  let energy = 0;
  for (let i = 0; i < n; i++) energy += pcm.readInt16LE(i * 2) ** 2;
  if (energy / n < 100 ** 2) return false;
  return [400, 425, 440, 480].some(hz => {
    const c = 2 * Math.cos(2 * Math.PI * hz / 16000);
    let a = 0, b = 0;
    for (let i = 0; i < n; i++) {
      const v = pcm.readInt16LE(i * 2) + c * a - b;
      b = a;
      a = v;
    }
    return 2 * (a*a + b*b - c*a*b) / (n * energy) > 0.72;
  });
}

export function createConversation({ outbound, opener, speak, send, mark, clear, end, log, transcript, metrics }) {
  let state = 'pickup', greeting, greeted = false, human = false, ended = false;
  let ready = false;
  const asksQuestion = /[?？]/u.test(opener);
  let asked = false, waitingForReply = false;
  let humanCandidate = false, suppress = false, generating = false, nudges = 0, ringMs = 0;
  let lastTextAt = 0, phrase = '', lastBridgeAt = 0, lastToneAt = 0, goodbye = '';
  const timers = new Map();
  function cancel(...keys) {
    for (const key of keys) {
      clearTimeout(timers.get(key));
      timers.delete(key);
    }
  }
  function later(key, ms, fn) {
    cancel(key);
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      if (!ended) fn();
    }, ms));
  }
  function stop() {
    ended = true;
    cancel(...timers.keys());
    player.reset(false);
  }
  function finish(status, explanation) {
    if (ended) return;
    stop();
    end(status || ((human || humanCandidate) ? 'Completed' : 'No Response'), explanation);
  }
  function silence() {
    cancel('nudge');
    if (state !== 'listening' || player.busy || generating) return;
    if (nudges >= 1) return;
    later('nudge', waitingForReply ? 15000 : 8500, () => {
      if (state !== 'listening' || player.busy || generating) return;
      nudges++;
      waitingForReply = false;
      suppress = false;
      speak(nudges === 1 && outbound && !human && !asksQuestion
        ? 'Briefly explain why you called and ask one relevant question. Do not repeat your name or greeting.'
        : 'Ask only whether they can hear you, in one short question in English. Stop and wait. No sales questions.');
      silence();
    });
  }
  function watchdog() {
    later('idle', 60000, () => {
      if (state === 'transfer') finish('No Answer', 'Transfer ended without a human pickup');
      else if (state === 'hold') finish('On Hold', 'Caller remained on hold');
      else finish(human ? 'Completed' : 'No Response', 'No further caller response');
    });
  }
  const player = createPlayback({
    send, mark, clear,
    onTimeout: () => { metrics.playbackTimeouts++; },
    onPlayed(kind) {
      if (kind === 'intro' && state === 'intro') {
        state = 'listening';
        phrase = '';
        // Discard any late model reply to a pickup "hello". The next real
        // caller utterance or the silence check starts the conversation.
        suppress = true;
        waitingForReply = asksQuestion;
      }
      if (state === 'closing' && !player.busy && !generating) return finish();
      silence();
    },
  });
  function resetSpeech() {
    asked = waitingForReply = false;
    generating = false;
    goodbye = '';
    player.reset();
  }
  function bridge() {
    if (human || ended || state === 'closing') return;
    if (state !== 'transfer') {
      state = 'transfer';
      metrics.transfers++;
      log('Transfer detected. Waiting for the person to answer.');
      humanCandidate = false;
      resetSpeech();
      cancel('open', 'nudge', 'pickup', 'human');
      watchdog();
    }
    suppress = true;
    phrase = '';
    lastBridgeAt = Date.now();
  }
  function introduce() {
    if (ended || state !== 'pickup' || !ready || !greeting) return;
    state = 'intro';
    greeted = true;
    metrics.introAt = Date.now();
    phrase = '';
    transcript('ai', opener);
    player.audio(greeting);
    player.finish('intro');
  }
  function onInput(chunk) {
    if (ended || state === 'closing') return;
    const now = Date.now();
    const gap = now - lastTextAt;
    lastTextAt = now;
    if (gap > 1600) phrase = '';
    phrase = (phrase + chunk).slice(-480);
    const text = normalize(phrase);
    const single = normalize(chunk);
    if (!text) return;
    asked = waitingForReply = false;
    cancel('nudge');
    nudges = 0;
    if (!human && outbound && /^(?:welcome to just|आपकी कॉल|thank you for calling just|please wait while)/u.test(text)) {
      bridge();
      return;
    }
    if (!human && (voicemail.test(text) || menu.test(text))) {
      return finish(voicemail.test(text) ? 'Voicemail' : 'IVR', 'Automated answering system');
    }
    if (outbound && !human && (transfer.test(text) || transfer.test(single))) {
      bridge();
      return;
    }
    if ((state === 'transfer' || state === 'hold') && hold.test(text)) return;
    if (hold.test(text)) {
      state = 'hold';
      suppress = true;
      resetSpeech();
      cancel('open', 'human');
      watchdog();
      phrase = '';
      return;
    }
    if (state === 'transfer') {
      // Do not promote the next fragment of a carrier message to a person.
      const hello = pickup.test(single) || pickup.test(text) ||
        /^(?:hello|हेलो|हैलो|जी|haan|yes|hi) (?:this is|speaking|बोल|बताइ|bol|bata)/u.test(single);
      if (meaningful.test(text)) {
        state = 'listening';
        human = true;
        suppress = false;
        cancel('pickup');
        watchdog();
        return;
      }
      if (hello || (gap > 1800 && now - lastBridgeAt > 1800 && now - lastToneAt > 220 && text.split(' ').length >= 3)) {
        later('pickup', 300, () => {
          if (state !== 'transfer') return;
          state = 'pickup';
          ready = true;
          log('Person answered after transfer. Starting the outbound introduction.');
          watchdog();
          introduce();
        });
      }
      return;
    }
    if (state === 'hold') {
      if (!pickup.test(single) && !meaningful.test(text) && gap < 1600) return;
      state = 'listening';
      suppress = false;
    }
    watchdog();
    if (!human && outbound && greeted && state === 'listening' && pickup.test(text) &&
        now - (metrics.introAt || metrics.startedAt) > 8000 && !metrics.transfers) {
      // A delayed first pickup may follow unannounced ringback.
      metrics.transfers++;
      suppress = true;
      resetSpeech();
      state = 'pickup';
      introduce();
      return;
    }
    if (state === 'pickup' || state === 'intro') {
      if (pickup.test(text) || (!meaningful.test(text) && text.split(' ').length < 2 && text.length < 8)) {
        suppress = true;
        return;
      }
      cancel('open');
      if (state === 'intro') player.reset();
      state = 'listening';
    }
    suppress = false;
    // Transcripts arrive in fragments. Keep the first phrase provisional so
    // a partial carrier announcement cannot permanently disable bridge detection.
    humanCandidate = true;
    if (meaningful.test(text)) human = true;
    else later('human', 1400, () => {
      if (state === 'listening' && humanCandidate) human = true;
    });
    if (player.busy && !generating) player.reset();
    silence();
  }

  watchdog();
  return {
    start(prepared) {
      // The renderer owns its timeout. Slow preparation never authorizes a
      // second, improvised greeting from the conversational session.
      prepared.then(data => {
        if (ended) return;
        if (!data?.length) throw new Error('No greeting audio received');
        greeting = data;
        introduce();
      }).catch(err => {
        if (ended || !['pickup', 'transfer'].includes(state)) return;
        const reason = 'Greeting preparation failed: ' + err.message;
        log(reason);
        finish('Failed', reason);
      });
      later('open', outbound ? 550 : 200, () => {
        ready = true;
        introduce();
      });
    },
    observe(pcm) {
      if (!outbound || human || ended || state === 'closing' || state === 'hold') return;
      if (ringTone(pcm)) {
        lastToneAt = Date.now();
        ringMs += pcm.length / 32;
        if (ringMs >= 260) {
          cancel('pickup');
          bridge();
        }
      } else if (Date.now() - lastToneAt > 90) ringMs = 0;
    },
    receive(sc) {
      if (ended) return;
      if (sc.interrupted && state === 'listening') {
        asked = waitingForReply = false;
        player.reset();
        generating = false;
        goodbye = '';
      }
      if (sc.inputTranscription?.text) {
        if (state !== 'closing') goodbye = '';
        transcript('client', sc.inputTranscription.text);
        onInput(sc.inputTranscription.text);
      }
      if (ended) return;
      if (!suppress && ((!waitingForReply && state === 'listening') || state === 'closing')) {
        if (sc.outputTranscription?.text) {
          const text = sc.outputTranscription.text;
          if (/[?？]/u.test(text)) asked = true;
          goodbye = (goodbye + text).slice(-180);
          transcript('ai', text);
        }
        for (const part of sc.modelTurn?.parts || []) {
          if (part.inlineData?.mimeType?.startsWith('audio/') && part.inlineData.data) {
            generating = true;
            cancel('nudge');
            player.audio(Buffer.from(part.inlineData.data, 'base64'));
          }
        }
      }
      if (sc.turnComplete) {
        const hadAudio = generating;
        generating = false;
        if (human || state === 'transfer') phrase = '';
        if (state === 'listening' && humanCandidate) suppress = false;
        if (hadAudio && asked && state === 'listening') waitingForReply = true;
        asked = false;
        if (hadAudio) player.finish('answer');
        else if (state === 'closing' && !player.busy) finish();
        else silence();
      }
    },
    acknowledge: player.acknowledge,
    get toolsAllowed() { return !ended && state === 'listening' && !suppress; },
    get human() { return human || humanCandidate; },
    get state() { return state; },
    get idle() { return !ended && state === 'listening' && !player.busy && !generating; },
    closeAfterSpeech() {
      state = 'closing';
      cancel('idle', 'open', 'nudge');
      const saidGoodbye = /goodbye|bye\b|have a (nice|good) day|अलविदा|धन्यवाद|shukriya|शुक्रिया/i.test(goodbye);
      later('closing', 12000, () => finish());
      if (saidGoodbye && !generating && !player.busy) finish();
      return saidGoodbye;
    },
    stop,
  };
}
