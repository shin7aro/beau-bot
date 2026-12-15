// killboard-card.js
// ──────────────────────────────────────────────────────────────────────
// Draws a kill as a PNG for Discord, laid out like the killboard pop-up:
// kind (Kill / Death / Assist), killer (or our member, on an assist) on
// the left and the victim on the right with their gear, fame above and
// silver below the arrow between them, participants, then the victim's
// inventory.
//
// It isn't a browser screenshot (that would need a whole browser running
// on the server); it's the same picture built as an SVG and turned into a
// PNG with `sharp`, like build-card-image.js. Item icons come from
// render.albiononline.com and are embedded in the SVG; an icon that fails
// to load leaves an empty tile.
// ──────────────────────────────────────────────────────────────────────

const sharp = require('sharp');
const themeStore = require('./theme-store');

const W = 760;
const PAD = 28;
const GEAR_TILE = 56;
const GEAR_GAP = 6;
const INV_TILE = 48;
const INV_GAP = 5;
const FONT = "Inter, 'DejaVu Sans', 'Liberation Sans', Arial, sans-serif";
const MONO = "'JetBrains Mono', 'DejaVu Sans Mono', 'Liberation Mono', monospace";
const GUILD_NAME = 'Rise Of Dahalo';

// The site's three themes, so the card matches the site.
const PALETTES = {
  old: { bg: '#1e1730', tile: '#271f3d', line: 'rgba(164,144,194,0.30)', ink: '#e6e6fa', dim: '#b9b0d4', faint: '#847a9c', kill: '#6bab7a', death: '#c75847', assist: '#5d8fc9' },
  new: { bg: '#14100a', tile: '#1c1710', line: 'rgba(240,181,61,0.32)', ink: '#f2e8d4', dim: '#cabb95', faint: '#8c7f61', kill: '#8ed19c', death: '#d4304f', assist: '#7fb2e6' },
  xmas: { bg: '#0b2033', tile: '#10304b', line: 'rgba(210,235,255,0.40)', ink: '#ffffff', dim: '#c4dcf0', faint: '#80a3c2', kill: '#76e3b3', death: '#ff7a8c', assist: '#7cc4ff' },
};
const FAME_RED = '#ff5a4f';
const SILVER = '#e4e9f0';

const GEAR_LAYOUT = [['bag', 'head', 'cape'], ['main', 'chest', 'off'], ['potion', 'shoes', 'food'], [null, 'mount', null]];
const KIND_LABEL = { kill: 'Kill', death: 'Death', assist: 'Assist' };

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function num(n) {
  return Math.round(Number(n) || 0).toLocaleString('en-US');
}
function clip(s, max) {
  s = String(s || '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

// ── icons ────────────────────────────────────────────────────────────────
const iconCache = new Map(); // "TYPE:Q" -> data URI ('' when it failed)
const ICON_CACHE_MAX = 600;

async function fetchIcon(type, quality) {
  const key = `${type}:${quality}`;
  if (iconCache.has(key)) return iconCache.get(key);
  let uri = '';
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(`https://render.albiononline.com/v1/item/${encodeURIComponent(type)}.png?quality=${quality}&size=96`, { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) {
      const png = await sharp(Buffer.from(await res.arrayBuffer())).resize(96, 96, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
      uri = `data:image/png;base64,${png.toString('base64')}`;
    }
  } catch {
    uri = '';
  }
  iconCache.set(key, uri);
  if (iconCache.size > ICON_CACHE_MAX) iconCache.delete(iconCache.keys().next().value);
  return uri;
}

function parseEntry(entry) {
  const [type, quality, count] = String(entry || '').split(':');
  return type ? { type, quality: Math.max(1, Number(quality) || 1), count: Number(count) || 1 } : null;
}

async function loadIcons(entries) {
  const list = [...new Set(entries.filter(Boolean).map((e) => { const p = parseEntry(e); return p ? `${p.type}:${p.quality}` : null; }).filter(Boolean))];
  const out = new Map();
  for (let i = 0; i < list.length; i += 10) {
    await Promise.all(list.slice(i, i + 10).map(async (k) => {
      const [type, q] = k.split(':');
      out.set(k, await fetchIcon(type, q));
    }));
  }
  return out;
}

// ── drawing ──────────────────────────────────────────────────────────────
const SLOT_LABEL = { bag: 'Bag', head: 'Head', cape: 'Cape', main: 'Weapon', chest: 'Chest', off: 'Off-hand', potion: 'Potion', shoes: 'Shoes', food: 'Food' };

function tile(x, y, size, entry, icons, pal, countBadge = false, emptyLabel = '') {
  const p = parseEntry(entry);
  const uri = p ? icons.get(`${p.type}:${p.quality}`) : '';
  let s = `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="9" fill="${pal.tile}" stroke="${pal.line}" stroke-width="1"/>`;
  if (!p && emptyLabel) s += `<text x="${x + size / 2}" y="${y + size / 2 + 4}" text-anchor="middle" font-family="${FONT}" font-size="10.5" fill="${pal.faint}">${esc(emptyLabel)}</text>`;
  if (uri) s += `<image x="${x + 1}" y="${y + 1}" width="${size - 2}" height="${size - 2}" href="${uri}" xlink:href="${uri}"/>`;
  if (countBadge && p && p.count > 1) {
    const label = String(p.count);
    const w = 8 + label.length * 7;
    s += `<rect x="${x + 2}" y="${y + 2}" width="${w}" height="15" rx="4" fill="rgba(0,0,0,0.6)"/>`;
    s += `<text x="${x + 2 + w / 2}" y="${y + 13.5}" text-anchor="middle" font-family="${MONO}" font-size="11" font-weight="700" fill="#ffffff">${esc(label)}</text>`;
  }
  return s;
}

function gearGrid(x, y, gear, icons, pal) {
  let s = '';
  GEAR_LAYOUT.forEach((row, r) => row.forEach((slot, c) => {
    if (!slot) return;
    if (slot === 'mount' && !gear.mount) return;
    s += tile(x + c * (GEAR_TILE + GEAR_GAP), y + r * (GEAR_TILE + GEAR_GAP), GEAR_TILE, gear[slot], icons, pal, true, SLOT_LABEL[slot]);
  }));
  return s;
}

function sideBlock(p, role, align, pal) {
  const x = align === 'left' ? PAD : W - PAD;
  const anchor = align === 'left' ? 'start' : 'end';
  const guild = `${p.guild || 'No guild'}${p.alliance ? ` [${p.alliance}]` : ''}`;
  return `
    <text x="${x}" y="104" text-anchor="${anchor}" font-family="${FONT}" font-size="11.5" font-weight="700" letter-spacing="1.4" fill="${pal.faint}">${esc(role.toUpperCase())}</text>
    <text x="${x}" y="130" text-anchor="${anchor}" font-family="${FONT}" font-size="21" font-weight="700" fill="${pal.ink}">${esc(clip(p.name, 22))}</text>
    <text x="${x}" y="152" text-anchor="${anchor}" font-family="${FONT}" font-size="13.5" fill="${pal.dim}">${esc(clip(guild, 30))} · IP ${num(p.ip)}</text>`;
}

function starPath(cx, cy, r, color) {
  const pts = [];
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const rr = i % 2 ? r * 0.45 : r;
    pts.push(`${(cx + rr * Math.cos(a)).toFixed(1)},${(cy + rr * Math.sin(a)).toFixed(1)}`);
  }
  return `<polygon points="${pts.join(' ')}" fill="${color}"/>`;
}
function coin(cx, cy, r) {
  return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${SILVER}"/><circle cx="${cx}" cy="${cy}" r="${r * 0.65}" fill="none" stroke="rgba(0,0,0,0.28)" stroke-width="1.6"/>`;
}
// A value with its icon after it, centred on cx (text width estimated from
// the monospace font, ~0.6 em per character).
function valueWithIcon(cx, y, text, color, icon) {
  const size = 17;
  const tw = text.length * size * 0.6;
  const total = tw + 6 + 14;
  const x0 = cx - total / 2;
  const iconSvg = icon === 'star' ? starPath(x0 + tw + 6 + 7, y - 6, 8, FAME_RED) : coin(x0 + tw + 6 + 7, y - 6, 7);
  return `<text x="${x0}" y="${y}" font-family="${MONO}" font-size="${size}" font-weight="700" fill="${color}">${esc(text)}</text>${iconSvg}`;
}

// Participant names, wrapped to the card width (estimated text widths).
function wrapNames(parts, maxWidth, fontSize) {
  const lines = [[]];
  let width = 0;
  for (const part of parts) {
    const w = (part.text.length + 2) * fontSize * 0.56;
    if (width + w > maxWidth && lines[lines.length - 1].length) { lines.push([]); width = 0; }
    lines[lines.length - 1].push(part);
    width += w;
  }
  return lines;
}

function leadMember(ev) {
  const ours = (ev.helpers || []).filter((h) => h.ours || h.guild === GUILD_NAME);
  if (!ours.length) return null;
  const h = ours.slice().sort((a, b) => (b.damage - a.damage) || (b.healing - a.healing))[0];
  return { ...h, gear: h.gear || (h.main ? { main: h.main } : {}) };
}

// The participants line, same rules as the pop-up: up to 5, most damage or
// healing first; on an assist the actual killer first (bold) and our
// member on the left left out.
function participants(ev, lead) {
  let people = (ev.helpers || []).slice().sort((a, b) => (b.damage + b.healing) - (a.damage + a.healing));
  if (lead) people = [{ name: ev.killer.name, isKiller: true }, ...people.filter((h) => h.name !== lead.name)];
  if (!people.length) return null;
  const shown = people.slice(0, 5);
  const more = Math.max(people.length, (ev.players || 1) - 1) - shown.length;
  return { shown, more };
}

async function renderKillCard(ev, { inventory } = {}) {
  const theme = await themeStore.loadTheme().catch(() => 'old');
  const pal = PALETTES[theme] || PALETTES.old;
  const kindColor = pal[ev.kind] || pal.kill;
  const lead = ev.kind === 'assist' ? leadMember(ev) : null;
  const left = lead || ev.killer;
  const inv = Array.isArray(inventory) ? inventory : (Array.isArray(ev.inv) ? ev.inv : []);
  const icons = await loadIcons([...Object.values(left.gear || {}), ...Object.values(ev.victim.gear || {}), ...inv]);

  const gearW = 3 * GEAR_TILE + 2 * GEAR_GAP;
  const gearTop = 170;
  const gearRows = (left.gear && left.gear.mount) || (ev.victim.gear && ev.victim.gear.mount) ? 4 : 3;
  const gearBottom = gearTop + gearRows * GEAR_TILE + (gearRows - 1) * GEAR_GAP;
  const midY = gearTop + (3 * GEAR_TILE + 2 * GEAR_GAP) / 2;

  let y = gearBottom + 40;
  let body = '';
  const parts = participants(ev, lead);
  if (parts) {
    body += `<text x="${PAD}" y="${y}" font-family="${FONT}" font-size="16" font-weight="700" fill="${pal.ink}">Participants</text>`;
    y += 26;
    const items = parts.shown.map((p) => ({ text: p.name, bold: Boolean(p.isKiller || (!lead && (p.ours || p.guild === GUILD_NAME))) }));
    if (parts.more > 0) items.push({ text: `+${parts.more} more`, more: true });
    const lines = wrapNames(items, W - 2 * PAD, 15);
    for (const line of lines) {
      const spans = line.map((p, i) => {
        const sep = i < line.length - 1 && !line[i + 1].more ? ', ' : ' ';
        if (p.more) return `<tspan fill="${pal.faint}" font-size="13.5">${esc(p.text)}</tspan>`;
        return `<tspan fill="${p.bold ? pal.ink : pal.dim}" font-weight="${p.bold ? 700 : 400}">${esc(p.text)}</tspan><tspan fill="${pal.dim}">${sep}</tspan>`;
      }).join('');
      body += `<text x="${PAD}" y="${y}" font-family="${FONT}" font-size="15" xml:space="preserve">${spans}</text>`;
      y += 22;
    }
    y += 14;
  }

  if (inv.length) {
    body += `<text x="${PAD}" y="${y}" font-family="${FONT}" font-size="16" font-weight="700" fill="${pal.ink}">${esc(clip(ev.victim.name, 24))}'s inventory</text>`;
    y += 14;
    const cols = Math.floor((W - 2 * PAD + INV_GAP) / (INV_TILE + INV_GAP));
    inv.forEach((entry, i) => {
      body += tile(PAD + (i % cols) * (INV_TILE + INV_GAP), y + Math.floor(i / cols) * (INV_TILE + INV_GAP), INV_TILE, entry, icons, pal, true);
    });
    y += Math.ceil(inv.length / cols) * (INV_TILE + INV_GAP) + 10;
  }
  const H = Math.max(y + PAD - 10, gearBottom + PAD);

  const silver = typeof ev.lost === 'number' && ev.lost > 0
    ? valueWithIcon(W / 2, midY + 46, num(ev.lost), SILVER, 'coin') : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
    <rect width="${W}" height="${H}" rx="18" fill="${pal.bg}"/>
    <rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="18" fill="none" stroke="${pal.line}"/>
    <text x="${PAD}" y="64" font-family="${FONT}" font-size="38" font-weight="800" fill="${kindColor}">${KIND_LABEL[ev.kind] || 'Kill'}</text>
    ${sideBlock(left, lead ? 'Guild member' : 'Killer', 'left', pal)}
    ${sideBlock(ev.victim, 'Victim', 'right', pal)}
    ${gearGrid(PAD, gearTop, left.gear || {}, icons, pal)}
    ${gearGrid(W - PAD - gearW, gearTop, ev.victim.gear || {}, icons, pal)}
    ${valueWithIcon(W / 2, midY - 30, num(ev.fame), FAME_RED, 'star')}
    <path d="M${W / 2 - 16} ${midY} h32 M${W / 2 + 6} ${midY - 10} l10 10 l-10 10" fill="none" stroke="${kindColor}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
    ${silver}
    ${body}
  </svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

module.exports = { renderKillCard, leadMember };
