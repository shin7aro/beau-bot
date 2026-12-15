// killboard-store.js
// ──────────────────────────────────────────────────────────────────────
// The guild's kills and deaths, as a compact copy of Albion's kill events.
//
// Why keep our own copy: the official API lists a guild's *kills* but has
// no "guild deaths" list, and it's slow and often down. killboard-poller.js
// fills this store from the guild-kills feed, the server-wide feed (deaths)
// and members' death lists, and the page only ever reads from here.
//
// Two Redis keys, both cached in memory:
//   killboard       { events: [compactEvent…] newest first, capped } —
//                   ~1 KB per event, so capped (MAX_EVENTS / MAX_AGE_DAYS)
//                   and only written when new events arrive;
//   killboard_meta  { guild: {…lifetime stats}, guildFetchedAt, sweep } —
//                   small, written every few minutes at most.
// Poll status (lastPollAt, lastFeedEventId, lastPollError) stays in memory
// only, so the once-a-minute poll doesn't rewrite anything when nothing
// changed.
// ──────────────────────────────────────────────────────────────────────

const path = require('path');
const storage = require('./storage');

const REDIS_KEY = 'killboard';
const META_KEY = 'killboard_meta';
const DB_PATH = path.join(__dirname, 'killboard.json'); // local fallback paths only
const META_PATH = path.join(__dirname, 'killboard-meta.json');
const META_FIELDS = ['guild', 'guildFetchedAt', 'sweep'];
const MAX_EVENTS = 700;
const MAX_AGE_DAYS = 45;

// Albion equipment slot → our short key. Gear is stored as "TYPE:QUALITY".
const SLOTS = {
  MainHand: 'main', OffHand: 'off', Head: 'head', Armor: 'chest', Shoes: 'shoes',
  Bag: 'bag', Cape: 'cape', Mount: 'mount', Potion: 'potion', Food: 'food',
};

let state = null;
let loading = null;

function emptyState() {
  return { events: [], guild: null, guildFetchedAt: null, sweep: {}, lastPollAt: null, lastFeedEventId: 0, lastPollError: null };
}

async function load() {
  if (state) return state;
  if (!loading) {
    loading = (async () => {
      const [data, meta] = await Promise.all([
        storage.loadJSON(REDIS_KEY, DB_PATH),
        storage.loadJSON(META_KEY, META_PATH),
      ]);
      const next = emptyState();
      if (data && Array.isArray(data.events)) next.events = data.events;
      for (const f of META_FIELDS) if (meta && meta[f] !== undefined) next[f] = meta[f];
      state = next;
      return state;
    })().catch((err) => { loading = null; throw err; });
  }
  return loading;
}

function save() {
  return storage.saveJSONBestEffort(REDIS_KEY, DB_PATH, { events: state.events });
}

function saveMeta() {
  const meta = {};
  for (const f of META_FIELDS) meta[f] = state[f];
  return storage.saveJSONBestEffort(META_KEY, META_PATH, meta);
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

// Adds any new events (by EventId), keeps newest first, trims to the caps.
// Returns how many were new. Saves only when something changed.
async function addEvents(rawEvents, guildId) {
  await load();
  const known = new Set(state.events.map((e) => e.id));
  let added = 0;
  for (const raw of rawEvents || []) {
    const ev = compactEvent(raw, guildId);
    if (!ev || known.has(ev.id)) continue;
    known.add(ev.id);
    state.events.push(ev);
    added += 1;
  }
  if (added) {
    const cutoff = Date.now() - MAX_AGE_DAYS * 24 * 60 * 60 * 1000;
    state.events = state.events
      .filter((e) => e.ts >= cutoff)
      .sort((a, b) => b.ts - a.ts || b.id - a.id)
      .slice(0, MAX_EVENTS);
    save();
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

module.exports = { load, getState, addEvents, setMeta, compactEvent, SLOTS, MAX_EVENTS, MAX_AGE_DAYS };
