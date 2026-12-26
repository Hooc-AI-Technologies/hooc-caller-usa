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
    outboundStarterNamed:
      'Hi {clientName}, {agentName} here from {agencyName}—hope you are having a great day! I am actually their AI assistant calling you, and we build smart AI agents, websites, and apps like me to help businesses handle leads automatically—would you like to see how this could work for your business?',
    outboundStarterUnnamed:
      'Hi there, {agentName} here from {agencyName}—hope your day is going well! I am actually their AI assistant calling you, and we build smart AI agents, websites, and apps like me to help businesses handle leads automatically—would you like to see how this could work for you?',
    inboundStarterNamed:
      'Hello {clientName}, this is {agentName} from {agencyName}—how can I help you today?',
    inboundStarterUnnamed:
      'Hello, this is {agentName} from {agencyName}—how can I help you today?',
  },
  hi: {
    outboundStarterNamed:
      'Namaste {clientName} ji! Main {agentName} baat kar rahi hoon {agencyName} se—umeed hai aapka din accha ja raha hoga! Actually main unki AI assistant bol rahi hoon; hum businesses ke liye aise hi smart AI systems, websites aur apps banate hain jo aapki calls aur leads khud handle kar sakein—kya aap apne business ke liye kuch aisa dekhna chahenge?',
    outboundStarterUnnamed:
      'Namaste! Main {agentName} baat kar rahi hoon {agencyName} se—umeed hai aapka din accha ja raha hoga! Actually main unki AI assistant bol rahi hoon; hum businesses ke liye aise hi smart AI systems, websites aur apps banate hain jo aapki calls aur leads khud handle kar sakein—kya aap apne business ke liye kuch aisa dekhna chahenge?',
    inboundStarterNamed:
      'Namaste {clientName} ji, {agencyName} se {agentName} bol rahi hoon—batayiye main aapki kya help kar sakti hoon?',
    inboundStarterUnnamed:
      'Namaste, {agencyName} se {agentName} bol rahi hoon—batayiye main aapki kya help kar sakti hoon?',
  },
};

export function getStarterPresetsForLanguage(lang = 'auto') {
  return lang === 'hi' ? STARTER_PRESETS.hi : STARTER_PRESETS.en;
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

export function getDefaultAgentConfig() {
  const presets = getStarterPresetsForLanguage('auto');
  return {
    agentName: (process.env.AGENT_NAME || 'Ananya').trim(),
    agencyName: (process.env.AGENCY_NAME || 'Hooc AI Technologies').trim(),
    defaultLanguageMode: 'auto',
    voiceName: (process.env.GEMINI_VOICE || 'Sulafat').trim(),
    ...presets,
    customInstructions: '',
    extraMeetEmails: parseEmailList(process.env.MEET_EXTRA_EMAILS || ''),
    medicalComplianceEnabled: true,
  };
}

let cachedConfig = null;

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
    cachedConfig = { ...defaults, ...parsed };
    return cachedConfig;
  } catch {
    cachedConfig = defaults;
    return cachedConfig;
  }
}

export async function initAgentConfigFromMongo() {
  if (!isMongoConnected()) return;
  const defaults = getDefaultAgentConfig();
  const remote = await loadSettingFromMongo('agent_config');
  if (remote && typeof remote === 'object') {
    cachedConfig = { ...defaults, ...remote };
    persistLocal(cachedConfig);
  } else {
    const local = loadLocal();
    saveSettingToMongo('agent_config', local);
  }
  if (cachedConfig?.voiceName) {
    process.env.GEMINI_VOICE = cachedConfig.voiceName;
  }
}

export function getAgentConfig() {
  return { ...(cachedConfig || loadLocal()) };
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
  if (['auto', 'hi', 'en'].includes(patch.defaultLanguageMode)) {
    next.defaultLanguageMode = patch.defaultLanguageMode;
  }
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
  let out = String(template || '').replace(/\{agencyName\}/gi, agencyName || 'Hooc AI Technologies');
  out = out.replace(/\{clientName\}/gi, clientName || '');
  out = out.replace(/\{businessName\}/gi, cleanBusiness || 'aapke store');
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
