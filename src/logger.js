// Structured logger for the calling and AI modules.
//
// Environment:
//   LOG_LEVEL        error | warn | info | debug | trace   (default: debug, "error" under node --test)
//   LOG_FORMAT       text | json                           (default: text)
//   LOG_TRANSCRIPTS  false to keep spoken words out of the logs (default: true)
//
// Secrets are never printed. Phone numbers are masked to the country code and last 4 digits.

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3, trace: 4 };
const underTest = Boolean(process.env.NODE_TEST_CONTEXT);
const requested = String(process.env.LOG_LEVEL || (underTest ? 'error' : 'debug')).toLowerCase();
const threshold = LEVELS[requested] ?? LEVELS.debug;
const asJson = String(process.env.LOG_FORMAT || '').toLowerCase() === 'json';

export const transcriptsEnabled = String(process.env.LOG_TRANSCRIPTS || 'true').toLowerCase() !== 'false';

const SECRET_KEY = /token|secret|password|passwd|authorization|api[-_]?key|cookie|signature|credential/i;
const PHONE_KEY = /^(phone|to|from|caller|called|tonumber|fromnumber|msisdn)$|phone/i;

export function maskPhone(value) {
  const s = String(value ?? '');
  const digits = s.replace(/\D/g, '');
  if (digits.length < 7) return s ? '***' : '';
  const plus = s.trim().startsWith('+') ? '+' : '';
  return `${plus}${digits.slice(0, 2)}******${digits.slice(-4)}`;
}

export function maskKey(value) {
  const s = String(value ?? '');
  return s.length > 8 ? `…${s.slice(-4)}` : '***';
}

export function shortId(value) {
  return String(value ?? '').slice(0, 8);
}

// Remove secret query values from a URL or path.
export function cleanUrl(url) {
  const s = String(url ?? '');
  const q = s.indexOf('?');
  if (q === -1) return s;
  const params = new URLSearchParams(s.slice(q + 1));
  const parts = [];
  for (const [k, v] of params) {
    if (SECRET_KEY.test(k)) parts.push(`${k}=[redacted]`);
    else if (k === 'attempt') parts.push(`${k}=${shortId(v)}`);
    else parts.push(`${k}=${v.length > 80 ? v.slice(0, 80) + '…' : v}`);
  }
  return s.slice(0, q) + '?' + parts.join('&');
}

function clean(value, key = '', depth = 0) {
  if (value == null) return value;
  if (SECRET_KEY.test(key)) return '[redacted]';
  if (typeof value === 'string') {
    if (PHONE_KEY.test(key)) return maskPhone(value);
    return value.length > 500 ? value.slice(0, 500) + `…(+${value.length - 500} chars)` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Error) return { name: value.name, message: value.message, code: value.code, status: value.status };
  if (Buffer.isBuffer(value)) return `<Buffer ${value.length}b>`;
  if (depth >= 4) return '[nested]';
  if (Array.isArray(value)) return value.slice(0, 20).map(v => clean(v, key, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = clean(v, k, depth + 1);
    return out;
  }
  return String(value);
}

function emit(level, tag, ctx, message, fields) {
  if (LEVELS[level] > threshold) return;
  const time = new Date().toISOString();
  const data = fields === undefined ? undefined : clean(fields);
  let line;
  if (asJson) {
    line = JSON.stringify({ time, level, tag, ...ctx, message, ...(data === undefined ? {} : { data }) });
  } else {
    const context = Object.entries(ctx).map(([k, v]) => `${k}=${v}`).join(' ');
    const extra = data === undefined ? '' : ' ' + JSON.stringify(data);
    line = `${time} ${level.toUpperCase().padEnd(5)} [${tag}]${context ? ' ' + context : ''} ${message}${extra}`;
  }
  (LEVELS[level] <= LEVELS.warn ? console.error : console.log)(line);
}

export function isLevelEnabled(level) {
  return LEVELS[level] <= threshold;
}

// scope('Gemini', { call: 'ab12cd34', client: 4 }) returns a logger with those fields on every line.
export function scope(tag, ctx = {}) {
  const base = {};
  for (const [k, v] of Object.entries(ctx)) if (v !== undefined && v !== null && v !== '') base[k] = v;
  return {
    tag,
    ctx: base,
    error: (message, fields) => emit('error', tag, base, message, fields),
    warn: (message, fields) => emit('warn', tag, base, message, fields),
    info: (message, fields) => emit('info', tag, base, message, fields),
    debug: (message, fields) => emit('debug', tag, base, message, fields),
    trace: (message, fields) => emit('trace', tag, base, message, fields),
    child: (extra = {}, childTag = tag) => scope(childTag, { ...base, ...extra }),
    timer() {
      const started = Date.now();
      return () => Date.now() - started;
    },
  };
}

export const logger = scope('App');
