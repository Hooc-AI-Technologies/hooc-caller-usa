import fs from 'fs';
import path from 'path';
import { EventEmitter } from 'events';
import { fileURLToPath } from 'url';
import { excelStore } from './excelStore.js';
import { parseFlexibleDate } from './reports.js';
import {
  isMongoConnected,
  loadSettingFromMongo,
  saveSettingToMongo,
} from './mongoStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const SCHEDULER_PATH = path.join(DATA_DIR, 'scheduler.json');

const DEFAULT_CONFIG = {
  enabled: false,
  maxConcurrent: 1,
  languageMode: 'en',
  startTime: '09:30',
  endTime: '19:30',
  timezone: 'Asia/Kolkata',
  days: [1, 2, 3, 4, 5, 6], // Mon-Sat
  respectScheduleForManualQueue: false,
};

function loadConfig() {
  try {
    if (!fs.existsSync(SCHEDULER_PATH)) return { ...DEFAULT_CONFIG };
    return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(SCHEDULER_PATH, 'utf8')) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(cfg) {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(SCHEDULER_PATH, JSON.stringify(cfg, null, 2), 'utf8');
  saveSettingToMongo('scheduler', cfg);
}

function parseMinutes(hhmm) {
  const [h, m] = String(hhmm || '09:00').split(':').map(Number);
  return (Number.isFinite(h) ? h : 9) * 60 + (Number.isFinite(m) ? m : 0);
}

export function isWithinScheduleWindow(cfg, now = new Date()) {
  const tz = cfg.timezone || 'Asia/Kolkata';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const dayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dayIdx = dayMap[map.weekday] ?? now.getDay();

  const days = Array.isArray(cfg.days) ? cfg.days : DEFAULT_CONFIG.days;


  const hour = Number(map.hour) % 24;
  const minute = Number(map.minute);
  const currentMins = hour * 60 + minute;
  const startMins = parseMinutes(cfg.startTime);
  const endMins = parseMinutes(cfg.endTime);

  if (startMins <= endMins) {
    return days.includes(dayIdx) && currentMins >= startMins && currentMins <= endMins;
  }
  // Overnight window (e.g. 22:00 -> 06:00)
  return (currentMins >= startMins && days.includes(dayIdx)) ||
    (currentMins <= endMins && days.includes((dayIdx + 6) % 7));
}

/**
 * Parse Callback_Time (e.g. "7:12 PM", "Tomorrow 11:00 AM", "2026-12-09 19:12", "9/12/2026, 7:12 pm")
 * relative to Last_Called (in IST) and return a Date, or null if unparseable.
 */
export function parseCallbackDueDate(callbackTimeStr, lastCalledStr) {
  if (!callbackTimeStr) return null;
  const raw = String(callbackTimeStr).trim();
  if (!raw) return null;

  const relative = raw.match(/^in\s+(\d{1,3})\s+(minutes?|mins?|hours?|hrs?)$/i);
  if (relative) {
    const base = parseFlexibleDate(lastCalledStr) || new Date();
    return new Date(base.getTime() + Number(relative[1]) * (/^h/i.test(relative[2]) ? 3600000 : 60000));
  }
  if (/^\d{4}-\d{2}-\d{2}|^\d{1,2}\/\d{1,2}\/\d{4}/.test(raw)) return parseFlexibleDate(raw);
  const time = raw.match(/^(?:(tomorrow|kal|today)\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
  if (!time || (!time[3] && !time[4])) return null;
  let hour = Number(time[2]);
  const minute = Number(time[3] || 0);
  const ampm = time[4]?.toLowerCase();
  if (hour > 23 || minute > 59 || (ampm && (hour < 1 || hour > 12))) return null;
  if (ampm) hour = hour % 12 + (ampm === 'pm' ? 12 : 0);

  const base = parseFlexibleDate(lastCalledStr) || new Date();
  const baseIstStr = base.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const due = new Date(
    `${baseIstStr}T${String(hour).padStart(2, '0')}:${String(minute).padStart(
      2,
      '0'
    )}:00+05:30`
  );
  if (Number.isNaN(due.getTime())) return null;

  if (/tomorrow|kal/i.test(raw)) {
    due.setTime(due.getTime() + 24 * 60 * 60 * 1000);
  }
  return due;
}

export function isCallbackDue(client, now = new Date()) {
  if (String(client.Interested || '').toLowerCase() !== 'callback') return false;
  const st = String(client.Status || '').toLowerCase();
  if (st === 'calling' || st === 'in progress' || st === 'failed') return false;
  const due = parseCallbackDueDate(client.Callback_Time, client.Last_Called);
  if (!due) return false;

  const lastCalled = parseFlexibleDate(client.Last_Called);
  // Already called at or after the due time
  if (lastCalled && lastCalled.getTime() >= due.getTime()) return false;

  const diffMs = now.getTime() - due.getTime();
  // Due now (within 60 minutes past due time)
  return diffMs >= 0 && diffMs <= 60 * 60 * 1000;
}

class CallScheduler extends EventEmitter {
  constructor() {
    super();
    this.config = loadConfig();
    this.manualQueueActive = false;
    this.activeCalls = new Map(); // clientId -> { clientId, name, phone, provider, startedAt }
    this.recentFailures = new Map(); // clientId -> timestamp
    this.dialer = null;
    this.busy = () => false;
    this.interval = null;
    this.ticking = false;
  }

  init(dialerFn, busy = () => false) {
    this.busy = busy;
    this.dialer = dialerFn;
    if (this.interval) clearInterval(this.interval);
    this.interval = setInterval(() => {
      this.tick();
    }, 10_000);
  }

  async initFromMongo() {
    if (!isMongoConnected()) return;
    const remote = await loadSettingFromMongo('scheduler');
    if (remote) {
      this.config = { ...DEFAULT_CONFIG, ...remote };
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      fs.writeFileSync(SCHEDULER_PATH, JSON.stringify(this.config, null, 2), 'utf8');
      this.emitState();
    } else {
      saveSettingToMongo('scheduler', this.config);
    }
  }

  getState() {
    const clients = excelStore.getClients();
    const pendingCount = clients.filter(
      (c) => String(c.Status || '').toLowerCase() === 'pending'
    ).length;

    return {
      ...this.config,
      manualQueueActive: this.manualQueueActive,
      withinWindow: isWithinScheduleWindow(this.config),
      activeCalls: Array.from(this.activeCalls.values()),
      pendingCount,
    };
  }

  emitState() {
    this.emit('change', this.getState());
  }

  updateConfig(partial) {
    const next = { ...this.config };
    if (typeof partial.enabled === 'boolean') next.enabled = partial.enabled;
    if (partial.maxConcurrent !== undefined) {
      const n = Number(partial.maxConcurrent);
      if (Number.isFinite(n)) {
        next.maxConcurrent = Math.max(1, Math.min(10, Math.round(n)));
      }
    }
    if (partial.languageMode) {
      next.languageMode = 'en';
    }
    if (typeof partial.startTime === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(partial.startTime)) {
      next.startTime = partial.startTime;
    }
    if (typeof partial.endTime === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(partial.endTime)) {
      next.endTime = partial.endTime;
    }
    if (Array.isArray(partial.days)) {
      next.days = partial.days.map(Number).filter((d) => d >= 0 && d <= 6);
    }
    if (typeof partial.respectScheduleForManualQueue === 'boolean') {
      next.respectScheduleForManualQueue = partial.respectScheduleForManualQueue;
    }

    this.config = next;
    saveConfig(this.config);
    this.emitState();
    this.tick();
    return this.getState();
  }

  startManualQueue({ languageMode, maxConcurrent } = {}) {
    if (languageMode || maxConcurrent) {
      this.updateConfig({
        ...(languageMode ? { languageMode } : {}),
        ...(maxConcurrent ? { maxConcurrent } : {}),
      });
    }
    this.manualQueueActive = true;
    this.emitState();
    this.tick();
    return this.getState();
  }

  stopManualQueue() {
    this.manualQueueActive = false;
    this.emitState();
    return this.getState();
  }

  markCallStarted(client, provider) {
    this.activeCalls.set(Number(client.id), {
      clientId: Number(client.id),
      name: client.Name || 'Unnamed',
      phone: client.Phone,
      provider,
      startedAt: Date.now(),
    });
    this.emitState();
  }

  markCallEnded(clientId, { failed = false } = {}) {
    const id = Number(clientId);
    if (failed) {
      this.recentFailures.set(id, Date.now());
    }
    if (this.activeCalls.has(id)) {
      this.activeCalls.delete(id);
      this.emitState();
      // Move straight on to the next lead, whether this call succeeded or failed.
      // The failed lead is no longer Pending, so it is not redialed.
      setTimeout(() => this.tick(), 2000);
    }
  }

  _isInCooldown(clientId) {
    const ts = this.recentFailures.get(Number(clientId));
    if (!ts) return false;
    if (Date.now() - ts < 5 * 60_000) return true;
    this.recentFailures.delete(Number(clientId));
    return false;
  }

  async attempt(client) {
    try { await this.dialer(client, this.config.languageMode); }
    catch (err) {
      this.recentFailures.set(Number(client.id), Date.now());
      console.warn('[Scheduler]', err.message);
    }
  }

  async tick() {
    if (!this.dialer) return;
    // A call that ends during a tick asks for another pass instead of waiting
    // for the 10 s interval.
    if (this.ticking) { this.again = true; return; }

    const withinWindow = isWithinScheduleWindow(this.config);
    const shouldAutoRun = this.config.enabled && withinWindow;
    const shouldManualRun =
      this.manualQueueActive &&
      (!this.config.respectScheduleForManualQueue || withinWindow);

    this.ticking = true;
    const attemptedIds = new Set();
    try {
      // Callbacks require an enabled schedule and an open window.
      while (shouldAutoRun && this.config.enabled && isWithinScheduleWindow(this.config) && this.activeCalls.size < this.config.maxConcurrent) {
        const dueCallback = excelStore
          .getClients()
          .find(
            (c) =>
              !attemptedIds.has(Number(c.id)) &&
              !this.busy(c) && !this.activeCalls.has(Number(c.id)) &&
              !this._isInCooldown(c.id) &&
              isCallbackDue(c)
          );
        if (!dueCallback) break;
        attemptedIds.add(Number(dueCallback.id));
        await this.attempt(dueCallback);
      }

      if (!shouldAutoRun && !shouldManualRun) return;

      // 2. Dial Pending leads in queue
      while (this.activeCalls.size < this.config.maxConcurrent) {
        const inside = isWithinScheduleWindow(this.config);
        if (!(this.config.enabled && inside) && !(this.manualQueueActive && (inside || !this.config.respectScheduleForManualQueue))) break;
        const candidates = excelStore
          .getClients()
          .filter(
            (c) =>
              c.Status.toLowerCase() === 'pending' &&
              !attemptedIds.has(Number(c.id)) &&
              !this.busy(c) && !this.activeCalls.has(Number(c.id)) &&
              !this._isInCooldown(c.id)
          );

        if (candidates.length === 0) {
          if (this.manualQueueActive && this.activeCalls.size === 0) {
            this.manualQueueActive = false;
            this.emit('queueFinished');
            this.emitState();
          }
          break;
        }

        const next = candidates[0];
        attemptedIds.add(Number(next.id));
        await this.attempt(next);
      }
    } finally {
      this.ticking = false;
      if (this.again) {
        this.again = false;
        setTimeout(() => this.tick(), 500);
      }
    }
  }
}

export const callScheduler = new CallScheduler();
