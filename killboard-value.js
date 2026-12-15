// killboard-value.js
// ──────────────────────────────────────────────────────────────────────
// Puts an estimated silver value on what each victim lost (everything
// they wore plus their bag), stored on the event as `lost` so the feed
// can show it without recomputing.
//
// Every minute it takes events that have no value yet (newest first). An
// event saved without the victim's inventory gets it from Albion first
// (one request each, spaced out — this also backfills older kills). Then
// prices come from killboard-prices.js and the value is saved with the
// event. A value is computed once, with prices from around that time.
// ──────────────────────────────────────────────────────────────────────

const albion = require('./albion-api');
const store = require('./killboard-store');
const prices = require('./killboard-prices');

const TICK_MS = 60 * 1000;
const PER_TICK = 40;
const INVENTORY_GAP_MS = 1200;

let running = false;
let timer = null;
// Shown in /api/killboard/summary, to see why something has no value yet.
const status = { lastTickAt: null, lastValuedAt: null, lastValued: 0, waiting: 0, lastError: null, runningSince: null };

function victimEntries(ev) {
  const gear = (ev.victim && ev.victim.gear) || {};
  return [...Object.values(gear), ...(ev.inv || [])];
}

async function tick() {
  if (running) return;
  running = true;
  status.lastTickAt = Date.now();
  status.runningSince = Date.now();
  try {
    const { events } = await store.getState();
    const waiting = events.filter((e) => typeof e.lost !== 'number');
    status.waiting = waiting.length;
    const todo = waiting.slice(0, PER_TICK);
    if (!todo.length) { status.lastError = null; return; }

    // Inventories first (only for events saved before they were kept).
    const invPatches = new Map();
    for (const ev of todo) {
      if (Array.isArray(ev.inv)) continue;
      try {
        const raw = await albion.event(ev.id);
        invPatches.set(ev.id, store.compactInventory(raw && raw.Victim && raw.Victim.Inventory));
      } catch (err) {
        // Albion no longer has it (404) or is down: value the gear alone
        // after a 404; otherwise try again next minute.
        if (err.status === 404) invPatches.set(ev.id, []);
      }
      await new Promise((r) => setTimeout(r, INVENTORY_GAP_MS));
    }

    const ready = todo
      .map((ev) => (invPatches.has(ev.id) ? { ...ev, inv: invPatches.get(ev.id) } : ev))
      .filter((ev) => Array.isArray(ev.inv));
    if (!ready.length) return;

    await prices.ensurePrices(ready.flatMap((ev) => victimEntries(ev).map(prices.itemIdOf)));
    const patches = ready.map((ev) => {
      const patch = { id: ev.id };
      if (invPatches.has(ev.id)) patch.inv = invPatches.get(ev.id);
      const entries = victimEntries(ev);
      // Only value an event once every item has been looked up; if the
      // price service failed for some, try again next minute.
      if (prices.hasPrices(entries.map(prices.itemIdOf))) {
        Object.assign(patch, { lost: prices.valueOf(entries).total, lostAt: Date.now() });
      }
      return patch;
    }).filter((p) => 'inv' in p || 'lost' in p);
    if (patches.length) await store.patchEvents(patches);
    const valued = patches.filter((p) => 'lost' in p).length;
    if (valued) { status.lastValuedAt = Date.now(); status.lastValued = valued; }
    const unpricedIds = [...new Set(ready.flatMap((ev) => victimEntries(ev).map(prices.itemIdOf)))].filter((id) => !prices.hasPrices([id]));
    status.lastError = unpricedIds.length ? `no price lookup yet for ${unpricedIds.length} item(s): ${prices.lastError() || 'unknown reason'}` : null;
  } catch (err) {
    status.lastError = err.message;
    console.warn('Killboard value: tick failed —', err.message);
  } finally {
    running = false;
    status.runningSince = null;
  }
}

function start() {
  if (timer) return;
  timer = setInterval(tick, TICK_MS);
  setTimeout(tick, 20000);
}

module.exports = { start, tick, victimEntries, status };
