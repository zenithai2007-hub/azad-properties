/* Account page wiring. External file (no inline scripts) so the CSP can
   forbid inline JavaScript entirely. */
(function () {
  'use strict';
  if (!window.AzadAuth) return;
  function has(id) { return !!document.getElementById(id); }

  if (has('login-form')) {
    AzadAuth.wireForm('login-form', 'login-msg', {
      path: '/api/auth',
      body: function (fd) { return { action: 'login', email: fd.get('email'), password: fd.get('password') }; }
    }, function () { window.location.href = 'dashboard.html'; });
    if (new URLSearchParams(location.search).get('verified')) {
      AzadAuth.showMsg(document.getElementById('login-msg'), 'Email verified. Please log in.', true);
    }
  }

  if (has('signup-form')) {
    AzadAuth.wireForm('signup-form', 'signup-msg', {
      path: '/api/auth',
      body: function (fd) { return { action: 'signup', name: fd.get('name'), email: fd.get('email'), password: fd.get('password') }; }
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
    document.getElementById('logout-btn').addEventListener('click', function () {
      AzadAuth.api('/api/auth', { action: 'logout' }).then(function () {
        window.location.href = 'index.html';
      });
    });
  }
})();
