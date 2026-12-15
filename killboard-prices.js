// killboard-prices.js
// ──────────────────────────────────────────────────────────────────────
// Market prices for valuing what a victim lost, from the Albion Online
// Data Project (Europe): crowd-sourced market orders, the same source the
// public killboards use. Estimates only — orders can be stale or odd, so a
// price is the median of the cities' cheapest sell orders from the last
// week, for the item's quality (falling back to other qualities, then to
// the Black Market's best buy order).
//
// Prices are cached in memory for 6 hours per item; requests go out in
// batches of many items, a little apart, to stay well inside the
// project's rate limits.
// ──────────────────────────────────────────────────────────────────────

const BASE = process.env.ALBION_PRICES_BASE || 'https://europe.albion-online-data.com/api/v2/stats/prices';
const CITIES = ['Caerleon', 'Bridgewatch', 'Lymhurst', 'Martlock', 'Fort Sterling', 'Thetford', 'Brecilien'];
const LOCATIONS = [...CITIES, 'Black Market'];
const TTL_MS = 6 * 60 * 60 * 1000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // ignore orders older than a week
const MAX_URL_IDS_CHARS = 1800;
const GAP_MS = 1500;
const TIMEOUT_MS = 20000;

const cache = new Map(); // itemId -> { at, rows }
let lastErr = null;

async function fetchBatch(ids) {
  const url = `${BASE}/${ids.map(encodeURIComponent).join(',')}.json?locations=${LOCATIONS.map(encodeURIComponent).join(',')}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`price API answered HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Makes sure every id has fresh prices cached. Best effort: ids whose
// batch failed stay unknown; hasPrices() tells them apart from items that
// simply have no market data.
async function ensurePrices(ids) {
  const now = Date.now();
  const missing = [...new Set(ids)].filter((id) => {
    const c = cache.get(id);
    return !c || now - c.at > TTL_MS;
  });
  const batches = [];
  let batch = [];
  let len = 0;
  for (const id of missing) {
    if (batch.length && len + id.length + 1 > MAX_URL_IDS_CHARS) { batches.push(batch); batch = []; len = 0; }
    batch.push(id);
    len += id.length + 1;
  }
  if (batch.length) batches.push(batch);

  for (let i = 0; i < batches.length; i++) {
    if (i) await new Promise((r) => setTimeout(r, GAP_MS));
    try {
      const rows = await fetchBatch(batches[i]);
      const byId = new Map(batches[i].map((id) => [id, []]));
      for (const r of Array.isArray(rows) ? rows : []) if (byId.has(r.item_id)) byId.get(r.item_id).push(r);
      for (const [id, list] of byId) cache.set(id, { at: Date.now(), rows: list });
      lastErr = null;
    } catch (err) {
      lastErr = `${err.name === 'AbortError' ? 'timed out' : err.message} (${new Date().toISOString()})`;
      console.warn('Killboard prices: batch failed —', err.message);
    }
  }
}

// True when every id has been looked up (with or without market data).
function hasPrices(ids) {
  return ids.every((id) => cache.has(id));
}

function median(values) {
  const v = values.slice().sort((a, b) => a - b);
  if (!v.length) return 0;
  const mid = Math.floor(v.length / 2);
  return v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2);
}

function fresh(dateStr) {
  const t = Date.parse(`${dateStr}Z`);
  return Number.isFinite(t) && Date.now() - t <= MAX_AGE_MS;
}

// Price of one item at a quality (1-5; 0 is treated as 1), or 0 if unknown.
function priceOf(id, quality) {
  const c = cache.get(id);
  if (!c || !c.rows.length) return 0;
  const q = Math.min(5, Math.max(1, Number(quality) || 1));
  const citySells = (rows) => rows
    .filter((r) => CITIES.includes(r.city) && r.sell_price_min > 0 && fresh(r.sell_price_min_date))
    .map((r) => r.sell_price_min);
  const sameQuality = citySells(c.rows.filter((r) => r.quality === q));
  if (sameQuality.length) return median(sameQuality);
  const anyQuality = citySells(c.rows);
  if (anyQuality.length) return median(anyQuality);
  const bm = c.rows
    .filter((r) => r.city === 'Black Market' && r.buy_price_max > 0 && fresh(r.buy_price_max_date))
    .map((r) => r.buy_price_max);
  return bm.length ? Math.max(...bm) : 0;
}

// "TYPE:QUALITY[:COUNT]" strings → their estimated total in silver.
// Returns { total, priced, unpriced } (item counts, not stacks).
function valueOf(entries) {
  let total = 0;
  let priced = 0;
  let unpriced = 0;
  for (const entry of entries) {
    const [id, quality, count] = String(entry).split(':');
    const n = Math.max(1, Number(count) || 1);
    const p = priceOf(id, quality);
    if (p) { total += p * n; priced += 1; } else unpriced += 1;
  }
  return { total: Math.round(total), priced, unpriced };
}

function itemIdOf(entry) {
  return String(entry).split(':')[0];
}

module.exports = { lastError: () => lastErr, ensurePrices, hasPrices, priceOf, valueOf, itemIdOf, _cache: cache };
