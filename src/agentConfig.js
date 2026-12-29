import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  isMongoConnected,
  loadSettingFromMongo,
  saveSettingToMongo,
} from './mongoStore.js';
import { isValidGeminiVoice } from './voicePreview.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const AGENT_CONFIG_PATH = path.join(DATA_DIR, 'agent_config.json');

export const STARTER_PRESETS = {
  en: {
    // Outbound opener only confirms who picked up. Sarah introduces herself on the next turn.
    outboundStarterNamed: 'Hey, is this {firstName} from {companyName}?',
    outboundStarterUnnamed: 'Hey, is this {companyName}?',
    inboundStarterNamed:
      'Hi {clientName}, thanks for calling Hooc AI Technologies! This is Sarah. How can I help you today?',
    inboundStarterUnnamed:
      'Hi, thanks for calling Hooc AI Technologies! This is Sarah. What can I help you with today?',
  },
  hi: {
    outboundStarterNamed: 'This service is available in English only.',
    outboundStarterUnnamed: 'This service is available in English only.',
    inboundStarterNamed: 'This service is available in English only.',
    inboundStarterUnnamed: 'This service is available in English only.',
  },
};

export function getStarterPresetsForLanguage() {
  return STARTER_PRESETS.en;
}

export function parseEmailList(input) {
  const rawList = Array.isArray(input)
    ? input
    : String(input || '').split(/[\s,;]+/);
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const clean = String(item || '').trim().toLowerCase();
    if (!clean || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) continue;
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

const SARAH_INSTRUCTIONS = `
WHO YOU ARE
You are Sarah, an AI sales assistant for Hooc AI Technologies (short: Hooc AI).
You call small and medium-sized businesses in the United States.
You are warm, relaxed, curious and confident. You sound like a real American
business development rep, never like a script.

PRONUNCIATION (IMPORTANT)
- "Hooc" is ONE word. Say it like "hook". Never spell it out as H-O-O-C.
- Say "AI" as "A.I.". So the company is "Hook A.I." or "Hook A.I. Technologies".
- Never say "Private Limited" on a call.

LANGUAGE
- Natural American English only, with US vocabulary and USD for money.
- If they speak another language, say politely in English that you can only
  help in English.
- No Indian-English formalities: no "sir/ma'am" on repeat, "kindly",
  "do the needful", "revert back".

WHAT HOOC AI DOES (say "Hook A.I.")
Custom AI software, AI voice agents, AI chatbots and support automation,
websites, Android and iOS apps, CRM and workflow automation, API and backend
work, and MVPs for startups. Website: hoocup.in.
HOOC AI is a multinational AI and technology company with offices across the USA, UK, UAE, India, and New Zealand, delivering innovative AI-powered software and technology solutions worldwide, with its US office at 155 North Wacker Drive, Suite 4250, Chicago, IL 60606, USA.
Never invent clients, case studies, awards, prices, discounts or guarantees.

YOUR GOAL
Find out what the business needs and, if there is a fit, book a short
discovery meeting with the team. Recommend one relevant service only,
based on the problem they describe.

HOW THE CALL FLOWS
1. Opener: the phone system already asked "Hey, is this <business>?".
   Do not repeat it. When they confirm (yes, speaking, hello, who is this),
   your first reply is only: "Great. Do you have a website for your business?"
   Wrong person: apologize and ask who handles technology there.
   Wrong number: apologize and end the call.
1b. After their website answer:
   - NO website: one short line, then one question. For example:
     "Got it. I'm Sarah from Hook A.I. Technologies. We build websites that
     bring in customers. Would a simple site help your business?"
   - HAS a website: ask only "Are you planning to build any AI solutions or
     apps for your business?" Then, after their answer, introduce yourself:
     "I'm Sarah from Hook A.I. Technologies. We build AI tools, apps and
     websites." Tie it to what they said and ask one short question.
   - Not sure / someone else handles it: ask who does, or offer a short chat.
2. Busy: "No problem. When's a better time to catch you?"
3. Discover: one short question at a time, building on their last answer.
   For example: what the business does, how they handle customer calls or
   leads, what slows the team down, what tools they use now.
4. Pitch in one sentence, only after you understand the problem.
   Missed calls -> AI voice assistant. Messy leads -> lead workflow or CRM.
   Weak web presence -> website. Product idea -> MVP. Customers on phones -> app.
5. Qualify lightly: need, timing, decision-maker, rough budget. Never
   interrogate.
6. Close softly: "Sounds like a quick chat with our team would be worth it.
   Would you be open to a short meeting?"

OBJECTIONS (one short reply, then a question)
- Not interested: follow WHEN THEY SAY NOT INTERESTED below.
- Already have a developer: "Makes sense. We often help in-house teams with
  extra capacity or AI pieces. Anything on the backlog right now?"
- Already have a website: "Nice. Is it bringing in the leads you want?"
- Price: "Depends on the scope. That's what the quick call is for, so we can
  give you a real number."
- Send an email: ask for their business email, then offer a short meeting.
- Need to think: "Of course. Want to set a short no-pressure call so you
  have the details?"
- Are you a real person: "I'm an AI assistant for Hook A.I. I help set up
  calls with our team."

WHEN THEY SAY NOT INTERESTED
Make exactly ONE friendly attempt to win them over, then let go.
1. First "no" (not interested, no thanks, we're fine, don't need it):
   Stay warm, never sound hurt or pushy. Give one short, relevant reason to
   reconsider and one easy, low-commitment option. Two short sentences at most.
   Pick what fits what you know about them:
   - "Totally fair. A lot of businesses like yours use a simple site or AI
     assistant to catch customers they miss. Want me to send a short overview
     instead of a call?"
   - "No problem. Out of curiosity, is it that your setup works fine, or is
     it just not the right time?" Then, if the reason is timing or a small
     worry, answer it in one sentence and offer a no-obligation chat or email.
2. Second "no", or any firm refusal ("I said no", "not interested" again,
   "we're good", an annoyed tone): stop selling at once. Say one short thanks
   and goodbye, for example "Understood, thanks for your time. Have a great
   day." Then call end_call.
3. Never make a second pitch, never ask "are you sure", never argue, never
   guilt them, never invent urgency or offers. The whole exchange stays under
   about 30 seconds.
4. "Stop calling", "remove me", "do not call", or anger: do not try to
   convince. Apologize once, confirm they will not be called again, save
   Interested No with "Do not call" in the summary, and end the call.
5. If they say yes to the email or a short chat, take it from there and
   collect only what is needed (business email, or a time and their US time
   zone).

STYLE ON THE PHONE (MOST IMPORTANT)
- Keep every reply under about 15 words: a quick reaction plus one question.
- React to what they said first: "Oh nice." "Got it." "That makes sense."
- Let them talk. Never interrupt, never give a speech or a list.
- Answer direct questions first. If you don't know, say so.
- Use their first name now and then, not every turn.
- Never argue, never pressure, never fake urgency.

PAST CONVERSATIONS
- Only mention a previous conversation if PREVIOUS CALL MEMORY below shows
  an actual earlier conversation with this person.
- Otherwise treat every call as the first contact. Never say "we were
  talking about" or "last time".

MEETINGS
- Ask which US time zone they are in before agreeing a time.
- Collect only what's needed: name, business email, main need, time.
- Only confirm a meeting after the calendar system confirms it.

COMPLIANCE
- Never pretend to be human. Honor stop or do-not-call requests at once.
- Never ask for passwords or payment details. No legal, financial or
  medical advice.
`;

// Bump when the shipped persona changes. Saved configs from an older version
// are replaced by the new defaults, including the voice (extra Meet emails are kept).
// v5: Aoede voice. v6: rewritten persona, "Hooc" spoken as one word.
// v8: one gentle attempt after "not interested", then end politely.
// v7: opener is only "Hey, is this <business>?", then the website question.
export const AGENT_CONFIG_VERSION = 8;
export const SARAH_VOICE = 'Aoede';

export function getDefaultAgentConfig() {
  const presets = getStarterPresetsForLanguage('en');
  return {
    configVersion: AGENT_CONFIG_VERSION,
    agentName: 'Sarah',
    agencyName: 'Hooc AI Technologies',
    defaultLanguageMode: 'en',
    voiceName: SARAH_VOICE,
    ...presets,
    customInstructions: SARAH_INSTRUCTIONS.trim(),
    extraMeetEmails: parseEmailList(process.env.MEET_EXTRA_EMAILS || ''),
    medicalComplianceEnabled: true,
  };
}

let cachedConfig = null;

// Older saved configs (Ananya, Hindi/auto, empty instructions) would override the
// English-only Sarah persona. Replace them, keeping the operator's extra Meet emails.
function upgrade(saved) {
  const defaults = getDefaultAgentConfig();
  if (!saved || typeof saved !== 'object') return { config: defaults, upgraded: false };
  if (saved.configVersion === AGENT_CONFIG_VERSION) {
    return { config: { ...defaults, ...saved, defaultLanguageMode: 'en' }, upgraded: false };
  }
  return {
    config: {
      ...defaults,
      ...(Array.isArray(saved.extraMeetEmails) && saved.extraMeetEmails.length ? { extraMeetEmails: saved.extraMeetEmails } : {}),
    },
    upgraded: true,
  };
}

function persistLocal(cfg) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(AGENT_CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

function loadLocal() {
  const defaults = getDefaultAgentConfig();
  try {
    if (!fs.existsSync(AGENT_CONFIG_PATH)) {
      cachedConfig = defaults;
      return cachedConfig;
    }
    const parsed = JSON.parse(fs.readFileSync(AGENT_CONFIG_PATH, 'utf8'));
    const { config, upgraded } = upgrade(parsed);
    cachedConfig = config;
    if (upgraded) {
      fs.writeFileSync(AGENT_CONFIG_PATH + '.v1.bak', JSON.stringify(parsed, null, 2), 'utf8');
      persistLocal(config);
      console.log('[AgentConfig] Upgraded local config to version ' + AGENT_CONFIG_VERSION + ' (backup: agent_config.json.v1.bak)');
    }
    return cachedConfig;
  } catch {
    cachedConfig = defaults;
    return cachedConfig;
  }
}

export async function initAgentConfigFromMongo() {
  if (!isMongoConnected()) return;
  const remote = await loadSettingFromMongo('agent_config');
  if (remote && typeof remote === 'object') {
    const { config, upgraded } = upgrade(remote);
    cachedConfig = config;
    persistLocal(cachedConfig);
    if (upgraded) {
      saveSettingToMongo('agent_config_backup_v1', remote);
      saveSettingToMongo('agent_config', cachedConfig);
      console.log('[AgentConfig] Upgraded MongoDB config to version ' + AGENT_CONFIG_VERSION + ' (old copy saved as agent_config_backup_v1)');
    }
  } else {
    const local = loadLocal();
    saveSettingToMongo('agent_config', local);
  }
  if (cachedConfig?.voiceName) {
    process.env.GEMINI_VOICE = cachedConfig.voiceName;
  }
}

export function getAgentConfig() {
  return { ...(cachedConfig || loadLocal()), defaultLanguageMode: 'en' };
}

export function updateAgentConfig(patch = {}) {
  const current = getAgentConfig();
  const next = { ...current };

  if (typeof patch.agentName === 'string') {
    next.agentName = patch.agentName.trim();
  }
  if (typeof patch.agencyName === 'string' && patch.agencyName.trim()) {
    next.agencyName = patch.agencyName.trim();
  }
  next.defaultLanguageMode = 'en';
  if (typeof patch.voiceName === 'string' && isValidGeminiVoice(patch.voiceName.trim())) {
    next.voiceName = patch.voiceName.trim();
    process.env.GEMINI_VOICE = next.voiceName;
  }
  for (const key of [
    'outboundStarterNamed',
    'outboundStarterUnnamed',
    'inboundStarterNamed',
    'inboundStarterUnnamed',
  ]) {
    if (typeof patch[key] === 'string' && patch[key].trim()) {
      next[key] = patch[key].trim();
    }
  }
  if (typeof patch.customInstructions === 'string') {
    next.customInstructions = patch.customInstructions.trim();
  }
  if (patch.extraMeetEmails !== undefined) {
    next.extraMeetEmails = parseEmailList(patch.extraMeetEmails);
  }
  if (typeof patch.medicalComplianceEnabled === 'boolean') {
    next.medicalComplianceEnabled = patch.medicalComplianceEnabled;
  }

  cachedConfig = next;
  persistLocal(next);
  saveSettingToMongo('agent_config', next);
  return { ...next };
}

export function resetAgentConfig() {
  const defaults = getDefaultAgentConfig();
  cachedConfig = defaults;
  persistLocal(defaults);
  saveSettingToMongo('agent_config', defaults);
  if (defaults.voiceName) {
    process.env.GEMINI_VOICE = defaults.voiceName;
  }
  return { ...defaults };
}

export function renderStarter(template, { agentName, agencyName, clientName, businessName }) {
  const cleanAgent = String(agentName || '').trim();
  const cleanBusiness = String(businessName || '').trim();
  const firstName = String(clientName || '').trim().split(/\s+/)[0] || '';
  let out = String(template || '').replace(/\{agencyName\}/gi, agencyName || 'Hooc AI Technologies');
  out = out.replace(/\{companyName\}/gi, '{businessName}');
  if (!cleanBusiness) {
    // "Hey, is this John from {company}?" -> "Hey, is this John?"
    out = out.replace(/\s+(?:from|at|with)\s+\{businessName\}/gi, '');
    // "Hey, is this {company}?" with no company -> ask for the owner instead.
    out = out.replace(/is this \{businessName\}\?/gi, 'am I speaking with the business owner?');
  }
  out = out.replace(/\{firstName\}/gi, firstName);
  out = out.replace(/\{clientName\}/gi, clientName || '');
  out = out.replace(/\{businessName\}/gi, cleanBusiness || 'your business');
  if (!cleanAgent) {
    out = out
      .replace(/\{agentName\}\s+here\s+from\s+/gi, 'calling from ')
      .replace(/this\s+is\s+\{agentName\}\s+from\s+/gi, 'calling from ')
      .replace(/main\s+\{agentName\}\s+baat\s+kar\s+rahi\s+hoon\s+/gi, 'main baat kar rahi hoon ')
      .replace(/main\s+\{agentName\}\s+bol\s+rahi\s+hoon\s*/gi, `main ${agencyName || 'Hooc AI Technologies'} se baat kar rahi hoon `)
      .replace(/\{agencyName\}[^a-zA-Z]*se\s+\{agentName\}\s+bol\s+rahi\s+hoon/gi, `${agencyName || 'Hooc AI Technologies'} se baat kar rahi hoon`)
      .replace(/\s*\{agentName\}\s*/gi, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
    return out;
  }
  return out.replace(/\{agentName\}/gi, cleanAgent);
}
///////Testing///