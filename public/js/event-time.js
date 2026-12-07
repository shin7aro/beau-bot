/* ---------- EVENT START TIMES ----------
   Events created with a real instant store `startsAt` (epoch ms, UTC).
   These helpers turn it into the viewer's local time, an explicit UTC
   label, and a live relative countdown ("in 2 hours 32 minutes").
   Loaded before events.js on the events page. */
(function () {
  'use strict';

  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const DATE_INPUT_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
  const TIME_INPUT_RE = /^(\d{1,2}):(\d{2})$/;

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    }[c]));
  }

  // Date + 24-hour time entered in the organizer's own timezone.
  function parseLocalInput(dateValue, timeValue) {
    if (typeof dateValue !== 'string' || typeof timeValue !== 'string') return null;
    const dateMatch = dateValue.trim().match(DATE_INPUT_RE);
    const timeMatch = timeValue.trim().match(TIME_INPUT_RE);
    if (!dateMatch || !timeMatch) return null;

    const year = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const day = Number(dateMatch[3]);
    const hour = Number(timeMatch[1]);
    const minute = Number(timeMatch[2]);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return null;

    const d = new Date(year, month - 1, day, hour, minute, 0, 0);
    if (
      d.getFullYear() !== year ||
      d.getMonth() !== month - 1 ||
      d.getDate() !== day ||
      d.getHours() !== hour ||
      d.getMinutes() !== minute
    ) {
      return null;
    }
    return d.getTime();
  }

  function toLocalInputValues(ms) {
    const d = new Date(Number(ms));
    if (!Number.isFinite(d.getTime())) return { date: '', time: '' };
    return {
      date: `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`,
      time: `${pad2(d.getHours())}:${pad2(d.getMinutes())}`,
    };
  }

  function formatLocalDateTime(ms) {
    const date = new Date(Number(ms));
    if (!Number.isFinite(date.getTime())) return '';
    try {
      return new Intl.DateTimeFormat(undefined, {
        weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short',
      }).format(date);
    } catch {
      return date.toLocaleString(undefined, { hourCycle: 'h23' });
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
    parseLocalInput,
    toLocalInputValues,
    formatLocalDateTime,
    formatUtcDateTime,
    relativeText,
    html,
    updateRelativeLabels,
  };
})();
