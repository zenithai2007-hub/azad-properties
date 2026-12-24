/* Account page wiring. External file (no inline scripts) so the CSP can
   forbid inline JavaScript entirely. */
(function () {
  'use strict';
  if (!window.AzadAuth) return;
  function has(id) { return !!document.getElementById(id); }

  function showMfaForm() {
    var lf = document.getElementById('login-form');
    var mf = document.getElementById('mfa-form');
    if (lf) lf.style.display = 'none';
    if (mf) mf.style.display = 'block';
    var code = document.getElementById('li-code');
    if (code) code.focus();
  }

  if (has('login-form')) {
    AzadAuth.wireForm('login-form', 'login-msg', {
      path: '/api/auth',
      body: function (fd) { return { action: 'login', email: fd.get('email'), password: fd.get('password') }; }
    }, function (data) {
      if (data && data.mfaRequired) { showMfaForm(); return; }
      window.location.href = 'properties.html';
    });
    if (new URLSearchParams(location.search).get('mfa')) showMfaForm();
    if (new URLSearchParams(location.search).get('verified')) {
      AzadAuth.showMsg(document.getElementById('login-msg'), 'Email verified. Please log in.', true);
    }
  }

  if (has('mfa-form')) {
    AzadAuth.wireForm('mfa-form', 'mfa-msg', {
      path: '/api/auth',
      body: function (fd) { return { action: 'mfa-verify', code: fd.get('code') }; }
    }, function () { window.location.href = 'properties.html'; });
  }

  // Google login button: shown only when the server says the owner has
  // enabled the Google provider (GOOGLE_LOGIN_ENABLED=true).
  if (has('google-login')) {
    AzadAuth.api('/api/auth?action=providers').then(function (d) {
      if (d && d.google) document.getElementById('google-login').style.display = 'block';
    }).catch(function () {});
  }

  if (has('callback-msg')) {
    var chash = new URLSearchParams(location.hash.replace(/^#/, ''));
    var cAccess = chash.get('access_token') || '';
    var cRefresh = chash.get('refresh_token') || '';
    var cExpires = chash.get('expires_in') || '';
    history.replaceState(null, '', location.pathname); // tokens out of history
    if (!cAccess || !cRefresh) {
      AzadAuth.showMsg(document.getElementById('callback-msg'),
        'Google login failed. Please go back and try again.', false);
    } else {
      AzadAuth.api('/api/auth', { action: 'google-session',
        accessToken: cAccess, refreshToken: cRefresh, expiresIn: cExpires })
        .then(function (d) {
          if (d && d.ok && d.mfaRequired) { window.location.href = 'login.html?mfa=1'; return; }
          if (d && d.ok) { window.location.href = 'properties.html'; return; }
          AzadAuth.showMsg(document.getElementById('callback-msg'),
            (d && d.error) || 'Google login failed. Please go back and try again.', false);
        })
        .catch(function () {
          AzadAuth.showMsg(document.getElementById('callback-msg'),
            'Google login failed. Please go back and try again.', false);
        });
    }
  }

  if (has('signup-form')) {
    AzadAuth.wireForm('signup-form', 'signup-msg', {
      path: '/api/auth',
      body: function (fd) { return { action: 'signup', name: fd.get('name'), email: fd.get('email'), password: fd.get('password') }; }
    }, function () {
      document.getElementById('signup-form').style.display = 'none';
      AzadAuth.showMsg(document.getElementById('signup-msg'),
        'Account created. Please open your email, tap the verification link, then log in to continue.', true);
    });
  }

  if (has('forgot-form')) {
    AzadAuth.wireForm('forgot-form', 'forgot-msg', {
      path: '/api/auth',
      body: function (fd) { return { action: 'forgot', email: fd.get('email') }; }
    });
  }

  if (has('reset-form')) {
    var hash = new URLSearchParams(location.hash.replace(/^#/, ''));
    var token = hash.get('access_token') || '';
    history.replaceState(null, '', location.pathname); // keep token out of history
    AzadAuth.wireForm('reset-form', 'reset-msg', {
      path: '/api/auth',
      body: function (fd) { return { action: 'reset', accessToken: token, password: fd.get('password') }; }
    }, function () { setTimeout(function () { window.location.href = 'login.html'; }, 1200); });
  }

  if (has('dash-content')) {
    function li(text) { var el = document.createElement('li'); el.textContent = text; return el; }
    AzadAuth.api('/api/auth?action=me').then(function (data) {
      if (!data.user) { window.location.href = 'login.html'; return; }
      document.getElementById('dash-hello').textContent =
        'Hello, ' + (data.user.name || data.user.email);
      document.getElementById('pf-name').value = data.user.name || '';
      document.getElementById('dash-content').style.display = 'block';
      AzadAuth.api('/api/account?action=saved').then(function (d) {
        var ul = document.getElementById('dash-saved');
        (d.saved || []).forEach(function (s) { ul.appendChild(li(s.listing_ref)); });
        if (!d.saved || !d.saved.length) ul.appendChild(li('No saved properties yet.'));
      });
      AzadAuth.api('/api/account?action=enquiries').then(function (d) {
        var ul = document.getElementById('dash-enquiries');
        (d.enquiries || []).forEach(function (e) {
          ul.appendChild(li(new Date(e.created_at).toLocaleDateString() + ' — ' + e.message));
        });
        if (!d.enquiries || !d.enquiries.length) ul.appendChild(li('No enquiries yet.'));
      });
    });
    AzadAuth.wireForm('profile-form', 'profile-msg', {
      path: '/api/account',
      body: function (fd) { return { action: 'update-profile', name: fd.get('name') }; }
    });
    AzadAuth.wireForm('password-form', 'password-msg', {
      path: '/api/auth',
      body: function (fd) { return { action: 'change-password', currentPassword: fd.get('currentPassword'), password: fd.get('password') }; }
    });
    AzadAuth.wireForm('delete-form', 'delete-msg', {
      path: '/api/auth',
      body: function (fd) { return { action: 'delete-account', currentPassword: fd.get('currentPassword'), confirm: fd.get('confirm') }; }
    }, function () { window.location.href = 'index.html'; });
    // Two-factor authentication (TOTP) settings
    var mfaFactorId = '';
    function mfaRefresh() {
      AzadAuth.api('/api/auth', { action: 'mfa-status' }).then(function (d) {
        var status = document.getElementById('mfa-status');
        var form = document.getElementById('mfa-toggle-form');
        var btn = document.getElementById('mfa-toggle-btn');
        if (!d || !d.ok) { status.textContent = 'Could not check two-factor status.'; return; }
        status.textContent = d.enabled
          ? 'Two-factor authentication is ON. A 6-digit code is asked at login.'
          : 'Two-factor authentication is OFF. Turn it on for extra account security.';
        btn.textContent = d.enabled ? 'Turn off two-factor' : 'Turn on two-factor';
        form.style.display = 'block';
        form.dataset.enabled = d.enabled ? '1' : '';
      }).catch(function () {});
    }
    if (has('mfa-box')) {
      mfaRefresh();
      document.getElementById('mfa-toggle-form').addEventListener('submit', function (ev) {
        ev.preventDefault();
        var form = ev.target;
        var msg = document.getElementById('mfa-msg');
        var password = document.getElementById('mfa-password').value;
        var action = form.dataset.enabled ? 'mfa-unenroll' : 'mfa-enroll';
        AzadAuth.api('/api/auth', { action: action, currentPassword: password })
          .then(function (d) {
            if (!d || !d.ok) {
              AzadAuth.showMsg(msg, (d && d.error) || 'Something went wrong.', false);
              return;
            }
            document.getElementById('mfa-password').value = '';
            if (action === 'mfa-unenroll') {
              AzadAuth.showMsg(msg, d.message || 'Done.', true);
              mfaRefresh();
              return;
            }
            mfaFactorId = d.factorId || '';
            var qr = d.qrCode || '';
            if (qr && qr.indexOf('data:') !== 0) {
              qr = 'data:image/svg+xml;utf-8,' + encodeURIComponent(qr);
            }
            document.getElementById('mfa-qr').src = qr;
            document.getElementById('mfa-secret').textContent = d.secret || '';
            document.getElementById('mfa-setup').style.display = 'block';
            form.style.display = 'none';
          }).catch(function () {
            AzadAuth.showMsg(msg, 'Network error. Please try again.', false);
          });
      });
      AzadAuth.wireForm('mfa-verify-form', 'mfa-verify-msg', {
        path: '/api/auth',
        body: function (fd) {
          return { action: 'mfa-verify', code: fd.get('code'), factorId: mfaFactorId };
        }
      }, function () {
        document.getElementById('mfa-setup').style.display = 'none';
        mfaRefresh();
      });
    }
    document.getElementById('logout-btn').addEventListener('click', function () {
      AzadAuth.api('/api/auth', { action: 'logout' }).then(function () {
        window.location.href = 'index.html';
      });
    });
  }
})();
