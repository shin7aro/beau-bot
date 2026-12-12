// comps.js
// Storage + helpers for reusable team compositions, created with /comp create
// and edited with /comp edit. This replaces the old live-website build pull —
// the site is still useful for looking up exact builds/icons, so a link to it
// gets attached to any event that was posted from a saved comp.

const path = require('path');
const storage = require('./storage');
const weaponAliasStore = require('./weapon-alias-store');

const DB_PATH = path.join(__dirname, 'comps.json'); // local fallback path only
const REDIS_KEY = 'comps';
const BUILDS_LINK = process.env.PUBLIC_URL || 'https://shin7aro.github.io/Rise-of-Dahalo';

// Keep this in sync with CATEGORY_ORDER in index.js.
const CATEGORY_ORDER = ['Tank', 'Support', 'DPS', 'Healer', 'Battlemount'];

async function loadComps() {
  return storage.loadJSON(REDIS_KEY, DB_PATH);
}

async function saveComps(comps) {
  await storage.saveJSON(REDIS_KEY, DB_PATH, comps);
}

function keyFor(label) {
  return label.trim().toLowerCase();
}

// An optional leading emoji on an item line — a custom Discord emoji tag
// (<:name:id> / <a:name:id>), a typed-out ":name:" shortcode, or a single
// unicode emoji character.
const EMOJI_PREFIX_RE = /^(<a?:\w+:\d+>|:\w+:|\p{Extended_Pictographic}\uFE0F?)\s+(.*)$/u;

// Resolves a raw emoji token from the start of an item line into something
// Discord will actually render:
//  - a full custom emoji tag is used as-is
//  - a plain unicode emoji character is used as-is
//  - a typed ":name:" shortcode gets looked up by name against the server's
//    own custom emoji list — Discord's modal text fields don't auto-convert
//    shortcodes into real emoji the way the normal chat box does, so without
//    this the literal text ":name:" would otherwise get treated as part of
//    the item name. If no match is found, it's dropped (falls back to the
//    default icon) rather than leaking ":name:" into the display.
function resolveEmojiToken(token, guild) {
  if (!token) return null;
  if (/^<a?:\w+:\d+>$/.test(token)) return token;

  const shortcode = token.match(/^:(\w+):$/);
  if (shortcode) {
    if (!guild) return null;
    const name = shortcode[1].toLowerCase();
    try {
      const found = guild.emojis.cache.find((e) => e.name && e.name.toLowerCase() === name);
      return found ? found.toString() : null;
    } catch {
      return null;
    }
  }

  return token;
}

// Parses the "Tank / DPS / Healer / Support / Battlemount" text format used by
// both the /comp create and /comp edit modals:
//   Tank
//   🛡️ 1H Mace
//   🔨 Polehammer
//   DPS
//   ⚔️ Carving Sword
//   ⚔️ Carving Sword
// A weapon can appear on more than one line on purpose — each line is its own
// slot, so two identical lines just means two open slots for that weapon,
// no "(1/2)" counter needed. "Name: N" still works as shorthand for N
// duplicate lines.
// A "Party N" line marks the start of a new 20-player party. Composition text
// with no Party headers at all is treated as one single implicit party (fully
// backward compatible with comps saved before this feature existed).
const PARTY_HEADER_RE = /^party\b/i;

// A single roster line can offer more than one acceptable weapon —
// "⚔️ Carving Sword / ⚔️ Spirithunter" — written as multiple "emoji Name"
// segments separated by " / ". Stored as item.options (instead of a single
// name/emoji) so the player (or an officer assigning them) picks exactly
// one when they take the slot; item.signedOptionIndex records which one
// the current occupant chose. Each option can link its own build (set via
// the site editor or the events page), same as a single-choice line's
// item-level link — a raw-text /comp edit still can't express this, so
// carryOverBuildLinks() is what keeps those links from being wiped out.
function parseWeaponSegment(segStr, guild) {
  let seg = segStr.trim();
  let emoji = null;
  const m = seg.match(EMOJI_PREFIX_RE);
  if (m) {
    emoji = resolveEmojiToken(m[1], guild);
    seg = m[2].trim();
  }
  return { name: seg, emoji };
}

// Display label for an item regardless of shape — "Carving Sword" for a
// normal line, "Carving Sword/Spirithunter" for a multi-choice one. Used
// anywhere a plain item.name reference used to be safe to assume. Runs
// each name through weaponAliasStore so a weapon shows under its short
// custom name (set on the Emoji Linking page) wherever one's been set,
// falling back to the official name otherwise.
function itemLabel(item) {
  if (!item) return '';
  return item.options
    ? item.options.map((o) => weaponAliasStore.weaponDisplayName(o.name)).join('/')
    : weaponAliasStore.weaponDisplayName(item.name) || '';
}

// A stable signature for matching the "same slot" across a comp edit/
// refresh — same idea as the old (name, emoji) comparison, just aware
// multi-choice items have no single name/emoji of their own.
function itemSignature(item) {
  return item.options
    ? 'multi:' + item.options.map((o) => `${o.emoji || ''}\u0000${o.name}`).join('\u0001')
    : `single:${item.emoji || ''}\u0000${item.name}`;
}

function parseComposition(raw, guild) {
  const lines = raw
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const grouped = {};
  let current = null;
  let partyIndex = -1; // -1 = no Party header seen yet; items default to party 0

  for (const line of lines) {
    if (PARTY_HEADER_RE.test(line)) {
      partyIndex += 1;
      current = null;
      continue;
    }

    const asCategory = CATEGORY_ORDER.find(
      (c) => c.toLowerCase() === line.toLowerCase().replace(/[:：]$/, '')
    );
    if (asCategory) {
      current = asCategory;
      if (!grouped[current]) grouped[current] = [];
      continue;
    }

    if (!current) continue; // ignore stray lines before the first category header
    if (!grouped[current]) grouped[current] = [];

    const party = partyIndex === -1 ? 0 : partyIndex;

    // Multi-choice line: "emoji Name / emoji Name / ..." — two or more
    // slash-separated weapon segments on one line, all filling the same
    // single slot.
    if (line.includes('/')) {
      const segments = line.split('/').map((s) => s.trim()).filter(Boolean);
      const options = segments.map((seg) => parseWeaponSegment(seg, guild)).filter((o) => o.name);
      if (options.length >= 2) {
        grouped[current].push({ options, party, signups: [], signedOptionIndex: null });
        continue;
      }
      // fewer than 2 valid segments somehow — fall through to normal
      // single-line parsing below instead of dropping the line.
    }

    let emoji = null;
    let rest = line;
    const emojiMatch = line.match(EMOJI_PREFIX_RE);
    if (emojiMatch) {
      emoji = resolveEmojiToken(emojiMatch[1], guild);
      rest = emojiMatch[2].trim();
    }

    const match = rest.match(/^(.*?)[\s]*[:\-][\s]*(\d+)\s*$/);
    let name = rest;
    let count = 1;
    if (match) {
      name = match[1].trim();
      count = Math.max(1, parseInt(match[2], 10));
    }
    if (!name) continue;

    // Expand "Name: N" into N separate one-slot lines, so duplicates never
    // need a merged counter — the display just repeats the row.
    for (let i = 0; i < count; i++) {
      grouped[current].push({ name, emoji, party, signups: [], buildId: null, buildTab: null });
    }
  }

  const categories = {};
  for (const cat of Object.keys(grouped)) {
    categories[cat] = { mode: 'items', items: grouped[cat] };
  }
  return categories;
}

// Inverse of parseComposition — turns stored categories back into editable
// text, used to prefill the /comp edit modal. Collapses consecutive
// duplicate (name + emoji) rows back into the "Name: N" shorthand.
function stringifyComposition(categories) {
  let maxParty = 0;
  for (const cat of CATEGORY_ORDER) {
    const catData = categories[cat];
    if (!catData || !catData.items) continue;
    for (const item of catData.items) maxParty = Math.max(maxParty, item.party || 0);
  }

  const lines = [];
  for (let p = 0; p <= maxParty; p++) {
    if (maxParty > 0) lines.push(`Party ${p + 1}`);

    for (const cat of CATEGORY_ORDER) {
      const catData = categories[cat];
      if (!catData || !catData.items) continue;
      const itemsInParty = catData.items.filter((it) => (it.party || 0) === p);
      if (itemsInParty.length === 0) continue;
      lines.push(cat);

      let i = 0;
      while (i < itemsInParty.length) {
        const item = itemsInParty[i];
        if (item.options) {
          const prefix = (o) => (o.emoji ? `${o.emoji} ${o.name}` : o.name);
          lines.push(item.options.map(prefix).join(' / '));
          i += 1;
          continue;
        }
        let count = 1;
        while (
          i + count < itemsInParty.length &&
          !itemsInParty[i + count].options &&
          itemsInParty[i + count].name === item.name &&
          itemsInParty[i + count].emoji === item.emoji
        ) {
          count++;
        }
        const prefix = item.emoji ? `${item.emoji} ` : '';
        lines.push(count > 1 ? `${prefix}${item.name}: ${count}` : `${prefix}${item.name}`);
        i += count;
      }
    }
  }
  return lines.join('\n');
}

// Expands stored categories into flat, numbered slot rows for display —
// e.g. row 1 and row 2 for two "Carving Sword" lines, instead of a single
// merged "(1/2)" row. Each row carries its parent item's array index (for
// quota mode, itemIndex is not used) so callers can map a dropdown choice
// back to the exact item unambiguously, even when names repeat.
function expandCategoryRows(catData, startNumber = 1) {
  const rows = [];

  if (catData.mode === 'quota') {
    for (let i = 0; i < catData.capacity; i++) {
      const s = catData.signups[i];
      rows.push({
        rowNumber: startNumber + rows.length,
        name: s ? s.weapon : null,
        emoji: null,
        signedUserId: s ? s.userId : null,
      });
    }
    return rows;
  }

  catData.items.forEach((item, itemIndex) => {
    rows.push({
      rowNumber: startNumber + rows.length,
      itemIndex,
      name: item.options ? null : item.name,
      emoji: item.options ? null : item.emoji || null,
      options: item.options || null,
      signedOptionIndex: item.options ? item.signedOptionIndex ?? null : null,
      signedUserId: item.signups[0] || null,
      buildId: item.buildId ?? null,
      buildTab: item.buildTab ?? null,
    });
  });

  return rows;
}

// Fixed party size used only for numbering offsets — Party 2 always starts
// at 21 even if Party 1 only has a handful of slots filled in, matching how
// Albion's own party system reserves 20 slots per party regardless of size.
const PARTY_SIZE = 20;

// Expands every category in CATEGORY_ORDER into one flat list, numbered
// per-party: Party 1 gets rows 1-20, Party 2 gets 21-40, etc. — the offset is
// fixed to the party's position, not to how many rows the previous party
// actually used. Comps with no party structure behave exactly as before
// (everything is "party 0", offset 0).
function expandAllCategoryRows(categories, categoryOrder = CATEGORY_ORDER) {
  let maxParty = 0;
  for (const cat of categoryOrder) {
    const catData = categories[cat];
    if (!catData || catData.mode === 'quota' || !catData.items) continue;
    for (const item of catData.items) maxParty = Math.max(maxParty, item.party || 0);
  }

  const allRows = [];
  for (let p = 0; p <= maxParty; p++) {
    let counter = p * PARTY_SIZE;

    for (const cat of categoryOrder) {
      const catData = categories[cat];
      if (!catData) continue;

      if (catData.mode === 'quota') {
        if (p !== 0) continue; // legacy quota categories only ever occupy party 1
        for (let i = 0; i < catData.capacity; i++) {
          counter++;
          const s = catData.signups[i];
          allRows.push({
            rowNumber: counter,
            party: 0,
            category: cat,
            name: s ? s.weapon : null,
            emoji: null,
            signedUserId: s ? s.userId : null,
          });
        }
        continue;
      }

      catData.items.forEach((item, itemIndex) => {
        if ((item.party || 0) !== p) return;
        counter++;
        allRows.push({
          rowNumber: counter,
          party: p,
          category: cat,
          itemIndex,
          name: item.options ? null : item.name,
          emoji: item.options ? null : item.emoji || null,
          options: item.options || null,
          signedOptionIndex: item.options ? item.signedOptionIndex ?? null : null,
          signedUserId: item.signups[0] || null,
          buildId: item.buildId ?? null,
          buildTab: item.buildTab ?? null,
        });
      });
    }
  }
  return allRows;
}

// Re-applies a (possibly edited) saved comp onto an already-posted event's
// categories. Tries to keep every existing sign-up attached to the same
// logical slot — matched by (party, weapon name, emoji) — so a routine edit
// (fixing a typo, swapping one weapon) doesn't bump people who are already
// signed up. Any sign-up that no longer has a matching slot (its weapon/party
// was removed or reduced) is dropped and reported back to the caller so the
// organizer can follow up with that person.
function refreshEventCategories(oldCategories, newCategories) {
  const categories = {};
  const dropped = [];

  for (const cat of CATEGORY_ORDER) {
    const newCatData = newCategories[cat];
    if (!newCatData) continue; // category no longer exists in the comp

    if (newCatData.mode === 'quota') {
      // legacy quota categories aren't affected by refresh; keep as-is
      categories[cat] = JSON.parse(JSON.stringify(newCatData));
      continue;
    }

    const freshItems = newCatData.items.map((item) => ({
      ...item,
      signups: [],
      ...(item.options ? { signedOptionIndex: null } : {}),
    }));
    const used = new Array(freshItems.length).fill(false);

    const oldCatData = oldCategories[cat];
    if (oldCatData && oldCatData.mode !== 'quota' && oldCatData.items) {
      for (const oldItem of oldCatData.items) {
        const userId = oldItem.signups && oldItem.signups[0];
        if (!userId) continue;

        const matchIdx = freshItems.findIndex(
          (ni, idx) => !used[idx] && (ni.party || 0) === (oldItem.party || 0) && itemSignature(ni) === itemSignature(oldItem)
        );

        if (matchIdx !== -1) {
          freshItems[matchIdx].signups.push(userId);
          if (oldItem.options) freshItems[matchIdx].signedOptionIndex = oldItem.signedOptionIndex ?? null;
          used[matchIdx] = true;
        } else {
          dropped.push({ userId, category: cat, name: itemLabel(oldItem), party: oldItem.party || 0 });
        }
      }
    }

    categories[cat] = { mode: 'items', items: freshItems };
  }

  // categories that existed before but were removed entirely from the comp
  for (const cat of Object.keys(oldCategories)) {
    if (categories[cat]) continue;
    const oldCatData = oldCategories[cat];
    if (!oldCatData || oldCatData.mode === 'quota' || !oldCatData.items) continue;
    for (const item of oldCatData.items) {
      const userId = item.signups && item.signups[0];
      if (userId) dropped.push({ userId, category: cat, name: itemLabel(item), party: item.party || 0 });
    }
  }

  return { categories, dropped };
}

// A raw-text /comp edit on Discord has no way to express a build link, so
// parseComposition() always comes back with buildId/buildTab set to null.
// Without this, editing a comp's text on Discord would silently wipe out
// every link the site editor had set up. We carry links forward by matching
// old vs new items on (party, name, emoji) — the same identity key used
// elsewhere in this file — same as refreshEventCategories does for signups.
function carryOverBuildLinks(oldCategories, newCategories) {
  for (const cat of Object.keys(newCategories)) {
    const newCatData = newCategories[cat];
    const oldCatData = oldCategories[cat];
    if (!newCatData || !newCatData.items || !oldCatData || !oldCatData.items) continue;

    const used = new Array(oldCatData.items.length).fill(false);
    for (const item of newCatData.items) {
      if (item.options) {
        // Multi-choice line — match the whole option set (same identity
        // key itemSignature() uses elsewhere), then carry each option's
        // own build link across by its position within that set.
        const matchIdx = oldCatData.items.findIndex(
          (oi, idx) =>
            !used[idx] &&
            oi.options &&
            (oi.party || 0) === (item.party || 0) &&
            itemSignature(oi) === itemSignature(item)
        );
        if (matchIdx !== -1) {
          const oldOptions = oldCatData.items[matchIdx].options;
          item.options.forEach((opt, oi) => {
            opt.buildId = oldOptions[oi] ? oldOptions[oi].buildId ?? null : null;
            opt.buildTab = oldOptions[oi] ? oldOptions[oi].buildTab ?? null : null;
          });
          used[matchIdx] = true;
        }
        continue;
      }
      const matchIdx = oldCatData.items.findIndex(
        (oi, idx) =>
          !used[idx] &&
          !oi.options &&
          (oi.party || 0) === (item.party || 0) &&
          oi.name === item.name &&
          oi.emoji === item.emoji
      );
      if (matchIdx !== -1) {
        item.buildId = oldCatData.items[matchIdx].buildId ?? null;
        item.buildTab = oldCatData.items[matchIdx].buildTab ?? null;
        used[matchIdx] = true;
      }
    }
  }
  return newCategories;
}

async function createCompUnlocked({ label, compositionRaw, userId, guild }) {
  const categories = parseComposition(compositionRaw, guild);
  if (Object.keys(categories).length === 0) return null;

  const comps = await loadComps();
  const key = keyFor(label);
  comps[key] = {
    label: label.trim(),
    categories,
    createdBy: userId,
    updatedBy: userId,
    updatedAt: Date.now(),
  };
  await saveComps(comps);
  return comps[key];
}

// newLabel may be the same as the old one (rename support is just "free" here).
async function updateCompUnlocked({ key, newLabel, compositionRaw, userId, guild }) {
  const categories = parseComposition(compositionRaw, guild);
  if (Object.keys(categories).length === 0) return null;

  const comps = await loadComps();
  const existing = comps[key];
  if (!existing) return null;

  carryOverBuildLinks(existing.categories, categories);

  const newKey = keyFor(newLabel);
  delete comps[key];
  comps[newKey] = {
    label: newLabel.trim(),
    categories,
    createdBy: existing.createdBy,
    updatedBy: userId,
    updatedAt: Date.now(),
  };
  await saveComps(comps);
  return comps[newKey];
}

async function deleteCompUnlocked(key) {
  const comps = await loadComps();
  if (!comps[key]) return false;
  delete comps[key];
  await saveComps(comps);
  return true;
}

// Deep clone so multiple events built from the same saved comp don't end up
// sharing (and corrupting) the same signups arrays.
function cloneCategories(categories) {
  return JSON.parse(JSON.stringify(categories));
}

// ── Structured (site) API ──────────────────────────────────────────────
// The Discord /comp create|edit flow works from a single block of raw text
// (parseComposition/stringifyComposition above). The site's comp editor
// instead sends already-structured categories straight from its form state,
// including each item's buildId/buildTab — so no text round-trip needed.

function normalizeStructuredCategories(categories) {
  const out = {};
  for (const cat of CATEGORY_ORDER) {
    const catData = categories[cat];
    if (!catData || !Array.isArray(catData.items) || catData.items.length === 0) continue;
    out[cat] = {
      mode: 'items',
      items: catData.items
        .map((it) => {
          // Multi-choice line — two or more weapon options sharing one
          // slot (see itemLabel/itemSignature above). Each option can link
          // its own build, same as a single-choice line's item-level link.
          if (Array.isArray(it.options) && it.options.length >= 2) {
            const options = it.options
              .map((o) => ({
                name: String((o && o.name) || '').trim(),
                emoji: (o && o.emoji) || null,
                buildId: (o && o.buildId) ?? null,
                buildTab: (o && o.buildTab) ?? null,
              }))
              .filter((o) => o.name);
            if (options.length < 2) return null;
            return {
              options,
              party: Number.isInteger(it.party) ? it.party : 0,
              signups: [],
              signedOptionIndex: null,
            };
          }
          return {
            name: String(it.name || '').trim(),
            emoji: it.emoji || null,
            party: Number.isInteger(it.party) ? it.party : 0,
            signups: [],
            buildId: it.buildId ?? null,
            buildTab: it.buildTab ?? null,
          };
        })
        .filter((it) => it && (it.options || it.name)),
    };
  }
  return out;
}

async function listComps() {
  const comps = await loadComps();
  return Object.entries(comps).map(([key, c]) => ({ key, ...c }));
}

async function getCompByKey(key) {
  const comps = await loadComps();
  return comps[key] || null;
}

async function createCompStructuredUnlocked({ label, categories, userId, eventType, iconWeapon }) {
  const clean = normalizeStructuredCategories(categories);
  if (Object.keys(clean).length === 0) return null;

  const comps = await loadComps();
  const key = keyFor(label);
  if (comps[key]) return null; // caller should use update instead

  comps[key] = {
    label: label.trim(),
    categories: clean,
    eventType: eventType || null, // PVP / PVE / Gank / null
    iconWeapon: iconWeapon || null, // main weapon icon for card thumbnail
    createdBy: userId,
    updatedBy: userId,
    updatedAt: Date.now(),
  };
  await saveComps(comps);
  return { key, ...comps[key] };
}

async function updateCompStructuredUnlocked({ key, newLabel, categories, userId, eventType, iconWeapon }) {
  const clean = normalizeStructuredCategories(categories);
  if (Object.keys(clean).length === 0) return null;

  const comps = await loadComps();
  const existing = comps[key];
  if (!existing) return null;

  const newKey = keyFor(newLabel);
  if (newKey !== key && comps[newKey]) return null; // name collision

  delete comps[key];
  comps[newKey] = {
    label: newLabel.trim(),
    categories: clean,
    eventType: eventType !== undefined ? eventType : (existing.eventType || null),
    iconWeapon: iconWeapon !== undefined ? iconWeapon : (existing.iconWeapon || null),
    createdBy: existing.createdBy,
    updatedBy: userId,
    updatedAt: Date.now(),
  };
  await saveComps(comps);
  return { key: newKey, ...comps[newKey] };
}

// Every comp mutation is a load → change → save of the one comps blob, so
// each runs under storage.withKeyLock — two officers saving different comps
// at the same moment used to lose whichever save landed first.
const withCompsLock = (fn) => (...args) => storage.withKeyLock(REDIS_KEY, () => fn(...args));
const createComp = withCompsLock(createCompUnlocked);
const updateComp = withCompsLock(updateCompUnlocked);
const deleteComp = withCompsLock(deleteCompUnlocked);
const createCompStructured = withCompsLock(createCompStructuredUnlocked);
const updateCompStructured = withCompsLock(updateCompStructuredUnlocked);

// Deep-links straight to a specific build on the War Ledger — e.g. so a
// posted event's roster can point at the exact gear for a role, not just
// the ledger's homepage. Returns null if this row has no linked build.
function buildLinkFor(row) {
  if (row.buildId == null || !row.buildTab) return null;
  return `${BUILDS_LINK}/builds.html?tab=${encodeURIComponent(row.buildTab)}&build=${encodeURIComponent(row.buildId)}`;
}

module.exports = {
  CATEGORY_ORDER,
  BUILDS_LINK,
  loadComps,
  saveComps,
  keyFor,
  parseComposition,
  stringifyComposition,
  createComp,
  updateComp,
  deleteComp,
  cloneCategories,
  expandCategoryRows,
  expandAllCategoryRows,
  refreshEventCategories,
  carryOverBuildLinks,
  listComps,
  getCompByKey,
  createCompStructured,
  updateCompStructured,
  buildLinkFor,
  itemLabel,
};
