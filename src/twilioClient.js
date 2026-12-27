import twilio from 'twilio';

export function isTwilioConfigured() {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
      process.env.TWILIO_AUTH_TOKEN &&
      process.env.TWILIO_PHONE_NUMBER &&
      process.env.PUBLIC_URL
  );
}

export async function placeTwilioCall({ clientId, attempt, toNumber, languageMode = 'auto' }) {
  if (!isTwilioConfigured()) {
    throw new Error(
      'Twilio is not configured. Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_PHONE_NUMBER, and PUBLIC_URL in .env'
    );
  }

  const publicUrl = process.env.PUBLIC_URL.replace(/\/+$/, '');
  const client = twilio(
    process.env.TWILIO_ACCOUNT_SID,
    process.env.TWILIO_AUTH_TOKEN,
    { timeout: 15000 }
  );

  const call = await client.calls.create({
    to: toNumber,
    from: process.env.TWILIO_PHONE_NUMBER,
    url: `${publicUrl}/twiml?attempt=${attempt}&clientId=${encodeURIComponent(clientId)}&lang=${encodeURIComponent(languageMode)}`,
    statusCallback: `${publicUrl}/call-status?attempt=${attempt}&clientId=${encodeURIComponent(clientId)}`,
    statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
  });

  return call;
}

export function buildStreamTwiml({ wsUrl, statusCallbackUrl, clientId, attempt, languageMode }) {
  const response = new twilio.twiml.VoiceResponse();
  const connect = response.connect();
  const stream = connect.stream({
    url: wsUrl,
    ...(statusCallbackUrl ? { statusCallback: statusCallbackUrl } : {}),
  });
  stream.parameter({ name: 'attempt', value: attempt });
  stream.parameter({ name: 'clientId', value: String(clientId) });
  stream.parameter({ name: 'languageMode', value: String(languageMode || 'auto') });
  return response.toString();
}

export async function hangupTwilioCall(sid, pending) {
  const call = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN, { timeout: 6000 }).calls(sid);
  try {
    await call.update({ status: pending ? 'canceled' : 'completed' });
  } catch (err) {
    if (!pending) throw err;
    await call.update({ status: 'completed' });
  }
}

// Manual (human) call: Twilio rings the agent's phone first. When the agent
// answers, the TwiML from buildManualBridgeTwiml dials the lead and joins them.
export async function placeManualAgentCall({ agentPhone, twimlUrl, statusCallbackUrl }) {
  if (!isTwilioConfigured()) throw new Error('Twilio is not configured.');
  const client = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN, { timeout: 15000 });
  return client.calls.create({
    to: agentPhone,
    from: process.env.TWILIO_PHONE_NUMBER,
    url: twimlUrl,
    statusCallback: statusCallbackUrl,
    statusCallbackEvent: ['answered', 'completed'],
    timeout: 30,
  });
}

export function buildManualBridgeTwiml({ leadPhone, leadLabel, actionUrl }) {
  const response = new twilio.twiml.VoiceResponse();
  response.say({ voice: 'Polly.Joanna' }, `Connecting you to ${leadLabel}.`);
  const dial = response.dial({
    callerId: process.env.TWILIO_PHONE_NUMBER,
    answerOnBridge: true,
    timeout: 30,
    action: actionUrl,
    method: 'POST',
  });
  dial.number(leadPhone);
  return response.toString();
}
