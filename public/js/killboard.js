/* ─────────────────────────────────────────
   KILLBOARD / BATTLEBOARD (preview)

   Only accounts in the server's KILLBOARD_USER_IDS can load this (the
   API answers 404 to everyone else). Data is the server's copy of
   Albion's official API (Europe): kills & deaths it has collected, and
   the guild's recent battles.

   Views (in the URL hash so links and Back work):
     #kills (default)   the kill/death feed, filters, kill detail
     #kill-<eventId>    same, with that kill opened
     #battles           recent battles the guild was in
     #battle-<id>       same, with that battle's report opened
───────────────────────────────────────── */

const kb = {
  kind: 'all',
  range: '7d',
  q: '',
  events: [],
  hasMore: false,
  battles: [],
  battleKills: '0',
  battleSize: '10',
  summary: null,
};

const $ = (id) => document.getElementById(id);
function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function plural(n, w) { return `${n} ${w}${n === 1 ? '' : 's'}`; }
function fmtNum(n) { return Math.round(Number(n) || 0).toLocaleString('en-US'); }
function fmtBig(n) {
  n = Number(n) || 0;
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e4) return `${Math.round(n / 1e3)}K`;
  return fmtNum(n);
}
function fmtWhen(ts) {
  const d = new Date(ts);
  const sameWeek = Date.now() - ts < 6 * 864e5;
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return sameWeek
    ? `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${time}`
    : `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${time}`;
}
function ago(ts) {
  if (!ts) return 'never';
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
function fmtDuration(sec) {
  if (sec == null) return '';
  const m = Math.floor(sec / 60), s = sec % 60;
  return m ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

async function api(path) {
  const res = await fetch(path, { credentials: 'same-origin' });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) { const err = new Error((data && data.error) || `HTTP ${res.status}`); err.status = res.status; throw err; }
  return data;
}

/* ---------- items ---------- */
// Albion item ids ("T6_2H_BOW_HELL@2") → the names the War Ledger uses,
// by reversing item-map.js on the tier-less id ("2H_BOW_HELL").
const ITEM_NAMES = (() => {
  const out = {};
  for (const [name, id] of Object.entries(window.ITEM_MAP || {})) {
    const base = String(id).replace(/^T\d+_/, '').replace(/@\d+$/, '');
    if (!out[base]) out[base] = name;
  }
  return out;
})();
function parseItem(gear) {
  if (!gear) return null;
  const [type, quality] = String(gear).split(':');
  const tier = (type.match(/^T(\d+)_/) || [])[1] || '';
  const ench = (type.match(/@(\d+)$/) || [])[1] || '0';
  const base = type.replace(/^T\d+_/, '').replace(/@\d+$/, '');
  return { type, quality: Number(quality) || 1, tier: tier ? `${tier}.${ench}` : '', base, name: ITEM_NAMES[base] || prettyId(base) };
}
function prettyId(base) {
  return base.replace(/^(MAIN|2H|OFF|HEAD|ARMOR|SHOES|BAG|CAPE|MOUNT|POTION|MEAL)_/, '').toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}
function weaponNameFromBase(base) { return ITEM_NAMES[base] || prettyId(base); }
function itemTile(gear, label, size = 44) {
  const it = parseItem(gear);
  if (!it) return `<span class="kb-tile is-empty" style="--s:${size}px" title="${esc(label)}: empty"><span>${esc(label)}</span></span>`;
  return `<span class="kb-tile" style="--s:${size}px" title="${esc(it.name)} ${esc(it.tier)}">
    <img src="https://render.albiononline.com/v1/item/${encodeURIComponent(it.type)}.png?quality=${it.quality}" alt="${esc(it.name)}" loading="lazy" onerror="this.remove()">
    ${it.tier ? `<span class="kb-tier">${esc(it.tier)}</span>` : ''}</span>`;
}

/* ---------- header stats ---------- */
function renderStats() {
  const s = kb.summary || {};
  const g = s.guild || {};
  const founded = g.founded ? new Date(g.founded).toLocaleDateString(undefined, { month: 'short', year: 'numeric' }) : '—';
  const stat = (label, value, accent) => `<div class="kb-stat"><span class="kb-kicker">${label}</span><span class="kb-stat-v${accent ? ' is-accent' : ''}">${value}</span></div>`;
  const week = s.week || {};
  $('kb-stats').innerHTML =
    stat('Kill fame', g.killFame != null ? fmtBig(g.killFame) : '—', true) +
    stat('Death fame', g.deathFame != null ? fmtBig(g.deathFame) : '—') +
    stat('Kills', g.kills != null ? fmtNum(g.kills) : '—') +
    stat('Deaths', g.deaths != null ? fmtNum(g.deaths) : '—') +
    stat('Members', g.members != null ? fmtNum(g.members) : '—') +
    stat('Founded', founded) +
    `<div class="kb-stat kb-stat-week"><span class="kb-kicker">Last 7 days</span><span class="kb-week"><strong>${week.kills || 0}</strong> kills · <strong>${week.assists || 0}</strong> assists · <strong>${week.deaths || 0}</strong> deaths</span></div>`;

  let status = `Live from Albion's official kill feed. Last checked ${ago(s.lastPollAt)}. Times are in your local time.`;
  if (!s.lastPollAt) status = "Collecting the first kills from Albion's servers — this takes a minute or two after a restart.";
  else if (s.lastPollError) status = `Albion's servers had trouble on the last check (${ago(s.lastPollAt)}). Showing what's been saved so far.`;
  $('kb-status').textContent = status;
}

/* ---------- kill feed ---------- */
async function loadEvents({ append = false } = {}) {
  const params = new URLSearchParams({ kind: kb.kind, range: kb.range });
  if (kb.q) params.set('q', kb.q);
  if (append && kb.events.length) params.set('before', String(kb.events[kb.events.length - 1].ts));
  $('kb-list').classList.add('is-loading');
  try {
    const data = await api(`/api/killboard/events?${params}`);
    kb.events = append ? kb.events.concat(data.events) : data.events;
    kb.hasMore = data.hasMore;
    if (!append) { kb.topPlayers = data.topPlayers || []; kb.topKillers = data.topKillers; kb.topWeapons = data.topWeapons; kb.topVictims = data.topVictims; }
    renderEvents();
    renderTops();
  } catch (err) {
    $('kb-list').innerHTML = `<p class="kb-empty">${esc(err.message)}</p>`;
  } finally {
    $('kb-list').classList.remove('is-loading');
  }
}

function sideHtml(p, align) {
  const main = p.main || (p.gear && p.gear.main);
  const it = parseItem(main);
  const text = `<span class="kb-who">
      <span class="kb-name">${esc(p.name)}</span>
      <span class="kb-guild">${esc(p.guild || 'No guild')}${p.alliance ? ` [${esc(p.alliance)}]` : ''}</span>
      <span class="kb-meta">${it ? esc(it.name) : 'Unknown weapon'} · IP <span class="num">${fmtNum(p.ip)}</span></span>
    </span>`;
  const tile = itemTile(main, 'Weapon');
  return `<span class="kb-side-${align}">${align === 'l' ? tile + text : text + tile}</span>`;
}

// Under an assist row (our member shown on the left): who actually got the
// kill, and any other members who helped.
function killedByLine(e) {
  const k = e.killer;
  const others = (e.assists || []).filter((n) => !e.helper || n !== e.helper.name);
  const with_ = others.length ? ` · with ${others.slice(0, 3).map(esc).join(', ')}${others.length > 3 ? ` +${others.length - 3}` : ''}` : '';
  return `<span class="kb-with">Killed by <strong>${esc(k.name)}</strong>${k.guild ? ` (${esc(k.guild)})` : ''}${with_}</span>`;
}

// "Assisted by A, B, C +2" under a row, for guild members who helped.
function assistLine(names) {
  if (!names || !names.length) return '';
  const shown = names.slice(0, 4).map(esc).join(', ');
  return `<span class="kb-with">Assisted by ${shown}${names.length > 4 ? ` +${names.length - 4}` : ''}</span>`;
}

function renderEvents() {
  const list = $('kb-list');
  if (!kb.events.length) {
    const s = kb.summary || {};
    list.innerHTML = `<p class="kb-empty">${s.stored ? 'Nothing matches these filters.' : "No kills saved yet. The server checks Albion's feed every 30 seconds, so they'll start showing up shortly."}</p>`;
  } else {
    const openId = currentKillId();
    list.innerHTML = kb.events.map((e) => `
      <a class="kb-row is-${e.kind}${String(e.id) === openId ? ' is-open' : ''}" href="#kill-${e.id}" aria-label="${esc(e.kind === 'assist' && e.helper ? `${e.helper.name} helped kill ${e.victim.name}, killed by ${e.killer.name}, ${fmtNum(e.fame)} fame` : `${e.killer.name} killed ${e.victim.name}, ${fmtNum(e.fame)} fame${e.assists && e.assists.length ? `, assisted by ${e.assists.join(', ')}` : ''}`)}">
        <span class="kb-when"><span class="num">${fmtWhen(e.ts)}</span><span>${plural(e.players, 'player')}</span></span>
        ${sideHtml(e.kind === 'assist' && e.helper ? e.helper : e.killer, 'l')}
        <span class="kb-arrow" aria-hidden="true"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg><span>${e.kind}</span></span>
        ${sideHtml(e.victim, 'r')}
        <span class="kb-fame"><span class="kb-fame-v">${fmtNum(e.fame)}</span><span>kill fame</span></span>
        ${e.kind === 'assist' ? killedByLine(e) : assistLine(e.assists)}
      </a>`).join('');
  }
  $('kb-more').hidden = !kb.hasMore;
}

function renderTops() {
  const box = (title, items, fmt) => `
    <h2 class="kb-h2">${title}</h2>
    ${items && items.length ? `<div class="kb-bars">${items.map((t) => `
      <div class="kb-bar-row"><span class="kb-bar-name">${esc(fmt ? fmt(t.name) : t.name)}</span>
        <span class="kb-bar"><span style="width:${Math.round((t.count / items[0].count) * 100)}%"></span></span>
        <span class="num">${t.count}</span></div>`).join('')}</div>` : '<p class="kb-empty-sm">Nothing yet for these filters.</p>'}`;
  // Members by final blows, with assists alongside (both bars on one scale).
  const players = (list) => {
    const max = Math.max(1, ...(list || []).map((p) => p.kills + p.assists));
    return `
    <div class="kb-h2-row"><h2 class="kb-h2">Top players</h2><span class="kb-legend"><span class="kb-key is-kill"></span>Kills <span class="kb-key is-assist"></span>Assists</span></div>
    ${list && list.length ? `<div class="kb-bars">${list.map((p) => `
      <div class="kb-bar-row kb-bar-row-ka" title="${esc(`${p.name}: ${plural(p.kills, 'kill')}, ${plural(p.assists, 'assist')}`)}"><span class="kb-bar-name">${esc(p.name)}</span>
        <span class="kb-bar kb-bar-split"><span class="is-kill" style="width:${(p.kills / max) * 100}%"></span><span class="is-assist" style="width:${(p.assists / max) * 100}%"></span></span>
        <span class="num">${p.kills}</span><span class="num kb-dim">${p.assists}</span></div>`).join('')}</div>` : '<p class="kb-empty-sm">Nothing yet for these filters.</p>'}`;
  };
  const deathsOnly = kb.kind === 'death';
  $('kb-top-people').innerHTML = deathsOnly ? box('Died most', kb.topVictims) : players(kb.topPlayers);
  $('kb-top-weapons').innerHTML = box('Weapons that got kills', kb.topWeapons, weaponNameFromBase);
  $('kb-top-weapons').hidden = deathsOnly;
}

/* ---------- kill detail ---------- */
const GEAR_GRID = [['bag', 'Bag'], ['head', 'Head'], ['cape', 'Cape'], ['main', 'Weapon'], ['chest', 'Chest'], ['off', 'Off-hand'], ['potion', 'Potion'], ['shoes', 'Shoes'], ['food', 'Food']];
function gearGrid(p) {
  return `<div class="kb-gear">${GEAR_GRID.map(([k, l]) => itemTile(p.gear[k], l, 46)).join('')}</div>
    ${p.gear.mount ? `<div class="kb-mount">${itemTile(p.gear.mount, 'Mount', 46)}<span>${esc(parseItem(p.gear.mount).name)}</span></div>` : ''}`;
}

function currentKillId() {
  const m = location.hash.match(/^#kill-(\d+)$/);
  return m ? m[1] : null;
}

async function renderDetail() {
  const el = $('kb-detail');
  const id = currentKillId();
  if (!id) {
    el.innerHTML = '<h2 class="kb-h2">Kill detail</h2><p class="kb-empty-sm">Pick a kill or death to see both players\' full gear.</p>';
    return;
  }
  el.innerHTML = '<h2 class="kb-h2">Kill detail</h2><p class="kb-empty-sm">Loading…</p>';
  try {
    const e = await api(`/api/killboard/events/${encodeURIComponent(id)}`);
    if (currentKillId() !== id) return;
    el.innerHTML = `
      <h2 class="kb-h2">${({ kill: 'Our kill', death: 'Our death', assist: 'Our assist' })[e.kind] || 'Kill'}</h2>
      <div class="kb-detail-sides">
        <div class="kb-detail-side">
          <strong>${esc(e.killer.name)}</strong>
          <span class="kb-guild">${esc(e.killer.guild || 'No guild')} · IP <span class="num">${fmtNum(e.killer.ip)}</span></span>
          ${gearGrid(e.killer)}
        </div>
        <div class="kb-detail-side">
          <strong>${esc(e.victim.name)}</strong>
          <span class="kb-guild">${esc(e.victim.guild || 'No guild')} · IP <span class="num">${fmtNum(e.victim.ip)}</span></span>
          ${gearGrid(e.victim)}
        </div>
      </div>
      <p class="kb-empty-sm">${fmtWhen(e.ts)} · <span class="num">${fmtNum(e.fame)}</span> kill fame · ${plural(e.players, 'player')} involved</p>
      ${e.helpers && e.helpers.length ? `<div class="kb-helpers"><span class="kb-kicker">Helped</span>${e.helpers.map((h) => `<span${h.ours || h.guild === 'Rise Of Dahalo' ? ' class="is-ours"' : ''}>${esc(h.name)}${h.guild ? ` <span class="kb-guild">(${esc(h.guild)})</span>` : ''}</span>`).join('')}</div>` : ''}
      ${e.battleId ? `<a class="kb-link" href="#battle-${e.battleId}">Open this fight on the Battleboard</a>` : ''}`;
    // On phones the detail sits under the long feed, so bring it into view.
    if (window.matchMedia('(max-width: 900px)').matches) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    el.innerHTML = `<h2 class="kb-h2">Kill detail</h2><p class="kb-empty-sm">${esc(err.message)}</p>`;
  }
}

/* ---------- battles ---------- */
async function loadBattles() {
  const tbody = $('kb-battle-list');
  tbody.innerHTML = '<tr><td colspan="6" class="kb-empty">Loading battles from Albion…</td></tr>';
  try {
    const data = await api('/api/killboard/battles');
    kb.battles = data.battles || [];
    kb.battlesStale = Boolean(data.stale);
    renderBattles();
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="6" class="kb-empty">${esc(err.message)}</td></tr>`;
  }
}

function renderBattles() {
  const minPlayers = Number(kb.battleSize) || 0;
  const list = kb.battles.filter((b) => b.players >= minPlayers && (kb.battleKills !== '1' || b.ours.kills > 0));
  const openId = currentBattleId();
  $('kb-battle-list').innerHTML = list.length
    ? list.map((b) => `
      <tr class="kb-brow${String(b.id) === openId ? ' is-open' : ''}" data-battle="${b.id}">
        <td><a class="kb-link-row" href="#battle-${b.id}"><span class="num">${b.start ? fmtWhen(b.start) : '—'}</span><span class="kb-sub">${fmtDuration(b.durationSec)}</span></a></td>
        <td class="num">${b.players}</td>
        <td class="num">${b.kills}</td>
        <td class="num">${fmtBig(b.fame)}</td>
        <td class="kb-top-guilds">${b.topGuilds.map((g) => `${esc(g.name)} ${g.kills}/${g.deaths}`).join(', ')}</td>
        <td class="num kb-ours"><strong>${plural(b.ours.kills, 'kill')} · ${plural(b.ours.deaths, 'death')}</strong><span class="kb-sub">${b.ours.players} of us · ${fmtNum(b.ours.fame)} fame</span></td>
      </tr>`).join('')
    : `<tr><td colspan="6" class="kb-empty">${kb.battles.length ? 'No fights match these filters.' : 'No recent battles found for the guild.'}</td></tr>`;
  if (kb.battlesStale) $('kb-status').textContent = "Albion's servers aren't answering — showing the last battles we fetched.";
}

function currentBattleId() {
  const m = location.hash.match(/^#battle-(\d+)$/);
  return m ? m[1] : null;
}

async function renderReport() {
  const el = $('kb-report');
  const id = currentBattleId();
  if (!id) { el.hidden = true; el.innerHTML = ''; return; }
  el.hidden = false;
  el.innerHTML = '<h2 class="kb-h2">Battle report</h2><p class="kb-empty-sm">Loading the fight from Albion…</p>';
  el.scrollIntoView({ behavior: 'smooth', block: 'start' });
  try {
    const r = await api(`/api/killboard/battles/${encodeURIComponent(id)}`);
    if (currentBattleId() !== id) return;
    const stat = (l, v, a) => `<div class="kb-stat"><span class="kb-kicker">${l}</span><span class="kb-stat-v${a ? ' is-accent' : ''}">${v}</span></div>`;
    el.innerHTML = `
      <div class="kb-report-head">
        <h2 class="kb-h2 kb-h2-lg">Battle report · ${r.start ? fmtWhen(r.start) : ''}</h2>
        <a class="kb-link" href="#battles">Close</a>
      </div>
      <div class="kb-stats-inline">${stat('Duration', fmtDuration(r.durationSec))}${stat('Players', r.players)}${stat('Kills', r.kills)}${stat('Total fame', fmtBig(r.fame), true)}</div>
      <div class="kb-report-cols">
        <div class="kb-report-main">
          <h3 class="kb-h3">Guilds by fame earned</h3>
          <div class="kb-table-wrap"><table class="kb-table">
            <thead><tr><th scope="col">Guild</th><th scope="col">Alliance</th><th scope="col" class="num">Kills</th><th scope="col" class="num">Deaths</th><th scope="col" class="num">Fame</th></tr></thead>
            <tbody>${r.guilds.slice(0, 25).map((g) => `<tr class="${g.name === 'Rise Of Dahalo' ? 'is-ours' : ''}"><td><strong>${esc(g.name)}</strong></td><td class="kb-sub">${esc(g.alliance || '—')}</td><td class="num">${g.kills}</td><td class="num">${g.deaths}</td><td class="num">${fmtNum(g.fame)}</td></tr>`).join('')}</tbody>
          </table></div>
          ${r.guilds.length > 25 ? `<p class="kb-empty-sm">…and ${r.guilds.length - 25} more guilds.</p>` : ''}
        </div>
        <div class="kb-report-side">
          <h3 class="kb-h3">Our players in this fight</h3>
          ${r.ourPlayers.length ? r.ourPlayers.map((p) => `<div class="kb-our-player"><strong>${esc(p.name)}</strong><span>${plural(p.kills, 'kill')} · ${plural(p.deaths, 'death')} · <span class="num">${fmtNum(p.fame)}</span> fame</span></div>`).join('') : '<p class="kb-empty-sm">None of our players are listed in this fight.</p>'}
        </div>
      </div>
      <h3 class="kb-h3">Every kill in this fight (${r.killList.length})</h3>
      <div class="kb-list kb-list-compact">${r.killList.map((e) => `
        <div class="kb-row is-${e.kind}">
          <span class="kb-when"><span class="num">${new Date(e.ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span></span>
          ${sideHtml(e.killer, 'l')}
          <span class="kb-arrow" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg></span>
          ${sideHtml(e.victim, 'r')}
          <span class="kb-fame"><span class="kb-fame-v">${fmtNum(e.fame)}</span></span>
        </div>`).join('') || `<p class="kb-empty-sm">${r.killListFailed ? "Albion's servers didn't send the kill list this time. Close the report and open it again in a minute." : "Albion didn't return the kill list for this fight."}</p>`}</div>`;
  } catch (err) {
    el.innerHTML = `<div class="kb-report-head"><h2 class="kb-h2">Battle report</h2><a class="kb-link" href="#battles">Close</a></div><p class="kb-empty-sm">${esc(err.message)}</p>`;
  }
}

/* ---------- views / routing ---------- */
function viewFromHash() {
  return /^#battle/.test(location.hash) ? 'battles' : 'kills';
}

function syncChips() {
  document.querySelectorAll('[data-kind]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.kind === kb.kind)));
  document.querySelectorAll('[data-range]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.range === kb.range)));
  document.querySelectorAll('[data-bkills]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.bkills === kb.battleKills)));
  document.querySelectorAll('[data-bsize]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.bsize === kb.battleSize)));
}

let battlesLoaded = false;
function route() {
  const view = viewFromHash();
  $('kb-kill-view').hidden = view !== 'kills';
  $('kb-battle-view').hidden = view !== 'battles';
  $('kb-title').textContent = view === 'battles' ? 'Battleboard' : 'Killboard';
  $('kb-tab-kills').setAttribute('aria-selected', String(view === 'kills'));
  $('kb-tab-battles').setAttribute('aria-selected', String(view === 'battles'));
  if (view === 'battles') {
    if (!battlesLoaded) { battlesLoaded = true; loadBattles(); } else renderBattles();
    renderReport();
  } else {
    document.querySelectorAll('.kb-row').forEach((r) => r.classList.toggle('is-open', r.getAttribute('href') === location.hash));
    renderDetail();
  }
}

async function init() {
  await window.SITE_AUTH_READY;
  let summary;
  try {
    summary = await api('/api/killboard/summary');
  } catch (err) {
    $('kb-loading-view').style.display = 'none';
    $('gate-message').style.display = '';
    return;
  }
  kb.summary = summary;
  $('kb-loading-view').style.display = 'none';
  $('kb-app').style.display = '';
  renderStats();
  syncChips();

  document.querySelectorAll('[data-kind]').forEach((b) => b.addEventListener('click', () => { kb.kind = b.dataset.kind; syncChips(); loadEvents(); }));
  document.querySelectorAll('[data-range]').forEach((b) => b.addEventListener('click', () => { kb.range = b.dataset.range; syncChips(); loadEvents(); }));
  document.querySelectorAll('[data-bkills]').forEach((b) => b.addEventListener('click', () => { kb.battleKills = b.dataset.bkills; syncChips(); renderBattles(); }));
  document.querySelectorAll('[data-bsize]').forEach((b) => b.addEventListener('click', () => { kb.battleSize = b.dataset.bsize; syncChips(); renderBattles(); }));
  document.querySelectorAll('.kb-tab').forEach((b) => b.addEventListener('click', () => { location.hash = b.dataset.view === 'battles' ? '#battles' : '#kills'; }));
  let searchTimer = null;
  $('kb-search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { kb.q = e.target.value.trim(); loadEvents(); }, 300);
  });
  $('kb-more').addEventListener('click', () => loadEvents({ append: true }));
  // Whole battle rows are clickable (the date cell holds the real link for keyboards).
  $('kb-battle-list').addEventListener('click', (e) => {
    const row = e.target.closest('tr[data-battle]');
    if (row && !e.target.closest('a')) location.hash = `#battle-${row.dataset.battle}`;
  });
  window.addEventListener('hashchange', route);

  await loadEvents();
  route();

  // Refresh the totals and the feed every minute (the server polls Albion
  // on the same schedule). The feed only refreshes when no filter paging
  // is in progress, so "Load older" results aren't thrown away.
  setInterval(async () => {
    try { kb.summary = await api('/api/killboard/summary'); renderStats(); } catch { /* keep the last one */ }
    if (viewFromHash() === 'kills' && kb.events.length <= 100) loadEvents();
  }, 60000);
}

init();
