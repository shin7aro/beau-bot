// killboard-poller.js
// ──────────────────────────────────────────────────────────────────────
// Keeps killboard-store.js filled from Albion's official API.
//
// Every 30 seconds (tick):
//   - the guild's own kill list (one page of 51) — catches every kill;
//   - the server-wide kill feed, newest first, a few pages back until it
//     reaches events already seen — this is the only near-real-time way
//     to see the guild's *deaths*, since the API has no guild-deaths list;
//   - the guild's lifetime stats, every 10 minutes.
// Every 2 hours (and right after start if the last one never finished), a slow
// sweep reads older pages of the guild's kills and its recent battles' kills (for assists), then asks for each member's recent deaths, one member every 2 seconds,
// to fill anything the feed missed at busy times (and to backfill deaths
// from before the killboard existed).
//
// Albion's API is often down; any failure just waits for the next tick.
// ──────────────────────────────────────────────────────────────────────

const albion = require('./albion-api');
const store = require('./killboard-store');

const TICK_MS = 30 * 1000;
const FEED_MAX_PAGES = 8; // the server-wide feed moves fast at EU prime time
const GUILD_STATS_EVERY_MS = 10 * 60 * 1000;
const SWEEP_EVERY_MS = 2 * 60 * 60 * 1000;
const SWEEP_GAP_MS = 2000;
const SWEEP_KILL_PAGES = 10; // up to ~500 older guild kills
const SWEEP_BATTLE_PAGES = 4; // kills per battle: up to ~200
// Bump when the sweep starts reading something new, so it runs once right
// after the deploy instead of waiting for its next slot.
const SWEEP_VERSION = 6;

let timer = null;
let ticking = false;
let sweeping = false;

async function pollGuildKills() {
  const kills = await albion.guildKills(0, 51);
  return store.addEvents(kills, albion.GUILD_ID);
}

// Walks the server-wide feed back from the newest event until it meets the
// last one seen on a previous tick (or FEED_MAX_PAGES).
async function pollFeed() {
  const state = await store.getState();
  const lastSeen = Number(state.lastFeedEventId) || 0;
  let newest = lastSeen;
  let added = 0;
  for (let page = 0; page < FEED_MAX_PAGES; page++) {
    const events = await albion.recentEvents(page * 51, 51);
    if (!Array.isArray(events) || !events.length) break;
    for (const e of events) newest = Math.max(newest, Number(e.EventId) || 0);
    added += await store.addEvents(events, albion.GUILD_ID);
    const oldestOnPage = Math.min(...events.map((e) => Number(e.EventId) || Infinity));
    if (lastSeen && oldestOnPage <= lastSeen) break;
  }
  if (newest !== lastSeen) await store.setMeta({ lastFeedEventId: newest });
  return added;
}

async function pollGuildStats(force = false) {
  const state = await store.getState();
  if (!force && state.guildFetchedAt && Date.now() - state.guildFetchedAt < GUILD_STATS_EVERY_MS) return;
  const data = await albion.guildData();
  const g = (data && data.guild) || {};
  const overall = (data && data.overall) || {};
  await store.setMeta({
    guild: {
      name: g.Name || 'Rise Of Dahalo',
      founded: g.Founded || null,
      alliance: g.AllianceName || g.AllianceTag || '',
      members: g.MemberCount || g.memberCount || null,
      killFame: g.killFame ?? overall.fame ?? null,
      deathFame: g.DeathFame ?? null,
      kills: overall.kills ?? null,
      deaths: overall.deaths ?? null,
    },
    guildFetchedAt: Date.now(),
  });
}

async function tick() {
  if (ticking) return;
  ticking = true;
  const errors = [];
  for (const [name, fn] of [['guild kills', pollGuildKills], ['kill feed', pollFeed], ['guild stats', pollGuildStats]]) {
    try {
      await fn();
    } catch (err) {
      errors.push(`${name}: ${err.message}`);
    }
  }
  try {
    await store.setMeta({ lastPollAt: Date.now(), lastPollError: errors.length ? errors.join('; ') : null });
  } catch (err) {
    console.error('Killboard: could not save poll status', err.message);
  }
  if (errors.length) console.warn('Killboard poll had problems —', errors.join('; '));
  ticking = false;
  maybeSweep();
}

// Each member's recent deaths, slowly. Runs in the background.
async function sweepMembers() {
  if (sweeping) return;
  sweeping = true;
  try {
    await store.setMeta({ sweep: { ...(await store.getState()).sweep, lastRunAt: Date.now() } });
    // Older guild kills: the 30-second poll only reads the newest page.
    let added = 0;
    for (let page = 0; page < SWEEP_KILL_PAGES; page++) {
      let kills;
      try {
        kills = await albion.guildKills(page * 51, 51);
      } catch (err) {
        console.warn(`Killboard sweep: guild kills page ${page + 1} failed —`, err.message);
        break;
      }
      if (!Array.isArray(kills) || !kills.length) break;
      added += await store.addEvents(kills, albion.GUILD_ID);
      if (kills.length < 51) break;
      await new Promise((r) => setTimeout(r, SWEEP_GAP_MS));
    }
    // Kills from the guild's recent battles: the only place, besides the
    // live feed, to see kills where members helped but someone outside the
    // guild got the final blow (assists).
    try {
      const battles = await albion.guildBattles(0, 50);
      for (const b of Array.isArray(battles) ? battles : []) {
        const ours = b && b.guilds && b.guilds[albion.GUILD_ID];
        if (!ours || !b.totalKills) continue;
        for (let page = 0; page < SWEEP_BATTLE_PAGES; page++) {
          const events = await albion.battleEvents(b.id, page * 51, 51);
          if (!Array.isArray(events) || !events.length) break;
          added += await store.addEvents(events, albion.GUILD_ID);
          await new Promise((r) => setTimeout(r, SWEEP_GAP_MS));
          if (events.length < 51) break;
        }
      }
    } catch (err) {
      console.warn('Killboard sweep: battles failed —', err.message);
    }
    const members = await albion.guildMembers();
    if (Array.isArray(members) && members.length) {
      await store.setMeta({ sweep: { ...(await store.getState()).sweep, members: members.length } });
    }
    for (const m of members || []) {
      if (!m || !m.Id) continue;
      try {
        added += await store.addEvents(await albion.playerDeaths(m.Id), albion.GUILD_ID);
      } catch (err) {
        if (err.status !== 404) console.warn(`Killboard sweep: deaths for ${m.Name} failed —`, err.message);
      }
      await new Promise((r) => setTimeout(r, SWEEP_GAP_MS));
    }
    await store.setMeta({ sweep: { v: SWEEP_VERSION, lastRunAt: Date.now(), lastDoneAt: Date.now(), lastAdded: added, members: (members || []).length } });
    console.log(`Killboard sweep done — ${added} new events from ${(members || []).length} members`);
  } catch (err) {
    console.warn('Killboard sweep failed —', err.message);
  } finally {
    sweeping = false;
  }
}

async function maybeSweep() {
  try {
    const st = await store.getState();
    const { sweep } = st;
    // Also re-run a sweep that a restart cut short (started but never finished).
    const unfinished = sweep && sweep.lastRunAt && (!sweep.lastDoneAt || sweep.lastDoneAt < sweep.lastRunAt);
    if (st.needsSweep || (sweep && sweep.lastDoneAt && sweep.v !== SWEEP_VERSION) || !sweep || !sweep.lastRunAt || unfinished || Date.now() - sweep.lastRunAt >= SWEEP_EVERY_MS) {
      st.needsSweep = false;
      require('./health').track('killboard sweep', sweepMembers);
    }
  } catch {
    // store unreachable — next tick tries again
  }
}

function start() {
  if (timer) return;
  require('./killboard-value').start(); // estimated silver lost per kill
  require('./killboard-pvp').start(); // battles during PVP events (Battleboard)
  const tracked = () => require('./health').track('killboard poll', tick);
  timer = setInterval(tracked, TICK_MS);
  setTimeout(tracked, 5000); // shortly after boot, so startup isn't slowed
}

module.exports = { start, tick, sweepMembers, pollFeed, pollGuildKills };
