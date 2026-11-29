/**
 * ===================================================================
 * IoT Firebase Realtime Database Cloud Sync Module (js/firebase-sync.js)
 * รองรับค่าพลังงานไฟฟ้า PZEM-004T (V, A, W, kWh, Hz, PF) และ Relay 1–4
 * ===================================================================
 */

(function (window) {
  'use strict';

  const STORAGE_KEY_FIREBASE_URL = 'iot_firebase_url';
  const STORAGE_KEY_MODE = 'iot_connection_mode';

  let firebaseApp = null;
  let firebaseDb = null;
  let isConnected = false;

  const IoTFirebase = {
    mode: localStorage.getItem(STORAGE_KEY_MODE) || 'local',

    getUrl() {
      return localStorage.getItem(STORAGE_KEY_FIREBASE_URL) || '';
    },

    saveUrl(url) {
      if (!url) {
        localStorage.removeItem(STORAGE_KEY_FIREBASE_URL);
        return;
      }
      const cleanUrl = url.trim().replace(/\/+$/, '');
      localStorage.setItem(STORAGE_KEY_FIREBASE_URL, cleanUrl);
      this.mode = 'firebase';
      localStorage.setItem(STORAGE_KEY_MODE, 'firebase');
      this.connect();
    },

    setMode(mode) {
      this.mode = mode;
      localStorage.setItem(STORAGE_KEY_MODE, mode);
      if (mode === 'firebase') this.connect();
    },

    isConfigured() {
      const url = this.getUrl();
      return Boolean(url && url.startsWith('http'));
    },

    isConnected() {
      return isConnected;
    },

    init() {
      const url = this.getUrl();
      if (url && (this.mode === 'firebase' || window.location.hostname.includes('github.io'))) {
        this.connect();
      }
    },

    connect() {
      const dbUrl = this.getUrl();
      if (!dbUrl) return;
      this.startRestStream(dbUrl);
    },

    startRestStream(dbUrl) {
      const endpoint = `${dbUrl}/iot_device.json`;
      const fetchOnce = async () => {
        try {
          const res = await fetch(endpoint, { cache: 'no-store' });
          if (res.ok) {
            const data = await res.json();
            if (data) {
              isConnected = true;
              this.handleIncomingData(data);
              this.updateBadgeUI();
            }
          }
        } catch (_) {
          isConnected = false;
          this.updateBadgeUI();
        }
      };

      fetchOnce();
      if (!this._pollTimer) {
        this._pollTimer = setInterval(fetchOnce, 4000);
      }
    },

    handleIncomingData(data) {
      if (!data) return;
      const now = Date.now();
      const telemetry = data.telemetry || {};
      const lastSeen = telemetry.timestamp || (data.device ? data.device.lastSeen : null) || now;
      const secondsAgo = Math.max(0, Math.round((now - lastSeen) / 1000));
      const isOnline = Boolean(secondsAgo < 45 && telemetry.voltage !== undefined);

      const formatted = {
        online: isOnline,
        secondsAgo,
        device: data.device || { id: 'esp32-power-01', name: 'ESP32 + PZEM-004T' },
        telemetry: {
          voltage: telemetry.voltage !== undefined ? Number(telemetry.voltage) : null,
          current: telemetry.current !== undefined ? Number(telemetry.current) : null,
          power: telemetry.power !== undefined ? Number(telemetry.power) : null,
          energy: telemetry.energy !== undefined ? Number(telemetry.energy) : null,
          frequency: telemetry.frequency !== undefined ? Number(telemetry.frequency) : null,
          pf: telemetry.pf !== undefined ? Number(telemetry.pf) : null,
          timestamp: lastSeen
        },
        relays: data.relays || { relay1: false, relay2: false, relay3: false, relay4: false },
        targets: data.targets || (window.FarmStorage ? window.FarmStorage.getTargets() : {}),
        history: data.history ? (Array.isArray(data.history) ? data.history : Object.values(data.history)) : []
      };

      if (window.updateEsp32UI) {
        window.updateEsp32UI(formatted);
      }
    },

    async setRelay(relayName, state) {
      const dbUrl = this.getUrl();
      if (!dbUrl) return false;
      try {
        const url = `${dbUrl}/iot_device/relays.json`;
        const res = await fetch(url, {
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
        badge.textContent = '🟢 เชื่อมต่อคลาวด์ Firebase แล้ว';
        badge.className = 'firebase-status-pill connected';
      } else if (this.isConfigured()) {
        badge.textContent = '🟡 กำลังเชื่อมต่อ Firebase...';
        badge.className = 'firebase-status-pill connecting';
      } else {
        badge.textContent = '⚪ ยังไม่ได้เชื่อมต่อ Firebase';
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
