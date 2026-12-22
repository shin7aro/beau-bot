/* ─────────────────────────────────────────
   GIVEAWAYS PAGE

   Every logged-in member sees "Open giveaways" and can enter or leave
   them (same as the Enter button on the Discord message). Everything
   below that — starting and drawing giveaways — is officers/admins only,
   on the page and on the server.

   Officer tools:

   The form describes who can enter; the server works out the actual
   entrant list (POST /api/giveaways/preview) and draws from that same
   list — the page never sends its own list of names to draw from, so
   the odds shown here are the ones the draw uses.

   - Draw: saved with every entrant, optionally posted to a Discord
     channel picked each time.
   - Test draw: same entrants, nothing saved, posted or pinged.
   - Past giveaways: click one to reopen it (reroll a winner, post it,
     mark the prize as handed out).
───────────────────────────────────────── */

const gw = {
  options: { channels: [], events: [], members: [], botReady: false },
  preview: null,          // last /preview result
  previewSeq: 0,          // ignores out-of-order preview responses
  picked: new Set(),      // hand-picked user ids
  keptOut: new Set(),     // ids officers keep out of a draw-now giveaway
  current: null,          // giveaway shown in the result panel
  history: [],
  busy: false,
  open: [],               // open giveaways for the member section
  officer: false,
};

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function plural(n, word) {
  if (n === 1) return `${n} ${word}`;
  return `${n} ${/[^aeiou]y$/.test(word) ? `${word.slice(0, -1)}ies` : `${word}s`}`;
}
function people(n) { return `${n} ${n === 1 ? 'person' : 'people'}`; }
function pct(part, total) { return total ? `${((part / total) * 100).toFixed(1)}%` : '0%'; }
function fmtDate(ms) {
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}
function toast(msg) { if (window.showToast) window.showToast(msg); }

async function api(path, opts = {}) {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* no body */ }
  if (!res.ok) throw new Error((data && data.error) || `Something went wrong (HTTP ${res.status}).`);
  return data;
}

const $ = (id) => document.getElementById(id);

/* ---------- form → settings ---------- */
function poolMode() {
  const checked = document.querySelector('input[name="gw-pool"]:checked');
  return checked ? checked.value : 'attendance';
}
function ticketMode() {
  if (poolMode() === 'manual' || poolMode() === 'signup') return 'equal';
  const checked = document.querySelector('input[name="gw-tickets"]:checked');
  return checked ? checked.value : 'equal';
}
function readSettings() {
  const mode = poolMode();
  let pool;
  if (mode === 'signup') pool = { mode };
  else if (mode === 'event') pool = { mode, eventId: $('gw-event').value };
  else if (mode === 'manual') pool = { mode, userIds: [...gw.picked] };
  else {
    pool = { mode, window: $('gw-window').value, minOps: Number($('gw-min').value) };
    if (pool.window === 'custom') { pool.from = $('gw-from').value; pool.to = $('gw-to').value; }
  }
  return {
    pool,
    keepOut: mode === 'signup' ? [] : [...gw.keptOut],
    tickets: ticketMode(),
    exclude: {
      officers: $('gw-ex-officers').checked,
      recentWinners: $('gw-ex-recent').checked,
      inactive: $('gw-ex-inactive').checked,
    },
  };
}
function winnersWanted() {
  const n = Math.floor(Number($('gw-count').value));
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 20) : 1;
}

/* ---------- form UI ---------- */
function syncFormUi() {
  const mode = poolMode();
  document.querySelectorAll('.gw-sub').forEach((el) => { el.hidden = el.dataset.pool !== mode; });
  document.querySelectorAll('.gw-choice').forEach((el) => el.classList.toggle('is-on', el.querySelector('input').checked));
  $('gw-custom-dates').hidden = $('gw-window').value !== 'custom';
  const fixedTickets = mode === 'manual' || mode === 'signup';
  const ticketsSet = $('gw-tickets-fieldset');
  ticketsSet.disabled = fixedTickets;
  ticketsSet.classList.toggle('is-disabled', fixedTickets);
  // An open giveaway lives on its Discord message, so it always posts.
  const signup = mode === 'signup';
  if (signup) $('gw-post').checked = true;
  $('gw-post').disabled = signup;
  $('gw-channel').disabled = !$('gw-post').checked;
  $('gw-signup-info').hidden = !signup;
  $('gw-preview-body').hidden = signup;
  const n = winnersWanted();
  $('gw-draw').textContent = `Draw ${plural(n, 'winner')}`;
}

function fillOptions() {
  const evSel = $('gw-event');
  evSel.innerHTML = gw.options.events.length
    ? gw.options.events.map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(e.title)} — ${escapeHtml(e.type || '')} · ${fmtDate(e.startsAt || e.createdAt)}</option>`).join('')
    : '<option value="">No closed events yet</option>';

  const chSel = $('gw-channel');
  if (!gw.options.botReady) {
    chSel.innerHTML = '<option value="">The bot is offline — channels unavailable</option>';
  } else {
    let lastCat = null;
    let html = '<option value="">Pick a channel</option>';
    for (const c of gw.options.channels) {
      if (c.category !== lastCat) {
        if (lastCat !== null) html += '</optgroup>';
        html += `<optgroup label="${escapeHtml(c.category || 'No category')}">`;
        lastCat = c.category;
      }
      html += `<option value="${escapeHtml(c.id)}">#${escapeHtml(c.name)}</option>`;
    }
    if (lastCat !== null) html += '</optgroup>';
    chSel.innerHTML = html;
  }
  renderMemberList();
}

function renderMemberList() {
  const q = $('gw-member-search').value.trim().toLowerCase();
  const list = gw.options.members.filter((m) => !q || m.username.toLowerCase().includes(q));
  $('gw-member-list').innerHTML = list.length
    ? list.map((m) => `<label class="gw-check gw-member"><input type="checkbox" value="${escapeHtml(m.id)}" ${gw.picked.has(m.id) ? 'checked' : ''}><span>${escapeHtml(m.username)}</span></label>`).join('')
    : '<div class="gw-muted">No one matches that search.</div>';
  $('gw-member-count').textContent = gw.picked.size ? `${people(gw.picked.size)} picked` : 'Nobody picked yet';
}

/* ---------- preview ---------- */
let previewTimer = null;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(loadPreview, 250);
}

async function loadPreview() {
  const seq = ++gw.previewSeq;
  const settings = readSettings();
  const body = $('gw-entrants');
  if (settings.pool.mode === 'signup') return; // entrants are whoever presses Enter
  if (settings.pool.mode === 'manual' && !settings.pool.userIds.length) {
    gw.preview = null;
    renderPreview(null, 'Pick at least one person.');
    return;
  }
  if (settings.pool.mode === 'attendance' && settings.pool.window === 'custom' && (!settings.pool.from || !settings.pool.to)) {
    gw.preview = null;
    renderPreview(null, 'Pick a start and end date.');
    return;
  }
  body.classList.add('is-loading');
  try {
    const result = await api('/api/giveaways/preview', { method: 'POST', body: settings });
    if (seq !== gw.previewSeq) return;
    gw.preview = result;
    renderPreview(result);
  } catch (err) {
    if (seq !== gw.previewSeq) return;
    gw.preview = null;
    renderPreview(null, err.message);
  } finally {
    if (seq === gw.previewSeq) body.classList.remove('is-loading');
  }
}

function leftNote(left) {
  if (!left) return '';
  const parts = [];
  if (left.officers) parts.push(`${left.officers} officer${left.officers === 1 ? '' : 's'} or GM`);
  if (left.recentWinners) parts.push(`${plural(left.recentWinners, 'recent winner')}`);
  if (left.inactive) parts.push(`${left.inactive} inactive`);
  if (left.notInGuild) parts.push(`${left.notInGuild} no longer in the Discord`);
  if (left.hidden) parts.push(`${left.hidden} kept out by officers`);
  const total = (left.officers || 0) + (left.recentWinners || 0) + (left.inactive || 0) + (left.notInGuild || 0) + (left.hidden || 0);
  return total ? `${people(total)} left out: ${parts.join(', ')}.` : 'Nobody left out.';
}

function renderPreview(result, message) {
  const body = $('gw-entrants');
  const drawBtn = $('gw-draw');
  const testBtn = $('gw-test');
  if (!result) {
    $('gw-totals').textContent = '';
    $('gw-left-note').textContent = '';
    body.innerHTML = `<tr><td colspan="5" class="gw-empty">${escapeHtml(message || 'Nobody can enter yet.')}</td></tr>`;
    drawBtn.disabled = true;
    testBtn.disabled = true;
    return;
  }
  const { entrants, totalTickets, left } = result;
  const keptOut = result.keptOut || [];
  $('gw-totals').innerHTML = `<strong>${entrants.length}</strong> ${entrants.length === 1 ? 'person' : 'people'} · <strong>${totalTickets}</strong> ${totalTickets === 1 ? 'ticket' : 'tickets'}`;
  $('gw-left-note').textContent = leftNote(left);
  const max = Math.max(1, ...entrants.map((e) => e.tickets));
  const person = (e) => `<td><span class="gw-person"><img src="${window.discordAvatarUrl(e.id, e.avatar, 32)}" alt="" loading="lazy"><span>${escapeHtml(e.username)}</span></span></td>`;
  const rows = entrants.map((e) => `
      <tr>
        ${person(e)}
        <td class="num">${e.ops}</td>
        <td class="num">${e.tickets}</td>
        <td><span class="gw-share"><span class="gw-bar"><span style="width:${Math.round((e.tickets / max) * 100)}%"></span></span><span class="num">${pct(e.tickets, totalTickets)}</span></span></td>
        <td class="gw-entry-action"><button type="button" class="btn gw-btn-sm" data-keep="${escapeHtml(e.id)}" data-out="1">Keep out of the draw</button></td>
      </tr>`);
  // Kept-out people stay listed (dimmed) so they can be put back.
  for (const e of keptOut) {
    rows.push(`
      <tr class="is-hidden">
        ${person(e)}
        <td class="num">${e.ops}</td>
        <td class="num">${e.tickets}</td>
        <td><span class="gw-status is-hidden">Kept out by officers</span></td>
        <td class="gw-entry-action"><button type="button" class="btn gw-btn-sm" data-keep="${escapeHtml(e.id)}" data-out="0">Put back in the draw</button></td>
      </tr>`);
  }
  // Keep keyboard focus on the person's button across the redraw.
  const focusedId = document.activeElement && body.contains(document.activeElement) ? document.activeElement.dataset.keep : null;
  body.innerHTML = rows.length
    ? rows.join('')
    : '<tr><td colspan="5" class="gw-empty">Nobody can enter with these settings.</td></tr>';
  if (focusedId) {
    const again = body.querySelector(`[data-keep="${CSS.escape(focusedId)}"]`);
    if (again) again.focus();
  }
  drawBtn.disabled = !entrants.length;
  testBtn.disabled = !entrants.length;
}

/* ---------- draw ---------- */
async function draw(test) {
  if (gw.busy) return;
  const prize = $('gw-prize').value.trim();
  if (!prize) { toast('Name the prize first.'); $('gw-prize').focus(); return; }
  const count = winnersWanted();
  const post = !test && $('gw-post').checked;
  const channelId = post ? $('gw-channel').value : '';
  if (post && !channelId) { toast('Pick a channel, or untick "Post the winners in Discord".'); $('gw-channel').focus(); return; }

  if (!test) {
    const channel = gw.options.channels.find((c) => c.id === channelId);
    const entrants = gw.preview ? gw.preview.entrants.length : 0;
    const kept = gw.preview && gw.preview.keptOut ? gw.preview.keptOut.length : 0;
    const ok = await window.confirmDialog({
      title: `Draw ${plural(count, 'winner')}?`,
      message: `Prize: ${prize}. Drawing from ${people(entrants)}${kept ? ` (${kept} kept out)` : ''}. The result is saved${channel ? ` and posted in #${channel.name}, pinging the winners` : ''}.`,
      confirmLabel: 'Draw now',
      danger: false,
    });
    if (!ok) return;
  }

  gw.busy = true;
  const btn = test ? $('gw-test') : $('gw-draw');
  btn.disabled = true;
  try {
    const result = await api('/api/giveaways/draw', {
      method: 'POST',
      body: { ...readSettings(), prize, winners: count, channelId: channelId || undefined, test },
    });
    gw.current = result;
    renderResult();
    if (!test) {
      if (result.postError) toast(result.postError);
      else toast(result.channelId ? 'Winners drawn and posted.' : 'Winners drawn and saved.');
      loadHistory();
      loadPreview(); // "recent winners" may now be left out
    }
    $('gw-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    toast(err.message);
  } finally {
    gw.busy = false;
    btn.disabled = false;
  }
}

/* ---------- start an open giveaway ---------- */
function endsAtFromInput() {
  const v = $('gw-ends').value;
  if (!v) return null;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? ms : null;
}

async function startOpen() {
  if (gw.busy) return;
  const prize = $('gw-prize').value.trim();
  if (!prize) { toast('Name the prize first.'); $('gw-prize').focus(); return; }
  const endsAt = endsAtFromInput();
  if (!endsAt) { toast('Pick when the winners are drawn.'); $('gw-ends').focus(); return; }
  if (endsAt < Date.now() + 60 * 1000) { toast('Pick a time at least a minute from now.'); $('gw-ends').focus(); return; }
  const channelId = $('gw-channel').value;
  if (!channelId) { toast('Pick the channel to post the giveaway in.'); $('gw-channel').focus(); return; }
  const count = winnersWanted();
  const channel = gw.options.channels.find((c) => c.id === channelId);
  const ok = await window.confirmDialog({
    title: 'Start this giveaway?',
    message: `Prize: ${prize}. ${plural(count, 'winner')}, drawn ${fmtDateTime(endsAt)}. The bot posts it in #${channel ? channel.name : 'channel'} with an Enter button.`,
    confirmLabel: 'Start giveaway',
    danger: false,
  });
  if (!ok) return;
  gw.busy = true;
  $('gw-start').disabled = true;
  try {
    const settings = readSettings();
    gw.current = await api('/api/giveaways/open', {
      method: 'POST',
      body: { prize, winners: count, endsAt, channelId, exclude: settings.exclude, reminderEveryMin: Number($('gw-remind').value) },
    });
    renderResult();
    toast('Giveaway started.');
    loadHistory();
    loadOpen();
    $('gw-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    toast(err.message);
  } finally {
    gw.busy = false;
    $('gw-start').disabled = false;
  }
}

function fmtDateTime(ms) {
  return new Date(ms).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function timeLeft(ms) {
  const left = ms - Date.now();
  if (left <= 0) return 'drawing now…';
  const s = Math.floor(left / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  if (d) return `${d}d ${h}h ${m}m`;
  if (h) return `${h}h ${String(m).padStart(2, '0')}m ${String(sec).padStart(2, '0')}s`;
  return `${m}m ${String(sec).padStart(2, '0')}s`;
}

/* ---------- open giveaways (every member) ---------- */
async function loadOpen() {
  try {
    gw.open = await api('/api/giveaways/open');
    renderOpen();
  } catch (err) {
    $('gw-open-list').innerHTML = `<p class="gw-muted">${escapeHtml(err.message)}</p>`;
  }
}

function renderOpen() {
  const el = $('gw-open-list');
  if (!gw.open.length) {
    el.innerHTML = '<p class="gw-muted">No open giveaways right now. When an officer starts one, it shows up here and in Discord.</p>';
    return;
  }
  el.innerHTML = gw.open.map((g) => {
    let action;
    if (g.entered) action = `<span class="gw-in">You're in</span><button type="button" class="btn gw-btn-sm" data-leave="${escapeHtml(g.id)}">Leave</button>`;
    else if (g.cantEnter) action = `<span class="gw-muted">${escapeHtml(g.cantEnter)}</span>`;
    else action = `<button type="button" class="gw-btn-primary" data-enter="${escapeHtml(g.id)}">Enter giveaway</button>`;
    return `
      <article class="gw-open-card${g.entered ? ' is-in' : ''}">
        <div class="gw-open-main">
          <h3 class="gw-open-prize">${escapeHtml(g.prize)}</h3>
          <span class="gw-muted">${plural(g.winnersRequested, 'winner')} · ${plural(g.entryCount, 'entry')} so far${g.channelName ? ` · also in #${escapeHtml(g.channelName)}` : ''}</span>
          ${g.excluded ? `<span class="gw-muted">Not open to ${escapeHtml(g.excluded.charAt(0).toLowerCase() + g.excluded.slice(1))}</span>` : ''}
        </div>
        <div class="gw-open-time">
          <span class="gw-countdown num" data-ends="${g.endsAt}">${timeLeft(g.endsAt)}</span>
          <span class="gw-muted">Drawn ${fmtDateTime(g.endsAt)}</span>
        </div>
        <div class="gw-open-action">${action}${gw.officer ? `<button type="button" class="btn gw-btn-sm" data-manage="${escapeHtml(g.id)}">Manage</button>` : ''}</div>
      </article>`;
  }).join('');
  el.querySelectorAll('[data-enter]').forEach((b) => b.addEventListener('click', () => enterOrLeave(b, b.dataset.enter, 'enter')));
  el.querySelectorAll('[data-leave]').forEach((b) => b.addEventListener('click', () => enterOrLeave(b, b.dataset.leave, 'leave')));
  el.querySelectorAll('[data-manage]').forEach((b) => b.addEventListener('click', () => openGiveaway(b.dataset.manage)));
  // Officers can also click anywhere on the card (the Manage button is the keyboard route).
  if (gw.officer) {
    el.querySelectorAll('.gw-open-card').forEach((card) => {
      card.classList.add('is-clickable');
      card.addEventListener('click', (e) => {
        if (e.target.closest('button, a')) return;
        const btn = card.querySelector('[data-manage]');
        if (btn) openGiveaway(btn.dataset.manage);
      });
    });
  }
}

async function enterOrLeave(button, id, action) {
  button.disabled = true;
  try {
    await api(`/api/giveaways/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
    toast(action === 'enter' ? "You're in! Winners are pinged in Discord." : "You've left the giveaway.");
    await loadOpen();
    if (gw.current && gw.current.id === id && gw.officer) openGiveaway(id, { scroll: false });
  } catch (err) {
    toast(err.message);
    button.disabled = false;
  }
}

// Countdowns tick every second; once one runs out, give the bot a moment
// to draw, then refresh the lists.
let reloadAfterDraw = null;
setInterval(() => {
  let expired = false;
  document.querySelectorAll('.gw-countdown[data-ends]').forEach((el) => {
    const ends = Number(el.dataset.ends);
    el.textContent = timeLeft(ends);
    if (ends <= Date.now()) expired = true;
  });
  if (expired && !reloadAfterDraw) {
    reloadAfterDraw = setTimeout(() => {
      reloadAfterDraw = null;
      loadOpen();
      if (gw.officer) {
        loadHistory();
        if (gw.current && gw.current.id && gw.current.status === 'open') openGiveaway(gw.current.id, { scroll: false });
      }
    }, 20000);
  }
}, 1000);

/* ---------- result panel ---------- */
function avatarFor(id) {
  const all = [...(gw.preview ? gw.preview.entrants : []), ...gw.options.members];
  const hit = all.find((m) => m.id === id && m.avatar);
  return window.discordAvatarUrl(id, hit ? hit.avatar : null, 64);
}

const REMIND_LABELS = { 0: 'Off', 30: 'Every 30 minutes', 60: 'Every hour', 180: 'Every 3 hours', 360: 'Every 6 hours', 720: 'Every 12 hours', 1440: 'Once a day' };

function toLocalInput(ms) {
  const d = new Date(ms);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function renderOpenRecord(r, el) {
  const entries = r.entries || [];
  const cancelled = r.status === 'cancelled';
  const open = r.status === 'open';
  const ex = (r.config && r.config.exclude) || {};
  const hiddenCount = entries.filter((e) => e.hidden).length;
  const cantWinCount = entries.filter((e) => !e.hidden && e.cantWin).length;
  const canWin = entries.length - hiddenCount - cantWinCount;
  el.hidden = false;
  el.classList.remove('is-test');

  const entryRows = entries.map((e) => `
    <tr class="${e.hidden ? 'is-hidden' : ''}">
      <td><span class="gw-person"><img src="${avatarFor(e.id)}" alt="" loading="lazy"><span>${escapeHtml(e.username)}</span></span></td>
      <td class="gw-muted">${e.at ? fmtDateTime(e.at) : ''}</td>
      <td>${e.hidden ? '<span class="gw-status is-hidden">Kept out by officers</span>' : e.cantWin ? `<span class="gw-status">Can't win: ${escapeHtml(e.cantWin)}</span>` : '<span class="gw-status is-done">In the draw</span>'}</td>
      <td class="gw-entry-action">${open ? `<button type="button" class="btn gw-btn-sm" data-hide="${escapeHtml(e.id)}" data-hidden="${e.hidden ? '0' : '1'}">${e.hidden ? 'Put back in the draw' : 'Keep out of the draw'}</button>` : ''}</td>
    </tr>`).join('');

  el.innerHTML = `
    <div class="gw-result-head">
      <h2 class="gw-h2">${escapeHtml(r.prize)}</h2>
      <span class="gw-muted">${cancelled ? `Cancelled${r.cancelledBy ? ` by ${escapeHtml(r.cancelledBy.username)}` : ''}` : `${open ? 'Open' : 'Drawing'} · started by ${escapeHtml(r.drawnBy ? r.drawnBy.username : '?')}`}${r.channelName ? ` · posted in #${escapeHtml(r.channelName)}` : ''}</span>
    </div>
    ${cancelled ? '' : `<div class="gw-open-time gw-open-time-lg">
      <span class="gw-countdown num" data-ends="${r.endsAt}">${timeLeft(r.endsAt)}</span>
      <span class="gw-muted">${plural(r.winnersRequested || 1, 'winner')}, drawn ${fmtDateTime(r.endsAt)}</span>
    </div>`}

    ${open ? `<div class="gw-manage">
      <form class="gw-settings" id="gw-settings" novalidate>
        <h3 class="gw-h3">Settings</h3>
        <div class="gw-row">
          <div class="gw-field"><label for="gw-s-prize">Prize</label><input id="gw-s-prize" type="text" maxlength="120" value="${escapeHtml(r.prize)}"></div>
          <div class="gw-field"><label for="gw-s-count">Winners</label><input id="gw-s-count" type="number" min="1" max="20" value="${r.winnersRequested || 1}"></div>
        </div>
        <div class="gw-row">
          <div class="gw-field"><label for="gw-s-ends">Draw the winners on</label><input id="gw-s-ends" type="datetime-local" value="${toLocalInput(r.endsAt)}"></div>
          <div class="gw-field"><label for="gw-s-remind">Reminders in #event-reminders</label><select id="gw-s-remind">${Object.entries(REMIND_LABELS).map(([v, l]) => `<option value="${v}" ${Number(v) === (r.reminderEveryMin || 0) ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        </div>
        <fieldset class="gw-fieldset gw-checks"><legend>Leave out</legend>
          <label class="gw-check"><input type="checkbox" id="gw-s-officers" ${ex.officers ? 'checked' : ''}><span>Officers and the GM</span></label>
          <label class="gw-check"><input type="checkbox" id="gw-s-recent" ${ex.recentWinners ? 'checked' : ''}><span>Anyone who won in the last 30 days</span></label>
          <label class="gw-check"><input type="checkbox" id="gw-s-inactive" ${ex.inactive ? 'checked' : ''}><span>Members marked inactive on the roster</span></label>
        </fieldset>
        <div class="gw-result-actions">
          <button type="submit" class="gw-btn-primary gw-btn-sm" id="gw-s-save">Save changes</button>
          <span class="gw-muted">The Discord message updates to match. Current entries are kept.</span>
        </div>
      </form>
      <div class="gw-reminders">
        <h3 class="gw-h3">Reminders</h3>
        <p class="gw-muted">${(r.reminderEveryMin || 0) ? `${REMIND_LABELS[r.reminderEveryMin] || `Every ${r.reminderEveryMin} minutes`} in #event-reminders, pinging @Dahalo.` : 'Automatic reminders are off.'}${r.lastReminderAt ? ` Last one: ${fmtDateTime(r.lastReminderAt)}.` : ' None sent yet.'}</p>
        <button type="button" class="btn gw-btn-sm" id="gw-remind-now">Ping reminder now</button>
      </div>
    </div>` : ''}

    <div>
      <div class="gw-preview-head">
        <h3 class="gw-h3">${plural(entries.length, 'entry')}</h3>
        ${entries.length ? `<span class="gw-muted">${canWin} can win${hiddenCount ? ` · ${hiddenCount} kept out` : ''}${cantWinCount ? ` · ${cantWinCount} blocked by the rules` : ''}</span>` : ''}
      </div>
      ${entries.length ? `<div class="gw-table-wrap"><table class="gw-table gw-entries">
        <thead><tr><th scope="col">Name</th><th scope="col">Entered</th><th scope="col">Draw</th><th scope="col"><span class="sr-only">Action</span></th></tr></thead>
        <tbody>${entryRows}</tbody></table></div>
        ${open ? '<p class="gw-muted">"Keep out of the draw" is only visible to officers. That person still sees themselves as entered, and the entry count doesn\'t change.</p>' : ''}` : '<p class="gw-muted">Nobody has entered yet.</p>'}
    </div>

    ${open ? `<div class="gw-result-actions gw-danger-row">
      <button type="button" class="gw-btn-primary gw-btn-sm" id="gw-end-now">End now and draw</button>
      <button type="button" class="btn gw-btn-sm" id="gw-cancel">Cancel giveaway</button>
    </div>` : ''}`;

  const endNow = $('gw-end-now');
  if (endNow) endNow.addEventListener('click', endNowCurrent);
  const cancelBtn = $('gw-cancel');
  if (cancelBtn) cancelBtn.addEventListener('click', cancelCurrent);
  const settings = $('gw-settings');
  if (settings) settings.addEventListener('submit', (e) => { e.preventDefault(); saveSettings(); });
  const remindNow = $('gw-remind-now');
  if (remindNow) remindNow.addEventListener('click', pingReminder);
  el.querySelectorAll('[data-hide]').forEach((b) => b.addEventListener('click', () => toggleHidden(b)));
}

async function saveSettings() {
  const ends = new Date($('gw-s-ends').value).getTime();
  const btn = $('gw-s-save');
  btn.disabled = true;
  try {
    gw.current = await api(`/api/giveaways/${encodeURIComponent(gw.current.id)}/settings`, {
      method: 'PATCH',
      body: {
        prize: $('gw-s-prize').value.trim(),
        winners: Number($('gw-s-count').value),
        endsAt: Number.isFinite(ends) ? ends : null,
        reminderEveryMin: Number($('gw-s-remind').value),
        exclude: { officers: $('gw-s-officers').checked, recentWinners: $('gw-s-recent').checked, inactive: $('gw-s-inactive').checked },
      },
    });
    renderResult();
    toast('Giveaway updated.');
    loadOpen();
    loadHistory();
  } catch (err) {
    toast(err.message);
    btn.disabled = false;
  }
}

async function toggleHidden(button) {
  button.disabled = true;
  try {
    gw.current = await api(`/api/giveaways/${encodeURIComponent(gw.current.id)}/hide`, {
      method: 'POST', body: { userId: button.dataset.hide, hidden: button.dataset.hidden === '1' },
    });
    renderResult();
  } catch (err) {
    toast(err.message);
    button.disabled = false;
  }
}

async function pingReminder() {
  const btn = $('gw-remind-now');
  btn.disabled = true;
  try {
    gw.current = await api(`/api/giveaways/${encodeURIComponent(gw.current.id)}/remind`, { method: 'POST' });
    renderResult();
    toast('Reminder posted in #event-reminders.');
  } catch (err) {
    toast(err.message);
    btn.disabled = false;
  }
}

async function endNowCurrent() {
  const ok = await window.confirmDialog({
    title: 'End this giveaway now?',
    message: `The bot draws ${plural(gw.current.winnersRequested || 1, 'winner')} from the ${plural((gw.current.entries || []).length, 'entry')} so far and announces them in Discord.`,
    confirmLabel: 'End and draw',
    danger: false,
  });
  if (!ok) return;
  $('gw-end-now').disabled = true;
  try {
    gw.current = await api(`/api/giveaways/${encodeURIComponent(gw.current.id)}/end-now`, { method: 'POST' });
    renderResult();
    toast('Winners drawn and announced.');
    loadHistory();
    loadOpen();
  } catch (err) {
    toast(err.message);
    $('gw-end-now').disabled = false;
  }
}

async function cancelCurrent() {
  const ok = await window.confirmDialog({
    title: 'Cancel this giveaway?',
    message: 'Nobody will win. The Discord message is updated to say it was cancelled.',
    confirmLabel: 'Cancel giveaway',
    cancelLabel: 'Keep it',
  });
  if (!ok) return;
  try {
    gw.current = await api(`/api/giveaways/${encodeURIComponent(gw.current.id)}/cancel`, { method: 'POST' });
    renderResult();
    toast('Giveaway cancelled.');
    loadHistory();
    loadOpen();
  } catch (err) {
    toast(err.message);
  }
}

function renderResult() {
  const r = gw.current;
  const el = $('gw-result');
  if (!r) { el.hidden = true; el.innerHTML = ''; return; }
  if (r.status === 'open' || r.status === 'drawing' || r.status === 'cancelled') { renderOpenRecord(r, el); return; }
  const test = r.test === true;
  const total = r.totalTickets || 0;
  const keptOutCount = r.keptOutCount || (r.keptOut || []).length;
  const cards = (r.winners || []).map((w, i) => `
    <div class="gw-winner">
      <img src="${avatarFor(w.id)}" alt="" class="gw-winner-avatar">
      <span class="gw-winner-body">
        <span class="gw-winner-label">Winner ${i + 1}</span>
        <span class="gw-winner-name">${escapeHtml(w.username)}</span>
        <span class="gw-muted">${plural(w.tickets, 'ticket')} · ${pct(w.tickets, total)} chance per pick</span>
      </span>
      ${test ? '' : `<button type="button" class="btn gw-reroll-btn" data-winner="${escapeHtml(w.id)}">Reroll</button>`}
    </div>`).join('');

  const short = r.winnersRequested && (r.winners || []).length < r.winnersRequested
    ? `<p class="gw-muted">Only ${plural((r.winners || []).length, 'winner')} could be drawn — there weren't enough entrants.</p>` : '';

  const rerolls = (r.rerolls || []).length
    ? `<details class="gw-rerolls"><summary>${plural(r.rerolls.length, 'reroll')}</summary><ul>${r.rerolls.map((x) => `<li>${escapeHtml(x.replacedUsername)} → ${escapeHtml(x.newUsername)}${x.reason ? ` (${escapeHtml(x.reason)})` : ''} — by ${escapeHtml(x.by ? x.by.username : '?')}, ${fmtDate(x.at)}</li>`).join('')}</ul></details>` : '';

  let actions = '';
  if (test) {
    actions = '<p class="gw-test-note">Test draw — nothing was saved or posted, and no one was pinged.</p>';
  } else {
    const posted = r.channelId
      ? `<span class="gw-muted">Posted in #${escapeHtml(r.channelName || 'channel')}${r.postedAt ? ` on ${fmtDate(r.postedAt)}` : ''}</span>`
      : `<span class="gw-post-inline"><select id="gw-result-channel" aria-label="Discord channel">${$('gw-channel').innerHTML}</select><button type="button" class="gw-btn-primary gw-btn-sm" id="gw-result-post">Post winners to Discord</button></span>`;
    actions = `
      <div class="gw-result-actions">
        ${posted}
        <label class="gw-check"><input type="checkbox" id="gw-prize-given" ${r.prizeGiven ? 'checked' : ''}><span>Prize handed out${r.prizeGiven && r.prizeGivenBy ? `<small>by ${escapeHtml(r.prizeGivenBy.username)}</small>` : ''}</span></label>
        <span class="gw-muted">A reroll keeps the original winner in the record, with who rerolled and why.</span>
      </div>`;
  }

  el.hidden = false;
  el.classList.toggle('is-test', test);
  el.innerHTML = `
    <div class="gw-result-head">
      <h2 class="gw-h2">${test ? 'Test draw: ' : ''}${escapeHtml(r.prize)}</h2>
      <span class="gw-muted">${test ? 'Not saved' : `${fmtDate(r.drawnAt || r.createdAt)} · by ${escapeHtml(r.drawnBy ? r.drawnBy.username : '?')}`} · ${escapeHtml(r.scopeLabel || '')} · ${r.entries ? `${plural(r.entries.length, 'entry')}, ${(r.entrants || []).length} eligible` : `${people(r.entrantCount || (r.entrants || []).length)}, ${plural(total, 'ticket')}${keptOutCount ? ` · ${keptOutCount} kept out by officers` : ''}`}</span>
    </div>
    <div class="gw-winners">${cards || '<p class="gw-muted">No winners.</p>'}</div>
    ${short}${actions}${rerolls}`;

  el.querySelectorAll('.gw-reroll-btn').forEach((b) => b.addEventListener('click', () => startReroll(b)));
  const postBtn = $('gw-result-post');
  if (postBtn) postBtn.addEventListener('click', postCurrent);
  const given = $('gw-prize-given');
  if (given) given.addEventListener('change', () => setPrizeGiven(given.checked));
}

function startReroll(button) {
  const card = button.closest('.gw-winner');
  if (card.querySelector('.gw-reroll-form')) return;
  const form = document.createElement('div');
  form.className = 'gw-reroll-form';
  form.innerHTML = `
    <label class="sr-only" for="gw-reroll-reason">Why reroll?</label>
    <input id="gw-reroll-reason" type="text" maxlength="200" placeholder="Why? e.g. didn't show up to claim">
    <button type="button" class="gw-btn-primary gw-btn-sm">Reroll</button>
    <button type="button" class="btn gw-btn-sm">Cancel</button>`;
  card.appendChild(form);
  button.hidden = true;
  const input = form.querySelector('input');
  input.focus();
  const [go, cancel] = form.querySelectorAll('button');
  cancel.addEventListener('click', () => { form.remove(); button.hidden = false; button.focus(); });
  const submit = async () => {
    go.disabled = true;
    try {
      const updated = await api(`/api/giveaways/${encodeURIComponent(gw.current.id)}/reroll`, {
        method: 'POST', body: { winnerId: button.dataset.winner, reason: input.value.trim() },
      });
      gw.current = updated;
      renderResult();
      toast(updated.postError || 'New winner drawn.');
      loadHistory();
    } catch (err) {
      toast(err.message);
      go.disabled = false;
    }
  };
  go.addEventListener('click', submit);
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
}

async function postCurrent() {
  const channelId = $('gw-result-channel').value;
  if (!channelId) { toast('Pick a channel first.'); return; }
  const btn = $('gw-result-post');
  btn.disabled = true;
  try {
    gw.current = await api(`/api/giveaways/${encodeURIComponent(gw.current.id)}/post`, { method: 'POST', body: { channelId } });
    renderResult();
    toast('Winners posted.');
    loadHistory();
  } catch (err) {
    toast(err.message);
    btn.disabled = false;
  }
}

async function setPrizeGiven(value) {
  try {
    const summary = await api(`/api/giveaways/${encodeURIComponent(gw.current.id)}`, { method: 'PATCH', body: { prizeGiven: value } });
    Object.assign(gw.current, { prizeGiven: summary.prizeGiven, prizeGivenAt: summary.prizeGivenAt, prizeGivenBy: summary.prizeGivenBy });
    renderResult();
    loadHistory();
  } catch (err) {
    toast(err.message);
    renderResult();
  }
}

/* ---------- history ---------- */
async function loadHistory() {
  try {
    gw.history = await api('/api/giveaways');
    renderHistory();
  } catch (err) {
    $('gw-history').innerHTML = `<p class="gw-muted">${escapeHtml(err.message)}</p>`;
  }
}

function renderHistory() {
  const el = $('gw-history');
  if (!gw.history.length) {
    el.innerHTML = '<p class="gw-muted">No giveaways yet. Each draw shows up here with its prize, winners, entrants and who drew it.</p>';
    return;
  }
  el.innerHTML = `
    <div class="gw-table-wrap"><table class="gw-table gw-history">
      <thead><tr><th scope="col">Date</th><th scope="col">Prize</th><th scope="col">Status</th><th scope="col">Winners</th><th scope="col" class="num">Entered</th><th scope="col">Started by</th><th scope="col">Posted</th><th scope="col">Prize given</th></tr></thead>
      <tbody>${gw.history.map((g) => `
        <tr>
          <td class="num">${fmtDate(g.createdAt)}</td>
          <td><button type="button" class="gw-link" data-open="${escapeHtml(g.id)}">${escapeHtml(g.prize)}</button></td>
          <td>${statusLabel(g)}</td>
          <td>${(g.winners || []).length ? escapeHtml(g.winners.map((w) => w.username).join(', ')) : '<span class="gw-muted">—</span>'}</td>
          <td class="num">${g.status === 'open' || g.status === 'cancelled' || g.entryCount ? g.entryCount : g.entrantCount}</td>
          <td>${escapeHtml(g.drawnBy ? g.drawnBy.username : '?')}${g.source === 'discord' ? ' <span class="gw-tag">/giveaway</span>' : ''}</td>
          <td>${g.channelName ? `#${escapeHtml(g.channelName)}` : '<span class="gw-muted">Not posted</span>'}</td>
          <td>${g.status === 'cancelled' ? '<span class="gw-muted">—</span>' : g.prizeGiven ? 'Yes' : '<span class="gw-muted">Not yet</span>'}</td>
        </tr>`).join('')}</tbody>
    </table></div>`;
  el.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => openGiveaway(b.dataset.open)));
}

function statusLabel(g) {
  if (g.status === 'open') return `<span class="gw-status is-open">Open</span> <span class="gw-muted">until ${fmtDateTime(g.endsAt)}</span>`;
  if (g.status === 'drawing') return '<span class="gw-status is-open">Drawing</span>';
  if (g.status === 'cancelled') return '<span class="gw-status">Cancelled</span>';
  return '<span class="gw-status is-done">Drawn</span>';
}

async function openGiveaway(id, { scroll = true } = {}) {
  try {
    gw.current = await api(`/api/giveaways/${encodeURIComponent(id)}`);
    renderResult();
    if (scroll) $('gw-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    toast(err.message);
  }
}

/* ---------- init ---------- */
async function init() {
  await window.SITE_AUTH_READY;
  if (!window.SITE_AUTH || !window.SITE_AUTH.role) {
    $('gw-loading-view').style.display = 'none';
    $('gate-message').style.display = '';
    return;
  }
  gw.officer = isOfficerOrAdmin();
  if (!gw.officer) {
    $('gw-loading-view').style.display = 'none';
    $('gw-app').style.display = '';
    loadOpen();
    setInterval(loadOpen, 30000);
    return;
  }
  try {
    gw.options = await api('/api/giveaways/options');
  } catch (err) {
    $('gw-loading-view').innerHTML = `<p class="gw-muted">${escapeHtml(err.message)}</p>`;
    return;
  }
  $('gw-loading-view').style.display = 'none';
  $('gw-app').style.display = '';
  $('gw-officer').hidden = false;
  $('gw-sub').textContent = "Reward the people who show up. Choose who can enter, see everyone's odds, and keep a record of every prize.";
  loadOpen();
  setInterval(loadOpen, 30000);

  // Default deadline: tomorrow at 21:00 local time.
  const d = new Date(Date.now() + 864e5);
  d.setHours(21, 0, 0, 0);
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  $('gw-ends').value = local;

  const today = new Date();
  const iso = (d) => d.toISOString().slice(0, 10);
  $('gw-to').value = iso(today);
  $('gw-from').value = iso(new Date(today.getTime() - 30 * 864e5));

  fillOptions();
  syncFormUi();

  const form = $('gw-form');
  form.addEventListener('submit', (e) => e.preventDefault());
  form.addEventListener('change', (e) => {
    if (e.target.closest('#gw-member-list')) {
      if (e.target.checked) gw.picked.add(e.target.value); else gw.picked.delete(e.target.value);
      $('gw-member-count').textContent = gw.picked.size ? `${people(gw.picked.size)} picked` : 'Nobody picked yet';
    }
    syncFormUi();
    if (!['gw-prize', 'gw-post', 'gw-channel', 'gw-count'].includes(e.target.id)) schedulePreview();
  });
  form.addEventListener('input', (e) => {
    if (e.target.id === 'gw-member-search') renderMemberList();
    else if (e.target.id === 'gw-min') schedulePreview();
    else if (e.target.id === 'gw-count') syncFormUi();
  });
  $('gw-draw').addEventListener('click', () => draw(false));
  // "Keep out of the draw" / "Put back in the draw" on the Who's in list.
  $('gw-entrants').addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-keep]');
    if (!btn) return;
    const id = btn.dataset.keep;
    if (btn.dataset.out === '1') gw.keptOut.add(id); else gw.keptOut.delete(id);
    btn.textContent = btn.dataset.out === '1' ? 'Keeping out…' : 'Putting back…';
    loadPreview();
  });
  $('gw-start').addEventListener('click', startOpen);
  $('gw-test').addEventListener('click', () => draw(true));

  loadPreview();
  loadHistory();
}

init();
