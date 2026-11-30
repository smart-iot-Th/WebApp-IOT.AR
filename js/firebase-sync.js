/**
 * ===================================================================
 * IoT Firebase Realtime Database Cloud Sync Module (js/firebase-sync.js)
 * โหมดเสริม (Opt-in): จะไม่โพลพื้นหลังจนกว่าผู้ใช้จะตั้งค่า URL ใหม่ด้วยตนเอง
 * ===================================================================
 */

(function (window) {
  'use strict';

  const STORAGE_KEY_FIREBASE_URL = 'iot_firebase_url_v2';
  const LEGACY_KEY = 'iot_firebase_url';

  let isConnected = false;

  // ล้าง URL Firebase เก่าจากแอปเกษตรเดิมออกอัตโนมัติเพื่อไม่ให้ค้าง "กำลังเชื่อมต่อ Firebase..."
  try {
    if (localStorage.getItem(LEGACY_KEY)) {
      localStorage.removeItem(LEGACY_KEY);
    }
  } catch (_) {}

  const IoTFirebase = {
    _pollTimer: null,

    getUrl() {
      return (localStorage.getItem(STORAGE_KEY_FIREBASE_URL) || '').trim();
    },

    saveUrl(url) {
      if (this._pollTimer) {
        clearInterval(this._pollTimer);
        this._pollTimer = null;
      }
      isConnected = false;

      if (!url || !url.trim()) {
        localStorage.removeItem(STORAGE_KEY_FIREBASE_URL);
        this.updateBadgeUI();
        return;
      }
      const cleanUrl = url.trim().replace(/\/+$/, '');
      localStorage.setItem(STORAGE_KEY_FIREBASE_URL, cleanUrl);
      this.connect();
    },

    isConfigured() {
      const url = this.getUrl();
      return Boolean(url && url.startsWith('https://'));
    },

    isConnected() {
      return isConnected;
    },

    init() {
      if (this.isConfigured()) {
        this.connect();
      } else {
        this.updateBadgeUI();
      }
    },

    connect() {
      const dbUrl = this.getUrl();
      if (!dbUrl) {
        this.updateBadgeUI();
        return;
      }
      this.startRestStream(dbUrl);
    },

    startRestStream(dbUrl) {
      const endpoint = `${dbUrl}/iot_device.json`;
      const fetchOnce = async () => {
        try {
          const controller = new AbortController();
          const tid = setTimeout(() => controller.abort(), 3000);
          const res = await fetch(endpoint, { cache: 'no-store', signal: controller.signal });
          clearTimeout(tid);
          if (res.ok) {
            const data = await res.json();
            isConnected = true;
            if (data) this.handleIncomingData(data);
            this.updateBadgeUI();
          } else {
            isConnected = false;
            this.updateBadgeUI();
          }
        } catch (_) {
          isConnected = false;
          this.updateBadgeUI();
        }
      };

      fetchOnce();
      if (!this._pollTimer) {
        this._pollTimer = setInterval(fetchOnce, 8000);
      }
    },

    handleIncomingData(data) {
      if (!data || !data.telemetry || data.telemetry.voltage === undefined) return;
      const now = Date.now();
      const telemetry = data.telemetry || {};
      const lastSeen = telemetry.timestamp || (data.device ? data.device.lastSeen : null) || now;
      const secondsAgo = Math.max(0, Math.round((now - lastSeen) / 1000));
      const isOnline = Boolean(secondsAgo < 60);

      if (window.updateEsp32UI) {
        window.updateEsp32UI({
          online: isOnline,
          secondsAgo,
          device: data.device || { id: 'esp32-relay-x4', name: 'ESP32 + PZEM-004T' },
          telemetry,
          relays: data.relays || { relay1: false, relay2: false, relay3: false, relay4: false },
          targets: data.targets || (window.FarmStorage ? window.FarmStorage.getTargets() : {}),
          history: data.history ? (Array.isArray(data.history) ? data.history : Object.values(data.history)) : []
        });
      }
    },

    async setRelay(relayName, state) {
      const dbUrl = this.getUrl();
      if (!dbUrl) return false;
      try {
        const res = await fetch(`${dbUrl}/iot_device/relays.json`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ [relayName]: Boolean(state) })
        });
        return res.ok;
      } catch (_) {
        return false;
      }
    },

    updateBadgeUI() {
      const badge = document.getElementById('firebaseConnStatus');
      if (!badge) return;
      if (isConnected) {
        badge.textContent = '🟢 เชื่อมต่อ Firebase แล้ว';
        badge.className = 'firebase-status-pill connected';
      } else if (this.isConfigured()) {
        badge.textContent = '🟡 กำลังเชื่อมต่อ Firebase...';
        badge.className = 'firebase-status-pill connecting';
      } else {
        badge.textContent = '⚪ ปิดใช้งาน (ใช้ GitHub Cloud หลัก)';
        badge.className = 'firebase-status-pill';
      }
    }
  };

  window.IoTFirebase = IoTFirebase;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => IoTFirebase.init());
  } else {
    IoTFirebase.init();
  }
})(window);
