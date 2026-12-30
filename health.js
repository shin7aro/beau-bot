// Runtime health for /api/status and the logs: how stalled the Node event
// loop gets (on Render's free plan the app has ~0.1 CPU, so a busy moment
// can delay Discord interactions past their 3-second window), how late
// interactions reach the bot, memory, and which background jobs were
// running when a stall happened.
const { monitorEventLoopDelay } = require('perf_hooks');

const hist = monitorEventLoopDelay({ resolution: 20 });
hist.enable();

const active = new Map(); // label -> started at
const stalls = []; // { at, ms, during }
const lateInteractions = []; // { at, lagMs, kind }
let interactionsSeen = 0;

function begin(label) { active.set(label, Date.now()); }
function end(label) { active.delete(label); }
async function track(label, fn) {
  begin(label);
  try { return await fn(); } finally { end(label); }
}

// A timer that should fire every 500 ms; if it fires much later, the loop
// was blocked (or the process starved of CPU) for that long.
const STEP = 500;
let expected = Date.now() + STEP;
setInterval(() => {
  const now = Date.now();
  const late = now - expected;
  expected = now + STEP;
  if (late >= 1000) {
    const during = [...active.keys()];
    stalls.push({ at: now, ms: late, during });
    if (stalls.length > 30) stalls.shift();
    console.warn(`Event loop stalled ${late} ms${during.length ? ` (running: ${during.join(', ')})` : ''}`);
  }
}, STEP).unref();

function noteInteraction(interaction) {
  interactionsSeen += 1;
  const lagMs = Date.now() - interaction.createdTimestamp;
  if (lagMs >= 1500) {
    const kind = interaction.customId || interaction.commandName || interaction.type;
    lateInteractions.push({ at: Date.now(), lagMs, kind: String(kind).split(':')[0] });
    if (lateInteractions.length > 30) lateInteractions.shift();
    console.warn(`Interaction reached the bot ${lagMs} ms after the click (${String(kind).split(':')[0]}) — Discord allows 3000 ms`);
  }
  return lagMs;
}

function summary() {
  const mem = process.memoryUsage();
  const mb = (n) => Math.round(n / 1048576);
  const s = {
    eventLoopMs: {
      p50: Math.round(hist.percentile(50) / 1e6),
      p99: Math.round(hist.percentile(99) / 1e6),
      max: Math.round(hist.max / 1e6),
    },
    memoryMb: { rss: mb(mem.rss), heapUsed: mb(mem.heapUsed), heapTotal: mb(mem.heapTotal), external: mb(mem.external) },
    running: [...active.keys()],
    recentStalls: stalls.slice(-10).map((x) => ({ ago: `${Math.round((Date.now() - x.at) / 1000)} s`, ms: x.ms, during: x.during })),
    interactionsSeen,
    lateInteractions: lateInteractions.slice(-10).map((x) => ({ ago: `${Math.round((Date.now() - x.at) / 1000)} s`, lagMs: x.lagMs, kind: x.kind })),
  };
  return s;
}

module.exports = { begin, end, track, noteInteraction, summary };
