/* ─────────────────────────────────────────
   PROFILE page — "Field Dossier"
   Reads ?id=<discordUserId> from the URL
   (falls back to the logged-in viewer's own
   id if missing — e.g. the "My Profile" link)
   and renders one member's:
     - role in the guild (GM/Right Hand/
       Officer/Dahalo) + when they joined,
       via GET /api/profile
     - their main role (Tank/Support/DPS/
       Healer/Battlemount), derived server-side
       from what they've actually played most
       across every closed event they attended
     - PVP/PVE/Gank attendance, counted
       from closed events they signed up for
       and did NOT no-show
     - total loot earned + where that ranks
       against the rest of the guild
     - their closed campaigns, newest first
     - charts drawn from that same data: a
       26-week activity calendar, events by
       weekday and by month, content split,
       a role radar and weapon mastery bars
       (all inline SVG/HTML, hover for exact
       values — no chart library)

   Members-only, same boundary as events/loot
   (auth.requireMember) — the roster page's
   list of names is public, but the stats
   behind each name aren't.
───────────────────────────────────────── */

const TIER_LABELS = { gm: 'Guild Master', right_hand: 'Right Hand', officer: 'Officer', member: 'Dahalo' };
const TIER_TEXT_CLASS = { gm: 'tier-gold', right_hand: 'tier-silver', officer: 'tier-bronze', member: 'tier-member' };
const TIER_BANNER_CLASS = { gm: 'banner-gold', right_hand: 'banner-silver', officer: 'banner-bronze', member: 'banner-member' };

const EVENT_TYPE_EMOJI = { PVP: '⚔️', PVE: '🐉', Gank: '🗡️' };

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function formatSilver(n) {
  return Math.round(n || 0).toLocaleString('en-US');
}

function formatMonthYear(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString('en-US', { month: 'short', year: 'numeric' });
}

function formatShortDate(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

// Weapon mastery rows (one bucket — PVP or PVE — at a time). Clicking a
// row pins the weapon → events card below; state for that card lives here.
const PROFILE_WEAPON_BUCKETS = { PVP: [], PVE: [] };
let weaponEventsEl = null;
let weaponEventsAnchor = null;
let weaponEventsPinned = false;
let weaponEventsHideTimer = null;
let weaponEventsSuppressFocus = false;
let weaponEventsGlobalWired = false;

/* ---------- weapon → events hover card ----------
   Each chip carries the closed events that weapon was played in (added
   to the profile API's topWeapons entries). Hovering/focusing a chip
   shows a fixed-position card so it never moves the page layout;
   clicking a chip pins it for touch/keyboard use. Each row is a plain
   link to the events page's existing #e/<id> deep link. */
function closeWeaponEvents({ force = false } = {}) {
  clearTimeout(weaponEventsHideTimer);
  if (weaponEventsPinned && !force) return;
  const anchor = weaponEventsAnchor;
  const restoreFocus = weaponEventsEl && weaponEventsEl.contains(document.activeElement);
  weaponEventsPinned = false;
  if (anchor) anchor.setAttribute('aria-expanded', 'false');
  weaponEventsAnchor = null;
  if (restoreFocus && anchor) {
    // Focus returns to the chip, but that focus handler would immediately
    // reopen the card — suppress it for this one synchronous focus move.
    weaponEventsSuppressFocus = true;
    anchor.focus({ preventScroll: true });
    weaponEventsSuppressFocus = false;
  }
  if (weaponEventsEl) {
    weaponEventsEl.classList.remove('is-open', 'is-pinned');
    weaponEventsEl.innerHTML = '';
  }
}

function scheduleWeaponEventsClose() {
  clearTimeout(weaponEventsHideTimer);
  if (weaponEventsPinned) return;
  weaponEventsHideTimer = setTimeout(() => closeWeaponEvents(), 140);
}

function positionWeaponEvents() {
  if (!weaponEventsEl || !weaponEventsAnchor) return;
  const rect = weaponEventsAnchor.getBoundingClientRect();
  const card = weaponEventsEl;
  card.style.visibility = 'hidden';
  card.style.left = '0px';
  card.style.top = '0px';
  const w = card.offsetWidth;
  const h = card.offsetHeight;
  const gap = 8;
  const margin = 12;
  let left = rect.left + rect.width / 2 - w / 2;
  left = Math.min(Math.max(margin, left), window.innerWidth - w - margin);
  let top = rect.bottom + gap;
  if (top + h > window.innerHeight - margin) top = rect.top - h - gap;
  if (top < margin) top = Math.max(margin, window.innerHeight - h - margin);
  card.style.left = `${left}px`;
  card.style.top = `${top}px`;
  card.style.visibility = '';
}

function weaponEventsPopoverHtml(weapon) {
  const events = Array.isArray(weapon.events) ? weapon.events : [];
  const count = weapon.count != null ? weapon.count : events.length;
  const rows = events.map(ev => `
    <a class="profile-weapon-event" href="events.html#e/${encodeURIComponent(ev.id)}">
      <span class="profile-weapon-event-date">${formatShortDate(ev.createdAt)}</span>
      <span class="profile-weapon-event-title">${EVENT_TYPE_EMOJI[ev.type] || '📌'} ${escapeHtml(ev.title)}</span>
    </a>`).join('');
  return `
    <div class="profile-weapon-events-head">
      <span class="profile-weapon-events-title">${escapeHtml(weapon.name)}</span>
      <span class="profile-weapon-events-count">${count} play${count === 1 ? '' : 's'}</span>
    </div>
    ${events.length
      ? `<div class="profile-weapon-events-list">${rows}</div>`
      : `<p class="profile-weapon-events-empty">No event history available.</p>`}
    ${events.length ? `<div class="profile-weapon-events-hint">Click an event to open it</div>` : ''}`;
}

function ensureWeaponEventsEl() {
  wireWeaponEventsGlobal();
  if (weaponEventsEl) return weaponEventsEl;
  const card = document.createElement('div');
  card.className = 'profile-weapon-events';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-label', 'Events for this weapon');
  card.addEventListener('mouseenter', () => clearTimeout(weaponEventsHideTimer));
  card.addEventListener('mouseleave', () => { if (!weaponEventsPinned) scheduleWeaponEventsClose(); });
  card.addEventListener('focusin', () => clearTimeout(weaponEventsHideTimer));
  card.addEventListener('focusout', () => {
    if (weaponEventsPinned) return;
    setTimeout(() => {
      if (!weaponEventsEl) return;
      if (weaponEventsEl.contains(document.activeElement) || document.activeElement === weaponEventsAnchor) return;
      scheduleWeaponEventsClose();
    }, 0);
  });
  document.body.appendChild(card);
  weaponEventsEl = card;
  return card;
}

function wireWeaponEventsGlobal() {
  if (weaponEventsGlobalWired) return;
  weaponEventsGlobalWired = true;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeWeaponEvents({ force: true });
  });
  document.addEventListener('click', (e) => {
    if (!weaponEventsPinned) return;
    if (e.target.closest('.pf-weapon')) return;
    if (weaponEventsEl && weaponEventsEl.contains(e.target)) return;
    closeWeaponEvents({ force: true });
  });
  window.addEventListener('scroll', () => {
    if (weaponEventsEl && weaponEventsEl.classList.contains('is-open')) positionWeaponEvents();
  }, { passive: true });
  window.addEventListener('resize', () => {
    if (weaponEventsEl && weaponEventsEl.classList.contains('is-open')) positionWeaponEvents();
  });
}

function showWeaponEvents(chip, { pinned = false } = {}) {
  const weapon = (PROFILE_WEAPON_BUCKETS[chip.dataset.bucket] || [])[Number(chip.dataset.index)];
  if (!weapon) return;

  clearTimeout(weaponEventsHideTimer);
  if (weaponEventsAnchor && weaponEventsAnchor !== chip) {
    weaponEventsAnchor.setAttribute('aria-expanded', 'false');
  }
  weaponEventsPinned = pinned;
  weaponEventsAnchor = chip;
  chip.setAttribute('aria-expanded', 'true');

  const card = ensureWeaponEventsEl();
  card.innerHTML = weaponEventsPopoverHtml(weapon);
  card.classList.toggle('is-pinned', pinned);
  card.classList.add('is-open');
  // The card stays a direct child of <body>: the frosted panels use
  // backdrop-filter, which would turn a fixed-position card inside them
  // into one positioned (and clipped) relative to the panel instead.
  positionWeaponEvents();
}

// Weapon rows are full-width, so the card opens on click (pinned) rather
// than on hover — hovering down the list would otherwise keep covering
// the rows below. Keyboard: Enter/Space opens it and moves focus into
// the event links; Escape closes it and returns focus to the row.
function wireWeaponChips() {
  document.querySelectorAll('.pf-weapon').forEach(chip => {
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      hideTip();
      if (weaponEventsAnchor === chip && weaponEventsPinned) { closeWeaponEvents({ force: true }); return; }
      showWeaponEvents(chip, { pinned: true });
      if (e.detail === 0 && weaponEventsEl) {
        const first = weaponEventsEl.querySelector('a');
        if (first) first.focus({ preventScroll: true });
      }
    });
  });
}

async function api(path, opts) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    ...opts,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Request failed (${res.status})`);
  }
  return res.status === 204 ? null : res.json();
}

function showError(message) {
  const loading = document.getElementById('profile-loading-view');
  if (loading) loading.style.display = 'none';
  document.getElementById('profile-view').style.display = 'none';
  document.getElementById('profile-error-view').style.display = '';
  document.getElementById('profile-error').textContent = message;
}


/* ═════════════════════════════════════════
   STATS + CHARTS
   Everything below is computed client-side
   from the one /api/profile response; colors
   are theme tokens (var(--…)) so all three
   site themes restyle the charts for free.
═════════════════════════════════════════ */

const ROLE_ORDER = ['Tank', 'Support', 'DPS', 'Healer', 'Battlemount'];
const ROLE_COLOR = { Tank: 'var(--tank)', Support: 'var(--support)', DPS: 'var(--dps)', Healer: 'var(--healer)', Battlemount: 'var(--gank)' };
const TYPE_ORDER = ['PVP', 'PVE', 'Gank'];
const TYPE_COLOR = { PVP: 'var(--dps)', PVE: 'var(--healer)', Gank: 'var(--gank)' };
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const WEEKDAYS_LONG = ['Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays', 'Sundays'];
// Service level: a light, made-up progression — one level per this many
// closed events attended (level 1 at zero events).
const EVENTS_PER_LEVEL = 3;
const HEATMAP_WEEKS = 26;
const CAMPAIGNS_PREVIEW = 8;

// When the event actually happened: its scheduled start when the event
// has one, else when it was posted.
function eventTime(c) { return c.startsAt || c.createdAt || 0; }

function pad2(n) { return String(n).padStart(2, '0'); }
function dayKey(d) { return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; }
function mondayIndex(d) { return (d.getDay() + 6) % 7; }
function startOfWeek(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - mondayIndex(d));
  return d;
}
function addDays(d, n) { const c = new Date(d); c.setDate(c.getDate() + n); return c; }
function fmtDay(d) { return d.toLocaleDateString('en-US', { weekday: 'short', day: '2-digit', month: 'short' }); }
function fmtMonth(d) { return d.toLocaleDateString('en-US', { month: 'short' }); }
function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }

function formatCompact(n) {
  const v = Math.round(n || 0);
  if (Math.abs(v) >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (Math.abs(v) >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (Math.abs(v) >= 1e4) return `${Math.round(v / 1e3)}K`;
  return v.toLocaleString('en-US');
}

function sumAttendance(a) { return a ? (a.PVP || 0) + (a.PVE || 0) + (a.Gank || 0) : 0; }

/* ---------- derived numbers ---------- */
function computeStreaks(campaigns) {
  const weeks = new Set(campaigns.map(c => dayKey(startOfWeek(eventTime(c)))));
  if (!weeks.size) return { current: 0, best: 0 };
  // Current: counted back from this week — or from last week, so a
  // streak isn't shown as broken just because this week's event hasn't
  // happened yet.
  let cursor = startOfWeek(Date.now());
  if (!weeks.has(dayKey(cursor))) cursor = addDays(cursor, -7);
  let current = 0;
  while (weeks.has(dayKey(cursor))) { current += 1; cursor = addDays(cursor, -7); }
  let best = 0;
  for (const key of weeks) {
    const [y, m, d] = key.split('-').map(Number);
    const start = new Date(y, m - 1, d);
    if (weeks.has(dayKey(addDays(start, -7)))) continue; // not the first week of a run
    let run = 0;
    let w = start;
    while (weeks.has(dayKey(w))) { run += 1; w = addDays(w, 7); }
    best = Math.max(best, run);
  }
  return { current, best };
}

function signatureWeapon(profile) {
  const totals = new Map();
  for (const w of [...(profile.topWeaponsPvp || []), ...(profile.topWeaponsPve || [])]) {
    totals.set(w.name, (totals.get(w.name) || 0) + (w.count || 0));
  }
  let best = null;
  for (const [name, count] of totals) if (!best || count > best.count) best = { name, count };
  return best;
}

/* ---------- shared hover tooltip ----------
   Any element with data-tip (inside the profile) shows it on hover, tap
   or keyboard focus. data-tip is plain text; "\n" starts a new line and
   the first line is the heading. */
let pfTipEl = null;
function ensureTip() {
  if (pfTipEl) return pfTipEl;
  pfTipEl = document.createElement('div');
  pfTipEl.className = 'pf-tip';
  pfTipEl.setAttribute('role', 'tooltip');
  document.body.appendChild(pfTipEl);
  return pfTipEl;
}
function hideTip() { if (pfTipEl) pfTipEl.classList.remove('is-open'); }
function showTip(target, x, y) {
  const tip = ensureTip();
  const lines = String(target.getAttribute('data-tip') || '').split('\n');
  tip.innerHTML = lines.map((l, i) => `<div class="${i === 0 ? 'pf-tip-head' : 'pf-tip-line'}">${escapeHtml(l)}</div>`).join('');
  tip.classList.add('is-open');
  const w = tip.offsetWidth;
  const h = tip.offsetHeight;
  const m = 10;
  let left = x + 14;
  if (left + w > window.innerWidth - m) left = x - w - 14;
  let top = y + 16;
  if (top + h > window.innerHeight - m) top = y - h - 12;
  tip.style.left = `${Math.max(m, left)}px`;
  tip.style.top = `${Math.max(m, top)}px`;
}
function wireTips(root) {
  const fromEvent = (e) => {
    const t = e.target.closest && e.target.closest('[data-tip]');
    if (!t || !root.contains(t)) { hideTip(); return; }
    showTip(t, e.clientX, e.clientY);
  };
  root.addEventListener('pointermove', fromEvent);
  root.addEventListener('pointerdown', fromEvent);
  root.addEventListener('pointerleave', hideTip);
  root.addEventListener('focusin', (e) => {
    const t = e.target.closest && e.target.closest('[data-tip]');
    if (!t) return;
    const r = t.getBoundingClientRect();
    showTip(t, r.left + r.width / 2, r.bottom);
  });
  root.addEventListener('focusout', hideTip);
  window.addEventListener('scroll', hideTip, { passive: true });
}

function panelHead(title, aside = '') {
  return `<div class="pf-panel-head"><h2 class="pf-kicker">${escapeHtml(title)}</h2>${aside}</div>`;
}

/* ---------- hero ---------- */
function renderHero(profile, ctx) {
  const el = document.getElementById('pf-hero');
  const avatarUrl = window.discordAvatarUrl(profile.id, profile.avatar, 128);
  const textClass = TIER_TEXT_CLASS[profile.tier] || 'tier-member';
  const tierLabel = TIER_LABELS[profile.tier] || 'Dahalo';
  const since = formatMonthYear(profile.memberSince);
  const total = ctx.totalEvents;
  const level = Math.floor(total / EVENTS_PER_LEVEL) + 1;
  const into = total % EVENTS_PER_LEVEL;
  const nextAt = level * EVENTS_PER_LEVEL;
  const pct = into / EVENTS_PER_LEVEL;
  const C = 2 * Math.PI * 52;

  const badges = [];
  if (profile.favoriteRole) {
    badges.push(`<span class="pf-badge" style="--c:${ROLE_COLOR[profile.favoriteRole] || 'var(--accent)'}">Main role · ${escapeHtml(profile.favoriteRole)}</span>`);
  }
  if (ctx.signature) badges.push(`<span class="pf-badge pf-badge-plain">Signature · ${escapeHtml(ctx.signature.name)}</span>`);
  if (ctx.streaks.current >= 2) badges.push(`<span class="pf-badge pf-badge-plain">🔥 ${ctx.streaks.current}-week streak</span>`);

  el.className = `pf-panel pf-hero ${TIER_BANNER_CLASS[profile.tier] || 'banner-member'}`;
  el.innerHTML = `
    <div class="pf-avatar" data-tip="Service level ${level}\n${plural(total, 'event')} attended\n${nextAt - total} more to level ${level + 1}">
      <svg viewBox="0 0 112 112" aria-hidden="true">
        <circle class="pf-ring-track" cx="56" cy="56" r="52"/>
        <circle class="pf-ring-fill" cx="56" cy="56" r="52" stroke-dasharray="${(C * pct).toFixed(1)} ${C.toFixed(1)}"/>
      </svg>
      <img src="${avatarUrl}" alt="" loading="lazy">
      <span class="pf-level mono">LV ${level}</span>
    </div>
    <div class="pf-id">
      <div class="pf-kicker"><span class="${textClass}">${escapeHtml(tierLabel)}</span>${since ? ` · since ${escapeHtml(since)}` : ''}</div>
      <h1 class="pf-name">${escapeHtml(profile.username)}</h1>
      ${badges.length ? `<div class="pf-badges">${badges.join('')}</div>` : ''}
      ${!profile.inGuild ? '<div class="profile-flag">No longer in the Discord server</div>' : ''}
      ${profile.inactive ? '<div class="profile-flag">Marked inactive on the roster</div>' : ''}
    </div>
    <div class="pf-level-box">
      <div class="pf-level-line"><span class="pf-kicker">Service level ${level}</span><span class="mono">${total} / ${nextAt} events</span></div>
      <div class="pf-meter" role="progressbar" aria-label="Progress to level ${level + 1}" aria-valuemin="0" aria-valuemax="${EVENTS_PER_LEVEL}" aria-valuenow="${into}"><div style="width:${Math.round(pct * 100)}%"></div></div>
      <span class="pf-muted">${plural(nextAt - total, 'more event')} to level ${level + 1}</span>
    </div>`;
}

/* ---------- stat tiles ---------- */
function renderTiles(profile, ctx) {
  const el = document.getElementById('pf-tiles');
  const wk = sumAttendance(profile.attendanceWeek);
  const mo = sumAttendance(profile.attendanceMonth);
  // Weekly/monthly numbers stay officer/admin-only, same as the old
  // service-record switch.
  const eventsSub = ctx.officer ? `${wk} this week · ${mo} this month` : 'all-time, closed events';
  const splits = profile.lootSplits || 0;
  const loot = profile.totalLootEarned || 0;
  const rankSub = profile.lootRank
    ? `#${profile.lootRank} of ${profile.lootRankOf} in the guild · ${plural(splits, 'split')}`
    : (splits ? plural(splits, 'split') : 'No loot splits yet');
  const avg = splits ? loot / splits : 0;
  const tile = (label, value, sub, tip, accent) => `
    <div class="pf-panel pf-tile"${tip ? ` data-tip="${escapeHtml(tip)}"` : ''}>
      <span class="pf-kicker">${label}</span>
      <span class="pf-tile-value${accent ? ' is-accent' : ''}">${value}</span>
      <span class="pf-muted">${sub}</span>
    </div>`;
  el.innerHTML =
    tile('Events attended', ctx.totalEvents, escapeHtml(eventsSub), `${ctx.totalEvents} closed events\nPVP ${profile.attendance.PVP} · PVE ${profile.attendance.PVE} · Gank ${profile.attendance.Gank}`, true) +
    tile('Current streak', `${ctx.streaks.current} wk`, `Best streak: ${plural(ctx.streaks.best, 'week')}`, 'Streak\nConsecutive weeks with at least one event') +
    tile('Loot earned', formatCompact(loot), escapeHtml(rankSub), `Loot earned\n${formatSilver(loot)} silver`) +
    tile('Avg per split', splits ? formatCompact(avg) : '—', 'silver per split taken', splits ? `Average per split\n${formatSilver(avg)} silver over ${plural(splits, 'split')}` : '');
}

/* ---------- activity calendar ---------- */
function renderActivity(ctx) {
  const el = document.getElementById('pf-activity');
  const byDay = new Map();
  for (const c of ctx.campaigns) {
    const key = dayKey(new Date(eventTime(c)));
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(c);
  }
  const STEP = 22, CELL = 18, X0 = 34, Y0 = 22;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const firstMonday = addDays(startOfWeek(Date.now()), -7 * (HEATMAP_WEEKS - 1));
  let cells = '';
  let months = '';
  let lastLabelCol = -10;
  let lastMonth = null;
  let inWindow = 0;
  let activeDays = 0;
  for (let w = 0; w < HEATMAP_WEEKS; w++) {
    const monday = addDays(firstMonday, w * 7);
    if (monday.getMonth() !== lastMonth) {
      if (w - lastLabelCol >= 3) {
        months += `<text class="pf-axis" x="${X0 + w * STEP}" y="12">${fmtMonth(monday)}</text>`;
        lastLabelCol = w;
      }
      lastMonth = monday.getMonth();
    }
    for (let d = 0; d < 7; d++) {
      const day = addDays(monday, d);
      if (day > today) continue;
      const list = byDay.get(dayKey(day)) || [];
      const n = list.length;
      if (n) { inWindow += n; activeDays += 1; }
      const cls = n >= 2 ? 'pf-cell is-2' : n === 1 ? 'pf-cell is-1' : 'pf-cell';
      const tip = n
        ? `${fmtDay(day)} · ${plural(n, 'event')}\n${list.map(c => `${EVENT_TYPE_EMOJI[c.type] || '📌'} ${c.title}`).join('\n')}`
        : `${fmtDay(day)}\nNo events`;
      cells += `<rect class="${cls}" x="${X0 + w * STEP}" y="${Y0 + d * STEP}" width="${CELL}" height="${CELL}" rx="4" data-tip="${escapeHtml(tip)}"/>`;
    }
  }
  const dayLabels = [[0, 'Mon'], [2, 'Wed'], [4, 'Fri'], [6, 'Sun']]
    .map(([d, l]) => `<text class="pf-axis" x="0" y="${Y0 + d * STEP + 13}">${l}</text>`).join('');
  const W = X0 + HEATMAP_WEEKS * STEP;
  const H = Y0 + 7 * STEP;
  el.innerHTML = `
    ${panelHead(`Activity · last ${HEATMAP_WEEKS} weeks`, `<span class="pf-muted">${plural(inWindow, 'event')} on ${plural(activeDays, 'day')}</span>`)}
    <div class="pf-heat-scroll">
      <svg class="pf-heat" viewBox="0 0 ${W} ${H}" role="img" aria-label="Attendance calendar, last ${HEATMAP_WEEKS} weeks: ${plural(inWindow, 'event')} on ${plural(activeDays, 'day')}">${months}${dayLabels}${cells}</svg>
    </div>
    <div class="pf-legend"><span>No event</span><i class="pf-key"></i><i class="pf-key is-1"></i><i class="pf-key is-2"></i><span>1 · 2+ events</span></div>`;
  // On narrow screens the calendar scrolls sideways — start at the
  // newest weeks rather than the oldest.
  const scroller = el.querySelector('.pf-heat-scroll');
  if (scroller) scroller.scrollLeft = scroller.scrollWidth;
}

/* ---------- weekday bars ---------- */
function renderWeekday(ctx) {
  const el = document.getElementById('pf-weekday');
  const counts = [0, 0, 0, 0, 0, 0, 0];
  for (const c of ctx.campaigns) counts[mondayIndex(new Date(eventTime(c)))] += 1;
  const max = Math.max(...counts);
  const tops = max ? counts.map((n, i) => (n === max ? i : -1)).filter(i => i >= 0) : [];
  const BAR = 30, GAP = 12, BASE = 138, HMAX = 120;
  let bars = '';
  counts.forEach((n, i) => {
    const x = i * (BAR + GAP);
    const h = max ? Math.max(n ? 4 : 0, Math.round((n / max) * HMAX)) : 0;
    const cx = x + BAR / 2;
    if (h) bars += `<rect class="pf-bar${tops.includes(i) ? ' is-top' : ''}" x="${x}" y="${BASE - h}" width="${BAR}" height="${h}" rx="4"/>`;
    bars += `<text class="pf-val mono" x="${cx}" y="${BASE - h - 5}" text-anchor="middle">${n}</text>`;
    bars += `<text class="pf-axis" x="${cx}" y="154" text-anchor="middle">${WEEKDAYS[i]}</text>`;
    bars += `<rect class="pf-hit" x="${x - GAP / 2}" y="0" width="${BAR + GAP}" height="160" tabindex="0" data-tip="${WEEKDAYS_LONG[i]}\n${plural(n, 'event')}"/>`;
  });
  el.innerHTML = `
    ${panelHead('When they show up', `<span class="pf-muted">${!tops.length ? 'No events yet' : tops.length === 1 ? `${WEEKDAYS_LONG[tops[0]]} most` : `${tops.map(i => WEEKDAYS[i]).join(' · ')} most`}</span>`)}
    <svg class="pf-weekday" viewBox="0 0 282 160" role="img" aria-label="Events by weekday: ${WEEKDAYS.map((d, i) => `${d} ${counts[i]}`).join(', ')}">
      <line class="pf-baseline" x1="0" x2="282" y1="${BASE}" y2="${BASE}"/>${bars}
    </svg>`;
}

/* ---------- events per month (stacked) ---------- */
function renderMonthly(ctx) {
  const el = document.getElementById('pf-monthly');
  const now = new Date();
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push({ d, key: `${d.getFullYear()}-${d.getMonth()}`, PVP: 0, PVE: 0, Gank: 0 });
  }
  const byKey = new Map(months.map(m => [m.key, m]));
  for (const c of ctx.campaigns) {
    const t = new Date(eventTime(c));
    const m = byKey.get(`${t.getFullYear()}-${t.getMonth()}`);
    if (m && TYPE_ORDER.includes(c.type)) m[c.type] += 1;
  }
  const totals = { PVP: 0, PVE: 0, Gank: 0 };
  months.forEach(m => TYPE_ORDER.forEach(t => { totals[t] += m[t]; }));
  const maxTotal = Math.max(...months.map(m => m.PVP + m.PVE + m.Gank));
  const yMax = Math.max(4, Math.ceil(maxTotal / 4) * 4);
  const X0 = 30, W = 640, BASE = 184, TOP = 14, BAR = 52;
  const scale = (BASE - TOP) / yMax;
  const slot = (W - X0) / months.length;
  let grid = '';
  for (const v of [0, yMax / 2, yMax]) {
    const y = BASE - v * scale;
    grid += `<line class="pf-grid" x1="${X0}" x2="${W}" y1="${y}" y2="${y}"/><text class="pf-axis mono" x="${X0 - 8}" y="${y + 4}" text-anchor="end">${v}</text>`;
  }
  let bars = '';
  months.forEach((m, i) => {
    const x = X0 + i * slot + (slot - BAR) / 2;
    const cx = x + BAR / 2;
    let y = BASE;
    for (const t of TYPE_ORDER) {
      if (!m[t]) continue;
      const h = m[t] * scale;
      bars += `<rect x="${x}" y="${(y - h + 1).toFixed(1)}" width="${BAR}" height="${Math.max(1, h - 2).toFixed(1)}" rx="4" style="fill:${TYPE_COLOR[t]}"/>`;
      y -= h;
    }
    const total = m.PVP + m.PVE + m.Gank;
    bars += `<text class="pf-val mono" x="${cx}" y="${(y - 6).toFixed(1)}" text-anchor="middle">${total}</text>`;
    bars += `<text class="pf-axis" x="${cx}" y="202" text-anchor="middle">${fmtMonth(m.d)}</text>`;
    const label = m.d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    bars += `<rect class="pf-hit" x="${X0 + i * slot}" y="0" width="${slot}" height="206" tabindex="0" data-tip="${label} · ${plural(total, 'event')}\n${TYPE_ORDER.map(t => `${t}: ${m[t]}`).join('\n')}"/>`;
  });
  const legend = TYPE_ORDER.map(t => `<span><i class="pf-swatch" style="background:${TYPE_COLOR[t]}"></i>${t} ${totals[t]}</span>`).join('');
  el.innerHTML = `
    ${panelHead('Events per month', `<div class="pf-legend-inline">${legend}</div>`)}
    <svg class="pf-monthly" viewBox="0 0 ${W} 210" role="img" aria-label="Events per month by content type: ${months.map(m => `${fmtMonth(m.d)} ${m.PVP + m.PVE + m.Gank}`).join(', ')}">${grid}${bars}</svg>`;
}

/* ---------- content split (with the officer-only range switch) ---------- */
function renderSplit(profile, ctx) {
  const el = document.getElementById('pf-split');
  const ranges = { all: profile.attendance, week: profile.attendanceWeek, month: profile.attendanceMonth };
  const toggle = ctx.officer ? `
    <div class="filter-group pf-range" role="group" aria-label="Time range">
      <button class="filter-btn active" type="button" data-range="all">All-time</button>
      <button class="filter-btn" type="button" data-range="week">Weekly</button>
      <button class="filter-btn" type="button" data-range="month">Monthly</button>
    </div>` : '';
  el.innerHTML = `${panelHead('Content split', toggle)}<div id="pf-split-body"></div>`;
  const draw = (range) => {
    const a = ranges[range] || { PVP: 0, PVE: 0, Gank: 0 };
    const total = sumAttendance(a);
    const pct = (n) => (total ? Math.round((n / total) * 100) : 0);
    const segs = TYPE_ORDER.filter(t => a[t]).map(t =>
      `<div style="flex:${a[t]};background:${TYPE_COLOR[t]}" data-tip="${t}\n${plural(a[t], 'event')} · ${pct(a[t])}%"></div>`).join('');
    const rows = TYPE_ORDER.map(t => `
      <span><i class="pf-swatch" style="background:${TYPE_COLOR[t]}"></i>${t}</span>
      <span class="mono">${a[t] || 0}</span><span class="mono pf-muted">${pct(a[t] || 0)}%</span>`).join('');
    const label = range === 'week' ? 'last 7 days' : range === 'month' ? 'last 30 days' : 'all-time';
    document.getElementById('pf-split-body').innerHTML = `
      <div class="pf-split-bar${total ? '' : ' is-empty'}">${segs}</div>
      <div class="pf-split-table">${rows}</div>
      <div class="pf-split-foot pf-muted">${plural(total, 'event')} · ${label}</div>`;
  };
  draw('all');
  const group = el.querySelector('.pf-range');
  if (group) {
    group.addEventListener('click', (e) => {
      const btn = e.target.closest('.filter-btn');
      if (!btn) return;
      group.querySelectorAll('.filter-btn').forEach(b => b.classList.toggle('active', b === btn));
      draw(btn.dataset.range);
    });
  }
}

/* ---------- role radar ---------- */
function renderRoles(profile) {
  const el = document.getElementById('pf-roles');
  const counts = profile.roleCounts || {};
  const values = ROLE_ORDER.map(r => counts[r] || 0);
  const max = Math.max(...values);
  if (!max) {
    el.innerHTML = `${panelHead('Role profile')}<p class="empty-state-inline">No role history yet.</p>`;
    return;
  }
  const CX = 170, CY = 160, R = 110;
  const ang = (i) => (-90 + i * 72) * Math.PI / 180;
  const pt = (i, r) => [CX + r * Math.cos(ang(i)), CY + r * Math.sin(ang(i))];
  const poly = (r) => ROLE_ORDER.map((_, i) => pt(i, r).map(v => v.toFixed(1)).join(',')).join(' ');
  let g = '';
  for (const f of [0.25, 0.5, 0.75, 1]) g += `<polygon class="pf-radar-ring" points="${poly(R * f)}"/>`;
  ROLE_ORDER.forEach((_, i) => { const [x, y] = pt(i, R); g += `<line class="pf-radar-axis" x1="${CX}" y1="${CY}" x2="${x.toFixed(1)}" y2="${y.toFixed(1)}"/>`; });
  const shape = values.map((v, i) => pt(i, (v / max) * R).map(n => n.toFixed(1)).join(',')).join(' ');
  g += `<polygon class="pf-radar-shape" points="${shape}"/>`;
  const total = values.reduce((a, b) => a + b, 0);
  values.forEach((v, i) => {
    const [x, y] = pt(i, (v / max) * R);
    const role = ROLE_ORDER[i];
    const tip = `${role}\n${plural(v, 'slot')} · ${total ? Math.round((v / total) * 100) : 0}% of slots`;
    g += `<circle class="pf-radar-dot" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5" style="fill:${ROLE_COLOR[role]}"/>`;
    g += `<circle class="pf-hit" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="14" tabindex="0" data-tip="${tip}"/>`;
    const [lx, ly] = pt(i, R + 22);
    const anchor = Math.abs(lx - CX) < 4 ? 'middle' : lx > CX ? 'start' : 'end';
    g += `<text class="pf-radar-label" x="${lx.toFixed(1)}" y="${(ly + 4).toFixed(1)}" text-anchor="${anchor}">${role} <tspan class="mono pf-radar-num">${v}</tspan></text>`;
  });
  el.innerHTML = `
    ${panelHead('Role profile', '<span class="pf-muted">slots played</span>')}
    <svg class="pf-radar" viewBox="-50 -8 440 336" role="img" aria-label="Slots played by role: ${ROLE_ORDER.map((r, i) => `${r} ${values[i]}`).join(', ')}">${g}</svg>`;
}

/* ---------- weapon mastery ---------- */
function renderWeapons(profile, ctx) {
  const el = document.getElementById('pf-weapons');
  closeWeaponEvents({ force: true });
  PROFILE_WEAPON_BUCKETS.PVP = profile.topWeaponsPvp || [];
  PROFILE_WEAPON_BUCKETS.PVE = profile.topWeaponsPve || [];
  const plays = (b) => PROFILE_WEAPON_BUCKETS[b].reduce((s, w) => s + (w.count || 0), 0);
  let bucket = plays('PVE') > plays('PVP') ? 'PVE' : 'PVP';
  const btn = (b) => `<button class="filter-btn${b === bucket ? ' active' : ''}" type="button" data-bucket="${b}" aria-pressed="${b === bucket}">${b} · ${plays(b)}</button>`;
  el.innerHTML = `
    ${panelHead('Weapon mastery', `<div class="filter-group pf-bucket" role="group" aria-label="Content type">${btn('PVP')}${btn('PVE')}</div>`)}
    <div class="pf-weapon-list" id="pf-weapon-list"></div>
    <div class="pf-muted pf-hint">Click a weapon to see the events it was played in</div>`;
  const draw = () => {
    closeWeaponEvents({ force: true });
    const list = PROFILE_WEAPON_BUCKETS[bucket];
    const max = Math.max(1, ...list.map(w => w.count || 0));
    const listEl = document.getElementById('pf-weapon-list');
    if (!list.length) {
      listEl.innerHTML = `<p class="empty-state-inline">No ${bucket} weapon history yet.</p>`;
      return;
    }
    listEl.innerHTML = list.map((w, index) => {
      const url = typeof window.imgUrl === 'function' ? window.imgUrl(w.name) : null;
      const isSig = ctx.signature && ctx.signature.name === w.name;
      const role = w.role && ROLE_COLOR[w.role] ? w.role : null;
      return `
        <button type="button" class="pf-weapon${isSig ? ' is-signature' : ''}" data-bucket="${bucket}" data-index="${index}" aria-expanded="false"
                aria-label="${escapeHtml(w.name)} — ${plural(w.count || 0, 'play')}. Show the events it was played in.">
          <span class="pf-weapon-icon">${url ? `<img src="${escapeHtml(url)}" alt="" loading="lazy" onerror="this.style.opacity='0.15'">` : ''}</span>
          <span class="pf-weapon-body">
            <span class="pf-weapon-top">
              <span class="pf-weapon-name">${escapeHtml(w.name)}${isSig ? ' <span class="pf-tag">Signature</span>' : ''}</span>
              ${role ? `<span class="pf-weapon-role"><i class="pf-dot" style="background:${ROLE_COLOR[role]}"></i>${escapeHtml(role)}</span>` : ''}
            </span>
            <span class="pf-meter pf-meter-thin"><span style="width:${Math.round(((w.count || 0) / max) * 100)}%"></span></span>
          </span>
          <span class="pf-weapon-count mono">${w.count || 0}×</span>
        </button>`;
    }).join('');
    wireWeaponChips();
  };
  draw();
  el.querySelector('.pf-bucket').addEventListener('click', (e) => {
    const b = e.target.closest('.filter-btn');
    if (!b || b.dataset.bucket === bucket) return;
    bucket = b.dataset.bucket;
    el.querySelectorAll('.pf-bucket .filter-btn').forEach(x => {
      const on = x === b;
      x.classList.toggle('active', on);
      x.setAttribute('aria-pressed', String(on));
    });
    draw();
  });
}

/* ---------- recent campaigns timeline ---------- */
function renderCampaigns(ctx) {
  const el = document.getElementById('pf-campaigns');
  const all = ctx.campaigns;
  let expanded = false;
  const draw = () => {
    const shown = expanded ? all : all.slice(0, CAMPAIGNS_PREVIEW);
    const more = all.length > CAMPAIGNS_PREVIEW
      ? `<button type="button" class="pf-link" id="pf-campaigns-more">${expanded ? 'Show fewer' : `All ${all.length} →`}</button>` : '';
    el.innerHTML = `
      ${panelHead('Recent campaigns', more)}
      ${all.length ? `<div class="pf-timeline">${shown.map(c => `
        <a class="pf-campaign" href="events.html#e/${encodeURIComponent(c.id)}">
          <span class="mono pf-muted">${formatShortDate(eventTime(c))}</span>
          <i class="pf-dot pf-dot-lg" style="background:${TYPE_COLOR[c.type] || 'var(--ink-faint)'}"></i>
          <span class="pf-campaign-title">${escapeHtml(c.title)}</span>
          <span class="pf-campaign-type" style="color:${TYPE_COLOR[c.type] || 'var(--ink-dim)'}">${escapeHtml(c.type || '')}</span>
        </a>`).join('')}</div>` : '<p class="empty-state-inline">No closed campaigns yet.</p>'}`;
    const btn = document.getElementById('pf-campaigns-more');
    if (btn) btn.addEventListener('click', () => { expanded = !expanded; draw(); });
  };
  draw();
}

function renderProfile(profile) {
  const campaigns = (profile.recentCampaigns || []).slice()
    .sort((a, b) => eventTime(b) - eventTime(a));
  const ctx = {
    campaigns,
    totalEvents: sumAttendance(profile.attendance),
    streaks: computeStreaks(campaigns),
    signature: signatureWeapon(profile),
    officer: typeof isOfficerOrAdmin === 'function' && isOfficerOrAdmin(),
  };
  renderHero(profile, ctx);
  renderTiles(profile, ctx);
  renderActivity(ctx);
  renderWeekday(ctx);
  renderMonthly(ctx);
  renderSplit(profile, ctx);
  renderRoles(profile);
  renderWeapons(profile, ctx);
  renderCampaigns(ctx);
}


function resolveProfileId() {
  const params = new URLSearchParams(location.search);
  return params.get('id') || (window.SITE_AUTH.loggedIn ? window.SITE_AUTH.id : null);
}

async function init() {
  await window.SITE_AUTH_READY;

  const loading = document.getElementById('profile-loading-view');

  if (!window.SITE_AUTH.loggedIn) {
    if (loading) loading.style.display = 'none';
    // Preserve the full URL (including ?id=...) so logging in returns
    // straight to the profile that was being looked at, not a blank one.
    document.getElementById('gate-login-link').href =
      `/auth/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`;
    document.getElementById('gate-message').style.display = '';
    return;
  }

  const userId = resolveProfileId();
  if (!userId) {
    if (loading) loading.style.display = 'none';
    showError('No profile to show — missing a member id.');
    return;
  }

  try {
    const profile = await api(`/api/profile/${encodeURIComponent(userId)}`);
    if (loading) loading.style.display = 'none';
    const view = document.getElementById('profile-view');
    view.style.display = '';
    wireTips(view);
    renderProfile(profile);
  } catch (err) {
    showError(`Failed to load profile: ${err.message}`);
  }
}

init();

