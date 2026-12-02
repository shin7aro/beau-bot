/* ─────────────────────────────────────────
   CHRISTMAS EFFECTS — falling ❄ snowflakes,
   twinkling lights under the header, frost glow,
   plus the snowy guild banner on the homepage.

   Purely decorative and tied to the site theme:
   they run only while <html data-theme="xmas">,
   and start/stop live when the theme is switched
   (no reload needed). All layers are
   pointer-events:none, so no page behaviour
   changes. Visitors with "reduce motion" get a
   static look (lights + frost, no falling snow).
───────────────────────────────────────── */
(function () {
  'use strict';
  var root = document.documentElement;
  var reduce = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  var css, frost, lights, canvas, ctx, W, H, dpr, flakes = [], raf = 0, t = 0, active = false, rt;
  var N = 55;
  var BANNER_XMAS = 'assets/guild-banner-xmas.jpg';
  var banner, bannerOrig, bannerAlt;

  var STYLE =
    '#xmas-snow{position:fixed;inset:0;width:100%;height:100%;pointer-events:none;z-index:9990}' +
    '#xmas-frost{position:fixed;inset:0;pointer-events:none;z-index:9980;' +
      'background:radial-gradient(ellipse at 0 0,rgba(255,255,255,.12),transparent 38%),' +
      'radial-gradient(ellipse at 100% 0,rgba(255,255,255,.12),transparent 38%),' +
      'linear-gradient(to top,rgba(255,255,255,.1),transparent 90px)}' +
    '#xmas-lights{position:absolute;left:0;right:0;top:100%;height:28px;pointer-events:none;overflow:hidden}' +
    '#xmas-lights svg{position:absolute;left:0;top:0;width:100%;height:28px}' +
    '.xmas-bulb{position:absolute;width:8px;height:11px;margin-left:-4px;border-radius:50% 50% 50% 50%/60% 60% 40% 40%;' +
      (reduce ? '' : 'animation:xmas-tw 2s infinite ease-in-out;') + '}' +
    '@keyframes xmas-tw{0%,100%{opacity:1;filter:brightness(1.25)}50%{opacity:.4;filter:brightness(.8)}}' +
    '@media print{#xmas-snow,#xmas-frost,#xmas-lights{display:none!important}}';

  function rnd(a, b) { return a + Math.random() * (b - a); }
  function make(initial) {
    var d = Math.random();
    return { x: rnd(0, W), y: initial ? rnd(0, H) : -20, d: d, s: 7 + 8 * d, v: 0.4 + 0.7 * d,
      ph: rnd(0, 6.28), sw: rnd(0.3, 1.1), rot: rnd(0, 6.28), rv: rnd(-0.02, 0.02) };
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
    ctx.fillStyle = '#eaf3ff'; ctx.shadowColor = 'rgba(180,210,255,.8)'; ctx.shadowBlur = 6;
    for (var i = 0; i < flakes.length; i++) {
      var f = flakes[i];
      f.y += f.v; f.x += Math.sin(t / 60 + f.ph) * f.sw * 0.4 + wind * (0.4 + f.d); f.rot += f.rv;
      if (f.y > H + 20 || f.x > W + 30 || f.x < -30) { flakes[i] = make(false); continue; }
      ctx.save(); ctx.translate(f.x, f.y); ctx.rotate(f.rot);
      ctx.globalAlpha = 0.35 + 0.55 * f.d; ctx.font = f.s + 'px system-ui,sans-serif';
      ctx.fillText('\u2744', 0, 0); ctx.restore();
    }
    raf = requestAnimationFrame(frame);
  }

  function buildLights() {
    var header = document.querySelector('.site-header');
    if (!header) return;
    if (!lights) {
      lights = document.createElement('div');
      lights.id = 'xmas-lights';
      lights.setAttribute('aria-hidden', 'true');
      header.insertBefore(lights, header.firstChild);
    }
    var w = header.clientWidth || innerWidth, cols = ['#ff4d5a', '#ffd24d', '#5ad17a', '#5aa8ff'];
    var n = Math.max(6, Math.ceil(w / 38));
    var h = '<svg viewBox="0 0 ' + w + ' 28" preserveAspectRatio="none"><path d="M0 3 Q ' + (w / 2) +
      ' 19 ' + w + ' 3" fill="none" stroke="#8aa0c0" stroke-width="2"/></svg>';
    for (var i = 0; i <= n; i++) {
      var u = i / n, y = 3 + (1 - Math.pow(2 * u - 1, 2)) * 8, c = cols[i % 4];
      h += '<i class="xmas-bulb" style="left:' + (u * 100) + '%;top:' + y + 'px;background:' + c +
        ';box-shadow:0 0 10px ' + c + ';animation-delay:' + (i % 4) * 0.5 + 's"></i>';
    }
    lights.innerHTML = h;
  }

  function swapBanner(on) {
    var img = document.querySelector('.hp-banner');   // homepage guild banner
    if (!img) return;
    if (on) {
      banner = img; bannerOrig = img.getAttribute('src'); bannerAlt = img.getAttribute('alt');
      img.setAttribute('src', BANNER_XMAS);
      img.setAttribute('alt', 'Rise of Dahalo guild banner \u2014 a golden sun crest on a black shield, framed in snow and ice');
    } else if (banner) {
      banner.setAttribute('src', bannerOrig); banner.setAttribute('alt', bannerAlt); banner = null;
    }
  }

  function start() {
    if (active || !document.body) return;
    active = true;
    swapBanner(true);
    css = document.createElement('style'); css.textContent = STYLE; document.head.appendChild(css);
    frost = document.createElement('div'); frost.id = 'xmas-frost'; frost.setAttribute('aria-hidden', 'true');
    document.body.appendChild(frost);
    buildLights();
    if (!reduce) {
      canvas = document.createElement('canvas'); canvas.id = 'xmas-snow'; canvas.setAttribute('aria-hidden', 'true');
      document.body.appendChild(canvas); ctx = canvas.getContext('2d'); size();
      flakes = []; for (var i = 0; i < N; i++) flakes.push(make(true));
      frame();
    }
  }
  function stop() {
    if (!active) return;
    active = false;
    swapBanner(false);
    cancelAnimationFrame(raf);
    [css, frost, lights, canvas].forEach(function (el) { if (el && el.parentNode) el.parentNode.removeChild(el); });
    css = frost = lights = canvas = ctx = null;
  }
  function sync() { (root.getAttribute('data-theme') === 'xmas') ? start() : stop(); }

  function init() {
    sync();
    new MutationObserver(sync).observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    window.addEventListener('resize', function () {
      clearTimeout(rt);
      rt = setTimeout(function () { if (!active) return; if (canvas) size(); buildLights(); }, 120);
    });
    document.addEventListener('visibilitychange', function () {
      if (!active || reduce) return;
      cancelAnimationFrame(raf);
      if (!document.hidden) frame();
    });
  }
  if (document.body) init(); else document.addEventListener('DOMContentLoaded', init);
})();
