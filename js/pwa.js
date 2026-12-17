/**
 * Smart Power IoT PWA Controller (v8.0)
 * Handles Service Worker registration, update flow, install prompts, standalone detection, and network banner.
 */

(function (window) {
  'use strict';

  const APP_VERSION = '8.0.0';
  let deferredInstallPrompt = null;
  let swRegistration = null;
  let updateToastShown = false;
  let initialized = false;

  function notifyToast(msg, type = 'info', opts = {}) {
    if (window.AppUI && typeof window.AppUI.toast === 'function') {
      window.AppUI.toast(msg, type, opts);
    } else if (typeof window.showPowerToast === 'function') {
      window.showPowerToast(msg);
    }
  }

  const PWA = {
    version: APP_VERSION,
    isStandalone: false,
    isIOS: false,
    isAndroid: false,

    init() {
      if (initialized) return;
      initialized = true;
      this.detectDeviceAndMode();
      this.registerServiceWorker();
      this.setupInstallPrompt();
      this.setupNetworkMonitor();
      this.updateUIStatus();
    },

    detectDeviceAndMode() {
      const ua = (window.navigator.userAgent || '').toLowerCase();
      this.isIOS = /iphone|ipad|ipod/.test(ua);
      this.isAndroid = /android/.test(ua);

      const isStandaloneMQ = window.matchMedia && window.matchMedia('(display-mode: standalone)').matches;
      const isIOSStandalone = window.navigator.standalone === true;
      this.isStandalone = Boolean(isStandaloneMQ || isIOSStandalone);
    },

    _notifyUpdateAvailable(reg) {
      if (updateToastShown) return;
      updateToastShown = true;
      notifyToast('✨ มีอัปเดตเวอร์ชันใหม่ (v8.0)', 'info', {
        actionText: 'รีเฟรชเลย',
        duration: 12000,
        onAction: () => {
          if (reg && reg.waiting) {
            try { reg.waiting.postMessage({ type: 'SKIP_WAITING' }); } catch (_) {}
          }
          window.location.reload();
        }
      });
    },

    _wireRegistration(reg) {
      if (!reg) return;
      swRegistration = reg;

      if (reg.waiting && navigator.serviceWorker.controller) {
        this._notifyUpdateAvailable(reg);
      }

      reg.addEventListener('updatefound', () => {
        const installing = reg.installing;
        if (!installing) return;
        installing.addEventListener('statechange', () => {
          if (installing.state === 'installed' && navigator.serviceWorker.controller) {
            this._notifyUpdateAvailable(reg);
          }
        });
      });
    },

    registerServiceWorker() {
      if (!('serviceWorker' in navigator)) return;

      const doRegister = () => {
        navigator.serviceWorker.register('./sw.js')
          .then((reg) => {
            this._wireRegistration(reg);
          })
          .catch((err) => {
            console.warn('[PWA] Service Worker registration failed:', err);
          });
      };

      if (document.readyState === 'complete') {
        doRegister();
      } else {
        window.addEventListener('load', doRegister, { once: true });
      }

      let refreshing = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (refreshing) return;
        if (updateToastShown) {
          refreshing = true;
          window.location.reload();
        }
      });
    },

    async checkForUpdates(manual = false) {
      if (!('serviceWorker' in navigator)) {
        if (manual) notifyToast('เบราว์เซอร์นี้ไม่รองรับ Service Worker', 'warning');
        return false;
      }
      try {
        const reg = swRegistration || await navigator.serviceWorker.getRegistration();
        if (!reg) {
          if (manual) notifyToast('กำลังลงทะเบียนระบบอัปเดต กรุณาลองอีกครั้ง', 'info');
          return false;
        }
        swRegistration = reg;
        await reg.update();

        if (reg.waiting || reg.installing) {
          updateToastShown = false;
          this._notifyUpdateAvailable(reg);
          return true;
        }
        if (manual) {
          notifyToast(`✅ คุณใช้งานเวอร์ชันล่าสุดอยู่แล้ว (v${APP_VERSION})`, 'success');
        }
        return false;
      } catch (err) {
        if (manual) {
          notifyToast('⚠️ ไม่สามารถตรวจสอบอัปเดตได้ในขณะนี้', 'error');
        }
        return false;
      }
    },

    setupInstallPrompt() {
      window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
        this.updateUIStatus();
      });

      window.addEventListener('appinstalled', () => {
        deferredInstallPrompt = null;
        this.isStandalone = true;
        this.updateUIStatus();
        notifyToast('✅ ติดตั้งแอป Smart Power ลงหน้าจอโฮมเรียบร้อยแล้ว', 'success');
      });
    },

    async promptInstall() {
      if (this.isStandalone) {
        notifyToast('✅ แอปนี้ติดตั้งและทำงานในโหมดเต็มจอ (Standalone) แล้ว', 'success');
        return;
      }

      if (deferredInstallPrompt) {
        try {
          deferredInstallPrompt.prompt();
          const choice = await deferredInstallPrompt.userChoice;
          deferredInstallPrompt = null;
          if (choice && choice.outcome === 'accepted') {
            this.updateUIStatus();
          }
        } catch (_) {
          this.showInstallGuideModal();
        }
      } else {
        this.showInstallGuideModal();
      }
    },

    showInstallGuideModal() {
      const modal = document.getElementById('pwaInstallGuideModal');
      if (modal) {
        modal.style.display = 'flex';
        modal.classList.add('active');
      } else {
        const hint = this.isIOS
          ? 'บน iOS Safari: แตะปุ่มแชร์ (Share) ด้านล่าง แล้วเลือก "เพิ่มไปยังหน้าจอโฮม" (Add to Home Screen)'
          : 'เปิดเมนูเบราว์เซอร์ (⋮) แล้วเลือก "ติดตั้งแอป" หรือ "เพิ่มลงในหน้าจอหลัก"';
        notifyToast(hint, 'info', { duration: 7000 });
      }
    },

    closeInstallGuideModal() {
      const modal = document.getElementById('pwaInstallGuideModal');
      if (modal) {
        modal.classList.remove('active');
        modal.style.display = 'none';
      }
    },

    setNetworkState(state, customMsg = '') {
      const banner = document.getElementById('appNetworkBanner');
      if (!banner) return;

      if (state === 'online') {
        banner.style.display = 'none';
        banner.classList.remove('offline', 'reconnecting');
        return;
      }

      banner.classList.remove('offline', 'reconnecting');
      if (state === 'reconnecting') {
        banner.classList.add('reconnecting');
        banner.textContent = customMsg || '🔄 กำลังเชื่อมต่อเซิร์ฟเวอร์ใหม่...';
      } else {
        banner.classList.add('offline');
        banner.textContent = customMsg || '📡 ออฟไลน์ — แสดงข้อมูลล่าสุดจากแคชในเครื่อง';
      }
      banner.style.display = 'flex';
    },

    setupNetworkMonitor() {
      const updateOnlineStatus = () => {
        if (navigator.onLine) {
          this.setNetworkState('online');
        } else {
          this.setNetworkState('offline');
        }
      };

      window.addEventListener('online', () => {
        updateOnlineStatus();
        notifyToast('🌐 กลับมาออนไลน์แล้ว กำลังซิงค์ข้อมูลล่าสุด', 'success', { duration: 3000 });
      });
      window.addEventListener('offline', updateOnlineStatus);
      updateOnlineStatus();
    },

    updateUIStatus() {
      const installRow = document.getElementById('pwaInstallRow');
      if (installRow) {
        const subEl = installRow.querySelector('.settings-sub');
        const arrowEl = installRow.querySelector('.settings-arrow');
        if (this.isStandalone) {
          if (subEl) subEl.textContent = 'ติดตั้งแล้ว • กำลังใช้งานในโหมดแอปเต็มจอ (Standalone)';
          if (arrowEl) arrowEl.textContent = '✓';
        } else if (deferredInstallPrompt) {
          if (subEl) subEl.textContent = 'พร้อมติดตั้งทันทีเป็นแอปเต็มจอบนเครื่องนี้';
          if (arrowEl) arrowEl.textContent = '➔';
        } else if (this.isIOS) {
          if (subEl) subEl.textContent = 'แตะเพื่อดูวิธีเพิ่มลงหน้าจอโฮม (iOS Safari)';
        }
      }

      const verLabel = document.getElementById('appVersionLabel');
      if (verLabel) {
        verLabel.textContent = `v${APP_VERSION}`;
      }
    },

    toggleFullscreen() {
      if (!document.fullscreenElement) {
        if (document.documentElement.requestFullscreen) {
          document.documentElement.requestFullscreen().catch(() => {
            notifyToast('กรุณาเพิ่มลงหน้าจอโฮมเพื่อใช้งานแบบเต็มจอไร้แถบ URL', 'info');
          });
        }
      } else if (document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      }
    }
  };

  window.NovaPWA = PWA;
})(window);
