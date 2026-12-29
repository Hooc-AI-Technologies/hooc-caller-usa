export function isPlivoConfigured() {
  return Boolean(
    process.env.PLIVO_AUTH_ID &&
      process.env.PLIVO_AUTH_TOKEN &&
      process.env.PLIVO_PHONE_NUMBER &&
      process.env.PUBLIC_URL
  );
}

export async function placePlivoCall({ clientId, attempt, toNumber, languageMode = 'auto' }) {
  if (!isPlivoConfigured()) {
    throw new Error(
      'Plivo is not configured. Set PLIVO_AUTH_ID, PLIVO_AUTH_TOKEN, PLIVO_PHONE_NUMBER, and PUBLIC_URL in .env'
    );
  }

  const authId = process.env.PLIVO_AUTH_ID;
  const authToken = process.env.PLIVO_AUTH_TOKEN;
  const publicUrl = process.env.PUBLIC_URL.replace(/\/+$/, '');
  const authHeader =
    'Basic ' + Buffer.from(`${authId}:${authToken}`).toString('base64');

  const res = await fetch(`https://api.plivo.com/v1/Account/${authId}/Call/`, {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: process.env.PLIVO_PHONE_NUMBER,
      to: toNumber,
      answer_url: `${publicUrl}/plivo/answer?attempt=${attempt}&clientId=${encodeURIComponent(
        clientId
      )}&lang=${encodeURIComponent(languageMode)}`,
      answer_method: 'POST',
      hangup_url: `${publicUrl}/plivo/hangup?attempt=${attempt}&clientId=${encodeURIComponent(clientId)}`,
      hangup_method: 'POST',
    }),
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || data.message || `Plivo API error (${res.status})`);
  }

  return data;
}

export async function hangupPlivoCall(callUuid, pending = false) {
  if (!callUuid || !isPlivoConfigured()) return false;
  const authId = process.env.PLIVO_AUTH_ID;
  const authToken = process.env.PLIVO_AUTH_TOKEN;
  const authHeader =
    'Basic ' + Buffer.from(`${authId}:${authToken}`).toString('base64');
  const res = await fetch(
    `https://api.plivo.com/v1/Account/${authId}/${pending ? 'Request' : 'Call'}/${encodeURIComponent(callUuid)}/`,
    {
      method: 'DELETE',
      signal: AbortSignal.timeout(6000),
      headers: { Authorization: authHeader },
    }
  );
  if (!res.ok) throw new Error('Plivo hangup failed (' + res.status + ')');
  return true;
}

export function buildPlivoStreamXml({ wsUrl }) {
  const safeUrl = wsUrl.replace(/&/g, '&amp;');
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Stream bidirectional="true" keepCallAlive="true" contentType="audio/x-l16;rate=16000">${safeUrl}</Stream>
</Response>`;
}

export async function placePlivoManualAgentCall({ agentPhone, answerUrl, hangupUrl }) {
  if (!isPlivoConfigured()) {
    throw new Error(
      'Plivo is not configured. Set PLIVO_AUTH_ID, PLIVO_AUTH_TOKEN, PLIVO_PHONE_NUMBER, and PUBLIC_URL in .env'
    );
  }
  const authId = process.env.PLIVO_AUTH_ID;
  const authToken = process.env.PLIVO_AUTH_TOKEN;
  const authHeader = 'Basic ' + Buffer.from(`${authId}:${authToken}`).toString('base64');

  const res = await fetch(`https://api.plivo.com/v1/Account/${authId}/Call/`, {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: {
      Authorization: authHeader,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from: process.env.PLIVO_PHONE_NUMBER,
      to: agentPhone,
      answer_url: answerUrl,
      answer_method: 'POST',
      hangup_url: hangupUrl,
      hangup_method: 'POST',
    }),
  });

  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || data.message || `Plivo API error (${res.status})`);
  }
  return data;
}

export function buildPlivoManualBridgeXml({ leadPhone, leadLabel, actionUrl }) {
  const esc = s => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const callerId = esc(process.env.PLIVO_PHONE_NUMBER || '');
  return `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Speak>Connecting you to ${esc(leadLabel || 'the lead')}.</Speak>
  <Dial callerId="${callerId}" action="${esc(actionUrl)}" method="POST" timeout="35">
    <Number>${esc(leadPhone)}</Number>
  </Dial>
</Response>`;
}
