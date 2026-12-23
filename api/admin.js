// /api/admin — admin-only. Server checks the role from the database on
// every request; hiding buttons in the UI is never the protection.
// Admins must also have MFA (TOTP) enrolled in Supabase Auth — enforced
// here by requiring an aal2 session once MFA_ENFORCE_ADMIN=true.
'use strict';
const sec = require('./_lib/security');
const srv = require('./_lib/server');

module.exports = async (req, res) => {
  if (!srv.authEnabled()) return srv.sendError(res, 503, 'Accounts are not available yet.');
  const ip = srv.clientIp(req);

  try {
    if (req.method === 'POST' && !srv.requireSameOrigin(req, res)) return;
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
    if (process.env.MFA_ENFORCE_ADMIN === 'true' && srv.sessionAal(req) !== 'aal2') {
      await srv.audit(cur.user.id, 'admin_mfa_required', {}, ip);
      return srv.sendError(res, 403, 'Admin two-factor verification is required.');
    }

    const body = req.method === 'POST' ? await srv.readJsonBody(req) : {};
    const action = req.method === 'GET'
      ? new URL(req.url, 'http://x').searchParams.get('action')
      : body.action;
    const svc = srv.serviceClient();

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

    if (action === 'set-role') {
      const targetId = sec.cleanText(body.userId, 64);
      const role = body.role;
      if (!targetId || !['user', 'admin'].includes(role)) {
        return srv.sendError(res, 400, 'Invalid user or role.');
      }
      if (targetId === cur.user.id && role !== 'admin') {
        return srv.sendError(res, 400, 'You cannot remove your own admin access.');
      }
      const { error } = await svc.from('profiles')
        .update({ role }).eq('id', targetId);
      if (error) return srv.sendError(res, 500, 'Something went wrong. Please try again.');
      await srv.audit(cur.user.id, 'admin_set_role', { targetId, role }, ip);
      return srv.sendJson(res, 200, { ok: true });
    }

    return srv.sendError(res, 400, 'Unknown action.');
  } catch (err) {
    console.error('admin api error', err.message);
    return srv.sendError(res, 500, 'Something went wrong. Please try again.');
  }
};
