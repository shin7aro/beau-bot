/* ---------- EVENT START TIMES ----------
   Events created with a real instant store `startsAt` (epoch ms, UTC).
   These helpers turn it into the viewer's local time, an explicit UTC
   label, and a live relative countdown ("in 2 hours 32 minutes").
   Loaded before events.js on the events page. */
(function () {
  'use strict';

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const UTC_INPUT_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  // <input type="datetime-local"> value, interpreted as UTC.
  function parseUtcInput(value) {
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

  function toUtcInputValue(ms) {
    const d = new Date(Number(ms));
    if (!Number.isFinite(d.getTime())) return '';
    return (
      `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}` +
      `T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
    );
  }

  function formatLocalDateTime(ms) {
    const date = new Date(Number(ms));
    if (!Number.isFinite(date.getTime())) return '';
    try {
      return new Intl.DateTimeFormat(undefined, {
        weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit', hour12: false, timeZoneName: 'short',
      }).format(date);
    } catch {
      return date.toLocaleString();
    }
  }

  function formatUtcDateTime(ms) {
    const d = new Date(Number(ms));
    if (!Number.isFinite(d.getTime())) return '';
    return (
      `${pad2(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ` +
      `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())} UTC`
    );
  }

  function relativeText(ms, now) {
    const target = Number(ms);
    if (!Number.isFinite(target)) return '';
    const current = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const future = target >= current;
    let minutes = Math.round(Math.abs(target - current) / 60000);

    if (minutes < 1) return future ? 'in less than a minute' : 'just now';

    const days = Math.floor(minutes / 1440);
    minutes -= days * 1440;
    const hours = Math.floor(minutes / 60);
    minutes -= hours * 60;

    const parts = [];
    if (days) parts.push(`${days} day${days === 1 ? '' : 's'}`);
    if (hours) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
    if (minutes) parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`);
    if (parts.length > 2) parts.length = 2; // keep it short: "2 days 3 hours"

    const text = parts.join(' ');
    return future ? `in ${text}` : `${text} ago`;
  }

  // Two lines: local date/time, then relative countdown + explicit UTC.
  // Falls back to the original free-text time for legacy events.
  function html(event) {
    const ms = Number(event && event.startsAt);
    if (!Number.isFinite(ms) || ms <= 0) return escapeHtml(event && event.time);
    return (
      `<span class="event-time-main">${escapeHtml(formatLocalDateTime(ms))}</span>` +
      `<span class="event-time-meta">` +
        `<span class="event-time-relative" data-event-start="${ms}">${escapeHtml(relativeText(ms))}</span>` +
        `<span class="event-time-sep"> · </span>` +
        `<span class="event-time-utc">${escapeHtml(formatUtcDateTime(ms))}</span>` +
      `</span>`
    );
  }

  function updateRelativeLabels(root) {
    (root || document).querySelectorAll('[data-event-start]').forEach(el => {
      const ms = Number(el.getAttribute('data-event-start'));
      if (Number.isFinite(ms)) el.textContent = relativeText(ms);
    });
  }

  window.EventTime = {
    parseUtcInput,
    toUtcInputValue,
    formatLocalDateTime,
    formatUtcDateTime,
    relativeText,
    html,
    updateRelativeLabels,
  };
})();
