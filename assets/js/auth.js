// Client helper for account pages. Talks only to our own /api routes;
// session cookies are HttpOnly, so no token is ever handled here except
// the one-time recovery token Supabase puts in the reset link URL.
(function () {
  'use strict';
  function csrfToken() {
    var m = document.cookie.match(/(?:^|;\s*)azad_csrf=([^;]*)/);
    return m ? decodeURIComponent(m[1]) : '';
  }
  function api(path, body) {
    return fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: body
        ? { 'Content-Type': 'application/json', 'x-csrf-token': csrfToken() }
        : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
    }).then(function (r) {
      return r.json().catch(function () { return { ok: false, error: 'Network error.' }; })
        .then(function (data) { data._status = r.status; return data; });
    });
  }
  function showMsg(el, text, ok) {
    if (!el) return;
    el.textContent = text; // textContent: never inject HTML
    el.style.display = 'block';
    el.style.color = ok ? '#137333' : '#b3261e';
  }
  function wireForm(formId, msgId, build, onOk) {
    var form = document.getElementById(formId);
    if (!form) return;
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var btn = form.querySelector('button[type=submit]');
      var msg = document.getElementById(msgId);
      btn.disabled = true;
      var old = btn.textContent;
      btn.textContent = 'Please wait…';
      api(build.path, build.body(new FormData(form))).then(function (data) {
        btn.disabled = false;
        btn.textContent = old;
        if (data.ok) {
          showMsg(msg, data.message || 'Done.', true);
          if (onOk) onOk(data);
        } else {
          showMsg(msg, data.error || 'Something went wrong.', false);
        }
      }).catch(function () {
        btn.disabled = false;
        btn.textContent = old;
        showMsg(msg, 'Network error. Please try again.', false);
      });
    });
  }
  window.AzadAuth = { api: api, wireForm: wireForm, showMsg: showMsg };
})();
