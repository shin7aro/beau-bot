// killboard-value.js
// ──────────────────────────────────────────────────────────────────────
// Puts an estimated silver value on what each victim lost (everything
// they wore plus their bag), stored on the event as `lost` so the feed
// can show it without recomputing.
//
// Every 30 seconds it values kills that have no value yet (newest first)
// with prices from killboard-prices.js. Separately and slowly, kills saved
// before inventories were kept get theirs from Albion, then get valued.
// A value is computed once, with prices from around that time.
// ──────────────────────────────────────────────────────────────────────

const albion = require('./albion-api');
const store = require('./killboard-store');
const prices = require('./killboard-prices');

const TICK_MS = 30 * 1000;
const PER_TICK = 40;
const INVENTORY_GAP_MS = 1200;
const BACKFILL_PER_RUN = 30;

let valuing = false;
let backfilling = false;
let timer = null;
// Shown in /api/killboard/summary, to see why something has no value yet.
const status = { lastTickAt: null, lastValuedAt: null, lastValued: 0, waiting: 0, needInventory: 0, lastError: null, backfillSince: null };

function victimEntries(ev) {
  const gear = (ev.victim && ev.victim.gear) || {};
  return [...Object.values(gear), ...(ev.inv || [])];
}

// Fast part: every kill that already has its inventory gets valued (new
// kills from the feed always do). Never waits on Albion's game API.
async function valueReady() {
  if (valuing) return;
  valuing = true;
  status.lastTickAt = Date.now();
  try {
    const { events } = await store.getState();
    const waiting = events.filter((e) => typeof e.lost !== 'number');
    status.waiting = waiting.length;
    status.needInventory = waiting.filter((e) => !Array.isArray(e.inv)).length;
    const ready = waiting.filter((e) => Array.isArray(e.inv)).slice(0, PER_TICK);
    if (!ready.length) { status.lastError = null; return; }

    await prices.ensurePrices(ready.flatMap((ev) => victimEntries(ev).map(prices.itemIdOf)));
    const patches = [];
    for (const ev of ready) {
      const entries = victimEntries(ev);
      // Only value a kill once every item has been looked up; if the price
      // service failed for some, it's tried again next minute.
      if (prices.hasPrices(entries.map(prices.itemIdOf))) {
        patches.push({ id: ev.id, lost: prices.valueOf(entries).total, lostAt: Date.now() });
      }
    }
    if (patches.length) {
      await store.patchEvents(patches);
      status.lastValuedAt = Date.now();
      status.lastValued = patches.length;
    }
    const unpriced = [...new Set(ready.flatMap((ev) => victimEntries(ev).map(prices.itemIdOf)))].filter((id) => !prices.hasPrices([id]));
    status.lastError = unpriced.length ? `no price lookup yet for ${unpriced.length} item(s): ${prices.lastError() || 'unknown reason'}` : null;
  } catch (err) {
    status.lastError = err.message;
    console.warn('Killboard value: valuing failed —', err.message);
  } finally {
    valuing = false;
  }
}

// Slow part, separate so it never holds up new kills: kills saved before
// inventories were kept get theirs from Albion, one request at a time.
async function backfillInventories() {
  if (backfilling) return;
  backfilling = true;
  status.backfillSince = Date.now();
  try {
    const { events } = await store.getState();
    const todo = events.filter((e) => typeof e.lost !== 'number' && !Array.isArray(e.inv)).slice(0, BACKFILL_PER_RUN);
    for (const ev of todo) {
      let inv = null;
      try {
        const raw = await albion.event(ev.id);
        inv = store.compactInventory(raw && raw.Victim && raw.Victim.Inventory);
      } catch (err) {
        // Albion no longer has it: value the gear alone. Down: retry later.
        if (err.status === 404) inv = [];
      }
      if (inv) await store.patchEvents([{ id: ev.id, inv }]);
      await new Promise((r) => setTimeout(r, INVENTORY_GAP_MS));
    }
  } catch (err) {
    console.warn('Killboard value: inventory backfill failed —', err.message);
  } finally {
    backfilling = false;
    status.backfillSince = null;
  }
}

// Battle sizes: Albion lists at most 4 participants per kill, so for a kill
// that's part of a battle the feed shows the battle's total player count
// instead (from /battles/{id}). Fetched once per battle, and refreshed a
// few times while the fight may still be growing (first 30 minutes).
const BATTLE_GROWING_MS = 30 * 60 * 1000;
const BATTLE_REFRESH_MS = 5 * 60 * 1000;
const BATTLES_PER_RUN = 8;
let sizing = false;

async function fillBattleSizes() {
  if (sizing) return;
  sizing = true;
  try {
    const { events } = await store.getState();
    const now = Date.now();
    const stale = events.filter((e) => e.battleId && (
      typeof e.battlePlayers !== 'number' ||
      (e.battlePlayersAt - e.ts < BATTLE_GROWING_MS && now - e.battlePlayersAt > BATTLE_REFRESH_MS)));
    const battleIds = [...new Set(stale.map((e) => e.battleId))].slice(0, BATTLES_PER_RUN);
    for (const id of battleIds) {
      let count = null;
      try {
        const b = await albion.battle(id);
        count = Object.keys((b && b.players) || {}).length || null;
      } catch (err) {
        if (err.status === 404) count = 0; // Albion has no record: fall back to the kill's own count
      }
      if (count !== null) {
        const at = Date.now();
        await store.patchEvents(events.filter((e) => e.battleId === id).map((e) => ({ id: e.id, battlePlayers: count, battlePlayersAt: at })));
      }
      await new Promise((r) => setTimeout(r, INVENTORY_GAP_MS));
    }
  } catch (err) {
    console.warn('Killboard value: battle sizes failed —', err.message);
  } finally {
    sizing = false;
  }
}

function tick() {
  const health = require('./health');
  health.track('killboard inventories', backfillInventories);
  health.track('killboard battle sizes', fillBattleSizes);
  // New kills go to Discord once valued (see killboard-discord.js).
  return health.track('killboard values', valueReady).then(() => require('./killboard-discord').autoPost());
}

function start() {
  if (timer) return;
  timer = setInterval(tick, TICK_MS);
  setTimeout(tick, 20000);
}

module.exports = { start, tick, fillBattleSizes, valueReady, backfillInventories, victimEntries, status };
