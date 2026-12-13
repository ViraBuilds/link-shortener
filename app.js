/* link-shortener — landing page demo (100% in-browser, no server involved).
   All data lives in localStorage under DEMO_STORE_KEY and is clearly labelled
   demo data in the UI. Demo links use the fake demo.local domain and never
   redirect anywhere. */
(function () {
  'use strict';

  var DEMO_STORE_KEY = 'link-shortener.demoLinks.v1';
  var THEME_KEY = 'link-shortener.theme';
  var DEMO_ORIGIN = 'demo.local';

  var els = {};
  var ids = ['demo-form', 'demo-dest', 'demo-slug', 'demo-submit', 'demo-search', 'demo-count',
    'demo-list', 'demo-empty', 'demo-stat-links', 'demo-stat-clicks', 'demo-reset', 'toast',
    'modal-root', 'theme-toggle'];
  for (var i = 0; i < ids.length; i++) {
    els[ids[i]] = document.getElementById(ids[i]);
  }

  var links = [];

  var SLUG_RE = /^[A-Za-z0-9_-]{3,50}$/;

  var ICONS = {
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="12" height="12" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>',
    qr: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="7" height="7" rx="1"></rect><rect x="14" y="3" width="7" height="7" rx="1"></rect><rect x="3" y="14" width="7" height="7" rx="1"></rect><path d="M14 14h3v3h-3z"></path><path d="M14 21v-3h3"></path><path d="M21 14h-3"></path><path d="M21 18v3h-3"></path></svg>',
    edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.83 2.83 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5Z"></path></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18"></path><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"></path><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path></svg>',
    click: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 9l5 12 1.8-5.2L21 14Z"></path><path d="M9 9 5.5 5.5M9 9h5.5M9 9v5.5"></path></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"></path></svg>',
    moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"></path></svg>',
    sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"></path></svg>'
  };

  /* ── tiny helpers ───────────────────────────────────────────────────────── */

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) { node.className = className; }
    if (text !== undefined && text !== null) { node.textContent = text; }
    return node;
  }

  function iconButton(name, label, handler) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-btn';
    btn.setAttribute('aria-label', label);
    btn.title = label;
    btn.innerHTML = ICONS[name]; // developer-controlled constant markup only
    btn.addEventListener('click', handler);
    return btn;
  }

  function isoDaysAgo(days) {
    return new Date(Date.now() - days * 86400000).toISOString();
  }

  function formatDate(iso) {
    if (!iso) { return 'never'; }
    var d = new Date(iso);
    if (isNaN(d.getTime())) { return 'unknown'; }
    return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }

  var toastTimer = null;
  function toast(message, kind) {
    els.toast.textContent = message;
    els.toast.className = 'toast show' + (kind === 'error' ? ' error' : '');
    if (toastTimer) { clearTimeout(toastTimer); }
    toastTimer = setTimeout(function () { els.toast.className = 'toast'; }, 2800);
  }

  function validDestination(u) {
    if (!u || u.length > 2048) { return false; }
    try {
      var parsed = new URL(u);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch (e) { return false; }
  }

  function randomSlug(length) {
    var n = length || 7;
    var alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
    var bytes = new Uint8Array(n);
    crypto.getRandomValues(bytes);
    var out = '';
    for (var i = 0; i < n; i++) { out += alphabet[bytes[i] % alphabet.length]; }
    return out;
  }

  function demoUrlFor(slug) {
    return 'https://' + DEMO_ORIGIN + '/' + slug;
  }

  /* ── mock store (clearly labelled demo data) ───────────────────────────── */

  function seedData() {
    return [
      {
        slug: 'docs',
        url: 'https://developer.mozilla.org/en-US/docs/Web',
        createdAt: isoDaysAgo(6), updatedAt: null,
        clicks: 23, lastClick: isoDaysAgo(0.1)
      },
      {
        slug: 'repo',
        url: 'https://github.com/ViraBuilds/link-shortener',
        createdAt: isoDaysAgo(4), updatedAt: null,
        clicks: 9, lastClick: isoDaysAgo(1)
      },
      {
        slug: 'cf-pricing',
        url: 'https://developers.cloudflare.com/workers/platform/pricing/',
        createdAt: isoDaysAgo(2), updatedAt: null,
        clicks: 41, lastClick: isoDaysAgo(0.3)
      }
    ];
  }

  function loadDemoData() {
    try {
      var raw = localStorage.getItem(DEMO_STORE_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed.length === 'number') {
          return parsed;
        }
      }
    } catch (e) { /* fall through to seed */ }
    var seeded = seedData();
    saveDemoData(seeded);
    return seeded;
  }

  function saveDemoData(data) {
    try { localStorage.setItem(DEMO_STORE_KEY, JSON.stringify(data)); } catch (e) { /* private mode */ }
  }

  /* ── rendering ──────────────────────────────────────────────────────────── */

  function updateStats() {
    var total = 0;
    for (var i = 0; i < links.length; i++) { total += links[i].clicks || 0; }
    els['demo-stat-links'].textContent = String(links.length);
    els['demo-stat-clicks'].textContent = String(total);
  }

  function render() {
    var query = els['demo-search'].value.trim().toLowerCase();
    var visible = links.filter(function (link) {
      if (!query) { return true; }
      return (link.slug || '').toLowerCase().indexOf(query) !== -1 ||
        (link.url || '').toLowerCase().indexOf(query) !== -1;
    });
    els['demo-count'].textContent = String(links.length);
    els['demo-empty'].hidden = visible.length !== 0;
    els['demo-empty'].textContent = links.length
      ? 'No demo links match your search.'
      : 'No demo links yet. Create one above.';
    els['demo-list'].textContent = '';
    visible.forEach(function (link) { els['demo-list'].appendChild(buildRow(link)); });
    updateStats();
  }

  function buildRow(link) {
    var row = el('article', 'link-row');
    row.setAttribute('data-slug', link.slug);

    var main = el('div', 'link-main');

    var short = el('span', 'short-url', '/' + link.slug);
    short.title = 'Demo link — does not redirect. In the deployed version this is a real URL.';
    main.appendChild(short);

    var dest = document.createElement('a');
    dest.className = 'dest-url';
    dest.href = link.url;
    dest.textContent = link.url;
    dest.target = '_blank';
    dest.rel = 'noopener noreferrer';
    dest.title = link.url;
    main.appendChild(dest);

    var meta = el('div', 'link-meta');
    var clicksChip = el('span', 'chip', (link.clicks || 0) + ' simulated clicks');
    clicksChip.title = 'Demo only: this counter is a local simulation, nothing is tracked anywhere.';
    meta.appendChild(clicksChip);
    meta.appendChild(el('span', 'chip subtle', 'created ' + formatDate(link.createdAt)));
    if (link.lastClick) {
      meta.appendChild(el('span', 'chip subtle', 'last click ' + formatDate(link.lastClick)));
    }
    main.appendChild(meta);
    row.appendChild(main);

    var actions = el('div', 'link-actions');
    actions.appendChild(iconButton('copy', 'Copy demo URL for /' + link.slug, function () {
      copyText(demoUrlFor(link.slug));
    }));
    actions.appendChild(iconButton('qr', 'Show demo QR code for /' + link.slug, function () {
      openQrModal(link);
    }));
    actions.appendChild(iconButton('click', 'Simulate a click on /' + link.slug + ' (demo only)', function () {
      simulateClick(link);
    }));
    actions.appendChild(iconButton('edit', 'Edit demo destination of /' + link.slug, function () {
      openEditModal(link);
    }));
    actions.appendChild(iconButton('trash', 'Delete demo link /' + link.slug, function () {
      openDeleteModal(link);
    }));
    row.appendChild(actions);
    return row;
  }

  /* ── demo actions ──────────────────────────────────────────────────────── */

  function persist() {
    saveDemoData(links);
  }

  function simulateClick(link) {
    link.clicks = (link.clicks || 0) + 1;
    link.lastClick = new Date().toISOString();
    persist();
    render();
    toast('Simulated click counted (demo — nothing left your browser).');
  }

  els['demo-form'].addEventListener('submit', function (event) {
    event.preventDefault();
    var url = els['demo-dest'].value.trim();
    var slug = els['demo-slug'].value.trim();
    if (!validDestination(url)) {
      toast('Enter a valid http:// or https:// destination URL.', 'error');
      return;
    }
    if (slug && !SLUG_RE.test(slug)) {
      toast('Custom back-half must be 3-50 characters: a-z, A-Z, 0-9, "-" and "_".', 'error');
      return;
    }
    if (slug) {
      var taken = links.some(function (l) { return l.slug === slug; });
      if (taken) {
        toast('That demo back-half is already taken.', 'error');
        return;
      }
    } else {
      do {
        slug = randomSlug();
      } while (links.some(function (l) { return l.slug === slug; }));
    }
    var now = new Date().toISOString();
    var record = { slug: slug, url: url, createdAt: now, updatedAt: now, clicks: 0, lastClick: null };
    links.unshift(record);
    persist();
    els['demo-dest'].value = '';
    els['demo-slug'].value = '';
    render();
    toast('Demo link created: ' + demoUrlFor(slug) + ' (does not redirect).');
  });

  els['demo-reset'].addEventListener('click', function () {
    links = seedData();
    persist();
    render();
    toast('Demo data reset to the sample links.');
  });

  els['demo-search'].addEventListener('input', render);

  /* ── modals ─────────────────────────────────────────────────────────────── */

  function escListener(e) {
    if (e.key === 'Escape') { closeModal(); }
  }

  function closeModal() {
    var overlay = document.getElementById('active-modal-overlay');
    if (overlay) { overlay.remove(); }
    document.removeEventListener('keydown', escListener);
  }

  function openModal(title, ariaLabel, build) {
    closeModal();
    var overlay = el('div', 'modal-overlay');
    overlay.id = 'active-modal-overlay';
    var dialog = el('div', 'modal');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', ariaLabel || 'Dialog');

    var head = el('div', 'modal-head');
    head.appendChild(el('h3', '', title));
    var closeBtn = el('button', 'icon-btn');
    closeBtn.type = 'button';
    closeBtn.setAttribute('aria-label', 'Close dialog');
    closeBtn.innerHTML = ICONS.close;
    closeBtn.addEventListener('click', closeModal);
    head.appendChild(closeBtn);
    dialog.appendChild(head);

    var body = el('div', 'modal-body');
    dialog.appendChild(body);
    var foot = el('div', 'modal-foot');
    dialog.appendChild(foot);

    overlay.addEventListener('click', function (event) {
      if (event.target === overlay) { closeModal(); }
    });
    document.addEventListener('keydown', escListener);
    overlay.appendChild(dialog);
    els['modal-root'].appendChild(overlay);
    build(body, foot);
    var focusTarget = dialog.querySelector('input, textarea, .btn');
    if (focusTarget) { focusTarget.focus(); }
  }

  function openQrModal(link) {
    var url = demoUrlFor(link.slug);
    openModal('Demo QR code for /' + link.slug, 'Demo QR code for ' + link.slug, function (body) {
      var wrap = el('div', 'qr-wrap');
      var canvas = document.createElement('canvas');
      wrap.appendChild(canvas);
      var caption = el('p', 'hint', url);
      wrap.appendChild(caption);
      body.appendChild(wrap);
      if (window.QRCode && typeof window.QRCode.toCanvas === 'function') {
        window.QRCode.toCanvas(canvas, url, { width: 224, margin: 2 }, function (err) {
          if (err) { wrap.textContent = 'QR generation failed. Demo URL: ' + url; }
        });
      } else {
        wrap.textContent = 'The QR library could not load (offline?). Demo URL: ' + url;
      }
      body.appendChild(el('p', 'hint', 'Illustrative only: this QR encodes a fake demo.local URL that does not resolve.'));
    });
  }

  function openEditModal(link) {
    openModal('Edit demo /' + link.slug, 'Edit demo destination of ' + link.slug, function (body, foot) {
      var label = el('label', '', 'New destination URL');
      label.setAttribute('for', 'edit-input');
      var input = document.createElement('input');
      input.id = 'edit-input';
      input.type = 'url';
      input.value = link.url;
      input.autocomplete = 'off';
      input.spellcheck = false;
      var err = el('p', 'error');
      err.hidden = true;
      body.appendChild(label);
      body.appendChild(input);
      body.appendChild(err);

      var cancel = el('button', 'btn ghost', 'Cancel');
      cancel.type = 'button';
      cancel.addEventListener('click', closeModal);

      var save = el('button', 'btn primary', 'Save changes');
      save.type = 'button';
      save.addEventListener('click', function () {
        var url = input.value.trim();
        if (!validDestination(url)) {
          err.textContent = 'Enter a valid http:// or https:// URL.';
          err.hidden = false;
          return;
        }
        link.url = url;
        link.updatedAt = new Date().toISOString();
        persist();
        render();
        closeModal();
        toast('Demo destination updated for /' + link.slug + '.');
      });
      foot.appendChild(cancel);
      foot.appendChild(save);
    });
  }

  function openDeleteModal(link) {
    openModal('Delete demo /' + link.slug + '?', 'Delete demo link ' + link.slug, function (body, foot) {
      body.appendChild(el('p', '', 'Removes the demo link from this browser only. Sample data can be restored with "Reset demo data".'));
      var cancel = el('button', 'btn ghost', 'Cancel');
      cancel.type = 'button';
      cancel.addEventListener('click', closeModal);

      var del = el('button', 'btn danger', 'Delete demo link');
      del.type = 'button';
      del.addEventListener('click', function () {
        links = links.filter(function (l) { return l.slug !== link.slug; });
        persist();
        render();
        closeModal();
        toast('Demo link /' + link.slug + ' deleted.');
      });
      foot.appendChild(cancel);
      foot.appendChild(del);
    });
  }

  /* ── clipboard ──────────────────────────────────────────────────────────── */

  function legacyCopy(text) {
    var ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-1000px';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    toast(ok
      ? 'Demo URL copied — remember: demo links do not redirect.'
      : 'Copy failed. Select the link and copy manually.', ok ? 'ok' : 'error');
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        toast('Demo URL copied — remember: demo links do not redirect.');
      }, function () {
        legacyCopy(text);
      });
    } else {
      legacyCopy(text);
    }
  }

  /* ── theme ──────────────────────────────────────────────────────────────── */

  function applyThemeIcon() {
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    els['theme-toggle'].innerHTML = dark ? ICONS.sun : ICONS.moon;
    els['theme-toggle'].setAttribute('aria-pressed', String(dark));
    els['theme-toggle'].setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
  }

  els['theme-toggle'].addEventListener('click', function () {
    var dark = document.documentElement.getAttribute('data-theme') === 'dark';
    var next = dark ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    try { localStorage.setItem(THEME_KEY, next); } catch (e) {}
    applyThemeIcon();
  });

  /* ── boot ───────────────────────────────────────────────────────────────── */

  links = loadDemoData();
  applyThemeIcon();
  render();
})();
