// killboard-discord.js
// ──────────────────────────────────────────────────────────────────────
// Posts kills, deaths and assists to Discord as an embed with the kill
// card image (killboard-card.js).
//
// Automatic posts: every new kill/death/assist from the moment this was
// first switched on, once its silver value is known (or after 15 minutes
// without one, so a price-service outage doesn't hold posts back). Each
// kill is claimed in Redis before posting, so it goes out once even while
// an old and a new server overlap during a deploy.
//
// Channel: KILLBOARD_CHANNEL_ID, or the channel named KILLBOARD_CHANNEL_NAME
// (default "killboard"; matched on its plain letters, so "╏💀╏killboard" counts).
// KILLBOARD_AUTOPOST=0 turns the automatic posts off; the manual "Post
// this" button on the killboard keeps working.
// ──────────────────────────────────────────────────────────────────────

const { AttachmentBuilder, EmbedBuilder } = require('discord.js');
const storage = require('./storage');
const store = require('./killboard-store');
const { renderKillCard, leadMember } = require('./killboard-card');

const CHANNEL_ID = process.env.KILLBOARD_CHANNEL_ID || '';
const CHANNEL_NAME = process.env.KILLBOARD_CHANNEL_NAME || 'killboard';
const AUTOPOST = process.env.KILLBOARD_AUTOPOST !== '0';
const SITE_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const MAX_AGE_MS = 6 * 60 * 60 * 1000; // never auto-post kills older than this
const VALUE_WAIT_MS = 15 * 60 * 1000;
const PER_RUN = 10;
const GAP_MS = 1500;
const COLORS = { kill: 0x6bab7a, death: 0xc75847, assist: 0x5d8fc9 };

let client = null;
let posting = false;
const failures = new Map(); // eventId -> attempts (in memory)

function setClient(c) {
  client = c;
}

// Channel names here carry decorations ("╏🍆╏beau-bot-phase-de-test"), so
// the name is matched on its plain letters, digits and dashes.
function plainName(name) {
  return String(name || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
}

// The channel to post in, or { error } saying exactly what's wrong.
const NEEDED = { ViewChannel: 'View Channel', SendMessages: 'Send Messages', EmbedLinks: 'Embed Links', AttachFiles: 'Attach Files' };
const isText = (c) => c && (c.type === 0 || c.type === 5);

function readyGuild() {
  if (!client || !client.isReady || !client.isReady()) return { error: 'The bot is still connecting to Discord — try again in a few seconds.' };
  const guild = client.guilds.cache.get(process.env.GUILD_ID);
  return guild ? { guild } : { error: "The bot can't see the Discord server." };
}

function missingPerms(guild, channel) {
  const me = guild.members.me;
  const perms = me ? channel.permissionsFor(me) : null;
  return perms ? Object.keys(NEEDED).filter((p) => !perms.has(p)) : [];
}

// The channel to post in (the automatic posts' channel unless an id is
// given), or { error } saying exactly what's wrong.
function resolveChannel(channelId) {
  const { guild, error } = readyGuild();
  if (!guild) return { error };
  const wanted = plainName(CHANNEL_NAME);
  let channel;
  if (channelId) channel = guild.channels.cache.get(String(channelId));
  else if (CHANNEL_ID) channel = guild.channels.cache.get(CHANNEL_ID);
  else {
    channel = guild.channels.cache.find((c) => isText(c) && plainName(c.name) === wanted)
      || guild.channels.cache.find((c) => isText(c) && plainName(c.name).includes(wanted));
  }
  if (!isText(channel)) return { error: channelId ? "That channel isn't a text channel the bot can see." : `No text channel named #${CHANNEL_NAME} found.` };
  const missing = missingPerms(guild, channel);
  if (missing.length) return { error: `The bot is missing ${missing.map((p) => NEEDED[p]).join(', ')} in #${channel.name}.` };
  return { channel };
}

// Text channels the bot can post kill cards in, for the "Post this" picker.
function postableChannels() {
  const { guild } = readyGuild();
  if (!guild) return { channels: [], defaultId: null };
  const channels = guild.channels.cache
    .filter((c) => isText(c) && !missingPerms(guild, c).length)
    .sort((a, b) => ((a.parent ? a.parent.rawPosition : -1) - (b.parent ? b.parent.rawPosition : -1)) || (a.rawPosition - b.rawPosition))
    .map((c) => ({ id: c.id, name: c.name, category: c.parent ? c.parent.name : null }));
  const def = resolveChannel().channel;
  return { channels, defaultId: def ? def.id : null };
}

function findChannel() {
  return resolveChannel().channel || null;
}

function num(n) {
  return Math.round(Number(n) || 0).toLocaleString('en-US');
}

function titleFor(ev) {
  if (ev.kind === 'death') return `${ev.victim.name} was killed by ${ev.killer.name}`;
  if (ev.kind === 'assist') {
    const lead = leadMember(ev);
    return `${lead ? lead.name : 'Rise Of Dahalo'} helped kill ${ev.victim.name}`;
  }
  return `${ev.killer.name} killed ${ev.victim.name}`;
}

async function buildMessage(ev, opts = {}) {
  const png = await require('./health').track('kill card image', () => renderKillCard(ev, opts));
  const file = new AttachmentBuilder(png, { name: `kill-${ev.id}.png` });
  const value = [`Fame **${num(ev.fame)}**`];
  if (typeof ev.lost === 'number' && ev.lost > 0) value.push(`Silver **${num(ev.lost)}**`);
  const embed = new EmbedBuilder()
    .setColor(COLORS[ev.kind] || COLORS.kill)
    .setTitle(titleFor(ev).slice(0, 250))
    .setDescription(value.join(' · '))
    .setImage(`attachment://kill-${ev.id}.png`)
    .setFooter({ text: 'Rise Of Dahalo · Europe' })
    .setTimestamp(new Date(ev.ts));
  if (SITE_URL) embed.setURL(`${SITE_URL}/killboard.html#kill-${ev.id}`);
  return { embeds: [embed], files: [file] };
}

// Posts one kill now (the "Post this" button). Returns the channel name.
async function postEvent(ev, opts = {}) {
  const { channel, error } = resolveChannel(opts.channelId);
  if (!channel) throw new Error(error);
  await channel.send(await buildMessage(ev, opts));
  return channel.name;
}

// Called every 30 s by killboard-value.js after it values new kills.
async function autoPost() {
  if (!AUTOPOST || posting) return;
  posting = true;
  require('./health').begin('killboard Discord posts');
  try {
    const state = await store.getState();
    if (!state.postFrom) {
      // First run: from now on only, never the history already stored.
      await store.setMeta({ postFrom: Date.now() });
      return;
    }
    if (!findChannel()) return;
    const now = Date.now();
    const due = state.events
      .filter((e) => !e.posted && e.ts >= state.postFrom && now - e.ts <= MAX_AGE_MS)
      .filter((e) => typeof e.lost === 'number' || now - e.ts > VALUE_WAIT_MS)
      .filter((e) => (failures.get(e.id) || 0) < 3)
      .sort((a, b) => a.ts - b.ts || a.id - b.id)
      .slice(0, PER_RUN);
    for (const ev of due) {
      let claimed = false;
      try {
        claimed = await storage.claimOnce(`killboard_posted_${ev.id}`, 7 * 24 * 3600);
      } catch (err) {
        console.warn('Killboard post: claim failed —', err.message);
        break; // Redis trouble: try again next run rather than risk doubles
      }
      if (claimed) {
        try {
          await postEvent(ev);
        } catch (err) {
          failures.set(ev.id, (failures.get(ev.id) || 0) + 1);
          console.warn(`Killboard post: kill ${ev.id} failed —`, err.message);
          storage.deleteJSONBestEffort(`killboard_posted_${ev.id}`); // let it be tried again (3 tries)
          continue;
        }
      }
      await store.patchEvents([{ id: ev.id, posted: Date.now() }]);
      await new Promise((r) => setTimeout(r, GAP_MS));
    }
  } catch (err) {
    console.warn('Killboard post: run failed —', err.message);
  } finally {
    require('./health').end('killboard Discord posts');
    posting = false;
  }
}

module.exports = { setClient, postEvent, autoPost, findChannel, postableChannels, CHANNEL_NAME };
