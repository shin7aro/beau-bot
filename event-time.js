// event-time.js
// Shared UTC start-time helpers. Events created with a real start instant
// store it as `startsAt` (epoch milliseconds). The old free-text `time`
// field is kept for events posted before this existed, and as the label
// shown in places that cannot render Discord timestamps.
//
// Discord renders <t:unix:f> / <t:unix:R> in each viewer's own timezone, so
// a single embed can show every member their local time plus a live
// relative countdown.

'use strict';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const UTC_INPUT_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;

function pad2(n) {
  return String(n).padStart(2, '0');
}

// Parses the value of a <input type="datetime-local"> as UTC (the browser
// gives us "YYYY-MM-DDTHH:mm", without a timezone). Returns epoch ms, or
// null for an empty/invalid date such as 31 February.
function parseUtcDateTime(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(UTC_INPUT_RE);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] || 0);

  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const d = new Date(ms);
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day ||
    d.getUTCHours() !== hour ||
    d.getUTCMinutes() !== minute ||
    d.getUTCSeconds() !== second
  ) {
    return null;
  }
  return ms;
}

// Formats the value a <input type="datetime-local"> needs, in UTC.
function toUtcInputValue(ms) {
  const d = new Date(ms);
  return (
    `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
  );
}

// Explicit UTC label, e.g. "07 Dec 2026, 21:00 UTC". Used next to the
// localized Discord timestamp and in the stored fallback `time` text.
function formatUtcDateTime(ms) {
  const d = new Date(ms);
  return `${pad2(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`;
}

function discordTimestamp(ms, style) {
  return `<t:${Math.floor(ms / 1000)}:${style}>`;
}

function startMs(event) {
  const ms = Number(event && event.startsAt);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

// Multi-line embed value. Each member's Discord client replaces the <t:>
// tags with their own local date/time and a live relative countdown, while
// the UTC line stays identical for everyone.
function forDiscordEmbed(event) {
  const ms = startMs(event);
  if (!ms) return (event && event.time) || '';
  return `${discordTimestamp(ms, 'f')} (${discordTimestamp(ms, 'R')})\n${formatUtcDateTime(ms)}`;
}

// One-line version for regular message content (e.g. reminders).
function forDiscordInline(event) {
  const ms = startMs(event);
  if (!ms) return (event && event.time) || '';
  return `${discordTimestamp(ms, 'f')} (${discordTimestamp(ms, 'R')}) · ${formatUtcDateTime(ms)}`;
}

module.exports = {
  parseUtcDateTime,
  toUtcInputValue,
  formatUtcDateTime,
  forDiscordEmbed,
  forDiscordInline,
};
