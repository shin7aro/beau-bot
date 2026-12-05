/* ─────────────────────────────────────────
   SHARED UI — themed pop-ups used on every page.

   - showToast(message): the site-wide toast (#toast, already
     styled by base.css and the theme files).
   - confirmDialog(options): a themed replacement for the native
     window.confirm(). Reuses the shared .modal-overlay/.modal-card
     markup so theme-gilded.css ("new") and theme-xmas.css ("xmas")
     style it exactly like the other modals. Returns a Promise that
     resolves to true (confirmed) or false (cancelled / dismissed).

   confirmDialog accepts either a plain string (used as the message)
   or an object: { title, message, confirmLabel, cancelLabel, danger }.
   `danger` defaults to true; pass false for non-destructive prompts.
───────────────────────────────────────── */
(function () {
  'use strict';

  var TOAST_MS = 3000;

  function ensureToast() {
    var el = document.getElementById('toast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'toast';
      document.body.appendChild(el);
    }
    return el;
  }

  function showToast(message) {
    var toast = ensureToast();
    toast.textContent = message == null ? '' : String(message);
    toast.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(function () { toast.classList.remove('show'); }, TOAST_MS);
  }

  function confirmDialog(options) {
    var opts = typeof options === 'string' ? { message: options } : (options || {});

    // Never stack dialogs (e.g. a double-click on a Delete button).
    if (document.querySelector('.ui-confirm-overlay')) return Promise.resolve(false);

    return new Promise(function (resolve) {
      var previousFocus = document.activeElement;
      var overlay = document.createElement('div');
      overlay.className = 'modal-overlay ui-confirm-overlay';
      overlay.innerHTML =
        '<div class="modal-card ui-confirm-card" role="dialog" aria-modal="true" ' +
          'aria-labelledby="ui-confirm-title" aria-describedby="ui-confirm-message">' +
          '<h2 id="ui-confirm-title"></h2>' +
          '<p class="modal-hint" id="ui-confirm-message"></p>' +
          '<div class="modal-actions">' +
            '<button type="button" class="btn" data-ui-confirm="cancel"></button>' +
            '<button type="button" class="btn btn-danger" data-ui-confirm="ok"></button>' +
          '</div>' +
        '</div>';

      var titleEl = overlay.querySelector('#ui-confirm-title');
      var msgEl = overlay.querySelector('#ui-confirm-message');
      var cancelBtn = overlay.querySelector('[data-ui-confirm="cancel"]');
      var okBtn = overlay.querySelector('[data-ui-confirm="ok"]');

      titleEl.textContent = opts.title || 'Are you sure?';
      msgEl.textContent = opts.message || '';
      if (!opts.message) msgEl.style.display = 'none';
      cancelBtn.textContent = opts.cancelLabel || 'Cancel';
      okBtn.textContent = opts.confirmLabel || 'Confirm';
      if (opts.danger === false) okBtn.classList.remove('btn-danger');

      var done = false;
      function finish(result) {
        if (done) return;
        done = true;
        document.removeEventListener('keydown', onKeydown, true);
        overlay.remove();
        if (previousFocus && typeof previousFocus.focus === 'function') previousFocus.focus();
        resolve(result);
      }
      function onKeydown(e) {
        if (e.key === 'Escape') { e.preventDefault(); finish(false); return; }
        if (e.key === 'Tab') {
          // Keep focus inside the two dialog buttons.
          var first = cancelBtn;
          var last = okBtn;
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
      }

      cancelBtn.addEventListener('click', function () { finish(false); });
      okBtn.addEventListener('click', function () { finish(true); });
      overlay.addEventListener('mousedown', function (e) { if (e.target === overlay) finish(false); });
      document.addEventListener('keydown', onKeydown, true);

      document.body.appendChild(overlay);
      // Default to the safe choice so a stray Enter can't delete anything.
      cancelBtn.focus();
    });
  }

  window.showToast = showToast;
  window.confirmDialog = confirmDialog;
})();
