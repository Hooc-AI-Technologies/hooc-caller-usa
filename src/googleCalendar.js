import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  isMongoConnected,
  loadSettingFromMongo,
  saveSettingToMongo,
  deleteSettingFromMongo,
} from './mongoStore.js';
import { getAgentConfig, parseEmailList } from './agentConfig.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../data');
const TOKENS_PATH = path.join(DATA_DIR, 'google_tokens.json');

let tokensCache = undefined;

function loadTokens() {
  if (tokensCache !== undefined) return tokensCache;
  try {
    if (!fs.existsSync(TOKENS_PATH)) {
      tokensCache = null;
      return null;
    }
    tokensCache = JSON.parse(fs.readFileSync(TOKENS_PATH, 'utf8'));
    return tokensCache;
  } catch {
    tokensCache = null;
    return null;
  }
}

function saveTokens(tokens) {
  tokensCache = tokens;
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(TOKENS_PATH, JSON.stringify(tokens, null, 2), 'utf8');
  saveSettingToMongo('google_tokens', tokens);
}

export async function initGoogleTokensFromMongo() {
  if (!isMongoConnected()) return;
  const remote = await loadSettingFromMongo('google_tokens');
  if (remote?.refresh_token) {
    tokensCache = remote;
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(TOKENS_PATH, JSON.stringify(remote, null, 2), 'utf8');
  } else {
    const local = loadTokens();
    if (local?.refresh_token) {
      saveSettingToMongo('google_tokens', local);
    }
  }
}

export function isGoogleConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET);
}

export function isGoogleConnected() {
  const t = loadTokens();
  return Boolean(t?.refresh_token);
}

export function getGoogleStatus() {
  const t = loadTokens();
  return {
    configured: isGoogleConfigured(),
    connected: Boolean(t?.refresh_token),
    email: t?.email || null,
  };
}

export function disconnectGoogle() {
  tokensCache = null;
  if (fs.existsSync(TOKENS_PATH)) {
    fs.unlinkSync(TOKENS_PATH);
  }
  deleteSettingFromMongo('google_tokens');
}

export function getGoogleAuthUrl() {
  if (!isGoogleConfigured()) {
    throw new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not set in backend/.env');
  }
  const redirectUri =
    process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/api/google/callback';
  const params = new URLSearchParams({
    client_id: process.env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope:
      'https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/userinfo.email',
    access_type: 'offline',
    prompt: 'consent',
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export async function exchangeCodeForTokens(code) {
  const redirectUri =
    process.env.GOOGLE_REDIRECT_URI || 'http://localhost:3000/api/google/callback';
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error_description || data.error || 'OAuth token exchange failed');
  }

  let email = null;
  try {
    const uRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { Authorization: `Bearer ${data.access_token}` },
    });
    if (uRes.ok) {
      const uData = await uRes.json();
      email = uData.email || null;
    }
  } catch {
    // ignore optional userinfo lookup
  }

  const existing = loadTokens();
  const saved = {
    access_token: data.access_token,
    refresh_token: data.refresh_token || existing?.refresh_token,
    expiry_date: Date.now() + (data.expires_in || 3600) * 1000,
    email: email || existing?.email || null,
  };
  saveTokens(saved);
  return saved;
}

async function getValidAccessToken() {
  const tokens = loadTokens();
  if (!tokens?.refresh_token) {
    throw new Error('Google Calendar is not connected. Connect it from the Home screen.');
  }

  if (tokens.access_token && tokens.expiry_date && Date.now() < tokens.expiry_date - 60_000) {
    return tokens.access_token;
  }

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID,
      client_secret: process.env.GOOGLE_CLIENT_SECRET,
      refresh_token: tokens.refresh_token,
      grant_type: 'refresh_token',
    }),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error_description || data.error || 'Failed to refresh Google token');
  }

  const updated = {
    ...tokens,
    access_token: data.access_token,
    expiry_date: Date.now() + (data.expires_in || 3600) * 1000,
  };
  saveTokens(updated);
  return updated.access_token;
}

export async function checkCalendarAvailability(dateStr) {
  const accessToken = await getValidAccessToken();
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))
    ? dateStr
    : new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

  const timeMin = `${targetDate}T00:00:00+05:30`;
  const timeMax = `${targetDate}T23:59:59+05:30`;

  const params = new URLSearchParams({
    timeMin,
    timeMax,
    singleEvents: 'true',
    orderBy: 'startTime',
  });

  const res = await fetch(
    `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params.toString()}`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error?.message || 'Failed to read Google Calendar');
  }

  const fmtIst = (iso) =>
    new Date(iso).toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    });

  const busySlots = (data.items || [])
    .filter(ev => ev.status !== 'cancelled' && ev.transparency !== 'transparent')
    .map(ev => ({
      start: ev.start?.dateTime || (ev.start?.date && ev.start.date + 'T00:00:00+05:30'),
      end: ev.end?.dateTime || (ev.end?.date && ev.end.date + 'T00:00:00+05:30'),
    }))
    .filter(ev => ev.start && ev.end)
    .map((ev) => ({
      status: 'Busy',
      startIst: fmtIst(ev.start),
      endIst: fmtIst(ev.end),
      startIso: ev.start,
      endIso: ev.end,
    }));

  return { date: targetDate, timezone: 'Asia/Kolkata', busySlots };
}

export async function createGoogleMeetEvent({
  summary,
  description = '',
  startIso,
  durationMins = 30,
  attendeeEmail,
}) {
  const accessToken = await getValidAccessToken();
  const startDate = new Date(startIso);
  if (Number.isNaN(startDate.getTime())) {
    throw new Error(`Invalid start_iso datetime: ${startIso}`);
  }
  const endDate = new Date(startDate.getTime() + Number(durationMins || 30) * 60_000);

  const clientEmails = parseEmailList(attendeeEmail);
  const extraEmails = parseEmailList(getAgentConfig().extraMeetEmails);
  const allAttendees = Array.from(new Set([...clientEmails, ...extraEmails])).map(
    (email) => ({ email })
  );

  const body = {
    summary: summary || 'Discovery Call — Tech Team',
    description,
    start: {
      dateTime: startDate.toISOString(),
      timeZone: 'Asia/Kolkata',
    },
    end: {
      dateTime: endDate.toISOString(),
      timeZone: 'Asia/Kolkata',
    },
    conferenceData: {
      createRequest: {
        requestId: crypto.randomUUID(),
        conferenceSolutionKey: { type: 'hangoutsMeet' },
      },
    },
    ...(allAttendees.length > 0 ? { attendees: allAttendees } : {}),
  };

  const res = await fetch(
    'https://www.googleapis.com/calendar/v3/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    }
  );
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error?.message || 'Failed to create Google Meet event');
  }

  const meetLink =
    data.hangoutLink ||
    data.conferenceData?.entryPoints?.find((e) => e.entryPointType === 'video')?.uri ||
    '';

  return {
    eventId: data.id,
    meetLink,
    htmlLink: data.htmlLink,
    start: data.start?.dateTime || startDate.toISOString(),
    end: data.end?.dateTime || endDate.toISOString(),
  };
}
