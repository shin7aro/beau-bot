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
    loadingPromise = storage.loadJSON(REDIS_KEY, DB_PATH).then((data) => {
      cached = data && typeof data === 'object' ? data : {};
      return cached;
    });
  }
  return loadingPromise;
}

async function saveAnnouncements(all) {
  cached = all;
  await storage.saveJSON(REDIS_KEY, DB_PATH, all);
}

module.exports = { loadAnnouncements, saveAnnouncements };
