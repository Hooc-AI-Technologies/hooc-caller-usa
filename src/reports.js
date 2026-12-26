import { excelStore } from './excelStore.js';
import { getAllCallMemory } from './callMemory.js';

/**
 * Parse timestamps stored in either ISO format or en-IN locale ("D/M/YYYY, h:mm:ss am/pm").
 */
export function parseFlexibleDate(value) {
  if (!value) return null;
  const str = String(value).trim();
  if (!str) return null;

  // Match D/M/YYYY (en-IN) — always interpret in IST (+05:30)
  const inMatch = str.match(
    /^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:,?\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(am|pm)?)?$/i
  );
  if (inMatch) {
    const day = String(Number(inMatch[1])).padStart(2, '0');
    const month = String(Number(inMatch[2])).padStart(2, '0');
    const year = inMatch[3];
    let hour = Number(inMatch[4] || 0);
    const minute = String(Number(inMatch[5] || 0)).padStart(2, '0');
    const second = String(Number(inMatch[6] || 0)).padStart(2, '0');
    const ampm = (inMatch[7] || '').toLowerCase();
    if (ampm === 'pm' && hour < 12) hour += 12;
    if (ampm === 'am' && hour === 12) hour = 0;
    const hh = String(hour).padStart(2, '0');
    const d = new Date(`${year}-${month}-${day}T${hh}:${minute}:${second}+05:30`);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  // Match YYYY-MM-DD HH:mm(:ss) without timezone — interpret in IST (+05:30)
  const isoLocalMatch = str.match(
    /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/
  );
  if (isoLocalMatch) {
    const [, y, m, dPart, hRaw = '00', min = '00', sec = '00'] = isoLocalMatch;
    const hh = String(Number(hRaw)).padStart(2, '0');
    const d = new Date(`${y}-${m}-${dPart}T${hh}:${min}:${sec}+05:30`);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  const parsed = new Date(str);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function getIstDayBounds(date = new Date()) {
  const istDateStr = date.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  const start = new Date(`${istDateStr}T00:00:00+05:30`);
  const end = new Date(`${istDateStr}T23:59:59.999+05:30`);
  return { istDateStr, start, end };
}

export function resolvePeriodRange(period = 'daily', fromStr, toStr) {
  const now = new Date();
  const today = getIstDayBounds(now);

  if (period === 'custom' && fromStr && toStr) {
    const start = new Date(`${fromStr}T00:00:00+05:30`);
    const end = new Date(`${toStr}T23:59:59.999+05:30`);
    if (!Number.isNaN(start.getTime()) && !Number.isNaN(end.getTime())) {
      return { period: 'custom', from: fromStr, to: toStr, start, end };
    }
  }

  if (period === 'weekly') {
    const start = new Date(today.start.getTime() - 6 * 24 * 60 * 60 * 1000);
    return {
      period: 'weekly',
      from: start.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }),
      to: today.istDateStr,
      start,
      end: today.end,
    };
  }

  if (period === 'yearly') {
    const year = today.istDateStr.slice(0, 4);
    const start = new Date(`${year}-01-01T00:00:00+05:30`);
    return {
      period: 'yearly',
      from: `${year}-01-01`,
      to: today.istDateStr,
      start,
      end: today.end,
    };
  }

  // Default: daily (today)
  return {
    period: 'daily',
    from: today.istDateStr,
    to: today.istDateStr,
    start: today.start,
    end: today.end,
  };
}

export function buildCallReport({ period = 'daily', from, to } = {}) {
  const range = resolvePeriodRange(period, from, to);
  const clients = excelStore.getClients();
  const memory = getAllCallMemory();

  const snapshots = clients.filter((c) => {
    const dt = parseFlexibleDate(c.Last_Called);
    if (!dt) return false;
    return dt >= range.start && dt <= range.end;
  });

  // Count individual call attempts from call_memory within range
  const callEvents = [];
  for (const [phone, entries] of Object.entries(memory)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const dt = parseFlexibleDate(entry.timestamp);
      if (dt && dt >= range.start && dt <= range.end) {
        callEvents.push({ phone, dt, ...entry });
      }
    }
  }

  // A row is the latest snapshot. Older deployments only recorded some attempts.
  const key = r => String(r.Phone || '').replace(/\D/g, '').slice(-10);
  const attempts = callEvents.map(e => ({ ...e, status: e.status || 'Unknown' }));
  const normalize = status => {
    if (['No User Response', 'No Response', 'No Answer'].includes(status)) return 'No Answer';
    if (['Normal Temporary Failure', 'Incompatible Destination'].includes(status)) return 'Failed';
    if (status === 'Normal Clearing') return 'Unclassified disconnect';
    return status || 'Unknown';
  };
  const indexed = new Map(attempts.map(e => [e.phone + ':' + e.dt.getTime(), e]));
  for (const row of snapshots) {
    const dt = parseFlexibleDate(row.Last_Called);
    const event = indexed.get(key(row) + ':' + dt.getTime());
    if (event) {
      if (!event.attemptId) Object.assign(event, { status: row.Status, interested: row.Interested });
    } else {
      attempts.push({ dt, phone: key(row), status: row.Status, interested: row.Interested });
    }
  }
  // A later redial changes Last_Called. Keep the earlier period visible using
  // only the fields actually recorded then, without copying a newer outcome.
  const represented = new Set(snapshots.map(key));
  const previous = new Map();
  for (const event of attempts) {
    if (represented.has(event.phone) || previous.get(event.phone)?.dt >= event.dt) continue;
    previous.set(event.phone, event);
  }
  const matchingRows = [...snapshots];
  for (const event of previous.values()) {
    matchingRows.push({
      id: event.clientId, Name: event.clientName || '', Phone: event.phone, Status: event.status,
      Last_Called: event.timestamp, Call_Summary: event.summary || '', Interested: event.interested || '',
      Service_Type: event.service || '', Meeting_Link: event.meetingBooked ? event.meetingLink || '' : '',
      ...event.lead,
    });
  }
  const outcomes = Object.create(null);
  for (const attempt of attempts) {
    const status = normalize(attempt.status);
    outcomes[status] = (outcomes[status] || 0) + 1;
  }
  const completed = outcomes.Completed || 0;
  const noAnswer = outcomes['No Answer'] || 0;
  const failed = outcomes.Failed || 0;
  const interested = matchingRows.filter(
    (r) => r.Interested.toLowerCase() === 'yes'
  ).length;
  const callbacks = matchingRows.filter(
    (r) => r.Interested.toLowerCase() === 'callback'
  ).length;
  const notInterested = matchingRows.filter(
    (r) => r.Interested.toLowerCase() === 'no'
  ).length;
  const meetingsBooked = attempts.filter(e => e.meetingBooked).length +
    snapshots.filter(row => row.Meeting_Link && !indexed.get(key(row) + ':' + parseFlexibleDate(row.Last_Called).getTime())?.attemptId).length;

  const serviceBreakdown = { Website: 0, App: 0, Both: 0, Other: 0, None: 0 };
  for (const r of matchingRows) {
    const s = r.Service_Type || 'None';
    if (serviceBreakdown[s] !== undefined) {
      serviceBreakdown[s] += 1;
    } else {
      serviceBreakdown.Other += 1;
    }
  }

  // Timeline buckets (by date key YYYY-MM-DD, or YYYY-MM for yearly)
  const bucketMap = new Map();
  const addBucket = (key, isInterested) => {
    const cur = bucketMap.get(key) || { label: key, calls: 0, interested: 0 };
    cur.calls += 1;
    if (isInterested) cur.interested += 1;
    bucketMap.set(key, cur);
  };

  for (const attempt of attempts) {
    const dayStr = attempt.dt.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    addBucket(range.period === 'yearly' ? dayStr.slice(0, 7) : dayStr, attempt.interested === 'Yes');
  }

  const timeline = Array.from(bucketMap.values()).sort((a, b) =>
    a.label.localeCompare(b.label)
  );

  return {
    period: range.period,
    from: range.from,
    to: range.to,
    summary: {
      totalLeadsCalled: matchingRows.length,
      totalCallAttempts: attempts.length,
      outcomes,
      completed,
      noAnswer,
      failed,
      interested,
      callbacks,
      notInterested,
      meetingsBooked,
      conversionRate:
        matchingRows.length > 0
          ? Math.round((interested / matchingRows.length) * 100)
          : 0,
    },
    serviceBreakdown,
    timeline,
    rows: matchingRows,
  };
}
