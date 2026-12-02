/* ─────────────────────────────────────────
   CHRISTMAS THEME — purely decorative
   Falling ❄ snowflakes, twinkling lights under
   the header and a soft frost glow. Everything
   sits in pointer-events:none layers, so no page
   behaviour changes.

   • Runs automatically Dec 1 → Jan 5 (local time)
   • Visitors with "reduce motion" get a static
     look (lights + frost, no falling snow)
   • To remove: delete this file and the one
     <script src="js/christmas.js"> line per page
   • Force it on/off for testing:
       ?xmas=1  /  ?xmas=0  (remembered in the tab)
───────────────────────────────────────── */
(function () {
  'use strict';

  /* ── on/off ── */
  var force = null;
  try {
    var m = /[?&]xmas=([01])/.exec(location.search);
    if (m) sessionStorage.setItem('rod-xmas', m[1]);
    force = sessionStorage.getItem('rod-xmas');
  } catch (e) { /* ignore */ }
  var now = new Date(), mo = now.getMonth(), day = now.getDate();
  var inSeason = mo === 11 || (mo === 0 && day <= 5);
  if (force === '0' || (force !== '1' && !inSeason)) return;

  var reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ── styles ── */
  var css = document.createElement('style');
  css.textContent =
    '#xmas-snow{position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:9990}' +
    '#xmas-frost{position:fixed;inset:0;pointer-events:none;z-index:9980;' +
      'background:radial-gradient(ellipse at 0 0,rgba(220,235,255,.14),transparent 38%),' +
      'radial-gradient(ellipse at 100% 0,rgba(220,235,255,.14),transparent 38%),' +
      'linear-gradient(to top,rgba(235,244,255,.12),transparent 90px)}' +
    '#xmas-lights{position:absolute;left:0;right:0;top:100%;height:28px;pointer-events:none;overflow:hidden}' +
    '#xmas-lights svg{position:absolute;left:0;top:0;width:100%;height:28px}' +
    '.xmas-bulb{position:absolute;width:8px;height:11px;margin-left:-4px;border-radius:50% 50% 50% 50%/60% 60% 40% 40%;' +
      (reduce ? '' : 'animation:xmas-tw 2s infinite ease-in-out;') + '}' +
    '@keyframes xmas-tw{0%,100%{opacity:1;filter:brightness(1.3)}50%{opacity:.35;filter:brightness(.8)}}' +
    '@media print{#xmas-snow,#xmas-frost,#xmas-lights{display:none!important}}';
  document.head.appendChild(css);

  /* ── frost glow ── */
  var frost = document.createElement('div');
  frost.id = 'xmas-frost';
  frost.setAttribute('aria-hidden', 'true');
  document.body.appendChild(frost);

  /* ── lights (attached to the sticky header so they follow its real height) ── */
  var header = document.querySelector('.site-header');
  var lights;
  function buildLights() {
    if (!header) return;
    if (!lights) {
      lights = document.createElement('div');
      lights.id = 'xmas-lights';
      lights.setAttribute('aria-hidden', 'true');
      header.insertBefore(lights, header.firstChild);
    }
    var w = header.clientWidth || innerWidth;
    var cols = ['#ff4d5a', '#ffd24d', '#5ad17a', '#5aa8ff'];
    var n = Math.max(6, Math.ceil(w / 38));
    var html = '<svg viewBox="0 0 ' + w + ' 28" preserveAspectRatio="none"><path d="M0 3 Q ' +
      (w / 2) + ' 19 ' + w + ' 3" fill="none" stroke="#2b2438" stroke-width="2"/></svg>';
    for (var i = 0; i <= n; i++) {
      var u = i / n, y = 3 + (1 - Math.pow(2 * u - 1, 2)) * 8, c = cols[i % 4];
      html += '<i class="xmas-bulb" style="left:' + (u * 100) + '%;top:' + y + 'px;background:' + c +
        ';box-shadow:0 0 10px ' + c + ';animation-delay:' + (i % 4) * 0.5 + 's"></i>';
    }
    lights.innerHTML = html;
  }
  buildLights();

  /* ── snow ── */
  var canvas, ctx, W, H, dpr, flakes = [], raf, t = 0, N = 55;
  function rnd(a, b) { return a + Math.random() * (b - a); }
  function make(initial) {
    var d = Math.random();
    return { x: rnd(0, W), y: initial ? rnd(0, H) : -20, d: d,
      s: 7 + 8 * d, v: 0.4 + 0.7 * d, ph: rnd(0, 6.28), sw: rnd(0.3, 1.1),
      rot: rnd(0, 6.28), rv: rnd(-0.02, 0.02) };
  }
  function size() {
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    W = innerWidth; H = innerHeight;
    canvas.width = W * dpr; canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  function frame() {
    t++;
    ctx.clearRect(0, 0, W, H);
    var wind = Math.sin(t / 300) * 0.25;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = '#eaf3ff';
    ctx.shadowColor = 'rgba(180,210,255,.8)'; ctx.shadowBlur = 6;
    for (var i = 0; i < flakes.length; i++) {
      var f = flakes[i];
      f.y += f.v;
      f.x += Math.sin(t / 60 + f.ph) * f.sw * 0.4 + wind * (0.4 + f.d);
      f.rot += f.rv;
      if (f.y > H + 20 || f.x > W + 30 || f.x < -30) { flakes[i] = make(false); continue; }
      ctx.save();
      ctx.translate(f.x, f.y); ctx.rotate(f.rot);
      ctx.globalAlpha = 0.35 + 0.55 * f.d;
      ctx.font = f.s + 'px system-ui,sans-serif';
      ctx.fillText('\u2744', 0, 0);
      ctx.restore();
    }
    raf = requestAnimationFrame(frame);
  }
  if (!reduce) {
    canvas = document.createElement('canvas');
    canvas.id = 'xmas-snow';
    canvas.setAttribute('aria-hidden', 'true');
    document.body.appendChild(canvas);
    ctx = canvas.getContext('2d');
    size();
    for (var i = 0; i < N; i++) flakes.push(make(true));
    frame();
    document.addEventListener('visibilitychange', function () {
      cancelAnimationFrame(raf);
      if (!document.hidden) frame();
    });
  }

  var rt;
  window.addEventListener('resize', function () {
    clearTimeout(rt);
    rt = setTimeout(function () { if (canvas) size(); buildLights(); }, 120);
  });
})();
