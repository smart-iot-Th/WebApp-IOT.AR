/**
 * Smart Power IoT (PZEM-004T) Storage & State Manager
 */

const STORAGE_KEYS = {
  THEME: 'smartpower_theme',
  DEVICES: 'smartpower_relays',
  RELAY_NAMES: 'smartpower_relay_names',
  CONTROL_MODE: 'smartpower_control_mode',
  SENSOR_TARGETS: 'smartpower_targets',
  NOTIFS: 'smartfarm_notifs',
  HISTORY_CACHE: 'smartpower_history_cache_v1'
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
        // Quota fallback: keep latest 300 points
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
