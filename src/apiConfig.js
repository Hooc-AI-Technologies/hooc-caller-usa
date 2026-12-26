import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  isMongoConnected,
  loadSettingFromMongo,
  saveSettingToMongo,
} from './mongoStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const API_CONFIG_PATH = path.join(DATA_DIR, 'api_config.json');

let configCache = null;

// Per-call webhook overrides (clientId -> webhookUrl)
const callWebhooks = new Map();

function generateApiKey() {
  return `hooc_live_${crypto.randomBytes(20).toString('hex')}`;
}

function loadConfig() {
  if (configCache) return configCache;
  try {
    if (fs.existsSync(API_CONFIG_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(API_CONFIG_PATH, 'utf8'));
      if (parsed.apiKey) {
        configCache = parsed;
        return configCache;
      }
    }
  } catch {
    // fall through to create
  }
  const initial = {
    apiKey: process.env.PUBLIC_API_KEY || generateApiKey(),
    defaultWebhookUrl: process.env.DEFAULT_WEBHOOK_URL || '',
  };
  saveConfig(initial);
  return initial;
}

function saveConfig(cfg) {
  configCache = cfg;
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(API_CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
  saveSettingToMongo('api_config', cfg);
}

export async function initApiConfigFromMongo() {
  if (!isMongoConnected()) return;
  const remote = await loadSettingFromMongo('api_config');
  if (remote?.apiKey) {
    configCache = remote;
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(API_CONFIG_PATH, JSON.stringify(remote, null, 2), 'utf8');
  } else {
    const local = loadConfig();
    saveSettingToMongo('api_config', local);
  }
}

export function getApiConfig() {
  return loadConfig();
}

export function regenerateApiKey() {
  const cfg = loadConfig();
  cfg.apiKey = generateApiKey();
  saveConfig(cfg);
  return cfg;
}

export function updateApiConfig({ defaultWebhookUrl }) {
  const cfg = loadConfig();
  if (typeof defaultWebhookUrl === 'string') {
    cfg.defaultWebhookUrl = defaultWebhookUrl.trim();
  }
  saveConfig(cfg);
  return cfg;
}

export function verifyApiKeyRequest(req) {
  const cfg = loadConfig();
  const headerKey =
    req.headers?.['x-api-key'] ||
    (String(req.headers?.authorization || '').startsWith('Bearer ')
      ? String(req.headers.authorization).slice(7).trim()
      : '');

  if (!headerKey || !cfg.apiKey) return false;
  const a = Buffer.from(String(headerKey), 'utf8');
  const b = Buffer.from(String(cfg.apiKey), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function setCallWebhook(clientId, webhookUrl) {
  if (webhookUrl) {
    callWebhooks.set(Number(clientId), String(webhookUrl).trim());
  }
}

export async function dispatchCallCompletedWebhook({ client, summary, transcript }) {
  const id = Number(client?.id);
  const perCallUrl = callWebhooks.get(id);
  if (perCallUrl) callWebhooks.delete(id);

  const targetUrl = perCallUrl || loadConfig().defaultWebhookUrl;
  if (!targetUrl) return;

  try {
    await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event: 'call.completed',
        timestamp: new Date().toISOString(),
        client,
        summary: summary || client?.Call_Summary || '',
        transcript: transcript || '',
      }),
    });
  } catch (err) {
    console.error('[WEBHOOK ERROR]', targetUrl, err.message);
  }
}
