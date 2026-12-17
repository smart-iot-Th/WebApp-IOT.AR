/**
 * Smart Power IoT — Unified Native UI Kit (v8.0)
 * Zero-dependency accessible toast, confirm, prompt & XSS escape toolkit
 * Shared across index.html, js/app.js, js/notification.js, js/pwa.js, and admin.html
 */

(function (window) {
  'use strict';

  function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  let toastTimer = null;

  function toast(msg, type = 'info', opts = {}) {
    const duration = Number(opts.duration) > 0 ? Number(opts.duration) : (opts.actionText ? 6000 : 2800);
    let el = document.getElementById('appUiToastBanner');
    if (!el) {
      el = document.createElement('div');
      el.id = 'appUiToastBanner';
      el.className = 'appui-toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }

    el.className = `appui-toast appui-toast-${type || 'info'}`;
    el.innerHTML = '';

    const textSpan = document.createElement('span');
    textSpan.className = 'appui-toast-text';
    textSpan.textContent = String(msg || '');
    el.appendChild(textSpan);

    if (opts.actionText && typeof opts.onAction === 'function') {
      const actionBtn = document.createElement('button');
      actionBtn.type = 'button';
      actionBtn.className = 'appui-toast-action';
      actionBtn.textContent = String(opts.actionText);
      actionBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        hideToast();
        opts.onAction();
      });
      el.appendChild(actionBtn);
      el.style.pointerEvents = 'auto';
    } else {
      el.style.pointerEvents = 'none';
    }

    // Fallback inline styles in case CSS hasn't loaded yet
    if (!el.dataset.styled) {
      el.dataset.styled = '1';
    }

    requestAnimationFrame(() => {
      el.classList.add('show');
    });

    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, duration);
    return el;
  }

  function hideToast() {
    const el = document.getElementById('appUiToastBanner');
    if (el) el.classList.remove('show');
  }

  function createDialog({
    title = 'ยืนยัน',
    message = '',
    confirmText = 'ยืนยัน',
    cancelText = 'ยกเลิก',
    danger = false,
    showInput = false,
    defaultValue = '',
    placeholder = '',
    inputType = 'text'
  }) {
    return new Promise((resolve) => {
      const existing = document.getElementById('appUiDialogBackdrop');
      if (existing) existing.remove();

      const backdrop = document.createElement('div');
      backdrop.id = 'appUiDialogBackdrop';
      backdrop.className = 'appui-backdrop';
      backdrop.setAttribute('role', 'alertdialog');
      backdrop.setAttribute('aria-modal', 'true');
      backdrop.setAttribute('aria-labelledby', 'appUiDialogTitle');

      const dialog = document.createElement('div');
      dialog.className = 'appui-dialog';

      const titleEl = document.createElement('h3');
      titleEl.id = 'appUiDialogTitle';
      titleEl.className = 'appui-dialog-title';
      titleEl.textContent = String(title || 'ยืนยัน');
      dialog.appendChild(titleEl);

      if (message) {
        const msgEl = document.createElement('p');
        msgEl.className = 'appui-dialog-msg';
        msgEl.textContent = String(message);
        dialog.appendChild(msgEl);
      }

      let inputEl = null;
      if (showInput) {
        inputEl = document.createElement('input');
        inputEl.type = inputType || 'text';
        inputEl.className = 'modal-input appui-dialog-input';
        inputEl.value = defaultValue !== undefined && defaultValue !== null ? String(defaultValue) : '';
        inputEl.placeholder = String(placeholder || '');
        dialog.appendChild(inputEl);
      }

      const actions = document.createElement('div');
      actions.className = 'appui-actions';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'appui-btn appui-btn-cancel';
      cancelBtn.textContent = String(cancelText || 'ยกเลิก');

      const confirmBtn = document.createElement('button');
      confirmBtn.type = 'button';
      confirmBtn.className = `appui-btn ${danger ? 'appui-btn-danger' : 'appui-btn-primary'}`;
      confirmBtn.textContent = String(confirmText || 'ยืนยัน');

      actions.appendChild(cancelBtn);
      actions.appendChild(confirmBtn);
      dialog.appendChild(actions);
      backdrop.appendChild(dialog);
      document.body.appendChild(backdrop);

      let settled = false;
      const cleanup = (val) => {
        if (settled) return;
        settled = true;
        document.removeEventListener('keydown', onKeyDown);
        backdrop.classList.remove('open');
        setTimeout(() => backdrop.remove(), 160);
        resolve(val);
      };

      const onKeyDown = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          cleanup(showInput ? null : false);
        } else if (e.key === 'Enter' && (!showInput || document.activeElement === inputEl)) {
          e.preventDefault();
          cleanup(showInput ? (inputEl ? inputEl.value : '') : true);
        }
      };

      cancelBtn.addEventListener('click', () => cleanup(showInput ? null : false));
      confirmBtn.addEventListener('click', () => cleanup(showInput ? (inputEl ? inputEl.value : '') : true));
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) cleanup(showInput ? null : false);
      });
      document.addEventListener('keydown', onKeyDown);

      requestAnimationFrame(() => {
        backdrop.classList.add('open');
        if (inputEl) {
          inputEl.focus();
          try { inputEl.select(); } catch (_) {}
        } else {
          confirmBtn.focus();
        }
      });
    });
  }

  function confirm(opts = {}) {
    if (typeof opts === 'string') {
      return createDialog({ title: 'ยืนยันการทำรายการ', message: opts, showInput: false });
    }
    return createDialog({
      title: opts.title || 'ยืนยันการทำรายการ',
      message: opts.message || '',
      confirmText: opts.confirmText || 'ยืนยัน',
      cancelText: opts.cancelText || 'ยกเลิก',
      danger: Boolean(opts.danger),
      showInput: false
    });
  }

  function prompt(opts = {}) {
    if (typeof opts === 'string') {
      return createDialog({ title: opts, showInput: true, confirmText: 'บันทึก' });
    }
    return createDialog({
      title: opts.title || 'กรอกข้อมูล',
      message: opts.message || '',
      defaultValue: opts.defaultValue !== undefined ? opts.defaultValue : '',
      placeholder: opts.placeholder || '',
      inputType: opts.inputType || 'text',
      confirmText: opts.confirmText || 'บันทึก',
      cancelText: opts.cancelText || 'ยกเลิก',
      showInput: true
    });
  }

  window.AppUI = {
    escapeHtml,
    toast,
    hideToast,
    confirm,
    prompt
  };
})(window);
