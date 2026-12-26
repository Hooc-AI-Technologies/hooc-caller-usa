const cooldownUntil = new Map(); // apiKey -> epoch ms

export function getGeminiApiKeys() {
  const keys = [];
  const seen = new Set();

  const pushKey = (raw) => {
    const k = String(raw || '').trim();
    if (!k || k === 'your_gemini_api_key_here') return;
    if (!seen.has(k)) {
      seen.add(k);
      keys.push(k);
    }
  };

  for (const part of String(process.env.GEMINI_API_KEY || '').split(/[\s,;]+/)) {
    pushKey(part);
  }

  for (const part of String(process.env.GEMINI_API_KEYS || '').split(/[\s,;]+/)) {
    pushKey(part);
  }

  const numbered = Object.keys(process.env)
    .filter((k) => /^GEMINI_API_KEY_\d+$/i.test(k))
    .sort((a, b) => Number(a.split('_').pop()) - Number(b.split('_').pop()));
  for (const envName of numbered) {
    pushKey(process.env[envName]);
  }

  return keys;
}

export function hasGeminiApiKey() {
  return getGeminiApiKeys().length > 0;
}

export function isGeminiQuotaOrAuthError(err) {
  const msg = String(err?.message || err || '');
  const status = err?.status || err?.code;
  if ([401, 403, 429, 1008, 1013].includes(Number(status))) return true;
  return /quota|rate.?limit|resource.?exhausted|too.?many.?requests|429|403|401|\bRPD\b|\bRPM\b|\bTPM\b|exceeded|billing|api.?key.*invalid|unavailable for this gemini project/i.test(
    msg
  );
}

export function markGeminiKeyCooldown(apiKey, err) {
  if (!apiKey) return;
  const msg = String(err?.message || err || '');
  const isDailyOrAuth = /per.?day|daily|\bRPD\b|401|403|invalid|billing/i.test(msg);
  const durationMs = isDailyOrAuth ? 15 * 60_000 : 2 * 60_000;
  cooldownUntil.set(apiKey, Date.now() + durationMs);
  const all = getGeminiApiKeys();
  const idx = all.indexOf(apiKey) + 1;
  console.warn(
    `[GeminiKeys] Key #${idx || '?'} cooled down for ${Math.round(durationMs / 60_000)}m (${msg.slice(0, 120)})`
  );
}

export function getOrderedGeminiKeys() {
  const all = getGeminiApiKeys();
  const now = Date.now();
  const ready = [];
  const cooling = [];
  for (const key of all) {
    const until = cooldownUntil.get(key) || 0;
    if (until <= now) {
      cooldownUntil.delete(key);
      ready.push(key);
    } else {
      cooling.push({ key, until });
    }
  }
  cooling.sort((a, b) => a.until - b.until);
  return [...ready, ...cooling.map((c) => c.key)];
}

export async function withGeminiKeyFallback(fn) {
  const keys = getOrderedGeminiKeys();
  if (keys.length === 0) {
    throw new Error('GEMINI_API_KEY is missing in backend/.env');
  }

  let lastErr;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    try {
      return await fn(key, i, keys.length);
    } catch (err) {
      lastErr = err;
      if (i < keys.length - 1 && isGeminiQuotaOrAuthError(err)) {
        markGeminiKeyCooldown(key, err);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}
