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

        /*__QR_LIB_START__*/
  /* ── Self-contained QR code generator ────────────────────────────────────
     Byte mode, versions 1-10, ECC level M (falls back to L for long URLs).
     No external scripts and no CDN: the dashboard works fully offline.
     Algorithm follows ISO/IEC 18004, with reference to Project Nayuki's
     MIT-licensed QR Code generator library and Kazuhiko Arase's MIT-licensed
     qrcode-generator. "QR Code" is a registered trademark of
     DENSO WAVE INCORPORATED. */
  var QRDraw = (function () {
    'use strict';

    var VERSION_MAX = 10;
    var ECL = { L: 0, M: 1 };

    /* ECC codewords per block, rows L and M, versions 1..10. */
    var ECC_PER_BLOCK = [
      [7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
      [10, 16, 26, 18, 24, 16, 18, 22, 22, 26]
    ];
    /* Number of Reed-Solomon blocks, rows L and M, versions 1..10. */
    var NUM_BLOCKS = [
      [1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
      [1, 1, 1, 2, 2, 4, 4, 4, 5, 5]
    ];
    /* Alignment pattern centres (ascending, incl. 6), versions 2..10. */
    var ALIGN_POS = [
      [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
      [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]
    ];

    /* ── Reed-Solomon over GF(256), primitive polynomial 0x11D ───────────── */
    var EXP = new Array(256);
    var LOG = new Array(256);
    (function () {
      var x = 1;
      for (var i = 0; i < 255; i++) {
        EXP[i] = x;
        LOG[x] = i;
        x <<= 1;
        if (x & 0x100) { x ^= 0x11D; }
      }
    }());

    function gmul(a, b) {
      return (a === 0 || b === 0) ? 0 : EXP[(LOG[a] + LOG[b]) % 255];
    }

    /* Generator-polynomial coefficients for a given number of ECC symbols. */
    function rsGenPoly(degree) {
      var g = [1];
      for (var i = 0; i < degree; i++) {
        var next = [];
        for (var z = 0; z <= g.length; z++) { next.push(0); }
        for (var j = 0; j < g.length; j++) {
          next[j] ^= g[j];                        /* multiply by x        */
          next[j + 1] ^= gmul(g[j], EXP[i]);      /* multiply by a^i      */
        }
        g = next;
      }
      return g;
    }

    /* RS remainder (the ECC codewords) for one block of data bytes. */
    function rsRemainder(data, degree) {
      var gen = rsGenPoly(degree);
      var res = [];
      for (var i = 0; i < degree; i++) { res.push(0); }
      for (var d = 0; d < data.length; d++) {
        var factor = data[d] ^ res.shift();
        res.push(0);
        for (var j = 0; j < degree; j++) { res[j] ^= gmul(gen[j + 1], factor); }
      }
      return res;
    }

    /* ── Version capacities (computed from structure, no giant tables) ───── */
    function numRawDataModules(ver) {
      var result = (16 * ver + 128) * ver + 64;
      if (ver >= 2) {
        var numAlign = Math.floor(ver / 7) + 2;
        result -= (25 * numAlign - 10) * numAlign - 55;
        if (ver >= 7) { result -= 36; }
      }
      return result;
    }

    function numDataCodewords(ver, ecl) {
      return Math.floor(numRawDataModules(ver) / 8) -
        ECC_PER_BLOCK[ecl][ver - 1] * NUM_BLOCKS[ecl][ver - 1];
    }

    function utf8Bytes(str) {
      var escaped = encodeURIComponent(str).replace(/%[0-9A-Fa-f]{2}/g, function (h) {
        return String.fromCharCode(parseInt(h.substring(1), 16));
      });
      var out = [];
      for (var i = 0; i < escaped.length; i++) { out.push(escaped.charCodeAt(i) & 0xFF); }
      return out;
    }

    function bit(val, pos) {
      return ((val >>> pos) & 1) !== 0;
    }

    /* ── Encode: text → module matrix (or null when too large) ───────────── */
    function encode(text) {
      if (typeof text !== 'string') { text = String(text == null ? '' : text); }
      var bytes = utf8Bytes(text);
      var levels = [ECL.M, ECL.L];
      var chosen = null;
      for (var li = 0; li < levels.length && !chosen; li++) {
        for (var v = 1; v <= VERSION_MAX; v++) {
          var overhead = 4 + (v <= 9 ? 8 : 16); /* mode indicator + count */
          if (overhead + bytes.length * 8 <= numDataCodewords(v, levels[li]) * 8) {
            chosen = { version: v, ecl: levels[li] };
            break;
          }
        }
      }
      if (!chosen) { return null; }

      /* Data bit stream: mode, count, payload, terminator, pads. */
      var bits = [];
      function appendBits(val, len) {
        for (var i = len - 1; i >= 0; i--) { bits.push(bit(val, i) ? 1 : 0); }
      }
      appendBits(0x4, 4); /* byte mode */
      appendBits(bytes.length, chosen.version <= 9 ? 8 : 16);
      for (var b = 0; b < bytes.length; b++) { appendBits(bytes[b], 8); }
      var dataCw = numDataCodewords(chosen.version, chosen.ecl);
      appendBits(0, Math.min(4, dataCw * 8 - bits.length)); /* terminator */
      while (bits.length % 8 !== 0) { bits.push(0); }
      var padByte = 0xEC;
      while (bits.length < dataCw * 8) {
        appendBits(padByte, 8);
        padByte = padByte === 0xEC ? 0x11 : 0xEC;
      }

      /* Split into blocks, add RS error correction, interleave. */
      var numBlocks = NUM_BLOCKS[chosen.ecl][chosen.version - 1];
      var eccLen = ECC_PER_BLOCK[chosen.ecl][chosen.version - 1];
      var rawCw = Math.floor(numRawDataModules(chosen.version) / 8);
      var shortBlocks = numBlocks - (rawCw % numBlocks);
      var blockLen = Math.floor(rawCw / numBlocks);
      var pos = 0;
      var blocks = [];
      for (var bi = 0; bi < numBlocks; bi++) {
        var dataLen = blockLen - eccLen + (bi < shortBlocks ? 0 : 1);
        var data = [];
        for (var d2 = 0; d2 < dataLen; d2++) {
          var val = 0;
          for (var k = 0; k < 8; k++) { val = (val << 1) | bits[pos++]; }
          data.push(val);
        }
        blocks.push({ data: data, ecc: rsRemainder(data, eccLen) });
      }
      var codewords = [];
      var maxData = blockLen - eccLen + 1;
      for (var i2 = 0; i2 < maxData; i2++) {
        for (var b2 = 0; b2 < numBlocks; b2++) {
          if (i2 < blocks[b2].data.length) { codewords.push(blocks[b2].data[i2]); }
        }
      }
      for (var e3 = 0; e3 < eccLen; e3++) { /* ECC is interleaved column-wise too */
        for (var b4 = 0; b4 < numBlocks; b4++) { codewords.push(blocks[b4].ecc[e3]); }
      }

      /* ── Module matrix ─────────────────────────────────────────────────── */
      var size = chosen.version * 4 + 17;
      var modules = [];
      var isFunc = [];
      for (var r = 0; r < size; r++) { modules.push([]); isFunc.push([]); }
      function setFn(x, y, dark) { modules[y][x] = dark; isFunc[y][x] = true; }

      var i3;
      for (i3 = 0; i3 < size; i3++) { /* timing patterns */
        setFn(6, i3, i3 % 2 === 0);
        setFn(i3, 6, i3 % 2 === 0);
      }
      function drawFinder(cx, cy) {
        for (var dy = -4; dy <= 4; dy++) {
          for (var dx = -4; dx <= 4; dx++) {
            var dist = Math.max(Math.abs(dx), Math.abs(dy));
            var x = cx + dx;
            var y = cy + dy;
            if (x >= 0 && x < size && y >= 0 && y < size) {
              setFn(x, y, dist !== 2 && dist !== 4);
            }
          }
        }
      }
      drawFinder(3, 3);
      drawFinder(size - 4, 3);
      drawFinder(3, size - 4);
      function drawAlign(cx, cy) {
        for (var dy = -2; dy <= 2; dy++) {
          for (var dx = -2; dx <= 2; dx++) {
            setFn(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
          }
        }
      }
      if (chosen.version >= 2) {
        var centers = ALIGN_POS[chosen.version - 2];
        var last = centers.length - 1;
        for (var ai = 0; ai <= last; ai++) {
          for (var aj = 0; aj <= last; aj++) {
            if (!((ai === 0 && aj === 0) || (ai === 0 && aj === last) || (ai === last && aj === 0))) {
              drawAlign(centers[ai], centers[aj]);
            }
          }
        }
      }

      /* Format information (BCH(15,5)); format bits: L=01, M=00. */
      function drawFormatBits(mask) {
        var data = ((chosen.ecl === ECL.L ? 1 : 0) << 3) | mask;
        var rem = data;
        for (var i = 0; i < 10; i++) { rem = (rem << 1) ^ ((rem >>> 9) * 0x537); }
        var bits15 = ((data << 10) | rem) ^ 0x5412;
        var i4;
        for (i4 = 0; i4 <= 5; i4++) { setFn(8, i4, bit(bits15, i4)); }
        setFn(8, 7, bit(bits15, 6));
        setFn(8, 8, bit(bits15, 7));
        setFn(7, 8, bit(bits15, 8));
        for (i4 = 9; i4 < 15; i4++) { setFn(14 - i4, 8, bit(bits15, i4)); }
        for (i4 = 0; i4 < 8; i4++) { setFn(size - 1 - i4, 8, bit(bits15, i4)); }
        for (i4 = 8; i4 < 15; i4++) { setFn(8, size - 15 + i4, bit(bits15, i4)); }
        setFn(8, size - 8, true); /* the always-dark module */
      }
      drawFormatBits(0); /* reserve format cells before data placement */

      /* Version information (versions 7+). */
      if (chosen.version >= 7) {
        var remV = chosen.version;
        for (var vi = 0; vi < 12; vi++) { remV = (remV << 1) ^ ((remV >>> 11) * 0x1F25); }
        var bits18 = (chosen.version << 12) | remV;
        for (var vi2 = 0; vi2 < 18; vi2++) {
          var vb = bit(bits18, vi2);
          var a = size - 11 + vi2 % 3;
          var bc = Math.floor(vi2 / 3);
          setFn(a, bc, vb);
          setFn(bc, a, vb);
        }
      }

      /* Codeword bits into non-function modules (zigzag, bottom-right up). */
      var totalBits = codewords.length * 8;
      var bitIdx = 0;
      for (var right = size - 1; right >= 1; right -= 2) {
        if (right === 6) { right = 5; }
        for (var vert = 0; vert < size; vert++) {
          for (var jj = 0; jj < 2; jj++) {
            var x = right - jj;
            var upward = ((right + 1) & 2) === 0;
            var y = upward ? size - 1 - vert : vert;
            if (!isFunc[y][x]) {
              modules[y][x] = bitIdx < totalBits
                ? bit(codewords[bitIdx >>> 3], 7 - (bitIdx & 7))
                : false; /* remainder bits stay light */
              if (bitIdx < totalBits) { bitIdx += 1; }
            }
          }
        }
      }

      /* ── Mask selection: try all 8, keep the lowest penalty ────────────── */
      function applyMask(mask) {
        for (var y = 0; y < size; y++) {
          for (var x = 0; x < size; x++) {
            if (!isFunc[y][x]) {
              var dark;
              if (mask === 0) { dark = (x + y) % 2 === 0; }
              else if (mask === 1) { dark = y % 2 === 0; }
              else if (mask === 2) { dark = x % 3 === 0; }
              else if (mask === 3) { dark = (x + y) % 3 === 0; }
              else if (mask === 4) { dark = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; }
              else if (mask === 5) { dark = (x * y) % 2 + (x * y) % 3 === 0; }
              else if (mask === 6) { dark = ((x * y) % 2 + (x * y) % 3) % 2 === 0; }
              else { dark = ((x + y) % 2 + (x * y) % 3) % 2 === 0; }
              modules[y][x] = modules[y][x] !== dark;
            }
          }
        }
      }

      /* Spec rule N3: finder-like 1:1:3:1:1 patterns with light margins. */
      function n3Line(getCell) {
        var score = 0;
        var runColor = false;
        var runLen = 0;
        var history = [0, 0, 0, 0, 0, 0, 0];
        function addHistory(len) {
          if (history[0] === 0) { len += size; }
          history.pop();
          history.unshift(len);
        }
        function countPatterns() {
          var n = history[1];
          var core = n > 0 && history[2] === n && history[3] === n * 3 &&
            history[4] === n && history[5] === n;
          return (core && history[0] >= n * 4 && history[6] >= n ? 1 : 0) +
            (core && history[6] >= n * 4 && history[0] >= n ? 1 : 0);
        }
        for (var idx = 0; idx < size; idx++) {
          var cell = getCell(idx);
          if (cell === runColor) {
            runLen += 1;
          } else {
            addHistory(runLen);
            if (!runColor) { score += countPatterns() * 40; }
            runColor = cell;
            runLen = 1;
          }
        }
        if (runColor) { addHistory(runLen); runLen = 0; }
        runLen += size;
        addHistory(runLen);
        score += countPatterns() * 40;
        return score;
      }

      function penaltyScore() {
        var result = 0;
        var x, y;
        for (y = 0; y < size; y++) { /* N1: long same-color runs per row */
          var rc = modules[y][0];
          var rl = 1;
          for (x = 1; x < size; x++) {
            if (modules[y][x] === rc) {
              rl += 1;
              if (rl === 5) { result += 3; } else if (rl > 5) { result += 1; }
            } else { rc = modules[y][x]; rl = 1; }
          }
        }
        for (x = 0; x < size; x++) { /* N1: long same-color runs per column */
          var cc = modules[0][x];
          var cl = 1;
          for (y = 1; y < size; y++) {
            if (modules[y][x] === cc) {
              cl += 1;
              if (cl === 5) { result += 3; } else if (cl > 5) { result += 1; }
            } else { cc = modules[y][x]; cl = 1; }
          }
        }
        for (y = 0; y < size; y++) { /* N3 per row */
          result += n3Line(function (idx) { return modules[y][idx]; });
        }
        for (x = 0; x < size; x++) { /* N3 per column */
          result += n3Line(function (idx) { return modules[idx][x]; });
        }
        for (y = 0; y < size - 1; y++) { /* N2: 2x2 same-color blocks */
          for (x = 0; x < size - 1; x++) {
            var c = modules[y][x];
            if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) {
              result += 3;
            }
          }
        }
        var dark = 0; /* N4: balance of dark/light */
        for (y = 0; y < size; y++) {
          for (x = 0; x < size; x++) { if (modules[y][x]) { dark += 1; } }
        }
        var total = size * size;
        var k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
        result += k * 10;
        return result;
      }

      function snapshot() {
        var copy = [];
        for (var y = 0; y < size; y++) { copy.push(modules[y].slice()); }
        return copy;
      }

      var bestMask = 0;
      var bestPenalty = Infinity;
      var bestMatrix = null;
      for (var m = 0; m < 8; m++) {
        applyMask(m);
        drawFormatBits(m);
        var p = penaltyScore();
        if (p < bestPenalty) {
          bestPenalty = p;
          bestMask = m;
          bestMatrix = snapshot();
        }
        applyMask(m); /* XOR twice restores the unmasked data */
      }

      return { size: size, modules: bestMatrix, version: chosen.version, mask: bestMask };
    }

    /* ── Render a matrix onto a <canvas> (white background, black modules) ── */
    function drawCanvas(canvas, text, opts) {
      if (!canvas || typeof canvas.getContext !== 'function') { return false; }
      var qr = encode(text);
      if (!qr) { return false; }
      var settings = opts || {};
      var scale = settings.scale || 8;
      var quiet = settings.quiet === undefined ? 4 : settings.quiet;
      var count = qr.size + quiet * 2;
      canvas.width = count * scale;
      canvas.height = count * scale;
      var ctx = canvas.getContext('2d');
      if (!ctx) { return false; }
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = '#000000';
      for (var y = 0; y < qr.size; y++) {
        for (var x = 0; x < qr.size; x++) {
          if (qr.modules[y][x]) {
            ctx.fillRect((quiet + x) * scale, (quiet + y) * scale, scale, scale);
          }
        }
      }
      canvas.setAttribute('role', 'img');
      canvas.setAttribute('aria-label', 'QR code encoding ' + text);
      return true;
    }

    return {
      encode: encode,
      drawCanvas: drawCanvas,
      _internal: {
        numRawDataModules: numRawDataModules,
        numDataCodewords: numDataCodewords,
        ECC_PER_BLOCK: ECC_PER_BLOCK,
        NUM_BLOCKS: NUM_BLOCKS,
        ALIGN_POS: ALIGN_POS,
        utf8Bytes: utf8Bytes
      }
    };
  }());
  /*__QR_LIB_END__*/

  function openQrModal(link) {
    var url = demoUrlFor(link.slug);
    openModal('Demo QR code for /' + link.slug, 'Demo QR code for ' + link.slug, function (body) {
      var wrap = el('div', 'qr-wrap');
      var canvas = document.createElement('canvas');
      wrap.appendChild(canvas);
      var caption = el('p', 'hint', url);
      wrap.appendChild(caption);
      body.appendChild(wrap);
      if (!QRDraw.drawCanvas(canvas, url)) {
        wrap.textContent = 'This URL is too long to encode as a QR code. Demo URL: ' + url;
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
