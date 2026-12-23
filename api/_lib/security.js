// Pure security helpers for the Azad Properties auth API.
// No secrets in this file. Unit-tested in ../../tests/security.test.js
'use strict';
const crypto = require('crypto');

const MIN_PASSWORD_LENGTH = 6; // Sir's order 23 Dec 2026: 6-digit/character minimum

// Small built-in common-password blocklist; the real leaked-password check
// is the Have I Been Pwned k-anonymity lookup in checkLeakedPassword().
const COMMON_PASSWORDS = new Set([
  'passwordpassword', '123456789012345', 'qwertyuiopasdfg', 'iloveyouiloveyou',
  'azadproperties1', 'istanbulistanbul', 'turkeyturkey123', 'letmeinletmein1',
  'adminadminadmin', 'welcome12345678', 'changemechangeme', 'football1234567',
  '123456', '12345678', 'password', 'qwerty', 'abc123', '111111', '123123',
]);

function validatePassword(password, email) {
  if (typeof password !== 'string') return 'Password is required.';
  if (password.length < MIN_PASSWORD_LENGTH) {
    return `Password must be at least ${MIN_PASSWORD_LENGTH} characters.`;
  }
  if (password.length > 256) return 'Password is too long.';
  const lower = password.toLowerCase();
  if (COMMON_PASSWORDS.has(lower)) return 'That password is too common. Please choose another.';
  if (email && lower.includes(String(email).split('@')[0].toLowerCase()) &&
      String(email).split('@')[0].length >= 4) {
    return 'Password must not contain your email name.';
  }
  return null; // ok
}

// Have I Been Pwned range API: only the first 5 chars of the SHA-1 hash
// leave the server. Returns true if the password appears in known leaks.
// fetchFn is injectable for tests. On network failure we fail OPEN with a
// flag so signup is not blocked by a third-party outage (logged by caller).
async function checkLeakedPassword(password, fetchFn) {
  const doFetch = fetchFn || globalThis.fetch;
  const sha1 = crypto.createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase();
  const prefix = sha1.slice(0, 5);
  const suffix = sha1.slice(5);
  try {
    const res = await doFetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
      headers: { 'Add-Padding': 'true' },
    });
    if (!res.ok) return { leaked: false, checked: false };
    const body = await res.text();
    const leaked = body.split('\n').some((line) => line.split(':')[0].trim() === suffix);
    return { leaked, checked: true };
  } catch (_) {
    return { leaked: false, checked: false };
  }
}

// Supabase Auth may enforce its own minimum password length in the
// dashboard. If it rejects the password, that error is safe to surface
// (it reveals nothing about whether the email exists) and must not be
// masked as a fake "check your email" success.
function isWeakPasswordError(error) {
  if (!error) return false;
  if (error.code === 'weak_password') return true;
  return /password should be at least/i.test(String(error.message || ''));
}

function isValidEmail(email) {
  return typeof email === 'string' &&
    email.length >= 3 && email.length <= 254 &&
    /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(email);
}

function cleanText(value, maxLen) {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v || v.length > maxLen) return null;
  // Reject control characters (log/header injection defence). Newlines are
  // allowed only where a caller explicitly uses a larger message field and
  // still pass through this check for other controls.
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(v)) return null;
  return v;
}

function normalizeEmail(value) {
  const v = cleanText(value, 254);
  return v ? v.toLowerCase() : null;
}

// Escape for HTML contexts (defence in depth; client also uses textContent).
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// ------------------------------------------------------------- CSRF tokens
// Double-submit pattern: server sets a random token in a readable cookie,
// client echoes it in the x-csrf-token header on every mutation. The token
// is HMAC-signed with AUTH_COOKIE_SECRET so it cannot be forged cross-site.
function makeCsrfToken(secret) {
  const rand = crypto.randomBytes(24).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(rand).digest('base64url');
  return `${rand}.${sig}`;
}

function verifyCsrfToken(token, cookieValue, secret) {
  if (!token || !cookieValue || token !== cookieValue) return false;
  const [rand, sig] = String(token).split('.');
  if (!rand || !sig) return false;
  const expected = crypto.createHmac('sha256', secret).update(rand).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ----------------------------------------------------------------- cookies
function serializeCookie(name, value, opts = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', `SameSite=${opts.sameSite || 'Lax'}`];
  if (opts.httpOnly !== false) parts.push('HttpOnly');
  parts.push('Secure');
  if (opts.maxAge != null) parts.push(`Max-Age=${Math.floor(opts.maxAge)}`);
  return parts.join('; ');
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

// ------------------------------------------------------------ rate limiting
// Pure decision function; persistence lives in the rate_limits table.
function rateLimitDecision(record, nowMs, limit, windowMs) {
  if (!record || nowMs - record.windowStartMs >= windowMs) {
    return { allowed: true, attempts: 1, windowStartMs: nowMs };
  }
  if (record.attempts >= limit) {
    return { allowed: false, attempts: record.attempts, windowStartMs: record.windowStartMs,
             retryAfterMs: windowMs - (nowMs - record.windowStartMs) };
  }
  return { allowed: true, attempts: record.attempts + 1, windowStartMs: record.windowStartMs };
}

// ------------------------------------------------------------ authorization
function canAccessOwnData(user, ownerId) {
  return !!user && !!ownerId && user.id === ownerId;
}
function isAdmin(user) {
  return !!user && user.role === 'admin';
}

module.exports = {
  MIN_PASSWORD_LENGTH,
  validatePassword,
  isWeakPasswordError,
  checkLeakedPassword,
  isValidEmail,
  cleanText,
  normalizeEmail,
  escapeHtml,
  makeCsrfToken,
  verifyCsrfToken,
  serializeCookie,
  parseCookies,
  rateLimitDecision,
  canAccessOwnData,
  isAdmin,
};
