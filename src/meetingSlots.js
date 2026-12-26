const halfHour = 30 * 60_000;
const ist = 'Asia/Kolkata';

export const slotTool = {
  name: 'suggest_meeting_time',
  description: 'Get one team-proposed 30-minute Google Meet time. 0 offers right now, 1 and 2 give later alternatives, 3 asks the client.',
  parameters: { type: 'object', required: ['declined'], properties: {
    declined: { type: 'integer', description: 'Number of proposed times the customer actually declined (0 to 3).' },
  } },
};

// Keep retries and reconnects from advancing the offers.
export function createSlotPicker({ calendar, now = Date.now }) {
  const offered = [];
  const ask = { ask_client: true, next: 'Ask which day and time works best. No more team suggestions.' };
  return async function suggest(declined = 0) {
    if (!Number.isInteger(declined) || declined < 0) return { error: 'Use a nonnegative declined count.' };
    if (declined >= 3) return ask;
    const index = Math.min(offered.length, declined);
    if (offered[index]) return offered[index];
    if (index === 0) {
      const immediate = {
        offer: 1, timestamp: now(), time: 'Right now', start_iso: 'now',
        calendar_checked: false, booked: false,
        next: 'Ask if they can join a Google Meet right now. Check availability upon acceptance.',
      };
      offered.push(immediate);
      return immediate;
    }
    const first = Math.ceil((now() + 2 * halfHour) / halfHour) * halfHour;
    const start = index === 1 ? first : Math.max(first, offered[1].timestamp + 4 * halfHour);
    const days = new Map();
    for (let t = start; t < start + 8 * 86400000; t += halfHour) {
      const date = new Date(t);
      const day = date.toLocaleDateString('en-CA', { timeZone: ist });
      if (calendar && !days.has(day)) {
        if (days.size >= 3) break;
        try { days.set(day, (await calendar(day)).busySlots); }
        catch { return { ...ask, next: 'Ask for a preferred time for team confirmation via request_team_meeting.' }; }
      }
      if (days.get(day)?.some(b => Date.parse(b.startIso) < t + halfHour && Date.parse(b.endIso) > t)) continue;
      const slot = {
        offer: index + 1, timestamp: t, start_iso: date.toISOString(),
        time: date.toLocaleString('en-IN', { timeZone: ist, weekday: 'short', day: 'numeric',
          month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }) + ' IST',
        calendar_checked: Boolean(calendar), booked: false,
      };
      offered.push(slot);
      return slot;
    }
    return ask;
  };
}
