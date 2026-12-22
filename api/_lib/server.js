// Shared server helpers: Supabase clients, session cookies, rate limiting,
// audit logging. Secrets come ONLY from server environment variables.
'use strict';
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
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

// Anon client: acts as the user (RLS applies) when given their access token.
function anonClient(accessToken) {
  return createClient(env('SUPABASE_URL'), env('SUPABASE_ANON_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
    global: accessToken
      ? { headers: { Authorization: `Bearer ${accessToken}` } }
      : undefined,
  });
}

// Service client: bypasses RLS. Server-only, never exposed to the browser.
function serviceClient() {
  return createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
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
  if (req.body && typeof req.body === 'object') return req.body;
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
    sec.serializeCookie(ACCESS_COOKIE, session.access_token, { maxAge: accessMaxAge }),
    sec.serializeCookie(REFRESH_COOKIE, session.refresh_token, { maxAge: 30 * 24 * 3600 }),
    sec.serializeCookie(CSRF_COOKIE, sec.makeCsrfToken(cookieSecret()),
      { httpOnly: false, maxAge: 30 * 24 * 3600 }),
  ];
}

function clearCookies() {
  return [ACCESS_COOKIE, REFRESH_COOKIE, CSRF_COOKIE].map((name) =>
    sec.serializeCookie(name, '', { httpOnly: name !== CSRF_COOKIE, maxAge: 0 }));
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

  if (access) {
    const { data } = await svc.auth.getUser(access);
    user = data && data.user ? data.user : null;
  }
  if (!user && refresh) {
    const { data, error } = await anonClient().auth.refreshSession({ refresh_token: refresh });
    if (!error && data.session) {
      user = data.user;
      setCookies = sessionCookies(data.session);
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
    setCookies,
  };
}

// DB-backed fixed-window rate limit. Fails closed only on limit breach;
// if the table is unreachable we log and allow (auth still protected by
// Supabase's own limits) rather than locking everyone out.
async function checkRateLimit(bucket, limit, windowMs) {
  try {
    const svc = serviceClient();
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
  requireCsrf, sessionCookies, clearCookies,
  currentUser, checkRateLimit, audit,
};
