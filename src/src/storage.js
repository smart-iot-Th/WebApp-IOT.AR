const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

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

const DEFAULT_RELAY_NAMES = {
  relay1: 'อุปกรณ์ช่องที่ 1',
  relay2: 'อุปกรณ์ช่องที่ 2',
  relay3: 'อุปกรณ์ช่องที่ 3',
  relay4: 'อุปกรณ์ช่องที่ 4'
};

const DEFAULT_DB = {
  device: {
    id: 'esp32-power-01',
    name: 'บอร์ดวัดพลังงานไฟฟ้า ESP32 + PZEM-004T',
    lastSeen: null,
    ip: null,
    rssi: null,
    uptime_sec: 0
  },
  telemetry: {
    voltage: null,
    current: null,
    power: null,
    energy: null,
    frequency: null,
    pf: null,
    pzem_valid: false,
    rssi: null,
    uptime_sec: 0,
    timestamp: null
  },
  relays: {
    relay1: false,
    relay2: false,
    relay3: false,
    relay4: false
  },
  relayNames: { ...DEFAULT_RELAY_NAMES },
  targets: { ...DEFAULT_TARGETS },
  github: {
    enabled: true,
    owner: 'smart-iot-Th',
    repo: 'Server-ESP32',
    branch: 'main',
    path: 'data/state.json'
  },
  history: [],
  vapidKeys: {
    publicKey: 'BCurPl0IoT9oe-VY2goysFEKDRfXk9FywYc_EDfl8EUw2NHI8GaJP0t7lr-LHdM3tk9lg7ZXzvriJ2KfkFy_ByU',
    privateKey: 'YEi0NZHFR51vvJE_rFV-BjukvmHVT10_luhhMs8V6MA'
  },
  apps: [
    {
      appId: 'default',
      name: 'แจ้งเตือนทั่วไป (Default)',
      icon: '🔔',
      color: '#06b6d4',
      createdAt: '2026-11-09T16:34:39.364Z'
    },
    {
      appId: 'my-webapp',
      name: 'Smart Power IoT',
      icon: '⚡',
      color: '#0ea5e9',
      createdAt: '2026-11-09T16:34:39.365Z'
    }
  ],
  subscriptions: [],
  messages: []
};

function ensureDb() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(DB_FILE)) {
    fs.writeFileSync(DB_FILE, JSON.stringify(DEFAULT_DB, null, 2), 'utf8');
  }
}

function readDb() {
  ensureDb();
  try {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);

    if (!parsed.vapidKeys || !parsed.vapidKeys.publicKey) {
      parsed.vapidKeys = { ...DEFAULT_DB.vapidKeys };
    }
    if (!Array.isArray(parsed.apps) || parsed.apps.length === 0) {
      parsed.apps = [...DEFAULT_DB.apps];
    }
    if (!Array.isArray(parsed.subscriptions)) {
      parsed.subscriptions = [];
    }
    if (!Array.isArray(parsed.messages)) {
      parsed.messages = [];
    }
    if (!parsed.telemetry || parsed.telemetry.voltage === undefined) {
      parsed.telemetry = { ...DEFAULT_DB.telemetry };
    }
    if (!parsed.relays || parsed.relays.relay1 === undefined) {
      parsed.relays = { ...DEFAULT_DB.relays };
    }
    if (!parsed.relayNames) {
      parsed.relayNames = { ...DEFAULT_RELAY_NAMES };
    }
    if (!parsed.targets || parsed.targets.voltageMin === undefined) {
      parsed.targets = { ...DEFAULT_TARGETS };
    }
    if (!parsed.github) {
      parsed.github = { ...DEFAULT_DB.github };
    }
    if (!Array.isArray(parsed.history)) {
      parsed.history = [];
    }
    return parsed;
  } catch (err) {
    console.error('Error reading DB, resetting to default:', err);
    return JSON.parse(JSON.stringify(DEFAULT_DB));
  }
}

function writeDb(data) {
  ensureDb();
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2), 'utf8');
}

module.exports = {
  readDb,
  writeDb,
  DB_FILE,
  DEFAULT_TARGETS,
  DEFAULT_RELAY_NAMES
};
