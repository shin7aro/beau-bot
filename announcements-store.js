// announcements-store.js
// Storage for the Shin7aro-only "Announcements" page — same lazy-load-once,
// mutate-in-place pattern as events-store.js / vod-store.js, so api.js always
// works against the one shared object.
//
// Each record, keyed by the Discord message id the announcement was posted as:
//   { id, guildId, channelId, channelName,
//     pings: [{ type: 'user'|'role'|'everyone'|'here', id?, label }],
//     text,        // the announcement body, already Discord markdown
//     gifUrl, gifCaption,
//     createdAt,
//     posterId, posterTag }   // who posted it — NEVER put these in the embed
//                             // or in any response a non-emoji-admin can read.

const path = require('path');
const storage = require('./storage');

const DB_PATH = path.join(__dirname, 'announcements.json'); // local fallback path only
const REDIS_KEY = 'announcements';

let cached = null;
let loadingPromise = null;

async function loadAnnouncements() {
  if (cached) return cached;
  if (!loadingPromise) {
    // A failed first load is never cached (the next call retries) — caching
    // {} there would make the next save erase every stored announcement.
    loadingPromise = storage
      .loadJSON(REDIS_KEY, DB_PATH)
      .then((data) => {
        cached = data && typeof data === 'object' ? data : {};
        return cached;
      })
      .catch((err) => {
        loadingPromise = null;
        throw err;
      });
  }
  return loadingPromise;
}

// Best-effort with background retry — the announcement is already posted to
// Discord by the time this runs, and the in-memory copy keeps the record.
async function saveAnnouncements(all) {
  cached = all;
  await storage.saveJSONBestEffort(REDIS_KEY, DB_PATH, all);
}

module.exports = { loadAnnouncements, saveAnnouncements };
