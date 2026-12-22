// giveaway-render.js
// The Discord message for a giveaway result — shared by the officer
// Giveaways page and the /giveaway command so both post the same thing.
// Winners are pinged in the message text (embeds don't ping), and
// allowedMentions limits pings to exactly those winners.

const { EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle } = require('discord.js');

const SITE_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');

const GIVEAWAY_COLOR = 0xf1c40f;

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

// Every giveaway pings @Dahalo once, on the message that first announces
// it (pass the role id as `pingRoleId`): the start of an open giveaway, or
// the result of an instant draw. Follow-ups (the automatic winner reply,
// rerolls, entry-count edits) only ping the winners.
function pingPrefix(pingRoleId) {
  return pingRoleId ? `📢 <@&${pingRoleId}> ` : '';
}

function buildResultMessage(record, { pingRoleId = null } = {}) {
  const winners = record.winners || [];
  // People kept out by officers still count here, like on an open
  // giveaway, so the public numbers don't give them away.
  const keptOut = record.keptOut || [];
  const shownPeople = ((record.entrants || []).length || record.entrantCount || 0) + keptOut.length;
  const shownTickets = (record.totalTickets || 0) + keptOut.reduce((sum, e) => sum + (e.tickets || 0), 0);
  const mentions = winners.map((w) => `<@${w.id}>`);
  const embed = new EmbedBuilder()
    .setColor(GIVEAWAY_COLOR)
    .setTitle('🎉 Giveaway')
    .addFields(
      { name: 'Prize', value: String(record.prize).slice(0, 1024) },
      { name: winners.length === 1 ? 'Winner' : 'Winners', value: mentions.join('\n') || '—' },
      { name: 'Who could enter', value: String(record.scopeLabel || '—').slice(0, 1024) },
      {
        name: 'Entries',
        value: `${shownPeople} ${shownPeople === 1 ? 'person' : 'people'} · ${plural(shownTickets, 'ticket')}`,
        inline: true,
      }
    )
    .setFooter({ text: `Drawn by ${record.drawnBy ? record.drawnBy.username : 'an officer'}` })
    .setTimestamp(new Date(record.createdAt || Date.now()));
  const text = `${pingPrefix(pingRoleId)}${mentions.length ? `Congratulations ${mentions.join(', ')}!` : ''}`.trim();
  return {
    content: text || undefined,
    embeds: [embed],
    allowedMentions: { users: winners.map((w) => w.id), roles: pingRoleId ? [pingRoleId] : [], parse: [] },
  };
}

function buildRerollMessage(record, reroll) {
  const reason = reroll.reason ? ` Reason: ${reroll.reason}` : '';
  return {
    content:
      `🔁 Giveaway reroll for **${String(record.prize).slice(0, 200)}**: <@${reroll.newId}> replaces ${reroll.replacedUsername || 'the previous winner'}.${reason}`.slice(0, 2000),
    allowedMentions: { users: [reroll.newId], parse: [] },
  };
}

// What can't enter, in plain words, for the open giveaway's embed.
function exclusionsLine(exclude = {}) {
  const parts = [];
  if (exclude.officers) parts.push('officers and the GM');
  if (exclude.recentWinners) parts.push('anyone who won in the last 30 days');
  if (exclude.inactive) parts.push('inactive members');
  if (!parts.length) return null;
  const text = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// The message for an open giveaway ("signup" pool): an Enter button while
// it's open; after the deadline the button is disabled and the embed shows
// the result (or that it was cancelled).
function buildOpenMessage(record, { pingRoleId = null } = {}) {
  const status = record.status || 'drawn';
  const ends = Math.floor((record.endsAt || Date.now()) / 1000);
  const entries = (record.entries || []).length;
  const embed = new EmbedBuilder().setColor(GIVEAWAY_COLOR).setTitle(`🎉 Giveaway: ${String(record.prize).slice(0, 200)}`);

  if (status === 'open' || status === 'drawing') {
    embed.setDescription(
      `Press **Enter giveaway** below${SITE_URL ? ' or on the site' : ''} for a chance to win.\n` +
      (status === 'drawing' ? 'Entries are closed — drawing the winners now.' : `Ends <t:${ends}:F> (<t:${ends}:R>).`)
    );
  } else if (status === 'cancelled') {
    embed.setDescription('This giveaway was cancelled. Nobody won.');
  } else {
    const winners = record.winners || [];
    embed.setDescription(
      winners.length
        ? `Ended <t:${ends}:F>. ${winners.length === 1 ? 'Winner' : 'Winners'}: ${winners.map((w) => `<@${w.id}>`).join(', ')}`
        : `Ended <t:${ends}:F>. Nobody eligible entered, so there's no winner.`
    );
  }
  embed.addFields(
    { name: (record.winnersRequested || 1) === 1 ? 'Winner' : 'Winners', value: String(record.winnersRequested || 1), inline: true },
    { name: 'Entries', value: String(entries), inline: true }
  );
  const excluded = exclusionsLine(record.config && record.config.exclude);
  if (excluded) embed.addFields({ name: "Can't enter", value: excluded });
  embed.setFooter({ text: `Started by ${record.drawnBy ? record.drawnBy.username : 'an officer'}` });

  const open = status === 'open';
  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`giveaway_enter:${record.id}`)
      .setStyle(open ? ButtonStyle.Success : ButtonStyle.Secondary)
      .setLabel(open ? 'Enter giveaway' : status === 'cancelled' ? 'Cancelled' : 'Giveaway ended')
      .setEmoji('🎉')
      .setDisabled(!open)
  );
  if (SITE_URL) {
    row.addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Open on the site').setURL(`${SITE_URL}/giveaways.html`));
  }
  const message = { embeds: [embed], components: [row], allowedMentions: { parse: [], roles: pingRoleId ? [pingRoleId] : [] } };
  // Only the first post carries the ping; later edits leave the text as is.
  if (pingRoleId) message.content = `${pingPrefix(pingRoleId)}New giveaway: **${String(record.prize).slice(0, 200)}**`;
  return message;
}

// The #event-reminders ping for an open giveaway — same shape as the event
// reminders (role ping, one line about it, a jump link to where the
// button is). `pingedBy` adds a line for a reminder sent from the site.
function buildReminderMessage(record, { pingRoleId = null, guildId, pingedBy = null } = {}) {
  const ends = Math.floor(record.endsAt / 1000);
  const entries = (record.entries || []).length;
  const link = record.channelId && record.messageId && guildId
    ? `https://discord.com/channels/${guildId}/${record.channelId}/${record.messageId}`
    : (SITE_URL ? `${SITE_URL}/giveaways.html` : '');
  const lines = [
    pingRoleId ? `<@&${pingRoleId}> 🎉` : '🎉',
    '',
    `Giveaway reminder: **${String(record.prize).slice(0, 200)}** — winners drawn <t:${ends}:R> (<t:${ends}:f>)`,
    '',
    `${entries} ${entries === 1 ? 'entry' : 'entries'} so far.${link ? ` GO ENTER HERE ---> ${link}` : ''}`,
  ];
  if (pingedBy) lines.push('', `(pinged from the site by ${pingedBy})`);
  return { content: lines.join('\n').slice(0, 2000), allowedMentions: { parse: [], roles: pingRoleId ? [pingRoleId] : [] } };
}

module.exports = { buildResultMessage, buildRerollMessage, buildOpenMessage, buildReminderMessage, exclusionsLine };
