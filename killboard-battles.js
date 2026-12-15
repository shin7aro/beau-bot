// killboard-battles.js
// ──────────────────────────────────────────────────────────────────────
// Battles the guild took part in, read from Albion's API on demand and
// cached in memory (the list for 2 minutes, a battle report for 10) —
// battles are only looked at occasionally, so nothing is stored in Redis.
// If Albion's API is down, the last good copy is served with `stale: true`.
// ──────────────────────────────────────────────────────────────────────

const albion = require('./albion-api');
const { buildReport } = require('./killboard-report');

const LIST_TTL_MS = 2 * 60 * 1000;
const REPORT_TTL_MS = 10 * 60 * 1000;
const REPORT_CACHE_MAX = 40;
const REPORT_EVENT_PAGES = 10; // up to 510 kills per battle

let listCache = null; // { at, battles }
const reportCache = new Map(); // id -> { at, report }

const num = (v) => Number(v) || 0;

function summarizeBattle(b, guildId) {
  const guilds = Object.values(b.guilds || {});
  const players = Object.values(b.players || {});
  const ours = (b.guilds || {})[guildId] || guilds.find((g) => g.id === guildId) || null;
  const ourPlayers = players.filter((p) => p.guildId === guildId);
  const start = Date.parse(b.startTime) || null;
  const end = Date.parse(b.endTime) || null;
  return {
    id: b.id,
    start,
    end,
    durationSec: start && end ? Math.max(0, Math.round((end - start) / 1000)) : null,
    players: players.length,
    kills: num(b.totalKills),
    fame: num(b.totalFame),
    topGuilds: guilds
      .slice()
      .sort((a, c) => num(c.kills) - num(a.kills) || num(c.killFame) - num(a.killFame))
      .slice(0, 3)
      .map((g) => ({ name: g.name, kills: num(g.kills), deaths: num(g.deaths) })),
    ours: {
      players: ourPlayers.length,
      kills: ours ? num(ours.kills) : ourPlayers.reduce((s, p) => s + num(p.kills), 0),
      deaths: ours ? num(ours.deaths) : ourPlayers.reduce((s, p) => s + num(p.deaths), 0),
      fame: ours ? num(ours.killFame) : ourPlayers.reduce((s, p) => s + num(p.killFame), 0),
    },
  };
}

async function listBattles() {
  if (listCache && Date.now() - listCache.at < LIST_TTL_MS) return { battles: listCache.battles, fetchedAt: listCache.at };
  try {
    const raw = await albion.guildBattles(0, 50);
    const battles = (Array.isArray(raw) ? raw : []).map((b) => summarizeBattle(b, albion.GUILD_ID));
    listCache = { at: Date.now(), battles };
    return { battles, fetchedAt: listCache.at };
  } catch (err) {
    if (listCache) return { battles: listCache.battles, fetchedAt: listCache.at, stale: true, error: err.message };
    throw err;
  }
}

async function battleReport(id) {
  const cached = reportCache.get(String(id));
  if (cached && Date.now() - cached.at < REPORT_TTL_MS) return cached.report;
  let raw;
  try {
    raw = await albion.battle(id);
  } catch (err) {
    if (cached) return { ...cached.report, stale: true };
    throw err;
  }
  // Every kill of the fight (Albion pages them 51 at a time).
  const events = [];
  let killListFailed = false;
  for (let page = 0; page < REPORT_EVENT_PAGES; page++) {
    let list;
    try {
      list = await albion.battleEvents(id, page * 51, 51);
    } catch (err) {
      // The report still works with what came back; it just isn't cached
      // so the next open tries again.
      killListFailed = true;
      console.warn(`Killboard: kill list for battle ${id} failed: ${err.message}`);
      break;
    }
    if (!Array.isArray(list) || !list.length) break;
    events.push(...list);
    if (list.length < 51) break;
  }
  const report = { ...(await buildReport(raw, events)), killListFailed };
  if (!killListFailed) reportCache.set(String(id), { at: Date.now(), report });
  if (reportCache.size > REPORT_CACHE_MAX) reportCache.delete(reportCache.keys().next().value);
  return report;
}

module.exports = { listBattles, battleReport, summarizeBattle };
