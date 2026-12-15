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
//   killboard_day_YYYY-MM-DD  { events: [compactEvent…] } — one key per UTC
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
const DAY_PREFIX = 'killboard_day_';
const OLD_DAY_PREFIX = 'killboard:day:'; // first day keys; their reads didn't survive URL encoding
const META_FIELDS = ['guild', 'guildFetchedAt', 'sweep', 'days', 'postFrom'];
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

// Every day key in the 45-day window (plus any listed in meta), so a meta
// copy written by another server instance can never hide a day.
function windowDays(extra) {
  const days = new Set(extra || []);
  for (let i = 0; i <= MAX_AGE_DAYS + 1; i++) days.add(dayOf(Date.now() - i * 864e5));
  return [...days];
}

async function load() {
  if (state) return state;
  if (!loading) {
    loading = (async () => {
      const meta = await storage.loadJSON(META_KEY, META_PATH);
      const next = emptyState();
      for (const f of META_FIELDS) if (meta && meta[f] !== undefined) next[f] = meta[f];
      const days = windowDays(Array.isArray(next.days) ? next.days : []);
      const [legacy, ...blobs] = await Promise.all([
        storage.loadJSON(LEGACY_KEY, LEGACY_PATH),
        ...days.map((d) => storage.loadJSON(dayKey(d), dayPath(d))),
      ]);
      // Earlier "killboard:day:…" keys, read through the command endpoint;
      // whatever they hold is moved to the new keys below, then removed.
      const oldBlobs = storage.REDIS_ENABLED
        ? await Promise.all(days.map((d) => storage.loadJSONByCommand(OLD_DAY_PREFIX + d).catch(() => ({}))))
        : [];
      const oldDays = days.filter((d, i) => oldBlobs[i] && Array.isArray(oldBlobs[i].events));
      const byId = new Map();
      for (const b of blobs) for (const e of (b && Array.isArray(b.events) ? b.events : [])) byId.set(e.id, e);
      const legacyEvents = legacy && Array.isArray(legacy.events) ? legacy.events : [];
      let moved = 0;
      for (const e of legacyEvents) if (!byId.has(e.id)) { byId.set(e.id, e); moved += 1; }
      for (const b of oldBlobs) for (const e of (b && Array.isArray(b.events) ? b.events : [])) if (!byId.has(e.id)) { byId.set(e.id, e); moved += 1; }
      next.events = sortEvents([...byId.values()]);
      next.days = [...new Set(next.events.map((e) => dayOf(e.ts)))].sort();
      state = next;

      if (oldDays.length) {
        await Promise.all(oldDays.map((d) => saveDay(d)));
        for (const d of oldDays) storage.deleteJSONBestEffort(OLD_DAY_PREFIX + d);
        state.needsSweep = true;
        console.log(`Killboard: moved ${oldDays.length} days from the old day keys`);
      }
      if (legacy && legacy.events) {
        // The old single blob: fold it into day keys once, then remove it,
        // and have the next sweep re-read anything it may have lost.
        await Promise.all([...new Set(legacyEvents.map((e) => dayOf(e.ts)))].map((d) => saveDay(d)));
        await storage.saveJSON(META_KEY, META_PATH, metaValue());
        storage.deleteJSONBestEffort(LEGACY_KEY, LEGACY_PATH);
        state.needsSweep = true;
        console.log(`Killboard: moved ${moved} events from the old blob into day keys`);
      }
      return state;
    })().catch((err) => { loading = null; state = null; throw err; });
  }
  return loading;
}

// Saves one day, merged with what's already stored for it: during a deploy
// the old and new server run side by side for a moment, and a plain
// overwrite from either would drop the events only the other one has.
// Events found only in storage are taken into memory too.
async function saveDay(day) {
  const key = dayKey(day);
  const mine = () => state.events.filter((e) => dayOf(e.ts) === day);
  try {
    await storage.updateJSON(key, dayPath(day), (data) => {
      const stored = Array.isArray(data.events) ? data.events : [];
      const known = new Set(state.events.map((e) => e.id));
      const cutoff = Date.now() - MAX_AGE_DAYS * 864e5;
      const theirs = stored.filter((e) => !known.has(e.id) && e.ts >= cutoff);
      if (theirs.length) {
        state.events.push(...theirs);
        sortEvents(state.events);
      }
      data.events = sortEvents(mine());
    });
  } catch (err) {
    // Couldn't read-merge-write right now; keep retrying the in-memory copy.
    storage.saveJSONBestEffort(key, dayPath(day), { events: mine() });
  }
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
    // "TYPE:QUALITY", plus ":COUNT" for stacks (potions, food).
    if (item && item.Type) gear[key] = `${item.Type}:${item.Quality || 0}${item.Count > 1 ? `:${item.Count}` : ''}`;
  }
  return gear;
}

// The victim's bag: ["TYPE:QUALITY:COUNT", …], empty slots dropped.
function compactInventory(items) {
  return (Array.isArray(items) ? items : [])
    .filter((it) => it && it.Type)
    .map((it) => `${it.Type}:${it.Quality || 0}:${it.Count || 1}`);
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
  const others = (e.Participants || []).filter((p) => p && p.Id !== killer.id);
  const ourHelp = others.some((p) => p.GuildId === guildId);
  // kill: one of ours landed the final blow; death: one of ours died;
  // assist: someone outside the guild got the kill, but members helped.
  const ours = killer.guildId === guildId ? 'kill' : victim.guildId === guildId ? 'death' : ourHelp ? 'assist' : null;
  if (!ours) return null;
  // Every helper from the guild (they get assist credit), then others up to 12.
  const toHelper = (p) => {
    const h = { name: p.Name, guild: p.GuildName || '', ours: p.GuildId === guildId, damage: Math.round(Number(p.DamageDone) || 0), healing: Math.round(Number(p.SupportHealingDone) || 0) };
    if (h.ours) {
      // Enough to show a member on an assist row in place of the killer.
      h.id = p.Id || '';
      h.alliance = p.AllianceTag || p.AllianceName || '';
      h.ip = Math.round(Number(p.AverageItemPower) || 0);
      h.gear = compactGear(p.Equipment); // full gear, for the assist pop-up
      h.main = h.gear.main || null;
    }
    return h;
  };
  const helpers = [
    ...others.filter((p) => p.GuildId === guildId),
    ...others.filter((p) => p.GuildId !== guildId).slice(0, 12),
  ].map(toHelper);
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
    // The victim's inventory, when the event carries it (feed and kill lists
    // do). Events saved without it get it filled in by killboard-value.js.
    ...(e.Victim && Array.isArray(e.Victim.Inventory) ? { inv: compactInventory(e.Victim.Inventory) } : {}),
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
    if (!ev || ev.ts < cutoff) continue;
    if (known.has(ev.id)) {
      // Assists saved before members' gear was kept get the fuller copy.
      const i = ev.kind === 'assist' ? state.events.findIndex((x) => x.id === ev.id) : -1;
      if (i >= 0 && !(state.events[i].helpers || []).some((h) => h.ours && h.gear)) {
        state.events[i] = ev;
        changedDays.add(dayOf(ev.ts));
      }
      continue;
    }
    known.add(ev.id);
    state.events.push(ev);
    changedDays.add(dayOf(ev.ts));
    added += 1;
  }
  if (!added && !changedDays.size) return 0;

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

// Merges fields into stored events (by id) and saves the days touched.
// Used to add the estimated silver value and missing inventories.
async function patchEvents(patches) {
  await load();
  const byId = new Map(state.events.map((e) => [e.id, e]));
  const days = new Set();
  for (const { id, ...fields } of patches || []) {
    const ev = byId.get(id);
    if (!ev) continue;
    Object.assign(ev, fields);
    days.add(dayOf(ev.ts));
  }
  for (const d of days) saveDay(d);
  return days.size;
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

module.exports = { load, getState, addEvents, setMeta, patchEvents, compactEvent, compactInventory, SLOTS, MAX_EVENTS, MAX_AGE_DAYS, _reset: () => { state = null; loading = null; } };
