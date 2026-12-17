// storage.js
// Thin wrapper around Upstash Redis's REST API. Replaces the old
// fs.readFileSync/writeFileSync JSON-file storage used by events.json and
// comps.json, which was wiped on every Render free-tier redeploy/restart
// (local disk there is ephemeral) — see the "Next task" write-up.
//
// If UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN aren't set (e.g.
// running locally without a Redis database yet), this falls back to the
// original local JSON file behavior so local dev keeps working unchanged.
//
// FAILURE RULES (important — every *-store.js module relies on these):
//
//  - loadJSON() returns {} ONLY when the key genuinely doesn't exist yet.
//    If Redis can't be reached, answers with an error, or holds something
//    that isn't valid JSON, it THROWS (after a few quick retries). It used
//    to return {} in those cases too, which made a failed read look exactly
//    like "nothing saved yet" — and every caller that loads, changes one
//    thing, and saves the whole blob back would then overwrite the real
//    data with that near-empty object (builds re-seeded on a page view,
//    all comps erased by one edit, all-time loot totals reset, ...).
//
//  - saveJSON() retries a few times, then THROWS, so a caller never tells
//    a user "saved" when nothing was written.
//
//  - saveJSONBestEffort() is for the stores that keep a live in-memory copy
//    as their source of truth while the process runs (events, loot,
//    VOD reviews, announcements). A failed write there doesn't lose
//    anything yet — the change is still in memory — so instead of throwing
//    mid-way through a Discord interaction, it logs the failure and keeps
//    retrying the LATEST value in the background until one write lands.

const fs = require('fs');

const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const REDIS_ENABLED = Boolean(UPSTASH_URL && UPSTASH_TOKEN);

const ATTEMPTS = 3;
const RETRY_BASE_MS = 250; // 250ms, then 500ms between attempts
const BACKGROUND_RETRY_MS = 30 * 1000;

if (!REDIS_ENABLED) {
  console.warn(
    'storage: UPSTASH_REDIS_REST_URL/UPSTASH_REDIS_REST_TOKEN not set — ' +
    'falling back to local JSON files. On Render free tier this data will ' +
    'NOT survive a redeploy/restart without those env vars set.'
  );
}

class StorageError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'StorageError';
    if (cause) this.cause = cause;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Every Upstash request gives up after 10 s (response body included), so
// a stalled connection fails and gets retried instead of hanging: with no
// limit, three stalled tries could hold a Discord button for 15 minutes,
// past the point where Discord accepts the bot's answer.
const UPSTASH_TIMEOUT_MS = 10000;
async function upstashFetch(url, opts = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), UPSTASH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...opts, signal: controller.signal });
    const text = await res.text();
    return { ok: res.ok, status: res.status, json: async () => JSON.parse(text) };
  } catch (err) {
    if (err.name === 'AbortError') throw new Error(`Upstash didn't answer within ${UPSTASH_TIMEOUT_MS / 1000}s`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

async function withRetries(label, fn) {
  let lastErr;
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      // Corrupt data won't fix itself by asking again — fail right away.
      if (err && err.noRetry) break;
      if (attempt < ATTEMPTS) await sleep(RETRY_BASE_MS * attempt);
    }
  }
  throw new StorageError(`storage: ${label} failed: ${lastErr && lastErr.message}`, lastErr);
}

function parseStored(raw, label) {
  try {
    return JSON.parse(raw);
  } catch (err) {
    const e = new Error(`${label} holds data that isn't valid JSON — refusing to treat it as empty`);
    e.noRetry = true;
    throw e;
  }
}

// Loads the JSON blob stored under `key` (Redis) or `localPath` (fallback).
// Resolves to {} only when nothing has been saved under that key yet.
// Throws a StorageError on any failure — see FAILURE RULES above.
async function loadJSON(key, localPath) {
  if (REDIS_ENABLED) {
    return withRetries(`load "${key}"`, async () => {
      const res = await upstashFetch(`${UPSTASH_URL}/get/${encodeURIComponent(key)}`, {
        headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` },
      });
      if (!res.ok) throw new Error(`Upstash GET ${key} -> HTTP ${res.status}`);
      const data = await res.json();
      if (data.error) throw new Error(`Upstash GET ${key} -> ${data.error}`);
      if (data.result === null || data.result === undefined) return {}; // key doesn't exist yet
      return parseStored(data.result, `Redis key "${key}"`);
    });
  }

  if (!fs.existsSync(localPath)) return {};
  return withRetries(`load "${localPath}"`, async () => parseStored(fs.readFileSync(localPath, 'utf8'), localPath));
}

// Saves `value` under `key` (Redis) or `localPath` (fallback). Retries a
// few times, then throws a StorageError.
async function saveJSON(key, localPath, value) {
  const body = JSON.stringify(value);

  if (REDIS_ENABLED) {
    await withRetries(`save "${key}"`, async () => {
      const res = await upstashFetch(UPSTASH_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${UPSTASH_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(['SET', key, body]),
      });
      if (!res.ok) throw new Error(`Upstash SET ${key} -> HTTP ${res.status}`);
      const data = await res.json();
      if (data.error) throw new Error(`Upstash SET ${key} -> ${data.error}`);
    });
    return;
  }

  await withRetries(`save "${localPath}"`, async () => {
    fs.writeFileSync(localPath, JSON.stringify(value, null, 2));
  });
}

// ---------- best-effort saves for in-memory-backed stores ----------
// Writes to one key run strictly one after another (writeChains), and each
// write sends whatever the NEWEST requested value is at the moment it runs
// (latestValues) — so a slow or retried write can never land an older
// snapshot on top of a newer one.
const writeChains = new Map(); // key -> Promise (tail of that key's write queue)
const latestValues = new Map(); // key -> { localPath, value } not yet confirmed written
const retryTimers = new Map(); // key -> Timeout

function enqueueWrite(key, task) {
  const prev = writeChains.get(key) || Promise.resolve();
  const next = prev.then(task, task);
  writeChains.set(key, next.catch(() => {}));
  return next;
}

function scheduleBackgroundRetry(key) {
  if (retryTimers.has(key)) return;
  const timer = setTimeout(() => {
    retryTimers.delete(key);
    enqueueWrite(key, () => flushLatest(key, true));
  }, BACKGROUND_RETRY_MS);
  if (timer.unref) timer.unref();
  retryTimers.set(key, timer);
}

async function flushLatest(key, isRetry = false) {
  const entry = latestValues.get(key);
  if (!entry) return true; // an earlier queued write already sent this value
  try {
    await saveJSON(key, entry.localPath, entry.value);
    if (latestValues.get(key) === entry) latestValues.delete(key);
    if (isRetry) console.log(`storage: background retry for "${key}" succeeded`);
    return true;
  } catch (err) {
    console.error(
      `storage: failed to save "${key}" — keeping the in-memory copy and retrying in ${BACKGROUND_RETRY_MS / 1000}s`,
      err
    );
    scheduleBackgroundRetry(key);
    return false;
  }
}

// Never throws. Resolves true if the write landed, false if it was queued
// for a background retry.
function saveJSONBestEffort(key, localPath, value) {
  latestValues.set(key, { localPath, value });
  return enqueueWrite(key, () => flushLatest(key));
}

// Reads a key through the command endpoint (POST ["GET", key]) instead of
// the /get/<key> path, for key names with characters a URL path may not
// carry through intact (e.g. ":"). Same result shape as loadJSON.
async function loadJSONByCommand(key, localPath) {
  if (!REDIS_ENABLED) return loadJSON(key, localPath);
  return withRetries(`load "${key}"`, async () => {
    const res = await upstashFetch(UPSTASH_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(['GET', key]),
    });
    if (!res.ok) throw new Error(`Upstash GET ${key} -> HTTP ${res.status}`);
    const data = await res.json();
    if (data.error) throw new Error(`Upstash GET ${key} -> ${data.error}`);
    if (data.result === null || data.result === undefined) return {};
    return parseStored(data.result, `Redis key "${key}"`);
  });
}

// Removes a key (or its local fallback file). Queued behind any pending
// write to the same key, and drops a pending best-effort value for it.
// Never throws: a key that couldn't be deleted is only wasted space.
function deleteJSONBestEffort(key, localPath) {
  latestValues.delete(key);
  return enqueueWrite(key, async () => {
    try {
      if (REDIS_ENABLED) {
        await withRetries(`delete "${key}"`, async () => {
          const res = await upstashFetch(UPSTASH_URL, {
            method: 'POST',
            headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(['DEL', key]),
          });
          if (!res.ok) throw new Error(`Upstash DEL ${key} -> HTTP ${res.status}`);
          const data = await res.json();
          if (data.error) throw new Error(`Upstash DEL ${key} -> ${data.error}`);
        });
      } else if (localPath && fs.existsSync(localPath)) {
        fs.unlinkSync(localPath);
      }
      return true;
    } catch (err) {
      console.error(`storage: failed to delete "${key}"`, err);
      return false;
    }
  });
}

// Claims `key` once (Redis SET NX with an expiry): true for the first
// caller, false for anyone after — across server instances too (during a
// deploy the old and new server run side by side for a moment). Used so
// each kill is posted to Discord only once. Throws if Redis can't answer.
const localClaims = new Map();
async function claimOnce(key, ttlSec) {
  if (!REDIS_ENABLED) {
    const now = Date.now();
    if (localClaims.has(key) && localClaims.get(key) > now) return false;
    localClaims.set(key, now + ttlSec * 1000);
    return true;
  }
  const res = await upstashFetch(UPSTASH_URL, {
    method: 'POST',
    headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(['SET', key, '1', 'NX', 'EX', String(ttlSec)]),
  });
  if (!res.ok) throw new Error(`Upstash SET NX ${key} -> HTTP ${res.status}`);
  const data = await res.json();
  if (data.error) throw new Error(`Upstash SET NX ${key} -> ${data.error}`);
  return data.result === 'OK';
}

// ── Per-key locks for read-modify-write ──────────────────────────────────
// Stores that aren't cached in memory (comps, roster, build lists, the
// activity log, …) update a key by loading the whole blob, changing one
// part and saving it back. Two of those running at once used to interleave
// — both load the same old value, and whichever saves last silently wipes
// the other's change (e.g. two officers editing different build tabs, or
// two audit-log lines written in the same instant). withKeyLock runs those
// sequences one at a time per key. It's re-entrant within one async call
// chain, so a locked helper can call another helper that takes the same
// lock without deadlocking. In-process only, which matches how the bot
// runs (one Render instance).
const { AsyncLocalStorage } = require('async_hooks');

const keyLocks = new Map(); // key -> Promise that settles when the current holder releases
const heldLocks = new AsyncLocalStorage(); // Set of keys held by the current async call chain

async function withKeyLock(key, fn) {
  const held = heldLocks.getStore();
  if (held && held.has(key)) return fn();

  const previous = keyLocks.get(key) || Promise.resolve();
  let release;
  const mine = new Promise((resolve) => { release = resolve; });
  const tail = previous.then(() => mine);
  keyLocks.set(key, tail);

  const nextHeld = new Set(held || []);
  nextHeld.add(key);
  return heldLocks.run(nextHeld, async () => {
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (keyLocks.get(key) === tail) keyLocks.delete(key);
    }
  });
}

// Load → mutate → save as one locked step. `mutate` changes `data` in place
// (it may be async) and its return value is passed back. Throwing from
// `mutate` aborts without saving.
async function updateJSON(key, localPath, mutate) {
  return withKeyLock(key, async () => {
    const data = await loadJSON(key, localPath);
    const result = await mutate(data);
    await saveJSON(key, localPath, data);
    return result;
  });
}

module.exports = { claimOnce, loadJSON, loadJSONByCommand, saveJSON, saveJSONBestEffort, deleteJSONBestEffort, withKeyLock, updateJSON, StorageError, REDIS_ENABLED };
