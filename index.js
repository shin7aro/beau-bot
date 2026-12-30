require('./deploy-commands.js'); 
require('dns').setDefaultResultOrder('ipv4first');
require('./health'); // starts the event-loop stall monitor early (see health.js)
require('./deploy-commands.js');
const path = require('path');
const http = require('http');
const express = require('express');
const app = express();
// Website (index.html / builds.html / comps.html + assets) lives in /public
// and is served straight off this same Render service — no separate host.
app.use(express.static(path.join(__dirname, 'public')));
// Auth + builds/comps/home REST API used by the site (see api.js).
app.use(require('./api.js'));
// Wrapped in a plain http.Server (instead of app.listen's implicit one) so
// the VOD Review tool's websocket rooms (see vod-ws.js) can hang an
// 'upgrade' handler off the SAME port — no second Render service, no extra
// env vars, just one more thing this one process serves.
const server = http.createServer(app);
require('./vod-ws').attach(server);
server.listen(process.env.PORT || 3000, () => console.log('Web server running'));

// Killboard data from Albion's API (kills, deaths, guild stats) — runs on
// its own schedule, independent of the Discord bot being logged in.
require('./killboard-poller').start();

// Albion Event Bot - index.js
// Posts sign-up forms for guild activities (CTA, Group Dungeon, Tracking, Ava
// Dungeon, Other). Compositions now come from your own saved /comp entries
// (see comps.js) instead of being pulled live from the guild website — you
// must pick a saved comp when creating an event, no manual typing.

require('dotenv').config();
const {
  Client,
  GatewayIntentBits,
  Events,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  StringSelectMenuBuilder,
  EmbedBuilder,
  PermissionFlagsBits,
  AttachmentBuilder,
} = require('discord.js');

const comps = require('./comps');
const eventsStore = require('./events-store');
const eventRender = require('./event-render');
const { askAI, isOnCooldown, markAsked } = require('./ai-assistant');
const storage = require('./storage');
const activityStore = require('./activity-store');
const giveawayStore = require('./giveaway-store');
const giveawayRender = require('./giveaway-render');
const giveawayLive = require('./giveaway-live');
const buildsStore = require('./builds-store');
const itemMap = require('./item-map');
const spellMap = require('./spell-map');
const buildSpellStore = require('./build-spell-store');
const weaponAliasStore = require('./weapon-alias-store');
const { weaponEmoji } = require('./live-comps');
const { renderBuildCard } = require('./build-card-image');
const lootStore = require('./loot-store');
const lootRender = require('./loot-render');
const eventTime = require('./event-time');

// Discord-facing helpers that used to be defined inline here now live in
// events-store.js (pure data) and event-render.js (discord.js rendering) —
// shared with the site's REST API (api.js) so a sign-up, edit, close, or
// refresh from either side behaves identically. Destructured under their
// original names so nothing else in this file has to change.
const { loadEvents, saveEvents, removeUserFromEvent, getSignedUpUserIds, getMissingRolesSummary } = eventsStore;
const { buildEmbed, buildButtons, updateEventMessage, roleEmojiText, deleteEventReminder, postEventCloseSummary } = eventRender;

// Shapes a Discord user into the { id, username, role } shape activity-store
// expects — "role" here is just a label for the log (Discord doesn't have
// officer/admin the same way the site's OAuth session does), not a
// permission check.
function logUser(discordUser) {
  return { id: discordUser.id, username: discordUser.username, role: 'discord' };
}

// ---------- storage ----------
// loadEvents/saveEvents come from events-store.js (see the requires block
// above) — same Redis key/local file as before, just shared with the site.

// Populated by the bootstrap at the bottom of this file, before login.
let events = {};

// ---------- category metadata ----------
const CATEGORY_ORDER = comps.CATEGORY_ORDER; // ['Tank', 'Support', 'DPS', 'Healer', 'Battlemount']

// CATEGORY_META, event-type emoji, custom role-emoji lookup, buildEmbed, and
// buildButtons all now live in event-render.js (see the requires block at
// the top of this file) — shared with the site's "Ping" and sign-up
// actions. Nothing below this line changed; it just calls the imported
// buildEmbed/buildButtons instead of locally-defined ones.

// Colors match the CSS custom properties in public/css/base.css
// (--tank, --healer, --support, --dps, --gank), hex-ified.
const ROLE_EMBED_COLORS = { tank: 0x5d8fc9, healer: 0x6bab7a, support: 0xcf9d3f, dps: 0xc75847, gank: 0x9b72c4 };

// Builds the "Ask a build" reply payload — mirrors the detail card shown on
// the right side of builds.html when you click a build there. Text fields
// (Role/Head/Cape/etc.) are always included, now with each gear piece's
// chosen spells (see build-spell-store.js) appended inline so the info is
// there even if the image render below fails or doesn't load. The
// composited slot-icon image (see build-card-image.js) is added on top when
// rendering succeeds, since a Discord embed can only carry one
// setImage()/setThumbnail(), not a per-field icon. If the image render
// fails for any reason (network hiccup to render.albiononline.com, sharp
// error, etc.), the reply still goes out with just the weapon thumbnail and
// text fields — never blocks on this.
//
// `buildKey` is this build's "<tab>:<index>" identity (same convention as
// everywhere else its spell choices are read/written) — optional, since a
// couple of older call sites may not have it handy; spell info is simply
// left out when it's missing.
function spellSummaryForSlot(itemName, slotKey, buildSpells) {
  const entry = itemName && spellMap.SPELL_MAP[itemName];
  if (!entry) return '';
  const choices = (buildSpells && buildSpells[slotKey]) || {};
  const parts = [];
  for (const g of entry.groups) {
    const spellId = choices[g.key];
    if (!spellId) continue;
    const chosen = g.spells.find((s) => s.spell === spellId);
    if (chosen) parts.push(`${g.label}: ${chosen.name}`);
  }
  return parts.length ? `\n${parts.join(', ')}` : '';
}

async function buildAskBuildEmbed(build, buildKey) {
  // Spell info is optional decoration — if storage can't be read right now,
  // send the build without it rather than failing the whole reply.
  const buildSpells = buildKey
    ? await buildSpellStore.loadBuildSpells(buildKey).catch((err) => {
        console.error('Ask a build: failed to load spell choices, sending without them', err);
        return {};
      })
    : {};
  const slot = (name, slotKey) => (name ? `${name}${spellSummaryForSlot(name, slotKey, buildSpells)}` : '—');
  const emoji = weaponEmoji(build.weapon, itemMap.ITEM_MAP);
  const embed = new EmbedBuilder()
    .setTitle(`${emoji} ${build.weapon || 'Unnamed build'}`)
    .setColor(ROLE_EMBED_COLORS[build.role] ?? 0x99aab5);

  const thumb = itemMap.itemImageUrl(build.weapon);
  if (thumb) embed.setThumbnail(thumb);

  embed.addFields(
    { name: 'Role', value: build.role ? build.role[0].toUpperCase() + build.role.slice(1) : '—', inline: true },
    { name: 'Head', value: slot(build.head, 'head'), inline: true },
    { name: 'Cape', value: slot(build.cape, 'cape'), inline: true },
    { name: 'Chest', value: slot(build.chest, 'chest'), inline: true },
    { name: 'Offhand', value: slot(build.offhand, 'offhand'), inline: true },
    { name: 'Feet', value: slot(build.feet, 'feet'), inline: true },
    { name: 'Potion', value: slot(build.potion, 'potion'), inline: true },
    { name: 'Food', value: slot(build.food, 'food'), inline: true }
  );

  if (build.note) {
    embed.addFields({ name: '📌 Note', value: build.note });
  }

  const files = [];
  try {
    const cardBuffer = await renderBuildCard(build, buildKey);
    const attachment = new AttachmentBuilder(cardBuffer, { name: 'build-card.png' });
    embed.setImage('attachment://build-card.png');
    files.push(attachment);
  } catch (e) {
    console.error('Failed to render build card image, falling back to text-only embed', e);
  }

  return { embeds: [embed], files };
}

// Every role row in an event that has a build linked, deduped by
// tab:id — used by both the "Ask a build" button and its follow-up select.
// Multi-choice rows (e.g. "Carving / Spirithunter") store one build link per
// option (see comps.normalizeStructuredCategories), never at row level — so
// each linked option is flattened into its own entry carrying that option's
// name/emoji/link. Single-choice rows keep their row-level link as before.
function linkedBuildRowsFor(event) {
  const rows = comps.expandAllCategoryRows(event.categories, CATEGORY_ORDER);
  const seen = new Set();
  const out = [];
  const pushLinked = (row, name, emoji, buildTab, buildId) => {
    if (!buildTab || buildId == null) return;
    const key = `${buildTab}:${buildId}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...row, name, emoji, buildTab, buildId });
  };
  for (const row of rows) {
    if (Array.isArray(row.options) && row.options.length >= 2) {
      for (const opt of row.options) {
        pushLinked(row, opt.name, opt.emoji || null, opt.buildTab, opt.buildId);
      }
      continue;
    }
    pushLinked(row, row.name, row.emoji, row.buildTab, row.buildId);
  }
  return out;
}

// A single Discord select menu is capped at 25 options — an event spanning
// several parties can easily have more than 25 linked-build rows across all
// categories combined, which silently truncated the list under the old
// one-menu-for-everything approach. Splitting into one menu per category
// instead uses Discord's 5-action-rows-per-message allowance (which happens
// to match CATEGORY_ORDER's 5 categories exactly) to get up to 125 slots
// total (25 per category) rather than 25 overall.
function buildAskBuildSelectRows(eventId, linkedRows) {
  const rowsByCategory = new Map();
  for (const row of linkedRows) {
    if (!rowsByCategory.has(row.category)) rowsByCategory.set(row.category, []);
    rowsByCategory.get(row.category).push(row);
  }

  const actionRows = [];
  const truncatedCategories = [];

  for (const cat of CATEGORY_ORDER) {
    const rows = rowsByCategory.get(cat);
    if (!rows || rows.length === 0) continue;

    if (rows.length > 25) truncatedCategories.push(cat);

    const select = new StringSelectMenuBuilder()
      .setCustomId(`event_askbuild_select:${eventId}:${cat}`)
      .setPlaceholder(`Choose a ${cat} build`)
      .addOptions(
        rows.slice(0, 25).map((row) => ({
          label: row.name || 'Unnamed build',
          value: `${row.buildTab}:${row.buildId}`,
        }))
      );

    actionRows.push(new ActionRowBuilder().addComponents(select));
  }

  return { actionRows, truncatedCategories };
}

// removeUserFromEvent, getSignedUpUserIds, getMissingRolesSummary, and
// findDahaloRole all now live in events-store.js / event-render.js (see the
// requires block at the top of this file).

// Shared by both the "pick no-shows" select menu and the "no no-shows"
// button — marks the event closed, records who didn't show, updates the
// posted embed, cleans up any active reminder message, and announces the
// outcome in the event's thread.
async function finalizeEventClose(client, event, noShowIds, closedByUser) {
  event.closed = true;
  event.noShows = noShowIds;

  // Clean up any remaining reminder message in #event-reminders
  await deleteEventReminder(client, event);

  await saveEvents(events);

  if (closedByUser) {
    activityStore.log(
      logUser(closedByUser),
      'event.close',
      `Closed event "${event.title}" (${event.type})${noShowIds.length ? ` — ${noShowIds.length} no-show${noShowIds.length === 1 ? '' : 's'}` : ''}`
    );
  }

  try {
    await updateEventMessage(client, event);
  } catch (e) {
    console.error('Failed to update event message on close', e);
  }

  await postEventCloseSummary(client, event, noShowIds);
}

// Marks an event canceled without deleting it — the roster stays visible
// as a record, but the event is skipped by profiles, attendance, and
// weapon stats (see computeProfileStats/computeAttendanceLeaderboard in
// api.js). Works on open events and retroactively on closed ones.
async function finalizeEventCancel(client, event, canceledByUser) {
  event.cancelled = true;

  await deleteEventReminder(client, event);

  await saveEvents(events);

  if (canceledByUser) {
    activityStore.log(
      logUser(canceledByUser),
      'event.cancel',
      `Canceled event "${event.title}" (${event.type})`
    );
  }

  try {
    await updateEventMessage(client, event);
  } catch (e) {
    console.error('Failed to update event message on cancel', e);
  }

  await eventRender.postEventCancelSummary(client, event);
}

// updateEventMessage now lives in event-render.js (see the requires block
// at the top of this file).

// ---------- client ----------
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
  // A reply to a message that was deleted in the meantime (e.g. an organizer's
  // "add @x dps" in an event thread) is sent as a normal message instead of
  // failing with "Unknown message".
  failIfNotExists: false,
});

// Discord rate limits, logged (at most once a minute per route) so a slow
// bot can be traced: a reply stuck behind a limit shows up here.
const rateLogAt = new Map();
client.rest.on('rateLimited', (info) => {
  const key = `${info.global ? 'GLOBAL' : info.route}`;
  const now = Date.now();
  if (now - (rateLogAt.get(key) || 0) < 60000) return;
  rateLogAt.set(key, now);
  console.warn(`Discord rate limit: ${info.global ? 'GLOBAL' : `${info.method} ${info.route}`} — waiting ${Math.round((info.retryAfter || info.timeToReset || 0) / 1000)} s (limit ${info.limit}, scope ${info.scope || '?'})`);
});
client.rest.on('invalidRequestWarning', (info) => {
  console.warn(`Discord: ${info.count} invalid requests in the last 10 minutes (Discord blocks the bot for an hour at 10,000) — ${Math.round(info.remainingTime / 1000)} s left in the window`);
});

// Hands the live client to the site's REST API (see api.js's setClient) so
// site-triggered actions that need to touch Discord — currently just the
// events page's "Ping" button — can post/edit messages through the same
// bot connection, without api.js requiring index.js (which would re-run
// this whole file as a side effect — see the note in api.js).
require('./api.js').setClient(client);
// And to the killboard's Discord posts (killboard-discord.js).
require('./killboard-discord').setClient(client);
// Same idea for login (see web-auth.js's setClient) — lets fetchGuildMember
// go through discord.js's own rate-limit-aware REST manager instead of a
// blind fetch() once the bot's actually connected.
require('./web-auth.js').setClient(client);

client.once(Events.ClientReady, async (c) => {
  console.log(`Logged in as ${c.user.tag}`);

  // Open giveaways: draws any whose deadline passed (including while the
  // bot was offline) and keeps checking every 15 seconds.
  giveawayLive.start(c);

  // Application emojis (the ones uploaded via the Discord Developer Portal)
  // aren't guild-scoped, so there's no gateway event that pushes them into
  // client.application.emojis.cache the way a guild's own emoji creation
  // does — the cache just starts empty and stays empty until something
  // explicitly fetches it. Without this, /api/discord-emojis in api.js sees
  // discordClient.application truthy and ready, returns an empty mapped
  // cache, and never falls back to the REST lookup — so the comp editor's
  // picker looks empty even though the emojis genuinely exist on Discord's
  // side.
  try {
    await c.application.emojis.fetch();
    console.log(`Loaded ${c.application.emojis.cache.size} application emoji(s).`);
  } catch (err) {
    console.error('Failed to fetch application emojis on startup:', err);
  }

  // Every 30 minutes, ping the Dahalo role with whatever roles are still
  // missing on each open event. Posted to the dedicated #event-reminders
  // channel — not the event's own channel or thread — with a jump link
  // back to the event's embed message, since a role mention dropped inside
  // a thread only notifies members already in that thread once the role
  // passes ~100 members (see dahaloPingContent in event-render.js), which
  // silently breaks the ping for a guild-wide role like Dahalo. Only fires
  // if there's actually something missing (no point pinging a
  // fully-staffed event) and if #event-reminders exists in the guild.
  setInterval(async () => {
    for (const event of Object.values(events)) {
      if (event.closed || event.cancelled) continue;

      const missing = getMissingRolesSummary(event);
      if (missing.length === 0) continue;

      const guild = client.guilds.cache.get(event.guildId);
      const remindersChannel = eventRender.findEventRemindersChannel(guild);
      if (!remindersChannel) continue; // #event-reminders doesn't exist in this guild

      try {
        await eventRender.deletePreviousReminder(remindersChannel, event.lastReminderMessageId);
        const sent = await remindersChannel.send(eventRender.buildReminderMessage(event, guild, missing));
        event.lastReminderMessageId = sent.id;
        await saveEvents(events);
      } catch (e) {
        console.error('Failed to send reminder for event', event.id, e);
      }
    }
  }, 30 * 60 * 1000);

  // Every 2 hours: first auto-donate any share that's sat unclaimed for a
  // full week (see lootStore.AUTO_DONATE_AFTER_MS), then ping (in-thread)
  // whoever's still actually pending after that. Mirrors the event
  // reminder loop above — only fires for splits that have a thread and
  // still have someone unresolved.
  setInterval(async () => {
    let openSplits;
    try {
      openSplits = await lootStore.listOpen();
    } catch (e) {
      console.error('Failed to load open loot splits for reminder pass', e);
      return;
    }

    for (const split of openSplits) {
      let pending = lootStore.unclaimedParticipants(split);
      if (pending.length === 0 || !split.threadId) continue;

      let thread;
      try {
        thread = await client.channels.fetch(split.threadId);
      } catch {
        continue; // thread missing/deleted
      }
      if (!thread || !thread.isThread || !thread.isThread()) continue;

      // ----- auto-donate anyone still pending after a week -----
      const isExpired = Date.now() - split.createdAt >= lootStore.AUTO_DONATE_AFTER_MS;
      if (isExpired) {
        const autoDonated = [];
        for (const p of pending) {
          const result = await lootStore.donateShare(split, p.userId);
          if (result.ok && !result.alreadyDonated) autoDonated.push(p);
        }

        if (autoDonated.length > 0) {
          await lootRender.updateSplitMessage(client, split);
          const mentionText = autoDonated.map((p) => `<@${p.userId}>`).join(' ');
          try {
            await thread.send(
              `⌛ It's been a week — ${mentionText} didn't claim their split of **${split.lootName}**, so ${
                autoDonated.length === 1 ? 'it was' : 'they were'
              } automatically donated to the guild.`
            );
          } catch (e) {
            console.error('Failed to post auto-donate notice for split', split.id, e);
          }

          if (split.closed) {
            await lootRender.celebrateCompletedThread(client, split);
            continue; // fully resolved — no reminder needed
          }
        }

        pending = lootStore.unclaimedParticipants(split); // recompute after auto-donating
        if (pending.length === 0) continue;
      }

      // ----- normal reminder for whoever's still actually pending -----
      const mentionText = pending.map((p) => `<@${p.userId}>`).join(' ');
      try {
        await lootRender.deletePreviousReminder(thread, split.lastReminderMessageId);
        const sent = await thread.send(
          `⏰ Still waiting on your split from **${split.lootName}** (${lootRender.formatSilver(
            split.shareAmount
          )} each): ${mentionText} — use the buttons on the split message above once you've decided.`
        );
        split.lastReminderAt = Date.now();
        split.lastReminderMessageId = sent.id;
        await lootStore.persistSplit(split);
      } catch (e) {
        console.error('Failed to send loot reminder for split', split.id, e);
      }
    }
  }, 2 * 60 * 60 * 1000);
});

// True only when a message is actually addressed to the bot: an @Beau-Bot
// user mention (a reply with ping on counts, since Discord lists the
// replied-to user as mentioned), or the bot's own integration role. Plain
// message.mentions.has(client.user) also returns true for @everyone,
// @here and any role the bot happens to hold, which made every guild-wide
// announcement trigger an AI answer.
function isDirectedAtBot(message) {
  if (message.mentions.users.has(client.user.id)) return true;
  const botRole = message.guild && message.guild.members.me && message.guild.members.me.roles.botRole;
  return Boolean(botRole && message.mentions.roles.has(botRole.id));
}

client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot) return;
  if (!isDirectedAtBot(message)) return;

  // ----- manual sign-up management from inside an event's thread -----
  // If this message is in a thread created directly from an event's posted
  // message (Discord gives that thread the same ID as the message it was
  // made from), and it mentions both a player and a role name, treat it as
  // "add/remove this player from this role" instead of a normal AI question.
  // This lets an organizer reserve or clear a slot for someone who isn't
  // online to click the buttons themselves.
  if (message.channel.isThread()) {
    const event = events[message.channel.id];
    if (event) {
      const targetUser = message.mentions.users.find((u) => u.id !== client.user.id);
      const contentNoMentions = message.content.replace(/<@!?\d+>/g, '').trim();
      const roleMatch = CATEGORY_ORDER.find((cat) =>
        new RegExp(`\\b${cat}\\b`, 'i').test(contentNoMentions)
      );

      if (targetUser && roleMatch) {
        const isOrganizer = event.organizerId === message.author.id;
        const canManage = message.member?.permissions?.has(PermissionFlagsBits.ManageGuild);
        if (!isOrganizer && !canManage) {
          await message.reply('Only the organizer or a server manager can manage sign-ups here.');
          return;
        }

        if (event.closed || event.cancelled) {
          await message.reply('This event is closed, so sign-ups can no longer be changed.');
          return;
        }

        const isRemoval = /\b(remove|retire|delete|unassign|unsign|cancel|drop|leave|out)\b/i.test(
          contentNoMentions
        );
        const catData = event.categories[roleMatch];

        if (!catData) {
          await message.reply(`This event doesn't have a **${roleMatch}** role.`);
          return;
        }

        if (isRemoval) {
          let removed = false;
          let itemName = null;
          if (catData.mode === 'quota') {
            const idx = catData.signups.findIndex((s) => s.userId === targetUser.id);
            if (idx !== -1) {
              itemName = catData.signups[idx].weapon;
              catData.signups.splice(idx, 1);
              removed = true;
            }
          } else {
            const idx = catData.items.findIndex((it) => it.signups[0] === targetUser.id);
            if (idx !== -1) {
              itemName = comps.itemLabel(catData.items[idx]);
              catData.items[idx].signups = [];
              if (catData.items[idx].options) catData.items[idx].signedOptionIndex = null;
              removed = true;
            }
          }

          if (!removed) {
            await message.reply(`<@${targetUser.id}> isn't currently signed up for **${roleMatch}**.`);
            return;
          }

          await saveEvents(events);
          await updateEventMessage(client, event);
          await message.reply(
            `✅ Removed <@${targetUser.id}> from **${roleMatch}**${itemName ? ` (**${itemName}**)` : ''}.`
          );
          return;
        }

        // add / assign — show the same picker a self sign-up would get,
        // so the organizer chooses exactly which slot, instead of the bot
        // silently grabbing the first open one.
        if (catData.mode === 'quota') {
          if (catData.signups.length >= catData.capacity) {
            await message.reply(`All **${roleMatch}** slots are full.`);
            return;
          }

          if (catData.weaponOptions.length === 1) {
            removeUserFromEvent(event, targetUser.id);
            catData.signups.push({ userId: targetUser.id, weapon: catData.weaponOptions[0] });
            await saveEvents(events);
            await updateEventMessage(client, event);
            await message.reply(`✅ Added <@${targetUser.id}> to **${roleMatch}**.`);
            return;
          }

          const select = new StringSelectMenuBuilder()
            .setCustomId(`event_select_for:${roleMatch}:${event.id}:${targetUser.id}`)
            .setPlaceholder(`Choose ${targetUser.username}'s ${roleMatch} build`)
            .addOptions(catData.weaponOptions.slice(0, 25).map((weapon) => ({ label: weapon, value: weapon })));

          await message.reply({
            content: `Pick <@${targetUser.id}>'s **${roleMatch}** build:`,
            components: [new ActionRowBuilder().addComponents(select)],
          });
          return;
        }

        const items = catData.items;
        const availableIndexes = items
          .map((item, idx) => idx)
          .filter((idx) => items[idx].signups.length === 0);

        if (availableIndexes.length === 0) {
          await message.reply(`All **${roleMatch}** slots are full.`);
          return;
        }

        if (availableIndexes.length === 1) {
          const onlyIdx = availableIndexes[0];
          const onlyItem = items[onlyIdx];
          if (onlyItem.options) {
            const optSelect = new StringSelectMenuBuilder()
              .setCustomId(`event_optionselect_for:${roleMatch}:${event.id}:${onlyIdx}:${targetUser.id}`)
              .setPlaceholder(`Choose ${targetUser.username}'s ${roleMatch} weapon`)
              .addOptions(onlyItem.options.slice(0, 25).map((opt, i) => {
                const option = { label: weaponAliasStore.weaponDisplayName(opt.name), value: String(i) };
                if (opt.emoji) option.emoji = opt.emoji;
                return option;
              }));
            await message.reply({
              content: `Pick <@${targetUser.id}>'s **${roleMatch}** weapon:`,
              components: [new ActionRowBuilder().addComponents(optSelect)],
            });
            return;
          }

          removeUserFromEvent(event, targetUser.id);
          items[onlyIdx].signups.push(targetUser.id);
          await saveEvents(events);
          await updateEventMessage(client, event);
          await message.reply(
            `✅ Added <@${targetUser.id}> to **${roleMatch}** (**${weaponAliasStore.weaponDisplayName(onlyItem.name)}**).`
          );
          return;
        }

        const select = new StringSelectMenuBuilder()
          .setCustomId(`event_select_for:${roleMatch}:${event.id}:${targetUser.id}`)
          .setPlaceholder(`Choose ${targetUser.username}'s ${roleMatch} build`)
          .addOptions(
            availableIndexes.slice(0, 25).map((idx) => {
              const item = items[idx];
              const option = { label: comps.itemLabel(item), value: String(idx) };
              const emoji = item.options ? item.options[0].emoji : item.emoji;
              if (emoji) option.emoji = emoji;
              return option;
            })
          );

        await message.reply({
          content: `Pick <@${targetUser.id}>'s **${roleMatch}** build:`,
          components: [new ActionRowBuilder().addComponents(select)],
        });
        return;
      }
    }
  }

  const question = message.content.replace(/<@!?\d+>/g, '').trim();
  if (!question) {
    await message.reply("Ask me something about Albion or the guild's builds!");
    return;
  }

  if (isOnCooldown(message.author.id)) {
    await message.reply('One sec between questions 🙂');
    return;
  }
  markAsked(message.author.id);

  await message.channel.sendTyping();

  try {
    const answer = await askAI({ question, userId: message.author.id });
    await message.reply(answer.slice(0, 1900));
  } catch (err) {
    console.error('AI assistant error:', err);
    await message.reply("Sorry, couldn't reach the AI service just now — try again shortly.");
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  require('./health').noteInteraction(interaction);
  // ----- autocomplete: saved comp names -----
  if (interaction.isAutocomplete()) {
    const focused = interaction.options.getFocused(true);
    if (focused.name === 'comp') {
      let saved;
      try {
        saved = await comps.loadComps();
      } catch (err) {
        // Storage reads throw now when Redis can't be reached (see
        // storage.js) — just show no suggestions rather than an unhandled
        // rejection.
        console.error('Comp autocomplete: failed to load comps', err);
        saved = {};
      }
      const query = focused.value.toLowerCase();
      const choices = Object.entries(saved)
        .filter(([, c]) => c.label.toLowerCase().includes(query))
        .slice(0, 25)
        .map(([key, c]) => ({ name: c.label, value: key }));
      try {
        await interaction.respond(choices);
      } catch {
        /* ignore - interaction may have expired */
      }
    }
    return;
  }

  try {
    // ----- /event create | /event close -----
    if (interaction.isChatInputCommand() && interaction.commandName === 'event') {
      const sub = interaction.options.getSubcommand();

      if (sub === 'create') {
        const type = interaction.options.getString('type');
        const time = interaction.options.getString('time');
        const startsAt = eventTime.parseUtcDateTime(time);
        const title = interaction.options.getString('title') || type;
        const compKey = interaction.options.getString('comp');
        const mass = interaction.options.getString('mass');
        const sets = interaction.options.getString('sets');

        const baseMeta = {
          type,
          title,
          time: startsAt ? eventTime.formatUtcDateTime(startsAt) : time,
          startsAt,
          mass: mass || null,
          sets: sets || null,
          organizerId: interaction.user.id,
          organizerTag: interaction.member?.displayName || interaction.user.username,
          channelId: interaction.channelId,
          guildId: interaction.guildId,
          closed: false,
          createdAt: Date.now(),
        };

        // Defer before the Redis read below (comps.loadComps) — everything
        // up to here was synchronous option parsing, so this is the first
        // point that risks outliving Discord's 3-second window. Not
        // ephemeral, since the normal (successful) outcome here is the
        // public event post itself.
        await interaction.deferReply();

        const saved = (await comps.loadComps())[compKey];
        if (!saved) {
          await interaction.editReply({
            content: "I couldn't find that saved composition — it may have been deleted. Try /comp list.",
          });
          return;
        }

        const event = {
          id: null,
          ...baseMeta,
          categories: comps.cloneCategories(saved.categories),
          compLabel: saved.label,
          compKey: compKey,
        };

        await interaction.editReply({
          content: eventRender.dahaloPingContent(interaction.guild) || undefined,
          embeds: [buildEmbed(event, interaction.guild)],
          components: buildButtons(event, interaction.guild),
        });
        const message = await interaction.fetchReply();
        event.id = message.id;
        events[event.id] = event;
        await saveEvents(events);
        activityStore.log(logUser(interaction.user), 'event.create', `Created event "${event.title}" (${event.type}) from comp "${saved.label}"`);
        await interaction.editReply({ embeds: [buildEmbed(event, interaction.guild)], components: buildButtons(event, interaction.guild) });
        await eventRender.createEventThread(message, event);
        return;
      }

      if (sub === 'close') {
        // Defer immediately — the "everyone attended" path below does a
        // Redis write + Discord message posts (finalizeEventClose), and the
        // no-shows path fetches up to 25 Discord users, either of which can
        // outlive Discord's 3-second window. Every reply in this branch is
        // ephemeral, so it's safe to commit to that up front.
        await interaction.deferReply({ ephemeral: true });

        const eventId = interaction.options.getString('event_id');
        const event = events[eventId];
        if (!event) {
          await interaction.editReply({ content: 'No event found with that ID.' });
          return;
        }
        const isOrganizer = event.organizerId === interaction.user.id;
        const canManage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
        if (!isOrganizer && !canManage) {
          await interaction.editReply({
            content: 'Only the organizer or a server manager can close this event.',
          });
          return;
        }

        if (event.cancelled) {
          await interaction.editReply({ content: 'This event was canceled and can no longer be closed.' });
          return;
        }

        if (event.closed) {
          await interaction.editReply({ content: 'This event is already closed.' });
          return;
        }

        const signedUpIds = getSignedUpUserIds(event);
        const noShowButton = new ButtonBuilder()
          .setCustomId(`event_close_none:${eventId}`)
          .setLabel('No no-shows — close now')
          .setStyle(ButtonStyle.Success);

        if (signedUpIds.length === 0) {
          // nobody signed up at all — nothing to pick from, just close
          await finalizeEventClose(client, event, [], interaction.user);
          await interaction.editReply({ content: `Event \`${eventId}\` closed. Nobody had signed up.` });
          return;
        }

        const users = await Promise.all(
          signedUpIds.slice(0, 25).map(async (id) => {
            try {
              const u = await client.users.fetch(id);
              return { id, name: u.username };
            } catch {
              return { id, name: id };
            }
          })
        );

        const select = new StringSelectMenuBuilder()
          .setCustomId(`event_close_select:${eventId}`)
          .setPlaceholder('Select anyone who did not show up')
          .setMinValues(0)
          .setMaxValues(users.length)
          .addOptions(users.map((u) => ({ label: u.name, value: u.id })));

        await interaction.editReply({
          content: `Closing **${event.title}** — select any no-shows, or press the button if everyone attended.`,
          components: [new ActionRowBuilder().addComponents(select), new ActionRowBuilder().addComponents(noShowButton)],
        });
        return;
      }

      if (sub === 'cancel') {
        // Replaces the old "Cancel" button on the event post itself, which
        // was too easy to click by mistake. Same shape as /event close:
        // ephemeral, organizer/server-manager only. Works on open events
        // and retroactively on already-closed ones.
        await interaction.deferReply({ ephemeral: true });

        const eventId = interaction.options.getString('event_id');
        const event = events[eventId];
        if (!event) {
          await interaction.editReply({ content: 'No event found with that ID.' });
          return;
        }
        const isOrganizer = event.organizerId === interaction.user.id;
        const canManage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
        if (!isOrganizer && !canManage) {
          await interaction.editReply({
            content: 'Only the organizer or a server manager can cancel this event.',
          });
          return;
        }

        if (event.cancelled) {
          await interaction.editReply({ content: 'This event is already canceled.' });
          return;
        }

        await finalizeEventCancel(client, event, interaction.user);
        await interaction.editReply({
          content: `Event **${event.title}** canceled — its sign-ups won't count toward attendance, roles, or weapon stats.`,
        });
        return;
      }

      if (sub === 'refresh') {
        // Defer immediately — the comps.loadComps() read plus the Redis
        // write below can outlive Discord's 3-second window. Every reply
        // in this branch is ephemeral, so it's safe to commit to that now.
        await interaction.deferReply({ ephemeral: true });

        const eventId = interaction.options.getString('event_id');
        const event = events[eventId];
        if (!event) {
          await interaction.editReply({ content: 'No event found with that ID.' });
          return;
        }

        const isOrganizer = event.organizerId === interaction.user.id;
        const canManage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
        if (!isOrganizer && !canManage) {
          await interaction.editReply({
            content: 'Only the organizer or a server manager can refresh this event.',
          });
          return;
        }

        if (!event.compKey) {
          await interaction.editReply({
            content:
              "This event wasn't created from a saved comp (its composition was typed manually), so there's nothing to refresh it against.",
          });
          return;
        }

        const saved = (await comps.loadComps())[event.compKey];
        if (!saved) {
          await interaction.editReply({
            content:
              "I couldn't find the linked saved composition anymore — it may have been renamed or deleted. Check `/comp list`, or recreate the event from the current comp.",
          });
          return;
        }

        const { categories, dropped } = comps.refreshEventCategories(event.categories, saved.categories);
        event.categories = categories;
        event.compLabel = saved.label;
        await saveEvents(events);
        activityStore.log(logUser(interaction.user), 'event.refresh', `Refreshed event "${event.title}" from comp "${saved.label}"`);

        try {
          await updateEventMessage(client, event);
        } catch (e) {
          console.error('Failed to update event message after refresh', e);
        }

        let content = `Event \`${eventId}\` refreshed from **${saved.label}**. Existing sign-ups were kept wherever their slot still exists.`;
        if (dropped.length > 0) {
          const names = dropped
            .map((d) => `<@${d.userId}> (was **${weaponAliasStore.weaponDisplayName(d.name)}**, ${d.category})`)
            .join(', ');
          content += `\n⚠️ ${dropped.length} sign-up${
            dropped.length === 1 ? '' : 's'
          } no longer had a matching slot and ${dropped.length === 1 ? 'was' : 'were'} removed: ${names}`;
        }

        await interaction.editReply({ content });
        return;
      }

      if (sub === 'edit') {
        // Defer immediately — relinkComp (Redis) and saveEvents below can
        // outlive Discord's 3-second window. Every reply in this branch is
        // ephemeral, so it's safe to commit to that now.
        await interaction.deferReply({ ephemeral: true });

        const eventId = interaction.options.getString('event_id');
        const event = events[eventId];
        if (!event) {
          await interaction.editReply({ content: 'No event found with that ID.' });
          return;
        }

        const isOrganizer = event.organizerId === interaction.user.id;
        const canManage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
        if (!isOrganizer && !canManage) {
          await interaction.editReply({
            content: 'Only the organizer or a server manager can edit this event.',
          });
          return;
        }

        const title = interaction.options.getString('title');
        const time = interaction.options.getString('time');
        const type = interaction.options.getString('type');
        const mass = interaction.options.getString('mass');
        const sets = interaction.options.getString('sets');
        const compKey = interaction.options.getString('comp');

        const before = { title: event.title, time: event.time, type: event.type, mass: event.mass, sets: event.sets };
        const patch = { title, time, type };
        if (time !== null && time.trim()) {
          const startsAt = eventTime.parseUtcDateTime(time);
          if (startsAt) {
            patch.startsAt = startsAt;
            patch.time = eventTime.formatUtcDateTime(startsAt);
          } else {
            patch.startsAt = null;
          }
        }
        if (mass !== null) patch.mass = mass;
        if (sets !== null) patch.sets = sets;
        eventsStore.applyMetaEdits(event, patch);

        const changes = [];
        if (event.title !== before.title) changes.push('title');
        if (event.time !== before.time) changes.push('time');
        if (event.type !== before.type) changes.push('type');
        if (event.mass !== before.mass) changes.push('mass');
        if (event.sets !== before.sets) changes.push('sets');

        let dropped = [];
        if (compKey) {
          const result = await eventsStore.relinkComp(event, compKey);
          if (result.error === 'comp_not_found') {
            await interaction.editReply({
              content: "I couldn't find that saved composition — it may have been deleted. Try /comp list.",
            });
            return;
          }
          dropped = result.dropped;
          changes.push('composition');
        }

        if (changes.length === 0) {
          await interaction.editReply({ content: 'Nothing to change — pass at least one field to edit.' });
          return;
        }

        await saveEvents(events);
        activityStore.log(logUser(interaction.user), 'event.edit', `Edited event "${event.title}" (${changes.join(', ')})`);

        try {
          await updateEventMessage(client, event);
        } catch (e) {
          console.error('Failed to update event message after edit', e);
        }

        let editContent = `Event \`${eventId}\` updated: ${changes.join(', ')}.`;
        if (dropped.length > 0) {
          const names = dropped.map((d) => `<@${d.userId}> (was **${weaponAliasStore.weaponDisplayName(d.name)}**, ${d.category})`).join(', ');
          editContent += `\n⚠️ ${dropped.length} sign-up${
            dropped.length === 1 ? '' : 's'
          } no longer had a matching slot and ${dropped.length === 1 ? 'was' : 'were'} removed: ${names}`;
        }

        await interaction.editReply({ content: editContent });
        return;
      }

      if (sub === 'delete') {
        // Defer immediately — saveEvents + deleteEventMessage below can
        // outlive Discord's 3-second window. Every reply in this branch is
        // ephemeral, so it's safe to commit to that now.
        await interaction.deferReply({ ephemeral: true });

        const eventId = interaction.options.getString('event_id');
        const event = events[eventId];
        if (!event) {
          await interaction.editReply({ content: 'No event found with that ID.' });
          return;
        }

        const isOrganizer = event.organizerId === interaction.user.id;
        const canManage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
        if (!isOrganizer && !canManage) {
          await interaction.editReply({
            content: 'Only the organizer or a server manager can delete this event.',
          });
          return;
        }

        delete events[eventId];
        await saveEvents(events);
        activityStore.log(logUser(interaction.user), 'event.delete', `Deleted event "${event.title}" (${event.type})`);

        try {
          await eventRender.deleteEventMessage(client, event);
        } catch (e) {
          console.error('Failed to delete event message', e);
        }

        await interaction.editReply({ content: `Event \`${eventId}\` ("${event.title}") deleted.` });
        return;
      }
    }

    // ----- /comp create | /comp edit | /comp delete | /comp list -----
    if (interaction.isChatInputCommand() && interaction.commandName === 'comp') {
      const sub = interaction.options.getSubcommand();

      if (sub === 'create') {
        await interaction.reply({
          content: `Saved compositions are now built on the website, with a searchable weapon picker so nothing gets typed by hand: **${comps.BUILDS_LINK}/comps.html**`,
          ephemeral: true,
        });
        return;
      }

      if (sub === 'edit') {
        // Defer immediately — comps.loadComps() below is a Redis read that
        // can outlive Discord's 3-second window. Every reply in this
        // branch is ephemeral, so it's safe to commit to that now.
        await interaction.deferReply({ ephemeral: true });

        const key = interaction.options.getString('comp');
        const saved = (await comps.loadComps())[key];
        if (!saved) {
          await interaction.editReply({ content: "I couldn't find that saved composition." });
          return;
        }

        const canManage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
        if (saved.createdBy !== interaction.user.id && !canManage) {
          await interaction.editReply({
            content: 'Only the person who created this comp, or a server manager, can edit it.',
          });
          return;
        }

        await interaction.editReply({
          content: `Saved compositions are now edited on the website, with a searchable weapon picker so nothing gets typed by hand: **${comps.BUILDS_LINK}/comps.html**`,
        });
        return;
      }

      if (sub === 'delete') {
        // Same reasoning as edit above.
        await interaction.deferReply({ ephemeral: true });

        const key = interaction.options.getString('comp');
        const saved = (await comps.loadComps())[key];
        if (!saved) {
          await interaction.editReply({ content: "I couldn't find that saved composition." });
          return;
        }

        const canManage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
        if (saved.createdBy !== interaction.user.id && !canManage) {
          await interaction.editReply({
            content: 'Only the person who created this comp, or a server manager, can delete it.',
          });
          return;
        }

        await comps.deleteComp(key);
        activityStore.log(logUser(interaction.user), 'comp.delete', `Deleted composition "${saved.label}"`);
        await interaction.editReply({ content: `Deleted saved composition **${saved.label}**.` });
        return;
      }

    if (sub === 'list') {
        // Same reasoning as edit above.
        await interaction.deferReply({ ephemeral: true });

        const saved = await comps.loadComps();
        const keys = Object.keys(saved);
        if (keys.length === 0) {
          await interaction.editReply({
            content: 'No saved compositions yet — create one with `/comp create`.',
          });
          return;
        }

        const sortedKeys = keys.sort((a, b) => saved[a].label.localeCompare(saved[b].label));
        const nameLines = sortedKeys.map((key) => {
          const c = saved[key];
          const slotCount = comps.expandAllCategoryRows(c.categories, CATEGORY_ORDER).length;
          return `• **${c.label}** — ${slotCount} slot${slotCount === 1 ? '' : 's'}`;
        });

        const embed = new EmbedBuilder()
          .setColor(0xe74c3c)
          .setTitle('📋 Saved compositions')
          .setDescription(nameLines.join('\n'))
          .setFooter({ text: 'Use /comp view to see the full roster for one composition.' });

        await interaction.editReply({ embeds: [embed] });
        return;
      }

      if (sub === 'view') {
        // Same reasoning as edit above.
        await interaction.deferReply({ ephemeral: true });

        const key = interaction.options.getString('comp');
        const saved = (await comps.loadComps())[key];
        if (!saved) {
          await interaction.editReply({ content: "I couldn't find that saved composition." });
          return;
        }

        const allRows = comps.expandAllCategoryRows(saved.categories, CATEGORY_ORDER);
        const hasMultipleParties = allRows.some((row) => row.party > 0);
        const lines = [];
        let lastParty = null;
        for (const row of allRows) {
          if (hasMultipleParties && row.party !== lastParty) {
            if (lastParty !== null) lines.push('');
            lines.push(`**Party ${row.party + 1}**`);
            lastParty = row.party;
          }
          const roleEmoji = roleEmojiText(interaction.guild, row.category);
          const label = row.options
            ? row.options.map((o) => `${o.emoji || '🔹'} **${weaponAliasStore.weaponDisplayName(o.name)}**`).join('/')
            : `${row.emoji || '🔹'} **${weaponAliasStore.weaponDisplayName(row.name)}**`;
          lines.push(`${roleEmoji} - ${label}`);
        }

        let description = lines.join('\n') || '*empty*';
        if (description.length > 4096) {
          description = description.slice(0, 4000) + '\n\n*(truncated — this composition is very large)*';
        }

        const embed = new EmbedBuilder()
          .setColor(0xe74c3c)
          .setTitle(`📋 ${saved.label}`)
          .setDescription(description);

        await interaction.editReply({ embeds: [embed] });
        return;
      }
    }

    // ----- /giveaway: draw winners from an event's attendees -----
    // Officers/admins only (same role check as /loot delete). Uses the same
    // fair, secure draw as the website's Giveaways page, and every draw is
    // saved there so officers can see who entered and who won.
    if (interaction.isChatInputCommand() && interaction.commandName === 'giveaway') {
      const memberRoles = interaction.member?.roles?.cache;
      const isOfficerOrAdmin =
        memberRoles &&
        ((process.env.OFFICER_ROLE_ID && memberRoles.has(process.env.OFFICER_ROLE_ID)) ||
          (process.env.ADMIN_ROLE_ID && memberRoles.has(process.env.ADMIN_ROLE_ID)));
      if (!isOfficerOrAdmin) {
        await interaction.reply({ content: 'Only officers can run giveaways.', ephemeral: true });
        return;
      }

      const eventId = interaction.options.getString('event_id');
      const prize = interaction.options.getString('prize').trim().slice(0, 120);
      const winnersCount = Math.min(Math.max(interaction.options.getInteger('winners') || 1, 1), 20);

      const event = events[eventId];
      if (!event) {
        await interaction.reply({ content: 'No event found with that ID.', ephemeral: true });
        return;
      }

      if (!event.closed || event.cancelled) {
        await interaction.reply({
          content:
            'Close this event first with `/event close` — that\'s when no-shows get marked, and the giveaway needs to know who actually attended.',
          ephemeral: true,
        });
        return;
      }

      const signedUp = getSignedUpUserIds(event);
      const noShows = new Set(event.noShows || []);
      const attendees = signedUp.filter((id) => !noShows.has(id));

      if (attendees.length === 0) {
        await interaction.reply({
          content: "No eligible participants — everyone who signed up was marked as a no-show, or nobody signed up.",
          ephemeral: true,
        });
        return;
      }

      await interaction.deferReply();

      // Names for the saved record; anyone Discord can't resolve keeps their ID.
      // One REST lookup per attendee (cached ones are free) — the bot has no
      // GuildMembers intent, so a bulk gateway fetch isn't available.
      const names = new Map();
      await Promise.all(
        attendees.map((id) =>
          interaction.guild.members
            .fetch(id)
            .then((m) => names.set(id, m.displayName || m.user.username))
            .catch(() => {})
        )
      );
      const entrants = attendees.map((id) => ({ id, username: names.get(id) || id, ops: 1, tickets: 1 }));
      const winners = giveawayStore
        .drawWeighted(entrants, winnersCount)
        .map((w) => ({ id: w.id, username: w.username, tickets: w.tickets }));

      const drawnBy = { id: interaction.user.id, username: interaction.member?.displayName || interaction.user.username };
      let record = {
        source: 'discord',
        prize,
        winnersRequested: winnersCount,
        config: { pool: { mode: 'event', eventId }, tickets: 'equal', exclude: {} },
        scopeLabel: `Attended "${event.title}"`,
        entrants,
        totalTickets: entrants.length,
        winners,
        drawnBy,
        createdAt: Date.now(),
      };
      try {
        record = await giveawayStore.create(record);
      } catch (err) {
        console.error('Giveaway: failed to save the draw', err);
      }

      const dahaloRole = eventRender.findDahaloRole(interaction.guild);
      const message = giveawayRender.buildResultMessage(record, { pingRoleId: dahaloRole ? dahaloRole.id : null });
      if (winners.length < winnersCount) {
        message.embeds[0].addFields({
          name: 'Note',
          value: `Only ${attendees.length} attendee${attendees.length === 1 ? '' : 's'} available, so fewer winners were drawn than requested.`,
        });
      }
      const reply = await interaction.editReply(message);

      if (record.id) {
        giveawayStore
          .update(record.id, (r) => {
            r.channelId = interaction.channelId;
            r.channelName = interaction.channel?.name || null;
            r.messageId = reply?.id || null;
            r.postedAt = Date.now();
          })
          .catch((err) => console.error('Giveaway: failed to note where it was posted', err));
      }
      activityStore.log(
        logUser(interaction.user),
        'giveaway.draw',
        `Drew ${winners.length} winner${winners.length === 1 ? '' : 's'} for "${prize}" from event "${event.title}"`
      );
      return;
    }

    // ----- /loot create | list | stats | remind -----
    if (interaction.isChatInputCommand() && interaction.commandName === 'loot') {
      const sub = interaction.options.getSubcommand();

      if (sub === 'create') {
        await interaction.deferReply({ ephemeral: true });

        const lootName = interaction.options.getString('name');
        const lootLocation = interaction.options.getString('location');
        const lootValue = interaction.options.getNumber('value');
        const participantsRaw = interaction.options.getString('participants');
        const taxed = interaction.options.getBoolean('taxed'); // null (not passed) means default to true

        const ids = [...new Set([...participantsRaw.matchAll(/<@!?(\d+)>/g)].map((m) => m[1]))];
        if (ids.length === 0) {
          await interaction.editReply(
            'I couldn\'t find any @mentions in `participants` — mention everyone who should get a share, e.g. "@Alice @Bob @Carol".'
          );
          return;
        }

        const participants = [];
        for (const id of ids) {
          let member = interaction.guild.members.cache.get(id);
          if (!member) {
            try {
              member = await interaction.guild.members.fetch(id);
            } catch {
              continue; // not a member of this guild anymore — skip them
            }
          }
          if (member.user.bot) continue;
          participants.push({ userId: id, username: member.displayName || member.user.username });
        }

        if (participants.length === 0) {
          await interaction.editReply("None of those mentions resolved to guild members — nobody's eligible for a share.");
          return;
        }

        const { split, error } = lootStore.createSplit({
          lootName,
          lootLocation,
          lootValue,
          participants,
          taxed: taxed === null ? true : taxed,
          createdBy: { id: interaction.user.id, username: interaction.member?.displayName || interaction.user.username },
          guildId: interaction.guildId,
        });

        if (error === 'invalid_value') {
          await interaction.editReply('Loot value has to be a positive number.');
          return;
        }
        if (error) {
          await interaction.editReply('Something about that split was invalid — double check the details and try again.');
          return;
        }

        const postResult = await lootRender.postSplit(client, split, interaction.guildId);
        if (postResult.error === 'no_payout_channel') {
          await interaction.editReply(
            'I couldn\'t find a "payout" channel in this server — create one (any name that includes "payout") and try again.'
          );
          return;
        }

        await lootStore.saveNewSplit(split);
        activityStore.log(
          logUser(interaction.user),
          'loot.create',
          `Posted a loot split for "${split.lootName}" (${lootRender.formatSilver(split.lootValue)}, ${
            split.participants.length
          } participants)`
        );

        await interaction.editReply(
          split.taxed
            ? `Posted **${split.lootName}** in <#${split.channelId}> — ${lootRender.formatSilver(
                split.taxAmount
              )} guild tax, ${lootRender.formatSilver(split.shareAmount)} each for ${split.participants.length} participants.`
            : `Posted **${split.lootName}** in <#${split.channelId}> — untaxed, ${lootRender.formatSilver(
                split.shareAmount
              )} each for ${split.participants.length} participants.`
        );
        return;
      }

      if (sub === 'list') {
        // Defer immediately — lootStore.listOpen() below is a Redis read
        // that can outlive Discord's 3-second window. Every reply in this
        // branch is ephemeral, so it's safe to commit to that now.
        await interaction.deferReply({ ephemeral: true });

        const open = await lootStore.listOpen();
        if (open.length === 0) {
          await interaction.editReply({ content: 'No loot splits are currently waiting on anyone.' });
          return;
        }

        const embed = new EmbedBuilder()
          .setColor(0xf1c40f)
          .setTitle('💰 Open loot splits')
          .setDescription(
            open
              .slice(0, 20)
              .map((s) => {
                const unclaimed = lootStore.unclaimedParticipants(s);
                return `**${s.lootName}** — ${lootRender.formatSilver(s.lootValue)} • ${unclaimed.length}/${
                  s.participants.length
                } still pending • ID: \`${s.id}\``;
              })
              .join('\n')
          );
        await interaction.editReply({ embeds: [embed] });
        return;
      }

      if (sub === 'stats') {
        // Defer immediately — the two Redis reads below (getTotals,
        // leaderboard) can outlive Discord's 3-second window. Not
        // ephemeral, matching the original public reply.
        await interaction.deferReply();

        const totals = await lootStore.getTotals();
        const top = await lootStore.leaderboard(10);

        const embed = new EmbedBuilder()
          .setColor(0xf1c40f)
          .setTitle('💰 Loot stats — all time')
          .addFields(
            { name: 'Total loot value', value: lootRender.formatSilver(totals.totalLootValue), inline: true },
            { name: 'Total guild tax', value: lootRender.formatSilver(totals.totalGuildTax), inline: true },
            { name: 'Total paid to members', value: lootRender.formatSilver(totals.totalMemberShare), inline: true },
            { name: 'Splits recorded', value: String(totals.splitCount), inline: true }
          );

        if (top.length > 0) {
          embed.addFields({
            name: 'Top earners',
            value: top.map((m, i) => `${i + 1}. <@${m.userId}> — ${lootRender.formatSilver(m.totalReceived)}`).join('\n'),
          });
        }

        await interaction.editReply({ embeds: [embed] });
        return;
      }

      if (sub === 'remind') {
        // Defer immediately — lootStore.findSplit() below is a Redis read
        // that can outlive Discord's 3-second window. Every reply in this
        // branch is ephemeral, so it's safe to commit to that now.
        await interaction.deferReply({ ephemeral: true });

        const splitId = interaction.options.getString('split_id');
        const split = await lootStore.findSplit(splitId);
        if (!split) {
          await interaction.editReply({ content: 'No loot split found with that ID.' });
          return;
        }

        const isCreator = split.createdBy && split.createdBy.id === interaction.user.id;
        const canManage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
        if (!isCreator && !canManage) {
          await interaction.editReply({
            content: 'Only the person who posted this split (or a server manager) can trigger a manual reminder.',
          });
          return;
        }

        const unclaimed = lootStore.unclaimedParticipants(split);
        if (unclaimed.length === 0) {
          await interaction.editReply({ content: 'Everyone has already claimed their split.' });
          return;
        }
        if (!split.threadId) {
          await interaction.editReply({ content: "This split doesn't have a thread to post the reminder in." });
          return;
        }

        try {
          const thread = await client.channels.fetch(split.threadId);
          const mentionText = unclaimed.map((p) => `<@${p.userId}>`).join(' ');
          await lootRender.deletePreviousReminder(thread, split.lastReminderMessageId);
          const sent = await thread.send(
            `⏰ Still waiting on your split from **${split.lootName}** (${lootRender.formatSilver(
              split.shareAmount
            )} each): ${mentionText}`
          );
          split.lastReminderAt = Date.now();
          split.lastReminderMessageId = sent.id;
          await lootStore.persistSplit(split);
          await interaction.editReply({ content: 'Reminder sent.' });
        } catch (e) {
          console.error('Manual loot reminder failed', e);
          await interaction.editReply({ content: 'Failed to send the reminder — try again shortly.' });
        }
        return;
      }

      if (sub === 'mark-claimed') {
        // Defer immediately — lootStore.findSplit() below is a Redis read
        // that can outlive Discord's 3-second window. Every reply in this
        // branch is ephemeral, so it's safe to commit to that now.
        await interaction.deferReply({ ephemeral: true });

        const splitId = interaction.options.getString('split_id');
        const targetUser = interaction.options.getUser('member');
        const split = await lootStore.findSplit(splitId);
        if (!split) {
          await interaction.editReply({ content: 'No loot split found with that ID.' });
          return;
        }

        const isCreator = split.createdBy && split.createdBy.id === interaction.user.id;
        const canManage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
        if (!isCreator && !canManage) {
          await interaction.editReply({
            content: 'Only the person who posted this split (or a server manager) can mark someone as claimed.',
          });
          return;
        }

        const result = lootStore.markClaimed(split, targetUser.id);
        if (result.error === 'not_participant') {
          await interaction.editReply({ content: `<@${targetUser.id}> isn't a participant on this split.` });
          return;
        }
        if (result.error === 'already_donated') {
          await interaction.editReply({ content: `<@${targetUser.id}> already donated this share to the guild — can't also mark it claimed.` });
          return;
        }
        if (result.alreadyClaimed) {
          await interaction.editReply({ content: `<@${targetUser.id}> was already marked as claimed.` });
          return;
        }

        await lootStore.persistSplit(split);
        await lootRender.updateSplitMessage(client, split);
        if (result.allResolved) await lootRender.celebrateCompletedThread(client, split);

        activityStore.log(
          logUser(interaction.user),
          'loot.mark_claimed',
          `Marked ${targetUser.username} as having claimed their split of "${split.lootName}"`
        );

        await interaction.editReply({
          content: `Marked <@${targetUser.id}> as having taken their split of **${split.lootName}**.`,
        });
        return;
      }

      if (sub === 'delete') {
        // Defer immediately — lootStore.findSplit() below is a Redis read
        // that can outlive Discord's 3-second window. Every reply in this
        // branch is ephemeral, so it's safe to commit to that now.
        await interaction.deferReply({ ephemeral: true });

        const splitId = interaction.options.getString('split_id');
        const split = await lootStore.findSplit(splitId);
        if (!split) {
          await interaction.editReply({ content: 'No loot split found with that ID.' });
          return;
        }

        // Stricter than remind/mark-claimed on purpose — no "or the person
        // who created it" exception. This wipes the split out of the
        // all-time totals too, so it's officer/admin (the site's actual
        // Discord roles, not just anyone with Manage Server) only.
        const memberRoles = interaction.member?.roles?.cache;
        const isOfficerOrAdmin =
          memberRoles &&
          ((process.env.OFFICER_ROLE_ID && memberRoles.has(process.env.OFFICER_ROLE_ID)) ||
            (process.env.ADMIN_ROLE_ID && memberRoles.has(process.env.ADMIN_ROLE_ID)));
        if (!isOfficerOrAdmin) {
          await interaction.editReply({ content: 'Only officers/admins can delete a loot split.' });
          return;
        }

        const result = await lootStore.deleteSplit(splitId);
        if (result.error === 'not_found') {
          await interaction.editReply({ content: 'No loot split found with that ID.' });
          return;
        }

        if (split.channelId && split.messageId) {
          try {
            const channel = await client.channels.fetch(split.channelId);
            const message = await channel.messages.fetch(split.messageId);
            await message.delete();
          } catch (e) {
            console.error('Failed to delete loot split message', e);
          }
        }

        activityStore.log(
          logUser(interaction.user),
          'loot.delete',
          `Deleted the loot split for "${split.lootName}" (${lootRender.formatSilver(split.lootValue)})`
        );

        await interaction.editReply({ content: `Deleted the split for **${split.lootName}** — it's out of the all-time totals too.` });
        return;
      }
    }

    // ----- open giveaway buttons: "Enter giveaway" / "Leave giveaway" -----
    if (interaction.isButton() && (interaction.customId.startsWith('giveaway_enter:') || interaction.customId.startsWith('giveaway_leave:'))) {
      await giveawayLive.handleButton(interaction);
      return;
    }

    // ----- loot split buttons: "I took my split" / "Donate my share" -----
    if (interaction.isButton() && interaction.customId.startsWith('loot_claim:')) {
      // Defer immediately — every path below needs a Redis fetch first
      // (findSplit), so a bare .reply() here can outlive Discord's 3-second
      // window and throw "Unknown interaction". Ephemeral matches every
      // downstream reply in this handler, so it's safe to fix up front.
      await interaction.deferReply({ ephemeral: true });

      const splitId = interaction.customId.split(':')[1];
      const split = await lootStore.findSplit(splitId);
      if (!split) {
        await interaction.editReply({ content: 'This loot split no longer exists.' });
        return;
      }

      const result = lootStore.markClaimed(split, interaction.user.id);
      if (result.error === 'not_participant') {
        await interaction.editReply({ content: "You're not a participant on this loot split." });
        return;
      }
      if (result.error === 'already_donated') {
        await interaction.editReply({ content: 'You already donated this share to the guild.' });
        return;
      }
      if (result.alreadyClaimed) {
        await interaction.editReply({ content: "Already marked — you've taken your split." });
        return;
      }

      await lootStore.persistSplit(split);
      await lootRender.updateSplitMessage(client, split);
      if (result.allResolved) await lootRender.celebrateCompletedThread(client, split);

      await interaction.editReply({ content: `✅ Marked — you took your split of **${split.lootName}**.` });
      return;
    }

    if (interaction.isButton() && interaction.customId.startsWith('loot_donate:')) {
      // Same reasoning as loot_claim above.
      await interaction.deferReply({ ephemeral: true });

      const splitId = interaction.customId.split(':')[1];
      const split = await lootStore.findSplit(splitId);
      if (!split) {
        await interaction.editReply({ content: 'This loot split no longer exists.' });
        return;
      }

      const result = await lootStore.donateShare(split, interaction.user.id);
      if (result.error === 'not_participant') {
        await interaction.editReply({ content: "You're not a participant on this loot split." });
        return;
      }
      if (result.error === 'already_claimed') {
        await interaction.editReply({ content: 'You already claimed this share yourself.' });
        return;
      }
      if (result.alreadyDonated) {
        await interaction.editReply({ content: "Already marked — you've donated this share to the guild." });
        return;
      }

      await lootRender.updateSplitMessage(client, split);
      if (result.allResolved) await lootRender.celebrateCompletedThread(client, split);

      await interaction.editReply({
        content: `🎁 Thank you — your split of **${split.lootName}** was donated to the guild.`,
      });
      return;
    }

    // ----- role button clicked -----
    if (interaction.isButton() && interaction.customId.startsWith('event_role:')) {
      const [, category, eventId] = interaction.customId.split(':');
      const event = events[eventId];
      if (!event || event.closed || event.cancelled) {
        await interaction.reply({ content: 'This event is no longer open.', ephemeral: true });
        return;
      }

      const catData = event.categories[category];

      if (catData.mode === 'quota') {
        if (catData.signups.length >= catData.capacity) {
          await interaction.reply({ content: `All ${category} slots are full.`, ephemeral: true });
          return;
        }

        if (catData.weaponOptions.length === 1) {
          // Defer before the Redis write below — everything up to here was
          // synchronous, so only this branch (and the matching one further
          // down) actually risks outliving Discord's 3-second window.
          await interaction.deferUpdate();
          removeUserFromEvent(event, interaction.user.id);
          catData.signups.push({ userId: interaction.user.id, weapon: catData.weaponOptions[0] });
          await saveEvents(events);
          await interaction.editReply({ embeds: [buildEmbed(event, interaction.guild)], components: buildButtons(event, interaction.guild) });
          return;
        }

        const select = new StringSelectMenuBuilder()
          .setCustomId(`event_select:${category}:${eventId}`)
          .setPlaceholder(`Choose your ${category} build`)
          .addOptions(catData.weaponOptions.slice(0, 25).map((weapon) => ({ label: weapon, value: weapon })));

        await interaction.reply({
          content: `Pick your ${category} build:`,
          components: [new ActionRowBuilder().addComponents(select)],
          ephemeral: true,
        });
        return;
      }

      // items mode - each item is exactly one slot; duplicate weapon names
      // are just separate items (separate rows), never merged
      const items = catData.items;
      // Use the same party-aware numbering as the posted embed, filtered
      // down to this category, so the numbers a user picks from match what
      // they see in the roster exactly.
      const rows = comps.expandAllCategoryRows(event.categories, CATEGORY_ORDER).filter((r) => r.category === category);
      const availableIndexes = items
        .map((item, idx) => idx)
        .filter((idx) => items[idx].signups.length === 0);

      if (availableIndexes.length === 0) {
        await interaction.reply({ content: `All ${category} slots are full.`, ephemeral: true });
        return;
      }

      if (availableIndexes.length === 1) {
        const onlyIdx = availableIndexes[0];
        const onlyItem = items[onlyIdx];
        // Multi-choice line — still need to know which weapon before we
        // can sign them up, even with only one open slot.
        if (onlyItem.options) {
          const optSelect = new StringSelectMenuBuilder()
            .setCustomId(`event_optionselect:${category}:${eventId}:${onlyIdx}`)
            .setPlaceholder(`Choose your ${category} weapon`)
            .addOptions(onlyItem.options.slice(0, 25).map((opt, i) => {
              const option = { label: weaponAliasStore.weaponDisplayName(opt.name), value: String(i) };
              if (opt.emoji) option.emoji = opt.emoji;
              return option;
            }));
          await interaction.reply({
            content: `Pick your ${category} weapon:`,
            components: [new ActionRowBuilder().addComponents(optSelect)],
            ephemeral: true,
          });
          return;
        }

        removeUserFromEvent(event, interaction.user.id);
        items[onlyIdx].signups.push(interaction.user.id);
        await interaction.deferUpdate();
        await saveEvents(events);
        await interaction.editReply({ embeds: [buildEmbed(event, interaction.guild)], components: buildButtons(event, interaction.guild) });
        return;
      }

      const select = new StringSelectMenuBuilder()
        .setCustomId(`event_select:${category}:${eventId}`)
        .setPlaceholder(`Choose your ${category} build`)
        .addOptions(
          availableIndexes.slice(0, 25).map((idx) => {
            const item = items[idx];
            const option = { label: comps.itemLabel(item), value: String(idx) };
            const emoji = item.options ? item.options[0].emoji : item.emoji;
            if (emoji) option.emoji = emoji;
            return option;
          })
        );

      await interaction.reply({
        content: `Pick your ${category} build:`,
        components: [new ActionRowBuilder().addComponents(select)],
        ephemeral: true,
      });
      return;
    }

    // ----- select menu: specific build chosen -----
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('event_select:')) {
      // Defer immediately — the sign-up path below does a Redis write
      // (saveEvents) and re-renders the event embed before responding,
      // which can outlive Discord's 3-second window and throw "Unknown
      // interaction". deferUpdate (not deferReply) since every branch here
      // edits this same ephemeral prompt rather than sending a new one.
      await interaction.deferUpdate();

      const [, category, eventId] = interaction.customId.split(':');
      const event = events[eventId];
      if (!event || event.closed || event.cancelled) {
        await interaction.editReply({ content: 'This event is no longer open.', components: [] });
        return;
      }

      const chosenValue = interaction.values[0];
      const catData = event.categories[category];

      if (catData.mode === 'quota') {
        if (catData.signups.length >= catData.capacity) {
          await interaction.editReply({ content: 'That role just filled up, try another.', components: [] });
          return;
        }
        removeUserFromEvent(event, interaction.user.id);
        catData.signups.push({ userId: interaction.user.id, weapon: chosenValue });
        await saveEvents(events);

        try {
          await updateEventMessage(client, event);
        } catch (e) {
          console.error('Failed to update event message after select', e);
        }

        await interaction.editReply({ content: `Signed up as **${chosenValue}** (${category}).`, components: [] });
        return;
      }

      const item = catData.items[Number(chosenValue)];
      if (!item || item.signups.length >= 1) {
        await interaction.editReply({ content: 'That slot just filled up, try another.', components: [] });
        return;
      }

      // Multi-choice line — one more select to say which weapon, instead
      // of finishing the sign-up right here.
      if (item.options) {
        const optSelect = new StringSelectMenuBuilder()
          .setCustomId(`event_optionselect:${category}:${eventId}:${Number(chosenValue)}`)
          .setPlaceholder(`Choose your ${category} weapon`)
          .addOptions(item.options.slice(0, 25).map((opt, i) => {
            const option = { label: weaponAliasStore.weaponDisplayName(opt.name), value: String(i) };
            if (opt.emoji) option.emoji = opt.emoji;
            return option;
          }));
        await interaction.editReply({
          content: `Pick your ${category} weapon:`,
          components: [new ActionRowBuilder().addComponents(optSelect)],
        });
        return;
      }

      removeUserFromEvent(event, interaction.user.id);
      item.signups.push(interaction.user.id);
      await saveEvents(events);

      try {
        await updateEventMessage(client, event);
      } catch (e) {
        console.error('Failed to update event message after select', e);
      }

      await interaction.editReply({ content: `Signed up as **${weaponAliasStore.weaponDisplayName(item.name)}** (${category}).`, components: [] });
      return;
    }

    // ----- select menu: weapon chosen for a multi-choice line (self sign-up) -----
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('event_optionselect:')) {
      // Same reasoning as event_select above.
      await interaction.deferUpdate();

      const [, category, eventId, itemIndexStr] = interaction.customId.split(':');
      const event = events[eventId];
      if (!event || event.closed || event.cancelled) {
        await interaction.editReply({ content: 'This event is no longer open.', components: [] });
        return;
      }

      const catData = event.categories[category];
      const item = catData && catData.items[Number(itemIndexStr)];
      if (!item || item.signups.length >= 1) {
        await interaction.editReply({ content: 'That slot just filled up, try another.', components: [] });
        return;
      }

      const optionIndex = Number(interaction.values[0]);
      const option = item.options && item.options[optionIndex];
      if (!option) {
        await interaction.editReply({ content: 'Invalid choice.', components: [] });
        return;
      }

      removeUserFromEvent(event, interaction.user.id);
      item.signups.push(interaction.user.id);
      item.signedOptionIndex = optionIndex;
      await saveEvents(events);

      try {
        await updateEventMessage(client, event);
      } catch (e) {
        console.error('Failed to update event message after option select', e);
      }

      await interaction.editReply({ content: `Signed up as **${weaponAliasStore.weaponDisplayName(option.name)}** (${category}).`, components: [] });
      return;
    }

    // ----- select menu: organizer picking a slot on behalf of someone else -----
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('event_select_for:')) {
      // Same reasoning as event_select above.
      await interaction.deferUpdate();

      const [, category, eventId, targetUserId] = interaction.customId.split(':');
      const event = events[eventId];
      if (!event || event.closed || event.cancelled) {
        await interaction.editReply({ content: 'This event is no longer open.', components: [] });
        return;
      }

      const isOrganizer = event.organizerId === interaction.user.id;
      const canManage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
      if (!isOrganizer && !canManage) {
        await interaction.editReply({
          content: 'Only the organizer or a server manager can finish this assignment.',
          components: [],
        });
        return;
      }

      const chosenValue = interaction.values[0];
      const catData = event.categories[category];

      if (catData.mode === 'quota') {
        if (catData.signups.length >= catData.capacity) {
          await interaction.editReply({ content: 'That role just filled up, try another.', components: [] });
          return;
        }
        removeUserFromEvent(event, targetUserId);
        catData.signups.push({ userId: targetUserId, weapon: chosenValue });
        await saveEvents(events);

        try {
          await updateEventMessage(client, event);
        } catch (e) {
          console.error('Failed to update event message after select', e);
        }

        await interaction.editReply({
          content: `✅ Added <@${targetUserId}> as **${chosenValue}** (${category}).`,
          components: [],
        });
        return;
      }

      const item = catData.items[Number(chosenValue)];
      if (!item || item.signups.length >= 1) {
        await interaction.editReply({ content: 'That slot just filled up, try another.', components: [] });
        return;
      }

      // Multi-choice line — one more select to say which weapon
      // <@targetUserId> is taking.
      if (item.options) {
        const optSelect = new StringSelectMenuBuilder()
          .setCustomId(`event_optionselect_for:${category}:${eventId}:${Number(chosenValue)}:${targetUserId}`)
          .setPlaceholder(`Choose ${targetUserId}'s ${category} weapon`)
          .addOptions(item.options.slice(0, 25).map((opt, i) => {
            const option = { label: weaponAliasStore.weaponDisplayName(opt.name), value: String(i) };
            if (opt.emoji) option.emoji = opt.emoji;
            return option;
          }));
        await interaction.editReply({
          content: `Pick <@${targetUserId}>'s **${category}** weapon:`,
          components: [new ActionRowBuilder().addComponents(optSelect)],
        });
        return;
      }

      removeUserFromEvent(event, targetUserId);
      item.signups.push(targetUserId);
      await saveEvents(events);

      try {
        await updateEventMessage(client, event);
      } catch (e) {
        console.error('Failed to update event message after select', e);
      }

      await interaction.editReply({
        content: `✅ Added <@${targetUserId}> as **${weaponAliasStore.weaponDisplayName(item.name)}** (${category}).`,
        components: [],
      });
      return;
    }

    // ----- select menu: weapon chosen for a multi-choice line (assigning someone else) -----
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('event_optionselect_for:')) {
      // Same reasoning as event_select above.
      await interaction.deferUpdate();

      const [, category, eventId, itemIndexStr, targetUserId] = interaction.customId.split(':');
      const event = events[eventId];
      if (!event || event.closed || event.cancelled) {
        await interaction.editReply({ content: 'This event is no longer open.', components: [] });
        return;
      }

      const isOrganizer = event.organizerId === interaction.user.id;
      const canManage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
      if (!isOrganizer && !canManage) {
        await interaction.editReply({
          content: 'Only the organizer or a server manager can finish this assignment.',
          components: [],
        });
        return;
      }

      const catData = event.categories[category];
      const item = catData && catData.items[Number(itemIndexStr)];
      if (!item || item.signups.length >= 1) {
        await interaction.editReply({ content: 'That slot just filled up, try another.', components: [] });
        return;
      }

      const optionIndex = Number(interaction.values[0]);
      const option = item.options && item.options[optionIndex];
      if (!option) {
        await interaction.editReply({ content: 'Invalid choice.', components: [] });
        return;
      }

      removeUserFromEvent(event, targetUserId);
      item.signups.push(targetUserId);
      item.signedOptionIndex = optionIndex;
      await saveEvents(events);

      try {
        await updateEventMessage(client, event);
      } catch (e) {
        console.error('Failed to update event message after option select', e);
      }

      await interaction.editReply({
        content: `✅ Added <@${targetUserId}> as **${weaponAliasStore.weaponDisplayName(option.name)}** (${category}).`,
        components: [],
      });
      return;
    }

    // ----- close flow: no-shows picked from the multi-select -----
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('event_close_select:')) {
      // Defer immediately — finalizeEventClose below does a Redis write,
      // re-renders the embed, and posts a close summary, any of which can
      // outlive Discord's 3-second window and throw "Unknown interaction".
      await interaction.deferUpdate();

      const [, eventId] = interaction.customId.split(':');
      const event = events[eventId];
      if (!event) {
        await interaction.editReply({ content: 'This event no longer exists.', components: [] });
        return;
      }
      const isOrganizer = event.organizerId === interaction.user.id;
      const canManage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
      if (!isOrganizer && !canManage) {
        await interaction.editReply({ content: 'Only the organizer or a server manager can close this event.', components: [] });
        return;
      }
      if (event.cancelled) {
        await interaction.editReply({ content: 'This event was canceled and can no longer be closed.', components: [] });
        return;
      }
      if (event.closed) {
        await interaction.editReply({ content: 'This event is already closed.', components: [] });
        return;
      }

      const noShowIds = interaction.values;
      await finalizeEventClose(client, event, noShowIds, interaction.user);
      await interaction.editReply({
        content: `Event closed. No-shows: ${noShowIds.length > 0 ? noShowIds.map((id) => `<@${id}>`).join(', ') : '*none*'}`,
        components: [],
      });
      return;
    }

    // ----- close flow: "no no-shows" button -----
    if (interaction.isButton() && interaction.customId.startsWith('event_close_none:')) {
      // Same reasoning as event_close_select above.
      await interaction.deferUpdate();

      const [, eventId] = interaction.customId.split(':');
      const event = events[eventId];
      if (!event) {
        await interaction.editReply({ content: 'This event no longer exists.', components: [] });
        return;
      }
      const isOrganizer = event.organizerId === interaction.user.id;
      const canManage = interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
      if (!isOrganizer && !canManage) {
        await interaction.editReply({ content: 'Only the organizer or a server manager can close this event.', components: [] });
        return;
      }
      if (event.cancelled) {
        await interaction.editReply({ content: 'This event was canceled and can no longer be closed.', components: [] });
        return;
      }
      if (event.closed) {
        await interaction.editReply({ content: 'This event is already closed.', components: [] });
        return;
      }

      await finalizeEventClose(client, event, [], interaction.user);
      await interaction.editReply({ content: 'Event closed. No-shows: *none*', components: [] });
      return;
    }

    // ----- leave button -----
    if (interaction.isButton() && interaction.customId.startsWith('event_leave:')) {
      const [, eventId] = interaction.customId.split(':');
      const event = events[eventId];
      if (!event) {
        await interaction.reply({ content: 'Event not found.', ephemeral: true });
        return;
      }
      // A closed event's roster is its attendance record (profiles, the
      // attendance leaderboard and loot all read it), so leaving after the
      // fact would quietly rewrite history — same rule sign-ups follow.
      if (event.closed || event.cancelled) {
        await interaction.reply({ content: 'This event is closed, so sign-ups can no longer be changed.', ephemeral: true });
        return;
      }
      // Defer before the Redis write below — the lookup above is
      // synchronous so it's already safe, but saveEvents is not.
      await interaction.deferUpdate();
      removeUserFromEvent(event, interaction.user.id);
      await saveEvents(events);
      await interaction.editReply({ embeds: [buildEmbed(event, interaction.guild)], components: buildButtons(event, interaction.guild) });
      return;
    }

    // ----- "Ask a build" button: reply (ephemeral) with the build card for
    // whichever role(s) on this event have a build linked -----
    if (interaction.isButton() && interaction.customId.startsWith('event_askbuild:')) {
      const [, eventId] = interaction.customId.split(':');
      const event = events[eventId];
      if (!event) {
        await interaction.reply({ content: 'Event not found.', ephemeral: true });
        return;
      }

      const linkedRows = linkedBuildRowsFor(event);

      if (linkedRows.length === 0) {
        await interaction.reply({ content: 'No builds are linked to this event.', ephemeral: true });
        return;
      }

      if (linkedRows.length === 1) {
        const row = linkedRows[0];
        // Loading the build + compositing its icon grid can take longer
        // than Discord's 3-second interaction window, so acknowledge first
        // and fill in the real content once it's ready.
        await interaction.deferReply({ ephemeral: true });

        const allBuilds = await buildsStore.loadAllBuilds();
        const build = (allBuilds[row.buildTab] || [])[row.buildId];
        if (!build) {
          await interaction.editReply({ content: 'That build could not be found — it may have been removed from the war ledger.' });
          return;
        }
        const payload = await buildAskBuildEmbed(build, `${row.buildTab}:${row.buildId}`);
        await interaction.editReply(payload);
        return;
      }

      const { actionRows, truncatedCategories } = buildAskBuildSelectRows(eventId, linkedRows);

      let content = 'Which build would you like to see?';
      if (truncatedCategories.length > 0) {
        content += `\n\n⚠️ Discord caps each dropdown at 25 options — showing only the first 25 for: ${truncatedCategories.join(', ')}.`;
      }

      await interaction.reply({
        content,
        components: actionRows,
        ephemeral: true,
      });
      return;
    }

    // ----- follow-up select for "Ask a build" when more than one role has a
    // linked build -----
    if (interaction.isStringSelectMenu() && interaction.customId.startsWith('event_askbuild_select:')) {
      // Same reasoning as above — defer immediately, since loading the
      // build + compositing its icon grid can exceed Discord's 3-second
      // window. deferUpdate (not deferReply) because this edits the
      // existing ephemeral message in place rather than sending a new one.
      await interaction.deferUpdate();

      const [buildTab, buildIdRaw] = interaction.values[0].split(':');
      const buildId = Number(buildIdRaw);

      const allBuilds = await buildsStore.loadAllBuilds();
      const build = (allBuilds[buildTab] || [])[buildId];
      if (!build) {
        await interaction.editReply({ content: 'That build could not be found — it may have been removed from the war ledger.', embeds: [], components: [] });
        return;
      }

      const payload = await buildAskBuildEmbed(build, `${buildTab}:${buildId}`);
      await interaction.editReply({ content: null, components: [], ...payload });
      return;
    }
  } catch (err) {
    console.error('Interaction error:', err);
    if (interaction.isRepliable()) {
      try {
        // If we'd already deferred/replied before hitting this error, a
        // bare .reply() here throws "InteractionAlreadyReplied" and the
        // catch below swallows that too — so the user gets no feedback at
        // all instead of the intended error message.
        if (interaction.deferred || interaction.replied) {
          await interaction.editReply({ content: 'Something went wrong, please try again.', embeds: [], components: [] });
        } else {
          await interaction.reply({ content: 'Something went wrong, please try again.', ephemeral: true });
        }
      } catch {
        /* ignore */
      }
    }
  }
});

client.on(Events.Error, (err) => {
  console.error('Discord client error:', err);
});

process.on('unhandledRejection', (err) => {
  console.error('Unhandled rejection:', err);
});

(async () => {
  // Don't let the bot log in (and start accepting sign-ups) until the real
  // event list has loaded. loadEvents() throws if Redis can't be reached —
  // starting on an empty list instead would make the first save overwrite
  // every stored event. Keep retrying with a growing delay (capped at 1 min)
  // until storage answers.
  for (let attempt = 1; ; attempt++) {
    try {
      events = await loadEvents();
      await require('./build-ping').init({ client, renderBuild: buildAskBuildEmbed });
      break;
    } catch (err) {
      const delayMs = Math.min(60 * 1000, 2000 * attempt);
      console.error(`Startup: couldn't load events from storage (attempt ${attempt}), retrying in ${delayMs / 1000}s`, err);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  // Keep trying to connect: when Discord has this server's (shared Render)
  // IP blocked, login fails with a 429 and used to leave the bot offline
  // until the next restart. Waits what Discord asks (Retry-After), else
  // 1 min, growing to 10 min; never gives up on a temporary failure.
  for (let attempt = 1; ; attempt++) {
    try {
      await client.login(process.env.DISCORD_TOKEN);
      if (attempt > 1) console.log(`Logged in to Discord on attempt ${attempt}`);
      break;
    } catch (err) {
      // A wrong token won't fix itself — stop instead of hammering Discord.
      if (err && (err.code === 'TokenInvalid' || err.status === 401)) {
        console.error('Failed to log in to Discord: the bot token was rejected —', err.message);
        break;
      }
      const retryAfterMs = err && err.rawError && Number(err.rawError.retry_after) > 0
        ? Number(err.rawError.retry_after) * 1000 : 0;
      const delayMs = Math.min(60 * 60 * 1000, Math.max(retryAfterMs + 5000, Math.min(10 * 60 * 1000, 60 * 1000 * attempt)));
      console.error(`Failed to log in to Discord (attempt ${attempt}): ${err && err.message} — retrying in ${Math.round(delayMs / 1000)} s`);
      try { await client.destroy(); } catch { /* not connected anyway */ }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
})();
