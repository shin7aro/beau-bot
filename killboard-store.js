// killboard-store.js
// ──────────────────────────────────────────────────────────────────────
// The guild's kills and deaths, as a compact copy of Albion's kill events.
//
// Why keep our own copy: the official API lists a guild's *kills* but has
// no "guild deaths" list, and it's slow and often down. killboard-poller.js
// fills this store from the guild-kills feed, the server-wide feed (deaths)
// and members' death lists, and the page only ever reads from here.
//
// Stored in Redis, all cached in memory:
//   killboard:day:YYYY-MM-DD  { events: [compactEvent…] } — one key per UTC
//                   day (~1 KB per event). Only the days that got new
//                   events are rewritten, and each write stays small: a
//                   single blob of every event grew past what Upstash
//                   accepts in one request, its saves failed, and a restart
//                   then lost everything since the last save that landed.
//   killboard_meta  { guild: {…lifetime stats}, guildFetchedAt, sweep,
//                   days: [list of day keys in use] } — small.
//   killboard       the old single blob; read once to move its events into
//                   day keys, then deleted.
// Events older than MAX_AGE_DAYS are dropped (their day key is deleted).
// Poll status (lastPollAt, lastFeedEventId, lastPollError) stays in memory
// only, so the poll doesn't rewrite anything when nothing changed.
// ──────────────────────────────────────────────────────────────────────

const path = require('path');
const storage = require('./storage');

const LEGACY_KEY = 'killboard';
const LEGACY_PATH = path.join(__dirname, 'killboard.json'); // local fallback paths only
const META_KEY = 'killboard_meta';
const META_PATH = path.join(__dirname, 'killboard-meta.json');
const DAY_PREFIX = 'killboard:day:';
const META_FIELDS = ['guild', 'guildFetchedAt', 'sweep', 'days'];
const MAX_AGE_DAYS = 45;
const MAX_EVENTS = 20000; // safety net only; the age limit is what trims

function dayOf(ts) { return new Date(ts).toISOString().slice(0, 10); }
function dayKey(day) { return DAY_PREFIX + day; }
function dayPath(day) { return path.join(__dirname, `killboard-day-${day}.json`); }

// Albion equipment slot → our short key. Gear is stored as "TYPE:QUALITY".
const SLOTS = {
  MainHand: 'main', OffHand: 'off', Head: 'head', Armor: 'chest', Shoes: 'shoes',
  Bag: 'bag', Cape: 'cape', Mount: 'mount', Potion: 'potion', Food: 'food',
};

let state = null;
let loading = null;

function emptyState() {
  return { events: [], guild: null, guildFetchedAt: null, sweep: {}, days: [], lastPollAt: null, lastFeedEventId: 0, lastPollError: null };
}

function sortEvents(events) {
  return events.sort((a, b) => b.ts - a.ts || b.id - a.id);
}

async function load() {
  if (state) return state;
  if (!loading) {
    loading = (async () => {
      const meta = await storage.loadJSON(META_KEY, META_PATH);
      const next = emptyState();
      for (const f of META_FIELDS) if (meta && meta[f] !== undefined) next[f] = meta[f];
      if (!Array.isArray(next.days)) next.days = [];

      if (!meta || !Array.isArray(meta.days)) {
        // First start on day keys: move the old single blob over.
        const legacy = await storage.loadJSON(LEGACY_KEY, LEGACY_PATH);
        next.events = sortEvents(Array.isArray(legacy && legacy.events) ? legacy.events : []);
        next.needsSweep = true; // re-read members' deaths the old blob may have lost
        state = next;
        const days = [...new Set(state.events.map((e) => dayOf(e.ts)))];
        await Promise.all(days.map((d) => saveDay(d)));
        state.days = days.sort();
        await storage.saveJSON(META_KEY, META_PATH, metaValue());
        storage.deleteJSONBestEffort(LEGACY_KEY, LEGACY_PATH);
        console.log(`Killboard: moved ${state.events.length} events into ${days.length} day keys`);
        return state;
      }

      const blobs = await Promise.all(next.days.map((d) => storage.loadJSON(dayKey(d), dayPath(d))));
      next.events = sortEvents(blobs.flatMap((b) => (b && Array.isArray(b.events) ? b.events : [])));
      state = next;
      return state;
    })().catch((err) => { loading = null; state = null; throw err; });
  }
  return loading;
}

function saveDay(day) {
  const events = state.events.filter((e) => dayOf(e.ts) === day);
  return storage.saveJSONBestEffort(dayKey(day), dayPath(day), { events });
}

function metaValue() {
  const meta = {};
  for (const f of META_FIELDS) meta[f] = state[f];
  return meta;
}

function saveMeta() {
  return storage.saveJSONBestEffort(META_KEY, META_PATH, metaValue());
}

function compactGear(equipment) {
  const gear = {};
  if (!equipment) return gear;
  for (const [slot, key] of Object.entries(SLOTS)) {
    const item = equipment[slot];
    if (item && item.Type) gear[key] = `${item.Type}:${item.Quality || 0}`;
  }
  return gear;
}

function compactPlayer(p) {
  p = p || {};
  return {
    id: p.Id || '',
    name: p.Name || 'Unknown',
    guild: p.GuildName || '',
    guildId: p.GuildId || '',
    alliance: p.AllianceTag || p.AllianceName || '',
    ip: Math.round(Number(p.AverageItemPower) || 0),
    gear: compactGear(p.Equipment),
  };
}

// One raw Albion kill event → our compact form, tagged kill/death from the
// guild's point of view. Returns null if the guild isn't involved.
function compactEvent(e, guildId) {
  if (!e || !e.EventId || !e.Killer || !e.Victim) return null;
  const killer = compactPlayer(e.Killer);
  const victim = compactPlayer(e.Victim);
  const ours = killer.guildId === guildId ? 'kill' : victim.guildId === guildId ? 'death' : null;
  if (!ours) return null;
  const helpers = (e.Participants || [])
    .filter((p) => p && p.Id !== killer.id)
    .slice(0, 12)
    .map((p) => ({ name: p.Name, guild: p.GuildName || '', damage: Math.round(Number(p.DamageDone) || 0), healing: Math.round(Number(p.SupportHealingDone) || 0) }));
  return {
    id: e.EventId,
    ts: Date.parse(e.TimeStamp) || Date.now(),
    kind: ours,
    fame: Number(e.TotalVictimKillFame) || 0,
    players: Number(e.numberOfParticipants) || (e.Participants || []).length || 1,
    battleId: e.BattleId && e.BattleId !== e.EventId ? e.BattleId : null,
    killer,
    victim,
    helpers,
  };
}

// Adds any new events (by EventId), keeps newest first, drops old days.
// Returns how many were new. Saves only the days that changed.
async function addEvents(rawEvents, guildId) {
  await load();
  const known = new Set(state.events.map((e) => e.id));
  const cutoff = Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
  const changedDays = new Set();
  let added = 0;
  for (const raw of rawEvents || []) {
    const ev = compactEvent(raw, guildId);
    if (!ev || known.has(ev.id) || ev.ts < cutoff) continue;
    known.add(ev.id);
    state.events.push(ev);
    changedDays.add(dayOf(ev.ts));
    added += 1;
  }
  if (!added) return 0;

  sortEvents(state.events);
  state.events = state.events.filter((e) => e.ts >= cutoff).slice(0, MAX_EVENTS);
  const liveDays = new Set(state.events.map((e) => dayOf(e.ts)));
  for (const d of changedDays) if (liveDays.has(d)) saveDay(d);
  const dropped = state.days.filter((d) => !liveDays.has(d));
  for (const d of dropped) storage.deleteJSONBestEffort(dayKey(d), dayPath(d));
  const days = [...liveDays].sort();
  if (days.join() !== state.days.join()) {
    state.days = days;
    saveMeta();
  }
  return added;
}

// Guild stats / sweep info — persisted (small key). Anything else in the
// patch (poll status) just updates the in-memory copy.
async function setMeta(patch) {
  await load();
  Object.assign(state, patch);
  if (Object.keys(patch).some((k) => META_FIELDS.includes(k))) saveMeta();
}

async function getState() {
  return load();
}

module.exports = { load, getState, addEvents, setMeta, compactEvent, SLOTS, MAX_EVENTS, MAX_AGE_DAYS, _reset: () => { state = null; loading = null; } };
