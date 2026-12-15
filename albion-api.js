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

async function get(path, { retries = 2 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(`${BASE}${path}`, {
        signal: controller.signal,
        headers: { Accept: 'application/json', 'User-Agent': 'beau-bot (Rise of Dahalo guild site)' },
      });
      if (res.status === 404) throw new AlbionApiError('Not found on the Albion API.', 404);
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
