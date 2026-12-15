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
  summary: null,
};

const $ = (id) => document.getElementById(id);
function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function plural(n, w) { return `${n} ${w}${n === 1 ? '' : 's'}`; }
function fmtNum(n) { return Math.round(Number(n) || 0).toLocaleString('en-US'); }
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
function itemTile(gear, label, size = 44, count = 0) {
  const it = parseItem(gear);
  if (!it) return `<span class="kb-tile is-empty" style="--s:${size}px" title="${esc(label)}: empty"><span>${esc(label)}</span></span>`;
  return `<span class="kb-tile" style="--s:${size}px" title="${esc(it.name)} ${esc(it.tier)}">
    <img src="https://render.albiononline.com/v1/item/${encodeURIComponent(it.type)}.png?quality=${it.quality}" alt="${esc(it.name)}" loading="lazy" onerror="this.remove()">
    ${count > 1 ? `<span class="kb-count">${count}</span>` : ''}</span>`;
}

/* ---------- fame & silver ---------- */
const ICON_FAME = '<svg class="kb-ico" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12 2l2.9 6.2 6.8.8-5 4.7 1.3 6.7L12 17.1l-6 3.3 1.3-6.7-5-4.7 6.8-.8z"/></svg>';
const ICON_SILVER = '<svg class="kb-ico" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9.5" fill="currentColor"/><circle cx="12" cy="12" r="6.2" fill="none" stroke="rgba(0,0,0,0.28)" stroke-width="1.6"/><path d="M9.2 8.6a5 5 0 0 1 4.6-1" fill="none" stroke="rgba(255,255,255,0.7)" stroke-width="1.4" stroke-linecap="round"/></svg>';
// Silver (estimated loss) above kill fame, full numbers, used in the feed and the pop-up.
function valueLines(e) {
  const silver = typeof e.lost === 'number' && e.lost > 0
    ? `<span class="kb-silver" title="Estimated market value of everything ${esc(e.victim.name)} lost">${fmtNum(e.lost)} ${ICON_SILVER}<span class="sr-only"> silver</span></span>`
    : '';
  return `${silver}<span class="kb-famev" title="Kill fame">${fmtNum(e.fame)} ${ICON_FAME}<span class="sr-only"> kill fame</span></span>`;
}

/* ---------- header stats ---------- */
// Only the status line now (the totals strip was removed).
function renderStatus() {
  const s = kb.summary || {};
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
    renderEvents();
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

// Players in the fight: the battle's total when the kill is part of one
// (Albion lists at most 4 participants per kill), otherwise the kill's
// participants plus the victim.
function playerCount(e) {
  return e.battlePlayers || (Number(e.players) || 1) + 1;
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
        <span class="kb-when"><span class="num">${fmtWhen(e.ts)}</span><span>${plural(playerCount(e), 'player')}</span></span>
        ${sideHtml(e.kind === 'assist' && e.helper ? e.helper : e.killer, 'l')}
        <span class="kb-arrow" aria-hidden="true"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg><span>${e.kind}</span></span>
        ${sideHtml(e.victim, 'r')}
        <span class="kb-fame">${valueLines(e)}</span>
        ${e.kind === 'assist' ? killedByLine(e) : assistLine(e.assists)}
      </a>`).join('');
  }
  $('kb-more').hidden = !kb.hasMore;
}

/* ---------- kill detail ---------- */
const GEAR_GRID = [['bag', 'Bag'], ['head', 'Head'], ['cape', 'Cape'], ['main', 'Weapon'], ['chest', 'Chest'], ['off', 'Off-hand'], ['potion', 'Potion'], ['shoes', 'Shoes'], ['food', 'Food']];
// 3×3 like the game's equipment screen, with the mount centred under the shoes.
function gearGrid(p) {
  const gear = p.gear || {};
  const stack = (g) => (g ? Number(String(g).split(':')[2]) || 0 : 0);
  return `<div class="kb-gear">${GEAR_GRID.map(([k, l]) => itemTile(gear[k], l, 46, stack(gear[k]))).join('')}${gear.mount ? `<span class="kb-gear-mount">${itemTile(gear.mount, 'Mount', 46)}</span>` : ''}</div>`;
}

// On an assist, the member shown in the killer's place (most damage, or
// most healing in a support-only fight). Older saves may lack full gear.
function leadMember(e) {
  const ours = (e.helpers || []).filter((h) => h.ours || h.guild === 'Rise Of Dahalo');
  if (!ours.length) return null;
  const h = ours.slice().sort((a, b) => (b.damage - a.damage) || (b.healing - a.healing))[0];
  return { ...h, gear: h.gear || (h.main ? { main: h.main } : {}) };
}

function currentKillId() {
  const m = location.hash.match(/^#kill-(\d+)$/);
  return m ? m[1] : null;
}

let modalReturnFocus = null;
function openModal(wide = false) {
  const m = $('kb-modal');
  m.querySelector('.kb-modal-card').classList.toggle('is-wide', wide);
  if (m.hidden) {
    modalReturnFocus = document.activeElement;
    m.hidden = false;
    document.body.classList.add('kb-modal-open');
    $('kb-modal-close').focus();
  }
}
function closeModal() {
  const m = $('kb-modal');
  if (m.hidden) return;
  m.hidden = true;
  document.body.classList.remove('kb-modal-open');
  if (modalReturnFocus && modalReturnFocus.focus) modalReturnFocus.focus();
}
// Closing goes back to the plain feed address without adding a history entry.
function dismissDetail() {
  history.replaceState(null, '', viewFromHash() === 'battles' ? '#battles' : '#kills');
  route();
}

const KIND_LABEL = { kill: 'Kill', death: 'Death', assist: 'Assist' };
const PARTICIPANTS_SHOWN = 5;

function detailSide(p, role) {
  return `<div class="kb-detail-side">
    <span class="kb-kicker">${role}</span>
    <strong class="kb-detail-name">${esc(p.name)}</strong>
    <span class="kb-guild">${esc(p.guild || 'No guild')}${p.alliance ? ` [${esc(p.alliance)}]` : ''} · IP <span class="num">${fmtNum(p.ip)}</span></span>
    ${gearGrid(p)}
  </div>`;
}

// Everyone else who took part, up to 5. On an assist the member shown on
// the left is left out and the actual killer comes first, in bold.
function participantsLine(e, lead) {
  let people = (e.helpers || []).slice().sort((a, b) => (b.damage + b.healing) - (a.damage + a.healing));
  if (lead) people = [{ name: e.killer.name, isKiller: true }, ...people.filter((h) => h.name !== lead.name)];
  if (!people.length) return '';
  const shown = people.slice(0, PARTICIPANTS_SHOWN);
  const total = Math.max(people.length, (e.players || 1) - 1);
  const more = total - shown.length;
  return `<p class="kb-participants">${shown.map((h) => h.isKiller ? `<strong class="kb-participant-killer">${esc(h.name)}</strong>` : `<span${!lead && (h.ours || h.guild === 'Rise Of Dahalo') ? ' class="is-ours"' : ''}>${esc(h.name)}</span>`).join(', ')}${more > 0 ? ` <span class="kb-guild">+${more} more</span>` : ''}</p>`;
}

function inventoryGrid(items) {
  if (!items.length) return '<p class="kb-empty-sm">Empty inventory.</p>';
  return `<div class="kb-inventory">${items.map((s) => {
    const [type, quality, count] = String(s).split(':');
    return itemTile(`${type}:${quality}`, 'Item', 46, Number(count) || 1);
  }).join('')}</div>`;
}

// "Post this" channel picker (poster only). The last choice is remembered
// on this browser; otherwise it starts on the automatic posts' channel.
let postChannels = null;
const POST_CHANNEL_KEY = 'kb-post-channel';
async function fillPostChannels() {
  const sel = $('kb-post-channel');
  if (!sel) return;
  try {
    if (!postChannels) postChannels = await api('/api/killboard/post-channels');
  } catch (err) {
    sel.innerHTML = '<option value="">Channels unavailable</option>';
    return;
  }
  let saved = '';
  try { saved = localStorage.getItem(POST_CHANNEL_KEY) || ''; } catch { /* private mode */ }
  const chosen = postChannels.channels.some((c) => c.id === saved) ? saved : (postChannels.defaultId || '');
  let group = null;
  const parts = [];
  for (const c of postChannels.channels) {
    if (c.category !== group) {
      if (group !== null) parts.push('</optgroup>');
      group = c.category;
      parts.push(`<optgroup label="${esc(group || 'No category')}">`);
    }
    parts.push(`<option value="${esc(c.id)}"${c.id === chosen ? ' selected' : ''}>#${esc(c.name)}${c.id === postChannels.defaultId ? ' (default)' : ''}</option>`);
  }
  if (group !== null) parts.push('</optgroup>');
  sel.innerHTML = parts.join('') || '<option value="">No channel the bot can post in</option>';
  sel.addEventListener('change', () => { try { localStorage.setItem(POST_CHANNEL_KEY, sel.value); } catch { /* ignore */ } });
}

async function postKill(btn) {
  const status = $('kb-post-status');
  btn.disabled = true;
  btn.textContent = 'Posting…';
  status.textContent = '';
  try {
    const sel = $('kb-post-channel');
    const res = await fetch(`/api/killboard/events/${encodeURIComponent(btn.dataset.id)}/post`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelId: sel && sel.value ? sel.value : undefined }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    btn.textContent = 'Posted';
    status.textContent = `in #${data.channelName}`;
  } catch (err) {
    btn.disabled = false;
    btn.textContent = 'Post this';
    status.textContent = err.message;
  }
}

async function renderDetail() {
  const el = $('kb-detail');
  const id = currentKillId();
  if (!id) { closeModal(); return; }
  openModal();
  el.innerHTML = '<h2 class="kb-h2" id="kb-modal-title">Loading…</h2>';
  try {
    const e = await api(`/api/killboard/events/${encodeURIComponent(id)}`);
    if (currentKillId() !== id) return;
    const lead = e.kind === 'assist' ? leadMember(e) : null;
    el.innerHTML = `
      <div class="kb-detail-head">
        <h2 class="kb-h2 kb-h2-lg kb-kind-${e.kind}" id="kb-modal-title">${KIND_LABEL[e.kind] || 'Kill'}</h2>
        <span class="kb-empty-sm">${fmtWhen(e.ts)}</span>
      </div>
      <div class="kb-detail-sides">
        ${lead ? detailSide(lead, 'Guild member') : detailSide(e.killer, 'Killer')}
        <span class="kb-detail-mid">
          <span class="kb-famev" title="Kill fame">${fmtNum(e.fame)} ${ICON_FAME}<span class="sr-only"> kill fame</span></span>
          <span class="kb-detail-arrow kb-kind-${e.kind}" aria-hidden="true"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg></span>
          ${typeof e.lost === 'number' && e.lost > 0 ? `<span class="kb-silver" title="Estimated market value of the gear and inventory">${fmtNum(e.lost)} ${ICON_SILVER}<span class="sr-only"> silver</span></span>` : ''}
        </span>
        ${detailSide(e.victim, 'Victim')}
      </div>
      ${participantsLine(e, lead) ? `<h3 class="kb-h3">Participants</h3>${participantsLine(e, lead)}` : ''}
      <h3 class="kb-h3">${esc(e.victim.name)}'s inventory</h3>
      <div id="kb-inv"><p class="kb-empty-sm">Loading from Albion…</p></div>
      ${window.SITE_AUTH && window.SITE_AUTH.killboardPost ? `<div class="kb-detail-actions">
        <button type="button" class="kb-chip kb-post" id="kb-post" data-id="${e.id}">Post this</button>
        <label class="kb-post-to"><span>in</span><select id="kb-post-channel" aria-label="Channel to post in"><option value="">Loading channels…</option></select></label>
        <span class="kb-empty-sm" id="kb-post-status" role="status"></span></div>` : ''}`;
    const postBtn = $('kb-post');
    if (postBtn) {
      postBtn.addEventListener('click', () => postKill(postBtn));
      fillPostChannels();
    }
    try {
      const inv = await api(`/api/killboard/events/${encodeURIComponent(id)}/inventory`);
      if (currentKillId() === id && $('kb-inv')) $('kb-inv').innerHTML = inventoryGrid(inv.items);
    } catch (err) {
      if (currentKillId() === id && $('kb-inv')) $('kb-inv').innerHTML = `<p class="kb-empty-sm">${esc(err.message)}</p>`;
    }
  } catch (err) {
    el.innerHTML = `<h2 class="kb-h2" id="kb-modal-title">Couldn't open this kill</h2><p class="kb-empty-sm">${esc(err.message)}</p>`;
  }
}

/* ---------- battles ---------- */
async function loadBattles() {
  const box = $('kb-battle-events');
  box.innerHTML = '<section class="kb-panel"><p class="kb-empty">Loading the battleboard…</p></section>';
  try {
    kb.pvp = await api('/api/killboard/battles');
    renderBattles();
  } catch (err) {
    box.innerHTML = `<section class="kb-panel"><p class="kb-empty">${esc(err.message)}</p></section>`;
  }
}

function battleRows(battles, openId) {
  return battles.map((b) => `
    <tr class="kb-brow${String(b.id) === openId ? ' is-open' : ''}" data-battle="${b.id}">
      <td><a class="kb-link-row" href="#battle-${b.id}"><span class="num">${b.start ? new Date(b.start).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) : '—'}</span><span class="kb-sub">${fmtDuration(b.durationSec)}</span></a></td>
      <td class="num">${fmtNum(b.players)}</td>
      <td class="num">${fmtNum(b.kills)}</td>
      <td class="num">${fmtNum(b.fame)}</td>
      <td class="kb-top-guilds">${b.topGuilds.map((g) => `${esc(g.name)} ${g.kills}/${g.deaths}`).join(', ')}</td>
      <td class="num kb-ours"><strong>${plural(b.ours.kills, 'kill')} · ${plural(b.ours.deaths, 'death')}</strong><span class="kb-sub">${b.ours.players} of us · ${fmtNum(b.ours.fame)} fame</span></td>
    </tr>`).join('');
}

// One panel per PVP event: name, start, our totals, then its battles.
function renderBattles() {
  const data = kb.pvp || { events: [] };
  const openId = currentBattleId();
  const box = $('kb-battle-events');
  if (!data.events.length) {
    box.innerHTML = `<section class="kb-panel"><p class="kb-empty">No PVP events with a start time in the last ${14} days.</p></section>`;
    return;
  }
  const firstScan = !data.scannedAt;
  box.innerHTML = data.events.map((ev) => {
    const t = ev.totals;
    const when = `${new Date(ev.start).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })}, ${new Date(ev.start).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}–${new Date(ev.end).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
    const summary = t.battles
      ? `${plural(t.battles, 'battle')} · <span class="kb-kind-kill">${plural(t.kills, 'kill')}</span> · <span class="kb-kind-death">${plural(t.deaths, 'death')}</span> · ${fmtNum(t.fame)} fame · up to ${t.maxPlayers} of us`
      : (ev.inProgress ? 'In progress — battles show up as Albion records them.' : (firstScan ? 'Looking for battles…' : 'No battles found in this window.'));
    return `<section class="kb-panel kb-pvp-event">
      <div class="kb-pvp-head">
        <div><h2 class="kb-h2">${esc(ev.title)}</h2><span class="kb-sub kb-pvp-when">${esc(when)}${ev.inProgress ? ' · <strong class="kb-live">live</strong>' : ''}</span></div>
        <span class="kb-pvp-sum">${summary}</span>
      </div>
      ${t.battles ? `<div class="kb-table-wrap"><table class="kb-table">
        <thead><tr><th scope="col">Start</th><th scope="col" class="num">Players</th><th scope="col" class="num">Kills</th><th scope="col" class="num">Total fame</th><th scope="col">Top guilds (kills/deaths)</th><th scope="col" class="num">Rise Of Dahalo</th></tr></thead>
        <tbody>${battleRows(ev.battles, openId)}</tbody>
      </table></div>` : ''}
    </section>`;
  }).join('');
}

function currentBattleId() {
  const m = location.hash.match(/^#battle-(\d+)$/);
  return m ? m[1] : null;
}

// ── Battle report (pop-up), after albionzvz.com's battle pages ──────────
const REP_COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
const ROLE_LABEL = { tank: 'Tank', support: 'Support', healer: 'Healer', dps: 'DPS', battlemount: 'Battle mount' };
const REP_PAGE = 15;
const rep = { data: null, playersSort: 'kills', playersDir: -1, playersPage: 0, killsPage: 0, timelineBy: 'side', matrixBy: 'guild' };

function clock(ms) {
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function signed(n) {
  if (!n) return '<span class="kb-dim">0</span>';
  return `<span class="${n > 0 ? 'kb-pos' : 'kb-neg'}">${n > 0 ? '+' : '−'}${fmtNum(Math.abs(n))}</span>`;
}
function isOurs(guildId) { return rep.data && guildId === rep.data.ourGuildId; }

// Sides (alliances, or a guild without one) and guilds, by their key.
function sideName(key) {
  const s = rep.data.sides.find((x) => x.key === key);
  return s ? s.name : '—';
}
function guildName(id) {
  const g = rep.data.guilds.find((x) => x.id === id);
  return g ? g.name : '—';
}

function repTables() {
  const r = rep.data;
  const row = (x, nameCell, extra = '') => `<tr${x.ours ? ' class="is-ours"' : ''}>${nameCell}${extra}
      <td class="num">${fmtNum(x.players)}</td><td class="num kb-pos">${fmtNum(x.kills)}</td><td class="num kb-neg">${fmtNum(x.deaths)}</td>
      <td class="num">${x.avgIp ? fmtNum(x.avgIp) : '—'}</td><td class="num">${fmtNum(x.fame)}</td><td class="num">${signed(x.net)}</td></tr>`;
  const head = (first, extra = '') => `<thead><tr><th scope="col">${first}</th>${extra}<th scope="col" class="num">Players</th><th scope="col" class="num">Kills</th><th scope="col" class="num">Deaths</th><th scope="col" class="num" title="Average item power of the players seen in kills">Avg IP</th><th scope="col" class="num">Fame</th><th scope="col" class="num" title="Estimated silver killed minus silver lost">Net silver</th></tr></thead>`;
  const sides = r.sides.map((s) => ({ ...s, ours: s.key === `g:${r.ourGuildId}` || r.guilds.some((g) => g.id === r.ourGuildId && s.key === `a:${g.allianceId}`) }));
  return `<div class="kb-rep-grid2">
    <div class="kb-table-wrap kb-rep-box"><table class="kb-table">${head('Alliance')}<tbody>
      ${sides.map((s) => row(s, `<td><strong>${esc(s.name)}</strong>${s.isGuild ? ' <span class="kb-sub kb-inline">no alliance</span>' : ''}</td>`)).join('')}
    </tbody></table></div>
    <div class="kb-table-wrap kb-rep-box"><table class="kb-table">${head('Guild', '<th scope="col">Alliance</th>')}<tbody>
      ${r.guilds.map((g) => row({ ...g, ours: isOurs(g.id) }, `<td><strong>${esc(g.name)}</strong></td>`, `<td><span class="kb-sub kb-inline">${esc(g.alliance || '—')}</span></td>`)).join('')}
    </tbody></table></div>
  </div>`;
}

// Cumulative kills over the fight, one line per side or guild (top 7, the
// rest folded into "Others").
function repTimeline() {
  const r = rep.data;
  const bySide = rep.timelineBy === 'side';
  const keyOf = (k) => (bySide ? k.killerSide : k.killerGuildId);
  const nameOf = (key) => (bySide ? sideName(key) : guildName(key));
  const totals = new Map();
  for (const k of r.killList) totals.set(keyOf(k), (totals.get(keyOf(k)) || 0) + 1);
  const ranked = (bySide ? r.sides.map((s) => s.key) : r.guilds.map((g) => g.id))
    .filter((key) => totals.get(key))
    .sort((a, b) => totals.get(b) - totals.get(a));
  const shown = ranked.slice(0, 7);
  const series = shown.map((key, i) => ({ key, name: nameOf(key), color: REP_COLORS[i], pts: [] }));
  if (ranked.length > 7) series.push({ key: '__other', name: 'Others', color: '#8a8f98', pts: [] });
  const counts = new Map(series.map((s) => [s.key, 0]));
  for (const k of r.killList) {
    const key = shown.includes(keyOf(k)) ? keyOf(k) : '__other';
    const s = series.find((x) => x.key === key);
    if (!s) continue;
    counts.set(key, counts.get(key) + 1);
    s.pts.push({ t: k.t, n: counts.get(key), k });
  }
  const W = 820, H = 260, L = 40, R = 16, T = 14, B = 30;
  const dur = Math.max(r.durationSec * 1000, ...r.killList.map((k) => k.t), 1000);
  const maxN = Math.max(1, ...series.map((s) => counts.get(s.key)));
  const x = (t) => L + (t / dur) * (W - L - R);
  const y = (n) => H - B - (n / maxN) * (H - T - B);
  const step = Math.max(1, Math.ceil(maxN / 5));
  let grid = '';
  for (let n = 0; n <= maxN; n += step) grid += `<line x1="${L}" x2="${W - R}" y1="${y(n)}" y2="${y(n)}" class="kb-grid"/><text x="${L - 8}" y="${y(n) + 4}" text-anchor="end" class="kb-axis">${n}</text>`;
  for (const f of [0, 0.5, 1]) grid += `<text x="${x(dur * f)}" y="${H - 8}" text-anchor="${f === 0 ? 'start' : f === 1 ? 'end' : 'middle'}" class="kb-axis">${clock(dur * f)}</text>`;
  const lines = series.map((s) => {
    let d = `M${x(0)} ${y(0)}`;
    for (const p of s.pts) d += ` H${x(p.t).toFixed(1)} V${y(p.n).toFixed(1)}`;
    d += ` H${x(dur).toFixed(1)}`;
    const dots = s.pts.map((p) => `<circle cx="${x(p.t).toFixed(1)}" cy="${y(p.n).toFixed(1)}" r="4" fill="${s.color}" class="kb-dot"><title>${esc(`${s.name} · kill ${p.n} at ${clock(p.t)}: ${p.k.killer.name} killed ${p.k.victim.name} (${fmtNum(p.k.fame)} fame)`)}</title></circle>`).join('');
    return `<path d="${d}" fill="none" stroke="${s.color}" stroke-width="2"/>${dots}`;
  }).join('');
  const legend = series.map((s) => `<span class="kb-legend-item"><span class="kb-swatch" style="background:${s.color}"></span>${esc(s.name)} <strong>${counts.get(s.key)}</strong></span>`).join('');
  return `<div class="kb-rep-box">
    <div class="kb-rep-boxhead"><h3 class="kb-h3">Battle timeline</h3>
      <div class="kb-chips" role="group" aria-label="Lines by">${['side', 'guild'].map((v) => `<button type="button" class="kb-chip kb-chip-sm" data-rep="timeline" data-v="${v}" aria-pressed="${rep.timelineBy === v}">${v === 'side' ? 'Alliance' : 'Guild'}</button>`).join('')}</div></div>
    <p class="kb-empty-sm">Kills over the fight · ${plural(r.killList.length, 'kill')}. Hover a dot for the kill.</p>
    ${r.killList.length ? `<svg class="kb-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Cumulative kills over the fight">${grid}${lines}</svg><div class="kb-legend-row">${legend}</div>` : '<p class="kb-empty-sm">No kills recorded.</p>'}
  </div>`;
}

function repHighlights() {
  const h = rep.data.highlights;
  const card = (title, p, big, label, sub = '') => p ? `<div class="kb-rep-box kb-hl">
      <span class="kb-kicker">${title}</span>
      <strong class="kb-hl-name">${esc(p.name)}</strong>
      <span class="kb-sub">${p.alliance ? `[${esc(p.alliance)}] ` : ''}${esc(p.guild || 'No guild')}</span>
      ${gearGrid({ gear: p.gear || {} })}
      <span class="kb-hl-big">${big}</span><span class="kb-kicker">${label}</span>${sub}
    </div>` : '';
  return `<div class="kb-rep-hls">
    ${card('Most kills', h.mostKills, fmtNum(h.mostKills && h.mostKills.kills), 'kills')}
    ${card('Biggest fame death', h.biggestDeath, `<span class="kb-famev">${fmtNum(h.biggestDeath && h.biggestDeath.fame)} ${ICON_FAME}</span>`, 'fame lost', h.biggestDeath && h.biggestDeath.silver ? `<span class="kb-silver">${fmtNum(h.biggestDeath.silver)} ${ICON_SILVER}</span>` : '')}
    ${card('Highest IP', h.highestIp, fmtNum(h.highestIp && h.highestIp.ip), 'item power', h.highestIp ? `<span class="kb-sub">${h.highestIp.kills} / ${h.highestIp.deaths}</span>` : '')}
    ${card('Most kill fame', h.mostFame, `<span class="kb-famev">${fmtNum(h.mostFame && h.mostFame.fame)} ${ICON_FAME}</span>`, 'kill fame', h.mostFame ? `<span class="kb-sub">${h.mostFame.kills} / ${h.mostFame.deaths}</span>` : '')}
  </div>`;
}

function pager(kind, page, total) {
  const pages = Math.ceil(total / REP_PAGE);
  if (pages <= 1) return '';
  return `<div class="kb-pager"><button type="button" class="kb-chip kb-chip-sm" data-rep="${kind}-page" data-v="${page - 1}" ${page <= 0 ? 'disabled' : ''}>Previous</button>
    <span class="kb-sub kb-inline">${page * REP_PAGE + 1}–${Math.min(total, (page + 1) * REP_PAGE)} of ${total}</span>
    <button type="button" class="kb-chip kb-chip-sm" data-rep="${kind}-page" data-v="${page + 1}" ${page >= pages - 1 ? 'disabled' : ''}>Next</button></div>`;
}

function repPlayers() {
  const list = rep.data.playerList.slice();
  const k = rep.playersSort;
  list.sort((a, b) => (k === 'name' ? a.name.localeCompare(b.name) * -rep.playersDir : ((a[k] || 0) - (b[k] || 0)) * rep.playersDir) || b.kills - a.kills || a.name.localeCompare(b.name));
  const page = Math.min(rep.playersPage, Math.max(0, Math.ceil(list.length / REP_PAGE) - 1));
  const th = (key, label, cls = '') => `<th scope="col" class="${cls}" aria-sort="${k === key ? (rep.playersDir < 0 ? 'descending' : 'ascending') : 'none'}"><button type="button" class="kb-sort" data-rep="sort" data-v="${key}">${label}${k === key ? (rep.playersDir < 0 ? ' ↓' : ' ↑') : ''}</button></th>`;
  return `<div class="kb-rep-box"><h3 class="kb-h3">Players (${list.length})</h3>
    <div class="kb-table-wrap"><table class="kb-table">
      <thead><tr>${th('name', 'Name')}<th scope="col">Guild</th><th scope="col">Alliance</th><th scope="col">Role</th>${th('ip', 'Avg IP', 'num')}${th('kills', 'Kills', 'num')}${th('deaths', 'Deaths', 'num')}${th('fame', 'Fame', 'num')}</tr></thead>
      <tbody>${list.slice(page * REP_PAGE, (page + 1) * REP_PAGE).map((p) => `<tr${isOurs(p.guildId) ? ' class="is-ours"' : ''}>
        <td><strong>${esc(p.name)}</strong></td><td>${esc(p.guild || '—')}</td><td><span class="kb-sub kb-inline">${esc(p.alliance || '—')}</span></td>
        <td><span class="kb-sub kb-inline">${p.role ? ROLE_LABEL[p.role] : '—'}</span></td><td class="num">${p.ip ? fmtNum(p.ip) : '—'}</td>
        <td class="num kb-pos">${p.kills}</td><td class="num kb-neg">${p.deaths}</td><td class="num">${fmtNum(p.fame)}</td></tr>`).join('')}</tbody>
    </table></div>${pager('players', page, list.length)}</div>`;
}

function repKills() {
  const r = rep.data;
  const list = r.killList;
  const page = Math.min(rep.killsPage, Math.max(0, Math.ceil(list.length / REP_PAGE) - 1));
  const who = (p) => `<strong>${esc(p.name)}</strong>`;
  const guildCell = (p) => `<span class="kb-sub kb-inline">${p.alliance ? `[${esc(p.alliance)}] ` : ''}${esc(p.guild || '—')}</span>`;
  return `<div class="kb-rep-box"><h3 class="kb-h3">Kills (${list.length})</h3>
    <div class="kb-table-wrap"><table class="kb-table">
      <thead><tr><th scope="col">Time</th><th scope="col">Killer</th><th scope="col">Guild</th><th scope="col" class="num">IP</th><th scope="col">Victim</th><th scope="col">Guild</th><th scope="col" class="num">IP</th><th scope="col" class="num">Silver</th><th scope="col" class="num">Fame</th></tr></thead>
      <tbody>${list.slice(page * REP_PAGE, (page + 1) * REP_PAGE).map((k) => `<tr class="${isOurs(k.killerGuildId) ? 'is-kill-ours' : isOurs(k.victimGuildId) ? 'is-death-ours' : ''}">
        <td class="num">${clock(k.t)}<span class="kb-sub">${new Date(k.ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</span></td>
        <td>${who(k.killer)}</td><td>${guildCell(k.killer)}</td><td class="num">${k.killer.ip ? fmtNum(k.killer.ip) : '—'}</td>
        <td>${who(k.victim)}</td><td>${guildCell(k.victim)}</td><td class="num">${k.victim.ip ? fmtNum(k.victim.ip) : '—'}</td>
        <td class="num"><span class="kb-silver">${fmtNum(k.silver)}</span></td><td class="num"><span class="kb-famev">${fmtNum(k.fame)}</span></td></tr>`).join('')}</tbody>
    </table></div>${pager('kills', page, list.length)}</div>`;
}

// Deaths by role and composition, for the biggest guilds (by players).
function repRoles() {
  const r = rep.data;
  const guilds = r.guilds.filter((g) => r.composition[g.id] && r.composition[g.id].known).slice(0, 6);
  if (!guilds.length) return '';
  const totalPlayers = r.guilds.reduce((s, g) => s + g.players, 0) || 1;
  const totalKills = r.killList.length || 1;
  const roleCell = (role, c) => `<div class="kb-role${c.deaths ? '' : ' is-calm'}"><span class="kb-role-name">${ROLE_LABEL[role]}</span><span class="kb-role-deaths">${c.deaths}</span><span class="kb-sub">${c.players ? plural(c.players, 'player') : 'none seen'}${c.deaths ? '' : ' · no deaths'}</span></div>`;
  const deaths = guilds.map((g) => {
    const c = r.composition[g.id];
    return `<div class="kb-rep-guildroles"><div class="kb-rep-boxhead"><strong>${esc(g.name)}</strong><span class="kb-sub kb-inline">${plural(g.deaths, 'death')}</span></div>
      <div class="kb-roles">${r.roles.filter((role) => c.roles[role].players || c.roles[role].deaths).map((role) => roleCell(role, c.roles[role])).join('')}</div></div>`;
  }).join('');
  const comp = guilds.map((g, i) => {
    const c = r.composition[g.id];
    const share = Math.round((r.killList.filter((k) => k.killerGuildId === g.id).length / totalKills) * 100);
    return `<div class="kb-rep-box kb-comp${isOurs(g.id) ? ' is-ours' : ''}">
      <div class="kb-rep-boxhead"><strong>${esc(g.name)}</strong><span class="kb-sub kb-inline">#${i + 1}</span></div>
      <span class="kb-sub">${Math.round((g.players / totalPlayers) * 100)}% of players · ${plural(g.players, 'player')}${c.known < g.players ? ` (${c.known} seen in kills)` : ''}</span>
      <div class="kb-comp-roles">${r.roles.filter((role) => c.roles[role].players).map((role) => `<span><span class="kb-sub kb-inline">${ROLE_LABEL[role]}</span> <strong>${c.roles[role].players}</strong></span>`).join('')}</div>
      <span class="kb-hl-big">${share}%</span><span class="kb-kicker">kill share</span>
    </div>`;
  }).join('');
  return `<div class="kb-rep-box"><h3 class="kb-h3">Deaths by role</h3><p class="kb-empty-sm">Roles are guessed from each player's weapon (seen when they killed, helped or died).</p>${deaths}</div>
    <div><h3 class="kb-h3">Composition</h3><div class="kb-rep-comps">${comp}</div></div>`;
}

function repMatrix() {
  const r = rep.data;
  const byGuild = rep.matrixBy === 'guild';
  const cells = byGuild ? r.whoKilledWhom.guild : r.whoKilledWhom.side;
  const keys = (byGuild ? r.guilds.map((g) => g.id) : r.sides.map((s) => s.key)).slice(0, 8);
  const name = (k) => (byGuild ? guildName(k) : sideName(k));
  const cell = (a, b) => (cells[a] && cells[a][b] ? cells[a][b].kills : 0);
  const maxCell = Math.max(1, ...keys.flatMap((a) => keys.map((b) => cell(a, b))));
  return `<div class="kb-rep-box">
    <div class="kb-rep-boxhead"><h3 class="kb-h3">Who killed whom</h3>
      <div class="kb-chips" role="group" aria-label="Group by">${['guild', 'side'].map((v) => `<button type="button" class="kb-chip kb-chip-sm" data-rep="matrix" data-v="${v}" aria-pressed="${rep.matrixBy === v}">${v === 'side' ? 'Alliances' : 'Guilds'}</button>`).join('')}</div></div>
    <div class="kb-table-wrap"><table class="kb-table kb-matrix">
      <thead><tr><th scope="col">Killer ↓ · Victim →</th>${keys.map((k) => `<th scope="col" class="num">${esc(name(k))}</th>`).join('')}<th scope="col" class="num">Kills</th></tr></thead>
      <tbody>${keys.map((a) => `<tr><th scope="row">${esc(name(a))}</th>${keys.map((b) => { const v = cell(a, b); return `<td class="num"${v ? ` style="background:color-mix(in srgb, var(--healer) ${Math.round(10 + (v / maxCell) * 40)}%, transparent)"` : ''}>${v || '·'}</td>`; }).join('')}<td class="num"><strong>${keys.reduce((s, b) => s + cell(a, b), 0)}</strong></td></tr>`).join('')}
      <tr><th scope="row">Deaths</th>${keys.map((b) => `<td class="num"><strong>${keys.reduce((s, a) => s + cell(a, b), 0)}</strong></td>`).join('')}<td></td></tr></tbody>
    </table></div></div>`;
}

function renderReportBody() {
  const r = rep.data;
  const el = $('kb-rep-body');
  if (!el || !r) return;
  el.innerHTML = `${repTables()}${repTimeline()}${repHighlights()}${repPlayers()}${repKills()}${repRoles()}${repMatrix()}
    ${r.killListFailed ? `<p class="kb-empty-sm">Albion's servers didn't send every kill this time — close the report and open it again in a minute for the full list.</p>` : ''}`;
}

// The battle report opens in the same pop-up as a kill, made wider.
async function renderReport() {
  const el = $('kb-detail');
  const id = currentBattleId();
  if (!id) { closeModal(); return; }
  openModal(true);
  el.innerHTML = '<h2 class="kb-h2" id="kb-modal-title">Battle report</h2><p class="kb-empty-sm">Loading the fight from Albion…</p>';
  try {
    const r = await api(`/api/killboard/battles/${encodeURIComponent(id)}`);
    if (currentBattleId() !== id) return;
    Object.assign(rep, { data: r, playersSort: 'kills', playersDir: -1, playersPage: 0, killsPage: 0, timelineBy: 'side', matrixBy: 'guild' });
    const title = r.sides.slice(0, 3).map((s) => esc(s.name)).join(', ') + (r.sides.length > 3 ? ` +${r.sides.length - 3}` : '');
    el.innerHTML = `
      <div class="kb-detail-head kb-rep-head">
        <h2 class="kb-h2 kb-h2-lg" id="kb-modal-title">${title || 'Battle report'}</h2>
        <span class="kb-empty-sm">${r.start ? fmtWhen(r.start) : ''}${r.cluster ? ` · ${esc(r.cluster)}` : ''} · ${fmtDuration(r.durationSec)}</span>
      </div>
      <div class="kb-rep-chips"><span><strong>${fmtNum(r.players)}</strong> players</span><span><strong class="kb-pos">${fmtNum(r.kills)}</strong> kills</span><span><strong class="kb-famev">${fmtNum(r.fame)}</strong> fame</span></div>
      <div id="kb-rep-body" class="kb-rep-body"></div>`;
    renderReportBody();
  } catch (err) {
    el.innerHTML = `<h2 class="kb-h2" id="kb-modal-title">Battle report</h2><p class="kb-empty-sm">${esc(err.message)}</p>`;
  }
}

// Toggles, sorting and paging inside the report.
document.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-rep]');
  if (!b || !rep.data) return;
  const v = b.dataset.v;
  switch (b.dataset.rep) {
    case 'timeline': rep.timelineBy = v; break;
    case 'matrix': rep.matrixBy = v; break;
    case 'players-page': rep.playersPage = Math.max(0, Number(v)); break;
    case 'kills-page': rep.killsPage = Math.max(0, Number(v)); break;
    case 'sort':
      if (rep.playersSort === v) rep.playersDir *= -1; else { rep.playersSort = v; rep.playersDir = v === 'name' ? 1 : -1; }
      rep.playersPage = 0;
      break;
    default: return;
  }
  renderReportBody();
});

/* ---------- views / routing ---------- */
// The Battleboard is still preview-only (SITE_AUTH.battleboard).
function viewFromHash() {
  return /^#battle/.test(location.hash) && window.SITE_AUTH && window.SITE_AUTH.battleboard ? 'battles' : 'kills';
}

function syncChips() {
  document.querySelectorAll('[data-kind]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.kind === kb.kind)));
  document.querySelectorAll('[data-range]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.range === kb.range)));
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
  $('kb-tabs').hidden = !window.SITE_AUTH.battleboard;
  renderStatus();
  syncChips();

  document.querySelectorAll('[data-kind]').forEach((b) => b.addEventListener('click', () => { kb.kind = b.dataset.kind; syncChips(); loadEvents(); }));
  document.querySelectorAll('[data-range]').forEach((b) => b.addEventListener('click', () => { kb.range = b.dataset.range; syncChips(); loadEvents(); }));
  document.querySelectorAll('.kb-tab').forEach((b) => b.addEventListener('click', () => { location.hash = b.dataset.view === 'battles' ? '#battles' : '#kills'; }));
  let searchTimer = null;
  $('kb-search').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { kb.q = e.target.value.trim(); loadEvents(); }, 300);
  });
  $('kb-more').addEventListener('click', () => loadEvents({ append: true }));
  // Whole battle rows are clickable (the date cell holds the real link for keyboards).
  $('kb-battle-events').addEventListener('click', (e) => {
    const row = e.target.closest('tr[data-battle]');
    if (row && !e.target.closest('a')) location.hash = `#battle-${row.dataset.battle}`;
  });
  window.addEventListener('hashchange', route);
  document.querySelectorAll('#kb-modal [data-close]').forEach((b) => b.addEventListener('click', dismissDetail));
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !$('kb-modal').hidden) dismissDetail();
  });

  await loadEvents();
  route();

  // Refresh the totals and the feed every minute (the server polls Albion
  // on the same schedule). The feed only refreshes when no filter paging
  // is in progress, so "Load older" results aren't thrown away.
  setInterval(async () => {
    try { kb.summary = await api('/api/killboard/summary'); renderStatus(); } catch { /* keep the last one */ }
    if (viewFromHash() === 'kills' && kb.events.length <= 100) loadEvents();
  }, 60000);
}

init();
