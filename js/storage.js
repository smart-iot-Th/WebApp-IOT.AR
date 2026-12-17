/**
 * Smart Power IoT (PZEM-004T) Storage & State Manager (v8.0)
 */

const STORAGE_KEYS = {
  THEME: 'smartpower_theme',
  DEVICES: 'smartpower_relays',
  RELAY_NAMES: 'smartpower_relay_names',
  CONTROL_MODE: 'smartpower_control_mode',
  SENSOR_TARGETS: 'smartpower_targets',
  NOTIFS: 'smartfarm_notifs',
  HISTORY_CACHE: 'smartpower_history_cache_v1',
  SCHEDULES: 'smartpower_schedules_v1',
  TIMERS: 'smartpower_timers_v1',
  BILLING: 'smartpower_billing_v1',
  SAFETY: 'smartpower_safety_v1',
  QUIET_HOURS: 'smartpower_quiet_hours_v1',
  APP_PIN_HASH: 'smartpower_app_pin_hash_v1'
};

const DEFAULT_DEVICES = {
  relay1: false,
  relay2: false,
  relay3: false,
  relay4: false
};

const DEFAULT_RELAY_NAMES = {
  relay1: 'อุปกรณ์ช่องที่ 1',
  relay2: 'อุปกรณ์ช่องที่ 2',
  relay3: 'อุปกรณ์ช่องที่ 3',
  relay4: 'อุปกรณ์ช่องที่ 4'
};

const DEFAULT_TARGETS = {
  voltageMin: 200,
  voltageMax: 245,
  currentMax: 10.0,
  powerMax: 2200,
  energyMax: 100.0,
  freqMin: 49.0,
  freqMax: 51.0,
  pfMin: 0.70,
  tariffRate: 4.20
};

const DEFAULT_BILLING = {
  mode: 'flat',
  tariffRate: 4.20,
  ftRate: 0.3972,
  billingDay: 1,
  baselineKwh: 0,
  baselineSetAt: 0
};

const DEFAULT_SAFETY = {
  autoCutoffEnabled: false,
  autoCutoffDelaySec: 30
};

const DEFAULT_QUIET_HOURS = {
  enabled: false,
  start: '23:00',
  end: '07:00',
  allowCritical: true
};

const FarmStorage = {
  getTheme() {
    return localStorage.getItem(STORAGE_KEYS.THEME) || 'dark';
  },

  setTheme(theme) {
    localStorage.setItem(STORAGE_KEYS.THEME, theme);
    document.documentElement.setAttribute('data-theme', theme);
  },

  getControlMode() {
    return localStorage.getItem(STORAGE_KEYS.CONTROL_MODE) || 'auto';
  },

  setControlMode(mode) {
    localStorage.setItem(STORAGE_KEYS.CONTROL_MODE, mode);
  },

  getDevices() {
    const data = localStorage.getItem(STORAGE_KEYS.DEVICES);
    if (!data) {
      localStorage.setItem(STORAGE_KEYS.DEVICES, JSON.stringify(DEFAULT_DEVICES));
      return { ...DEFAULT_DEVICES };
    }
    try {
      return { ...DEFAULT_DEVICES, ...JSON.parse(data) };
    } catch (_) {
      return { ...DEFAULT_DEVICES };
    }
  },

  setDevice(name, state) {
    const devices = this.getDevices();
    devices[name] = Boolean(state);
    localStorage.setItem(STORAGE_KEYS.DEVICES, JSON.stringify(devices));
    return devices;
  },

  getRelayNames() {
    const data = localStorage.getItem(STORAGE_KEYS.RELAY_NAMES);
    if (!data) return { ...DEFAULT_RELAY_NAMES };
    try {
      return { ...DEFAULT_RELAY_NAMES, ...JSON.parse(data) };
    } catch (_) {
      return { ...DEFAULT_RELAY_NAMES };
    }
  },

  setRelayNames(names) {
    const merged = { ...this.getRelayNames(), ...names };
    localStorage.setItem(STORAGE_KEYS.RELAY_NAMES, JSON.stringify(merged));
    return merged;
  },

  getTargets() {
    const data = localStorage.getItem(STORAGE_KEYS.SENSOR_TARGETS);
    if (!data) return { ...DEFAULT_TARGETS };
    try {
      return { ...DEFAULT_TARGETS, ...JSON.parse(data) };
    } catch (_) {
      return { ...DEFAULT_TARGETS };
    }
  },

  setTargets(targets) {
    const merged = { ...this.getTargets(), ...targets };
    localStorage.setItem(STORAGE_KEYS.SENSOR_TARGETS, JSON.stringify(merged));
    return merged;
  },

  getBilling() {
    const data = localStorage.getItem(STORAGE_KEYS.BILLING);
    const targets = this.getTargets();
    if (!data) return { ...DEFAULT_BILLING, tariffRate: Number(targets.tariffRate || 4.20) };
    try {
      return { ...DEFAULT_BILLING, ...JSON.parse(data) };
    } catch (_) {
      return { ...DEFAULT_BILLING, tariffRate: Number(targets.tariffRate || 4.20) };
    }
  },

  setBilling(billing) {
    const merged = { ...this.getBilling(), ...(billing || {}) };
    try {
      localStorage.setItem(STORAGE_KEYS.BILLING, JSON.stringify(merged));
    } catch (_) {}
    if (merged.tariffRate && Number.isFinite(Number(merged.tariffRate))) {
      this.setTargets({ tariffRate: Number(merged.tariffRate) });
    }
    return merged;
  },

  getSafety() {
    const data = localStorage.getItem(STORAGE_KEYS.SAFETY);
    if (!data) return { ...DEFAULT_SAFETY };
    try {
      return { ...DEFAULT_SAFETY, ...JSON.parse(data) };
    } catch (_) {
      return { ...DEFAULT_SAFETY };
    }
  },

  setSafety(safety) {
    const merged = { ...this.getSafety(), ...(safety || {}) };
    try {
      localStorage.setItem(STORAGE_KEYS.SAFETY, JSON.stringify(merged));
    } catch (_) {}
    return merged;
  },

  getQuietHours() {
    const data = localStorage.getItem(STORAGE_KEYS.QUIET_HOURS);
    if (!data) return { ...DEFAULT_QUIET_HOURS };
    try {
      return { ...DEFAULT_QUIET_HOURS, ...JSON.parse(data) };
    } catch (_) {
      return { ...DEFAULT_QUIET_HOURS };
    }
  },

  setQuietHours(qh) {
    const merged = { ...this.getQuietHours(), ...(qh || {}) };
    try {
      localStorage.setItem(STORAGE_KEYS.QUIET_HOURS, JSON.stringify(merged));
    } catch (_) {}
    return merged;
  },

  getSchedules() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.SCHEDULES);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  },

  setSchedules(list) {
    try {
      localStorage.setItem(STORAGE_KEYS.SCHEDULES, JSON.stringify(Array.isArray(list) ? list : []));
    } catch (_) {}
    return Array.isArray(list) ? list : [];
  },

  getTimers() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.TIMERS);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) ? parsed : {};
    } catch (_) {
      return {};
    }
  },

  setTimers(obj) {
    const clean = (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
    try {
      localStorage.setItem(STORAGE_KEYS.TIMERS, JSON.stringify(clean));
    } catch (_) {}
    return clean;
  },

  getAppPinHash() {
    try {
      return localStorage.getItem(STORAGE_KEYS.APP_PIN_HASH) || '';
    } catch (_) {
      return '';
    }
  },

  setAppPinHash(hash) {
    try {
      if (hash) localStorage.setItem(STORAGE_KEYS.APP_PIN_HASH, String(hash));
      else localStorage.removeItem(STORAGE_KEYS.APP_PIN_HASH);
    } catch (_) {}
  },

  async hashPin(pin) {
    const salted = `sp-iot-v8:${String(pin || '')}`;
    try {
      if (window.crypto && window.crypto.subtle) {
        const buf = new TextEncoder().encode(salted);
        const digest = await window.crypto.subtle.digest('SHA-256', buf);
        return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
      }
    } catch (_) {}
    // Fallback deterministic hash for non-HTTPS LAN testing
    let h = 2166136261;
    for (let i = 0; i < salted.length; i++) {
      h ^= salted.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'fnv1a_' + (h >>> 0).toString(16);
  },

  exportAll() {
    return {
      version: '8.0.0',
      exportedAt: new Date().toISOString(),
      theme: this.getTheme(),
      relayNames: this.getRelayNames(),
      targets: this.getTargets(),
      billing: this.getBilling(),
      safety: this.getSafety(),
      quietHours: this.getQuietHours(),
      schedules: this.getSchedules()
    };
  },

  importAll(payload) {
    if (!payload || typeof payload !== 'object') return false;
    if (payload.theme === 'dark' || payload.theme === 'light') this.setTheme(payload.theme);
    if (payload.relayNames && typeof payload.relayNames === 'object') this.setRelayNames(payload.relayNames);
    if (payload.targets && typeof payload.targets === 'object') this.setTargets(payload.targets);
    if (payload.billing && typeof payload.billing === 'object') this.setBilling(payload.billing);
    if (payload.safety && typeof payload.safety === 'object') this.setSafety(payload.safety);
    if (payload.quietHours && typeof payload.quietHours === 'object') this.setQuietHours(payload.quietHours);
    if (Array.isArray(payload.schedules)) this.setSchedules(payload.schedules);
    return true;
  },

  getHistoryCache() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.HISTORY_CACHE);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  },

  saveHistoryCache(list) {
    if (!Array.isArray(list)) return;
    try {
      const cutoff = Date.now() - 30 * 24 * 3600 * 1000;
      const valid = list
        .filter(p => p && Number.isFinite(Number(p.time)) && Number(p.time) >= cutoff)
        .sort((a, b) => Number(a.time) - Number(b.time));

      const MAX_POINTS = 600;
      let compacted = valid;
      if (valid.length > MAX_POINTS) {
        const recentCutoff = Date.now() - 24 * 3600 * 1000;
        const older = valid.filter(p => Number(p.time) < recentCutoff);
        const recent = valid.filter(p => Number(p.time) >= recentCutoff);
        const maxRecent = Math.min(recent.length, 240);
        const maxOlder = MAX_POINTS - maxRecent;

        const downsample = (arr, limit) => {
          if (arr.length <= limit || limit <= 0) return limit <= 0 ? [] : arr;
          const step = (arr.length - 1) / Math.max(1, limit - 1);
          const out = [];
          for (let i = 0; i < limit; i++) {
            out.push(arr[Math.min(arr.length - 1, Math.round(i * step))]);
          }
          return out;
        };
        compacted = [...downsample(older, maxOlder), ...downsample(recent, maxRecent)];
      }

      const slim = compacted.map(p => ({
        time: Number(p.time),
        voltage: Number(p.voltage || 0),
        current: Number(p.current || 0),
        power: Number(p.power || 0),
        energy: Number(p.energy || 0),
        frequency: Number(p.frequency || 0),
        pf: Number(p.pf || 0)
      }));

      try {
        localStorage.setItem(STORAGE_KEYS.HISTORY_CACHE, JSON.stringify(slim));
      } catch (_) {
        try {
          localStorage.setItem(STORAGE_KEYS.HISTORY_CACHE, JSON.stringify(slim.slice(-300)));
        } catch (__) {}
      }
    } catch (_) {}
  },

  clearHistoryCache() {
    try {
      localStorage.removeItem(STORAGE_KEYS.HISTORY_CACHE);
    } catch (_) {}
  }
};

window.FarmStorage = FarmStorage;
window.PowerStorage = FarmStorage;
