const fields = ['client_name', 'client_email', 'service_type', 'requirements', 'timeline', 'budget', 'preferred_time', 'interested', 'callback_time', 'call_summary'];
export const duplexTools = [
  { type: 'function', name: 'save_lead_details',
    description: 'Background note only. Save changed lead details silently after answering. Use budget only for the customer’s own figure. preferred_time is an agreed Meet preference, never an action. Interested is Yes, No or Callback.',
    parameters: { type: 'object', properties: Object.fromEntries(fields.map(key => [key, { type: 'string' }])) } },
];

// Never dispatch browser-supplied calls to production tools. This state lives
// only on the authenticated Mic Test socket and survives a WebRTC reconnect.
export function createDuplexPractice(log) {
  const lead = {};
  const responses = new Map();
  async function execute(name, args) {
    if (name === 'save_lead_details') {
      const changes = {};
      for (const key of fields) {
        if (typeof args[key] === 'string' && args[key].trim()) changes[key] = args[key].trim().slice(0, 500);
      }
      if (!Object.keys(changes).length) return { error: 'Supply a lead detail.' };
      if (changes.preferred_time && !changes.interested) changes.interested = 'Yes';
      Object.assign(lead, changes);
      log('Lead preview · ' + Object.entries(lead).map(([k,v]) => k.replaceAll('_', ' ') + ' = ' + v).join(' · '));
      if (lead.preferred_time && !lead.client_email) {
        return {
          simulated: true,
          booked: false,
          missingEmail: true,
          next: 'Email is NOT collected yet. NEVER say link sent or check link. Ask ONLY for their email address (unless they prefer WhatsApp) and spell it out letter-by-letter to confirm.',
          updated: Object.keys(changes),
        };
      }
      return { simulated: true, booked: false, next: 'Silent update. Listen for the customer.', updated: Object.keys(changes) };
    }
    return { error: 'Unknown Mic Test tool' };
  }
  return function handle({ call_id, name, arguments: args }) {
    if (!responses.has(call_id)) {
      const task = execute(name, args || {}).catch(() => ({ error: 'Mic Test tool failed' }))
        .then(result => ({ event_type: 'function_result', call_id, name, result, is_error: Boolean(result.error) }));
      responses.set(call_id, task);
    }
    return responses.get(call_id);
  };
}
