// Shared server helpers: Supabase clients, session cookies, rate limiting,
// audit logging. Secrets come ONLY from server environment variables.
'use strict';
const crypto = require('crypto');
let createClient;
function loadCreateClient() {
  if (!createClient) ({ createClient } = require('@supabase/supabase-js'));
  return createClient;
}
const sec = require('./security');

const ACCESS_COOKIE = 'azad_at';
const REFRESH_COOKIE = 'azad_rt';
const CSRF_COOKIE = 'azad_csrf';

function env(name) {
  const v = process.env[name];
  if (!v) throw new Error(`Missing server env: ${name}`);
  return v;
}

// CSRF signing secret: dedicated env if set, otherwise derived (one-way
// hash) from the server-only service-role key. The derived value never
// leaves the server; rotating the service key simply invalidates old
// CSRF cookies, which clients refresh on next login.
function cookieSecret() {
  if (process.env.AUTH_COOKIE_SECRET) return process.env.AUTH_COOKIE_SECRET;
  return crypto.createHash('sha256')
    .update('azad-csrf-v1:' + env('SUPABASE_SERVICE_ROLE_KEY'))
    .digest('hex');
}

// Login is live whenever the Supabase keys are configured; set
// AUTH_ENABLED=false in the environment to switch accounts off.
function authEnabled() {
  return process.env.AUTH_ENABLED !== 'false' &&
    !!process.env.SUPABASE_URL &&
    !!process.env.SUPABASE_ANON_KEY &&
    !!process.env.SUPABASE_SERVICE_ROLE_KEY;
}

// Bound every Supabase call so a slow/unreachable database cannot hang
// login or rate-limit checks indefinitely.
function fetchWithTimeout(url, options = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  let signal = ctl.signal;
  if (options.signal) {
    if (options.signal.aborted) ctl.abort();
    else options.signal.addEventListener('abort', () => ctl.abort(), { once: true });
  }
  return fetch(url, { ...options, signal }).finally(() => clearTimeout(timer));
}

// Anon client: acts as the user (RLS applies) when given their access token.
function anonClient(accessToken) {
  return loadCreateClient()(env('SUPABASE_URL'), env('SUPABASE_ANON_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
    global: {
      fetch: fetchWithTimeout,
      ...(accessToken
        ? { headers: { Authorization: `Bearer ${accessToken}` } }
        : {}),
    },
  });
}

// Service client: bypasses RLS. Server-only, never exposed to the browser.
function serviceClient() {
  return loadCreateClient()(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: fetchWithTimeout },
  });
}

function sendJson(res, status, body, extraHeaders) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  }
  res.end(JSON.stringify(body));
}

// Generic error: never leak code/database/stack details to the client.
function sendError(res, status, message) {
  sendJson(res, status, { ok: false, error: message });
}

async function readJsonBody(req) {
  const ctype = String(req.headers['content-type'] || '');
  if (ctype && !ctype.includes('application/json')) throw new Error('bad content type');
  if (req.body && typeof req.body === 'object') {
    if (JSON.stringify(req.body).length > 64 * 1024) throw new Error('body too large');
    return req.body;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error('body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function clientIp(req) {
  // x-real-ip is set by the platform edge; prefer it over the
  // client-controllable x-forwarded-for chain.
  const real = req.headers['x-real-ip'];
  if (real) return String(Array.isArray(real) ? real[0] : real).trim() || 'unknown';
  const fwd = req.headers['x-forwarded-for'];
  return (Array.isArray(fwd) ? fwd[0] : String(fwd || '')).split(',')[0].trim() || 'unknown';
}

// Same-origin check for mutations (CSRF defence in depth with the token).
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients still need the CSRF token
  try {
    return new URL(origin).host === req.headers.host;
  } catch (_) {
    return false;
  }
}

// Same-origin gate for every mutation, including login/signup/forgot
// (login CSRF defence). Browsers always send Origin on POST fetch.
function requireSameOrigin(req, res) {
  if (!sameOrigin(req)) {
    sendError(res, 403, 'Security check failed. Please refresh the page and try again.');
    return false;
  }
  return true;
}

// Assurance level claim from an access token. SECURITY: this only decodes
// the JWT — it does NOT verify the signature. Callers must only pass a
// token Supabase has just validated (getUser) or freshly issued
// (refreshSession). Decoding the raw request cookie here would let a
// crafted/expired cookie claim aal2 and bypass admin MFA.
function tokenAal(token) {
  try {
    const payload = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return payload.aal === 'aal2' ? 'aal2' : 'aal1';
  } catch (_) { return 'aal1'; }
}

function requireCsrf(req, res) {
  const cookies = sec.parseCookies(req.headers.cookie);
  const token = req.headers['x-csrf-token'];
  if (!sameOrigin(req) ||
      !sec.verifyCsrfToken(token, cookies[CSRF_COOKIE], cookieSecret())) {
    sendError(res, 403, 'Security check failed. Please refresh the page and try again.');
    return false;
  }
  return true;
}

function sessionCookies(session) {
  const accessMaxAge = Math.max(60, (session.expires_at || 0) - Math.floor(Date.now() / 1000));
  return [
    sec.serializeCookie(ACCESS_COOKIE, session.access_token,
      { maxAge: accessMaxAge, sameSite: 'Strict' }),
    sec.serializeCookie(REFRESH_COOKIE, session.refresh_token,
      { maxAge: 30 * 24 * 3600, sameSite: 'Strict' }),
    sec.serializeCookie(CSRF_COOKIE, sec.makeCsrfToken(cookieSecret()),
      { httpOnly: false, maxAge: 30 * 24 * 3600, sameSite: 'Strict' }),
  ];
}

function clearCookies() {
  return [ACCESS_COOKIE, REFRESH_COOKIE, CSRF_COOKIE].map((name) =>
    sec.serializeCookie(name, '',
      { httpOnly: name !== CSRF_COOKIE, maxAge: 0, sameSite: 'Strict' }));
}

// Resolve the signed-in user from cookies; refreshes the session when the
// access token has expired. Returns { user, profile, setCookies } or null.
async function currentUser(req) {
  const cookies = sec.parseCookies(req.headers.cookie);
  const access = cookies[ACCESS_COOKIE];
  const refresh = cookies[REFRESH_COOKIE];
  if (!access && !refresh) return null;

  const svc = serviceClient();
  let user = null;
  let setCookies = null;
  let aal = 'aal1';

  if (access) {
    const { data } = await svc.auth.getUser(access);
    user = data && data.user ? data.user : null;
    // Token validated by Supabase above, so its aal claim can be trusted.
    if (user) aal = tokenAal(access);
  }
  if (!user && refresh) {
    const { data, error } = await anonClient().auth.refreshSession({ refresh_token: refresh });
    if (!error && data.session) {
      user = data.user;
      setCookies = sessionCookies(data.session);
      // Freshly issued by Supabase; never trust the old request cookie.
      aal = tokenAal(data.session.access_token);
    }
  }
  if (!user) return null;

  let { data: profile } = await svc
    .from('profiles').select('id,name,role').eq('id', user.id).single();
  if (!profile) {
    // First login: create the profile row (role always starts as 'user').
    const metaName = (user.user_metadata && user.user_metadata.name) || '';
    const { data: created } = await svc.from('profiles')
      .insert({ id: user.id, name: String(metaName).slice(0, 120) })
      .select('id,name,role').single();
    profile = created || null;
  }
  return {
    user: {
      id: user.id,
      email: user.email,
      emailVerified: !!user.email_confirmed_at,
      name: profile ? profile.name : '',
      role: profile ? profile.role : 'user',
    },
    aal,
    setCookies,
  };
}

// DB-backed fixed-window rate limit. Fails closed only on limit breach;
// if the table is unreachable we log and allow (auth still protected by
// Supabase's own limits) rather than locking everyone out.
async function checkRateLimit(bucket, limit, windowMs) {
  try {
    const svc = serviceClient();
    // Atomic path (schema.sql: increment_rate_limit). If the function has
    // not been applied yet, fall through to the legacy read-modify-write.
    try {
      const { data: rpcData, error: rpcError } = await svc.rpc('increment_rate_limit', {
        p_bucket: bucket, p_limit: limit, p_window_ms: windowMs,
      });
      if (!rpcError && rpcData && typeof rpcData.allowed === 'boolean') return rpcData;
    } catch (_) { /* legacy path below */ }
    const { data } = await svc.from('rate_limits').select('*').eq('bucket', bucket).single();
    const record = data
      ? { attempts: data.attempts, windowStartMs: new Date(data.window_start).getTime() }
      : null;
    const decision = sec.rateLimitDecision(record, Date.now(), limit, windowMs);
    await svc.from('rate_limits').upsert({
      bucket,
      attempts: decision.attempts,
      window_start: new Date(decision.windowStartMs).toISOString(),
    });
    return decision;
  } catch (err) {
    console.error('rate limit check failed', err.message);
    return { allowed: true };
  }
}

// Direct Supabase Auth REST call carrying the USER's access token.
// Needed because supabase-js updateUser()/signOut() act on the session
// stored inside the client instance — our server clients are stateless
// (persistSession:false, no setSession), so those calls silently did
// nothing: password reset/change failed with "session missing" and
// logout never revoked the refresh token server-side. The REST
// endpoints take the token explicitly, which is what we have.
async function authApiRequest(method, path, accessToken, body) {
  if (!accessToken) return { ok: false, status: 401 };
  try {
    const r = await fetchWithTimeout(`${env('SUPABASE_URL')}/auth/v1${path}`, {
      method,
      headers: {
        apikey: env('SUPABASE_ANON_KEY'),
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await r.json(); } catch (_) { /* empty body */ }
    return { ok: r.ok, status: r.status, data };
  } catch (err) {
    console.error('auth api request failed', err.message);
    return { ok: false, status: 0, data: null };
  }
}

// ---- MFA (TOTP) via Auth REST, carrying the user's own access token ----
// Same stateless reason as above: supabase-js auth.mfa.* acts on the
// session stored inside the client instance, which we do not have.
async function mfaFactors(accessToken) {
  const r = await authApiRequest('GET', '/user', accessToken);
  if (!r.ok || !r.data) return [];
  return Array.isArray(r.data.factors) ? r.data.factors : [];
}
function mfaEnroll(accessToken) {
  return authApiRequest('POST', '/factors', accessToken, {
    factor_type: 'totp', friendly_name: 'Authenticator app',
    issuer: 'Azad Properties',
  });
}
function mfaChallenge(accessToken, factorId) {
  return authApiRequest('POST', `/factors/${factorId}/challenge`, accessToken, {});
}
function mfaVerify(accessToken, factorId, challengeId, code) {
  return authApiRequest('POST', `/factors/${factorId}/verify`, accessToken,
    { challenge_id: challengeId, code });
}
function mfaUnenroll(accessToken, factorId) {
  return authApiRequest('DELETE', `/factors/${factorId}`, accessToken);
}

// Change the password for the owner of accessToken (recovery token for
// reset, session token for change-password).
function updatePassword(accessToken, password) {
  return authApiRequest('PUT', '/user', accessToken, { password });
}

// Revoke sessions server-side so a copied refresh token dies too.
// scope: 'global' (all devices), 'local' (this session), 'others'.
function revokeSession(accessToken, scope) {
  const s = ['global', 'local', 'others'].includes(scope) ? scope : 'global';
  return authApiRequest('POST', `/logout?scope=${s}`, accessToken);
}

async function audit(actorId, action, detail, ip) {
  try {
    await serviceClient().from('audit_logs').insert({
      actor_id: actorId || null, action, detail: detail || {}, ip: ip || null,
    });
  } catch (err) {
    console.error('audit log failed', err.message);
  }
}

module.exports = {
  ACCESS_COOKIE, REFRESH_COOKIE, CSRF_COOKIE,
  authEnabled, cookieSecret, anonClient, serviceClient,
  sendJson, sendError, readJsonBody, clientIp,
  requireCsrf, requireSameOrigin, tokenAal, sessionCookies, clearCookies,
  currentUser, checkRateLimit, audit, updatePassword, revokeSession,
  mfaFactors, mfaEnroll, mfaChallenge, mfaVerify, mfaUnenroll,
};
