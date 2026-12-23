// /api/account — own profile, saved properties, own enquiries, public
// enquiry submission (rate limited + validated on the server).
// Every query is scoped to the signed-in user's id AND protected by RLS,
// so changing an ID in the request cannot reach another user's data.
'use strict';
const sec = require('./_lib/security');
const srv = require('./_lib/server');

module.exports = async (req, res) => {
  if (!srv.authEnabled()) return srv.sendError(res, 503, 'Accounts are not available yet.');
  const ip = srv.clientIp(req);

  try {
    if (req.method === 'POST' && !srv.requireSameOrigin(req, res)) return;
    const body = req.method === 'POST' ? await srv.readJsonBody(req) : {};
    const action = req.method === 'GET'
      ? new URL(req.url, 'http://x').searchParams.get('action')
      : body.action;

    // Public enquiry form (visitor allowed, heavily rate limited).
    if (action === 'submit-enquiry') {
      const limit = await srv.checkRateLimit(`enquiry:ip:${ip}`, 5, 60 * 60 * 1000);
      if (!limit.allowed) return srv.sendError(res, 429, 'Too many attempts. Please try later.');
      const name = sec.cleanText(body.name, 120);
      const email = sec.normalizeEmail(body.email);
      const message = sec.cleanText(body.message, 4000);
      const listingRef = body.listingRef ? sec.cleanText(body.listingRef, 64) : null;
      if (listingRef && !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(listingRef)) {
        return srv.sendError(res, 400, 'Invalid property reference.');
      }
      if (!name || !sec.isValidEmail(email) || !message) {
        return srv.sendError(res, 400, 'Please complete name, a valid email and your message.');
      }
      const cur = await srv.currentUser(req);
      const { error } = await srv.serviceClient().from('enquiries').insert({
        user_id: cur ? cur.user.id : null,
        name, email, message, listing_ref: listingRef,
      });
      if (error) return srv.sendError(res, 500, 'Something went wrong. Please try again.');
      return srv.sendJson(res, 200, { ok: true, message: 'Thank you. Our team will reply soon.' });
    }

    // Everything below needs a verified, signed-in user.
    const cur = await srv.currentUser(req);
    if (!cur) return srv.sendError(res, 401, 'Please log in first.');
    if (!cur.user.emailVerified) {
      return srv.sendError(res, 403, 'Please verify your email first.');
    }
    const svc = srv.serviceClient();
    const uid = cur.user.id;

    if (req.method === 'GET' && action === 'profile') {
      return srv.sendJson(res, 200, { ok: true, user: cur.user });
    }

    if (req.method === 'GET' && action === 'saved') {
      const { data } = await svc.from('saved_properties')
        .select('listing_ref,created_at').eq('user_id', uid)
        .order('created_at', { ascending: false });
      return srv.sendJson(res, 200, { ok: true, saved: data || [] });
    }

    if (req.method === 'GET' && action === 'enquiries') {
      const { data } = await svc.from('enquiries')
        .select('id,message,listing_ref,created_at').eq('user_id', uid)
        .order('created_at', { ascending: false }).limit(50);
      return srv.sendJson(res, 200, { ok: true, enquiries: data || [] });
    }

    if (req.method !== 'POST') return srv.sendError(res, 405, 'Method not allowed.');
    if (!srv.requireCsrf(req, res)) return;

    if (action === 'update-profile') {
      const name = sec.cleanText(body.name, 120);
      if (!name) return srv.sendError(res, 400, 'Please enter your name.');
      // Role is deliberately never read from the request.
      const { error } = await svc.from('profiles').update({ name }).eq('id', uid);
      if (error) return srv.sendError(res, 500, 'Something went wrong. Please try again.');
      return srv.sendJson(res, 200, { ok: true });
    }

    if (action === 'save-property' || action === 'unsave-property') {
      const ref = sec.cleanText(body.listingRef, 64);
      if (!ref || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(ref)) {
        return srv.sendError(res, 400, 'Missing property reference.');
      }
      if (action === 'save-property') {
        const { error } = await svc.from('saved_properties')
          .upsert({ user_id: uid, listing_ref: ref });
        if (error) return srv.sendError(res, 500, 'Something went wrong. Please try again.');
      } else {
        await svc.from('saved_properties').delete()
          .eq('user_id', uid).eq('listing_ref', ref);
      }
      return srv.sendJson(res, 200, { ok: true });
    }

    return srv.sendError(res, 400, 'Unknown action.');
  } catch (err) {
    console.error('account api error', err.message);
    return srv.sendError(res, 500, 'Something went wrong. Please try again.');
  }
};
