import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  isMongoConnected,
  loadAllCallMemoryFromMongo,
  upsertCallMemoryInMongo,
} from './mongoStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const MEMORY_PATH = path.join(DATA_DIR, 'call_memory.json');

let memoryCache = null;

function normalizePhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  // Use last 10 digits for matching +91933... vs 933...
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function loadStore() {
  if (memoryCache) return memoryCache;
  try {
    if (!fs.existsSync(MEMORY_PATH)) {
      memoryCache = {};
      return memoryCache;
    }
    memoryCache = JSON.parse(fs.readFileSync(MEMORY_PATH, 'utf8'));
    return memoryCache;
  } catch {
    memoryCache = {};
    return memoryCache;
  }
}

function saveStore(store) {
  memoryCache = store;
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(MEMORY_PATH, JSON.stringify(store, null, 2), 'utf8');
}

export async function initCallMemoryFromMongo() {
  if (!isMongoConnected()) return;
  const mongoMap = await loadAllCallMemoryFromMongo();
  const localMap = loadStore();
  if (mongoMap && Object.keys(mongoMap).length > 0) {
    saveStore(mongoMap);
  } else if (Object.keys(localMap).length > 0) {
    for (const [phoneKey, entries] of Object.entries(localMap)) {
      upsertCallMemoryInMongo(phoneKey, entries);
    }
  }
}

export function getCallMemory(phone) {
  const key = normalizePhone(phone);
  if (!key) return [];
  const store = loadStore();
  return Array.isArray(store[key]) ? store[key] : [];
}

export function getAllCallMemory() {
  return loadStore();
}

export function appendCallMemory(phone, entry) {
  const key = normalizePhone(phone);
  if (!key) return;
  const store = loadStore();
  const list = Array.isArray(store[key]) ? store[key] : [];
  list.push({
    timestamp: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
    ...entry,
  });
  store[key] = list;
  saveStore(store);
  upsertCallMemoryInMongo(key, store[key]);
}
