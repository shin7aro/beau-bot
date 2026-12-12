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
      const res = await fetch(`${UPSTASH_URL}/get/${encodeURIComponent(key)}`, {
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
      const res = await fetch(UPSTASH_URL, {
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

module.exports = { loadJSON, saveJSON, saveJSONBestEffort, StorageError, REDIS_ENABLED };
