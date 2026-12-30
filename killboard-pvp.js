// killboard-pvp.js
// ──────────────────────────────────────────────────────────────────────
// The Battleboard's data: the guild's battles that happened during its
// PVP events — a battle counts when it starts within 2 hours after an
// event's start time (site events of type PVP, or the old "CTA" type;
// cancelled events and events without a start time are left out).
//
// Albion's battle list has no date filter, so a background scan walks the
// guild's battles newest-first every 10 minutes, back to the earliest PVP
// window it still needs, and keeps the matching battles' summaries in one
// small Redis key. Once an event's window is over (plus an hour for
// Albion to settle) and the scan has gone past it, the event is "done" and
// isn't scanned again. First run looks back LOOKBACK_DAYS.
// ──────────────────────────────────────────────────────────────────────

const path = require('path');
const albion = require('./albion-api');
const storage = require('./storage');
const eventsStore = require('./events-store');
const { summarizeBattle } = require('./killboard-battles');

const KEY = 'killboard_pvp_battles';
const LOCAL_PATH = path.join(__dirname, 'killboard-pvp-battles.json');
const WINDOW_MS = 2 * 60 * 60 * 1000;
const SETTLE_MS = 60 * 60 * 1000;
const LOOKBACK_DAYS = 14;
const PAGE = 50;
const MAX_PAGES = 40;
const GAP_MS = 1500;
const RUN_EVERY_MS = 10 * 60 * 1000;

let state = null; // { battles: { [id]: summary + eventId }, done: [eventId], scannedAt }
let scanning = false;
let timer = null;

async function load() {
  if (state) return state;
  const data = await storage.loadJSON(KEY, LOCAL_PATH);
  state = {
    battles: (data && data.battles) || {},
    done: Array.isArray(data && data.done) ? data.done : [],
    scannedAt: (data && data.scannedAt) || null,
  };
  return state;
}

function isPvp(type) {
  return type === 'PVP' || type === 'CTA';
}

// PVP events whose window has started, newest first.
async function pvpWindows() {
  const events = await eventsStore.loadEvents();
  const now = Date.now();
  const since = now - LOOKBACK_DAYS * 24 * 60 * 60 * 1000;
  return Object.entries(events || {})
    .map(([id, e]) => ({ id, ...e }))
    .filter((e) => isPvp(e.type) && !e.cancelled && Number(e.startsAt) > 0 && e.startsAt <= now && e.startsAt >= since)
    .map((e) => ({ id: e.id, title: e.title || 'PVP event', start: e.startsAt, end: e.startsAt + WINDOW_MS, closed: Boolean(e.closed) }))
    .sort((a, b) => b.start - a.start);
}

// The window a battle belongs to: the latest event that started at or
// before the battle and whose 2 hours hadn't run out.
function windowFor(windows, battleStart) {
  let best = null;
  for (const w of windows) {
    if (battleStart >= w.start && battleStart <= w.end && (!best || w.start > best.start)) best = w;
  }
  return best;
}

async function scan() {
  if (scanning) return;
  scanning = true;
  try {
    await load();
    const windows = await pvpWindows();
    const done = new Set(state.done);
    const pending = windows.filter((w) => !done.has(w.id));
    if (pending.length) {
      const horizon = Math.min(...pending.map((w) => w.start));
      let reached = Infinity; // oldest battle start seen this run
      for (let page = 0; page < MAX_PAGES; page++) {
        const raw = await albion.guildBattles(page * PAGE, PAGE);
        const list = Array.isArray(raw) ? raw : [];
        for (const b of list) {
          const start = Date.parse(b.startTime);
          if (!Number.isFinite(start)) continue;
          reached = Math.min(reached, start);
          const w = windowFor(pending, start);
          if (w) state.battles[b.id] = { ...summarizeBattle(b, albion.GUILD_ID), eventId: w.id };
        }
        if (list.length < PAGE) { reached = -Infinity; break; } // reached the end of Albion's list
        if (reached < horizon) break;
        await new Promise((r) => setTimeout(r, GAP_MS));
      }
      const now = Date.now();
      for (const w of pending) if (now > w.end + SETTLE_MS && reached <= w.start) done.add(w.id);
    }
    // Forget battles of events that were cancelled, deleted or aged out.
    const live = new Set(windows.map((w) => w.id));
    for (const [id, b] of Object.entries(state.battles)) if (!live.has(b.eventId)) delete state.battles[id];
    state.done = [...done].filter((id) => live.has(id));
    state.scannedAt = Date.now();
    await storage.saveJSONBestEffort(KEY, LOCAL_PATH, state);
  } catch (err) {
    console.warn('Battleboard scan failed —', err.message);
  } finally {
    scanning = false;
  }
}

// PVP events (newest first) with their battles (in order) and totals.
async function eventsWithBattles() {
  await load();
  const windows = await pvpWindows();
  const byEvent = new Map(windows.map((w) => [w.id, []]));
  for (const b of Object.values(state.battles)) if (byEvent.has(b.eventId)) byEvent.get(b.eventId).push(b);
  return {
    scannedAt: state.scannedAt,
    scanning,
    windowHours: WINDOW_MS / 3600000,
    events: windows.map((w) => {
      const battles = byEvent.get(w.id).sort((a, b) => a.start - b.start);
      const sum = (f) => battles.reduce((s, b) => s + f(b), 0);
      return {
        ...w,
        inProgress: Date.now() < w.end,
        battles,
        totals: {
          battles: battles.length,
          kills: sum((b) => b.ours.kills),
          deaths: sum((b) => b.ours.deaths),
          fame: sum((b) => b.ours.fame),
          maxPlayers: battles.reduce((m, b) => Math.max(m, b.ours.players), 0),
        },
      };
    }),
  };
}

function start() {
  if (timer) return;
  const tracked = () => require('./health').track('battleboard scan', scan);
  timer = setInterval(tracked, RUN_EVERY_MS);
  setTimeout(tracked, 45000);
}

module.exports = { start, scan, eventsWithBattles, windowFor, WINDOW_MS };
