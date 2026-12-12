/* ─────────────────────────────────────────
   BUILDS — data + tab engine
   (weapon/item map, build lists, the
   generic tab engine, flashy interaction
   helpers, and tab-switching)
───────────────────────────────────────── */
/* ─────────────────────────────────────────
   DATA — nothing lives in the DOM
───────────────────────────────────────── */
// ITEM_MAP now lives in the shared js/item-map.js (loaded before this
// file); imgUrl() below also comes from there. Referenced explicitly here
// (rather than relying on bare identifiers finding window.* implicitly)
// so this still works regardless of how the pages load these scripts.
const ITEM_MAP = window.ITEM_MAP;
const ROLE_COLORS = { healer:"var(--healer)", support:"var(--support)", dps:"var(--dps)", tank:"var(--tank)", gank:"var(--gank)" };
const ROLE_LABELS = { healer:"Healer", support:"Support", dps:"DPS", tank:"Tank", gank:"Gank" };
// Only a known role key ever reaches a class name or lookup; anything else
// (bad or tampered data) renders as a neutral "unknown" pill.
function safeRole(role) { return Object.prototype.hasOwnProperty.call(ROLE_LABELS, role) ? role : 'unknown'; }
/* ─────────────────────────────────────────
   ITEM CATALOG BY SLOT
   (derived once from ITEM_MAP so the item
   picker can offer the right items per slot)
───────────────────────────────────────── */
function slotForItemId(id) {
  if (id.includes('_HEAD_'))                        return 'head';
  if (id.includes('_ARMOR_'))                        return 'chest';
  if (id.includes('_SHOES_'))                         return 'feet';
  if (id.includes('CAPEITEM'))                        return 'cape';
  if (id.includes('_OFF_'))                           return 'offhand';
  if (id.includes('_MEAL_'))                          return 'food';
  if (id.includes('_POTION_'))                        return 'potion';
  if (id.includes('_MAIN_') || id.includes('_2H_'))   return 'weapon';
  return null;
}

const ITEMS_BY_SLOT = (() => {
  const map = { weapon:[], offhand:[], head:[], chest:[], feet:[], cape:[], food:[], potion:[] };
  const seen = new Set();
  Object.keys(ITEM_MAP).forEach(name => {
    const slot = slotForItemId(ITEM_MAP[name]);
    if (!slot) return;
    const key = slot + '::' + name;
    if (seen.has(key)) return;
    seen.add(key);
    map[slot].push(name);
  });
  Object.keys(map).forEach(k => map[k].sort((a, b) => a.localeCompare(b)));
  return map;
})();

const SLOT_LABELS = { weapon:"Weapon", offhand:"Offhand", head:"Head", chest:"Chest", feet:"Feet", cape:"Cape", food:"Food", potion:"Potion" };
/* ─────────────────────────────────────────
   HELPERS
───────────────────────────────────────── */
const imgUrl = window.imgUrl;
function imgTag(name, size) {
  const url = imgUrl(name);
  const r = size > 36 ? 7 : 5;
  const base = `width:${size}px;height:${size}px;border-radius:${r}px;border:1px solid var(--line-2);background:var(--surface-2);object-fit:contain;flex-shrink:0`;
  if (!url) return `<div style="${base}"></div>`;
  return `<img src="${escapeHtml(url)}" width="${size}" height="${size}" style="${base}" alt="${escapeHtml(name)}" loading="lazy" onerror="this.style.opacity='0.15'">`;
}

const PENCIL_SVG = `<svg class="slot-edit-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>`;

function spacerCard() {
  return `<div class="slot-card gear-card empty spacer"></div>`;
}

// One compact icon per spell "row" this gear piece has (e.g. a weapon's
// Q/W/E/passive) — shows the build's own chosen spell for that row, or
// (editors only) a "+" placeholder for a row nobody's picked yet. Reads
// from ALL_BUILD_SPELLS, keyed per-build (buildKey), so two builds using
// the same gear never share a choice — see build-spell-store.js.
function gearSpellRowHtml(name, slotKey, buildKey, editable) {
  const entry = window.SPELL_MAP && window.SPELL_MAP[name];
  if (!entry) return '';
  const choices = (ALL_BUILD_SPELLS[buildKey] || {})[slotKey] || {};

  const buttons = entry.groups.map(g => {
    const chosenId = choices[g.key];
    const chosen = chosenId ? g.spells.find(s => s.spell === chosenId) : null;
    if (!chosen && !editable) return ''; // nothing to show a plain viewer for this row

    const candidateJson = chosen ? escapeHtml(JSON.stringify(chosen)) : '';
    const title = chosen ? chosen.name : `${g.label} — click to set`;
    return `
      <button type="button" class="gear-spell-btn${chosen ? '' : ' unset'}${editable ? ' editable' : ''}"
        data-group="${g.key}" data-candidate="${candidateJson}" title="${escapeHtml(title)}">
        ${chosen ? '<img data-spell-icon alt="">' : '<span class="gear-spell-unset">+</span>'}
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

function slotCard(name, slotKey, editable, buildKey) {
  const editableAttr = editable ? ` editable" data-slot="${slotKey}` : '';
  if (!name) return `
    <div class="slot-card gear-card empty${editableAttr}">
      <span class="slot-name">—</span>
      <div class="slot-body-row">
        <div class="gear-visual"><div class="slot-empty-icon"></div></div>
      </div>
      ${editable ? PENCIL_SVG : ''}
    </div>`;
  return `
    <div class="slot-card gear-card${editableAttr}">
      <span class="slot-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
      <div class="slot-body-row">
        <div class="gear-visual">
          ${imgTag(name, 150)}
          ${gearSpellRowHtml(name, slotKey, buildKey, editable)}
        </div>
      </div>
      ${editable ? PENCIL_SVG : ''}
    </div>`;
}

const FLAG_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 22V4a1 1 0 0 1 1.45-.9L19 9.5 5.45 16.4A1 1 0 0 1 4 15.5"/></svg>`;
const TRASH_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0-1 14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2L4 6h16Z"/></svg>`;
const PLUS_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>`;

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

window.escapeHtml = escapeHtml; // Expose globally for builds-categories.js

/* ─────────────────────────────────────────
   ITEM PICKER MODAL
   (shared overlay used by every tab to
   change a single equipment slot)
───────────────────────────────────────── */
let pickerTarget = null; // { onPick(name), slotKey }

function ensurePicker() {
  if (document.getElementById('item-picker-overlay')) return;
  const div = document.createElement('div');
  div.id = 'item-picker-overlay';
  div.className = 'item-picker-overlay';
  div.innerHTML = `
    <div class="item-picker-modal">
      <div class="item-picker-head">
        <span class="item-picker-title" id="item-picker-title">Choose item</span>
        <input type="text" id="item-picker-search" placeholder="Search item…" autocomplete="off">
        <button class="item-picker-close" type="button" aria-label="Close">✕</button>
      </div>
      <div class="item-picker-grid" id="item-picker-grid"></div>
    </div>`;
  document.body.appendChild(div);
  div.addEventListener('click', e => { if (e.target === div) closePicker(); });
  div.querySelector('.item-picker-close').addEventListener('click', closePicker);
  div.querySelector('#item-picker-search').addEventListener('input', e => renderPickerGrid(e.target.value));
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closePicker(); });
}

function openPicker(slotKey, allowClear, onPick) {
  ensurePicker();
  pickerTarget = { mode: 'item', slotKey, allowClear, onPick };
  document.getElementById('item-picker-title').textContent = `Choose ${SLOT_LABELS[slotKey] || slotKey}`;
  const overlay = document.getElementById('item-picker-overlay');
  overlay.classList.add('open');
  const search = document.getElementById('item-picker-search');
  search.value = '';
  search.style.display = '';
  renderPickerGrid('');
  setTimeout(() => search.focus(), 30);
}

// Same modal, reused for picking one spell within a single row (e.g. just
// this weapon's Q options) — see renderPickerGrid()'s mode branch below.
function openSpellPicker(title, spells, currentSpellId, onPick) {
  ensurePicker();
  pickerTarget = { mode: 'spell', spells, currentSpellId, onPick };
  document.getElementById('item-picker-title').textContent = `Choose ${title}`;
  const overlay = document.getElementById('item-picker-overlay');
  overlay.classList.add('open');
  const search = document.getElementById('item-picker-search');
  search.value = '';
  search.style.display = 'none'; // a row only ever has a handful of options — search adds no value
  renderPickerGrid('');
}

function closePicker() {
  const el = document.getElementById('item-picker-overlay');
  if (el) el.classList.remove('open');
  pickerTarget = null;
}

function renderPickerGrid(q) {
  const grid = document.getElementById('item-picker-grid');
  if (!pickerTarget) return;

  if (pickerTarget.mode === 'spell') {
    const clearTile = `<div class="item-pick-tile item-pick-clear" data-spell="">
      <div class="slot-empty-icon" style="width:44px;height:44px;"></div>
      <span>None</span>
    </div>`;
    const spellTiles = pickerTarget.spells.map(c => `
      <div class="item-pick-tile${c.spell === pickerTarget.currentSpellId ? ' selected' : ''}" data-spell="${escapeHtml(c.spell)}">
        <img class="spell-pick-icon" data-candidate="${escapeHtml(JSON.stringify(c))}" alt="">
        <span title="${escapeHtml(c.name)}">${escapeHtml(c.name)}</span>
      </div>`).join('');

    grid.innerHTML = clearTile + spellTiles;
    grid.querySelectorAll('.spell-pick-icon').forEach(img => {
      window.wireSpellIcon(img, JSON.parse(img.dataset.candidate));
    });
    grid.querySelectorAll('.item-pick-tile').forEach(tile => {
      tile.addEventListener('click', () => {
        const spellId = tile.dataset.spell;
        const onPick = pickerTarget.onPick;
        closePicker();
        onPick(spellId || null);
      });
    });
    return;
  }

  const query = q.toLowerCase();
  const items = (ITEMS_BY_SLOT[pickerTarget.slotKey] || []).filter(name => !query || name.toLowerCase().includes(query));

  let html = '';
  if (pickerTarget.allowClear) {
    html += `<div class="item-pick-tile item-pick-clear" data-name="">
      <div class="slot-empty-icon" style="width:44px;height:44px;"></div>
      <span>None</span>
    </div>`;
  }
  html += items.map(name => `
    <div class="item-pick-tile" data-name="${escapeHtml(name)}">
      ${imgTag(name, 44)}
      <span title="${escapeHtml(name)}">${escapeHtml(name)}</span>
    </div>`).join('');

  grid.innerHTML = html || `<div class="item-picker-empty">No items found.</div>`;
  grid.querySelectorAll('.item-pick-tile').forEach(tile => {
    tile.addEventListener('click', () => {
      const name = tile.dataset.name;
      const onPick = pickerTarget.onPick;
      closePicker();
      onPick(name);
    });
  });
}

/* ─────────────────────────────────────────
   FLASHY ACCENTS — small, reusable, event-driven
   (no timers/loops — every call here is fired
   directly from a real click/input handler below)
───────────────────────────────────────── */
function spawnRipple(x, y) {
  const r = document.createElement('div');
  r.className = 'click-ripple';
  r.style.left = x + 'px';
  r.style.top = y + 'px';
  document.body.appendChild(r);
  r.addEventListener('animationend', () => r.remove());
}

function pulseButton(btn) {
  btn.classList.remove('pulse');
  void btn.offsetWidth; // reflow so the animation can re-trigger on repeat clicks
  btn.classList.add('pulse');
  btn.addEventListener('animationend', () => btn.classList.remove('pulse'), { once: true });
}
/* ─────────────────────────────────────────
   REMOTE DATA
   All builds now live in the shared database
   (same one the Discord bot writes to) behind
   /api/builds. No more per-device localStorage.
───────────────────────────────────────── */
let ALL_BUILDS = null; // { brawl: [...], kite: [...], tracking: [...], ... }
let ALL_BUILD_SPELLS = {}; // { "<tab>:<index>": { <slotKey>: { <groupKey>: spellUniquename } } }
let currentTab = 'brawl'; // Track active tab

async function fetchAllBuilds() {
  const res = await fetch('/api/builds');
  if (!res.ok) throw new Error('Failed to load builds');
  return res.json();
}

async function fetchAllBuildSpells() {
  const res = await fetch('/api/build-spells');
  if (!res.ok) return {}; // non-fatal — builds still work without spell data
  return res.json();
}

async function saveBuildSpellChoice(tabKey, idx, slot, group, spell) {
  const res = await fetch(`/api/build-spells/${tabKey}/${idx}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify({ slot, group, spell }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    showToast(body.error || 'Could not save that spell choice.');
    throw new Error('spell save failed');
  }
  const saved = await res.json();
  ALL_BUILD_SPELLS[`${tabKey}:${idx}`] = saved;
  return saved;
}

async function saveTabToServer(tabKey, list) {
  const res = await fetch(`/api/builds/${tabKey}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: JSON.stringify(list),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    showToast(body.error || 'Could not save — you may need to log in again.');
    throw new Error('save failed');
  }
  return res.json();
}

/* ─────────────────────────────────────────
   GENERIC TAB ENGINE
   (drives Brawl / Kite & Clap / Tracking —
   identical behavior, one implementation)
───────────────────────────────────────── */
function createTab(opts) {
  const { searchId, filterId, countId, tbodyId, emptyId, placeholderId, cardId, paneId } = opts;
  const roles = opts.roles || ['dps', 'healer', 'support', 'tank'];
  let workingBuilds = (ALL_BUILDS[opts.tabKey] || []).slice();
  let activeRole = 'all', searchStr = '', currentList = workingBuilds.slice();

  function canEdit() { return typeof isOfficerOrAdmin === 'function' && isOfficerOrAdmin(); }

  function render(builds) {
    currentList = builds;
    const tbody = document.getElementById(tbodyId);
    const empty = document.getElementById(emptyId);
    const countLabel = document.getElementById(countId);
    countLabel.textContent = `${builds.length} build${builds.length !== 1 ? 's' : ''}`;

    if (!builds.length) { tbody.innerHTML = ''; empty.style.display = ''; return; }
    empty.style.display = 'none';

    // Every build field is escaped before it touches innerHTML: builds are
    // officer-edited data from the server, and the role is only ever used
    // as a class/lookup key once it's checked against ROLE_LABELS.
    tbody.innerHTML = builds.map((b, i) => {
      const role = safeRole(b.role);
      return `
      <tr data-idx="${i}" data-role="${role}">
        <td><span class="role-pill role-${role}">
          <span class="role-pill-dot" style="background:${ROLE_COLORS[role] || 'var(--ink-faint)'}"></span>
          ${ROLE_LABELS[role] || 'Unknown'}
        </span></td>
        <td><div class="weapon-cell">
          ${imgTag(b.weapon, 27)}
          <span class="weapon-name" title="${escapeHtml(b.weapon || '')}">${b.weapon ? escapeHtml(b.weapon) : 'Unnamed build'}</span>
        </div></td>
      </tr>`;
    }).join('');

    tbody.querySelectorAll('tr').forEach(row => {
      row.addEventListener('click', (e) => {
        spawnRipple(e.clientX, e.clientY);
        select(parseInt(row.dataset.idx));
      });
    });
  }

  // Re-saves to the server, re-filters and re-renders after any in-place edit to build `b`.
  async function refreshAfterEdit(b) {
    await saveTabToServer(opts.tabKey, workingBuilds);
    applyFilters();
    const newIdx = currentList.indexOf(b);
    if (newIdx !== -1) select(newIdx); else closeDetail();
  }

  function select(idx) {
    const b = currentList[idx];
    if (!b) return;
    const editable = canEdit();

    document.getElementById(tbodyId).querySelectorAll('tr').forEach(r =>
      r.classList.toggle('selected', parseInt(r.dataset.idx) === idx)
    );

    const placeholder = document.getElementById(placeholderId);
    const card        = document.getElementById(cardId);
    const pane        = document.getElementById(paneId);

    placeholder.style.display = 'none';
    card.classList.add('visible');
    pane.classList.add('open');

    const role = safeRole(b.role);
    const color = ROLE_COLORS[role] || 'var(--ink-faint)';
    const buildKey = `${opts.tabKey}:${workingBuilds.indexOf(b)}`;

    card.innerHTML = `
      <div class="card-header">
        <div class="card-role-bar" style="background:${color}"></div>
        <div class="card-title-row">
          <div class="card-title">${b.weapon ? escapeHtml(b.weapon) : 'Unnamed build'}</div>
          ${editable ? `<button class="card-delete-btn" type="button" title="Delete this build">${TRASH_SVG}</button>` : ''}
        </div>
        <div class="card-meta">
          <button class="role-pill role-${role}${editable ? ' role-pill-btn' : ''}" type="button" title="${editable ? 'Click to change role' : ''}">
            <span class="role-pill-dot" style="background:${color}"></span>
            ${ROLE_LABELS[role] || 'Unknown'}
          </button>
        </div>
      </div>
      <div>
        <div class="section-label">Build ${editable ? '<small class="section-hint">click any slot to change it</small>' : ''}</div>
        <div class="slots-grid">
          ${spacerCard()}
          ${slotCard(b.head, 'head', editable, buildKey)}
          ${slotCard(b.cape, 'cape', editable, buildKey)}
          ${slotCard(b.weapon, 'weapon', editable, buildKey)}
          ${slotCard(b.chest, 'chest', editable, buildKey)}
          ${slotCard(b.offhand, 'offhand', editable, buildKey)}
          ${slotCard(b.potion, 'potion', editable, buildKey)}
          ${slotCard(b.feet, 'feet', editable, buildKey)}
          ${slotCard(b.food, 'food', editable, buildKey)}
        </div>
      </div>
      ${(b.note || editable) ? `
      <div class="card-note-block${b.note ? '' : ' empty'}"${editable ? ' title="Click to edit note"' : ''}>
        ${FLAG_SVG}<span class="card-note-text">${b.note ? escapeHtml(b.note) : 'Add a note…'}</span>
      </div>` : ''}`;

    wireGearSpellIcons(card);

    if (editable) {
      // Slot clicks open the item picker for that slot.
      card.querySelectorAll('.slot-card.editable').forEach(el => {
        el.addEventListener('click', () => {
          const slotKey = el.dataset.slot;
          const allowClear = slotKey !== 'weapon';
          openPicker(slotKey, allowClear, (name) => {
            b[slotKey] = name;
            refreshAfterEdit(b);
          });
        });
      });

      // Spell-row clicks open a small picker scoped to that one row
      // (e.g. just this weapon's Q options) — stopPropagation so it
      // doesn't also trigger the parent slot-card's "change gear" click.
      card.querySelectorAll('.gear-spell-btn.editable').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const slotEl = btn.closest('.slot-card');
          const slotKey = slotEl.dataset.slot;
          const groupKey = btn.dataset.group;
          const gearName = b[slotKey];
          const entry = window.SPELL_MAP && window.SPELL_MAP[gearName];
          const group = entry && entry.groups.find(g => g.key === groupKey);
          if (!group) return;
          const idx2 = workingBuilds.indexOf(b);
          const currentId = ((ALL_BUILD_SPELLS[`${opts.tabKey}:${idx2}`] || {})[slotKey] || {})[groupKey];
          openSpellPicker(group.label, group.spells, currentId, async (spellId) => {
            await saveBuildSpellChoice(opts.tabKey, idx2, slotKey, groupKey, spellId);
            select(currentList.indexOf(b));
          });
        });
      });

      // Role pill cycles through the roles available on this tab.
      const rolePillBtn = card.querySelector('.role-pill-btn');
      if (rolePillBtn) rolePillBtn.addEventListener('click', () => {
        const i = roles.indexOf(b.role);
        b.role = roles[(i + 1) % roles.length] || roles[0];
        refreshAfterEdit(b);
      });

      // Note — click to edit inline.
      const noteBlock = card.querySelector('.card-note-block');
      if (noteBlock) noteBlock.addEventListener('click', function () {
        const input = document.createElement('input');
        input.type = 'text';
        input.className = 'card-note-input';
        input.placeholder = 'Add a note…';
        input.value = b.note || '';
        this.replaceWith(input);
        input.focus();
        const commit = () => { b.note = input.value.trim(); refreshAfterEdit(b); };
        input.addEventListener('keydown', e => { if (e.key === 'Enter') input.blur(); });
        input.addEventListener('blur', commit, { once: true });
      });

      // Delete this build entirely.
      const deleteBtn = card.querySelector('.card-delete-btn');
      if (deleteBtn) deleteBtn.addEventListener('click', async () => {
        if (!(await confirmDialog('Delete this build from the composition?'))) return;
        const i = workingBuilds.indexOf(b);
        if (i !== -1) workingBuilds.splice(i, 1);
        saveTabToServer(opts.tabKey, workingBuilds);
        closeDetail();
        applyFilters();
      });
    }

    // Flashy reveal: slots pop in staggered (CSS handles timing via
    // .slots-grid.revealed nth-child delays), then one shimmer sweep
    // across the header once they've landed.
    const grid = card.querySelector('.slots-grid');
    const header = card.querySelector('.card-header');
    header.classList.remove('shimmer');
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        grid.classList.add('revealed');
      });
    });
    setTimeout(() => header.classList.add('shimmer'), 750);
  }

  function closeDetail() {
    document.getElementById(paneId).classList.remove('open');
  }

  function applyFilters() {
    const q = searchStr.toLowerCase();
    const filtered = workingBuilds.filter(b => {
      const roleOk   = activeRole === 'all' || b.role === activeRole;
      const searchOk = !q || [b.weapon, b.offhand, b.head, b.chest, b.feet, b.cape, b.note]
                             .some(v => v && v.toLowerCase().includes(q));
      return roleOk && searchOk;
    });
    render(filtered);
  }

  function addBuild() {
    const b = {
      role: roles[0], weapon: '', offhand: '', head: '', chest: '', feet: '', cape: '', food: '', potion: '', note: ''
    };
    workingBuilds.push(b);
    saveTabToServer(opts.tabKey, workingBuilds);

    // Reset filters so the freshly added build is guaranteed to be visible.
    activeRole = 'all'; searchStr = '';
    const searchInput = document.getElementById(searchId);
    if (searchInput) searchInput.value = '';
    document.getElementById(filterId).querySelectorAll('.filter-btn').forEach(btn =>
      btn.classList.toggle('active', btn.dataset.role === 'all')
    );

    applyFilters();
    const idx = currentList.indexOf(b);
    if (idx !== -1) select(idx);
  }

  document.getElementById(searchId).addEventListener('input', e => {
    searchStr = e.target.value;
    applyFilters();
  });

  document.getElementById(filterId).addEventListener('click', e => {
    const btn = e.target.closest('.filter-btn');
    if (!btn) return;
    spawnRipple(e.clientX, e.clientY);
    pulseButton(btn);
    activeRole = btn.dataset.role;
    document.getElementById(filterId).querySelectorAll('.filter-btn').forEach(b => b.classList.toggle('active', b === btn));
    applyFilters();
  });

  const backBtn = document.querySelector(`.detail-back-btn[data-back-for="${opts.tabKey}"]`);
  if (backBtn) backBtn.addEventListener('click', closeDetail);

  const addBtn = document.getElementById(opts.addBtnId);
  if (addBtn) {
    addBtn.style.display = canEdit() ? '' : 'none';
    addBtn.addEventListener('click', addBuild);
  }

  // "Reset" now means "discard my unsaved-to-me view and reload the live,
  // shared copy from the server" — there's no more per-device default to
  // revert to, since every officer/admin edits the same live list.
  const resetBtn = document.getElementById(opts.resetBtnId);
  if (resetBtn) {
    resetBtn.style.display = canEdit() ? '' : 'none';
    resetBtn.addEventListener('click', async () => {
      if (!(await confirmDialog('Discard any unsaved changes and reload the live list from the server?'))) return;
      const fresh = await fetchAllBuilds();
      workingBuilds = (fresh[opts.tabKey] || []).slice();
      closeDetail();
      applyFilters();
    });
  }

  render(workingBuilds);

  // Optional tabs (gank, brawl & clap, group dungeon, ava dungeon) start life
  // as a "coming soon" placeholder for everyone. The moment an officer/admin
  // is logged in — or the tab already has builds in it, for regular members
  // once someone's added the first one — the real builder UI takes over.
  if (opts.comingSoonId && opts.builderId) {
    const comingSoon = document.getElementById(opts.comingSoonId);
    const builder = document.getElementById(opts.builderId);
    const show = canEdit() || workingBuilds.length > 0;
    if (comingSoon) comingSoon.style.display = show ? 'none' : '';
    if (builder) builder.style.display = show ? '' : 'none';
  }

  // Lets a deep link (?tab=kite&build=3, e.g. from a posted Discord event's
  // roster) jump straight to this build once the page loads.
  TAB_SELECT_BY_INDEX[opts.tabKey] = (idx) => {
    activeRole = 'all'; searchStr = '';
    applyFilters();
    const build = workingBuilds[idx];
    const listIdx = build ? currentList.indexOf(build) : -1;
    if (listIdx !== -1) select(listIdx);
  };
}

const TAB_SELECT_BY_INDEX = {};

// Reads ?tab=<tabKey>&build=<index> from the URL (used by links the bot
// posts in Discord event rosters) and jumps straight to that build.
function applyDeepLinkFromURL() {
  const params = new URLSearchParams(location.search);
  const tab = params.get('tab');
  const buildIdx = params.get('build');
  if (!tab || buildIdx === null) return;

  const tabBtn = document.querySelector(`.tab-btn[data-tab="${tab}"]`);
  if (tabBtn) tabBtn.click();

  const selector = TAB_SELECT_BY_INDEX[tab];
  if (selector) selector(parseInt(buildIdx, 10));
}

async function initTabs() {
  await window.SITE_AUTH_READY;
  
  // Load categories first, then builds
  await loadCategories();
  ALL_BUILDS = await fetchAllBuilds();
  ALL_BUILD_SPELLS = await fetchAllBuildSpells();
  window.ALL_BUILDS = ALL_BUILDS; // Expose globally for builds-categories.js

  // Built-in categories can now be deleted from "Manage Categories". Their
  // tab panels are still hardcoded in builds.html, so drop any panel whose
  // category no longer exists before wiring the editors up — otherwise a
  // deleted tab's panel stays in the DOM (and #tab-brawl is even marked
  // `active`, so it would render with no tab button to switch away from).
  const liveCategoryIds = new Set((window.__buildCategories || []).map(c => c.id));
  for (const id of ['brawl', 'kite', 'tracking', 'gank', 'brawlclap', 'groupdungeon', 'avadungeon']) {
    if (liveCategoryIds.has(id)) continue;
    const panel = document.getElementById('tab-' + id);
    if (panel) panel.remove();
  }

  // Wrap createTab so a removed panel is simply skipped instead of throwing
  // on the first missing element.
  const createTabIfLive = (opts) =>
    document.getElementById('tab-' + opts.tabKey) ? createTab(opts) : undefined;

  createTabIfLive({ tabKey: 'brawl',    searchId: 'search',          filterId: 'filter-group',          countId: 'count-label',          tbodyId: 'tbody',          emptyId: 'empty',          placeholderId: 'detail-placeholder',          cardId: 'detail-card',          paneId: 'brawl-detail-pane',    addBtnId: 'add-build-btn',          resetBtnId: 'reset-build-btn',          roles: ['dps','healer','support','tank'] });
  createTabIfLive({ tabKey: 'kite',     searchId: 'kite-search',     filterId: 'kite-filter-group',     countId: 'kite-count-label',     tbodyId: 'kite-tbody',     emptyId: 'kite-empty',     placeholderId: 'kite-detail-placeholder',     cardId: 'kite-detail-card',     paneId: 'kite-detail-pane',     addBtnId: 'kite-add-build-btn',     resetBtnId: 'kite-reset-build-btn',     roles: ['dps','healer','support','tank'] });
  createTabIfLive({ tabKey: 'tracking', searchId: 'tracking-search', filterId: 'tracking-filter-group', countId: 'tracking-count-label', tbodyId: 'tracking-tbody', emptyId: 'tracking-empty', placeholderId: 'tracking-detail-placeholder', cardId: 'tracking-detail-card', paneId: 'tracking-detail-pane', addBtnId: 'tracking-add-build-btn', resetBtnId: 'tracking-reset-build-btn', roles: ['dps','healer','tank'] });

  // Optional tabs — "coming soon" for everyone until an officer/admin logs
  // in and starts building it out, or it already has builds in it.
  createTabIfLive({ tabKey: 'gank',         searchId: 'gank-search',         filterId: 'gank-filter-group',         countId: 'gank-count-label',         tbodyId: 'gank-tbody',         emptyId: 'gank-empty',         placeholderId: 'gank-detail-placeholder',         cardId: 'gank-detail-card',         paneId: 'gank-detail-pane',         addBtnId: 'gank-add-build-btn',         resetBtnId: 'gank-reset-build-btn',         roles: ['gank','dps','healer','support','tank'], comingSoonId: 'gank-comingsoon',         builderId: 'gank-builder' });
  createTabIfLive({ tabKey: 'brawlclap',    searchId: 'brawlclap-search',    filterId: 'brawlclap-filter-group',    countId: 'brawlclap-count-label',    tbodyId: 'brawlclap-tbody',    emptyId: 'brawlclap-empty',    placeholderId: 'brawlclap-detail-placeholder',    cardId: 'brawlclap-detail-card',    paneId: 'brawlclap-detail-pane',    addBtnId: 'brawlclap-add-build-btn',    resetBtnId: 'brawlclap-reset-build-btn',    roles: ['dps','healer','support','tank'],          comingSoonId: 'brawlclap-comingsoon',    builderId: 'brawlclap-builder' });
  createTabIfLive({ tabKey: 'groupdungeon', searchId: 'groupdungeon-search', filterId: 'groupdungeon-filter-group', countId: 'groupdungeon-count-label', tbodyId: 'groupdungeon-tbody', emptyId: 'groupdungeon-empty', placeholderId: 'groupdungeon-detail-placeholder', cardId: 'groupdungeon-detail-card', paneId: 'groupdungeon-detail-pane', addBtnId: 'groupdungeon-add-build-btn', resetBtnId: 'groupdungeon-reset-build-btn', roles: ['dps','healer','support','tank'],          comingSoonId: 'groupdungeon-comingsoon', builderId: 'groupdungeon-builder' });
  createTabIfLive({ tabKey: 'avadungeon',  searchId: 'avadungeon-search',  filterId: 'avadungeon-filter-group',  countId: 'avadungeon-count-label',  tbodyId: 'avadungeon-tbody',  emptyId: 'avadungeon-empty',  placeholderId: 'avadungeon-detail-placeholder',  cardId: 'avadungeon-detail-card',  paneId: 'avadungeon-detail-pane',  addBtnId: 'avadungeon-add-build-btn',  resetBtnId: 'avadungeon-reset-build-btn',  roles: ['dps','healer','support','tank'],          comingSoonId: 'avadungeon-comingsoon',  builderId: 'avadungeon-builder' });

  // Custom categories (created via "Manage Categories") get a freshly
  // generated tab panel + full build editor wired up, identical to the
  // hardcoded tabs above.
  const hardcodedTabs = ['brawl', 'kite', 'tracking', 'gank', 'brawlclap', 'groupdungeon', 'avadungeon'];
  for (const cat of (window.__buildCategories || [])) {
    if (hardcodedTabs.includes(cat.id)) continue;
    if (document.getElementById('tab-' + cat.id)) continue; // already created
    createDynamicTab(cat);
  }

  // builds.html hardcodes #tab-brawl as the active panel. If Brawl has been
  // deleted (or renamed away), fall back to the first category that exists.
  const cats = window.__buildCategories || [];
  if (cats.length && !cats.some(c => c.id === currentTab)) {
    switchTab(cats[0].id);
  }

  applyDeepLinkFromURL();
}

// Build a full tab-panel (search, filters, add/reset, table, detail pane)
// for a user-created category and wire up its build editor.
function createDynamicTab(cat) {
  const id = cat.id;
  const panel = document.createElement('div');
  panel.className = 'tab-panel';
  panel.id = 'tab-' + id;
  panel.innerHTML = `
<div class="controls">
  <div class="search-wrap">
    <svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
    <input type="text" id="${id}-search" placeholder="Search weapon, slot…" autocomplete="off">
  </div>
  <div class="filter-group" id="${id}-filter-group">
    <button class="filter-btn active" data-role="all">All</button>
    <button class="filter-btn" data-role="dps"><span class="fb-dot" style="background:var(--dps)"></span>DPS</button>
    <button class="filter-btn" data-role="healer"><span class="fb-dot" style="background:var(--healer)"></span>Healer</button>
    <button class="filter-btn" data-role="support"><span class="fb-dot" style="background:var(--support)"></span>Support</button>
    <button class="filter-btn" data-role="tank"><span class="fb-dot" style="background:var(--tank)"></span>Tank</button>
  </div>
  <span class="count-label" id="${id}-count-label">0 builds</span>
  <button class="comp-add-btn" id="${id}-add-build-btn"><span class="btn-label">+ New build</span></button>
  <button class="comp-reset-btn" id="${id}-reset-build-btn"><span class="btn-label">Reset</span></button>
</div>
<div class="main">
  <div class="table-pane">
    <table>
      <colgroup><col class="c-role"><col class="c-weapon"></colgroup>
      <thead><tr><th>Role</th><th>Main weapon</th></tr></thead>
      <tbody id="${id}-tbody"></tbody>
    </table>
    <div class="empty-state" id="${id}-empty" style="display:none">No builds match your filter.</div>
  </div>
  <div class="detail-pane" id="${id}-detail-pane">
    <div class="detail-placeholder" id="${id}-detail-placeholder">
      <div class="ph-grid">
        <div class="ph-slot"></div><div class="ph-slot"></div><div class="ph-slot"></div>
        <div class="ph-slot"></div><div class="ph-slot"></div><div class="ph-slot"></div>
        <div class="ph-slot"></div><div class="ph-slot"></div><div class="ph-slot"></div>
      </div>
      <p>Select a build to inspect it</p>
      <small>Click any row on the left</small>
    </div>
    <button class="detail-back-btn" data-back-for="${id}">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 12H5M12 19l-7-7 7-7"/></svg>
      Back to builds
    </button>
    <div class="detail-card" id="${id}-detail-card"></div>
  </div>
</div>`;

  // Insert after the last existing tab panel.
  const lastPanel = document.querySelector('.tab-panel:last-of-type');
  if (lastPanel && lastPanel.parentNode) {
    lastPanel.parentNode.insertBefore(panel, lastPanel.nextSibling);
  } else {
    document.body.appendChild(panel);
  }

  createTab({
    tabKey: id,
    searchId: `${id}-search`,
    filterId: `${id}-filter-group`,
    countId: `${id}-count-label`,
    tbodyId: `${id}-tbody`,
    emptyId: `${id}-empty`,
    placeholderId: `${id}-detail-placeholder`,
    cardId: `${id}-detail-card`,
    paneId: `${id}-detail-pane`,
    addBtnId: `${id}-add-build-btn`,
    resetBtnId: `${id}-reset-build-btn`,
    roles: ['dps', 'healer', 'support', 'tank'],
  });
}

window.createDynamicTab = createDynamicTab; // Expose for builds-categories.js

initTabs();
/* ─────────────────────────────────────────
   TAB SWITCHING
   (copy-link button lives in shared js/site.js)
───────────────────────────────────────── */
function switchTab(tabKey) {
  currentTab = tabKey;
  window.currentTab = tabKey; // Expose globally
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tabKey));
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'tab-' + tabKey));
}

window.switchTab = switchTab; // Expose globally for builds-categories.js

document.getElementById('tab-nav').addEventListener('click', e => {
  const btn = e.target.closest('.tab-btn');
  if (!btn) return;
  switchTab(btn.dataset.tab);
});
