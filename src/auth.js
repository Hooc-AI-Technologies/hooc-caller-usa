import crypto from 'crypto';

const COOKIE_NAME = 'hooc_session';
const SESSION_SECRET =
  process.env.SESSION_SECRET ||
  crypto
    .createHash('sha256')
    .update(
      `hooc-caller:${process.env.DASHBOARD_USER || ''}:${
        process.env.DASHBOARD_PASS || ''
      }:${process.env.GEMINI_API_KEY || ''}`
    )
    .digest('hex');
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function getAuthCredentials() {
  return {
    username: (process.env.DASHBOARD_USER || '').trim(),
    password: process.env.DASHBOARD_PASS || '',
  };
}

export function verifyCredentials(username, password) {
  const creds = getAuthCredentials();
  if (!creds.username || !creds.password) return false;
  return safeEqual(username, creds.username) && safeEqual(password, creds.password);
}

export function createSessionToken(username) {
  const payload = Buffer.from(
    JSON.stringify({ u: username, exp: Date.now() + SESSION_TTL_MS })
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
}

export function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  if (!safeEqual(sig, expectedSig)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data.exp || Date.now() > data.exp) return null;
    return data.u || null;
  } catch {
    return null;
  }
}

export function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    out[k] = decodeURIComponent(v);
  }
  return out;
}

export function getAuthenticatedUser(req) {
  const cookies = parseCookies(req.headers?.cookie || '');
  const fromCookie = verifySessionToken(cookies[COOKIE_NAME]);
  if (fromCookie) return fromCookie;
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    const qToken = url.searchParams.get('token');
    if (qToken) return verifySessionToken(qToken);
  } catch {
    // ignore malformed URL
  }
  return null;
}

function isHttpsRequest(req) {
  if (!req) return false;
  if (req.secure) return true;
  const xfProto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim();
  return xfProto === 'https';
}

export function setSessionCookie(res, token, req) {
  const secureAttr = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${encodeURIComponent(
      token
    )}; HttpOnly; Path=/; SameSite=Lax${secureAttr}; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  );
}

export function clearSessionCookie(res, req) {
  const secureAttr = isHttpsRequest(req) ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax${secureAttr}; Max-Age=0`
  );
}

export function requireAuth(req, res, next) {
  const user = getAuthenticatedUser(req);
  if (!user) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  req.user = user;
  next();
}
