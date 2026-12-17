// albion-api.js
// ──────────────────────────────────────────────────────────────────────
// Thin client for Albion Online's official "gameinfo" API — the data
// behind the in-game killboard. Europe server only for now
// (gameinfo-ams); override with ALBION_API_BASE if that ever changes.
//
// The API is public (no key) but slow and often down (502s from
// Cloudflare), so every call has a timeout and a couple of retries, and
// callers keep their own copy of what they fetched (killboard-store.js)
// instead of hitting it per page view.
// ──────────────────────────────────────────────────────────────────────

const BASE = (process.env.ALBION_API_BASE || 'https://gameinfo-ams.albiononline.com/api/gameinfo').replace(/\/+$/, '');
const GUILD_ID = process.env.ALBION_GUILD_ID || 'JPo3YNphRrOSSMrjA83LKA'; // "Rise Of Dahalo", Europe
const TIMEOUT_MS = 15000;

class AlbionApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'AlbionApiError';
    this.status = status || null;
  }
}

// Albion answers HTTP 429 ("too many requests") when called too often, so
// every request in the app goes through one queue: at most one start every
// MIN_GAP_MS, and after a 429 everything waits out a cool-down (the
// server's Retry-After, or 30 s) before trying again.
const MIN_GAP_MS = 500;
const COOLDOWN_MS = 30000;
let nextSlot = 0;
let cooldownUntil = 0;
let throttled = 0; // 429s seen, for the log

async function waitForSlot() {
  for (;;) {
    const now = Date.now();
    const at = Math.max(now, nextSlot, cooldownUntil);
    nextSlot = at + MIN_GAP_MS;
    if (at > now) await new Promise((r) => setTimeout(r, at - now));
    // A 429 may have started a cool-down while this request was waiting:
    // then queue up again behind it.
    if (Date.now() >= cooldownUntil) return;
  }
}

async function get(path, { retries = 2 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    await waitForSlot();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(`${BASE}${path}`, {
        signal: controller.signal,
        headers: { Accept: 'application/json', 'User-Agent': 'beau-bot (Rise of Dahalo guild site)' },
      });
      if (res.status === 404) throw new AlbionApiError('Not found on the Albion API.', 404);
      if (res.status === 429) {
        const wait = (Number(res.headers.get('retry-after')) || 0) * 1000 || COOLDOWN_MS;
        cooldownUntil = Math.max(cooldownUntil, Date.now() + wait);
        throttled += 1;
        if (throttled === 1 || throttled % 20 === 0) console.warn(`Albion API: rate limited (${throttled} so far) — pausing all requests for ${Math.round(wait / 1000)} s`);
      }
      if (!res.ok) throw new AlbionApiError(`Albion API answered HTTP ${res.status}.`, res.status);
      return await res.json();
    } catch (err) {
      lastErr = err.name === 'AbortError' ? new AlbionApiError('Albion API timed out.') : err;
      if (lastErr.status === 404) throw lastErr;
      if (attempt < retries) await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr instanceof AlbionApiError ? lastErr : new AlbionApiError(lastErr ? lastErr.message : 'Albion API unreachable.');
}

const api = {
  GUILD_ID,
  AlbionApiError,
  guildData: (guildId = GUILD_ID) => get(`/guilds/${encodeURIComponent(guildId)}/data`),
  guildMembers: (guildId = GUILD_ID) => get(`/guilds/${encodeURIComponent(guildId)}/members`),
  // Kills made by the guild's members, newest first (limit ≤ 51).
  guildKills: (offset = 0, limit = 51, guildId = GUILD_ID) =>
    get(`/events?guildId=${encodeURIComponent(guildId)}&limit=${limit}&offset=${offset}`),
  // The whole server's kill feed, newest first (limit ≤ 51).
  recentEvents: (offset = 0, limit = 51) => get(`/events?limit=${limit}&offset=${offset}`),
  playerDeaths: (playerId) => get(`/players/${encodeURIComponent(playerId)}/deaths`),
  guildBattles: (offset = 0, limit = 50, guildId = GUILD_ID) =>
    get(`/battles?offset=${offset}&limit=${limit}&sort=recent&guildId=${encodeURIComponent(guildId)}`),
  battle: (battleId) => get(`/battles/${encodeURIComponent(battleId)}`),
  event: (eventId) => get(`/events/${encodeURIComponent(eventId)}`, { retries: 1 }),
  battleEvents: (battleId, offset = 0, limit = 51) =>
    get(`/events/battle/${encodeURIComponent(battleId)}?offset=${offset}&limit=${limit}`),
};

module.exports = api;
