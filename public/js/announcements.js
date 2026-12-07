/* ─────────────────────────────────────────
   ANNOUNCEMENTS — Shin7aro-only page.
   Lists announcements already posted and lets
   you post a new one as a Discord embed:
   pings → rich-text message → GIF → channel.

   The editor is WYSIWYG, but Discord embeds only
   understand Discord markdown, so the editor's
   HTML is converted to markdown on the way out
   (domToMarkdown) and the same markdown is
   rendered back for the live preview (mdToHtml).
   Discord has NO fonts or text colours in embeds,
   so only what markdown supports is offered:
   bold / italic / underline / strikethrough,
   5 text sizes, lists, quotes, code, spoilers, links.

   Who posted an announcement is only ever shown
   here (the routes are single-account gated) —
   never in the embed itself.
───────────────────────────────────────── */

let announcements = [];
let optionsCache = null; // { channels, roles, members } from /api/announcements/options

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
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

/* ═══════════════ markdown → HTML (preview + detail modal) ═══════════════ */

function inlineMd(src) {
  const tokens = [];
  const stash = (html) => { tokens.push(html); return '\u0000' + (tokens.length - 1) + '\u0000'; };
  let s = String(src);

  // code spans first, so nothing inside them gets formatted
  s = s.replace(/``([^`]+)``|`([^`]+)`/g, (_, a, b) => stash(`<code class="md-code">${escapeHtml((a || b).trim())}</code>`));
  // backslash-escaped characters become literal
  s = s.replace(/\\([\\*_~`|#>\-.\[\]()])/g, (_, c) => stash(escapeHtml(c)));
  s = escapeHtml(s);

  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_, t, u) => `<a class="md-link" href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`);
  s = s.replace(/\|\|([\s\S]+?)\|\|/g, '<span class="md-spoiler" onclick="this.classList.toggle(\'revealed\')">$1</span>');
  s = s.replace(/\*\*\*([\s\S]+?)\*\*\*/g, '<strong><em>$1</em></strong>');
  s = s.replace(/\*\*([\s\S]+?)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/__([\s\S]+?)__/g, '<u>$1</u>');
  s = s.replace(/\*([^*]+?)\*/g, '<em>$1</em>');
  s = s.replace(/~~([\s\S]+?)~~/g, '<s>$1</s>');

  // custom emoji / mentions typed as Discord tokens (escaped above, so match the entities)
  s = s.replace(/&lt;a?:\w+:(\d+)&gt;/g, (_, id) => `<img class="md-emoji" src="https://cdn.discordapp.com/emojis/${id}.png?size=48" alt="">`);
  s = s.replace(/&lt;@&amp;(\d+)&gt;/g, '<span class="md-mention">@role</span>');
  s = s.replace(/&lt;@!?(\d+)&gt;/g, '<span class="md-mention">@user</span>');
  s = s.replace(/&lt;#(\d+)&gt;/g, '<span class="md-mention">#channel</span>');

  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => tokens[Number(i)]);
}

function mdToHtml(md) {
  const lines = String(md || '').split('\n');
  let html = '';
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const code = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]);
      i++; // closing fence
      html += `<pre class="md-pre">${escapeHtml(code.join('\n'))}</pre>`;
      continue;
    }
    let m;
    if ((m = line.match(/^(#{1,3}) (.+)$/))) {
      html += `<div class="md-h md-h${m[1].length}">${inlineMd(m[2])}</div>`;
    } else if ((m = line.match(/^-# (.+)$/))) {
      html += `<div class="md-sub">${inlineMd(m[1])}</div>`;
    } else if ((m = line.match(/^(\s*)(?:([-*])|(\d+)\.) (.+)$/))) {
      const indent = Math.floor(m[1].length / 2) * 18;
      html += `<div class="md-li" style="margin-left:${indent}px">${m[2] ? '•' : m[3] + '.'} ${inlineMd(m[4])}</div>`;
    } else if ((m = line.match(/^>>> ?(.*)$/)) || (m = line.match(/^> ?(.*)$/))) {
      html += `<div class="md-quote">${inlineMd(m[1]) || '&nbsp;'}</div>`;
    } else if (line.trim() === '') {
      html += '<div class="md-blank"></div>';
    } else {
      html += `<div class="md-line">${inlineMd(line)}</div>`;
    }
    i++;
  }
  return html;
}

// Flat, marker-free text for the list cards' snippet.
function mdToPlain(md) {
  return String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^(#{1,3}|-#|>>>|>)\s+/gm, '')
    .replace(/^\s*(?:[-*]|\d+\.)\s+/gm, '')
    .replace(/\\([\\*_~`|#>\-.\[\]()])/g, '$1')
    .replace(/(\*\*\*|\*\*|__|~~|\|\||`|\*)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/* ═══════════════ editor HTML → markdown ═══════════════ */

const MD_BLOCK_TAGS = new Set(['DIV', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE']);

function escapeMd(text) {
  return text.replace(/[\\*_~`|]/g, '\\$&');
}

// A plain line that merely *starts* like markdown (typed "# hello", "- x",
// "1. x", "> x") must stay literal, so escape just that first character.
function escapeLineStart(line) {
  if (/^(#{1,3}|-#)\s/.test(line)) return '\\' + line;
  if (/^>(>>)?\s/.test(line)) return '\\' + line;
  if (/^-\s/.test(line)) return '\\' + line;
  const m = line.match(/^(\d+)\.\s/);
  if (m) return m[1] + '\\.' + line.slice(m[1].length + 1);
  return line;
}

// Markers must hug the text: "** bold **" doesn't render, "**bold**" does.
function wrapMd(inner, mark) {
  const m = inner.match(/^(\s*)([\s\S]*?)(\s*)$/);
  return m[2] ? m[1] + mark + m[2] + mark + m[3] : inner;
}

function inlineChildren(node) {
  let out = '';
  node.childNodes.forEach(c => {
    const piece = inlineNode(c);
    // "**b**" directly followed by "*i*" would read as "***i*" — a zero-width
    // space between touching marker runs keeps Discord parsing them apart.
    if (out && piece && out.slice(-1) === piece[0] && '*_~|'.includes(piece[0])) out += '\u200b';
    out += piece;
  });
  return out;
}

function inlineNode(n) {
  if (n.nodeType === 3) {
    return escapeMd(n.nodeValue.replace(/\u200b/g, '').replace(/\u00a0/g, ' '));
  }
  if (n.nodeType !== 1) return '';
  const tag = n.tagName;
  if (tag === 'BR') return '\n';
  if (tag === 'CODE') {
    const t = n.textContent.replace(/\u200b/g, '');
    if (!t.trim()) return t;
    return t.includes('`') ? '`` ' + t + ' ``' : '`' + t + '`';
  }

  let inner = inlineChildren(n);
  switch (tag) {
    case 'B': case 'STRONG': return wrapMd(inner, '**');
    case 'I': case 'EM': return wrapMd(inner, '*');
    case 'U': return wrapMd(inner, '__');
    case 'S': case 'STRIKE': case 'DEL': return wrapMd(inner, '~~');
    case 'A': {
      const href = n.getAttribute('href') || '';
      return /^https?:\/\//i.test(href) && inner.trim() ? `[${inner}](${href})` : inner;
    }
    case 'SPAN': {
      if (n.classList && n.classList.contains('spoiler')) return wrapMd(inner, '||');
      // fallback for browsers that style with CSS instead of <b>/<i>/<u>
      const st = n.style || {};
      if (st.fontWeight === 'bold' || Number(st.fontWeight) >= 600) inner = wrapMd(inner, '**');
      if (st.fontStyle === 'italic') inner = wrapMd(inner, '*');
      const deco = st.textDecorationLine || st.textDecoration || '';
      if (/underline/.test(deco)) inner = wrapMd(inner, '__');
      if (/line-through/.test(deco)) inner = wrapMd(inner, '~~');
      return inner;
    }
    default: return inner;
  }
}

function pushInlineLines(md, lines) {
  if (md.endsWith('\n')) md = md.slice(0, -1); // the trailing <br> browsers keep in an empty line
  md.split('\n').forEach(l => lines.push(escapeLineStart(l)));
}

function listLines(list, depth, lines) {
  let num = 1;
  for (const li of list.children) {
    if (li.tagName !== 'LI') continue;
    let run = '';
    const nested = [];
    li.childNodes.forEach(c => {
      if (c.nodeType === 1 && (c.tagName === 'UL' || c.tagName === 'OL')) nested.push(c);
      else run += inlineNode(c);
    });
    const text = escapeLineStart(run.replace(/\n+$/, '').replace(/\n/g, ' ').trim());
    lines.push('  '.repeat(depth) + (list.tagName === 'OL' ? `${num}. ` : '- ') + text);
    nested.forEach(l => listLines(l, depth + 1, lines));
    num++;
  }
}

function blockNode(n, lines) {
  const tag = n.tagName;
  if (/^H[1-6]$/.test(tag)) {
    const text = escapeLineStart(inlineChildren(n).replace(/\n+/g, ' ').trim());
    if (!text) { lines.push(''); return; }
    const prefix = tag === 'H1' ? '# ' : tag === 'H2' ? '## ' : tag === 'H6' ? '-# ' : '### ';
    lines.push(prefix + text);
  } else if (tag === 'UL' || tag === 'OL') {
    listLines(n, 0, lines);
  } else if (tag === 'BLOCKQUOTE') {
    const inner = [];
    collectBlocks(n, inner);
    inner.forEach(l => lines.push('> ' + l));
  } else if (tag === 'PRE') {
    const code = n.textContent.replace(/\u200b/g, '').replace(/\n$/, '');
    lines.push('```');
    code.split('\n').forEach(l => lines.push(l));
    lines.push('```');
  } else {
    // DIV / P / stray LI: nested blocks recurse, otherwise it's one inline run
    if ([...n.children].some(c => MD_BLOCK_TAGS.has(c.tagName))) collectBlocks(n, lines);
    else pushInlineLines(inlineChildren(n), lines);
  }
}

function collectBlocks(parent, lines) {
  let run = '';
  const flush = () => { if (run !== '') pushInlineLines(run, lines); run = ''; };
  parent.childNodes.forEach(n => {
    if (n.nodeType === 1 && MD_BLOCK_TAGS.has(n.tagName)) { flush(); blockNode(n, lines); }
    else run += inlineNode(n);
  });
  flush();
}

function domToMarkdown(root) {
  const lines = [];
  collectBlocks(root, lines);
  while (lines.length && lines[0].trim() === '') lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.join('\n');
}

/* ═══════════════ list view ═══════════════ */

document.addEventListener('DOMContentLoaded', () => {
  window.SITE_AUTH_READY.then(init);
});

async function init() {
  const loading = document.getElementById('ann-loading-view');
  if (!isEmojiAdmin()) {
    if (loading) loading.style.display = 'none';
    document.getElementById('gate-message').style.display = '';
    return;
  }

  wireModalOverlay();
  document.getElementById('new-announcement-btn').addEventListener('click', openForm);
  try {
    announcements = await api('/api/announcements');
  } catch (err) {
    showToast('Failed to load announcements: ' + err.message);
  } finally {
    if (loading) loading.style.display = 'none';
    document.getElementById('ann-app').style.display = '';
  }
  renderList();
}

function formatWhen(ts) {
  return ts ? new Date(ts).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
}

function chipsHtml(pings) {
  if (!pings || !pings.length) return '';
  return `<div class="ann-chips">${pings.map(p => `<span class="ann-chip">${escapeHtml(p.label)}</span>`).join('')}</div>`;
}

function renderList() {
  const grid = document.getElementById('ann-grid');
  const empty = document.getElementById('ann-empty');
  document.getElementById('ann-count-label').textContent =
    `${announcements.length} announcement${announcements.length === 1 ? '' : 's'}`;
  empty.style.display = announcements.length === 0 ? '' : 'none';

  grid.innerHTML = announcements.map(a => {
    const snippet = mdToPlain(a.text) || (a.gifUrl ? '(GIF only)' : '');
    return `
    <div class="ann-card" data-id="${escapeHtml(a.id)}">
      <div class="ann-card-top">
        <span class="ann-channel">#${escapeHtml(a.channelName)}</span>
        <span class="ann-date">${escapeHtml(formatWhen(a.createdAt))}</span>
      </div>
      ${chipsHtml(a.pings)}
      <div class="ann-snippet">${escapeHtml(snippet)}</div>
      ${a.gifUrl ? `<img class="ann-card-gif" src="${escapeHtml(a.gifUrl)}" alt="" loading="lazy">` : ''}
      <div class="ann-card-foot">Posted by ${escapeHtml(a.posterTag || 'unknown')}</div>
    </div>`;
  }).join('');

  grid.querySelectorAll('.ann-card').forEach(card => {
    card.addEventListener('click', () => openDetail(card.dataset.id));
  });
}

/* ═══════════════ modal plumbing ═══════════════ */

let modalGuard = null; // set by the form: returns true if it's OK to close without asking

function wireModalOverlay() {
  const overlay = document.getElementById('ann-overlay');
  overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) requestCloseModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !document.querySelector('.ui-confirm-overlay')) requestCloseModal();
  });
}

async function requestCloseModal() {
  const overlay = document.getElementById('ann-overlay');
  if (overlay.style.display === 'none') return;
  // The form holds work that's easy to lose with a stray click — ask first.
  if (modalGuard && !modalGuard()) {
    const ok = await confirmDialog({
      title: 'Discard this announcement?',
      message: "What you've written so far will be lost.",
      confirmLabel: 'Discard',
    });
    if (!ok) return;
  }
  closeModal();
}

function closeModal() {
  document.getElementById('ann-overlay').style.display = 'none';
  document.getElementById('ann-card').innerHTML = '';
  modalGuard = null;
  document.removeEventListener('selectionchange', onSelectionChange);
}

function embedPreviewHtml({ pings, text, gifUrl, gifCaption }) {
  const pingLine = pings && pings.length
    ? `<div class="ann-embed-pings">${pings.map(p => `<span class="md-mention">${escapeHtml(p.label)}</span>`).join('')}</div>`
    : '';
  const body = mdToHtml(text || '');
  const caption = gifUrl && gifCaption ? `<div class="md-caption">${escapeHtml(gifCaption)}</div>` : '';
  const gif = gifUrl ? `<img class="ann-embed-gif" src="${escapeHtml(gifUrl)}" alt="">` : '';
  return { pingLine, embed: body + caption + gif };
}

/* ═══════════════ detail modal ═══════════════ */

function openDetail(id) {
  const a = announcements.find(x => x.id === id);
  if (!a) return;
  const { pingLine, embed } = embedPreviewHtml(a);
  const jump = a.guildId && a.channelId && a.id
    ? `https://discord.com/channels/${encodeURIComponent(a.guildId)}/${encodeURIComponent(a.channelId)}/${encodeURIComponent(a.id)}`
    : null;

  const card = document.getElementById('ann-card');
  card.innerHTML = `
    <h2>Announcement</h2>
    <dl class="ann-meta">
      <dt>Channel</dt><dd>#${escapeHtml(a.channelName)}</dd>
      <dt>Posted</dt><dd>${escapeHtml(formatWhen(a.createdAt))}</dd>
      <dt>Posted by</dt><dd>${escapeHtml(a.posterTag || 'unknown')} <span class="modal-hint">(only you can see this)</span></dd>
    </dl>
    ${pingLine}
    <div class="ann-embed-preview">${embed}</div>
    <div class="modal-actions">
      <button class="ann-btn danger" id="ann-delete">Delete</button>
      ${jump ? `<a class="ann-btn" href="${jump}" target="_blank" rel="noopener noreferrer">Open in Discord</a>` : ''}
      <button class="ann-btn" id="ann-close">Close</button>
    </div>`;
  document.getElementById('ann-overlay').style.display = 'flex';
  document.getElementById('ann-close').addEventListener('click', closeModal);
  document.getElementById('ann-delete').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Delete this announcement?',
      message: 'This also deletes the message from Discord.',
      confirmLabel: 'Delete',
    });
    if (!ok) return;
    try {
      await api(`/api/announcements/${encodeURIComponent(a.id)}`, { method: 'DELETE' });
      announcements = announcements.filter(x => x.id !== a.id);
      closeModal();
      renderList();
      showToast('Announcement deleted.');
    } catch (err) {
      showToast('Failed to delete: ' + err.message);
    }
  });
}

/* ═══════════════ create form ═══════════════ */

let pingSelection = []; // [{ type, id?, label }]
let savedRange = null;  // editor selection, kept while focus is on a toolbar control

function editorEl() { return document.getElementById('ann-editor'); }

async function openForm() {
  const btn = document.getElementById('new-announcement-btn');
  btn.disabled = true;
  try {
    if (!optionsCache) optionsCache = await api('/api/announcements/options');
  } catch (err) {
    showToast('Failed to load form data: ' + err.message);
    return;
  } finally {
    btn.disabled = false;
  }

  pingSelection = [];
  savedRange = null;
  const { channels } = optionsCache;

  // channels grouped by their Discord category
  const groups = [];
  channels.forEach(c => {
    const name = c.category || 'No category';
    let g = groups.find(x => x.name === name);
    if (!g) { g = { name, items: [] }; groups.push(g); }
    g.items.push(c);
  });
  const channelOptions = groups.map(g =>
    `<optgroup label="${escapeHtml(g.name)}">${g.items.map(c => `<option value="${escapeHtml(c.id)}">#${escapeHtml(c.name)}</option>`).join('')}</optgroup>`
  ).join('');

  const card = document.getElementById('ann-card');
  card.innerHTML = `
    <h2>New announcement</h2>

    <div class="modal-field">
      <label>Ping <span class="modal-hint">(optional)</span></label>
      <div class="ann-ping-box" id="ann-ping-box">
        <span id="ann-ping-chips" style="display:contents"></span>
        <input type="text" id="ann-ping-input" placeholder="Search people or roles…" autocomplete="off">
        <div class="ann-ping-list" id="ann-ping-list"></div>
      </div>
    </div>

    <div class="modal-field">
      <label>Message</label>
      <div>
        <div class="ann-toolbar" id="ann-toolbar">
          <select id="ann-size" title="Text size">
            <option value="div">Normal</option>
            <option value="h6">Small</option>
            <option value="h3">Large</option>
            <option value="h2">Larger</option>
            <option value="h1">Largest</option>
          </select>
          <span class="ann-tool-sep"></span>
          <button type="button" class="ann-tool" data-cmd="bold" title="Bold"><b>B</b></button>
          <button type="button" class="ann-tool" data-cmd="italic" title="Italic"><i>I</i></button>
          <button type="button" class="ann-tool" data-cmd="underline" title="Underline"><u>U</u></button>
          <button type="button" class="ann-tool" data-cmd="strikeThrough" title="Strikethrough"><s>S</s></button>
          <span class="ann-tool-sep"></span>
          <button type="button" class="ann-tool" data-cmd="insertUnorderedList" title="Bullet list">• List</button>
          <button type="button" class="ann-tool" data-cmd="insertOrderedList" title="Numbered list">1. List</button>
          <button type="button" class="ann-tool" data-act="quote" title="Quote">❝</button>
          <span class="ann-tool-sep"></span>
          <button type="button" class="ann-tool" data-act="code" title="Inline code">&lt;/&gt;</button>
          <button type="button" class="ann-tool" data-act="codeblock" title="Code block">{ }</button>
          <button type="button" class="ann-tool" data-act="spoiler" title="Spoiler">👁</button>
          <button type="button" class="ann-tool" data-act="link" title="Link">🔗</button>
          <span class="ann-tool-sep"></span>
          <button type="button" class="ann-tool" data-act="clear" title="Clear formatting">✕</button>
        </div>
        <div class="ann-link-row" id="ann-link-row" hidden>
          <input type="text" id="ann-link-url" placeholder="https://…" autocomplete="off">
          <button type="button" class="ann-btn" id="ann-link-apply">Add link</button>
        </div>
        <div class="ann-editor is-empty" id="ann-editor" contenteditable="true" role="textbox" aria-multiline="true" data-placeholder="Write your announcement…" spellcheck="true"></div>
        <div class="ann-editor-hint">Discord embeds don't support custom fonts or text colours — everything else here shows up exactly as in the preview below.</div>
      </div>
    </div>

    <div class="modal-field">
      <label>Preview</label>
      <div id="ann-preview-pings"></div>
      <div class="ann-embed-preview" id="ann-preview"></div>
    </div>

    <div class="modal-row">
      <div class="modal-field">
        <label>GIF description</label>
        <input type="text" id="ann-gif-caption" maxlength="200" placeholder="Shown above the GIF" autocomplete="off">
      </div>
      <div class="modal-field">
        <label>GIF link</label>
        <input type="text" id="ann-gif-url" placeholder="https://giphy.com/gifs/…" autocomplete="off">
      </div>
    </div>

    <div class="modal-field">
      <label>Channel</label>
      <select id="ann-channel">
        <option value="">Choose a channel…</option>
        ${channelOptions}
      </select>
    </div>

    <div class="modal-actions">
      <button class="ann-btn" id="ann-cancel">Cancel</button>
      <button class="ann-btn" id="ann-submit">Post announcement</button>
    </div>`;

  document.getElementById('ann-overlay').style.display = 'flex';
  mountPingPicker();
  mountEditor();
  modalGuard = () => !formHasContent();

  ['ann-gif-url', 'ann-gif-caption'].forEach(id => document.getElementById(id).addEventListener('input', updatePreview));
  document.getElementById('ann-cancel').addEventListener('click', requestCloseModal);
  document.getElementById('ann-submit').addEventListener('click', submitForm);
  updatePreview();
}

function formHasContent() {
  return Boolean(
    pingSelection.length ||
    editorEl().textContent.trim() ||
    document.getElementById('ann-gif-url').value.trim() ||
    document.getElementById('ann-gif-caption').value.trim()
  );
}

/* ---------- ping picker ---------- */
function mountPingPicker() {
  const { roles, members } = optionsCache;
  const input = document.getElementById('ann-ping-input');
  const list = document.getElementById('ann-ping-list');
  const chipsEl = document.getElementById('ann-ping-chips');

  const pool = {
    special: [
      { type: 'everyone', label: '@everyone' },
      { type: 'here', label: '@here' },
    ],
    roles: roles.map(r => ({ type: 'role', id: r.id, label: '@' + r.name })),
    people: members.map(m => ({ type: 'user', id: m.id, label: '@' + m.username })),
  };
  const isPicked = (p) => pingSelection.some(s => s.type === p.type && s.id === p.id);

  function renderChips() {
    chipsEl.innerHTML = pingSelection.map((p, i) =>
      `<span class="ann-chip">${escapeHtml(p.label)}<button type="button" data-remove="${i}" aria-label="Remove">×</button></span>`
    ).join('');
    chipsEl.querySelectorAll('[data-remove]').forEach(b => {
      b.addEventListener('mousedown', (e) => {
        e.preventDefault();
        pingSelection.splice(Number(b.dataset.remove), 1);
        renderChips();
        renderList();
        updatePreview();
      });
    });
  }

  function renderList() {
    const q = input.value.trim().toLowerCase().replace(/^@/, '');
    const match = (p) => !isPicked(p) && p.label.toLowerCase().replace(/^@/, '').includes(q);
    const sections = [
      ['Everyone', pool.special.filter(match)],
      ['Roles', pool.roles.filter(match).slice(0, 40)],
      ['People', pool.people.filter(match).slice(0, 40)],
    ].filter(([, items]) => items.length);

    list.innerHTML = sections.length
      ? sections.map(([title, items]) =>
          `<div class="ann-ping-group">${title}</div>` +
          items.map(p => `<button type="button" class="ann-ping-item" data-type="${p.type}" data-id="${escapeHtml(p.id || '')}">${escapeHtml(p.label)}</button>`).join('')
        ).join('')
      : '<div class="ann-ping-empty">No matches.</div>';

    list.querySelectorAll('.ann-ping-item').forEach(btn => {
      btn.addEventListener('mousedown', (e) => {
        e.preventDefault();
        const all = [...pool.special, ...pool.roles, ...pool.people];
        const picked = all.find(p => p.type === btn.dataset.type && (p.id || '') === btn.dataset.id);
        if (picked) pingSelection.push(picked);
        input.value = '';
        renderChips();
        renderList();
        updatePreview();
      });
    });
  }

  input.addEventListener('focus', () => { renderList(); list.classList.add('open'); });
  input.addEventListener('blur', () => list.classList.remove('open'));
  input.addEventListener('input', renderList);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Backspace' && !input.value && pingSelection.length) {
      pingSelection.pop();
      renderChips();
      renderList();
      updatePreview();
    }
  });
  renderChips();
}

/* ---------- rich-text editor ---------- */
function onSelectionChange() {
  const ed = editorEl();
  if (!ed) return;
  const sel = window.getSelection();
  if (!sel.rangeCount) return;
  const range = sel.getRangeAt(0);
  if (!ed.contains(range.commonAncestorContainer)) return;
  savedRange = range.cloneRange();
  syncToolbar();
}

function restoreSelection() {
  const ed = editorEl();
  ed.focus();
  if (savedRange) {
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(savedRange);
  }
}

function closestInEditor(tagNames) {
  const ed = editorEl();
  const sel = window.getSelection();
  let n = sel.anchorNode;
  while (n && n !== ed) {
    if (n.nodeType === 1 && tagNames.includes(n.tagName)) return n;
    n = n.parentNode;
  }
  return null;
}

function syncToolbar() {
  const toolbar = document.getElementById('ann-toolbar');
  if (!toolbar) return;
  toolbar.querySelectorAll('[data-cmd]').forEach(b => {
    let on = false;
    try { on = document.queryCommandState(b.dataset.cmd); } catch { /* unsupported in this browser */ }
    b.classList.toggle('active', on);
  });
  const block = closestInEditor(['H1', 'H2', 'H3', 'H6']);
  document.getElementById('ann-size').value = block ? block.tagName.toLowerCase() : 'div';
  toolbar.querySelector('[data-act="quote"]').classList.toggle('active', Boolean(closestInEditor(['BLOCKQUOTE'])));
  toolbar.querySelector('[data-act="codeblock"]').classList.toggle('active', Boolean(closestInEditor(['PRE'])));
  toolbar.querySelector('[data-act="code"]').classList.toggle('active', Boolean(closestInEditor(['CODE'])));
  toolbar.querySelector('[data-act="spoiler"]').classList.toggle('active', Boolean(closestInEditor(['SPAN']) && closestInEditor(['SPAN']).classList.contains('spoiler')));
}

function wrapSelectionHtml(make) {
  restoreSelection();
  const sel = window.getSelection();
  const text = sel.toString();
  if (!text) { showToast('Select some text first.'); return; }
  document.execCommand('insertHTML', false, make(escapeHtml(text)));
}

function unwrapElement(el) {
  restoreSelection();
  const range = document.createRange();
  range.selectNode(el);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  document.execCommand('insertText', false, el.textContent);
}

function mountEditor() {
  const ed = editorEl();
  const toolbar = document.getElementById('ann-toolbar');
  try {
    document.execCommand('styleWithCSS', false, false);
    document.execCommand('defaultParagraphSeparator', false, 'div');
  } catch { /* older browsers: the span-style fallback in inlineNode covers it */ }

  document.addEventListener('selectionchange', onSelectionChange);
  ed.addEventListener('input', () => { ed.classList.toggle('is-empty', !ed.textContent.trim() && !ed.querySelector('li')); updatePreview(); });
  ed.addEventListener('keyup', syncToolbar);
  ed.addEventListener('mouseup', syncToolbar);

  // Pasted rich text carries fonts/colours/junk markup Discord can't show — keep only the text.
  ed.addEventListener('paste', (e) => {
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData('text/plain');
    document.execCommand('insertText', false, text);
  });

  // Keep the editor's selection when a toolbar button is pressed.
  toolbar.addEventListener('mousedown', (e) => {
    if (e.target.closest('.ann-tool')) e.preventDefault();
  });

  document.getElementById('ann-size').addEventListener('change', (e) => {
    restoreSelection();
    document.execCommand('formatBlock', false, `<${e.target.value}>`);
    updatePreview();
    syncToolbar();
  });

  toolbar.querySelectorAll('.ann-tool').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.dataset.cmd) {
        restoreSelection();
        document.execCommand(btn.dataset.cmd, false, null);
      } else {
        runAction(btn.dataset.act);
      }
      updatePreview();
      syncToolbar();
    });
  });

  const linkRow = document.getElementById('ann-link-row');
  const linkInput = document.getElementById('ann-link-url');
  const applyLink = () => {
    const url = linkInput.value.trim();
    if (!/^https?:\/\/\S+$/i.test(url)) { showToast('Enter a full link starting with https://'); return; }
    restoreSelection();
    if (window.getSelection().isCollapsed) {
      document.execCommand('insertHTML', false, `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`);
    } else {
      document.execCommand('createLink', false, url);
    }
    linkInput.value = '';
    linkRow.hidden = true;
    updatePreview();
  };
  document.getElementById('ann-link-apply').addEventListener('click', applyLink);
  linkInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyLink(); } });
  linkRow.__open = () => { linkRow.hidden = !linkRow.hidden; if (!linkRow.hidden) linkInput.focus(); };
}

function runAction(act) {
  if (act === 'quote') {
    restoreSelection();
    document.execCommand('formatBlock', false, closestInEditor(['BLOCKQUOTE']) ? '<div>' : '<blockquote>');
  } else if (act === 'codeblock') {
    restoreSelection();
    document.execCommand('formatBlock', false, closestInEditor(['PRE']) ? '<div>' : '<pre>');
  } else if (act === 'code') {
    const existing = closestInEditor(['CODE']);
    if (existing) unwrapElement(existing);
    else wrapSelectionHtml(t => `<code>${t}</code>`);
  } else if (act === 'spoiler') {
    const span = closestInEditor(['SPAN']);
    if (span && span.classList.contains('spoiler')) unwrapElement(span);
    else wrapSelectionHtml(t => `<span class="spoiler">${t}</span>`);
  } else if (act === 'link') {
    document.getElementById('ann-link-row').__open();
  } else if (act === 'clear') {
    restoreSelection();
    document.execCommand('removeFormat', false, null);
    document.execCommand('unlink', false, null);
    document.execCommand('formatBlock', false, '<div>');
  }
}

/* ---------- preview + submit ---------- */
function currentFormData() {
  return {
    pings: pingSelection,
    text: domToMarkdown(editorEl()),
    gifUrl: document.getElementById('ann-gif-url').value.trim(),
    gifCaption: document.getElementById('ann-gif-caption').value.trim(),
  };
}

function updatePreview() {
  const data = currentFormData();
  const { pingLine, embed } = embedPreviewHtml(data);
  document.getElementById('ann-preview-pings').innerHTML = pingLine;
  document.getElementById('ann-preview').innerHTML = embed;
}

async function submitForm() {
  const data = currentFormData();
  const channelId = document.getElementById('ann-channel').value;
  if (!data.text && !data.gifUrl) { showToast('Write something or add a GIF first.'); return; }
  if (!channelId) { showToast('Pick a channel to post in.'); return; }

  const btn = document.getElementById('ann-submit');
  btn.disabled = true;
  btn.textContent = 'Posting…';
  try {
    const record = await api('/api/announcements', {
      method: 'POST',
      body: JSON.stringify({
        pings: data.pings.map(p => ({ type: p.type, id: p.id })),
        text: data.text,
        gifUrl: data.gifUrl,
        gifCaption: data.gifCaption,
        channelId,
      }),
    });
    announcements.unshift(record);
    modalGuard = null;
    closeModal();
    renderList();
    showToast('Announcement posted.');
  } catch (err) {
    showToast('Failed to post: ' + err.message);
    btn.disabled = false;
    btn.textContent = 'Post announcement';
  }
}
