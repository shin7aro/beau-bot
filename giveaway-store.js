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

function summarize(record) {
  const { entrants, ...rest } = record;
  return { ...rest, entrantCount: (entrants || []).length };
}

async function get(id) {
  const { items } = await loadAll();
  return items[id] || null;
}

// Everyone who won (and wasn't rerolled away) in a real giveaway drawn on
// or after `sinceMs` — feeds the "leave out recent winners" option.
async function recentWinnerIds(sinceMs) {
  const { items } = await loadAll();
  const ids = new Set();
  for (const record of Object.values(items)) {
    if (record.createdAt < sinceMs) continue;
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
  list,
  get,
  create,
  update,
  reroll,
  recentWinnerIds,
  summarize,
};
