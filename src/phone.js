export function normalizeImportedPhone(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.startsWith('+')) return s.replace(/[\s\-()]/g, '');
  const digits = s.replace(/\D/g, '');
  // Convert Indian 0-prefixed numbers (e.g. 095403 87017 or 011 2230 2111 -> +91...)
  if (/^0\d{10}$/.test(digits)) {
    return `+91${digits.slice(1)}`;
  }
  // Bare 10-digit numbers would be dialed as US numbers by Twilio. Use the default country code.
  const cc = String(process.env.DEFAULT_COUNTRY_CODE || '91').replace(/\D/g, '');
  if (cc === '91' && /^[6-9]\d{9}$/.test(digits)) return `+91${digits}`;
  if (cc === '91' && /^91[6-9]\d{9}$/.test(digits)) return `+${digits}`;
  if (cc !== '91' && digits.length === 10) return `+${cc}${digits}`;
  return s.replace(/\s+/g, '');
}
