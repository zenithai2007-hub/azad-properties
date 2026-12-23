'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const s = require('../api/_lib/security');

test('password: shorter than 6 rejected, 6+ allowed', () => {
  assert.match(s.validatePassword('Ab1!x'), /at least 6/);
  assert.strictEqual(s.validatePassword('Ab1!xy'), null);
  assert.match(s.validatePassword('123456'), /too common/);
  assert.strictEqual(s.isWeakPasswordError({ code: 'weak_password' }), true);
  assert.strictEqual(s.isWeakPasswordError({ message: 'Password should be at least 15 characters.' }), true);
  assert.strictEqual(s.isWeakPasswordError({ message: 'User already registered' }), false);
  assert.strictEqual(s.isWeakPasswordError(null), false);
  assert.strictEqual(s.validatePassword('correct horse battery staple'), null);
  assert.match(s.validatePassword('passwordpassword'), /too common/);
  assert.match(s.validatePassword('zubair-zubair-zubair', 'zubair@example.com'), /email name/);
});

test('leaked password check uses k-anonymity and detects a leak', async () => {
  const pw = 'a-very-leaked-passphrase';
  const sha1 = crypto.createHash('sha1').update(pw).digest('hex').toUpperCase();
  let seenUrl = '';
  const fakeFetch = async (url) => {
    seenUrl = url;
    return { ok: true, text: async () => `${sha1.slice(5)}:42\nAAAA:1` };
  };
  const r = await s.checkLeakedPassword(pw, fakeFetch);
  assert.strictEqual(r.leaked, true);
  assert.ok(seenUrl.endsWith(sha1.slice(0, 5)), 'only 5 hash chars leave the server');
  assert.ok(!seenUrl.includes(pw));

  const clean = await s.checkLeakedPassword(pw, async () => ({ ok: true, text: async () => 'BBBB:2' }));
  assert.strictEqual(clean.leaked, false);
  const down = await s.checkLeakedPassword(pw, async () => { throw new Error('down'); });
  assert.deepStrictEqual(down, { leaked: false, checked: false });
});

test('email + text validation, script input is escaped', () => {
  assert.ok(s.isValidEmail('a@b.com'));
  assert.ok(!s.isValidEmail('a@b'));
  assert.ok(!s.isValidEmail('<script>@x.com'));
  assert.strictEqual(s.cleanText('  hi  ', 10), 'hi');
  assert.strictEqual(s.cleanText('x'.repeat(11), 10), null);
  assert.strictEqual(s.escapeHtml('<script>alert(1)</script>'),
    '&lt;script&gt;alert(1)&lt;/script&gt;');
});

test('CSRF: valid token passes, forged or mismatched fails', () => {
  const secret = 'test-secret';
  const tok = s.makeCsrfToken(secret);
  assert.ok(s.verifyCsrfToken(tok, tok, secret));
  assert.ok(!s.verifyCsrfToken(tok, tok, 'wrong-secret'));
  assert.ok(!s.verifyCsrfToken('forged.token', 'forged.token', secret));
  assert.ok(!s.verifyCsrfToken(tok, s.makeCsrfToken(secret), secret));
});

test('session cookie is HttpOnly, Secure, SameSite', () => {
  const c = s.serializeCookie('azad_at', 'abc', { maxAge: 3600 });
  assert.match(c, /HttpOnly/);
  assert.match(c, /Secure/);
  assert.match(c, /SameSite=Lax/);
  assert.deepStrictEqual(s.parseCookies('a=1; b=hello%20world'), { a: '1', b: 'hello world' });
});

test('rate limit: repeated attempts are blocked inside the window', () => {
  const t0 = 1_000_000;
  let rec = null;
  for (let i = 0; i < 5; i++) {
    const d = s.rateLimitDecision(rec, t0 + i, 5, 15 * 60 * 1000);
    assert.ok(d.allowed, `attempt ${i + 1} allowed`);
    rec = { attempts: d.attempts, windowStartMs: d.windowStartMs };
  }
  const blocked = s.rateLimitDecision(rec, t0 + 10, 5, 15 * 60 * 1000);
  assert.strictEqual(blocked.allowed, false);
  const afterWindow = s.rateLimitDecision(rec, t0 + 16 * 60 * 1000, 5, 15 * 60 * 1000);
  assert.ok(afterWindow.allowed);
});

test('authorization: user A cannot access user B data; admin gate', () => {
  const a = { id: 'user-a', role: 'user' };
  const b = { id: 'user-b', role: 'user' };
  assert.ok(s.canAccessOwnData(a, 'user-a'));
  assert.ok(!s.canAccessOwnData(a, 'user-b'));
  assert.ok(!s.canAccessOwnData(null, 'user-a'));
  assert.ok(!s.isAdmin(a));
  assert.ok(s.isAdmin({ id: 'x', role: 'admin' }));
  assert.ok(!s.isAdmin(b));
});

test('session revoke + password update use Auth REST with the user token', async () => {
  process.env.SUPABASE_URL = 'https://example.supabase.co';
  process.env.SUPABASE_ANON_KEY = 'anon-test';
  process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-test';
  const srv = require('../api/_lib/server');
  const calls = [];
  const realFetch = global.fetch;
  global.fetch = async (url, opts) => {
    calls.push({ url, method: opts.method, auth: opts.headers.Authorization, body: opts.body });
    return { ok: true, status: 200 };
  };
  try {
    const r1 = await srv.revokeSession('user-token-123', 'global');
    const r2 = await srv.updatePassword('recovery-token-456', 'new-long-passphrase-1');
    const r3 = await srv.revokeSession('', 'global');
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r3.ok, false, 'no token = no call, not a fake success');
  } finally { global.fetch = realFetch; }
  assert.strictEqual(calls.length, 2);
  assert.match(calls[0].url, /\/auth\/v1\/logout\?scope=global$/);
  assert.strictEqual(calls[0].method, 'POST');
  assert.strictEqual(calls[0].auth, 'Bearer user-token-123');
  assert.match(calls[1].url, /\/auth\/v1\/user$/);
  assert.strictEqual(calls[1].method, 'PUT');
  assert.strictEqual(calls[1].auth, 'Bearer recovery-token-456');
  assert.deepStrictEqual(JSON.parse(calls[1].body), { password: 'new-long-passphrase-1' });
});
