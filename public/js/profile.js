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
     - their 5 most recent closed campaigns

   Members-only, same boundary as events/loot
   (auth.requireMember) — the roster page's
   list of names is public, but the stats
   behind each name aren't.
───────────────────────────────────────── */

const TIER_LABELS = { gm: 'Guild Master', right_hand: 'Right Hand', officer: 'Officer', member: 'Dahalo' };
const TIER_TEXT_CLASS = { gm: 'tier-gold', right_hand: 'tier-silver', officer: 'tier-bronze', member: 'tier-member' };
const TIER_RING_CLASS = { gm: 'ring-gold', right_hand: 'ring-silver', officer: 'ring-bronze', member: 'ring-member' };
const TIER_BANNER_CLASS = { gm: 'banner-gold', right_hand: 'banner-silver', officer: 'banner-bronze', member: 'banner-member' };

const ROLE_ICONS = {
  Tank: '<path d="M12 3l8 3v5c0 5-3.5 8.5-8 10-4.5-1.5-8-5-8-10V6l8-3z"/>',
  Support: '<path d="M12 2l2.5 5.5L20 8l-4 4 1 6-5-3-5 3 1-6-4-4 5.5-.5z"/>',
  DPS: '<path d="M4 20L15 9M17 3l4 4-3 3-4-4 3-3zM9 15l-2 2 2 2 2-2"/>',
  Healer: '<path d="M12 21s-7-4.5-9.5-9C.5 8 2 4 6 4c2 0 3.5 1.2 4 2.5C10.5 5.2 12 4 14 4c4 0 5.5 4 3.5 8-2.5 4.5-9.5 9-9.5 9z"/>',
  Battlemount: '<path d="M4 18c0-4 2-7 5-9M20 18c0-4-2-7-5-9M9 9c0-3 1.5-5 3-5s3 2 3 5M7 18h10"/>',
};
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

function roleChipHtml(role, { small } = {}) {
  if (!role || !ROLE_ICONS[role]) return '';
  const sizeClass = small ? 'role-chip-sm' : '';
  return `
    <span class="role-chip role-${role} ${sizeClass}">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ROLE_ICONS[role]}</svg>
      ${small ? escapeHtml(role) : `Main role: ${escapeHtml(role)}`}
    </span>`;
}

// Same all-time weapon history as the events-page player snippet, but
// with its own (larger) classes in profile.css rather than reusing
// events.css's .event-player-weapon-* — that class is shared with the
// events page snippet, so resizing it here would resize it there too.
// Renders just the chip row for one bucket (PVP or PVE) — wrapped into a
// titled panel by weaponGridPanelHtml below, not scrolled horizontally
// like the events-page version, since this one is a proper wrapping grid.
const PROFILE_WEAPON_BUCKETS = { PVP: [], PVE: [] };
let weaponEventsEl = null;
let weaponEventsAnchor = null;
let weaponEventsPinned = false;
let weaponEventsHideTimer = null;
let weaponEventsSuppressFocus = false;
let weaponEventsGlobalWired = false;

function weaponChipsHtml(weapons, bucket) {
  return weapons.map((w, index) => {
    const url = typeof window.imgUrl === 'function' ? window.imgUrl(w.name) : null;
    if (!url) console.warn(`No item-map icon for weapon "${w.name}" — check public/js/item-map.js`);
    const plays = w.count != null ? `${w.count} play${w.count === 1 ? '' : 's'}` : 'no plays yet';
    return `
      <button type="button" class="profile-weapon-chip" data-bucket="${bucket}" data-index="${index}"
              aria-label="${escapeHtml(w.name)} — ${plays}. Show the events it was played in." aria-expanded="false">
        ${url
          ? `<img src="${escapeHtml(url)}" alt="" loading="lazy" onerror="this.style.opacity='0.15'">`
          : `<div class="profile-weapon-chip-empty"></div>`}
        ${w.count != null ? `<span class="profile-weapon-count">${w.count}</span>` : ''}
      </button>`;
  }).join('');
}

// One "Most played in PVP/PVE" panel — same visual language as the
// ledger-panel above it (title + content), so the two weapon grids read
// as a matching pair sitting right below the service-record/campaigns
// pair rather than a bolted-on extra.
function weaponGridPanelHtml(title, weapons, emptyLabel, bucket) {
  const body = (weapons && weapons.length)
    ? `<div class="weapon-grid">${weaponChipsHtml(weapons, bucket)}</div>`
    : `<p class="empty-state-inline">${escapeHtml(emptyLabel)}</p>`;
  return `
    <div class="weapon-grid-panel">
      <div class="weapon-grid-title">${escapeHtml(title)}</div>
      ${body}
    </div>`;
}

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
    if (e.target.closest('.profile-weapon-chip')) return;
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
  // Keep the card immediately after its chip in the DOM so Tab moves
  // from the chip straight into the event links.
  if (card.previousElementSibling !== chip) chip.insertAdjacentElement('afterend', card);
  positionWeaponEvents();
}

function wireWeaponChips() {
  document.querySelectorAll('.profile-weapon-chip').forEach(chip => {
    chip.addEventListener('mouseenter', () => showWeaponEvents(chip));
    chip.addEventListener('mouseleave', () => { if (!weaponEventsPinned) scheduleWeaponEventsClose(); });
    chip.addEventListener('focus', () => { if (!weaponEventsPinned && !weaponEventsSuppressFocus) showWeaponEvents(chip); });
    chip.addEventListener('blur', () => {
      if (!weaponEventsPinned && weaponEventsAnchor === chip) scheduleWeaponEventsClose();
    });
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      if (weaponEventsAnchor === chip && weaponEventsPinned) closeWeaponEvents({ force: true });
      else showWeaponEvents(chip, { pinned: true });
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

function renderBanner(profile) {
  const banner = document.getElementById('profile-banner');
  const avatarUrl = window.discordAvatarUrl(profile.id, profile.avatar, 128);
  const ringClass = TIER_RING_CLASS[profile.tier] || 'ring-member';
  const bannerClass = TIER_BANNER_CLASS[profile.tier] || 'banner-member';
  const textClass = TIER_TEXT_CLASS[profile.tier] || 'tier-member';
  const tierLabel = TIER_LABELS[profile.tier] || 'Dahalo';
  const since = formatMonthYear(profile.memberSince);

  banner.className = `profile-banner ${bannerClass}`;
  banner.innerHTML = `
    <div class="profile-avatar-wrap ${ringClass}">
      <img class="profile-avatar" src="${avatarUrl}" alt="" loading="lazy">
    </div>
    <div class="profile-id">
      <div class="profile-name">${escapeHtml(profile.username)}</div>
      <div class="profile-tier-line">
        <span class="profile-tier ${textClass}">${escapeHtml(tierLabel)}</span>
        ${since ? `<span class="profile-since">since ${escapeHtml(since)}</span>` : ''}
      </div>
      ${!profile.inGuild ? '<div class="profile-flag">No longer in the Discord server</div>' : ''}
      ${profile.inactive ? '<div class="profile-flag">Marked inactive on the roster</div>' : ''}
    </div>
    ${profile.favoriteRole ? roleChipHtml(profile.favoriteRole) : ''}
  `;
}

// Renders the attendance rows + total for whichever range is currently
// selected — called on initial render and again on every toggle click, so
// switching ranges never needs a second request (both attendance objects
// came back in the same /api/profile/:id response).
function renderAttendanceRows(profile, range) {
  const attendance = range === 'week' ? profile.attendanceWeek : range === 'month' ? profile.attendanceMonth : profile.attendance;
  const totalEvents = attendance.PVP + attendance.PVE + attendance.Gank;
  const rows = document.getElementById('ledger-attendance-rows');
  if (!rows) return;
  rows.innerHTML = `
    <div class="ledger-row"><span class="ledger-lbl">PVP attendance</span><span class="ledger-val">${attendance.PVP}</span></div>
    <div class="ledger-row"><span class="ledger-lbl">PVE attendance</span><span class="ledger-val">${attendance.PVE}</span></div>
    <div class="ledger-row"><span class="ledger-lbl">Gank attendance</span><span class="ledger-val">${attendance.Gank}</span></div>
    <div class="ledger-row"><span class="ledger-lbl">Total events</span><span class="ledger-val">${totalEvents}</span></div>
  `;
}

function renderLedger(profile) {
  const ledger = document.getElementById('profile-ledger');

  const campaignsHtml = profile.recentCampaigns.length
    ? profile.recentCampaigns.map(c => `
        <div class="campaign-row">
          <span class="campaign-date">${formatShortDate(c.createdAt)}</span>
          <span class="campaign-title">${EVENT_TYPE_EMOJI[c.type] || '📌'} ${escapeHtml(c.title)}</span>
        </div>`).join('')
    : `<p class="empty-state-inline">No closed campaigns yet.</p>`;

  ledger.innerHTML = `
    <div class="ledger-panel">
      <div class="ledger-panel-head">
        <div class="ledger-panel-title">Service record</div>
        <div class="filter-group officer-only" id="attendance-range-toggle">
          <button class="filter-btn active" type="button" data-range="all">All-time</button>
          <button class="filter-btn" type="button" data-range="week">Weekly</button>
          <button class="filter-btn" type="button" data-range="month">Monthly</button>
        </div>
      </div>
      <div id="ledger-attendance-rows"></div>
      <div class="ledger-row"><span class="ledger-lbl">Total loot earned</span><span class="ledger-val ledger-gold">${formatSilver(profile.totalLootEarned)}</span></div>
    </div>
    <div class="ledger-panel">
      <div class="ledger-panel-title">Recent campaigns</div>
      <div class="campaigns-list">${campaignsHtml}</div>
    </div>
  `;

  renderAttendanceRows(profile, 'all');

  const toggle = document.getElementById('attendance-range-toggle');
  // renderAuthControl() (auth.js) already ran once, before this panel
  // existed — its generic ".officer-only" sweep can't reach an element
  // that wasn't in the DOM yet, so this element's visibility is set
  // directly here instead of relying on that sweep to find it later.
  if (isOfficerOrAdmin()) toggle.classList.add('visible');
  toggle.addEventListener('click', (e) => {
    const btn = e.target.closest('.filter-btn');
    if (!btn) return;
    toggle.querySelectorAll('.filter-btn').forEach(b => b.classList.toggle('active', b === btn));
    renderAttendanceRows(profile, btn.dataset.range);
  });
}

// Two separated grids below the ledger — most-played weapon in PVP on
// top, PVE on the bottom — sized to the same combined width as the
// service-record/recent-campaigns squares above via .profile-weapons in
// profile.css, rather than living inline in the banner.
function renderWeaponGrids(profile) {
  const weapons = document.getElementById('profile-weapons');
  closeWeaponEvents({ force: true });
  PROFILE_WEAPON_BUCKETS.PVP = profile.topWeaponsPvp || [];
  PROFILE_WEAPON_BUCKETS.PVE = profile.topWeaponsPve || [];
  weapons.innerHTML = `
    ${weaponGridPanelHtml('Most played in PVP', PROFILE_WEAPON_BUCKETS.PVP, 'No PVP weapon history yet.', 'PVP')}
    ${weaponGridPanelHtml('Most played in PVE', PROFILE_WEAPON_BUCKETS.PVE, 'No PVE weapon history yet.', 'PVE')}
  `;
  wireWeaponChips();
}

function renderProfile(profile) {
  renderBanner(profile);
  renderLedger(profile);
  renderWeaponGrids(profile);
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
    document.getElementById('profile-view').style.display = '';
    renderProfile(profile);
  } catch (err) {
    showError(`Failed to load profile: ${err.message}`);
  }
}

init();

