/**
 * Smart Power IoT (PZEM-004T) Storage & State Manager
 */

const STORAGE_KEYS = {
  THEME: 'smartpower_theme',
  DEVICES: 'smartpower_relays',
  RELAY_NAMES: 'smartpower_relay_names',
  CONTROL_MODE: 'smartpower_control_mode',
  SENSOR_TARGETS: 'smartpower_targets',
  NOTIFS: 'smartfarm_notifs'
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
  }
};

window.FarmStorage = FarmStorage;
window.PowerStorage = FarmStorage;
