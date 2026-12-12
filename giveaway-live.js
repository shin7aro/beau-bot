// giveaway-live.js
// ──────────────────────────────────────────────────────────────────────
// Open giveaways — the "everyone who presses Enter" kind.
//
// - Entering: the "Enter giveaway" button on the Discord message
//   (handleButton) or the site (/api/giveaways/:id/enter in api.js). Both
//   go through giveawayStore.enter with eligibilityReason as the check,
//   so the same rules apply everywhere.
// - The Discord message's entry count is kept current with a debounced
//   edit (scheduleRefresh), so a burst of entries is one edit, not many.
// - Drawing: start() runs a check every 15 seconds and draws any open
//   giveaway whose deadline has passed (closeAndDraw). claimForDraw marks
//   it "drawing" under a lock first, so a giveaway is only ever drawn
//   once even if a check and an officer's "End now" land together. If the
//   bot was offline at the deadline, the draw happens as soon as it's
//   back.
// ──────────────────────────────────────────────────────────────────────

const giveawayStore = require('./giveaway-store');
const giveawayRender = require('./giveaway-render');
const rosterStore = require('./roster-store');
const activityStore = require('./activity-store');

const OFFICER_TIERS = new Set(['gm', 'right_hand', 'officer']);
const RECENT_WINNER_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const CHECK_EVERY_MS = 15 * 1000;
const REFRESH_DEBOUNCE_MS = 3000;

let client = null;
let checkTimer = null;
let checking = false;
const refreshTimers = new Map();

function isReady() {
  return Boolean(client && client.isReady && client.isReady());
}

function hasDahaloRole(member) {
  return Boolean(member && member.roles && member.roles.cache.some((r) => (r.name || '').toLowerCase() === 'dahalo'));
}

// Why this person can't enter this giveaway, or null if they can. Same
// "leave out" rules the officer picked when starting it.
async function eligibilityReason(record, userId) {
  const exclude = (record.config && record.config.exclude) || {};
  const positions = await rosterStore.loadPositions();
  const entry = rosterStore.getEntry(positions, userId);
  if (exclude.officers && OFFICER_TIERS.has(entry.tier)) return "Officers and the GM can't enter this giveaway.";
  if (exclude.inactive && entry.inactive) return "Members marked inactive on the roster can't enter this giveaway.";
  if (exclude.recentWinners) {
    const recent = await giveawayStore.recentWinnerIds(Date.now() - RECENT_WINNER_DAYS * DAY_MS, record.id);
    if (recent.has(userId)) return "You won a giveaway in the last 30 days, so you can't enter this one.";
  }
  return null;
}

async function fetchMessage(record) {
  if (!isReady() || !record.channelId || !record.messageId) return null;
  const channel = await client.channels.fetch(record.channelId).catch(() => null);
  if (!channel || !channel.messages) return null;
  return channel.messages.fetch(record.messageId).catch(() => null);
}

async function refreshMessage(id) {
  const record = await giveawayStore.get(id);
  if (!record) return;
  const message = await fetchMessage(record);
  if (message) await message.edit(giveawayRender.buildOpenMessage(record));
}

function scheduleRefresh(id) {
  clearTimeout(refreshTimers.get(id));
  refreshTimers.set(
    id,
    setTimeout(() => {
      refreshTimers.delete(id);
      refreshMessage(id).catch((err) => console.error('Giveaway: failed to update the Discord message', err));
    }, REFRESH_DEBOUNCE_MS)
  );
}

const BOT_USER = () => ({ id: client && client.user ? client.user.id : 'bot', username: 'Beau-Bot (automatic draw)', role: 'bot' });

// Closes an open giveaway and draws its winners from the entries that are
// still eligible (rules re-checked now, plus still holding the Dahalo
// role). `force` draws before the deadline ("End now"). Returns the
// finished record, or null if it wasn't open/due.
async function closeAndDraw(id, { force = false, by = null } = {}) {
  const claimed = await giveawayStore.claimForDraw(id, { force });
  if (!claimed) return null;
  scheduleRefresh(id); // shows "drawing now" if the draw takes a moment

  const exclude = (claimed.config && claimed.config.exclude) || {};
  const positions = await rosterStore.loadPositions();
  const recent = exclude.recentWinners
    ? await giveawayStore.recentWinnerIds(Date.now() - RECENT_WINNER_DAYS * DAY_MS, claimed.id)
    : new Set();
  const guild = isReady() ? client.guilds.cache.get(process.env.GUILD_ID) : null;

  const left = { notInGuild: 0, officers: 0, inactive: 0, recentWinners: 0 };
  const eligible = [];
  for (const entry of claimed.entries || []) {
    const pos = rosterStore.getEntry(positions, entry.id);
    if (exclude.officers && OFFICER_TIERS.has(pos.tier)) { left.officers += 1; continue; }
    if (exclude.inactive && pos.inactive) { left.inactive += 1; continue; }
    if (recent.has(entry.id)) { left.recentWinners += 1; continue; }
    let username = entry.username;
    if (guild) {
      const member = await guild.members.fetch(entry.id).catch(() => null);
      if (!hasDahaloRole(member)) { left.notInGuild += 1; continue; }
      username = member.displayName || username;
    }
    eligible.push({ id: entry.id, username, tier: pos.tier, ops: 0, tickets: 1 });
  }

  const winners = giveawayStore
    .drawWeighted(eligible, claimed.winnersRequested || 1)
    .map((w) => ({ id: w.id, username: w.username, tickets: w.tickets }));

  const done = await giveawayStore.update(id, (r) => {
    r.status = 'drawn';
    r.drawnAt = Date.now();
    r.entrants = eligible;
    r.totalTickets = eligible.length;
    r.left = left;
    r.winners = winners;
    if (force) { r.endedEarlyBy = by; r.endsAt = Math.min(r.endsAt, Date.now()); }
  });
  const record = done ? done.record : null;
  if (!record) return null;

  activityStore.log(
    by ? { ...by, role: 'officer' } : BOT_USER(),
    'giveaway.draw',
    `Drew ${winners.length} winner${winners.length === 1 ? '' : 's'} for "${record.prize}" (${(record.entries || []).length} entered, ${eligible.length} eligible)`
  );

  // Close the original message and announce the result under it.
  try {
    const message = await fetchMessage(record);
    if (message) {
      await message.edit(giveawayRender.buildOpenMessage(record));
      if (winners.length) {
        await message.reply(giveawayRender.buildResultMessage(record));
      } else {
        await message.reply({ content: `The **${String(record.prize).slice(0, 200)}** giveaway has ended — nobody eligible entered, so there's no winner.`, allowedMentions: { parse: [] } });
      }
    }
  } catch (err) {
    console.error('Giveaway: failed to announce the result in Discord', err);
  }
  return record;
}

async function cancel(id, by) {
  const out = await giveawayStore.update(id, (r) => {
    if (giveawayStore.statusOf(r) !== 'open') return false;
    r.status = 'cancelled';
    r.cancelledAt = Date.now();
    r.cancelledBy = by;
    return true;
  });
  if (!out) return { error: 'not_found' };
  if (!out.result) return { error: 'not_open' };
  activityStore.log({ ...by, role: 'officer' }, 'giveaway.cancel', `Cancelled the "${out.record.prize}" giveaway`);
  refreshMessage(id).catch((err) => console.error('Giveaway: failed to update the Discord message', err));
  return { record: out.record };
}

async function checkDue() {
  if (checking || !isReady()) return;
  checking = true;
  try {
    for (const record of await giveawayStore.listDue()) {
      try {
        await closeAndDraw(record.id);
      } catch (err) {
        console.error(`Giveaway: automatic draw failed for ${record.id}`, err);
      }
    }
  } catch (err) {
    console.error('Giveaway: checking for due giveaways failed', err);
  } finally {
    checking = false;
  }
}

function start(discordClient) {
  client = discordClient;
  if (checkTimer) clearInterval(checkTimer);
  checkTimer = setInterval(checkDue, CHECK_EVERY_MS);
  checkDue();
}

// ── Discord buttons: giveaway_enter:<id> on the giveaway message, and
// giveaway_leave:<id> on the private "you're in" reply ──
function leaveRow(id) {
  const { ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId(`giveaway_leave:${id}`).setStyle(ButtonStyle.Secondary).setLabel('Leave giveaway')
  );
}

async function handleButton(interaction) {
  const [action, id] = interaction.customId.split(':');
  if (action === 'giveaway_enter') {
    await interaction.deferReply({ ephemeral: true });
    if (!hasDahaloRole(interaction.member)) {
      await interaction.editReply({ content: 'Only members with the Dahalo role can enter giveaways.' });
      return;
    }
    const user = { id: interaction.user.id, username: interaction.member.displayName || interaction.user.username };
    const out = await giveawayStore.enter(id, user, (record) => eligibilityReason(record, user.id));
    if (out.error === 'not_found') { await interaction.editReply({ content: 'This giveaway no longer exists.' }); return; }
    if (out.error === 'closed') { await interaction.editReply({ content: 'This giveaway has ended, so it no longer takes entries.' }); return; }
    if (out.error === 'not_eligible') { await interaction.editReply({ content: out.reason }); return; }
    const ends = Math.floor(out.record.endsAt / 1000);
    await interaction.editReply({
      content: out.already
        ? `You're already in this giveaway. Winners are drawn <t:${ends}:R>.`
        : `You're in! Winners are drawn <t:${ends}:R>.`,
      components: [leaveRow(id)],
    });
    if (!out.already) scheduleRefresh(id);
    return;
  }
  if (action === 'giveaway_leave') {
    await interaction.deferUpdate();
    const out = await giveawayStore.leave(id, interaction.user.id);
    if (out.error === 'not_found') { await interaction.editReply({ content: 'This giveaway no longer exists.', components: [] }); return; }
    if (out.error === 'closed') { await interaction.editReply({ content: 'This giveaway has ended, so entries can no longer change.', components: [] }); return; }
    await interaction.editReply({ content: "You've left the giveaway. Press Enter giveaway on the message to join again.", components: [] });
    if (out.removed) scheduleRefresh(id);
  }
}

module.exports = {
  start,
  eligibilityReason,
  scheduleRefresh,
  closeAndDraw,
  cancel,
  handleButton,
  hasDahaloRole,
};
