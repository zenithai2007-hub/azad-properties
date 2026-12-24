// /api/admin — admin-only. Server checks the role from the database on
// every request; hiding buttons in the UI is never the protection.
// Admins must also have MFA (TOTP) enrolled in Supabase Auth — enforced
// here by requiring an aal2 session once MFA_ENFORCE_ADMIN=true.
'use strict';
const sec = require('./_lib/security');
const srv = require('./_lib/server');

// The Ask-Zubair request key lives ONLY in the AZAD_REQUEST_KEY server
// environment variable and is proxied here — it must never ship to browsers.
async function proxyChangeRequest(action, text) {
  const key = process.env.AZAD_REQUEST_KEY;
  if (!key) return null;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 8000);
  try {
    const url = 'https://n10n.zpio.online/api/azad-requests' +
      (action === 'replies' ? '?action=replies' : '');
    const r = await fetch(url, {
      method: action === 'replies' ? 'GET' : 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Azad-Key': key },
      body: action === 'replies' ? undefined : JSON.stringify({ action: 'send', text }),
      signal: ctl.signal,
    });
    if (!r.ok) return null;
    return await r.json().catch(() => ({ ok: true }));
  } catch (_) { return null; } finally { clearTimeout(timer); }
}

module.exports = async (req, res) => {
  if (!srv.authEnabled()) return srv.sendError(res, 503, 'Accounts are not available yet.');
  const ip = srv.clientIp(req);

  try {
    if (req.method === 'POST' && !srv.requireSameOrigin(req, res)) return;
    if (req.method === 'POST') req._parsedBody = await srv.readJsonBody(req);

    const cur = await srv.currentUser(req);
    if (!cur) return srv.sendError(res, 401, 'Please log in first.');
    if (!cur.user.emailVerified) {
      return srv.sendError(res, 403, 'Please verify your email first.');
    }
    if (!sec.isAdmin(cur.user)) {
      await srv.audit(cur.user.id, 'admin_access_denied', {}, ip);
      return srv.sendError(res, 403, 'Admin access only.');
    }
    // Admin MFA: once MFA_ENFORCE_ADMIN=true, admin API needs an aal2
    // (TOTP-verified) session, not just a password login.
    if (process.env.MFA_ENFORCE_ADMIN === 'true' && cur.aal !== 'aal2') {
      await srv.audit(cur.user.id, 'admin_mfa_required', {}, ip);
      return srv.sendError(res, 403, 'Admin two-factor verification is required.');
    }

    const body = req.method === 'POST' ? (req._parsedBody || await srv.readJsonBody(req)) : {};
    const action = req.method === 'GET'
      ? new URL(req.url, 'http://x').searchParams.get('action')
      : body.action;
    const svc = srv.serviceClient();

    if (req.method === 'GET' && action === 'session') {
      return srv.sendJson(res, 200, { ok: true, authenticated: true, aal: cur.aal });
    }
    if (req.method === 'GET' && action === 'change-replies') {
      const data = await proxyChangeRequest('replies');
      if (!data) return srv.sendError(res, 503, 'Replies are unavailable right now.');
      const replies = Array.isArray(data.replies)
        ? data.replies.slice(0, 5).map((r) => ({
            t: r && r.t ? String(r.t).slice(0, 40) : '',
            text: r && r.text ? String(r.text).slice(0, 1000) : '',
          }))
        : [];
      return srv.sendJson(res, 200, { ok: true, replies });
    }

    if (req.method === 'GET' && action === 'users') {
      const { data } = await svc.from('profiles')
        .select('id,name,role,created_at')
        .order('created_at', { ascending: false }).limit(200);
      return srv.sendJson(res, 200, { ok: true, users: data || [] });
    }

    if (req.method === 'GET' && action === 'enquiries') {
      const { data } = await svc.from('enquiries')
        .select('id,name,email,message,listing_ref,created_at')
        .order('created_at', { ascending: false }).limit(200);
      return srv.sendJson(res, 200, { ok: true, enquiries: data || [] });
    }

    if (req.method === 'GET' && action === 'audit') {
      const { data } = await svc.from('audit_logs')
        .select('id,actor_id,action,created_at')
        .order('created_at', { ascending: false }).limit(200);
      return srv.sendJson(res, 200, { ok: true, audit: data || [] });
    }

    if (req.method !== 'POST') return srv.sendError(res, 405, 'Method not allowed.');
    if (!srv.requireCsrf(req, res)) return;

    if (action === 'change-request') {
      const limit = await srv.checkRateLimit(`change-request:ip:${ip}`, 20, 60 * 60 * 1000);
      if (!limit.allowed) return srv.sendError(res, 429, 'Too many attempts. Please try later.');
      const text = sec.cleanText(body.text, 1000);
      if (!text) return srv.sendError(res, 400, 'Please write your request.');
      const data = await proxyChangeRequest('send', text);
      if (!data) return srv.sendError(res, 503, 'Request service is unavailable right now.');
      await srv.audit(cur.user.id, 'admin_change_request', {}, ip);
      return srv.sendJson(res, 200, { ok: true });
    }

    if (action === 'set-role') {
      const targetId = sec.cleanText(body.userId, 64);
      const role = body.role;
      if (!targetId || !['user', 'admin'].includes(role)) {
        return srv.sendError(res, 400, 'Invalid user or role.');
      }
      if (targetId === cur.user.id && role !== 'admin') {
        return srv.sendError(res, 400, 'You cannot remove your own admin access.');
      }
      const { data: updated, error } = await svc.from('profiles')
        .update({ role }).eq('id', targetId).select('id');
      if (error) return srv.sendError(res, 500, 'Something went wrong. Please try again.');
      if (!updated || !updated.length) return srv.sendError(res, 404, 'User not found.');
      await srv.audit(cur.user.id, 'admin_set_role', { targetId, role }, ip);
      return srv.sendJson(res, 200, { ok: true });
    }

    return srv.sendError(res, 400, 'Unknown action.');
  } catch (err) {
    console.error('admin api error', err.message);
    return srv.sendError(res, 500, 'Something went wrong. Please try again.');
  }
};
