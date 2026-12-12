/* ─────────────────────────────────────────
   GIVEAWAYS PAGE (officers/admins only)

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
  current: null,          // giveaway shown in the result panel
  history: [],
  busy: false,
};

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function plural(n, word) { return `${n} ${word}${n === 1 ? '' : 's'}`; }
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
  if (poolMode() === 'manual') return 'equal';
  const checked = document.querySelector('input[name="gw-tickets"]:checked');
  return checked ? checked.value : 'equal';
}
function readSettings() {
  const mode = poolMode();
  let pool;
  if (mode === 'event') pool = { mode, eventId: $('gw-event').value };
  else if (mode === 'manual') pool = { mode, userIds: [...gw.picked] };
  else {
    pool = { mode, window: $('gw-window').value, minOps: Number($('gw-min').value) };
    if (pool.window === 'custom') { pool.from = $('gw-from').value; pool.to = $('gw-to').value; }
  }
  return {
    pool,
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
  const ticketsSet = $('gw-tickets-fieldset');
  ticketsSet.disabled = mode === 'manual';
  ticketsSet.classList.toggle('is-disabled', mode === 'manual');
  $('gw-channel').disabled = !$('gw-post').checked;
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
  const total = (left.officers || 0) + (left.recentWinners || 0) + (left.inactive || 0) + (left.notInGuild || 0);
  return total ? `${people(total)} left out: ${parts.join(', ')}.` : 'Nobody left out.';
}

function renderPreview(result, message) {
  const body = $('gw-entrants');
  const drawBtn = $('gw-draw');
  const testBtn = $('gw-test');
  if (!result) {
    $('gw-totals').textContent = '';
    $('gw-left-note').textContent = '';
    body.innerHTML = `<tr><td colspan="4" class="gw-empty">${escapeHtml(message || 'Nobody can enter yet.')}</td></tr>`;
    drawBtn.disabled = true;
    testBtn.disabled = true;
    return;
  }
  const { entrants, totalTickets, left } = result;
  $('gw-totals').innerHTML = `<strong>${entrants.length}</strong> ${entrants.length === 1 ? 'person' : 'people'} · <strong>${totalTickets}</strong> ${totalTickets === 1 ? 'ticket' : 'tickets'}`;
  $('gw-left-note').textContent = leftNote(left);
  const max = Math.max(1, ...entrants.map((e) => e.tickets));
  body.innerHTML = entrants.length
    ? entrants.map((e) => `
      <tr>
        <td><span class="gw-person"><img src="${window.discordAvatarUrl(e.id, e.avatar, 32)}" alt="" loading="lazy"><span>${escapeHtml(e.username)}</span></span></td>
        <td class="num">${e.ops}</td>
        <td class="num">${e.tickets}</td>
        <td><span class="gw-share"><span class="gw-bar"><span style="width:${Math.round((e.tickets / max) * 100)}%"></span></span><span class="num">${pct(e.tickets, totalTickets)}</span></span></td>
      </tr>`).join('')
    : '<tr><td colspan="4" class="gw-empty">Nobody can enter with these settings.</td></tr>';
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
    const ok = await window.confirmDialog({
      title: `Draw ${plural(count, 'winner')}?`,
      message: `Prize: ${prize}. Drawing from ${people(entrants)}. The result is saved${channel ? ` and posted in #${channel.name}, pinging the winners` : ''}.`,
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

/* ---------- result panel ---------- */
function avatarFor(id) {
  const all = [...(gw.preview ? gw.preview.entrants : []), ...gw.options.members];
  const hit = all.find((m) => m.id === id && m.avatar);
  return window.discordAvatarUrl(id, hit ? hit.avatar : null, 64);
}

function renderResult() {
  const r = gw.current;
  const el = $('gw-result');
  if (!r) { el.hidden = true; el.innerHTML = ''; return; }
  const test = r.test === true;
  const total = r.totalTickets || 0;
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
      <span class="gw-muted">${test ? 'Not saved' : `${fmtDate(r.createdAt)} · by ${escapeHtml(r.drawnBy ? r.drawnBy.username : '?')}`} · ${escapeHtml(r.scopeLabel || '')} · ${people(r.entrantCount || (r.entrants || []).length)}, ${plural(total, 'ticket')}</span>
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
      <thead><tr><th scope="col">Date</th><th scope="col">Prize</th><th scope="col">Winners</th><th scope="col" class="num">Entered</th><th scope="col">Drawn by</th><th scope="col">Posted</th><th scope="col">Prize given</th></tr></thead>
      <tbody>${gw.history.map((g) => `
        <tr>
          <td class="num">${fmtDate(g.createdAt)}</td>
          <td><button type="button" class="gw-link" data-open="${escapeHtml(g.id)}">${escapeHtml(g.prize)}</button></td>
          <td>${escapeHtml((g.winners || []).map((w) => w.username).join(', '))}</td>
          <td class="num">${g.entrantCount}</td>
          <td>${escapeHtml(g.drawnBy ? g.drawnBy.username : '?')}${g.source === 'discord' ? ' <span class="gw-tag">/giveaway</span>' : ''}</td>
          <td>${g.channelName ? `#${escapeHtml(g.channelName)}` : '<span class="gw-muted">Not posted</span>'}</td>
          <td>${g.prizeGiven ? 'Yes' : '<span class="gw-muted">Not yet</span>'}</td>
        </tr>`).join('')}</tbody>
    </table></div>`;
  el.querySelectorAll('[data-open]').forEach((b) => b.addEventListener('click', () => openGiveaway(b.dataset.open)));
}

async function openGiveaway(id) {
  try {
    gw.current = await api(`/api/giveaways/${encodeURIComponent(id)}`);
    renderResult();
    $('gw-result').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    toast(err.message);
  }
}

/* ---------- init ---------- */
async function init() {
  await window.SITE_AUTH_READY;
  if (!isOfficerOrAdmin()) {
    $('gw-loading-view').style.display = 'none';
    $('gate-message').style.display = '';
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
  $('gw-test').addEventListener('click', () => draw(true));

  loadPreview();
  loadHistory();
}

init();
