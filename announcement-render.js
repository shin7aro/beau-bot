// announcement-render.js
// Builds the Discord message for a site-made announcement: an embed (text +
// optional GIF) with the pings in the message content above it.
//
// Deliberately NO footer / author / timestamp-with-name on the embed — nothing
// in the posted message says who made the announcement (see
// announcements-store.js).

const { EmbedBuilder } = require('discord.js');

const EMBED_COLOR = 0xcf9d3f;
const MAX_DESCRIPTION = 4096; // Discord's embed description limit

// "@everyone"/"@here" can't be written as an id like users/roles, so they
// have their own literal text.
function pingContent(pings) {
  return (pings || [])
    .map((p) => {
      if (p.type === 'user') return `<@${p.id}>`;
      if (p.type === 'role') return `<@&${p.id}>`;
      if (p.type === 'everyone') return '@everyone';
      if (p.type === 'here') return '@here';
      return '';
    })
    .filter(Boolean)
    .join(' ');
}

// Only the exact pings picked on the form are allowed to notify anyone —
// anything else that ends up in the text (e.g. a typed <@id>) stays inert.
function allowedMentionsFor(pings) {
  const list = pings || [];
  return {
    parse: list.some((p) => p.type === 'everyone' || p.type === 'here') ? ['everyone'] : [],
    users: list.filter((p) => p.type === 'user').map((p) => p.id),
    roles: list.filter((p) => p.type === 'role').map((p) => p.id),
  };
}

// Body text, then the GIF caption (italic) on its own paragraph. Exported
// separately so api.js can reject a too-long announcement before posting.
function buildDescription(record) {
  const parts = [];
  if (record.text) parts.push(record.text);
  if (record.gifUrl && record.gifCaption) parts.push(`*${record.gifCaption}*`);
  return parts.join('\n\n');
}

function buildAnnouncementMessage(record) {
  const embed = new EmbedBuilder().setColor(EMBED_COLOR);
  const description = buildDescription(record);
  if (description) embed.setDescription(description);
  if (record.gifUrl) embed.setImage(record.gifUrl);

  const content = pingContent(record.pings);
  return {
    content: content || undefined,
    embeds: [embed],
    allowedMentions: allowedMentionsFor(record.pings),
  };
}

module.exports = { buildAnnouncementMessage, buildDescription, pingContent, MAX_DESCRIPTION };
