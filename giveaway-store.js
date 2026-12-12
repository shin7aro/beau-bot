// giveaway-store.js
// ──────────────────────────────────────────────────────────────────────
// Saved giveaways (the officer Giveaways page and the /giveaway command)
// plus the draw itself.
//
// Every real draw is stored with its full entrant list (who could win and
// how many tickets each had), its winners, and any rerolls — so anyone
// with access can check afterwards who entered and how the result came
// about. Test draws from the page are never stored.
//
// The draw is a weighted pick without replacement using crypto.randomInt
// (an unbiased, cryptographically secure source). The old /giveaway used
// `sort(() => Math.random() - 0.5)`, which doesn't shuffle evenly.
//
// Two kinds of giveaway:
//   - instant: an officer draws on the spot from a computed entrant list
//     (status "drawn" from the start — older records have no status at
//     all and count as drawn too);
//   - open ("signup" pool): members press "Enter giveaway" on the Discord
//     message or the site until `endsAt`, then giveaway-live.js draws the
//     winners automatically. Status goes open → drawing → drawn, or
//     open → cancelled. `entries` holds everyone who pressed Enter;
//     `entrants` is filled in at draw time with the ones still eligible.
//
// Shape in Redis: { items: { [id]: record } }. Updates go through
// storage.updateJSON (one locked load → change → save), so two officers
// rerolling or ticking "prize handed out" at once can't overwrite each
// other.
// ──────────────────────────────────────────────────────────────────────

const crypto = require('crypto');
const path = require('path');
const storage = require('./storage');

const REDIS_KEY = 'giveaways';
const DB_PATH = path.join(__dirname, 'giveaways.json'); // local fallback path only
const MAX_RECORDS = 300; // oldest are dropped past this, entrant lists make records big

// Weighted pick of up to `count` winners, no one twice. Each entrant is
// { id, tickets, ... }; their odds on each pick are tickets / tickets left.
// `randomInt(n)` must return an integer in [0, n) — injectable for tests.
function drawWeighted(entrants, count, randomInt = crypto.randomInt) {
  const pool = entrants.filter((e) => e && e.tickets > 0).map((e) => ({ ...e }));
  const winners = [];
  while (winners.length < count && pool.length) {
    const total = pool.reduce((sum, e) => sum + e.tickets, 0);
    let roll = randomInt(total);
    let index = 0;
    for (; index < pool.length; index++) {
      if (roll < pool[index].tickets) break;
      roll -= pool[index].tickets;
    }
    winners.push(pool.splice(index, 1)[0]);
  }
  return winners;
}

function emptyStore() {
  return { items: {} };
}

function normalize(data) {
  if (!data || typeof data !== 'object' || !data.items || typeof data.items !== 'object') return emptyStore();
  return data;
}

async function loadAll() {
  return normalize(await storage.loadJSON(REDIS_KEY, DB_PATH));
}

// Newest first. Summaries leave the (large) entrant list out.
async function list() {
  const { items } = await loadAll();
  return Object.values(items)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map(summarize);
}

function statusOf(record) {
  return record.status || 'drawn';
}

function summarize(record) {
  const { entrants, entries, ...rest } = record;
  return {
    ...rest,
    status: statusOf(record),
    entrantCount: (entrants || []).length,
    entryCount: (entries || []).length,
  };
}

// Open giveaways (members can still enter), soonest deadline first.
async function listOpen() {
  const { items } = await loadAll();
  return Object.values(items)
    .filter((r) => statusOf(r) === 'open')
    .sort((a, b) => a.endsAt - b.endsAt);
}

// Giveaways whose deadline has passed and still need drawing — including
// any stuck in "drawing" for a while (the process restarted mid-draw).
async function listDue(now = Date.now()) {
  const { items } = await loadAll();
  return Object.values(items).filter((r) =>
    (statusOf(r) === 'open' && r.endsAt <= now) ||
    (statusOf(r) === 'drawing' && (r.drawingAt || 0) < now - 5 * 60 * 1000));
}

// Adds someone to an open giveaway. `check(record)` may return a reason
// string to refuse them (eligibility rules live in giveaway-live.js).
// Returns { record, already } | { error, reason? }.
async function enter(id, user, check) {
  const out = await update(id, async (record) => {
    if (statusOf(record) !== 'open' || record.endsAt <= Date.now()) return { error: 'closed' };
    record.entries = record.entries || [];
    if (record.entries.some((e) => e.id === user.id)) return { already: true };
    const reason = check ? await check(record) : null;
    if (reason) return { error: 'not_eligible', reason };
    record.entries.push({ id: user.id, username: user.username, at: Date.now() });
    return { already: false };
  });
  if (!out) return { error: 'not_found' };
  if (out.result.error) return out.result;
  return { record: out.record, already: out.result.already };
}

async function leave(id, userId) {
  const out = await update(id, (record) => {
    if (statusOf(record) !== 'open' || record.endsAt <= Date.now()) return { error: 'closed' };
    const before = (record.entries || []).length;
    record.entries = (record.entries || []).filter((e) => e.id !== userId);
    return { removed: record.entries.length < before };
  });
  if (!out) return { error: 'not_found' };
  if (out.result.error) return out.result;
  return { record: out.record, removed: out.result.removed };
}

// Officer-only, open giveaways: quietly keep someone out of the draw (or
// put them back). They stay in `entries` — and still see themselves as
// entered — but the draw skips anyone in `hidden`.
async function setHidden(id, userId, hidden) {
  const out = await update(id, (record) => {
    if (statusOf(record) !== 'open') return { error: 'not_open' };
    if (!(record.entries || []).some((e) => e.id === userId)) return { error: 'not_entered' };
    const set = new Set(record.hidden || []);
    if (hidden) set.add(userId); else set.delete(userId);
    record.hidden = [...set];
    return {};
  });
  if (!out) return { error: 'not_found' };
  if (out.result.error) return out.result;
  return { record: out.record };
}

// Claims the right to send a reminder now: for the automatic one, only if
// its interval has passed; for a manual one, at most once every
// MANUAL_REMINDER_COOLDOWN_MS. Returns the record (with lastReminderAt
// already set, so two checks can't both send) or null.
const MANUAL_REMINDER_COOLDOWN_MS = 2 * 60 * 1000;
async function claimReminder(id, { manual = false, now = Date.now() } = {}) {
  const out = await update(id, (record) => {
    if (statusOf(record) !== 'open' || record.endsAt <= now) return { error: 'not_open' };
    const last = record.lastReminderAt || 0;
    if (manual) {
      if (now - last < MANUAL_REMINDER_COOLDOWN_MS) return { error: 'too_soon' };
    } else {
      const every = (record.reminderEveryMin || 0) * 60 * 1000;
      if (!every) return { error: 'off' };
      if (now - (last || record.createdAt) < every) return { error: 'not_due' };
      if (record.endsAt - now < 2 * 60 * 1000) return { error: 'not_due' }; // about to be drawn anyway
    }
    record.lastReminderAt = now;
    return {};
  });
  if (!out) return { error: 'not_found' };
  if (out.result.error) return out.result;
  return { record: out.record };
}

// Marks an open (or stuck) giveaway as being drawn, so only one draw runs.
// Returns the record, or null if it wasn't ready to draw.
async function claimForDraw(id, { force = false } = {}) {
  const out = await update(id, (record) => {
    const status = statusOf(record);
    const stuck = status === 'drawing' && (record.drawingAt || 0) < Date.now() - 5 * 60 * 1000;
    if (!(status === 'open' && (force || record.endsAt <= Date.now())) && !stuck) return false;
    record.status = 'drawing';
    record.drawingAt = Date.now();
    return true;
  });
  return out && out.result ? out.record : null;
}

async function get(id) {
  const { items } = await loadAll();
  return items[id] || null;
}

// Everyone who won (and wasn't rerolled away) in a real giveaway drawn on
// or after `sinceMs` — feeds the "leave out recent winners" option.
async function recentWinnerIds(sinceMs, exceptId = null) {
  const { items } = await loadAll();
  const ids = new Set();
  for (const record of Object.values(items)) {
    if (record.id === exceptId) continue;
    if ((record.drawnAt || record.createdAt) < sinceMs) continue;
    for (const w of record.winners || []) ids.add(w.id);
  }
  return ids;
}

async function create(record) {
  const full = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    rerolls: [],
    prizeGiven: false,
    prizeGivenAt: null,
    prizeGivenBy: null,
    channelId: null,
    channelName: null,
    messageId: null,
    postedAt: null,
    ...record,
  };
  await storage.updateJSON(REDIS_KEY, DB_PATH, (data) => {
    if (!data.items || typeof data.items !== 'object') data.items = {};
    data.items[full.id] = full;
    const ids = Object.keys(data.items);
    if (ids.length > MAX_RECORDS) {
      ids
        .sort((a, b) => data.items[a].createdAt - data.items[b].createdAt)
        .slice(0, ids.length - MAX_RECORDS)
        .forEach((old) => delete data.items[old]);
    }
  });
  return full;
}

// Locked read-modify-write of one record. `mutate(record)` changes it in
// place and may return a value; throwing aborts without saving.
// Returns { record, result } or null if the giveaway doesn't exist.
async function update(id, mutate) {
  return storage.updateJSON(REDIS_KEY, DB_PATH, async (data) => {
    if (!data.items) data.items = {};
    const record = data.items[id];
    if (!record) return null;
    const result = await mutate(record);
    return { record, result };
  });
}

// Swap one current winner for a fresh draw from the entrants who haven't
// won this giveaway yet (current or rerolled-away winners are both out).
// Returns { record, replacement } | { error }.
async function reroll(id, winnerId, { by, reason }, randomInt = crypto.randomInt) {
  const out = await update(id, (record) => {
    const slot = (record.winners || []).findIndex((w) => w.id === winnerId);
    if (slot === -1) return { error: 'not_a_winner' };
    const alreadyWon = new Set([
      ...record.winners.map((w) => w.id),
      ...(record.rerolls || []).map((r) => r.replacedId),
    ]);
    const remaining = (record.entrants || []).filter((e) => !alreadyWon.has(e.id));
    const [replacement] = drawWeighted(remaining, 1, randomInt);
    if (!replacement) return { error: 'no_one_left' };
    const replaced = record.winners[slot];
    record.winners[slot] = { id: replacement.id, username: replacement.username, tickets: replacement.tickets };
    record.rerolls = record.rerolls || [];
    record.rerolls.push({
      replacedId: replaced.id,
      replacedUsername: replaced.username,
      newId: replacement.id,
      newUsername: replacement.username,
      reason: reason || '',
      by,
      at: Date.now(),
    });
    // A changed winner list means the prize hasn't gone to this person yet.
    record.prizeGiven = false;
    record.prizeGivenAt = null;
    record.prizeGivenBy = null;
    return { replacement, replaced };
  });
  if (!out) return { error: 'not_found' };
  if (out.result && out.result.error) return { error: out.result.error };
  return { record: out.record, replacement: out.result.replacement, replaced: out.result.replaced };
}

module.exports = {
  drawWeighted,
  statusOf,
  listOpen,
  listDue,
  enter,
  leave,
  setHidden,
  claimReminder,
  claimForDraw,
  list,
  get,
  create,
  update,
  reroll,
  recentWinnerIds,
  summarize,
};
