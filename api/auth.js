// /api/auth — signup, login, logout, me, forgot, reset, change-password,
// delete-account. One function with action routing (Vercel Hobby limit).
// Passwords are hashed by Supabase Auth (bcrypt); never stored or logged here.
'use strict';
const sec = require('./_lib/security');
const srv = require('./_lib/server');

const GENERIC_RESET_MSG =
  'If an account exists for that email, a password reset link has been sent.';
const GENERIC_LOGIN_MSG = 'Email or password is incorrect.';

// Re-authentication for sensitive actions: a stolen session cookie alone
// must not be enough to change the password (permanent takeover) or delete
// the account. The current password is verified with Supabase, rate
// limited per user, and the throwaway session it creates is revoked.
async function verifyCurrentPassword(cur, body, ip) {
  if (typeof body.currentPassword !== 'string' || !body.currentPassword) return false;
  const limit = await srv.checkRateLimit(`reauth:user:${cur.user.id}`, 5, 15 * 60 * 1000);
  if (!limit.allowed) return false;
  const { data, error } = await srv.anonClient().auth.signInWithPassword({
    email: cur.user.email, password: body.currentPassword,
  });
  if (error || !data.user || data.user.id !== cur.user.id) {
    await srv.audit(cur.user.id, 'reauth_failed', {}, ip);
    return false;
  }
  if (data.session) {
    // Revoke the throwaway re-auth session server-side (REST with the
    // token; a stateless supabase-js signOut would not reach Supabase).
    await srv.revokeSession(data.session.access_token, 'local');
  }
  return true;
}

// The access token that is valid right now: the cookie one, or the
// freshly refreshed one currentUser() is about to set as a cookie.
function effectiveAccessToken(cur, cookies) {
  if (cur && cur.setCookies) {
    for (const c of cur.setCookies) {
      const m = String(c).match(/^azad_at=([^;]+)/);
      if (m) return decodeURIComponent(m[1]);
    }
  }
  return cookies[srv.ACCESS_COOKIE] || '';
}

module.exports = async (req, res) => {
  if (!srv.authEnabled()) return srv.sendError(res, 503, 'Accounts are not available yet.');
  const ip = srv.clientIp(req);

  try {
    if (req.method === 'GET') {
      const action = new URL(req.url, 'http://x').searchParams.get('action');
      if (action === 'providers') {
        // Google button only appears once the owner has enabled the
        // Google provider in Supabase AND set GOOGLE_LOGIN_ENABLED=true.
        return srv.sendJson(res, 200, { ok: true,
          google: process.env.GOOGLE_LOGIN_ENABLED === 'true' });
      }
      if (action === 'google') {
        if (process.env.GOOGLE_LOGIN_ENABLED !== 'true') {
          return srv.sendError(res, 503, 'Google login is not available yet.');
        }
        const site = process.env.SITE_URL || 'https://www.azadproperties.com';
        const dest = `${process.env.SUPABASE_URL}/auth/v1/authorize` +
          `?provider=google&redirect_to=${encodeURIComponent(site + '/auth-callback.html')}`;
        res.statusCode = 302;
        res.setHeader('Location', dest);
        res.setHeader('Cache-Control', 'no-store');
        return res.end();
      }
      if (action === 'me') {
        const cur = await srv.currentUser(req);
        if (!cur) return srv.sendJson(res, 200, { ok: true, user: null });
        return srv.sendJson(res, 200, { ok: true, user: cur.user },
          cur.setCookies ? { 'Set-Cookie': cur.setCookies } : undefined);
      }
      return srv.sendError(res, 400, 'Unknown action.');
    }

    if (req.method !== 'POST') return srv.sendError(res, 405, 'Method not allowed.');
    if (!srv.requireSameOrigin(req, res)) return;
    const body = await srv.readJsonBody(req);
    const action = body.action;

    // ------------------------------------------------------------- signup
    if (action === 'signup') {
      const limit = await srv.checkRateLimit(`signup:ip:${ip}`, 5, 60 * 60 * 1000);
      if (!limit.allowed) return srv.sendError(res, 429, 'Too many attempts. Please try later.');
      const name = sec.cleanText(body.name, 120);
      const email = sec.normalizeEmail(body.email);
      if (!name) return srv.sendError(res, 400, 'Please enter your name.');
      if (!sec.isValidEmail(email)) return srv.sendError(res, 400, 'Please enter a valid email.');
      const pwError = sec.validatePassword(body.password, email);
      if (pwError) return srv.sendError(res, 400, pwError);
      const leak = await sec.checkLeakedPassword(body.password);
      if (leak.leaked) {
        return srv.sendError(res, 400,
          'That password appears in known data leaks. Please choose a different one.');
      }
      if (!leak.checked) {
        return srv.sendError(res, 503,
          'Password safety check is unavailable. Please try again shortly.');
      }
      const site = process.env.SITE_URL || 'https://www.azadproperties.com';
      const { data, error } = await srv.anonClient().auth.signUp({
        email,
        password: body.password,
        options: { data: { name }, emailRedirectTo: `${site}/login.html?verified=1` },
      });
      if (error) {
        await srv.audit(null, 'signup_failed', {}, ip);
        if (sec.isWeakPasswordError(error)) {
          return srv.sendError(res, 400,
            'That password was not accepted. Please choose a longer password.');
        }
        // Do not reveal whether the email already exists.
        return srv.sendJson(res, 200, { ok: true,
          message: 'Please check your email to verify your account.' });
      }
      await srv.audit(data.user && data.user.id, 'signup', {}, ip);
      return srv.sendJson(res, 200, { ok: true,
        message: 'Please check your email to verify your account.' });
    }

    // -------------------------------------------------------------- login
    if (action === 'login') {
      const email = sec.normalizeEmail(body.email);
      if (!sec.isValidEmail(email) || typeof body.password !== 'string') {
        return srv.sendError(res, 400, GENERIC_LOGIN_MSG);
      }
      const ipLimit = await srv.checkRateLimit(`login:ip:${ip}`, 20, 15 * 60 * 1000);
      const emailLimit = await srv.checkRateLimit(
        `login:email:${email.toLowerCase()}`, 10, 15 * 60 * 1000);
      if (!ipLimit.allowed || !emailLimit.allowed) {
        await srv.audit(null, 'login_rate_limited', {}, ip);
        return srv.sendError(res, 429, 'Too many attempts. Please wait and try again.');
      }
      const { data, error } = await srv.anonClient().auth.signInWithPassword({
        email, password: body.password,
      });
      if (error || !data.session) {
        await srv.audit(null, 'login_failed', {}, ip);
        return srv.sendError(res, 401, GENERIC_LOGIN_MSG);
      }
      if (!data.user.email_confirmed_at) {
        return srv.sendError(res, 403,
          'Please verify your email first. Check your inbox for the verification link.');
      }
      await srv.audit(data.user.id, 'login', {}, ip);
      // Verified TOTP factor on the account: session is aal1 until the
      // 6-digit code is verified (mfa-verify upgrades cookies to aal2).
      const factors = await srv.mfaFactors(data.session.access_token);
      const mfaRequired = factors.some(
        (f) => f.factor_type === 'totp' && f.status === 'verified');
      return srv.sendJson(res, 200, { ok: true, mfaRequired },
        { 'Set-Cookie': srv.sessionCookies(data.session) });
    }

    // -------------------------------------------------- google-session
    // Callback page posts the Supabase-issued tokens here; the server
    // validates the access token with Supabase before setting the same
    // HttpOnly session cookies as password login. Tokens are never
    // trusted from the browser without that validation.
    if (action === 'google-session') {
      if (process.env.GOOGLE_LOGIN_ENABLED !== 'true') {
        return srv.sendError(res, 503, 'Google login is not available yet.');
      }
      const limit = await srv.checkRateLimit(`google:ip:${ip}`, 20, 15 * 60 * 1000);
      if (!limit.allowed) return srv.sendError(res, 429, 'Too many attempts. Please wait and try again.');
      const accessToken = sec.cleanText(body.accessToken, 4096);
      const refreshToken = sec.cleanText(body.refreshToken, 4096);
      if (!accessToken || !refreshToken) {
        return srv.sendError(res, 400, 'Google login failed. Please try again.');
      }
      const { data, error } = await srv.serviceClient().auth.getUser(accessToken);
      if (error || !data.user) {
        return srv.sendError(res, 401, 'Google login failed. Please try again.');
      }
      if (!data.user.email_confirmed_at) {
        return srv.sendError(res, 403, 'Please verify your email first.');
      }
      const expiresIn = Math.min(3600, Math.max(60, Number(body.expiresIn) || 3600));
      await srv.audit(data.user.id, 'login_google', {}, ip);
      const gFactors = await srv.mfaFactors(accessToken);
      const gMfaRequired = gFactors.some(
        (f) => f.factor_type === 'totp' && f.status === 'verified');
      return srv.sendJson(res, 200, { ok: true, mfaRequired: gMfaRequired },
        { 'Set-Cookie': srv.sessionCookies({
          access_token: accessToken, refresh_token: refreshToken,
          expires_at: Math.floor(Date.now() / 1000) + expiresIn,
        }) });
    }

    // ------------------------------------------------------------- forgot
    if (action === 'forgot') {
      const limit = await srv.checkRateLimit(`forgot:ip:${ip}`, 5, 60 * 60 * 1000);
      if (!limit.allowed) return srv.sendError(res, 429, 'Too many attempts. Please try later.');
      const email = sec.normalizeEmail(body.email);
      if (sec.isValidEmail(email)) {
        const emailLimit = await srv.checkRateLimit(
          `forgot:email:${email}`, 3, 60 * 60 * 1000);
        if (!emailLimit.allowed) {
          return srv.sendJson(res, 200, { ok: true, message: GENERIC_RESET_MSG });
        }
        const site = process.env.SITE_URL || 'https://www.azadproperties.com';
        await srv.anonClient().auth.resetPasswordForEmail(email, {
          redirectTo: `${site}/reset-password.html`,
        });
      }
      // Same message whether or not the email exists.
      return srv.sendJson(res, 200, { ok: true, message: GENERIC_RESET_MSG });
    }

    // -------------------------------------------------------------- reset
    // Supabase recovery links are single-use and expire (set expiry in the
    // Supabase dashboard, recommended 1 hour or less).
    if (action === 'reset') {
      const accessToken = sec.cleanText(body.accessToken, 4096);
      if (!accessToken) return srv.sendError(res, 400, 'This reset link is invalid or expired.');
      const pwError = sec.validatePassword(body.password);
      if (pwError) return srv.sendError(res, 400, pwError);
      const leak = await sec.checkLeakedPassword(body.password);
      if (leak.leaked) {
        return srv.sendError(res, 400,
          'That password appears in known data leaks. Please choose a different one.');
      }
      if (!leak.checked) {
        return srv.sendError(res, 503,
          'Password safety check is unavailable. Please try again shortly.');
      }
      const client = srv.anonClient(accessToken);
      const { data: userData, error: userError } = await client.auth.getUser(accessToken);
      if (userError || !userData.user) {
        return srv.sendError(res, 400, 'This reset link is invalid or expired.');
      }
      const upd = await srv.updatePassword(accessToken, body.password);
      if (!upd.ok) return srv.sendError(res, 400, 'This reset link is invalid or expired.');
      // End every other session after a password reset. (admin.signOut
      // takes a JWT, not a user id — passing the id silently failed.)
      await srv.revokeSession(accessToken, 'others');
      await srv.audit(userData.user.id, 'password_reset', {}, ip);
      return srv.sendJson(res, 200, { ok: true,
        message: 'Password updated. Please log in with your new password.' });
    }

    // ------------------------------------------- authenticated actions below
    const cur = await srv.currentUser(req);
    if (!cur) return srv.sendError(res, 401, 'Please log in first.');
    if (!cur.user.emailVerified) {
      return srv.sendError(res, 403, 'Please verify your email first.');
    }
    if (!srv.requireCsrf(req, res)) return;
    const cookies = sec.parseCookies(req.headers.cookie);

    if (action === 'logout') {
      // Revoke ALL sessions server-side so a copied refresh token cannot
      // be replayed after logout; clearing cookies alone was not enough.
      await srv.revokeSession(effectiveAccessToken(cur, cookies), 'global');
      await srv.audit(cur.user.id, 'logout', {}, ip);
      return srv.sendJson(res, 200, { ok: true }, { 'Set-Cookie': srv.clearCookies() });
    }

    if (action === 'change-password') {
      if (!(await verifyCurrentPassword(cur, body, ip))) {
        return srv.sendError(res, 401, 'Please enter your current password correctly.');
      }
      if (body.password === body.currentPassword) {
        return srv.sendError(res, 400, 'New password must be different from the current one.');
      }
      const pwError = sec.validatePassword(body.password, cur.user.email);
      if (pwError) return srv.sendError(res, 400, pwError);
      const leak = await sec.checkLeakedPassword(body.password);
      if (leak.leaked) {
        return srv.sendError(res, 400,
          'That password appears in known data leaks. Please choose a different one.');
      }
      if (!leak.checked) {
        return srv.sendError(res, 503,
          'Password safety check is unavailable. Please try again shortly.');
      }
      const token = effectiveAccessToken(cur, cookies);
      const upd = await srv.updatePassword(token, body.password);
      if (!upd.ok) return srv.sendError(res, 400, 'Could not update the password.');
      await srv.revokeSession(token, 'others');
      await srv.audit(cur.user.id, 'password_changed', {}, ip);
      return srv.sendJson(res, 200, { ok: true, message: 'Password updated.' });
    }

    // -------------------------------------------------------------- MFA
    // TOTP enrollment / step-up / disable. Enrollment and disable need
    // the current password again; verify is rate limited per user.
    if (action === 'mfa-status') {
      const token = effectiveAccessToken(cur, cookies);
      const factors = await srv.mfaFactors(token);
      const verified = factors.find(
        (f) => f.factor_type === 'totp' && f.status === 'verified');
      return srv.sendJson(res, 200, { ok: true, enabled: !!verified,
        aal: cur.aal || 'aal1' },
        cur.setCookies ? { 'Set-Cookie': cur.setCookies } : undefined);
    }

    if (action === 'mfa-enroll') {
      if (!(await verifyCurrentPassword(cur, body, ip))) {
        return srv.sendError(res, 401, 'Please enter your current password correctly.');
      }
      const token = effectiveAccessToken(cur, cookies);
      const factors = await srv.mfaFactors(token);
      if (factors.some((f) => f.factor_type === 'totp' && f.status === 'verified')) {
        return srv.sendError(res, 400, 'Two-factor authentication is already on.');
      }
      // Clear any half-finished enrollment so the friendly name is free.
      for (const f of factors) {
        if (f.factor_type === 'totp' && f.status !== 'verified') {
          await srv.mfaUnenroll(token, f.id);
        }
      }
      const r = await srv.mfaEnroll(token);
      if (!r.ok || !r.data || !r.data.totp) {
        return srv.sendError(res, 400, 'Could not start two-factor setup. Please try again.');
      }
      await srv.audit(cur.user.id, 'mfa_enroll_started', {}, ip);
      // Auth REST returns qr_code as raw SVG markup; the client libraries
      // wrap it in a data URL, so do the same here or <img> cannot load it.
      const rawQr = typeof r.data.totp.qr_code === 'string' ? r.data.totp.qr_code : '';
      const qrCode = rawQr.startsWith('data:')
        ? rawQr
        : 'data:image/svg+xml;utf-8,' + encodeURIComponent(rawQr);
      return srv.sendJson(res, 200, { ok: true, factorId: r.data.id,
        qrCode, secret: r.data.totp.secret });
    }

    if (action === 'mfa-verify') {
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!/^\d{6}$/.test(code)) {
        return srv.sendError(res, 400, 'Please enter the 6-digit code from your authenticator app.');
      }
      const limit = await srv.checkRateLimit(`mfa:user:${cur.user.id}`, 5, 15 * 60 * 1000);
      if (!limit.allowed) {
        await srv.audit(cur.user.id, 'mfa_rate_limited', {}, ip);
        return srv.sendError(res, 429, 'Too many attempts. Please wait and try again.');
      }
      const token = effectiveAccessToken(cur, cookies);
      const factors = await srv.mfaFactors(token);
      const wanted = typeof body.factorId === 'string' ? body.factorId : '';
      const factor = factors.find((f) => f.factor_type === 'totp' &&
        (wanted ? f.id === wanted : true) &&
        (wanted || f.status === 'verified' ||
          !factors.some((x) => x.factor_type === 'totp' && x.status === 'verified')));
      if (!factor) {
        return srv.sendError(res, 400, 'Two-factor authentication is not set up on this account.');
      }
      const ch = await srv.mfaChallenge(token, factor.id);
      if (!ch.ok || !ch.data || !ch.data.id) {
        return srv.sendError(res, 400, 'Could not verify the code. Please try again.');
      }
      const vr = await srv.mfaVerify(token, factor.id, ch.data.id, code);
      if (!vr.ok || !vr.data || !vr.data.access_token) {
        await srv.audit(cur.user.id, 'mfa_verify_failed', {}, ip);
        return srv.sendError(res, 401, 'That code is not correct. Please try again.');
      }
      const session = {
        access_token: vr.data.access_token,
        refresh_token: vr.data.refresh_token,
        expires_at: vr.data.expires_at ||
          Math.floor(Date.now() / 1000) + (Number(vr.data.expires_in) || 3600),
      };
      await srv.audit(cur.user.id,
        factor.status === 'verified' ? 'mfa_verified' : 'mfa_enrolled', {}, ip);
      return srv.sendJson(res, 200, { ok: true,
        message: 'Two-factor authentication verified.' },
        { 'Set-Cookie': srv.sessionCookies(session) });
    }

    if (action === 'mfa-unenroll') {
      if (!(await verifyCurrentPassword(cur, body, ip))) {
        return srv.sendError(res, 401, 'Please enter your current password correctly.');
      }
      const token = effectiveAccessToken(cur, cookies);
      const factors = await srv.mfaFactors(token);
      const verified = factors.find(
        (f) => f.factor_type === 'totp' && f.status === 'verified');
      if (!verified) {
        return srv.sendError(res, 400, 'Two-factor authentication is not on.');
      }
      if (cur.aal !== 'aal2') {
        return srv.sendError(res, 403,
          'Please log in again and enter your 6-digit code first, then turn it off.');
      }
      const r = await srv.mfaUnenroll(token, verified.id);
      if (!r.ok) return srv.sendError(res, 400, 'Could not turn it off. Please try again.');
      await srv.audit(cur.user.id, 'mfa_unenrolled', {}, ip);
      return srv.sendJson(res, 200, { ok: true,
        message: 'Two-factor authentication is off.' });
    }

    if (action === 'delete-account') {
      if (body.confirm !== 'DELETE') {
        return srv.sendError(res, 400, 'Please type DELETE to confirm.');
      }
      if (!(await verifyCurrentPassword(cur, body, ip))) {
        return srv.sendError(res, 401, 'Please enter your current password correctly.');
      }
      const { error } = await srv.serviceClient().auth.admin.deleteUser(cur.user.id);
      if (error) return srv.sendError(res, 400, 'Could not delete the account.');
      await srv.audit(cur.user.id, 'account_deleted', {}, ip);
      return srv.sendJson(res, 200, { ok: true }, { 'Set-Cookie': srv.clearCookies() });
    }

    return srv.sendError(res, 400, 'Unknown action.');
  } catch (err) {
    console.error('auth api error', err.message);
    return srv.sendError(res, 500, 'Something went wrong. Please try again.');
  }
};
