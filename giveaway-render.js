// giveaway-render.js
// The Discord message for a giveaway result — shared by the officer
// Giveaways page and the /giveaway command so both post the same thing.
// Winners are pinged in the message text (embeds don't ping), and
// allowedMentions limits pings to exactly those winners.

const { EmbedBuilder } = require('discord.js');

const GIVEAWAY_COLOR = 0xf1c40f;

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function buildResultMessage(record) {
  const winners = record.winners || [];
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
        value: `${plural((record.entrants || []).length || record.entrantCount || 0, 'person')} · ${plural(record.totalTickets || 0, 'ticket')}`,
        inline: true,
      }
    )
    .setFooter({ text: `Drawn by ${record.drawnBy ? record.drawnBy.username : 'an officer'}` })
    .setTimestamp(new Date(record.createdAt || Date.now()));
  return {
    content: mentions.length ? `Congratulations ${mentions.join(', ')}!` : undefined,
    embeds: [embed],
    allowedMentions: { users: winners.map((w) => w.id), parse: [] },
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

module.exports = { buildResultMessage, buildRerollMessage };
