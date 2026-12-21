/* ─────────────────────────────────────────
   EVENTS — public sign-up page
   Reads/writes the same `events` data the
   Discord bot's /event commands use (see
   events-store.js / event-render.js on the
   server). Viewing is open to everyone;
   signing up needs a Discord login; creating,
   editing, closing, refreshing, and pinging
   are officer/admin only.
───────────────────────────────────────── */

const EVENT_ROLE_ORDER = ['Tank', 'Support', 'DPS', 'Healer', 'Battlemount'];
const EVENT_TYPES = ['PVP', 'PVE', 'Gank'];
const EVENT_TYPE_EMOJI = { PVP: '⚔️', PVE: '🐉', Gank: '🗡️' };

// Same tier dicts as profile.js's "Field Dossier" — kept as a separate
// small copy here (rather than a shared import) since this file has no
// module system, just like item-map.js's server-side duplicate.
const EVENT_TIER_LABELS = { gm: 'Guild Master', right_hand: 'Right Hand', officer: 'Officer', member: 'Dahalo' };
const EVENT_TIER_RING_CLASS = { gm: 'ring-gold', right_hand: 'ring-silver', officer: 'ring-bronze', member: 'ring-member' };
const EVENT_TIER_TEXT_CLASS = { gm: 'tier-gold', right_hand: 'tier-silver', officer: 'tier-bronze', member: 'tier-member' };

let allEvents = [];        // list summaries from GET /api/events
let typeFilter = 'all';
let searchStr = '';
let showClosed = false;    // closed/canceled events are hidden by default; toggled via #toggle-closed-btn
let currentDetail = null;  // full detail object from GET /api/events/:id
let channelsCache = null;  // officer only, lazy-loaded
let compOptionsCache = null; // officer only, lazy-loaded
let allBuildsCache = null;      // public, lazy-loaded — full builds by tab, for the details panel
let buildSpellsCache = null;    // public, lazy-loaded — { "<tab>:<index>": { <slotKey>: { <groupKey>: spellUniquename } } }, see builds.js
let buildLinkOptionsCache = null; // officer only, lazy-loaded — flat [{tab,index,role,weapon}] for the "link a build" picker
let dahaloMembersCache = null; // officer only, lazy-loaded — [{id,username,avatar}] for the "assign a player" picker

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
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

// showToast() lives in js/ui.js (shared, themed).

/* ---------- boot ---------- */
document.addEventListener('DOMContentLoaded', () => {
  window.SITE_AUTH_READY.then(init);
});

async function init() {
  const loading = document.getElementById('events-loading-view');
  if (!isLoggedIn()) {
    if (loading) loading.style.display = 'none';
    document.getElementById('gate-message').style.display = '';
    return;
  }

  wireListControls();
  setInterval(() => window.EventTime.updateRelativeLabels(), 30000);
  wireModalOverlay();
  document.getElementById('event-back-btn').addEventListener('click', closeDetail);
  document.getElementById('new-event-btn').addEventListener('click', () => openEventForm('create'));

  // Weapon short-name aliases from the (Shin7aro-only) Emoji Linking page —
  // public read, so this loads regardless of role; a weapon with no alias
  // just falls back to its official name (see item-map.js's
  // weaponDisplayName).
  window.WEAPON_ALIASES = await api('/api/weapon-aliases').catch(() => ({}));

  await loadEvents();

  if (loading) loading.style.display = 'none';
  document.getElementById('events-list-view').style.display = '';

  const hashId = location.hash.startsWith('#e/') ? location.hash.slice(3) : null;
  if (hashId) openEvent(hashId);
}

function wireListControls() {
  const search = document.getElementById('event-search');
  search.addEventListener('input', () => { searchStr = search.value.trim().toLowerCase(); renderList(); });

  document.querySelectorAll('#event-type-filter .filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      typeFilter = btn.dataset.type;
      document.querySelectorAll('#event-type-filter .filter-btn').forEach(b => b.classList.toggle('active', b === btn));
      renderList();
    });
  });

  const toggleClosedBtn = document.getElementById('toggle-closed-btn');
  toggleClosedBtn.addEventListener('click', () => {
    showClosed = !showClosed;
    toggleClosedBtn.textContent = showClosed ? 'Hide closed events' : 'Show closed events';
    toggleClosedBtn.classList.toggle('active', showClosed);
    renderList();
  });
}

/* ---------- list view ---------- */
async function loadEvents() {
  try {
    allEvents = await api('/api/events');
  } catch (err) {
    showToast('Failed to load events: ' + err.message);
    allEvents = [];
  }
  renderList();
}

function renderList() {
  const grid = document.getElementById('event-card-grid');
  const empty = document.getElementById('event-empty');
  const countLabel = document.getElementById('event-count-label');

  let list = allEvents;
  if (!showClosed) list = list.filter(e => !e.closed && !e.cancelled);
  if (typeFilter !== 'all') list = list.filter(e => e.type === typeFilter);
  if (searchStr) {
    list = list.filter(e =>
      e.title.toLowerCase().includes(searchStr) ||
      (e.compLabel || '').toLowerCase().includes(searchStr) ||
      (e.organizerTag || '').toLowerCase().includes(searchStr)
    );
  }

  countLabel.textContent = `${list.length} event${list.length === 1 ? '' : 's'}`;
  empty.style.display = list.length === 0 ? '' : 'none';

  grid.innerHTML = list.map(e => `
    <div class="event-card${e.closed || e.cancelled ? ' is-closed' : ''}" data-id="${escapeHtml(e.id)}">
      <div class="event-card-top">
        <span class="event-type-badge type-${escapeHtml(e.type)}">${e.typeEmoji || '🔷'} ${escapeHtml(e.type)}</span>
        ${e.cancelled ? '<span class="event-card-closed-flag">Canceled</span>' : e.closed ? '<span class="event-card-closed-flag">Closed</span>' : ''}
      </div>
      <h3 class="event-card-title">${escapeHtml(e.title)}</h3>
      <div class="event-card-meta">
        <span class="event-card-time">🕒 ${EventTime.html(e)}</span>
        ${e.mass ? `<span>📍 ${escapeHtml(e.mass)}</span>` : ''}
        <span>Organized by ${escapeHtml(e.organizerTag)}</span>
      </div>
      ${roleFillBarsHtml(e.roleFill)}
      <div class="event-card-progress-wrap">
        <div class="event-card-progress-bar"><div class="event-card-progress-fill" style="width:${e.totalSlots ? Math.round((e.signedCount / e.totalSlots) * 100) : 0}%"></div></div>
        <span class="event-card-progress-label">${e.signedCount}/${e.totalSlots}</span>
      </div>
    </div>`).join('');

  grid.querySelectorAll('.event-card').forEach(card => {
    card.addEventListener('click', () => openEvent(card.dataset.id));
  });

  renderNextUp();
}

/* ---------- role fill bars + "Next up" panel (site overhaul) ----------
   Both read e.roleFill ([{category, filled, total}] in role order) from
   GET /api/events. If it's missing (e.g. an older server), they simply
   render nothing — the card's existing progress bar is still there. */
const ROLE_FILL_COLOR = { Tank: 'var(--tank)', Support: 'var(--support)', DPS: 'var(--dps)', Healer: 'var(--healer)', Battlemount: 'var(--gank)' };

function roleFillBarsHtml(roleFill) {
  if (!Array.isArray(roleFill) || roleFill.length === 0) return '';
  const bars = roleFill.map(r => {
    const pct = r.total ? Math.round((r.filled / r.total) * 100) : 0;
    return `<span title="${escapeHtml(r.category)} ${r.filled}/${r.total}"><i style="width:${pct}%;background:${ROLE_FILL_COLOR[r.category] || 'var(--accent)'}"></i></span>`;
  }).join('');
  const legend = roleFill.map(r =>
    `<span><i class="ovh-dot" style="background:${ROLE_FILL_COLOR[r.category] || 'var(--accent)'}"></i>${escapeHtml(r.category)} <b>${r.filled}/${r.total}</b></span>`
  ).join('');
  return `<div class="ovh-role-fill" style="--n:${roleFill.length}" aria-hidden="true">${bars}</div>
      <div class="ovh-role-legend">${legend}</div>`;
}

// The soonest open event that hasn't started more than an hour ago.
function pickNextUpEvent() {
  const now = Date.now();
  let best = null;
  for (const e of allEvents) {
    if (e.closed || e.cancelled || !e.startsAt) continue;
    if (e.startsAt < now - 60 * 60 * 1000) continue;
    if (!best || e.startsAt < best.startsAt) best = e;
  }
  return best;
}

function nextUpCountdownHtml(startsAt) {
  const ms = startsAt - Date.now();
  if (ms <= 0) return '<div><strong>Now</strong><span>started</span></div>';
  const totalSec = Math.floor(ms / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const pad = n => String(n).padStart(2, '0');
  // Hours / minutes / seconds, with a days box in front once it's a day or more away.
  const parts = [[pad(hours), 'hours'], [pad(mins), 'minutes'], [pad(secs), 'seconds']];
  if (days > 0) parts.unshift([days, days === 1 ? 'day' : 'days']);
  return parts.map(([v, l]) => `<div><strong>${v}</strong><span>${l}</span></div>`).join('');
}

function renderNextUp() {
  const wrap = document.getElementById('ovh-next-up-wrap');
  if (!wrap) return;
  const e = pickNextUpEvent();
  if (!e) { wrap.hidden = true; wrap.innerHTML = ''; return; }
  const rows = (e.roleFill || []).map(r => {
    const pct = r.total ? Math.round((r.filled / r.total) * 100) : 0;
    const color = ROLE_FILL_COLOR[r.category] || 'var(--accent)';
    return `<span><i class="ovh-dot" style="background:${color}"></i>${escapeHtml(r.category)}</span>
      <div class="bar"><i style="width:${pct}%;background:${color}"></i></div>
      <span class="num">${r.filled}/${r.total}</span>`;
  }).join('');
  const missing = (e.roleFill || []).filter(r => r.filled < r.total).map(r => `${r.total - r.filled} ${r.category}`);
  wrap.innerHTML = `
    <section class="ovh-next-up" aria-label="Next up">
      <div class="ovh-next-main">
        <div class="ovh-next-kicker"><span class="event-type-badge type-${escapeHtml(e.type)}">${e.typeEmoji || '🔷'} ${escapeHtml(e.type)}</span>Next up</div>
        <h2 class="ovh-next-title">${escapeHtml(e.title)}</h2>
        <div class="ovh-next-meta">
          <span class="event-card-time">${EventTime.html(e)}</span>
          ${e.mass ? `<span>📍 ${escapeHtml(e.mass)}</span>` : ''}
          ${e.sets ? `<span>Sets ${escapeHtml(e.sets)}</span>` : ''}
          <span>Organized by ${escapeHtml(e.organizerTag)}</span>
        </div>
        <div class="ovh-countdown" id="ovh-next-countdown">${nextUpCountdownHtml(e.startsAt)}</div>
        <button type="button" class="ovh-next-btn" id="ovh-next-open">Open roster &amp; sign up</button>
      </div>
      ${rows ? `<div class="ovh-next-roster">
        <div class="ovh-next-roster-head"><span>Roster</span><span>${e.signedCount} / ${e.totalSlots}</span></div>
        <div class="ovh-next-rows">${rows}</div>
        ${missing.length ? `<div class="ovh-role-legend">Still needed: ${escapeHtml(missing.join(', '))}</div>` : ''}
      </div>` : ''}
    </section>`;
  wrap.hidden = false;
  document.getElementById('ovh-next-open').addEventListener('click', () => openEvent(e.id));
}

// Tick the "Next up" countdown every second without re-rendering the whole
// list. Skipped while the list view is hidden (an event is open).
setInterval(() => {
  const el = document.getElementById('ovh-next-countdown');
  if (!el || !el.offsetParent) return;
  const e = pickNextUpEvent();
  if (e) el.innerHTML = nextUpCountdownHtml(e.startsAt);
}, 1000);

/* ---------- detail view ---------- */
async function openEvent(id) {
  try {
    currentDetail = await api('/api/events/' + encodeURIComponent(id));
  } catch (err) {
    showToast('Failed to load event: ' + err.message);
    return;
  }
  location.hash = '#e/' + id;
  document.getElementById('events-list-view').style.display = 'none';
  document.getElementById('event-detail-view').style.display = '';
  renderDetail();
}

function closeDetail() {
  currentDetail = null;
  forceCloseBuildHover();
  history.replaceState(null, '', location.pathname + location.search);
  document.getElementById('event-detail-view').style.display = 'none';
  document.getElementById('events-list-view').style.display = '';
  loadEvents();
}

async function refreshDetail() {
  if (!currentDetail) return;
  try {
    currentDetail = await api('/api/events/' + encodeURIComponent(currentDetail.id));
    renderDetail();
  } catch (err) {
    showToast('Failed to refresh: ' + err.message);
  }
}

function renderDetail() {
  const layout = document.getElementById('event-detail-layout');
  const e = currentDetail;
  const canManage = isOfficerOrAdmin() || (window.SITE_AUTH.loggedIn && window.SITE_AUTH.id === e.organizerId);

  forceCloseBuildHover();
  layout.innerHTML = `
    <aside class="event-info-col" id="event-info-col"></aside>
    <div class="event-roster-col" id="event-roster-col"></div>
    <aside class="event-details-col" id="event-details-col"></aside>`;

  document.getElementById('event-role-counter-row').innerHTML = renderRoleCounterBar(e);
  document.getElementById('event-info-col').innerHTML = renderInfoCol(e, canManage);
  document.getElementById('event-roster-col').innerHTML = renderRosterCol(e);
  renderDetailsPanelPlaceholder();

  wireDetailActions(canManage);
}

function renderInfoCol(e, canManage) {
  const mySignedRow = e.rows.find(r => r.signedUserId === window.SITE_AUTH.id);
  // A multi-choice row has no name/emoji of its own — the actual weapon the
  // signed-up player picked lives at options[signedOptionIndex] instead.
  const mySignedChoice = mySignedRow && mySignedRow.options
    ? (mySignedRow.options[mySignedRow.signedOptionIndex] || null)
    : mySignedRow;
  return `
    <div class="event-info-card">
      <span class="event-type-badge type-${escapeHtml(e.type)}">${e.typeEmoji || '🔷'} ${escapeHtml(e.type)}</span>
      <h2 class="event-info-title">${escapeHtml(e.title)}</h2>
      <div class="event-info-row"><span class="event-info-label">Time</span><span class="event-info-value">${EventTime.html(e)}</span></div>
      ${e.mass ? `<div class="event-info-row"><span class="event-info-label">Mass</span><span class="event-info-value">${escapeHtml(e.mass)}</span></div>` : ''}
      ${e.sets ? `<div class="event-info-row"><span class="event-info-label">Sets</span><span class="event-info-value">${escapeHtml(e.sets)}</span></div>` : ''}
      <div class="event-info-row"><span class="event-info-label">Organizer</span><span class="event-info-value">${escapeHtml(e.organizerTag)}</span></div>
      <div class="event-info-row"><span class="event-info-label">Status</span><span class="event-info-value">${e.cancelled ? 'Canceled' : e.closed ? 'Closed' : `<strong>${e.signedCount}/${e.totalSlots}</strong> signed up`}</span></div>
      ${e.compLabel ? `<div class="event-info-row"><span class="event-info-label">Composition</span><span class="event-info-value">${escapeHtml(e.compLabel)}</span></div>` : ''}
    </div>
    ${mySignedRow ? `
      <div class="event-your-signup">
        <div>You're signed up as <strong>${escapeHtml(mySignedRow.category)}</strong> — ${emojiToHtml(mySignedChoice && mySignedChoice.emoji, { size: 14 })} ${escapeHtml((mySignedChoice && mySignedChoice.name && window.weaponDisplayName ? window.weaponDisplayName(mySignedChoice.name) : mySignedChoice && mySignedChoice.name) || 'Any')}</div>
        ${!e.closed && !e.cancelled ? `<button class="event-action-btn danger" id="event-leave-btn">Leave slot</button>` : ''}
      </div>` : ''}
    ${canManage ? `
      <div class="event-action-row">
        <button class="event-action-btn" id="event-edit-btn">✏️ Edit event</button>
        ${e.compKey ? `<button class="event-action-btn" id="event-refresh-btn">🔄 Refresh from comp</button>` : ''}
        ${!e.closed && !e.cancelled ? `<button class="event-action-btn" id="event-ping-btn">⏰ Ping reminder</button>` : ''}
        ${!e.closed && !e.cancelled ? `<button class="event-action-btn danger" id="event-close-btn">🔒 Close event</button>` : ''}
        ${!e.cancelled ? `<button class="event-action-btn danger" id="event-cancel-btn">🚫 Cancel event</button>` : ''}
        ${isOfficerOrAdmin() ? `<button class="event-action-btn danger" id="event-delete-btn">🗑️ Delete event</button>` : ''}
      </div>` : ''}
  `;
}

// Total signups plus a per-role filled count, shown as colored pills at the
// top of the roster — replaces the old separate signups sidebar.
function renderRoleCounterBar(e) {
  const order = ['Tank', 'DPS', 'Healer', 'Support', 'Battlemount'];
  const counts = {};
  let totalFilled = 0;
  for (const row of e.rows) {
    if (!counts[row.category]) counts[row.category] = 0;
    if (row.signedUserId) { counts[row.category]++; totalFilled++; }
  }
  const active = order.filter(cat => counts[cat] !== undefined);
  if (active.length === 0) return '';
  return `
    <div class="event-role-counter">
      <span class="role-count-total">${totalFilled} Signup${totalFilled === 1 ? '' : 's'}</span>
      ${active.map(cat => `
        <span class="role-count-pill role-${cat.toLowerCase()}">
          <span class="role-count-name">${escapeHtml(cat)}</span>
          <span class="role-count-num">${counts[cat]}</span>
        </span>`).join('')}
    </div>`;
}

function renderRosterCol(e) {
  // Legacy quota-mode categories (e.g. a capacity-only role with no named
  // items) get their own small section up top with a weapon dropdown —
  // most comps are items-mode, where every row below is already its own
  // pickable slot.
  const quotaCats = Object.entries(e.categories).filter(([, c]) => c.mode === 'quota');
  const quotaHtml = quotaCats.length ? `
    <div class="event-quota-section">
      <div class="event-signups-head">Open slots</div>
      ${quotaCats.map(([cat, c]) => `
        <div class="event-quota-row" data-cat="${escapeHtml(cat)}">
          <span class="role-pill role-${cat.toLowerCase()}">${escapeHtml(cat)}</span>
          <span style="color:var(--ink-faint);font-size:12px">${c.signedCount}/${c.capacity} filled</span>
            ${!e.closed && !e.cancelled && c.signedCount < c.capacity ? `
            <select class="event-quota-select">${c.weaponOptions.map(w => `<option value="${escapeHtml(w)}">${escapeHtml(window.weaponDisplayName ? window.weaponDisplayName(w) : w)}</option>`).join('')}</select>
            <button class="event-action-btn event-quota-signup-btn">Sign up</button>` : ''}
        </div>`).join('')}
    </div>` : '';

  const parties = {};
  for (const row of e.rows) {
    if (!parties[row.party]) parties[row.party] = [];
    parties[row.party].push(row);
  }
  const partyKeys = Object.keys(parties).sort((a, b) => Number(a) - Number(b));
  const hasMultipleParties = partyKeys.length > 1;

  const partiesHtml = `<div class="event-party-grid">${partyKeys.map(pk => `
    <div class="event-party-card">
      ${hasMultipleParties ? `<div class="event-party-head">Party ${Number(pk) + 1}</div>` : `<div class="event-party-head">Roster</div>`}
      ${parties[pk].map(row => renderRosterRow(e, row)).join('')}
    </div>`).join('')}</div>`;

  return quotaHtml + partiesHtml;
}

// Discord custom emoji tags (e.g. <:perma:950504612046111823>) only mean
// anything inside Discord's own client — it swaps them for the real image.
// Everywhere else (including here) they're just literal text, so we detect
// the tag and render an actual <img> from Discord's CDN instead, same as
// the comp editor's emoji picker already does. Anything else (a plain
// unicode emoji, or nothing) falls back to showing it as-is.
function emojiToHtml(value, { size = 16, fallback = '🔹' } = {}) {
  if (!value) return `<span class="event-emoji-fallback">${fallback}</span>`;
  const m = String(value).match(/^<a?:(\w+):(\d+)>$/);
  if (m) {
    const animated = value.startsWith('<a:');
    const url = `https://cdn.discordapp.com/emojis/${m[2]}.${animated ? 'gif' : 'png'}?size=32`;
    return `<img class="event-emoji-img" src="${url}" alt="${escapeHtml(m[1])}" loading="lazy" style="width:${size}px;height:${size}px">`;
  }
  return `<span class="event-emoji-fallback">${escapeHtml(value)}</span>`;
}

function renderRosterRow(e, row) {
  const isMine = row.signedUserId === window.SITE_AUTH.id;
  const isOpen = !row.signedUserId;
  const hasItemIndex = row.itemIndex !== undefined;
  const isMultiChoice = !!row.options;
  const canSignup = isOpen && !e.closed && !e.cancelled && window.SITE_AUTH.loggedIn && hasItemIndex;
  // Officer/admin manual assign — button sits at the right end of the row.
  // Only makes sense for item-mode rows (a single named slot); quota-mode
  // categories keep using their own self-serve "pick a weapon, sign up"
  // section instead.
  const canManageAssign = isOfficerOrAdmin() && !e.closed && !e.cancelled && hasItemIndex;

  let namePill;
  if (isMultiChoice) {
    // Multi-choice line — each option gets its own smaller pill, split
    // evenly across the same footprint the single-choice pill occupies
    // (see .event-row-name-pill-group in events.css), instead of one pill
    // with names chained by "/". Each option is independently clickable —
    // same as a single-choice role's pill — to view/link that option's
    // own build.
    const optionPills = row.options.map((o, oi) => {
      const optIcon = o.iconUrl
        ? `<img class="event-row-pill-icon" src="${escapeHtml(o.iconUrl)}" alt="" loading="lazy">`
        : `<span class="event-row-pill-icon-fallback">${emojiToHtml(o.emoji, { size: 15 })}</span>`;
      const label = `${optIcon}<span class="event-row-name-text">${escapeHtml(window.weaponDisplayName ? window.weaponDisplayName(o.name) : o.name)}</span>`;
      return `<button type="button" class="event-row-option-pill event-row-build-trigger role-${row.category.toLowerCase()}" data-cat="${escapeHtml(row.category)}" data-item-index="${row.itemIndex}" data-option-index="${oi}" title="Hover to preview build, click to pin">${label}</button>`;
    }).join('');
    namePill = `<div class="event-row-name-pill-group">${optionPills}</div>`;
  } else {
    // Weapon icon renders inside the name pill itself (see
    // .event-row-name-pill in events.css) instead of as its own column, so
    // the row is just two even halves: the name pill and the player pill.
    const icon = row.iconUrl
      ? `<img class="event-row-pill-icon" src="${escapeHtml(row.iconUrl)}" alt="" loading="lazy">`
      : `<span class="event-row-pill-icon-fallback">${emojiToHtml(row.emoji, { size: 15 })}</span>`;
    const nameLabel = `${icon}<span class="event-row-name-text">${escapeHtml((row.name && window.weaponDisplayName ? window.weaponDisplayName(row.name) : row.name) || 'Any')}</span>`;
    namePill = hasItemIndex
      ? `<button type="button" class="event-row-name-pill event-row-build-trigger role-${row.category.toLowerCase()}" data-cat="${escapeHtml(row.category)}" data-item-index="${row.itemIndex}" title="Hover to preview build, click to pin">${nameLabel}</button>`
      : `<span class="event-row-name-pill role-${row.category.toLowerCase()}">${nameLabel}</span>`;
  }
  const assignBtn = canManageAssign
    ? `<button type="button" class="event-row-assign-btn${isOpen ? ' add' : ' remove'}"
        data-cat="${escapeHtml(row.category)}" data-item-index="${row.itemIndex}"
        title="${isOpen ? 'Assign a player to this slot' : 'Remove this player from the slot'}">${isOpen ? '+' : '−'}</button>`
    : '';
  const status = row.signedUserId
    ? `<button type="button" class="event-row-player-pill" data-user-id="${escapeHtml(row.signedUserId)}" data-cat="${escapeHtml(row.category)}" data-item-index="${row.itemIndex ?? ''}" title="View player">
        <img class="event-row-player-avatar" src="${escapeHtml(row.signedAvatarUrl || window.discordAvatarUrl(row.signedUserId, null))}" alt="" loading="lazy">
        <span class="event-row-player-name">${escapeHtml(row.signedUsername)}</span>
      </button>`
    : `<span class="event-row-status">${canSignup ? 'Sign up' : 'Open'}</span>`;

  return `
    <div class="event-row${isOpen ? ' is-open' : ''}${canSignup ? ' can-signup' : ''}${isMine ? ' is-mine' : ''}${canManageAssign ? ' has-assign-btn' : ''}"
         ${canSignup ? `data-cat="${escapeHtml(row.category)}" data-item-index="${row.itemIndex}"` : ''}
         ${isMultiChoice ? 'data-options="1"' : ''}>
      ${namePill}
      ${status}
      ${assignBtn}
    </div>`;
}

/* ---------- details panel (player snippet) + build hover-card ---------- */
// Hovering a role's name shows the build linked to it in a floating card
// (click pins it); clicking a signed-up player's name shows a small profile
// snippet in the details column.
// Same role tokens builds.js uses for the card's color bar + role pill,
// plus battlemount (events-only category, styled in events.css) so every
// event role has a matching color here too.
const EVENT_ROLE_COLORS = { healer: 'var(--healer)', support: 'var(--support)', dps: 'var(--dps)', tank: 'var(--tank)', gank: 'var(--gank)', battlemount: 'var(--cosmic)' };
const EVENT_ROLE_LABELS = { healer: 'Healer', support: 'Support', dps: 'DPS', tank: 'Tank', gank: 'Gank', battlemount: 'Battlemount' };
// Same flag glyph as the build page's card-note-block (builds.js FLAG_SVG).
const EVENT_FLAG_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 22V4a1 1 0 0 1 1.45-.9L19 9.5 5.45 16.4A1 1 0 0 1 4 15.5"/></svg>`;

// Item-card cell for the build gear grid — same .gear-card markup builds.js's
// own slotCard() renders (icon + per-slot spell-row icons via js/spell-map.js),
// just without the editable/pencil bits since this panel is read-only.
const imgUrl = window.imgUrl;

function imgTag(name, size) {
  const url = typeof imgUrl === 'function' ? imgUrl(name) : null;
  const r = size > 36 ? 7 : 5;
  const base = `width:${size}px;height:${size}px;border-radius:${r}px;border:1px solid var(--line-2);background:var(--surface-2);object-fit:contain;flex-shrink:0`;
  if (!url) return `<div style="${base}"></div>`;
  return `<img src="${escapeHtml(url)}" width="${size}" height="${size}" style="${base}" alt="${escapeHtml(name)}" loading="lazy" onerror="this.style.opacity='0.15'">`;
}

function spacerCard() {
  return `<div class="slot-card gear-card empty spacer"></div>`;
}

// Read-only per-spell-row icon strip — mirrors builds.js's gearSpellRowHtml(),
// minus the "editable" placeholder-button branch: a row only shows up here
// when this build actually has a spell chosen for it.
function gearSpellRowHtml(name, slotKey, buildKey) {
  const entry = window.SPELL_MAP && window.SPELL_MAP[name];
  if (!entry) return '';
  const choices = ((buildSpellsCache || {})[buildKey] || {})[slotKey] || {};

  const buttons = entry.groups.map(g => {
    const chosenId = choices[g.key];
    const chosen = chosenId ? g.spells.find(s => s.spell === chosenId) : null;
    if (!chosen) return '';
    return `
      <button type="button" class="gear-spell-btn" data-group="${g.key}" data-candidate="${escapeHtml(JSON.stringify(chosen))}" title="${escapeHtml(chosen.name)}">
        <img data-spell-icon alt="">
      </button>`;
  }).join('');

  return buttons ? `<div class="gear-spell-col">${buttons}</div>` : '';
}

function wireGearSpellIcons(container) {
  container.querySelectorAll('.gear-spell-btn img[data-spell-icon]').forEach(img => {
    const candidateJson = img.closest('.gear-spell-btn').dataset.candidate;
    if (!candidateJson) return;
    window.wireSpellIcon(img, JSON.parse(candidateJson));
  });
}

function renderGearSlot(name, slotKey, buildKey) {
  if (!name) return `
    <div class="slot-card gear-card empty">
      <span class="slot-name">—</span>
      <div class="slot-body-row">
        <div class="gear-visual"><div class="slot-empty-icon"></div></div>
      </div>
    </div>`;
  return `
    <div class="slot-card gear-card">
      <span class="slot-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
      <div class="slot-body-row">
        <div class="gear-visual">
          ${imgTag(name, 150)}
          ${gearSpellRowHtml(name, slotKey, buildKey)}
        </div>
      </div>
    </div>`;
}

async function ensureAllBuildsLoaded() {
  if (allBuildsCache) return allBuildsCache;
  allBuildsCache = await api('/api/builds');
  return allBuildsCache;
}

async function ensureBuildSpellsLoaded() {
  if (buildSpellsCache) return buildSpellsCache;
  buildSpellsCache = await api('/api/build-spells').catch(() => ({}));
  return buildSpellsCache;
}

async function ensureBuildLinkOptionsLoaded() {
  if (buildLinkOptionsCache) return buildLinkOptionsCache;
  buildLinkOptionsCache = await api('/api/comps-build-options');
  return buildLinkOptionsCache;
}

async function ensureDahaloMembersLoaded() {
  if (dahaloMembersCache) return dahaloMembersCache;
  dahaloMembersCache = await api('/api/discord-members');
  return dahaloMembersCache;
}

/* ---------- shared "pick a weapon" popover (multi-choice lines) ----------
   Used both for a self sign-up on an open multi-choice row and for an
   officer's manual assign (after they've picked the player) — same
   floating-popover chrome as the assign popover above, just listing the
   row's own options instead of Dahalo members. */
function closeOptionPopover() {
  const pop = document.getElementById('event-option-popover');
  if (pop) pop.remove();
  document.removeEventListener('mousedown', handleOptionPopoverOutsideClick, true);
}

function handleOptionPopoverOutsideClick(e) {
  const pop = document.getElementById('event-option-popover');
  if (pop && !pop.contains(e.target)) closeOptionPopover();
}

function openOptionPopover(anchorEl, options, onPick) {
  closeOptionPopover();
  const pop = document.createElement('div');
  pop.id = 'event-option-popover';
  pop.className = 'event-assign-popover';
  pop.innerHTML = `<div class="event-assign-popover-list">${options.map((o, i) => `
    <button type="button" class="event-assign-popover-item" data-i="${i}">
      ${o.iconUrl ? `<img src="${escapeHtml(o.iconUrl)}" alt="" loading="lazy">` : ''}
      <span>${escapeHtml(o.name)}</span>
    </button>`).join('')}</div>`;
  document.body.appendChild(pop);

  const rect = anchorEl.getBoundingClientRect();
  pop.style.top = `${window.scrollY + rect.bottom + 6}px`;
  pop.style.left = `${window.scrollX + rect.left}px`;

  pop.querySelectorAll('.event-assign-popover-item').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeOptionPopover();
      onPick(Number(btn.dataset.i));
    });
  });

  setTimeout(() => document.addEventListener('mousedown', handleOptionPopoverOutsideClick, true), 0);
}

function findRosterRow(cat, itemIndex) {
  return (currentDetail.rows || []).find(r => r.category === cat && r.itemIndex === itemIndex);
}

function openSelfOptionPopover(anchorEl, cat, itemIndex) {
  if (!window.SITE_AUTH.loggedIn) {
    showToast('Log in with Discord to sign up.');
    return;
  }
  const row = findRosterRow(cat, itemIndex);
  if (!row || !row.options) return;
  openOptionPopover(anchorEl, row.options, (optionIndex) => handleSignup(cat, itemIndex, optionIndex));
}

/* ---------- manual assign / remove (officer/admin only) ----------
   The site equivalent of mentioning a player + role name in an event's
   Discord thread. "+" on an open slot opens a searchable popover of
   Dahalo-role members (same open/close/outside-click pattern as comps.js's
   emoji popover); picking one assigns them — and for a multi-choice line,
   immediately follows up with the weapon-choice popover above before the
   assignment is actually sent. "−" on a filled slot removes whoever's
   there, after a confirm — same convention as builds.js's card-delete-btn. */
function closeAssignPopover() {
  const pop = document.getElementById('event-assign-popover');
  if (pop) pop.remove();
  document.removeEventListener('mousedown', handleAssignPopoverOutsideClick, true);
}

function handleAssignPopoverOutsideClick(e) {
  const pop = document.getElementById('event-assign-popover');
  if (pop && !pop.contains(e.target)) closeAssignPopover();
}

async function openAssignPopover(anchorBtn, cat, itemIndex) {
  closeAssignPopover();
  const pop = document.createElement('div');
  pop.id = 'event-assign-popover';
  pop.className = 'event-assign-popover';
  pop.innerHTML = `
    <input type="text" class="event-assign-popover-search" placeholder="Search Dahalo members…" autocomplete="off">
    <div class="event-assign-popover-list"><p class="event-assign-popover-empty">Loading…</p></div>`;
  document.body.appendChild(pop);

  const rect = anchorBtn.getBoundingClientRect();
  pop.style.top = `${window.scrollY + rect.bottom + 6}px`;
  pop.style.left = `${window.scrollX + rect.left}px`;

  const list = pop.querySelector('.event-assign-popover-list');
  let members;
  try {
    members = await ensureDahaloMembersLoaded();
  } catch (err) {
    list.innerHTML = `<p class="event-assign-popover-empty">Failed to load members: ${escapeHtml(err.message)}</p>`;
    setTimeout(() => document.addEventListener('mousedown', handleAssignPopoverOutsideClick, true), 0);
    return;
  }

  const row = findRosterRow(cat, itemIndex);

  const renderList = (filter = '') => {
    const q = filter.trim().toLowerCase();
    const matches = q ? members.filter(m => m.username.toLowerCase().includes(q)) : members;
    if (matches.length === 0) {
      list.innerHTML = `<p class="event-assign-popover-empty">${members.length === 0 ? 'No members found with the Dahalo role.' : 'No matches.'}</p>`;
      return;
    }
    list.innerHTML = matches.slice(0, 50).map(m => `
      <button type="button" class="event-assign-popover-item" data-user-id="${escapeHtml(m.id)}">
        <img src="${escapeHtml(window.discordAvatarUrl(m.id, m.avatar, 32))}" alt="" loading="lazy">
        <span>${escapeHtml(m.username)}</span>
      </button>`).join('');
    list.querySelectorAll('.event-assign-popover-item').forEach(itemBtn => {
      itemBtn.addEventListener('click', () => {
        closeAssignPopover();
        // Multi-choice line — one more popover to say which weapon, right
        // where the member popover just was.
        if (row && row.options) {
          openOptionPopover(anchorBtn, row.options, (optionIndex) => handleAssignAdd(cat, itemIndex, itemBtn.dataset.userId, optionIndex));
        } else {
          handleAssignAdd(cat, itemIndex, itemBtn.dataset.userId);
        }
      });
    });
  };
  renderList();

  pop.querySelector('.event-assign-popover-search').addEventListener('input', e => renderList(e.target.value));
  pop.querySelector('.event-assign-popover-search').focus();

  setTimeout(() => document.addEventListener('mousedown', handleAssignPopoverOutsideClick, true), 0);
}

async function handleAssignAdd(cat, itemIndex, userId, optionIndex) {
  try {
    const body = { userId };
    if (optionIndex !== undefined) body.optionIndex = optionIndex;
    currentDetail = await api(
      `/api/events/${encodeURIComponent(currentDetail.id)}/rows/${encodeURIComponent(cat)}/${itemIndex}/assign`,
      { method: 'POST', body: JSON.stringify(body) }
    );
    renderDetail();
    showToast('Player assigned.');
  } catch (err) {
    showToast('Failed to assign player: ' + err.message);
  }
}

async function handleAssignRemove(cat, itemIndex) {
  if (!(await confirmDialog('Remove this player from the slot?'))) return;
  try {
    currentDetail = await api(
      `/api/events/${encodeURIComponent(currentDetail.id)}/rows/${encodeURIComponent(cat)}/${itemIndex}/assign`,
      { method: 'DELETE' }
    );
    renderDetail();
    showToast('Player removed.');
  } catch (err) {
    showToast('Failed to remove player: ' + err.message);
  }
}

function renderDetailsPanelPlaceholder() {
  const col = document.getElementById('event-details-col');
  if (!col) return;
  col.innerHTML = `
    <div class="event-details-head">Details</div>
    <p class="event-details-empty">Hover a role to preview its linked build (click to pin it), or click a player's name to see their profile.</p>`;
}

/* ---------- floating build hover-card ---------- */
// Replaces the old right-side build column: hovering a role pill shows the
// linked build in a floating card, moving the pointer away dismisses it,
// and clicking pins it open (with an X to close). Fixed-positioned so it
// never affects page layout.
let buildHoverEl = null;
let buildHoverPinned = false;
let buildHoverKey = null;
let buildHoverToken = 0;
let buildHoverCloseTimer = null;
let buildHoverAnchor = null;
let buildHoverGlobalWired = false;

function buildHoverCardKey(cat, itemIndexStr, optionIndexStr) {
  return `${cat}|${itemIndexStr}|${optionIndexStr === undefined ? '' : optionIndexStr}`;
}

function closeBuildHover() {
  clearTimeout(buildHoverCloseTimer);
  if (buildHoverPinned) return;
  if (buildHoverEl) { buildHoverEl.remove(); buildHoverEl = null; }
  buildHoverKey = null;
  buildHoverAnchor = null;
}

function forceCloseBuildHover() {
  clearTimeout(buildHoverCloseTimer);
  buildHoverPinned = false;
  if (buildHoverEl) { buildHoverEl.remove(); buildHoverEl = null; }
  buildHoverKey = null;
  buildHoverAnchor = null;
}

function scheduleBuildHoverClose() {
  clearTimeout(buildHoverCloseTimer);
  buildHoverCloseTimer = setTimeout(closeBuildHover, 150);
}

function positionBuildHover() {
  if (!buildHoverEl || !buildHoverAnchor) return;
  const rect = buildHoverAnchor.getBoundingClientRect();
  const card = buildHoverEl;
  card.style.visibility = 'hidden';
  card.style.left = '0px';
  card.style.top = '0px';
  const w = card.offsetWidth;
  const h = card.offsetHeight;
  const gap = 10;
  let left = rect.right + gap;
  if (left + w > window.innerWidth - 12) left = rect.left - w - gap;
  if (left < 12) left = 12;
  let top = Math.min(Math.max(12, rect.top - 20), window.innerHeight - h - 12);
  card.style.left = `${left}px`;
  card.style.top = `${Math.max(12, top)}px`;
  card.style.visibility = '';
}

function wireBuildHoverGlobal() {
  if (buildHoverGlobalWired) return;
  buildHoverGlobalWired = true;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') forceCloseBuildHover();
  });
  window.addEventListener('scroll', () => { if (buildHoverEl) positionBuildHover(); }, { passive: true });
  window.addEventListener('resize', () => { if (buildHoverEl) positionBuildHover(); });
}

function ensureBuildHoverEl() {
  wireBuildHoverGlobal();
  if (buildHoverEl) return buildHoverEl;
  const card = document.createElement('div');
  card.id = 'build-hover-card';
  card.className = 'build-hover-card';
  card.addEventListener('mouseenter', () => clearTimeout(buildHoverCloseTimer));
  card.addEventListener('mouseleave', scheduleBuildHoverClose);
  document.body.appendChild(card);
  buildHoverEl = card;
  return card;
}

async function openBuildHover(anchorEl, cat, itemIndexStr, optionIndexStr, { pinned = false } = {}) {
  const key = buildHoverCardKey(cat, itemIndexStr, optionIndexStr);
  if (pinned) buildHoverPinned = true;
  else if (buildHoverKey !== key) buildHoverPinned = false; // hovering elsewhere starts a fresh unpinned preview
  // Same pill re-hovered — just (un)pin state, no refetch.
  if (buildHoverEl && buildHoverKey === key) {
    buildHoverEl.classList.toggle('is-pinned', buildHoverPinned);
    buildHoverAnchor = anchorEl;
    positionBuildHover();
    return;
  }
  const token = ++buildHoverToken;
  buildHoverKey = key;
  buildHoverAnchor = anchorEl;

  const itemIndex = itemIndexStr === '' ? undefined : Number(itemIndexStr);
  const row = (currentDetail.rows || []).find(r => r.category === cat && r.itemIndex === itemIndex);
  if (!row) { if (!pinned) closeBuildHover(); else forceCloseBuildHover(); return; }
  // A multi-choice line has no build of its own — each option carries its
  // own buildTab/buildId, so every lookup/save below reads and writes
  // `target` (the option) instead of `row` whenever one was clicked.
  const optionIndex = (optionIndexStr === undefined || optionIndexStr === '') ? undefined : Number(optionIndexStr);
  const option = optionIndex !== undefined && row.options ? row.options[optionIndex] : null;
  if (optionIndex !== undefined && !option) { if (!pinned) closeBuildHover(); else forceCloseBuildHover(); return; }
  const target = option || row;

  const card = ensureBuildHoverEl();
  card.classList.toggle('is-pinned', buildHoverPinned);
  card.innerHTML = `<button type="button" class="build-hover-close" aria-label="Close">×</button><p class="build-hover-empty">Loading build…</p>`;
  card.querySelector('.build-hover-close').addEventListener('click', (e) => {
    e.stopPropagation();
    forceCloseBuildHover();
  });
  positionBuildHover();

  let build = null;
  let buildKey = null;
  if (target.buildTab && target.buildId != null) {
    try {
      const [all] = await Promise.all([ensureAllBuildsLoaded(), ensureBuildSpellsLoaded()]);
      if (token !== buildHoverToken) return; // moved on to another pill
      build = (all[target.buildTab] || [])[target.buildId] || null;
      buildKey = `${target.buildTab}:${target.buildId}`;
    } catch (err) {
      if (token !== buildHoverToken) return;
      showToast('Failed to load build: ' + err.message);
    }
  }
  if (token !== buildHoverToken) return;

  const canManage = isOfficerOrAdmin();
  let linkerHtml = '';
  if (canManage) {
    let options = [];
    try {
      options = await ensureBuildLinkOptionsLoaded();
    } catch {
      options = [];
    }
    if (token !== buildHoverToken) return;
    const roleOptions = options.filter(o => o.role && o.role.toLowerCase() === cat.toLowerCase());
    linkerHtml = `
      <div class="event-build-linker">
        <select class="event-build-link-select">
          <option value="">No build</option>
          ${roleOptions.map(o => `<option value="${o.tab}:${o.index}" ${build && target.buildTab === o.tab && target.buildId === o.index ? 'selected' : ''}>${escapeHtml(o.weapon)}</option>`).join('')}
        </select>
        <button type="button" class="event-action-btn" id="event-build-link-save">${build ? 'Change' : 'Link build'}</button>
      </div>`;
  }

  const roleKey = cat.toLowerCase();
  const color = EVENT_ROLE_COLORS[roleKey] || 'var(--line-2)';
  const roleLabel = EVENT_ROLE_LABELS[roleKey] || cat;
  const displayName = option ? option.name : (row.name || 'Any');

  // Exact builds-page detail markup (see builds.js select()) — same
  // card-header / slots-grid / card-note-block, just read-only and (for
  // officers/admins) followed by the event-only build-linker.
  card.innerHTML = `
    <button type="button" class="build-hover-close" aria-label="Close">×</button>
    <div class="event-build-panel">
      ${build ? `
        <div class="card-header">
          <div class="card-role-bar" style="background:${color}"></div>
          <div class="card-title-row">
            <div class="card-title">${escapeHtml(build.weapon || 'Unnamed build')}</div>
          </div>
          <div class="card-meta">
            <span class="role-pill role-${roleKey}"><span class="role-pill-dot" style="background:${color}"></span>${escapeHtml(roleLabel)}</span>
          </div>
        </div>
        <div>
          <div class="section-label">Build</div>
          <div class="slots-grid">
            ${spacerCard()}
            ${renderGearSlot(build.head, 'head', buildKey)}
            ${renderGearSlot(build.cape, 'cape', buildKey)}
            ${renderGearSlot(build.weapon, 'weapon', buildKey)}
            ${renderGearSlot(build.chest, 'chest', buildKey)}
            ${renderGearSlot(build.offhand, 'offhand', buildKey)}
            ${renderGearSlot(build.potion, 'potion', buildKey)}
            ${renderGearSlot(build.feet, 'feet', buildKey)}
            ${renderGearSlot(build.food, 'food', buildKey)}
          </div>
        </div>
        ${build.note ? `<div class="card-note-block">${EVENT_FLAG_SVG}<span class="card-note-text">${escapeHtml(build.note)}</span></div>` : ''}
      ` : `
        <div class="event-build-role"><span class="role-pill role-${roleKey}"><span class="role-pill-dot" style="background:${color}"></span>${escapeHtml(roleLabel)}</span> ${escapeHtml(displayName)}</div>
        <p class="build-hover-empty">No build linked yet.</p>`}
      ${linkerHtml}
      ${buildHoverPinned ? '' : `<div class="build-hover-hint">Click the role to pin this card.</div>`}
    </div>`;

  card.querySelector('.build-hover-close').addEventListener('click', (e) => {
    e.stopPropagation();
    forceCloseBuildHover();
  });

  // The slot-card entrance animation (see .slots-grid .slot-card / .revealed
  // in builds.css) starts every card at opacity:0 and only reveals them once
  // JS adds .revealed to the grid — normally done by the build page's own
  // reveal step. This card builds the same markup directly via
  // renderGearSlot() without going through that step, so without this the
  // cards would just stay invisible forever. Same double-rAF timing as
  // builds.js uses, so the staggered per-card pop-in still plays here too.
  const grid = card.querySelector('.slots-grid');
  const header = card.querySelector('.card-header');
  if (grid) {
    wireGearSpellIcons(grid);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        grid.classList.add('revealed');
      });
    });
  }
  if (header) setTimeout(() => header.classList.add('shimmer'), 750);

  positionBuildHover();

  const saveBtn = card.querySelector('#event-build-link-save');
  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      const select = card.querySelector('.event-build-link-select');
      const value = select.value;
      const body = value ? { buildTab: value.split(':')[0], buildId: Number(value.split(':')[1]) } : {};
      if (optionIndex !== undefined) body.optionIndex = optionIndex;
      try {
        currentDetail = await api(
          `/api/events/${encodeURIComponent(currentDetail.id)}/rows/${encodeURIComponent(cat)}/${itemIndex}/build`,
          { method: 'PUT', body: JSON.stringify(body) }
        );
        document.getElementById('event-roster-col').innerHTML = renderRosterCol(currentDetail);
        wireRosterActions();
        buildHoverPinned = true; // keep the card open across the refresh
        // The roster re-render detached the old pill, so re-resolve the
        // anchor or the card would reposition to the viewport corner.
        const sel = `.event-row-build-trigger[data-cat="${CSS.escape(cat)}"][data-item-index="${CSS.escape(String(itemIndexStr))}"]`;
        const candidates = [...document.querySelectorAll(sel)];
        const freshAnchor = candidates.find(b => (b.dataset.optionIndex ?? '') === (optionIndexStr ?? '')) || candidates[0] || anchorEl;
        openBuildHover(freshAnchor, cat, itemIndexStr, optionIndexStr, { pinned: true });
        showToast(value ? 'Build linked.' : 'Build unlinked.');
      } catch (err) {
        showToast('Failed to update build link: ' + err.message);
      }
    });
  }
}

// Profile stats now split "most played weapon" into its own PVP and PVE
// history (see profile.js's two grids) — pick whichever one matches the
// event being viewed. Gank events (or anything else) have no weapon
// grid of their own, so fall back to the two lists merged back together
// rather than showing nothing.
function weaponsForEventType(profile, eventType) {
  if (eventType === 'PVP') return profile.topWeaponsPvp || [];
  if (eventType === 'PVE') return profile.topWeaponsPve || [];
  const merged = {};
  for (const w of (profile.topWeaponsPvp || [])) merged[w.name] = (merged[w.name] || 0) + w.count;
  for (const w of (profile.topWeaponsPve || [])) merged[w.name] = (merged[w.name] || 0) + w.count;
  return Object.entries(merged)
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count);
}

async function showPlayerPanel(cat, itemIndexStr, userId) {
  const col = document.getElementById('event-details-col');
  const itemIndex = itemIndexStr === '' ? undefined : Number(itemIndexStr);
  const row = currentDetail.rows.find(r => r.category === cat && r.itemIndex === itemIndex);
  const avatarUrl = (row && row.signedAvatarUrl) || window.discordAvatarUrl(userId, null, 128);
  const profileHref = `profile.html?id=${encodeURIComponent(userId)}`;
  const displayName = row ? row.signedUsername : userId;

  // A multi-choice row has no weapon name of its own — the actual pick
  // lives at options[signedOptionIndex] instead (same lookup renderInfoCol
  // uses for "You're signed up as…"). Keep the resolved option/row object
  // itself too (not just its name) — it's what carries buildTab/buildId
  // for the build-icon lookup below.
  const signedTarget = row
    ? (row.options ? row.options[row.signedOptionIndex] : row)
    : null;
  const signedWeapon = signedTarget ? signedTarget.name : null;

  col.innerHTML = `
    <div class="event-details-head">Details</div>
    <div class="event-player-panel">
      <div class="event-player-head">
        <a href="${profileHref}" class="event-player-avatar-wrap">
          <img class="event-player-avatar" src="${escapeHtml(avatarUrl)}" alt="" loading="lazy">
        </a>
        <div class="event-player-id">
          <a href="${profileHref}" class="event-player-name">${escapeHtml(displayName)}</a>
        </div>
      </div>
      ${row ? `<div class="event-player-role"><span class="role-pill role-${cat.toLowerCase()}">${escapeHtml(cat)}</span> ${escapeHtml((signedWeapon && window.weaponDisplayName ? window.weaponDisplayName(signedWeapon) : signedWeapon) || 'Any')}</div>` : ''}
      <p class="event-details-empty">Loading profile…</p>
    </div>`;

  // Profile stats and the linked-build lookup (for this specific role's
  // weapon icon) don't depend on each other, so run them side by side
  // instead of one after the other.
  const [profileResult, buildResult] = await Promise.allSettled([
    api(`/api/profile/${encodeURIComponent(userId)}`),
    (signedTarget && signedTarget.buildTab && signedTarget.buildId != null)
      ? ensureAllBuildsLoaded()
      : Promise.resolve(null),
  ]);

  const profile = profileResult.status === 'fulfilled' ? profileResult.value : null;

  // If this role has a build linked to it, that build's own weapon (which
  // can be a more specific pick than the row's generic weapon name — e.g.
  // "Realmbreaker" for a "Great Axe" slot) is what shows up as the icon
  // for the "playing this event" chip, same as the gear grid uses
  // build.weapon for its Weapon slot icon.
  let buildWeaponIcon = null;
  if (buildResult && buildResult.status === 'fulfilled' && buildResult.value && signedTarget) {
    const build = (buildResult.value[signedTarget.buildTab] || [])[signedTarget.buildId];
    if (build && build.weapon) buildWeaponIcon = build.weapon;
  }

  const empty = col.querySelector('.event-player-panel > .event-details-empty');
  if (!empty) return; // panel was replaced by another click while this was in flight
  if (!profile) {
    empty.textContent = 'Failed to load this player\u2019s profile.';
    return;
  }

  const ringClass = EVENT_TIER_RING_CLASS[profile.tier] || 'ring-member';
  const textClass = EVENT_TIER_TEXT_CLASS[profile.tier] || 'tier-member';
  const tierLabel = EVENT_TIER_LABELS[profile.tier] || 'Dahalo';
  const avatarWrap = col.querySelector('.event-player-avatar-wrap');
  if (avatarWrap) avatarWrap.classList.add(ringClass);

  const idBlock = col.querySelector('.event-player-id');
  if (idBlock) {
    idBlock.insertAdjacentHTML('beforeend', `<span class="event-player-tier ${textClass}">${escapeHtml(tierLabel)}</span>`);
  }

  const eventType = currentDetail.type;
  const attendanceCount = (profile.attendance && profile.attendance[eventType]) || 0;
  const attendanceLine = `${attendanceCount} ${escapeHtml(eventType)} event${attendanceCount === 1 ? '' : 's'} attended`;

  // Full all-time weapon history for the bucket that matches this event
  // (not capped — the row scrolls horizontally rather than
  // wrapping/truncating, see .event-player-weapon-row in events.css),
  // with the weapon they're playing for this event pulled to the front
  // of the list regardless of its play count, then the rest in
  // most-played-first order. If today's weapon isn't in that history yet
  // (a first-time pick), it's added as that first chip with no count
  // rather than dropped.
  const topWeapons = weaponsForEventType(profile, eventType);
  const chips = topWeapons.slice();
  let currentChipData = null;
  if (signedWeapon) {
    const idx = chips.findIndex(w => w.name === signedWeapon);
    currentChipData = idx !== -1 ? chips.splice(idx, 1)[0] : { name: signedWeapon, count: null };
    chips.unshift({ ...currentChipData, isCurrent: true });
  }

  const weaponsHtml = chips.length
    ? `<div class="event-player-weapons">
        <div class="section-label">Weapons played</div>
        <div class="event-player-weapon-row">
          ${chips.map(w => {
            const isCurrent = Boolean(w.isCurrent);
            // The linked build's weapon (if any) only overrides the icon
            // for the current chip — history chips keep showing whatever
            // that past event's own weapon actually was.
            const iconName = (isCurrent && buildWeaponIcon) ? buildWeaponIcon : w.name;
            const url = typeof imgUrl === 'function' ? imgUrl(iconName) : null;
            const titleBits = [w.name];
            if (isCurrent && buildWeaponIcon && buildWeaponIcon !== w.name) titleBits.push(`linked build: ${buildWeaponIcon}`);
            if (isCurrent) titleBits.push('playing this event');
            return `
              <div class="event-player-weapon-chip${isCurrent ? ' is-current' : ''}" title="${escapeHtml(titleBits.join(' — '))}">
                ${url
                  ? `<img src="${escapeHtml(url)}" alt="" loading="lazy" onerror="this.style.opacity='0.15'">`
                  : `<div class="slot-empty-icon"></div>`}
                ${w.count != null ? `<span class="event-player-weapon-count">${w.count}</span>` : ''}
              </div>`;
          }).join('')}
        </div>
      </div>`
    : '';

  empty.outerHTML = `
    <div class="event-player-attendance">${attendanceLine}</div>
    ${weaponsHtml}`;
}

// Roster-col listeners only — safe to re-run after a partial roster-col
// refresh (e.g. after linking a build) without touching the info column's
// buttons, which weren't recreated and would otherwise get double-bound.
function wireRosterActions() {
  document.querySelectorAll('.event-row.can-signup').forEach(row => {
    row.addEventListener('click', () => {
      const cat = row.dataset.cat;
      const itemIndex = Number(row.dataset.itemIndex);
      // Multi-choice line — ask which weapon before signing up, instead
      // of assuming one.
      if (row.dataset.options) openSelfOptionPopover(row, cat, itemIndex);
      else handleSignup(cat, itemIndex);
    });
  });

  document.querySelectorAll('.event-quota-signup-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const wrap = btn.closest('.event-quota-row');
      const cat = wrap.dataset.cat;
      const weapon = wrap.querySelector('.event-quota-select').value;
      handleQuotaSignup(cat, weapon);
    });
  });

  document.querySelectorAll('.event-row-build-trigger[data-item-index]').forEach(btn => {
    const open = (pinned) => openBuildHover(btn, btn.dataset.cat, btn.dataset.itemIndex, btn.dataset.optionIndex, { pinned });
    btn.addEventListener('mouseenter', () => open(false));
    btn.addEventListener('mouseleave', scheduleBuildHoverClose);
    btn.addEventListener('focus', () => open(false));
    btn.addEventListener('blur', scheduleBuildHoverClose);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      open(true);
    });
  });
  document.querySelectorAll('.event-row-player-pill').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      showPlayerPanel(btn.dataset.cat, btn.dataset.itemIndex, btn.dataset.userId);
    });
  });

  // Officer/admin manual assign — "+" opens the Dahalo-member picker,
  // "−" removes whoever's currently in the slot. stopPropagation so this
  // doesn't also trigger the row's own self-signup click when both apply
  // (an officer viewing their own open slot).
  document.querySelectorAll('.event-row-assign-btn').forEach(btn => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const cat = btn.dataset.cat;
      const itemIndex = Number(btn.dataset.itemIndex);
      if (btn.classList.contains('add')) openAssignPopover(btn, cat, itemIndex);
      else handleAssignRemove(cat, itemIndex);
    });
  });
}

// Info-col listeners — only meaningful right after a full renderDetail(),
// since these buttons only exist in the info column.
function wireInfoActions(canManage) {
  const leaveBtn = document.getElementById('event-leave-btn');
  if (leaveBtn) leaveBtn.addEventListener('click', handleLeave);

  if (!canManage) return;
  const editBtn = document.getElementById('event-edit-btn');
  if (editBtn) editBtn.addEventListener('click', () => openEventForm('edit'));
  const refreshBtn = document.getElementById('event-refresh-btn');
  if (refreshBtn) refreshBtn.addEventListener('click', handleRefresh);
  const pingBtn = document.getElementById('event-ping-btn');
  if (pingBtn) pingBtn.addEventListener('click', handlePing);
  const closeBtn = document.getElementById('event-close-btn');
  if (closeBtn) closeBtn.addEventListener('click', openCloseForm);
  const cancelBtn = document.getElementById('event-cancel-btn');
  if (cancelBtn) cancelBtn.addEventListener('click', handleCancel);
  const deleteBtn = document.getElementById('event-delete-btn');
  if (deleteBtn) deleteBtn.addEventListener('click', handleDelete);
}

function wireDetailActions(canManage) {
  wireRosterActions();
  wireInfoActions(canManage);
}

/* ---------- sign-up / leave ---------- */
async function handleSignup(category, itemIndex, optionIndex) {
  if (!window.SITE_AUTH.loggedIn) {
    showToast('Log in with Discord to sign up.');
    return;
  }
  try {
    const body = { category, itemIndex };
    if (optionIndex !== undefined) body.optionIndex = optionIndex;
    currentDetail = await api(`/api/events/${encodeURIComponent(currentDetail.id)}/signup`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    renderDetail();
  } catch (err) {
    showToast(err.message);
    refreshDetail();
  }
}

async function handleQuotaSignup(category, weapon) {
  if (!window.SITE_AUTH.loggedIn) {
    showToast('Log in with Discord to sign up.');
    return;
  }
  try {
    currentDetail = await api(`/api/events/${encodeURIComponent(currentDetail.id)}/signup`, {
      method: 'POST',
      body: JSON.stringify({ category, weapon }),
    });
    renderDetail();
  } catch (err) {
    showToast(err.message);
    refreshDetail();
  }
}

async function handleLeave() {
  try {
    currentDetail = await api(`/api/events/${encodeURIComponent(currentDetail.id)}/leave`, { method: 'POST' });
    renderDetail();
  } catch (err) {
    showToast(err.message);
  }
}

/* ---------- officer actions: refresh / ping / close ---------- */
async function handleRefresh() {
  try {
    const result = await api(`/api/events/${encodeURIComponent(currentDetail.id)}/refresh`, { method: 'POST' });
    currentDetail = result;
    renderDetail();
    if (result.dropped && result.dropped.length) {
      showToast(`Refreshed — ${result.dropped.length} sign-up${result.dropped.length === 1 ? '' : 's'} no longer matched a slot and were removed.`);
    } else {
      showToast('Roster refreshed from the linked comp.');
    }
  } catch (err) {
    showToast('Failed to refresh: ' + err.message);
  }
}

async function handlePing() {
  try {
    await api(`/api/events/${encodeURIComponent(currentDetail.id)}/ping`, { method: 'POST' });
    showToast('Reminder sent.');
  } catch (err) {
    showToast('Failed to ping: ' + err.message);
  }
}

async function handleDelete() {
  const e = currentDetail;
  if (!(await confirmDialog(`Delete "${e.title}"? This removes it (and its Discord message) entirely and can't be undone.`))) return;
  try {
    await api(`/api/events/${encodeURIComponent(e.id)}`, { method: 'DELETE' });
    showToast('Event deleted.');
    closeDetail();
  } catch (err) {
    showToast('Failed to delete: ' + err.message);
  }
}

async function handleCancel() {
  const e = currentDetail;
  if (!(await confirmDialog(`Cancel "${e.title}"? The roster stays visible, but its sign-ups won't count toward attendance, roles, or weapon stats.`))) return;
  try {
    currentDetail = await api(`/api/events/${encodeURIComponent(e.id)}/cancel`, { method: 'POST' });
    renderDetail();
    showToast('Event canceled.');
  } catch (err) {
    showToast('Failed to cancel: ' + err.message);
  }
}

function openCloseForm() {
  const e = currentDetail;
  const signed = e.rows.filter(r => r.signedUserId);
  const overlay = document.getElementById('event-form-overlay');
  const card = document.getElementById('event-form-card');
  card.innerHTML = `
    <h2>Close "${escapeHtml(e.title)}"</h2>
    <p class="modal-hint">Check anyone who signed up but didn't show — this is just recorded for later, it doesn't remove them from the roster.</p>
    <div class="modal-field">
      ${signed.length === 0 ? '<span class="modal-hint">Nobody signed up.</span>' : signed.map(r => `
        <label style="display:flex;align-items:center;gap:8px;font-size:13px;padding:4px 0;">
          <input type="checkbox" class="close-no-show-cb" value="${escapeHtml(r.signedUserId)}">
          ${escapeHtml(r.signedUsername)} — ${escapeHtml(r.category)}
        </label>`).join('')}
    </div>
    <div class="modal-actions">
      <button class="event-action-btn" id="close-form-cancel">Cancel</button>
      <button class="event-action-btn danger" id="close-form-submit">Close event</button>
    </div>`;
  overlay.style.display = 'flex';
  document.getElementById('close-form-cancel').addEventListener('click', closeModal);
  document.getElementById('close-form-submit').addEventListener('click', async () => {
    const noShowIds = [...card.querySelectorAll('.close-no-show-cb:checked')].map(cb => cb.value);
    try {
      currentDetail = await api(`/api/events/${encodeURIComponent(e.id)}/close`, {
        method: 'POST',
        body: JSON.stringify({ noShowIds }),
      });
      closeModal();
      renderDetail();
      showToast('Event closed.');
    } catch (err) {
      showToast('Failed to close: ' + err.message);
    }
  });
}

/* ---------- create / edit form ---------- */
function wireModalOverlay() {
  const overlay = document.getElementById('event-form-overlay');
  overlay.addEventListener('click', (e) => { if (e.target === overlay) closeModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });
}

function closeModal() {
  document.getElementById('event-form-overlay').style.display = 'none';
}

async function ensureChannelsLoaded() {
  if (channelsCache) return channelsCache;
  channelsCache = await api('/api/discord-channels');
  return channelsCache;
}

async function ensureCompOptionsLoaded() {
  if (compOptionsCache) return compOptionsCache;
  compOptionsCache = await api('/api/events-comp-options');
  return compOptionsCache;
}

async function openEventForm(mode) {
  const isEdit = mode === 'edit';
  const e = isEdit ? currentDetail : null;

  let channels = [];
  let comps = [];
  try {
    [channels, comps] = await Promise.all([
      isEdit ? Promise.resolve([]) : ensureChannelsLoaded(),
      ensureCompOptionsLoaded(),
    ]);
  } catch (err) {
    showToast('Failed to load form data: ' + err.message);
    return;
  }

  const overlay = document.getElementById('event-form-overlay');
  const card = document.getElementById('event-form-card');
  const localStart = e && e.startsAt ? EventTime.toLocalInputValues(e.startsAt) : { date: '', time: '' };
  card.innerHTML = `
    <h2>${isEdit ? 'Edit event' : 'New event'}</h2>
    <div class="modal-field">
      <label>Type</label>
      <select id="ef-type">${EVENT_TYPES.map(t => `<option value="${t}" ${e && e.type === t ? 'selected' : ''}>${EVENT_TYPE_EMOJI[t]} ${t}</option>`).join('')}</select>
    </div>
    <div class="modal-row">
      <div class="modal-field">
        <label>Start date (local)</label>
        <input type="date" id="ef-date" value="${localStart.date}">
      </div>
      <div class="modal-field">
        <label>Start time (local)</label>
        <input type="text" id="ef-time" inputmode="numeric" autocomplete="off" maxlength="5" placeholder="21:00" aria-describedby="ef-time-utc" value="${localStart.time}">
      </div>
    </div>
    <div class="modal-field">
      <label>UTC time</label>
      <div class="event-time-preview" id="ef-time-utc"></div>
    </div>
    <div class="modal-field">
      <label>Title</label>
      <input type="text" id="ef-title" placeholder="e.g. CTA vs Blood Moon" value="${escapeHtml(e ? e.title : '')}">
    </div>
    <div class="modal-row">
      <div class="modal-field">
        <label>Mass</label>
        <input type="text" id="ef-mass" placeholder="Lymhurst Portal" value="${escapeHtml(e ? e.mass || '' : '')}">
      </div>
      <div class="modal-field">
        <label>Sets</label>
        <input type="text" id="ef-sets" placeholder="1+0" value="${escapeHtml(e ? e.sets || '' : '')}">
      </div>
    </div>
    ${window.SITE_AUTH && window.SITE_AUTH.emojiAdmin ? `
      <div class="modal-field">
        <label>GIF link <span class="modal-hint">(test — only you see this)</span></label>
        <input type="text" id="ef-gif-url" placeholder="https://.../something.gif" value="${escapeHtml(e ? e.gifUrl || '' : '')}">
      </div>
      <div class="modal-field">
        <label>GIF description</label>
        <input type="text" id="ef-gif-caption" maxlength="200" placeholder="Shown above the GIF in Discord" value="${escapeHtml(e ? e.gifCaption || '' : '')}">
      </div>` : ''}
    ${!isEdit ? `
      <div class="modal-field">
        <label>Channel</label>
        <select id="ef-channel">${channels.map(c => `<option value="${escapeHtml(c.id)}">#${escapeHtml(c.name)}</option>`).join('')}</select>
      </div>` : `<p class="modal-hint">The channel can't be changed after an event is posted — close this one and create a new one if you need a different channel.</p>`}

    <div class="modal-field">
      <label>Choose a comp</label>
      <select id="ef-comp">${comps.map(c => `<option value="${escapeHtml(c.key)}" ${e && e.compKey === c.key ? 'selected' : ''}>${escapeHtml(c.label)}</option>`).join('')}</select>
      ${isEdit ? '<p class="modal-hint">Switching comps keeps sign-ups whose slot still matches; anyone else is dropped and shown to you after saving.</p>' : ''}
    </div>

    <div class="modal-actions">
      <button class="event-action-btn" id="ef-cancel">Cancel</button>
      <button class="event-action-btn" id="ef-submit">${isEdit ? 'Save changes' : 'Post event'}</button>
    </div>`;

  overlay.style.display = 'flex';
  const dateInput = document.getElementById('ef-date');
  const timeInput = document.getElementById('ef-time');
  const utcPreview = document.getElementById('ef-time-utc');
  const updateTimePreview = () => {
    const ms = EventTime.parseLocalInput(dateInput.value, timeInput.value);
    if (ms) {
      utcPreview.innerHTML =
        `<span class="event-time-main">${escapeHtml(EventTime.formatUtcDateTime(ms))}</span>` +
        `<span class="event-time-meta"><span class="event-time-relative" data-event-start="${ms}">${escapeHtml(EventTime.relativeText(ms))}</span></span>`;
    } else if (e && !e.startsAt) {
      utcPreview.innerHTML = `<span class="event-time-preview-empty">Old text time: ${escapeHtml(e.time)} — fill in the date and time to convert it.</span>`;
    } else {
      utcPreview.innerHTML = '<span class="event-time-preview-empty">UTC time fills in automatically.</span>';
    }
  };
  // Phone number pads often have no ":" — typing digits fills it in
  // ("2100" → "21:00"); deleting leaves the box alone.
  timeInput.addEventListener('input', ev => {
    if (ev.inputType && ev.inputType.startsWith('delete')) return;
    const formatted = EventTime.formatTimeTyping(timeInput.value);
    if (formatted !== timeInput.value) timeInput.value = formatted;
  });
  timeInput.addEventListener('blur', () => {
    const t = EventTime.parseTimeInput(timeInput.value);
    if (t && t.hour <= 23 && t.minute <= 59) timeInput.value = `${String(t.hour).padStart(2, '0')}:${String(t.minute).padStart(2, '0')}`;
    updateTimePreview();
  });
  [dateInput, timeInput].forEach(input => input.addEventListener('input', updateTimePreview));
  updateTimePreview();

  document.getElementById('ef-cancel').addEventListener('click', closeModal);
  document.getElementById('ef-submit').addEventListener('click', () => submitEventForm(isEdit));
}

async function submitEventForm(isEdit) {
  const type = document.getElementById('ef-type').value;
  const dateValue = document.getElementById('ef-date').value;
  const timeValue = document.getElementById('ef-time').value;
  const startsAt = EventTime.parseLocalInput(dateValue, timeValue);
  const legacyTime = isEdit && currentDetail && !currentDetail.startsAt ? currentDetail.time : '';
  const title = document.getElementById('ef-title').value.trim();
  const mass = document.getElementById('ef-mass').value.trim();
  const sets = document.getElementById('ef-sets').value.trim();

  if (!startsAt) {
    const hasDate = Boolean(dateValue.trim());
    const hasTime = Boolean(timeValue.trim());
    if (!hasDate && !hasTime) {
      if (!legacyTime) { showToast('Pick the start date and time.'); return; }
    } else if (!hasDate || !hasTime) {
      showToast('Pick both a start date and a 24-hour time.'); return;
    } else {
      showToast('Enter a valid date and a 24-hour time like 21:00 (or 2100).'); return;
    }
  } else {
    // Editing an event that already started is fine as long as its start
    // time is left alone; creating or moving an event into the past is not.
    const unchangedPastStart = isEdit && currentDetail &&
      Math.floor(currentDetail.startsAt / 60000) === Math.floor(startsAt / 60000);
    if (!unchangedPastStart && startsAt <= Date.now()) {
      showToast("The start time can't be in the past."); return;
    }
  }

  const body = { type, title, mass, sets };
  // Shin7aro-only GIF fields — only sent when the inputs exist, so editing
  // as anyone else never touches an event's saved GIF.
  const gifUrlInput = document.getElementById('ef-gif-url');
  if (gifUrlInput) {
    body.gifUrl = gifUrlInput.value.trim();
    body.gifCaption = document.getElementById('ef-gif-caption').value.trim();
  }
  if (startsAt) body.startsAt = startsAt;
  else body.time = legacyTime;
  if (!isEdit) body.channelId = document.getElementById('ef-channel').value;
  body.compKey = document.getElementById('ef-comp').value;
  if (!body.compKey) { showToast('Pick a saved composition.'); return; }

  try {
    let result;
    if (isEdit) {
      result = await api(`/api/events/${encodeURIComponent(currentDetail.id)}`, { method: 'PUT', body: JSON.stringify(body) });
    } else {
      result = await api('/api/events', { method: 'POST', body: JSON.stringify(body) });
    }
    closeModal();
    currentDetail = result;
    if (isEdit) {
      renderDetail();
    } else {
      openEvent(result.id);
    }
    if (result.dropped && result.dropped.length) {
      showToast(`Saved — ${result.dropped.length} sign-up${result.dropped.length === 1 ? '' : 's'} no longer matched a slot and were removed.`);
    } else {
      showToast(isEdit ? 'Event updated.' : 'Event posted.');
    }
  } catch (err) {
    showToast('Failed to save: ' + err.message);
  }
}
