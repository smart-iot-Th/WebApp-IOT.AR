const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const notifyEngine = require('./src/NotifyEngine');
const { readDb, writeDb, flushDbNow, DEFAULT_TARGETS, DEFAULT_RELAY_NAMES } = require('./src/storage');

const APP_VERSION = '8.0.0';
const PORT = process.env.PORT || 3000;
const CLOUD_RENDER_URL = 'https://webapp-iot-ar.onrender.com';
let activeTunnelUrl = process.env.PUBLIC_URL || null;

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

function ensureAppConfig(db) {
  if (!db) return db;
  if (!Array.isArray(db.schedules)) db.schedules = [];
  if (!db.timers || typeof db.timers !== 'object' || Array.isArray(db.timers)) db.timers = {};
  db.billing = { ...DEFAULT_BILLING, ...(db.billing || {}) };
  if (db.targets && Number.isFinite(Number(db.targets.tariffRate)) && db.billing.tariffRate === DEFAULT_BILLING.tariffRate) {
    db.billing.tariffRate = Number(db.targets.tariffRate);
  }
  db.safety = { ...DEFAULT_SAFETY, ...(db.safety || {}) };
  db.quietHours = { ...DEFAULT_QUIET_HOURS, ...(db.quietHours || {}) };
  return db;
}

// Soft per-IP sliding-window rate limiter (60 req / 60s on sensitive write routes)
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_REQ = 60;
const RATE_LIMITED_PATHS = new Set([
  '/api/control',
  '/api/notify',
  '/api/history/clear',
  '/api/admin/verify',
  '/api/admin/pin'
]);
const rateLimitBuckets = new Map();

function checkRateLimit(req, pathname) {
  if (req.method === 'GET' || req.method === 'OPTIONS') return true;
  if (!RATE_LIMITED_PATHS.has(pathname)) return true;
  const rawIp = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const key = `${rawIp}:${pathname}`;
  const now = Date.now();
  const cutoff = now - RATE_LIMIT_WINDOW_MS;
  let timestamps = rateLimitBuckets.get(key) || [];
  timestamps = timestamps.filter(ts => ts > cutoff);
  if (timestamps.length >= RATE_LIMIT_MAX_REQ) {
    rateLimitBuckets.set(key, timestamps);
    return false;
  }
  timestamps.push(now);
  rateLimitBuckets.set(key, timestamps);
  if (rateLimitBuckets.size > 500) {
    for (const [k, arr] of rateLimitBuckets.entries()) {
      const fresh = arr.filter(ts => ts > cutoff);
      if (fresh.length === 0) rateLimitBuckets.delete(k);
      else rateLimitBuckets.set(k, fresh);
    }
  }
  return true;
}

// Pure Asia/Bangkok (UTC+7) time helpers for 24/7 Schedule Engine & Quiet Hours
function getBangkokParts(ms = Date.now()) {
  const shifted = new Date(Number(ms) + 7 * 3600 * 1000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const dayOfWeek = shifted.getUTCDay(); // 0=Sun..6=Sat
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const pad2 = n => String(n).padStart(2, '0');
  const hhmm = `${pad2(hour)}:${pad2(minute)}`;
  const dateKey = `${year}-${pad2(month)}-${pad2(day)}`;
  return {
    year,
    month,
    day,
    dayOfWeek,
    hour,
    minute,
    hhmm,
    dateKey,
    minuteKey: `${dateKey} ${hhmm}`
  };
}

function parseHhmmToMinutes(str) {
  if (typeof str !== 'string') return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(str.trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  return hh * 60 + mm;
}

function normalizeHhmm(str) {
  const mins = parseHhmmToMinutes(str);
  if (mins === null) return null;
  const hh = Math.floor(mins / 60);
  const mm = mins % 60;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function evaluateSchedulesAt(schedules, nowMs = Date.now()) {
  if (!Array.isArray(schedules) || schedules.length === 0) return [];
  const bkk = getBangkokParts(nowMs);
  const actions = [];
  const validRelays = new Set(['relay1', 'relay2', 'relay3', 'relay4']);

  for (const s of schedules) {
    if (!s || s.active === false) continue;
    if (!validRelays.has(s.relay)) continue;
    const startNorm = normalizeHhmm(s.startTime);
    const endNorm = normalizeHhmm(s.endTime);
    if (!startNorm || !endNorm || startNorm === endNorm) continue;

    const days = Array.isArray(s.days) && s.days.length > 0
      ? s.days.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6)
      : [0, 1, 2, 3, 4, 5, 6];
    const isOvernight = parseHhmmToMinutes(startNorm) > parseHhmmToMinutes(endNorm);

    if (bkk.hhmm === startNorm && days.includes(bkk.dayOfWeek) && s.lastOnKey !== bkk.minuteKey) {
      actions.push({
        schedule: s,
        scheduleId: s.id,
        relay: s.relay,
        targetState: true,
        reason: 'start',
        key: bkk.minuteKey
      });
    }

    const endDayToCheck = isOvernight ? ((bkk.dayOfWeek + 6) % 7) : bkk.dayOfWeek;
    if (bkk.hhmm === endNorm && days.includes(endDayToCheck) && s.lastOffKey !== bkk.minuteKey) {
      actions.push({
        schedule: s,
        scheduleId: s.id,
        relay: s.relay,
        targetState: false,
        reason: 'end',
        key: bkk.minuteKey
      });
    }
  }

  return actions;
}

function isInQuietHours(quietHours, nowMs = Date.now()) {
  if (!quietHours || !quietHours.enabled) return false;
  const startMin = parseHhmmToMinutes(quietHours.start);
  const endMin = parseHhmmToMinutes(quietHours.end);
  if (startMin === null || endMin === null || startMin === endMin) return false;
  const bkk = getBangkokParts(nowMs);
  const curMin = bkk.hour * 60 + bkk.minute;
  if (startMin < endMin) {
    return curMin >= startMin && curMin < endMin;
  }
  return curMin >= startMin || curMin < endMin;
}

function calculatePeaBill(totalKwh, billing = DEFAULT_BILLING) {
  const cfg = { ...DEFAULT_BILLING, ...(billing || {}) };
  const rawUnits = Number(totalKwh || 0) - Number(cfg.baselineKwh || 0);
  const units = Number.isFinite(rawUnits) ? Math.max(0, rawUnits) : 0;

  if (cfg.mode !== 'pea') {
    const rate = Number.isFinite(Number(cfg.tariffRate)) ? Number(cfg.tariffRate) : DEFAULT_BILLING.tariffRate;
    const totalCost = Number((units * rate).toFixed(2));
    return {
      mode: 'flat',
      units: Number(units.toFixed(3)),
      baseCost: totalCost,
      ftCost: 0,
      serviceFee: 0,
      vat: 0,
      totalCost
    };
  }

  // PEA/MEA Residential Type 1.1.2 (>150 units progressive tariff)
  let baseCost = 0;
  let rem = units;
  const t1 = Math.min(rem, 150);
  baseCost += t1 * 3.2484;
  rem = Math.max(0, rem - 150);
  const t2 = Math.min(rem, 250);
  baseCost += t2 * 4.2218;
  rem = Math.max(0, rem - 250);
  if (rem > 0) baseCost += rem * 4.4217;

  const serviceFee = units > 0 ? 24.62 : 0;
  const ftRate = Number.isFinite(Number(cfg.ftRate)) ? Number(cfg.ftRate) : DEFAULT_BILLING.ftRate;
  const ftCost = units * ftRate;
  const subtotal = baseCost + serviceFee + ftCost;
  const vat = subtotal * 0.07;
  const totalCost = subtotal + vat;

  return {
    mode: 'pea',
    units: Number(units.toFixed(3)),
    baseCost: Number(baseCost.toFixed(2)),
    ftCost: Number(ftCost.toFixed(2)),
    serviceFee: Number(serviceFee.toFixed(2)),
    vat: Number(vat.toFixed(2)),
    totalCost: Number(totalCost.toFixed(2))
  };
}

function timingSafeStrEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) {
    // Compare equal-length dummy buffer to keep timing constant
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  const derived = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function verifyAdminPin(inputPin, db) {
  const candidate = String(inputPin || '');
  if (!candidate) return false;
  if (process.env.ADMIN_PIN) {
    return timingSafeStrEqual(candidate, process.env.ADMIN_PIN);
  }
  if (db && typeof db.adminPinHash === 'string' && db.adminPinHash.startsWith('scrypt:')) {
    const parts = db.adminPinHash.split(':');
    if (parts.length === 3) {
      const expectedHex = parts[2];
      const actualHex = crypto.scryptSync(candidate, parts[1], 32).toString('hex');
      return timingSafeStrEqual(actualHex, expectedHex);
    }
  }
  return timingSafeStrEqual(candidate, 'admin1234') || timingSafeStrEqual(candidate, '1234');
}

// Load local secrets (.env.local.json) or environment variables
function loadBridgeConfig() {
  let fileCfg = {};
  try {
    const p = path.join(__dirname, '.env.local.json');
    if (fs.existsSync(p)) {
      fileCfg = JSON.parse(fs.readFileSync(p, 'utf8'));
    }
  } catch (_) {}

  return {
    githubToken: process.env.GITHUB_TOKEN || fileCfg.githubToken || '',
    githubOwner: process.env.GITHUB_OWNER || fileCfg.githubOwner || 'smart-iot-Th',
    githubRepo: process.env.GITHUB_REPO || fileCfg.githubRepo || 'Server-ESP32',
    githubBranch: process.env.GITHUB_BRANCH || fileCfg.githubBranch || 'main',
    githubPath: process.env.GITHUB_PATH || fileCfg.githubPath || 'data/state.json',
    s3ServerUrl: (process.env.S3_SERVER_URL || fileCfg.s3ServerUrl || 'http://192.168.1.200').replace(/\/+$/, ''),
    s3ApiKey: process.env.S3_API_KEY || fileCfg.s3ApiKey || 's3iot-e2c5b36126e00bb2'
  };
}

const BRIDGE_CFG = loadBridgeConfig();

// Live runtime state
let liveS3Status = {
  online: false,
  ip: '192.168.1.200',
  rssi: null,
  ingested: 0,
  written: 0,
  flash_used: 0,
  flash_total: 0,
  uptime_ms: 0,
  cloud_sent: 0,
  lastChecked: null
};
let liveDisplayStatus = null;
let liveControlMode = 'manual';

// GitHub ETag + Cached SHA & Coalescing Write Queue (Ultra-fast, zero 409 conflicts, zero quota on 304)
let lastGithubEtag = null;
let lastGithubSha = null;
let lastGithubState = null;
let lastGithubUpdatedAt = null;
let localMutationHoldUntil = 0; // Prevents stale GitHub polls from reverting recent relay clicks

let githubWritePending = false;
let githubWriteInFlight = false;
let githubPollInFlight = false;
let githubBackoffUntil = 0;
let pendingWriteReason = 'SmartPowerWebApp';
let lastS3FileBackfill = 0;
let s3SyncInFlight = false;

// GitHub Persistent 30-Day History Store (data/history.json) & App Config (data/app-config.json)
const GITHUB_HISTORY_PATH = 'data/history.json';
const GITHUB_CONFIG_PATH = 'data/app-config.json';
const MIN_VALID_EPOCH_MS = 1704067200000; // 2024-01-01T00:00:00Z
let historyFileSha = null;
let historyDirty = false;
let historyHydratedFromGithub = false;
let historyFlushInFlight = false;
let historyFlushTimer = null;
let historyPendingOverwrite = false;

let configFileSha = null;
let configDirty = false;
let configHydratedFromGithub = false;
let configFlushInFlight = false;
let configFlushTimer = null;
let autoSafetyOverloadSince = 0;

async function fetchWithTimeout(resource, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(resource, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(tid);
  }
}

// SSE Clients for sub-100ms real-time sync across PC, iOS, and Admin
const sseClients = new Set();

function broadcastSSE(event, payload) {
  const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(data);
    } catch (_) {
      sseClients.delete(res);
    }
  }
}

const ONLINE_TIMEOUT_MS = 300000;          // 5 minutes without heartbeat = UI OFFLINE
const OFFLINE_ALERT_GRACE_MS = 420000;     // 7 minutes without heartbeat = Push OFFLINE alert + history 0-point
const CONN_ALERT_COOLDOWN_MS = 600000;     // 10 minutes cooldown between duplicate offline push alerts
const RECOVERY_MIN_SUSTAINED_MS = 45000;   // >= 45s sustained online (or >= 2 fresh heartbeats) before Online push

function buildCompactStateSnapshot(db) {
  ensureAppConfig(db);
  const now = Date.now();
  const isOnline = Boolean(db.device && db.device.lastSeen && (now - db.device.lastSeen < ONLINE_TIMEOUT_MS));
  const secondsAgo = db.device && db.device.lastSeen ? Math.max(0, Math.round((now - db.device.lastSeen) / 1000)) : null;
  const telemetry = isOnline
    ? db.telemetry
    : {
        ...(db.telemetry || {}),
        voltage: 0,
        current: 0,
        power: 0,
        frequency: 0,
        pf: 0,
        pzem_valid: false
      };
  return {
    appVersion: APP_VERSION,
    online: isOnline,
    lastSeen: db.device ? db.device.lastSeen : null,
    secondsAgo,
    device: db.device,
    telemetry,
    relays: db.relays,
    controlMode: liveControlMode,
    relayNames: db.relayNames || DEFAULT_RELAY_NAMES,
    targets: { ...DEFAULT_TARGETS, ...(db.targets || {}) },
    schedules: db.schedules,
    timers: db.timers,
    billing: db.billing,
    safety: db.safety,
    quietHours: db.quietHours,
    s3Server: liveS3Status,
    display: liveDisplayStatus,
    serverTs: now
  };
}

function broadcastStateUpdate(db) {
  if (sseClients.size === 0) return;
  broadcastSSE('state_updated', buildCompactStateSnapshot(db));
}

// SSE keep-alive heartbeat every 25s (started inside startServer so tests exit cleanly)
let sseHeartbeatTimer = null;
function startSseHeartbeat() {
  if (sseHeartbeatTimer) return;
  sseHeartbeatTimer = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(`: ping\n\n`);
      } catch (_) {
        sseClients.delete(res);
      }
    }
  }, 25000);
}

// Server-side Anti-Spam Cooldown Tracker (5 minutes cooldown per electrical metric)
const serverAlertCooldowns = {
  voltage: 0,
  current: 0,
  power: 0,
  energy: 0,
  frequency: 0,
  pf: 0,
  outage: 0
};
const ALERT_COOLDOWN_MS = 5 * 60 * 1000;
const POWER_OUTAGE_GRACE_MS = 150 * 1000; // รอ 2.5 นาที (150 วินาที) หลังเปิดบอร์ด/เริ่มไฟดับก่อนแจ้งเตือนครั้งแรก
let powerOutageSince = 0;
let powerOutageAlerted = false;

// Hardware Sanity Bounds Filter for 4-ch Home Relay + PZEM-004T (rejects EMI/SoftwareSerial glitch spikes!)
function isPzemReadingSane(t) {
  if (!t || typeof t !== 'object') return false;
  const v = t.voltage !== null && t.voltage !== undefined ? Number(t.voltage) : 0;
  const a = t.current !== null && t.current !== undefined ? Number(t.current) : 0;
  const w = t.power !== null && t.power !== undefined ? Number(t.power) : 0;
  const kwh = t.energy !== null && t.energy !== undefined ? Number(t.energy) : 0;
  const hz = t.frequency !== null && t.frequency !== undefined ? Number(t.frequency) : 0;
  const pf = t.pf !== null && t.pf !== undefined ? Number(t.pf) : 0;

  if (!Number.isFinite(v) || !Number.isFinite(a) || !Number.isFinite(w) || !Number.isFinite(kwh) || !Number.isFinite(hz) || !Number.isFinite(pf)) return false;
  if (v < 0 || v > 300 || (v > 0 && v < 60)) return false;
  if (a < 0 || a > 20) return false;
  if (w < 0 || w > 4800) return false;
  if (v > 0 && a >= 0.05 && w > (v * a * 1.05 + 30)) return false;
  if (w > 200 && pf < 0.05) return false;
  if (kwh < 0 || kwh > 99999) return false;
  if (hz !== 0 && (hz < 45 || hz > 65)) return false;
  if (pf < 0 || pf > 1.05) return false;
  return true;
}

function sanitizeHistoryArray(list) {
  if (!Array.isArray(list)) return [];
  const stage1 = list
    .filter(h => h && h.time && isPzemReadingSane(h))
    .sort((a, b) => a.time - b.time);

  if (stage1.length < 3) return stage1;

  // Stage 2: Remove isolated single-point EMI/inrush/test glitches (preserves sustained multi-point loads)
  const cleaned = [];
  for (let i = 0; i < stage1.length; i++) {
    const h = stage1[i];
    const prev = i > 0 ? stage1[i - 1] : null;
    const next = i < stage1.length - 1 ? stage1[i + 1] : null;
    if (prev && next) {
      const v = Number(h.voltage || 0);
      const w = Number(h.power || 0);
      const a = Number(h.current || 0);
      const e = Number(h.energy || 0);
      const prevV = Number(prev.voltage || 0);
      const nextV = Number(next.voltage || 0);
      const maxNeighborW = Math.max(Number(prev.power || 0), Number(next.power || 0));
      const maxNeighborA = Math.max(Number(prev.current || 0), Number(next.current || 0));
      const maxNeighborE = Math.max(Number(prev.energy || 0), Number(next.energy || 0));

      const isIsolatedW = w > 200 && w > Math.max(maxNeighborW * 3.0, maxNeighborW + 150);
      const isIsolatedA = a > 0.9 && a > Math.max(maxNeighborA * 3.0, maxNeighborA + 0.6);
      const isIsolatedE = e > maxNeighborE + 2.0;
      const isBriefZeroBlip =
        v === 0 && w === 0 && a === 0 &&
        prevV >= 60 && nextV >= 60 &&
        (Number(next.time) - Number(prev.time)) <= 12 * 60 * 1000;
      const prevGap = Number(h.time) - Number(prev.time);
      const nextGap = Number(next.time) - Number(h.time);
      const sameAsPrev = prevV === v && Number(prev.power || 0) === w && Number(prev.current || 0) === a && Number(prev.energy || 0) === e;
      const sameAsNext = nextV === v && Number(next.power || 0) === w && Number(next.current || 0) === a && Number(next.energy || 0) === e;
      const isStaleReplay = w > 5 && (
        (prevGap > 3 * 3600 * 1000 && sameAsPrev) ||
        (prevGap > 3 * 3600 * 1000 && Number(prev.energy || 0) === e && nextGap > 3 * 3600 * 1000 && sameAsNext) ||
        (prevV === 0 && Number(prev.energy || 0) === e && prevGap > 3 * 3600 * 1000 && (nextV === 0 || nextGap > 3 * 3600 * 1000))
      );
      if (isIsolatedW || isIsolatedA || isIsolatedE || isBriefZeroBlip || isStaleReplay) {
        continue;
      }
    }
    cleaned.push(h);
  }
  return cleaned;
}

// Multi-Resolution History Compaction: retains full 24h (3m res) + 7d (30m res) + 30d (2h res) cleanly (~1000 pts max)
function compactHistoryMultiRes(list, now = Date.now()) {
  const clean = sanitizeHistoryArray(list);
  const cutoff31d = now - (31 * 24 * 3600 * 1000);
  const cutoff7d = now - (7 * 24 * 3600 * 1000);
  const cutoff24h = now - (24 * 3600 * 1000);

  const buckets = new Map();
  for (const h of clean) {
    if (h.time < cutoff31d || h.time > now + 60000) continue;
    let bucketMs = 3 * 60 * 1000; // <= 24h: 3-minute resolution
    if (h.time < cutoff7d) bucketMs = 2 * 3600 * 1000; // 7d-30d: 2-hour resolution
    else if (h.time < cutoff24h) bucketMs = 30 * 60 * 1000; // 1d-7d: 30-minute resolution

    const key = `${bucketMs}:${Math.floor(h.time / bucketMs)}`;
    const existing = buckets.get(key);
    const vVal = Number(h.voltage);
    const fVal = Number(h.frequency || 0);
    const pfVal = Number(h.pf || 0);
    if (!existing) {
      buckets.set(key, {
        time: h.time,
        _vSum: vVal > 0 ? vVal : 0,
        _vCount: vVal > 0 ? 1 : 0,
        current: Number(h.current),
        power: Number(h.power),
        energy: Number(h.energy),
        _fSum: fVal > 0 ? fVal : 0,
        _fCount: fVal > 0 ? 1 : 0,
        _pfSum: pfVal > 0 ? pfVal : 0,
        _pfCount: pfVal > 0 ? 1 : 0,
        _n: 1
      });
    } else {
      const n = existing._n + 1;
      existing.time = Math.max(existing.time, h.time);
      if (vVal > 0) {
        existing._vSum += vVal;
        existing._vCount += 1;
      }
      existing.current = Math.max(existing.current, Number(h.current));
      existing.power = Math.max(existing.power, Number(h.power));
      existing.energy = Math.max(existing.energy, Number(h.energy));
      if (fVal > 0) {
        existing._fSum += fVal;
        existing._fCount += 1;
      }
      if (pfVal > 0) {
        existing._pfSum += pfVal;
        existing._pfCount += 1;
      }
      existing._n = n;
    }
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.time - b.time)
    .map(b => ({
      time: b.time,
      voltage: Number((b._vCount > 0 ? (b._vSum / b._vCount) : 0).toFixed(1)),
      current: Number(b.current.toFixed(3)),
      power: Number(b.power.toFixed(1)),
      energy: Number(b.energy.toFixed(3)),
      frequency: Number((b._fCount > 0 ? (b._fSum / b._fCount) : 0).toFixed(1)),
      pf: Number((b._pfCount > 0 ? (b._pfSum / b._pfCount) : 0).toFixed(2))
    }));
}

function appendHistoryPoint(db, point, minIntervalMs = 90000) {
  db.history = Array.isArray(db.history) ? db.history : [];
  if (!point || !isPzemReadingSane(point)) return;
  const lastPoint = db.history.length > 0 ? db.history[db.history.length - 1] : null;
  const elapsed = lastPoint ? (point.time - lastPoint.time) : Infinity;
  // บันทึกทันทีหากกำลังไฟฟ้าเปลี่ยนแปลงเกิน 15W (ขั้นต่ำห่างกัน 15 วินาที) เพื่อให้จับจังหวะเปิด-ปิดเครื่องใช้ไฟฟ้าได้แม่นยำไม่ตกหล่น
  const significantPowerChange = lastPoint && elapsed >= 15000 && Math.abs(Number(point.power || 0) - Number(lastPoint.power || 0)) >= 15;
  if (!lastPoint || elapsed >= minIntervalMs || significantPowerChange) {
    db.history.push(point);
    if (db.history.length > 1100) {
      db.history = compactHistoryMultiRes(db.history, Date.now());
    }
    historyDirty = true;
  }
}

function normalizeHistoryRecord(raw, now = Date.now()) {
  if (!raw || typeof raw !== 'object') return null;
  const tsRaw = raw.time !== undefined ? raw.time : (raw.ts !== undefined ? raw.ts : raw.t);
  if (tsRaw === undefined || tsRaw === null || tsRaw === '') return null;
  const tsNum = Number(tsRaw);
  if (!Number.isFinite(tsNum) || tsNum <= 0) return null;
  const tsMs = tsNum > 1e12 ? Math.round(tsNum) : Math.round(tsNum * 1000);
  if (tsMs < MIN_VALID_EPOCH_MS || tsMs > now + 300000) return null;

  const src = (raw.data && typeof raw.data === 'object') ? raw.data : raw;
  const vRaw = src.voltage !== undefined ? src.voltage : src.v;
  if (vRaw === undefined || vRaw === null) return null;

  const point = {
    time: tsMs,
    voltage: Number(vRaw),
    current: Number(src.current !== undefined ? src.current : (src.a ?? 0)),
    power: Number(src.power !== undefined ? src.power : (src.w ?? 0)),
    energy: Number(src.energy !== undefined ? src.energy : (src.e ?? 0)),
    frequency: Number(src.frequency !== undefined ? src.frequency : (src.f ?? 0)),
    pf: Number(src.pf !== undefined ? src.pf : 0)
  };

  if (!isPzemReadingSane(point)) return null;
  const isOutageZero = point.voltage === 0 && point.power === 0 && point.frequency === 0;
  if (!(point.voltage > 0 || src.pzem_valid === true || isOutageZero)) return null;
  return point;
}

async function fetchGithubHistoryFile() {
  const apiUrl = `https://api.github.com/repos/${BRIDGE_CFG.githubOwner}/${BRIDGE_CFG.githubRepo}/contents/${GITHUB_HISTORY_PATH}?ref=${BRIDGE_CFG.githubBranch}`;
  const headers = {
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'SmartPowerIoT-Server'
  };
  if (BRIDGE_CFG.githubToken) {
    headers['Authorization'] = `Bearer ${BRIDGE_CFG.githubToken}`;
  }

  try {
    const res = await fetchWithTimeout(apiUrl, { headers, cache: 'no-store' }, 10000);
    if (res.status === 404) {
      return { exists: false, sha: null, history: [] };
    }
    if (res.ok) {
      const meta = await res.json();
      let decoded = '';
      if (meta && meta.content) {
        decoded = Buffer.from(meta.content, 'base64').toString('utf8');
      } else if (meta && meta.download_url) {
        const rawRes = await fetchWithTimeout(meta.download_url, { cache: 'no-store' }, 10000);
        if (rawRes.ok) decoded = await rawRes.text();
      }
      if (decoded) {
        const parsed = JSON.parse(decoded);
        const rawArr = Array.isArray(parsed.history) ? parsed.history : (Array.isArray(parsed.points) ? parsed.points : (Array.isArray(parsed) ? parsed : []));
        const now = Date.now();
        const normalized = rawArr.map(r => normalizeHistoryRecord(r, now)).filter(Boolean);
        return { exists: true, sha: meta.sha || null, history: normalized };
      }
    }
  } catch (_) {}

  // Read-only raw.githubusercontent.com fallback
  try {
    const rawUrl = `https://raw.githubusercontent.com/${BRIDGE_CFG.githubOwner}/${BRIDGE_CFG.githubRepo}/${BRIDGE_CFG.githubBranch}/${GITHUB_HISTORY_PATH}`;
    const rawRes = await fetchWithTimeout(rawUrl, { cache: 'no-store' }, 10000);
    if (rawRes.status === 404) return { exists: false, sha: null, history: [] };
    if (rawRes.ok) {
      const parsed = await rawRes.json();
      const rawArr = Array.isArray(parsed.history) ? parsed.history : (Array.isArray(parsed.points) ? parsed.points : (Array.isArray(parsed) ? parsed : []));
      const now = Date.now();
      const normalized = rawArr.map(r => normalizeHistoryRecord(r, now)).filter(Boolean);
      return { exists: true, sha: null, history: normalized };
    }
  } catch (_) {}

  return null;
}

async function hydrateHistoryFromGithub() {
  try {
    const fetched = await fetchGithubHistoryFile();
    if (!fetched) return;
    if (fetched.sha) historyFileSha = fetched.sha;

    const db = readDb();
    if (fetched.exists && fetched.history.length > 0) {
      const merged = [...(db.history || []), ...fetched.history];
      db.history = compactHistoryMultiRes(merged, Date.now());
      writeDb(db);
      historyHydratedFromGithub = true;
      broadcastSSE('history_updated', { historyCount: db.history.length, hydratedFromGithub: true });
      console.log(`[History GitHub] ✅ Hydrated ${fetched.history.length} pts -> merged ${db.history.length} pts from ${GITHUB_HISTORY_PATH}`);
    } else if (!fetched.exists) {
      historyHydratedFromGithub = true;
      if (Array.isArray(db.history) && db.history.length > 0 && BRIDGE_CFG.githubToken) {
        console.log(`[History GitHub] ℹ️ ${GITHUB_HISTORY_PATH} not found yet; seeding ${db.history.length} local pts...`);
        scheduleHistoryFlush(8000);
      }
    }
  } catch (err) {
    console.warn('[History GitHub] Hydrate error:', err.message);
  }
}

async function persistHistoryToGithub(force = false, isOverwrite = false) {
  if (!BRIDGE_CFG.githubToken) return false;
  if (!force && !historyDirty) return false;
  if (historyFlushInFlight) {
    scheduleHistoryFlush(5000, isOverwrite);
    return false;
  }

  historyFlushInFlight = true;
  const overwrite = Boolean(isOverwrite || historyPendingOverwrite);

  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const db = readDb();
        let currentHistory = Array.isArray(db.history) ? db.history : [];

        if (!historyFileSha || attempt > 1) {
          const remote = await fetchGithubHistoryFile();
          if (remote && remote.exists) {
            historyFileSha = remote.sha;
            if (!overwrite && remote.history.length > 0) {
              currentHistory = compactHistoryMultiRes([...remote.history, ...currentHistory], Date.now());
              db.history = currentHistory;
              writeDb(db);
            }
          }
        }

        const compacted = (overwrite && currentHistory.length === 0)
          ? []
          : compactHistoryMultiRes(currentHistory, Date.now());

        const nowIso = new Date().toISOString();
        const snapshot = {
          version: 1,
          updatedAt: nowIso,
          updatedBy: (process.env.RENDER || process.env.RENDER_EXTERNAL_URL) ? 'render-server' : 'local-server',
          count: compacted.length,
          history: compacted
        };

        const encoded = Buffer.from(JSON.stringify(snapshot), 'utf8').toString('base64');
        const apiUrl = `https://api.github.com/repos/${BRIDGE_CFG.githubOwner}/${BRIDGE_CFG.githubRepo}/contents/${GITHUB_HISTORY_PATH}`;
        const bodyObj = {
          message: `SmartPower: Sync 30-day history (${compacted.length} pts) [skip ci] [silent] [no-notify]`,
          content: encoded,
          branch: BRIDGE_CFG.githubBranch,
          committer: {
            name: 'github-actions[bot]',
            email: '41898282+github-actions[bot]@users.noreply.github.com'
          }
        };
        if (historyFileSha) bodyObj.sha = historyFileSha;

        const putRes = await fetchWithTimeout(apiUrl, {
          method: 'PUT',
          headers: {
            'Accept': 'application/vnd.github+json',
            'Authorization': `Bearer ${BRIDGE_CFG.githubToken}`,
            'Content-Type': 'application/json',
            'User-Agent': 'SmartPowerIoT-Server'
          },
          body: JSON.stringify(bodyObj)
        }, 10000);

        if (putRes.ok) {
          const result = await putRes.json();
          if (result && result.content && result.content.sha) {
            historyFileSha = result.content.sha;
          }
          historyDirty = false;
          historyPendingOverwrite = false;
          historyHydratedFromGithub = true;
          console.log(`[History GitHub] ✅ Persisted ${compacted.length} pts to ${GITHUB_HISTORY_PATH}`);
          return true;
        } else if ((putRes.status === 409 || putRes.status === 422) && attempt === 1) {
          console.log(`[History GitHub] ↻ SHA conflict (${putRes.status}), merging remote history and retrying...`);
          historyFileSha = null;
          continue;
        } else {
          const errTxt = await putRes.text();
          console.warn(`[History GitHub] ⚠️ Persist failed (${putRes.status}):`, errTxt.slice(0, 140));
          return false;
        }
      } catch (err) {
        console.warn('[History GitHub] Persist error:', err.message);
        return false;
      }
    }
    return false;
  } finally {
    historyFlushInFlight = false;
  }
}

function scheduleHistoryFlush(delayMs = 25000, isOverwrite = false) {
  historyDirty = true;
  if (isOverwrite) historyPendingOverwrite = true;
  if (!BRIDGE_CFG.githubToken) return;

  if (delayMs <= 0) {
    if (historyFlushTimer) {
      clearTimeout(historyFlushTimer);
      historyFlushTimer = null;
    }
    persistHistoryToGithub(true, historyPendingOverwrite).catch(() => {});
    return;
  }

  if (historyFlushTimer) clearTimeout(historyFlushTimer);
  historyFlushTimer = setTimeout(() => {
    historyFlushTimer = null;
    persistHistoryToGithub(false, historyPendingOverwrite).catch(() => {});
  }, delayMs);
}

async function fetchGithubAppConfigFile() {
  const apiUrl = `https://api.github.com/repos/${BRIDGE_CFG.githubOwner}/${BRIDGE_CFG.githubRepo}/contents/${GITHUB_CONFIG_PATH}?ref=${BRIDGE_CFG.githubBranch}`;
  const headers = {
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'SmartPowerIoT-Server'
  };
  if (BRIDGE_CFG.githubToken) {
    headers['Authorization'] = `Bearer ${BRIDGE_CFG.githubToken}`;
  }
  try {
    const res = await fetchWithTimeout(apiUrl, { headers, cache: 'no-store' }, 10000);
    if (res.status === 404) return { exists: false, sha: null, config: null };
    if (res.ok) {
      const meta = await res.json();
      if (meta && meta.content) {
        const parsed = JSON.parse(Buffer.from(meta.content, 'base64').toString('utf8'));
        return { exists: true, sha: meta.sha || null, config: parsed };
      }
    }
  } catch (_) {}
  return null;
}

async function hydrateAppConfigFromGithub() {
  try {
    const fetched = await fetchGithubAppConfigFile();
    if (!fetched) return;
    if (fetched.sha) configFileSha = fetched.sha;
    const db = ensureAppConfig(readDb());
    if (fetched.exists && fetched.config && typeof fetched.config === 'object') {
      const c = fetched.config;
      if (Array.isArray(c.schedules)) db.schedules = c.schedules;
      if (c.timers && typeof c.timers === 'object' && !Array.isArray(c.timers)) db.timers = c.timers;
      if (c.billing && typeof c.billing === 'object') db.billing = { ...DEFAULT_BILLING, ...c.billing };
      if (c.safety && typeof c.safety === 'object') db.safety = { ...DEFAULT_SAFETY, ...c.safety };
      if (c.quietHours && typeof c.quietHours === 'object') db.quietHours = { ...DEFAULT_QUIET_HOURS, ...c.quietHours };
      if (c.relayNames && typeof c.relayNames === 'object') db.relayNames = { ...DEFAULT_RELAY_NAMES, ...c.relayNames };
      if (c.targets && typeof c.targets === 'object') db.targets = { ...DEFAULT_TARGETS, ...c.targets };
      writeDb(db);
      configHydratedFromGithub = true;
      broadcastStateUpdate(db);
      console.log(`[Config GitHub] ✅ Hydrated app config (${db.schedules.length} schedules) from ${GITHUB_CONFIG_PATH}`);
    } else if (!fetched.exists) {
      configHydratedFromGithub = true;
    }
  } catch (err) {
    console.warn('[Config GitHub] Hydrate error:', err.message);
  }
}

async function persistAppConfigToGithub(force = false) {
  if (!BRIDGE_CFG.githubToken) return false;
  if (!force && !configDirty) return false;
  if (configFlushInFlight) {
    scheduleConfigFlush(4000);
    return false;
  }

  configFlushInFlight = true;
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const db = ensureAppConfig(readDb());
        if (!configFileSha || attempt > 1) {
          const remote = await fetchGithubAppConfigFile();
          if (remote && remote.exists) configFileSha = remote.sha;
        }
        const nowIso = new Date().toISOString();
        const payloadObj = {
          version: APP_VERSION,
          updatedAt: nowIso,
          updatedBy: (process.env.RENDER || process.env.RENDER_EXTERNAL_URL) ? 'render-server' : 'local-server',
          relayNames: db.relayNames || DEFAULT_RELAY_NAMES,
          targets: { ...DEFAULT_TARGETS, ...(db.targets || {}) },
          schedules: db.schedules,
          timers: db.timers,
          billing: db.billing,
          safety: db.safety,
          quietHours: db.quietHours
        };
        const encoded = Buffer.from(JSON.stringify(payloadObj, null, 2), 'utf8').toString('base64');
        const apiUrl = `https://api.github.com/repos/${BRIDGE_CFG.githubOwner}/${BRIDGE_CFG.githubRepo}/contents/${GITHUB_CONFIG_PATH}`;
        const bodyObj = {
          message: `SmartPower: Sync app config (${db.schedules.length} schedules) [skip ci] [silent] [no-notify]`,
          content: encoded,
          branch: BRIDGE_CFG.githubBranch,
          committer: {
            name: 'github-actions[bot]',
            email: '41898282+github-actions[bot]@users.noreply.github.com'
          }
        };
        if (configFileSha) bodyObj.sha = configFileSha;

        const putRes = await fetchWithTimeout(apiUrl, {
          method: 'PUT',
          headers: {
            'Accept': 'application/vnd.github+json',
            'Authorization': `Bearer ${BRIDGE_CFG.githubToken}`,
            'Content-Type': 'application/json',
            'User-Agent': 'SmartPowerIoT-Server'
          },
          body: JSON.stringify(bodyObj)
        }, 10000);

        if (putRes.ok) {
          const result = await putRes.json();
          if (result && result.content && result.content.sha) configFileSha = result.content.sha;
          configDirty = false;
          configHydratedFromGithub = true;
          console.log(`[Config GitHub] ✅ Persisted app config to ${GITHUB_CONFIG_PATH}`);
          return true;
        } else if ((putRes.status === 409 || putRes.status === 422) && attempt === 1) {
          configFileSha = null;
          continue;
        } else {
          const errTxt = await putRes.text();
          console.warn(`[Config GitHub] ⚠️ Persist failed (${putRes.status}):`, errTxt.slice(0, 140));
          return false;
        }
      } catch (err) {
        console.warn('[Config GitHub] Persist error:', err.message);
        return false;
      }
    }
    return false;
  } finally {
    configFlushInFlight = false;
  }
}

function scheduleConfigFlush(delayMs = 8000) {
  configDirty = true;
  if (!BRIDGE_CFG.githubToken || process.env.NODE_ENV === 'test') return;
  if (delayMs <= 0) {
    if (configFlushTimer) { clearTimeout(configFlushTimer); configFlushTimer = null; }
    persistAppConfigToGithub(true).catch(() => {});
    return;
  }
  if (configFlushTimer) clearTimeout(configFlushTimer);
  configFlushTimer = setTimeout(() => {
    configFlushTimer = null;
    persistAppConfigToGithub(false).catch(() => {});
  }, delayMs);
}

function startHistoryPersistenceScheduler() {
  setTimeout(() => {
    hydrateHistoryFromGithub().catch(() => {});
    hydrateAppConfigFromGithub().catch(() => {});
  }, 500);

  setInterval(() => {
    if (historyDirty) {
      persistHistoryToGithub(false, historyPendingOverwrite).catch(() => {});
    }
    if (configDirty) {
      persistAppConfigToGithub(false).catch(() => {});
    }
  }, 12 * 60 * 1000);
}

const MIME_TYPES = {
  '.html': 'text/html; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.js': 'application/javascript; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.webmanifest': 'application/manifest+json; charset=UTF-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon'
};

async function triggerSensorAlert(title, body, meta = {}, priority = 'high') {
  try {
    const db = ensureAppConfig(readDb());
    const inQuiet = isInQuietHours(db.quietHours, Date.now());
    const isCritical = Boolean(
      meta && (meta.critical === true || meta.metric === 'outage' || meta.metric === 'power' || meta.metric === 'safety_cutoff')
    );
    if (inQuiet && (!isCritical || db.quietHours.allowCritical === false)) {
      console.log(`[QuietHours] Suppressed non-critical sensor alert: ${title}`);
      return;
    }
    const result = await notifyEngine.sendNotification({
      appId: 'my-webapp',
      appName: 'Smart Power',
      title,
      body,
      url: './index.html?tab=notif',
      priority,
      data: { ...meta, type: 'warning', source: 'pzem-alert' }
    });
    broadcastSSE('new_message', result.message);
  } catch (err) {
    console.error('[NotifyEngine] Power alert error:', err.message);
  }
}

function evaluateServerAlerts(telemetry, targets) {
  if (!telemetry || telemetry.voltage === null || telemetry.voltage === undefined) return;
  const now = Date.now();
  const v = Number(telemetry.voltage);
  const a = Number(telemetry.current || 0);
  const w = Number(telemetry.power || 0);
  const kwh = Number(telemetry.energy || 0);
  const hz = Number(telemetry.frequency || 0);
  const pf = Number(telemetry.pf || 0);
  const uptimeSec = telemetry.uptime_sec !== undefined && telemetry.uptime_sec !== null
    ? Number(telemetry.uptime_sec)
    : 999;

  // ตรวจจับสถานะไฟดับ (PZEM อ่านไม่ได้ / Response timeout / แรงดัน 0V, กำลังไฟ 0W, ความถี่ 0Hz)
  const isPowerOutage = (telemetry.pzem_valid === false && v <= 10) || (v === 0 && w === 0 && hz === 0);
  if (isPowerOutage) {
    if (powerOutageSince === 0) {
      powerOutageSince = now;
    }
    const persistedMs = now - powerOutageSince;
    // ห้ามแจ้งเตือนตอนเพิ่งเสียบไฟ/เปิดบอร์ดใหม่ (< 2.5 นาที) และต้องพบค่าเดิมต่อเนื่อง >= 2.5 นาที
    if (uptimeSec >= 150 && persistedMs >= POWER_OUTAGE_GRACE_MS) {
      if (now - serverAlertCooldowns.outage >= ALERT_COOLDOWN_MS) {
        serverAlertCooldowns.outage = now;
        powerOutageAlerted = true;
        const minsOut = Math.max(2, Math.round(persistedMs / 60000));
        triggerSensorAlert(
          'แจ้งเตือนไฟดับ',
          `แรงดัน 0.0 V ต่อเนื่อง ${minsOut} นาที กรุณาตรวจสอบระบบไฟ`,
          { metric: 'outage', val: 0, uptimeSec },
          'high'
        );
      }
    }
    return;
  } else {
    // ไฟฟ้ากลับมาปกติแล้ว (V >= 60V และ pzem_valid)
    if (powerOutageAlerted && v >= 60) {
      powerOutageAlerted = false;
      powerOutageSince = 0;
      serverAlertCooldowns.outage = 0;
      triggerSensorAlert(
        'ไฟฟ้ากลับมาปกติ',
        `แรงดันกลับมาที่ ${v.toFixed(1)} V (${hz.toFixed(1)} Hz)`,
        { metric: 'outage_recovered', val: v },
        'normal'
      );
    } else if (v >= 60) {
      powerOutageSince = 0;
    }
  }

  const activeTargets = { ...DEFAULT_TARGETS, ...(targets || {}) };

  if (now - serverAlertCooldowns.voltage > ALERT_COOLDOWN_MS) {
    if (v > activeTargets.voltageMax) {
      serverAlertCooldowns.voltage = now;
      triggerSensorAlert(
        'แรงดันไฟสูงเกินเกณฑ์',
        `แรงดัน ${v.toFixed(1)} V (เกณฑ์ ${activeTargets.voltageMin}–${activeTargets.voltageMax} V)`,
        { metric: 'voltage', val: v },
        'high'
      );
    } else if (v > 0 && v < activeTargets.voltageMin) {
      serverAlertCooldowns.voltage = now;
      triggerSensorAlert(
        'แรงดันไฟตก',
        `แรงดัน ${v.toFixed(1)} V (เกณฑ์ ${activeTargets.voltageMin}–${activeTargets.voltageMax} V)`,
        { metric: 'voltage', val: v },
        'high'
      );
    }
  }

  if (now - serverAlertCooldowns.current > ALERT_COOLDOWN_MS && a > activeTargets.currentMax) {
    serverAlertCooldowns.current = now;
    triggerSensorAlert(
      'กระแสไฟเกินพิกัด',
      `กระแส ${a.toFixed(2)} A (สูงสุด ${activeTargets.currentMax} A)`,
      { metric: 'current', val: a },
      'high'
    );
  }

  if (now - serverAlertCooldowns.power > ALERT_COOLDOWN_MS && w > activeTargets.powerMax) {
    serverAlertCooldowns.power = now;
    triggerSensorAlert(
      'กำลังไฟเกินโหลด',
      `กำลังไฟ ${w.toFixed(0)} W (สูงสุด ${activeTargets.powerMax} W)`,
      { metric: 'power', val: w },
      'high'
    );
  }

  if (hz > 0 && now - serverAlertCooldowns.frequency > ALERT_COOLDOWN_MS) {
    if (hz < activeTargets.freqMin || hz > activeTargets.freqMax) {
      serverAlertCooldowns.frequency = now;
      triggerSensorAlert(
        'ความถี่ไฟผิดปกติ',
        `ความถี่ ${hz.toFixed(1)} Hz (เกณฑ์ ${activeTargets.freqMin}–${activeTargets.freqMax} Hz)`,
        { metric: 'frequency', val: hz },
        'high'
      );
    }
  }

  if (w > 50 && pf > 0 && now - serverAlertCooldowns.pf > ALERT_COOLDOWN_MS && pf < activeTargets.pfMin) {
    serverAlertCooldowns.pf = now;
    triggerSensorAlert(
      'Power Factor ต่ำ',
      `ค่า PF ${pf.toFixed(2)} (ขั้นต่ำ ${activeTargets.pfMin})`,
      { metric: 'pf', val: pf },
      'normal'
    );
  }

  if (activeTargets.energyMax > 0 && kwh >= activeTargets.energyMax && now - serverAlertCooldowns.energy > ALERT_COOLDOWN_MS) {
    serverAlertCooldowns.energy = now;
    const estCost = (kwh * (activeTargets.tariffRate || 4.2)).toFixed(2);
    triggerSensorAlert(
      'พลังงานสะสมถึงเป้า',
      `ใช้ไปแล้ว ${kwh.toFixed(2)} kWh (~${estCost} ฿)`,
      { metric: 'energy', val: kwh },
      'normal'
    );
  }
}

// -------------------------------------------------------------
// FAST 2-WAY GITHUB CLOUD BRIDGE (ETag Conditional Read + Cached-SHA Coalescing Write)
// -------------------------------------------------------------
async function fetchGithubStateFile(useEtag = false) {
  const apiUrl = `https://api.github.com/repos/${BRIDGE_CFG.githubOwner}/${BRIDGE_CFG.githubRepo}/contents/${BRIDGE_CFG.githubPath}?ref=${BRIDGE_CFG.githubBranch}`;
  const headers = {
    'Accept': 'application/vnd.github+json',
    'User-Agent': 'SmartPowerIoT-Server'
  };
  if (BRIDGE_CFG.githubToken) {
    headers['Authorization'] = `Bearer ${BRIDGE_CFG.githubToken}`;
  }
  if (useEtag && lastGithubEtag) {
    headers['If-None-Match'] = lastGithubEtag;
  }

  const res = await fetchWithTimeout(apiUrl, { headers, cache: 'no-store' }, 8000);
  if (res.status === 304) {
    return { notModified: true };
  }
  if (res.status === 403 || res.status === 429) {
    const retryAfterSec = Number(res.headers.get('retry-after')) || 60;
    githubBackoffUntil = Date.now() + Math.min(300, Math.max(15, retryAfterSec)) * 1000;
    return null;
  }
  if (!res.ok) return null;

  const newEtag = res.headers.get('etag');
  if (newEtag) lastGithubEtag = newEtag;

  const meta = await res.json();
  if (!meta || !meta.content) return null;
  const decoded = Buffer.from(meta.content, 'base64').toString('utf8');
  const parsed = JSON.parse(decoded);
  lastGithubSha = meta.sha;
  lastGithubState = parsed;
  return { notModified: false, sha: meta.sha, state: parsed };
}

function scheduleGithubCommandPush(reason = 'SmartPowerWebApp') {
  if (!BRIDGE_CFG.githubToken) return;
  pendingWriteReason = reason;
  githubWritePending = true;
  if (!githubWriteInFlight) {
    drainGithubWriteQueue();
  }
}

async function drainGithubWriteQueue() {
  if (githubWriteInFlight || !githubWritePending) return;
  githubWriteInFlight = true;

  try {
    while (githubWritePending) {
      githubWritePending = false;
      const reason = pendingWriteReason;
      const db = readDb();

      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          // Fast path: reuse cached SHA & state on attempt 1 (saves ~400ms GET round-trip!)
          if (!lastGithubSha || !lastGithubState || attempt > 1) {
            const fetched = await fetchGithubStateFile(false);
            if (!fetched || !fetched.state) break;
          }

          const state = JSON.parse(JSON.stringify(lastGithubState));
          state.commands = state.commands || {};
          state.commands.relay1 = Boolean(db.relays.relay1);
          state.commands.relay2 = Boolean(db.relays.relay2);
          state.commands.relay3 = Boolean(db.relays.relay3);
          state.commands.relay4 = Boolean(db.relays.relay4);
          state.commands.mode = liveControlMode;

          const nowIso = new Date().toISOString();
          state.meta = {
            ...(state.meta || {}),
            version: '1.1.0',
            updated_by: reason,
            updated_at: nowIso
          };

          const encoded = Buffer.from(JSON.stringify(state, null, 2), 'utf8').toString('base64');
          const apiUrl = `https://api.github.com/repos/${BRIDGE_CFG.githubOwner}/${BRIDGE_CFG.githubRepo}/contents/${BRIDGE_CFG.githubPath}`;
          const t0 = Date.now();
          const putRes = await fetchWithTimeout(apiUrl, {
            method: 'PUT',
            headers: {
              'Accept': 'application/vnd.github+json',
              'Authorization': `Bearer ${BRIDGE_CFG.githubToken}`,
              'Content-Type': 'application/json',
              'User-Agent': 'SmartPowerIoT-Server'
            },
            body: JSON.stringify({
              message: `${reason}: Update relay commands (${nowIso}) [skip ci] [silent]`,
              content: encoded,
              sha: lastGithubSha,
              branch: BRIDGE_CFG.githubBranch
            })
          }, 10000);

          if (putRes.ok) {
            const result = await putRes.json();
            lastGithubSha = result.content ? result.content.sha : lastGithubSha;
            lastGithubState = state;
            lastGithubEtag = null; // Reset ETag so next poll detects ESP32 updates cleanly
            console.log(`[GitHub 2-Way] ✅ Committed in ${Date.now() - t0}ms (relays: ${JSON.stringify(db.relays)}, mode: ${liveControlMode})`);
            break;
          } else if (putRes.status === 409 && attempt === 1) {
            console.log('[GitHub 2-Way] ↻ SHA conflict (409), refreshing SHA and retrying immediately...');
            lastGithubSha = null;
            continue;
          } else {
            const errTxt = await putRes.text();
            console.warn(`[GitHub 2-Way] ⚠️ Push failed (${putRes.status}):`, errTxt.slice(0, 140));
            break;
          }
        } catch (err) {
          console.warn('[GitHub 2-Way] Error:', err.message);
          break;
        }
      }
    }
  } finally {
    githubWriteInFlight = false;
  }
}

async function forwardEventToS3(eventType, relays, telemetry = {}) {
  if (!BRIDGE_CFG.s3ServerUrl || !liveS3Status.online) return;
  try {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 1500);
    await fetch(`${BRIDGE_CFG.s3ServerUrl}/api/v1/ingest`, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': BRIDGE_CFG.s3ApiKey
      },
      body: JSON.stringify({
        dev: 'smart-power-webapp',
        seq: Math.floor(Date.now() / 1000),
        data: {
          event: eventType,
          relay1: Boolean(relays.relay1),
          relay2: Boolean(relays.relay2),
          relay3: Boolean(relays.relay3),
          relay4: Boolean(relays.relay4),
          voltage: telemetry.voltage ?? 0,
          current: telemetry.current ?? 0,
          power: telemetry.power ?? 0,
          energy: telemetry.energy ?? 0
        }
      })
    });
    clearTimeout(tid);
  } catch (_) {}
}

const MAX_BODY_BYTES = 512 * 1024;

function parseRequestBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', chunk => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error('Payload too large (max 512KB)');
        err.statusCode = 413;
        req.pause();
        reject(err);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=UTF-8',
    'Cache-Control': 'no-cache'
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  // HTTP Security Headers on every response
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (!checkRateLimit(req, pathname)) {
    sendJson(res, 429, { success: false, error: 'Too many requests, please retry shortly' });
    return;
  }

  // 1. Real-time SSE stream (/api/stream) — pushes instant state_updated + notifications!
  if (req.method === 'GET' && pathname === '/api/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=UTF-8',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
      'Access-Control-Allow-Origin': '*'
    });
    const db = readDb();
    res.write(`event: connected\ndata: ${JSON.stringify({ status: 'ok', serverTs: Date.now() })}\n\n`);
    res.write(`event: state_updated\ndata: ${JSON.stringify(buildCompactStateSnapshot(db))}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // 2. Get VAPID Public Key (/api/vapid-public-key)
  if (req.method === 'GET' && pathname === '/api/vapid-public-key') {
    sendJson(res, 200, { publicKey: notifyEngine.getPublicKey() });
    return;
  }

  // 3. Get Overview Status (Instant in-memory read <2ms)
  if (req.method === 'GET' && pathname === '/api/status') {
    const db = readDb();
    const snapshot = buildCompactStateSnapshot(db);
    const appId = url.searchParams.get('appId') || '*';
    const allSubscriptions = notifyEngine.getSubscriptions('*');

    sendJson(res, 200, {
      ...snapshot,
      github: {
        enabled: true,
        owner: BRIDGE_CFG.githubOwner,
        repo: BRIDGE_CFG.githubRepo,
        twoWayReady: Boolean(BRIDGE_CFG.githubToken)
      },
      history: sanitizeHistoryArray(db.history || []),
      publicKey: notifyEngine.getPublicKey(),
      tunnelUrl: activeTunnelUrl,
      apps: notifyEngine.getApps(),
      subscriptionsCount: allSubscriptions.length,
      devices: allSubscriptions.map((s) => ({
        id: s.id,
        appId: s.appId,
        userId: s.userId,
        deviceName: s.deviceName,
        enabled: s.enabled !== false,
        userAgent: s.userAgent || '',
        updatedAt: s.updatedAt,
        createdAt: s.createdAt
      })),
      messages: notifyEngine.getMessages({ appId, limit: 60 })
    });
    return;
  }

  // 3.1 Proxy S3 Server Health & Recent Records
  if (req.method === 'GET' && pathname === '/api/s3/health') {
    sendJson(res, 200, liveS3Status);
    return;
  }

  if (req.method === 'GET' && pathname === '/api/s3/recent') {
    const rawLimit = Number(url.searchParams.get('limit'));
    const limit = Math.min(200, Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 50));
    try {
      const r = await fetchWithTimeout(`${BRIDGE_CFG.s3ServerUrl}/api/v1/recent?limit=${limit}`, {
        headers: { 'X-API-Key': BRIDGE_CFG.s3ApiKey },
        cache: 'no-store'
      }, 5000);
      if (r.ok) {
        const data = await r.json();
        sendJson(res, 200, { success: true, source: 'esp32-s3', ...data });
        return;
      }
    } catch (_) {}
    sendJson(res, 200, { success: false, records: [] });
    return;
  }

  // 4. Create / Update / Delete Channels
  if (req.method === 'POST' && pathname === '/api/apps') {
    try {
      const { appId, name, icon, color, description } = await parseRequestBody(req);
      const created = notifyEngine.createApp({ appId, name, icon, color, description });
      broadcastSSE('apps_updated', notifyEngine.getApps());
      sendJson(res, 200, { success: true, app: created, apps: notifyEngine.getApps() });
    } catch (err) {
      sendJson(res, 400, { success: false, error: err.message });
    }
    return;
  }

  if (pathname.startsWith('/api/apps/') && (req.method === 'PATCH' || req.method === 'DELETE')) {
    let id;
    try {
      id = decodeURIComponent(pathname.replace('/api/apps/', ''));
    } catch (_) {
      sendJson(res, 400, { success: false, error: 'Invalid URI encoding' });
      return;
    }
    try {
      if (req.method === 'PATCH') {
        const { name, icon, color, description } = await parseRequestBody(req);
        const updated = notifyEngine.updateApp(id, { name, icon, color, description });
        broadcastSSE('apps_updated', notifyEngine.getApps());
        sendJson(res, 200, { success: true, app: updated, apps: notifyEngine.getApps() });
      } else {
        const removed = notifyEngine.deleteApp(id);
        broadcastSSE('apps_updated', notifyEngine.getApps());
        sendJson(res, 200, { success: true, removed, apps: notifyEngine.getApps() });
      }
    } catch (err) {
      sendJson(res, 400, { success: false, error: err.message });
    }
    return;
  }

  // 5 & 6. Device Push Subscriptions
  if (req.method === 'POST' && pathname === '/api/subscribe') {
    try {
      const body = await parseRequestBody(req);
      const subscription = body.subscription || body;
      const record = notifyEngine.registerSubscription({
        id: body.id || null,
        subscription,
        appId: body.appId || '*',
        userId: body.userId || 'all',
        deviceName: body.deviceName || 'Mobile/Web Device',
        userAgent: req.headers['user-agent'] || ''
      });
      broadcastSSE('devices_updated', { count: notifyEngine.getSubscriptions('*').length });
      sendJson(res, 200, { success: true, device: record });
    } catch (err) {
      sendJson(res, 400, { success: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/unsubscribe') {
    try {
      const { endpoint } = await parseRequestBody(req);
      const removed = notifyEngine.removeSubscription(endpoint);
      broadcastSSE('devices_updated', { count: notifyEngine.getSubscriptions('*').length });
      sendJson(res, 200, { success: true, removed });
    } catch (err) {
      sendJson(res, 400, { success: false, error: err.message });
    }
    return;
  }

  if (pathname.startsWith('/api/devices/') && (req.method === 'PATCH' || req.method === 'DELETE')) {
    let id;
    try {
      id = decodeURIComponent(pathname.replace('/api/devices/', ''));
    } catch (_) {
      sendJson(res, 400, { success: false, error: 'Invalid URI encoding' });
      return;
    }
    try {
      if (req.method === 'PATCH') {
        const { deviceName, appId, enabled, userId } = await parseRequestBody(req);
        const updated = notifyEngine.updateDevice(id, { deviceName, appId, enabled, userId });
        broadcastSSE('devices_updated', { count: notifyEngine.getSubscriptions('*').length });
        sendJson(res, 200, { success: true, device: updated });
      } else {
        const removed = notifyEngine.deleteDevice(id);
        broadcastSSE('devices_updated', { count: notifyEngine.getSubscriptions('*').length });
        sendJson(res, 200, { success: true, removed });
      }
    } catch (err) {
      sendJson(res, 400, { success: false, error: err.message });
    }
    return;
  }

  // 7. Send Notification (POST /api/notify)
  if (req.method === 'POST' && pathname === '/api/notify') {
    try {
      const {
        appId = 'default', appName, title = 'แจ้งเตือนใหม่', body = '',
        url: targetUrl = './index.html?tab=notif', icon, userId = null,
        deviceId = null, targetDeviceId = null, priority = 'normal', delaySeconds = 0, data = {}
      } = await parseRequestBody(req);

      const specificDeviceId = targetDeviceId || deviceId || null;
      const delayMs = Math.max(0, Math.min(Number(delaySeconds) || 0, 60)) * 1000;

      if (delayMs > 0) {
        setTimeout(async () => {
          try {
            const result = await notifyEngine.sendNotification({
              appId, appName, title, body, url: targetUrl, icon, userId, targetDeviceId: specificDeviceId, priority, data
            });
            broadcastSSE('new_message', result.message);
          } catch (err) {
            console.error('Delayed push error:', err);
          }
        }, delayMs);

        sendJson(res, 200, {
          success: true, scheduled: true, delaySeconds: delayMs / 1000,
          message: `ตั้งเวลาส่งแจ้งเตือนในอีก ${delayMs / 1000} วินาที`
        });
        return;
      }

      const result = await notifyEngine.sendNotification({
        appId, appName, title, body, url: targetUrl, icon, userId, targetDeviceId: specificDeviceId, priority, data
      });
      broadcastSSE('new_message', result.message);
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return;
  }

  // 8. Clear Chat / Notification History (DELETE /api/messages or POST /api/notifications/clear)
  if (
    (req.method === 'DELETE' && pathname === '/api/messages') ||
    (req.method === 'POST' && pathname === '/api/notifications/clear')
  ) {
    const appId = url.searchParams.get('appId') || '*';
    notifyEngine.clearMessages(appId);
    broadcastSSE('messages_cleared', { appId });
    sendJson(res, 200, { success: true });
    return;
  }

  // 8.0 Get Range-Filtered Persistent History (GET /api/history?range=24h|7d|30d|all)
  if (req.method === 'GET' && pathname === '/api/history') {
    const db = readDb();
    const rangeParam = (url.searchParams.get('range') || 'all').toLowerCase();
    const now = Date.now();
    const rangeMsMap = {
      '24h': 24 * 3600 * 1000,
      '7d': 7 * 24 * 3600 * 1000,
      '30d': 30 * 24 * 3600 * 1000
    };
    const windowMs = rangeMsMap[rangeParam] || null;
    const cutoff = windowMs ? (now - windowMs) : 0;

    const clean = sanitizeHistoryArray(db.history || [])
      .filter(h => h.time >= cutoff)
      .sort((a, b) => a.time - b.time);

    const oldest = clean.length > 0 ? clean[0].time : null;
    const newest = clean.length > 0 ? clean[clean.length - 1].time : null;

    sendJson(res, 200, {
      success: true,
      range: windowMs ? rangeParam : 'all',
      count: clean.length,
      oldest,
      newest,
      hydratedFromGithub: historyHydratedFromGithub,
      history: clean
    });
    return;
  }

  // 8.0.1 Batch History Sync & Deduplication from ESP32-S3 CloudForwarder (POST /api/history/sync)
  if (req.method === 'POST' && pathname === '/api/history/sync') {
    try {
      const payload = await parseRequestBody(req);
      const rawList = Array.isArray(payload.records)
        ? payload.records.slice(0, 200)
        : (Array.isArray(payload) ? payload.slice(0, 200) : [payload]);

      const now = Date.now();
      let accepted = 0;
      let rejected = 0;
      const validPoints = [];

      for (const rec of rawList) {
        const pt = normalizeHistoryRecord(rec, now);
        if (pt) {
          validPoints.push(pt);
          accepted++;
        } else {
          rejected++;
        }
      }

      const db = readDb();
      if (validPoints.length > 0) {
        const merged = [...(db.history || []), ...validPoints];
        db.history = compactHistoryMultiRes(merged, now);
        writeDb(db);
        scheduleHistoryFlush(25000);
        broadcastSSE('history_updated', { historyCount: db.history.length, syncedCount: accepted });
      }

      sendJson(res, 200, {
        success: true,
        received: rawList.length,
        accepted,
        rejected,
        totalPoints: Array.isArray(db.history) ? db.history.length : 0
      });
    } catch (err) {
      sendJson(res, err.statusCode || 400, { success: false, error: err.message || 'Invalid JSON payload' });
    }
    return;
  }

  // 8.1 Clear All Graph History (DELETE /api/history or POST /api/history/clear)
  if ((req.method === 'DELETE' && pathname === '/api/history') || (req.method === 'POST' && pathname === '/api/history/clear')) {
    const db = readDb();
    const removedCount = Array.isArray(db.history) ? db.history.length : 0;
    db.history = [];
    writeDb(db);
    scheduleHistoryFlush(0, true);
    broadcastSSE('history_cleared', { removedCount, clearedAt: Date.now() });
    sendJson(res, 200, { success: true, removedCount, history: [] });
    return;
  }

  // 8.2 Clean Only Abnormal EMI Spike Points (POST /api/history/clean-spikes)
  if (req.method === 'POST' && pathname === '/api/history/clean-spikes') {
    const db = readDb();
    const before = Array.isArray(db.history) ? db.history.length : 0;
    db.history = sanitizeHistoryArray(db.history || []);
    const removedCount = before - db.history.length;
    writeDb(db);
    scheduleHistoryFlush(0, true);
    broadcastSSE('history_updated', { historyCount: db.history.length, removedCount });
    sendJson(res, 200, { success: true, before, after: db.history.length, removedCount });
    return;
  }

  // 9. Health Check
  if (req.method === 'GET' && pathname === '/api/health') {
    const db = ensureAppConfig(readDb());
    const activeSchedules = (db.schedules || []).filter(s => s && s.active !== false).length;
    const activeTimers = Object.keys(db.timers || {}).length;
    sendJson(res, 200, {
      status: 'alive',
      version: APP_VERSION,
      app: 'Smart Power IoT (PZEM-004T Fast SSE)',
      githubTwoWay: Boolean(BRIDGE_CFG.githubToken),
      s3Online: liveS3Status.online,
      sseClients: sseClients.size,
      historyPoints: Array.isArray(db.history) ? db.history.length : 0,
      historyHydrated: historyHydratedFromGithub,
      activeSchedules,
      activeTimers,
      nodeVersion: process.version,
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString()
    });
    return;
  }

  // -------------------------------------------------------------
  // IoT Endpoints: Instant Telemetry & Non-Blocking 2-Way Relay Control
  // -------------------------------------------------------------
  if (req.method === 'POST' && (pathname === '/api/esp32/telemetry' || pathname === '/api/telemetry')) {
    try {
      const payload = await parseRequestBody(req);
      const src = (payload && payload.data && typeof payload.data === 'object') ? payload.data : payload;
      const db = readDb();
      const now = Date.now();

      const incomingTelemetry = {
        voltage: src.voltage !== undefined ? Number(src.voltage) : db.telemetry.voltage,
        current: src.current !== undefined ? Number(src.current) : db.telemetry.current,
        power: src.power !== undefined ? Number(src.power) : db.telemetry.power,
        energy: src.energy !== undefined ? Number(src.energy) : db.telemetry.energy,
        frequency: src.frequency !== undefined ? Number(src.frequency) : db.telemetry.frequency,
        pf: src.pf !== undefined ? Number(src.pf) : db.telemetry.pf
      };

      const readingSane = isPzemReadingSane(incomingTelemetry);
      const rssiVal = src.rssi !== undefined ? src.rssi : payload.rssi;
      const uptimeVal = src.uptime_sec !== undefined ? src.uptime_sec : payload.uptime_sec;
      const pzemValidVal = src.pzem_valid !== undefined ? src.pzem_valid : payload.pzem_valid;
      if (readingSane) {
        db.telemetry = {
          ...incomingTelemetry,
          pzem_valid: pzemValidVal !== undefined ? Boolean(pzemValidVal) : true,
          rssi: rssiVal !== undefined ? Number(rssiVal) : db.telemetry.rssi,
          uptime_sec: uptimeVal !== undefined ? Number(uptimeVal) : db.telemetry.uptime_sec,
          timestamp: now
        };
      } else {
        console.warn(`[EMI-Filter] Rejected abnormal POST telemetry: V=${incomingTelemetry.voltage} A=${incomingTelemetry.current} W=${incomingTelemetry.power} kWh=${incomingTelemetry.energy} Hz=${incomingTelemetry.frequency} PF=${incomingTelemetry.pf}`);
        db.telemetry.rssi = rssiVal !== undefined ? Number(rssiVal) : db.telemetry.rssi;
        db.telemetry.uptime_sec = uptimeVal !== undefined ? Number(uptimeVal) : db.telemetry.uptime_sec;
        db.telemetry.timestamp = now;
      }

      db.device = db.device || {};
      db.device.lastSeen = now;
      db.device.ip = src.ip_address || payload.ip_address || req.socket.remoteAddress || req.headers['x-forwarded-for'];
      if (rssiVal !== undefined) db.device.rssi = Number(rssiVal);
      if (uptimeVal !== undefined) db.device.uptime_sec = Number(uptimeVal);
      if (payload.deviceId || payload.dev) db.device.id = payload.deviceId || payload.dev;

      if (readingSane) {
        appendHistoryPoint(db, {
          time: now,
          voltage: db.telemetry.voltage,
          current: db.telemetry.current,
          power: db.telemetry.power,
          energy: db.telemetry.energy,
          frequency: db.telemetry.frequency,
          pf: db.telemetry.pf
        }, 120000);
      }

      writeDb(db);
      broadcastStateUpdate(db);
      evaluateConnectivityWatchdog(db, now);
      evaluateServerAlerts(db.telemetry, db.targets);

      sendJson(res, 200, { success: true, connected: true, relays: db.relays });
    } catch (err) {
      sendJson(res, 400, { success: false, error: 'Invalid JSON payload' });
    }
    return;
  }

  // INSTANT 2-Way Relay Control (<15ms response, instant SSE broadcast to PC & iOS, async GitHub coalescing queue!)
  if (req.method === 'POST' && pathname === '/api/control') {
    try {
      const payload = await parseRequestBody(req);
      const db = readDb();
      db.relays = db.relays || { relay1: false, relay2: false, relay3: false, relay4: false };

      const ALLOWED_RELAYS = ['relay1', 'relay2', 'relay3', 'relay4'];
      const ALLOWED_META_KEYS = ['_hubUrl', '_subs', '_d', '_sync_test'];
      let relayChanged = false;
      if (payload.emergencyOff) {
        db.relays.relay1 = false;
        db.relays.relay2 = false;
        db.relays.relay3 = false;
        db.relays.relay4 = false;
        relayChanged = true;
      } else if (payload.relays && typeof payload.relays === 'object') {
        ALLOWED_RELAYS.forEach(k => {
          if (payload.relays[k] !== undefined) {
            db.relays[k] = Boolean(payload.relays[k]);
            relayChanged = true;
          }
        });
        // Preserve whitelisted cloud bridge metadata keys (_hubUrl, _subs, _d, _sync_test) without triggering relay sync
        ALLOWED_META_KEYS.forEach(k => {
          if (payload.relays[k] !== undefined) db.relays[k] = payload.relays[k];
        });
      } else if (payload.relay !== undefined && payload.state !== undefined) {
        if (!ALLOWED_RELAYS.includes(payload.relay)) {
          sendJson(res, 400, { success: false, error: 'Invalid relay key' });
          return;
        }
        db.relays[payload.relay] = Boolean(payload.state);
        relayChanged = true;
      }

      if (payload.mode === 'auto' || payload.mode === 'manual') {
        liveControlMode = payload.mode;
        relayChanged = true;
      }

      if (payload.relayNames && typeof payload.relayNames === 'object') {
        db.relayNames = { ...(db.relayNames || DEFAULT_RELAY_NAMES), ...payload.relayNames };
        scheduleConfigFlush(8000);
      }

      writeDb(db);

      if (relayChanged) {
        localMutationHoldUntil = Date.now() + 5500;
        // 1. Instantly sync ALL open PC & iOS screens in < 50ms via SSE!
        broadcastStateUpdate(db);
        // 2. Non-blocking coalesced commit to GitHub Cloud (no waiting!)
        scheduleGithubCommandPush(payload.emergencyOff ? 'EmergencyCutoff' : 'SmartPowerWebApp');
        // 3. Best-effort log to ESP32-S3
        forwardEventToS3(payload.emergencyOff ? 'emergency_cutoff' : 'webapp_control', db.relays, db.telemetry);
      }

      sendJson(res, 200, {
        success: true,
        relays: db.relays,
        controlMode: liveControlMode,
        relayNames: db.relayNames,
        githubSynced: Boolean(BRIDGE_CFG.githubToken)
      });
    } catch (err) {
      sendJson(res, 400, { success: false, error: 'Invalid JSON' });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/targets') {
    try {
      const payload = await parseRequestBody(req);
      const db = readDb();
      const prev = { ...DEFAULT_TARGETS, ...(db.targets || {}) };
      const numOrPrev = (val, fallback) => {
        if (val === undefined || val === null || val === '') return fallback;
        const n = Number(val);
        return Number.isFinite(n) ? n : fallback;
      };
      db.targets = {
        voltageMin: numOrPrev(payload.voltageMin, prev.voltageMin),
        voltageMax: numOrPrev(payload.voltageMax, prev.voltageMax),
        currentMax: numOrPrev(payload.currentMax, prev.currentMax),
        powerMax: numOrPrev(payload.powerMax, prev.powerMax),
        energyMax: numOrPrev(payload.energyMax, prev.energyMax),
        freqMin: numOrPrev(payload.freqMin, prev.freqMin),
        freqMax: numOrPrev(payload.freqMax, prev.freqMax),
        pfMin: numOrPrev(payload.pfMin, prev.pfMin),
        tariffRate: numOrPrev(payload.tariffRate, prev.tariffRate)
      };
      writeDb(db);
      scheduleConfigFlush(8000);
      broadcastStateUpdate(db);
      sendJson(res, 200, { success: true, targets: db.targets });
    } catch (err) {
      sendJson(res, err.statusCode || 400, { success: false, error: err.message });
    }
    return;
  }

  // -------------------------------------------------------------
  // v8.0 Production Endpoints: Schedules, Timers, Billing, Safety, Quiet Hours, Backup & Admin PIN
  // -------------------------------------------------------------
  if (req.method === 'GET' && pathname === '/api/schedules') {
    const db = ensureAppConfig(readDb());
    sendJson(res, 200, { success: true, schedules: db.schedules });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/schedules') {
    try {
      const payload = await parseRequestBody(req);
      const validRelays = ['relay1', 'relay2', 'relay3', 'relay4'];
      if (!validRelays.includes(payload.relay)) {
        sendJson(res, 400, { success: false, error: 'กรุณาระบุช่องรีเลย์ที่ถูกต้อง (relay1–relay4)' });
        return;
      }
      const startTime = normalizeHhmm(payload.startTime);
      const endTime = normalizeHhmm(payload.endTime);
      if (!startTime || !endTime || startTime === endTime) {
        sendJson(res, 400, { success: false, error: 'กรุณาระบุเวลาเปิดและเวลาปิดในรูปแบบ HH:MM ที่ต่างกัน' });
        return;
      }
      const days = Array.isArray(payload.days) && payload.days.length > 0
        ? [...new Set(payload.days.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort()
        : [0, 1, 2, 3, 4, 5, 6];
      const db = ensureAppConfig(readDb());
      const item = {
        id: crypto.randomUUID(),
        relay: payload.relay,
        startTime,
        endTime,
        days: days.length > 0 ? days : [0, 1, 2, 3, 4, 5, 6],
        active: payload.active !== false,
        label: String(payload.label || '').trim().slice(0, 60),
        createdAt: new Date().toISOString()
      };
      db.schedules.push(item);
      writeDb(db);
      scheduleConfigFlush(8000);
      broadcastStateUpdate(db);
      sendJson(res, 200, { success: true, schedule: item, schedules: db.schedules });
    } catch (err) {
      sendJson(res, err.statusCode || 400, { success: false, error: err.message });
    }
    return;
  }

  if (pathname.startsWith('/api/schedules/') && (req.method === 'PATCH' || req.method === 'DELETE')) {
    let id;
    try {
      id = decodeURIComponent(pathname.replace('/api/schedules/', ''));
    } catch (_) {
      sendJson(res, 400, { success: false, error: 'Invalid URI encoding' });
      return;
    }
    try {
      const db = ensureAppConfig(readDb());
      const idx = db.schedules.findIndex(s => s && s.id === id);
      if (idx === -1) {
        sendJson(res, 404, { success: false, error: 'ไม่พบตารางเวลาที่ระบุ' });
        return;
      }
      if (req.method === 'DELETE') {
        db.schedules.splice(idx, 1);
        writeDb(db);
        scheduleConfigFlush(8000);
        broadcastStateUpdate(db);
        sendJson(res, 200, { success: true, removed: true, schedules: db.schedules });
        return;
      }
      const payload = await parseRequestBody(req);
      const cur = db.schedules[idx];
      const validRelays = ['relay1', 'relay2', 'relay3', 'relay4'];
      if (payload.relay !== undefined && validRelays.includes(payload.relay)) cur.relay = payload.relay;
      if (payload.startTime !== undefined) {
        const norm = normalizeHhmm(payload.startTime);
        if (!norm) { sendJson(res, 400, { success: false, error: 'รูปแบบ startTime ไม่ถูกต้อง' }); return; }
        cur.startTime = norm;
      }
      if (payload.endTime !== undefined) {
        const norm = normalizeHhmm(payload.endTime);
        if (!norm) { sendJson(res, 400, { success: false, error: 'รูปแบบ endTime ไม่ถูกต้อง' }); return; }
        cur.endTime = norm;
      }
      if (cur.startTime === cur.endTime) {
        sendJson(res, 400, { success: false, error: 'เวลาเปิดและเวลาปิดต้องไม่เท่ากัน' });
        return;
      }
      if (Array.isArray(payload.days)) {
        const cleanDays = [...new Set(payload.days.map(Number).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
        if (cleanDays.length > 0) cur.days = cleanDays;
      }
      if (typeof payload.active === 'boolean') cur.active = payload.active;
      if (typeof payload.label === 'string') cur.label = payload.label.trim().slice(0, 60);
      cur.updatedAt = new Date().toISOString();
      writeDb(db);
      scheduleConfigFlush(8000);
      broadcastStateUpdate(db);
      sendJson(res, 200, { success: true, schedule: cur, schedules: db.schedules });
    } catch (err) {
      sendJson(res, err.statusCode || 400, { success: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/timers') {
    try {
      const payload = await parseRequestBody(req);
      const validRelays = ['relay1', 'relay2', 'relay3', 'relay4'];
      if (!validRelays.includes(payload.relay)) {
        sendJson(res, 400, { success: false, error: 'กรุณาระบุช่องรีเลย์ที่ถูกต้อง (relay1–relay4)' });
        return;
      }
      const db = ensureAppConfig(readDb());
      if (payload.cancel === true) {
        delete db.timers[payload.relay];
        writeDb(db);
        scheduleConfigFlush(8000);
        broadcastStateUpdate(db);
        sendJson(res, 200, { success: true, cancelled: true, timers: db.timers });
        return;
      }
      const durationSec = Math.floor(Number(payload.durationSec));
      if (!Number.isFinite(durationSec) || durationSec < 10 || durationSec > 86400) {
        sendJson(res, 400, { success: false, error: 'ระยะเวลานับถอยหลังต้องอยู่ระหว่าง 10 วินาที ถึง 24 ชั่วโมง' });
        return;
      }
      const targetState = payload.targetState !== undefined ? Boolean(payload.targetState) : Boolean(payload.action);
      const now = Date.now();
      const timerObj = {
        relay: payload.relay,
        targetState,
        executeAt: now + durationSec * 1000,
        durationSec,
        createdAt: now
      };
      db.timers[payload.relay] = timerObj;
      writeDb(db);
      scheduleConfigFlush(8000);
      broadcastStateUpdate(db);
      sendJson(res, 200, { success: true, timer: timerObj, timers: db.timers });
    } catch (err) {
      sendJson(res, err.statusCode || 400, { success: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/billing') {
    try {
      const payload = await parseRequestBody(req);
      const db = ensureAppConfig(readDb());
      const cur = db.billing;
      if (payload.mode === 'flat' || payload.mode === 'pea') cur.mode = payload.mode;
      if (payload.tariffRate !== undefined && Number.isFinite(Number(payload.tariffRate)) && Number(payload.tariffRate) >= 0) {
        cur.tariffRate = Number(payload.tariffRate);
        db.targets = { ...DEFAULT_TARGETS, ...(db.targets || {}), tariffRate: cur.tariffRate };
      }
      if (payload.ftRate !== undefined && Number.isFinite(Number(payload.ftRate))) {
        cur.ftRate = Number(payload.ftRate);
      }
      if (payload.billingDay !== undefined && Number.isFinite(Number(payload.billingDay))) {
        cur.billingDay = Math.min(28, Math.max(1, Math.floor(Number(payload.billingDay))));
      }
      if (payload.baselineKwh !== undefined && Number.isFinite(Number(payload.baselineKwh)) && Number(payload.baselineKwh) >= 0) {
        cur.baselineKwh = Number(payload.baselineKwh);
        cur.baselineSetAt = Date.now();
      }
      if (payload.resetBaseline === true) {
        cur.baselineKwh = Number(db.telemetry?.energy || 0);
        cur.baselineSetAt = Date.now();
      }
      writeDb(db);
      scheduleConfigFlush(8000);
      broadcastStateUpdate(db);
      sendJson(res, 200, { success: true, billing: db.billing, targets: db.targets });
    } catch (err) {
      sendJson(res, err.statusCode || 400, { success: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/safety') {
    try {
      const payload = await parseRequestBody(req);
      const db = ensureAppConfig(readDb());
      if (typeof payload.autoCutoffEnabled === 'boolean') {
        db.safety.autoCutoffEnabled = payload.autoCutoffEnabled;
      }
      if (payload.autoCutoffDelaySec !== undefined && Number.isFinite(Number(payload.autoCutoffDelaySec))) {
        db.safety.autoCutoffDelaySec = Math.min(300, Math.max(5, Math.floor(Number(payload.autoCutoffDelaySec))));
      }
      writeDb(db);
      scheduleConfigFlush(8000);
      broadcastStateUpdate(db);
      sendJson(res, 200, { success: true, safety: db.safety });
    } catch (err) {
      sendJson(res, err.statusCode || 400, { success: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/quiet-hours') {
    try {
      const payload = await parseRequestBody(req);
      const db = ensureAppConfig(readDb());
      if (typeof payload.enabled === 'boolean') db.quietHours.enabled = payload.enabled;
      if (payload.start !== undefined) {
        const norm = normalizeHhmm(payload.start);
        if (!norm) { sendJson(res, 400, { success: false, error: 'รูปแบบเวลาเริ่มต้นไม่ถูกต้อง (HH:MM)' }); return; }
        db.quietHours.start = norm;
      }
      if (payload.end !== undefined) {
        const norm = normalizeHhmm(payload.end);
        if (!norm) { sendJson(res, 400, { success: false, error: 'รูปแบบเวลาสิ้นสุดไม่ถูกต้อง (HH:MM)' }); return; }
        db.quietHours.end = norm;
      }
      if (typeof payload.allowCritical === 'boolean') db.quietHours.allowCritical = payload.allowCritical;
      writeDb(db);
      scheduleConfigFlush(8000);
      broadcastStateUpdate(db);
      sendJson(res, 200, { success: true, quietHours: db.quietHours });
    } catch (err) {
      sendJson(res, err.statusCode || 400, { success: false, error: err.message });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/settings/backup') {
    const db = ensureAppConfig(readDb());
    sendJson(res, 200, {
      success: true,
      version: APP_VERSION,
      exportedAt: new Date().toISOString(),
      settings: {
        relayNames: db.relayNames || DEFAULT_RELAY_NAMES,
        targets: { ...DEFAULT_TARGETS, ...(db.targets || {}) },
        schedules: db.schedules,
        billing: db.billing,
        safety: db.safety,
        quietHours: db.quietHours
      }
    });
    return;
  }

  if (req.method === 'POST' && pathname === '/api/settings/backup') {
    try {
      const payload = await parseRequestBody(req);
      const src = (payload && payload.settings && typeof payload.settings === 'object') ? payload.settings : payload;
      const db = ensureAppConfig(readDb());
      if (src.relayNames && typeof src.relayNames === 'object') {
        db.relayNames = { ...DEFAULT_RELAY_NAMES, ...src.relayNames };
      }
      if (src.targets && typeof src.targets === 'object') {
        const merged = { ...DEFAULT_TARGETS, ...(db.targets || {}) };
        for (const k of Object.keys(DEFAULT_TARGETS)) {
          if (src.targets[k] !== undefined && Number.isFinite(Number(src.targets[k]))) {
            merged[k] = Number(src.targets[k]);
          }
        }
        db.targets = merged;
      }
      if (Array.isArray(src.schedules)) {
        db.schedules = src.schedules.filter(s => s && ['relay1', 'relay2', 'relay3', 'relay4'].includes(s.relay) && normalizeHhmm(s.startTime) && normalizeHhmm(s.endTime));
      }
      if (src.billing && typeof src.billing === 'object') {
        db.billing = { ...DEFAULT_BILLING, ...db.billing, ...src.billing };
      }
      if (src.safety && typeof src.safety === 'object') {
        db.safety = { ...DEFAULT_SAFETY, ...db.safety, ...src.safety };
      }
      if (src.quietHours && typeof src.quietHours === 'object') {
        db.quietHours = { ...DEFAULT_QUIET_HOURS, ...db.quietHours, ...src.quietHours };
      }
      writeDb(db);
      scheduleConfigFlush(2000);
      broadcastStateUpdate(db);
      sendJson(res, 200, {
        success: true,
        restored: true,
        settings: {
          relayNames: db.relayNames,
          targets: db.targets,
          schedules: db.schedules,
          billing: db.billing,
          safety: db.safety,
          quietHours: db.quietHours
        }
      });
    } catch (err) {
      sendJson(res, err.statusCode || 400, { success: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/admin/verify') {
    try {
      const payload = await parseRequestBody(req);
      const db = readDb();
      if (verifyAdminPin(payload.pin, db)) {
        sendJson(res, 200, { success: true, valid: true });
      } else {
        sendJson(res, 401, { success: false, valid: false, error: 'รหัส PIN ไม่ถูกต้อง' });
      }
    } catch (err) {
      sendJson(res, err.statusCode || 400, { success: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/admin/pin') {
    try {
      const payload = await parseRequestBody(req);
      const db = readDb();
      if (!verifyAdminPin(payload.currentPin, db)) {
        sendJson(res, 401, { success: false, error: 'รหัส PIN เดิมไม่ถูกต้อง' });
        return;
      }
      const newPin = String(payload.newPin || '').trim();
      if (newPin.length < 4 || newPin.length > 32) {
        sendJson(res, 400, { success: false, error: 'รหัส PIN ใหม่ต้องยาว 4–32 ตัวอักษร' });
        return;
      }
      db.adminPinHash = hashPin(newPin);
      writeDb(db);
      sendJson(res, 200, { success: true, updated: true });
    } catch (err) {
      sendJson(res, err.statusCode || 400, { success: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/simulate') {
    try {
      const payload = await parseRequestBody(req);
      const db = readDb();
      const now = Date.now();
      const prev = db.telemetry || {};
      const voltage = payload.voltage !== undefined ? Number(payload.voltage) : (prev.voltage ?? 232.4);
      const current = payload.current !== undefined ? Number(payload.current) : (prev.current ?? 1.852);
      const pf = payload.pf !== undefined ? Number(payload.pf) : (prev.pf ?? 0.98);
      const power = payload.power !== undefined ? Number(payload.power) : Number((voltage * current * pf).toFixed(1));
      const energy = payload.energy !== undefined ? Number(payload.energy) : Number(((prev.energy ?? 1.240) + 0.002).toFixed(3));
      const frequency = payload.frequency !== undefined ? Number(payload.frequency) : (prev.frequency ?? 50.0);

      db.telemetry = {
        voltage, current, power, energy, frequency, pf,
        pzem_valid: true, rssi: -58, uptime_sec: Math.floor(process.uptime()), timestamp: now
      };
      db.device = db.device || {};
      db.device.lastSeen = now;
      db.device.ip = '127.0.0.1 (Simulator)';
      db.device.name = 'ESP32 + PZEM-004T (Simulated)';

      db.history = db.history || [];
      db.history.push({ time: now, voltage, current, power, energy, frequency, pf });
      if (db.history.length > 1500) db.history.shift();

      writeDb(db);
      broadcastStateUpdate(db);
      evaluateConnectivityWatchdog(db, now);
      evaluateServerAlerts(db.telemetry, db.targets);
      sendJson(res, 200, { success: true, telemetry: db.telemetry, online: true });
    } catch (err) {
      sendJson(res, 400, { success: false, error: err.message });
    }
    return;
  }

  if (req.method === 'POST' && pathname === '/api/history/seed-demo') {
    try {
      const parsed = await parseRequestBody(req);
      const rawDays = Number(parsed.days);
      const days = Math.min(90, Math.max(1, Number.isFinite(rawDays) ? Math.floor(rawDays) : 7));
      const db = readDb();
      const now = Date.now();
      const generated = [];
      const stepHours = days <= 7 ? 2 : 4;
      const totalSteps = Math.floor((days * 24) / stepHours);

      let cumulativeEnergy = 0.5;
      for (let i = totalSteps; i >= 0; i--) {
        const t = now - (i * stepHours * 3600 * 1000);
        const hour = new Date(t).getHours();
        const isPeak = (hour >= 10 && hour <= 16) || (hour >= 19 && hour <= 23);
        const voltage = Number((231 + Math.sin(hour / 3.5) * 4.5 + (Math.random() * 2 - 1)).toFixed(1));
        const current = Number(((isPeak ? 3.2 : 0.85) + Math.random() * 1.4).toFixed(3));
        const pf = Number((isPeak ? 0.94 + Math.random() * 0.05 : 0.86 + Math.random() * 0.08).toFixed(2));
        const power = Number((voltage * current * pf).toFixed(1));
        const frequency = Number((49.9 + Math.random() * 0.2).toFixed(1));
        cumulativeEnergy = Number((cumulativeEnergy + (power / 1000) * stepHours).toFixed(3));
        generated.push({ time: t, voltage, current, power, energy: cumulativeEnergy, frequency, pf });
      }

      db.history = generated;
      writeDb(db);
      sendJson(res, 200, { success: true, pointsCount: generated.length, history: generated });
    } catch (err) {
      sendJson(res, 500, { success: false, error: err.message });
    }
    return;
  }

  if (req.method === 'GET' && pathname === '/api/export/csv') {
    const db = readDb();
    const rangeParam = (url.searchParams.get('range') || 'all').toLowerCase();
    const rangeMsMap = {
      '24h': 24 * 3600 * 1000,
      '7d': 7 * 24 * 3600 * 1000,
      '30d': 30 * 24 * 3600 * 1000
    };
    const windowMs = rangeMsMap[rangeParam] || null;
    const cutoff = windowMs ? (Date.now() - windowMs) : 0;
    const history = sanitizeHistoryArray(db.history || []).filter(h => h.time >= cutoff);
    let csv = '\uFEFFTimestamp,Date,Time,Voltage(V),Current(A),Power(W),Energy(kWh),Frequency(Hz),PowerFactor(PF)\n';
    history.forEach(h => {
      const d = new Date(h.time);
      csv += `${h.time},"${d.toLocaleDateString('th-TH', { timeZone: 'Asia/Bangkok' })}","${d.toLocaleTimeString('th-TH', { timeZone: 'Asia/Bangkok' })}",${h.voltage ?? ''},${h.current ?? ''},${h.power ?? ''},${h.energy ?? ''},${h.frequency ?? ''},${h.pf ?? ''}\n`;
    });

    const suffix = windowMs ? rangeParam : 'all';
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=UTF-8',
      'Content-Disposition': `attachment; filename="pzem004t-power-${suffix}-${Date.now()}.csv"`
    });
    res.end(csv);
    return;
  }

  // Static File Serving (Allowlisted public assets only — blocks .env*, data/, src/, server.js, path traversal)
  let reqPath;
  try {
    reqPath = decodeURIComponent(pathname);
  } catch (_) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=UTF-8' });
    res.end('400 Bad Request');
    return;
  }

  if (reqPath === '/' || reqPath === '') reqPath = '/index.html';
  else if (reqPath === '/admin' || reqPath === '/admin.html') reqPath = '/admin.html';

  const normalizedPosix = path.posix.normalize(reqPath.replace(/\\/g, '/'));
  const ALLOWED_STATIC_FILES = new Set(['/index.html', '/admin.html', '/sw.js', '/manifest.webmanifest']);
  const ALLOWED_STATIC_PREFIXES = ['/css/', '/js/', '/sdk/', '/assets/', '/icons/'];
  const isAllowedStatic =
    !normalizedPosix.includes('..') &&
    (ALLOWED_STATIC_FILES.has(normalizedPosix) ||
      ALLOWED_STATIC_PREFIXES.some(prefix => normalizedPosix.startsWith(prefix)));

  if (!isAllowedStatic) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=UTF-8' });
    res.end('403 Forbidden');
    return;
  }

  const rootResolved = path.resolve(__dirname);
  const filePath = path.resolve(rootResolved, '.' + normalizedPosix);
  if (!filePath.startsWith(rootResolved + path.sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=UTF-8' });
    res.end('403 Forbidden');
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(err.code === 'ENOENT' ? 404 : 500, { 'Content-Type': 'text/plain; charset=UTF-8' });
      res.end(err.code === 'ENOENT' ? '404 Not Found' : '500 Server Error: ' + err.code);
    } else {
      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': (ext === '.html' || ext === '.js' || ext === '.json' || ext === '.css') ? 'no-cache, no-store, must-revalidate' : 'public, max-age=3600'
      });
      res.end(content);
    }
  });
});

// -------------------------------------------------------------
// ULTRA-FAST GITHUB POLLER (2.5s ETag Conditional Requests — 0 quota on 304!)
// -------------------------------------------------------------
function startGitHubTelemetryPoller() {
  const pollGithub = async () => {
    if (githubWriteInFlight || githubWritePending || githubPollInFlight) return;
    if (Date.now() < githubBackoffUntil) return;
    githubPollInFlight = true;
    try {
      const fetched = await fetchGithubStateFile(true);
      if (!fetched || fetched.notModified || !fetched.state) return;

      const { state } = fetched;
      const t = state.telemetry || {};
      const now = Date.now();

      if (state.display) {
        liveDisplayStatus = state.display;
      }

      const remoteTs = t.last_seen || (state.meta && state.meta.updated_at) || null;
      const remoteMs = remoteTs ? new Date(remoteTs).getTime() : now;
      const isFresh = !Number.isNaN(remoteMs) && (now - remoteMs < 180000);
      lastGithubUpdatedAt = remoteTs;

      const db = readDb();
      const hasPzem = t.voltage !== undefined && t.voltage !== null;
      const candidateTelemetry = {
        voltage: hasPzem ? Number(t.voltage) : null,
        current: (t.current !== undefined && t.current !== null) ? Number(t.current) : null,
        power: (t.power !== undefined && t.power !== null) ? Number(t.power) : null,
        energy: (t.energy !== undefined && t.energy !== null) ? Number(t.energy) : null,
        frequency: (t.frequency !== undefined && t.frequency !== null) ? Number(t.frequency) : null,
        pf: (t.pf !== undefined && t.pf !== null) ? Number(t.pf) : null,
        pzem_valid: hasPzem ? (t.pzem_valid !== undefined ? Boolean(t.pzem_valid) : true) : false,
        rssi: t.rssi !== undefined ? Number(t.rssi) : db.telemetry.rssi,
        uptime_sec: t.uptime_sec !== undefined ? Number(t.uptime_sec) : db.telemetry.uptime_sec,
        timestamp: !Number.isNaN(remoteMs) ? remoteMs : now
      };

      const isSane = !hasPzem || isPzemReadingSane(candidateTelemetry);
      if (isSane) {
        db.telemetry = candidateTelemetry;
      } else {
        console.warn('[PZEM Guard] ⚠️ Rejected corrupted GitHub telemetry spike:', JSON.stringify(candidateTelemetry));
        db.telemetry.rssi = candidateTelemetry.rssi;
        db.telemetry.uptime_sec = candidateTelemetry.uptime_sec;
        db.telemetry.timestamp = candidateTelemetry.timestamp;
      }

      // Respect local Mutation Hold Guard so recent WebApp clicks are never reverted by an older GitHub snapshot
      if (state.commands && now > localMutationHoldUntil) {
        if (state.commands.relay1 !== undefined) db.relays.relay1 = Boolean(state.commands.relay1);
        if (state.commands.relay2 !== undefined) db.relays.relay2 = Boolean(state.commands.relay2);
        if (state.commands.relay3 !== undefined) db.relays.relay3 = Boolean(state.commands.relay3);
        if (state.commands.relay4 !== undefined) db.relays.relay4 = Boolean(state.commands.relay4);
        if (state.commands.mode) liveControlMode = state.commands.mode;
      }

      db.device = db.device || {};
      db.device.id = 'esp32-relay-x4';
      db.device.name = 'บอร์ด ESP32 Relay + PZEM-004T';
      db.device.lastSeen = !Number.isNaN(remoteMs) ? remoteMs : now;
      if (t.ip_address) db.device.ip = t.ip_address;
      if (t.rssi !== undefined) db.device.rssi = Number(t.rssi);
      if (t.uptime_sec !== undefined) db.device.uptime_sec = Number(t.uptime_sec);

      db.history = sanitizeHistoryArray(db.history || []);
      // บันทึกประวัติจาก GitHub เฉพาะเมื่อข้อมูลยังสดใหม่ (isFresh) ป้องกันการนำค่าเก่าตอนบอร์ดออฟไลน์มาบันทึกซ้ำเป็นจุดผี
      if (isFresh && isSane && hasPzem && (Number(t.voltage) > 0 || db.telemetry.pzem_valid)) {
        appendHistoryPoint(db, {
          time: !Number.isNaN(remoteMs) ? remoteMs : now,
          voltage: db.telemetry.voltage,
          current: db.telemetry.current,
          power: db.telemetry.power,
          energy: db.telemetry.energy,
          frequency: db.telemetry.frequency,
          pf: db.telemetry.pf
        }, 120000);
      }

      writeDb(db);
      // Immediately push update over SSE to all connected PC & iOS devices!
      broadcastStateUpdate(db);
      evaluateConnectivityWatchdog(db, now);

      if (isFresh) {
        evaluateServerAlerts(db.telemetry, db.targets);
      }
    } catch (_) {
    } finally {
      githubPollInFlight = false;
    }
  };

  setTimeout(pollGithub, 800);
  setInterval(pollGithub, 2500);
}

function startS3LocalServerSync() {
  if (!BRIDGE_CFG.s3ServerUrl || process.env.RENDER || process.env.RENDER_EXTERNAL_URL) return;

  const syncS3 = async () => {
    if (s3SyncInFlight) return;
    s3SyncInFlight = true;
    try {
      const hRes = await fetchWithTimeout(`${BRIDGE_CFG.s3ServerUrl}/api/v1/health`, { cache: 'no-store' }, 2500);

      if (hRes.ok) {
        const h = await hRes.json();
        liveS3Status = {
          online: true,
          ip: h.ip || '192.168.1.200',
          rssi: h.rssi ?? null,
          ingested: h.ingested ?? 0,
          written: h.written ?? 0,
          flash_used: h.flash_used ?? 0,
          flash_total: h.flash_total ?? 0,
          uptime_ms: h.uptime_ms ?? 0,
          cloud_sent: h.cloud_sent ?? 0,
          lastChecked: Date.now()
        };

        const rRes = await fetchWithTimeout(`${BRIDGE_CFG.s3ServerUrl}/api/v1/recent?limit=500`, {
          headers: { 'X-API-Key': BRIDGE_CFG.s3ApiKey },
          cache: 'no-store'
        }, 8000);
        if (rRes.ok) {
          const rData = await rRes.json();
          if (Array.isArray(rData.records) && rData.records.length > 0) {
            const db = readDb();
            const merged = [...(db.history || [])];
            let added = 0;

            for (const rec of rData.records) {
              if (!rec || !rec.ts || !rec.data) continue;
              const tsMs = rec.ts > 1e12 ? rec.ts : rec.ts * 1000;
              const hasRealPzem = rec.data.voltage !== undefined && (Number(rec.data.voltage) > 0 || rec.data.pzem_valid === true) && isPzemReadingSane(rec.data);
              if (hasRealPzem) {
                merged.push({
                  time: tsMs,
                  voltage: Number(rec.data.voltage || 0),
                  current: Number(rec.data.current || 0),
                  power: Number(rec.data.power || 0),
                  energy: Number(rec.data.energy || 0),
                  frequency: Number(rec.data.frequency || 0),
                  pf: Number(rec.data.pf || 0)
                });
                added++;
              }
            }

            if (added > 0) {
              db.history = compactHistoryMultiRes(merged, Date.now());
              writeDb(db);
            }
          }
        }

        // ดึงข้อมูลย้อนหลังระยะยาว (7 วัน / 30 วัน) จากไฟล์ LittleFS (.ndjson) ในบอร์ด ESP32-S3 อัตโนมัติทุก 10 นาที
        if (!lastS3FileBackfill || (Date.now() - lastS3FileBackfill >= 10 * 60 * 1000)) {
          lastS3FileBackfill = Date.now();
          try {
            const fRes = await fetchWithTimeout(`${BRIDGE_CFG.s3ServerUrl}/api/v1/files`, {
              headers: { 'X-API-Key': BRIDGE_CFG.s3ApiKey },
              cache: 'no-store'
            }, 8000);
            if (fRes.ok) {
              const fJson = await fRes.json();
              const files = Array.isArray(fJson.files) ? fJson.files : (Array.isArray(fJson) ? fJson : []);
              const ndjsonFiles = files
                .map(f => typeof f === 'string' ? f : (f.name || f.file || ''))
                .filter(name => name.endsWith('.ndjson') && !name.includes('unsynced'))
                .sort()
                .slice(-2); // ดึง 2 เดือนล่าสุด (ครอบคลุมเต็ม 30 วัน)

              if (ndjsonFiles.length > 0) {
                const db = readDb();
                const merged = [...(db.history || [])];
                let imported = 0;

                for (const fname of ndjsonFiles) {
                  const expRes = await fetchWithTimeout(`${BRIDGE_CFG.s3ServerUrl}/api/v1/export?file=${encodeURIComponent(fname)}`, {
                    headers: { 'X-API-Key': BRIDGE_CFG.s3ApiKey },
                    cache: 'no-store'
                  }, 15000);
                  if (!expRes.ok) continue;
                  const text = await expRes.text();
                  const lines = text.split('\n');
                  for (const line of lines) {
                    if (!line || line[0] !== '{') continue;
                    try {
                      const rec = JSON.parse(line);
                      if (!rec || !rec.ts || !rec.data) continue;
                      const tsMs = rec.ts > 1e12 ? rec.ts : rec.ts * 1000;
                      const hasRealPzem = rec.data.voltage !== undefined && (Number(rec.data.voltage) > 0 || rec.data.pzem_valid === true) && isPzemReadingSane(rec.data);
                      if (hasRealPzem) {
                        merged.push({
                          time: tsMs,
                          voltage: Number(rec.data.voltage || 0),
                          current: Number(rec.data.current || 0),
                          power: Number(rec.data.power || 0),
                          energy: Number(rec.data.energy || 0),
                          frequency: Number(rec.data.frequency || 0),
                          pf: Number(rec.data.pf || 0)
                        });
                        imported++;
                      }
                    } catch (_) {}
                  }
                }

                if (imported > 0) {
                  db.history = compactHistoryMultiRes(merged, Date.now());
                  writeDb(db);
                  scheduleHistoryFlush(5000);
                  broadcastStateUpdate(db);
                  console.log(`[ESP32-S3 Backfill] ✅ นำเข้าข้อมูลย้อนหลังจาก LittleFS (${ndjsonFiles.join(', ')}) จำนวน ${imported} รายการ -> คงเหลือหลังบีบอัด ${db.history.length} จุด`);
                }
              }
            }
          } catch (_) {}
        }
      } else {
        liveS3Status.online = false;
      }
    } catch (_) {
      liveS3Status.online = false;
    } finally {
      s3SyncInFlight = false;
    }
  };

  setTimeout(syncS3, 1500);
  setInterval(syncS3, 15000);
}

async function publishTunnelUrlToCloud(tunnelUrl) {
  if (!tunnelUrl) return;
  try {
    await fetch(`${CLOUD_RENDER_URL}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relays: { _hubUrl: tunnelUrl } })
    });
  } catch (_) {}
}

function startAutoTunnel() {
  if (process.env.RENDER || process.env.RENDER_EXTERNAL_URL) return;
  const cfPath = 'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe';
  const cmd = fs.existsSync(cfPath) ? cfPath : 'cloudflared';

  try {
    const tunnelProc = spawn(cmd, ['tunnel', '--url', `http://localhost:${PORT}`], { windowsHide: true });
    const handleOutput = (data) => {
      const text = data.toString();
      const match = text.match(/https:\/\/[-a-z0-9]+\.trycloudflare\.com/i);
      if (match && match[0] !== activeTunnelUrl) {
        activeTunnelUrl = match[0];
        console.log(`🌐 ลิงก์ HTTPS Tunnel พร้อมใช้งาน: ${activeTunnelUrl}`);
        broadcastSSE('tunnel_updated', { tunnelUrl: activeTunnelUrl });
        publishTunnelUrlToCloud(activeTunnelUrl);
      }
    };
    tunnelProc.stdout.on('data', handleOutput);
    tunnelProc.stderr.on('data', handleOutput);
    tunnelProc.on('close', () => setTimeout(startAutoTunnel, 5000));
    tunnelProc.on('error', () => {});
  } catch (_) {}
}

const processedCloudNotifIds = new Set();
let initialCloudWatchDone = false;

function decodeCompactCloudDevices(str) {
  if (!str || typeof str !== 'string') return [];
  return str.split(';').map(part => {
    const [id, deviceName, en, appId] = part.split('~');
    if (!id) return null;
    return { id, deviceName: deviceName || 'อุปกรณ์ Web App', enabled: en !== '0', appId: appId || '*' };
  }).filter(Boolean);
}

function startCloudBridgeWatcher() {
  if (process.env.RENDER || process.env.RENDER_EXTERNAL_URL) return;
  const pollCloud = async () => {
    try {
      const res = await fetchWithTimeout(`${CLOUD_RENDER_URL}/api/status`, { cache: 'no-store' }, 8000);
      if (!res.ok) return;
      const data = await res.json();

      if (activeTunnelUrl && (!data.relays || data.relays._hubUrl !== activeTunnelUrl)) {
        publishTunnelUrlToCloud(activeTunnelUrl);
      }

      if (data.relays && data.relays._subs && typeof data.relays._subs === 'object') {
        const compactList = decodeCompactCloudDevices(data.relays._d || '');
        for (const [devId, subObj] of Object.entries(data.relays._subs)) {
          if (subObj && subObj.endpoint) {
            const meta = compactList.find(d => d.id === devId) || {};
            try {
              const rec = notifyEngine.registerSubscription({
                id: devId, subscription: subObj, appId: meta.appId || '*', deviceName: meta.deviceName || 'Mobile Device'
              });
              if (typeof meta.enabled === 'boolean' && rec.enabled !== meta.enabled) {
                notifyEngine.updateDevice(rec.id, { enabled: meta.enabled });
              }
            } catch (_) {}
          }
        }
      }

      const cloudMessages = Array.isArray(data.messages) ? data.messages : (Array.isArray(data.notifications) ? data.notifications : null);
      if (cloudMessages) {
        for (const n of cloudMessages) {
          if (!n || !n.id) continue;
          if (!initialCloudWatchDone) { processedCloudNotifIds.add(n.id); continue; }
          if (!processedCloudNotifIds.has(n.id)) {
            processedCloudNotifIds.add(n.id);
            const rawBody = String(n.desc || n.body || '');
            const match = rawBody.match(/\s*#tgt:([a-zA-Z0-9_-]+)/);
            const targetDeviceId = n.targetDeviceId || (match ? match[1] : null);
            const cleanBody = rawBody.replace(/\s*#tgt:[a-zA-Z0-9_-]+/g, '').trim();

            await notifyEngine.sendNotification({
              appId: 'my-webapp', appName: 'Smart Power',
              title: n.title || 'แจ้งเตือนใหม่', body: cleanBody,
              url: './index.html?tab=notif', targetDeviceId, priority: 'high'
            }).catch(() => {});
          }
        }
        initialCloudWatchDone = true;
      }
    } catch (_) {}
  };
  setTimeout(pollCloud, 1500);
  setInterval(pollCloud, 5000);
}

// -------------------------------------------------------------
// 24/7 DEVICE ONLINE / OFFLINE CONNECTIVITY WATCHDOG (2-Stage Anti-Flapping)
// -------------------------------------------------------------
function evaluateConnectivityWatchdog(db, now = Date.now()) {
  if (!db || !db.device || !db.device.lastSeen) return;
  const lastSeenMs = Number(db.device.lastSeen);
  if (!Number.isFinite(lastSeenMs) || lastSeenMs <= 0) return;

  const ageMs = now - lastSeenMs;
  const isNowOnline = ageMs < ONLINE_TIMEOUT_MS;

  if (!isNowOnline) {
    // Stage 1 (>= 5 min): UI shows Offline + zeroed live display telemetry
    const stateChanged = db.device.lastKnownOnline !== false;
    const hasNonZeroLive = Boolean(
      db.telemetry &&
      (Number(db.telemetry.voltage) > 0 || Number(db.telemetry.power) > 0 || Number(db.telemetry.current) > 0)
    );

    // Reset any partial recovery counter while offline
    if (db.device.recoveryFirstSeenAt || db.device.recoveryBeatCount) {
      db.device.recoveryFirstSeenAt = 0;
      db.device.recoveryBeatCount = 0;
      db.device.recoveryLastBeatTs = 0;
    }

    let dbModified = false;
    if (stateChanged || hasNonZeroLive) {
      db.device.lastKnownOnline = false;
      // Zero out live display telemetry while preserving cumulative kWh energy
      db.telemetry = {
        ...(db.telemetry || {}),
        voltage: 0,
        current: 0,
        power: 0,
        frequency: 0,
        pf: 0,
        pzem_valid: false
      };
      dbModified = true;
    }

    // Stage 2 (>= 7 min): Confirmed offline — log persistent 0-point + send high-priority Push (10m cooldown)
    const isConfirmedOffline = ageMs >= OFFLINE_ALERT_GRACE_MS;
    if (isConfirmedOffline) {
      const offlineTs = Math.min(now, lastSeenMs + ONLINE_TIMEOUT_MS);
      db.history = Array.isArray(db.history) ? db.history : [];
      const lastHist = db.history.length > 0 ? db.history[db.history.length - 1] : null;
      const alreadyLoggedZero = Boolean(
        lastHist &&
        Number(lastHist.voltage) === 0 &&
        Number(lastHist.power) === 0 &&
        Number(lastHist.current) === 0 &&
        Math.abs(Number(lastHist.time) - offlineTs) < 180000
      );

      if (!alreadyLoggedZero && offlineTs >= MIN_VALID_EPOCH_MS) {
        db.history.push({
          time: offlineTs,
          voltage: 0,
          current: 0,
          power: 0,
          energy: Number(db.telemetry.energy || 0),
          frequency: 0,
          pf: 0
        });
        if (db.history.length > 1100) {
          db.history = compactHistoryMultiRes(db.history, now);
        }
        historyDirty = true;
        scheduleHistoryFlush(25000);
        dbModified = true;
      }

      const lastAlertAt = Number(db.device.lastConnAlertAt || 0);
      const cooldownPassed = (now - lastAlertAt) >= CONN_ALERT_COOLDOWN_MS;
      const shouldAlertOffline =
        db.device.offlineAlertSentForLastSeen !== lastSeenMs &&
        ageMs < 24 * 3600 * 1000 &&
        cooldownPassed;

      if (shouldAlertOffline) {
        db.device.offlineAlertSentForLastSeen = lastSeenMs;
        db.device.offlinePushActive = true;
        db.device.lastConnAlertAt = now;
        dbModified = true;

        ensureAppConfig(db);
        if (isInQuietHours(db.quietHours, now)) {
          console.log('[QuietHours] Suppressed offline connectivity alert');
        } else {
          console.log(`[Connectivity Watchdog] 🔴 ESP32 CONFIRMED OFFLINE (lastSeen ${Math.round(ageMs / 1000)}s ago) — sending push alert`);
          notifyEngine.sendNotification({
            appId: 'my-webapp',
            appName: 'Smart Power',
            title: 'ระบบออฟไลน์',
            body: 'ขาดการเชื่อมต่อจากบอร์ด ESP32 เกิน 7 นาที',
            url: './index.html?tab=notif',
            priority: 'high',
            data: { event: 'offline', type: 'warning', source: 'connectivity-watchdog', lastSeen: lastSeenMs }
          }).then(result => {
            if (result && result.message) broadcastSSE('new_message', result.message);
          }).catch(err => {
            console.error('[Connectivity Watchdog] Offline push error:', err.message);
          });
        }
      }
    }

    if (dbModified) {
      writeDb(db);
      broadcastStateUpdate(db);
    }
  } else {
    // Device is currently ONLINE (< 5 min since lastSeen)
    let dbModified = false;
    if (db.device.lastKnownOnline === false) {
      db.device.lastKnownOnline = true;
      if (db.device.offlinePushActive) {
        db.device.recoveryFirstSeenAt = now;
        db.device.recoveryBeatCount = 1;
        db.device.recoveryLastBeatTs = lastSeenMs;
      }
      dbModified = true;
      broadcastStateUpdate(db);
    } else if (db.device.lastKnownOnline === undefined) {
      db.device.lastKnownOnline = true;
      dbModified = true;
    }

    // Only fire Online push AFTER an actual Offline push was sent AND sustained recovery (>= 2 fresh beats OR >= 45s)
    if (db.device.offlinePushActive === true) {
      if (!db.device.recoveryFirstSeenAt) {
        db.device.recoveryFirstSeenAt = now;
        db.device.recoveryBeatCount = 1;
        db.device.recoveryLastBeatTs = lastSeenMs;
        dbModified = true;
      } else if (lastSeenMs > Number(db.device.recoveryLastBeatTs || 0)) {
        db.device.recoveryBeatCount = Number(db.device.recoveryBeatCount || 0) + 1;
        db.device.recoveryLastBeatTs = lastSeenMs;
        dbModified = true;
      }

      const sustainedMs = now - Number(db.device.recoveryFirstSeenAt || now);
      if (Number(db.device.recoveryBeatCount || 0) >= 2 || sustainedMs >= RECOVERY_MIN_SUSTAINED_MS) {
        db.device.offlinePushActive = false;
        db.device.recoveryFirstSeenAt = 0;
        db.device.recoveryBeatCount = 0;
        db.device.recoveryLastBeatTs = 0;
        dbModified = true;

        ensureAppConfig(db);
        if (isInQuietHours(db.quietHours, now)) {
          console.log('[QuietHours] Suppressed online connectivity alert');
        } else {
          console.log(`[Connectivity Watchdog] 🟢 ESP32 CONFIRMED ONLINE (${Math.round(sustainedMs / 1000)}s sustained) — sending recovery push alert`);
          notifyEngine.sendNotification({
            appId: 'my-webapp',
            appName: 'Smart Power',
            title: 'ระบบออนไลน์แล้ว',
            body: 'บอร์ด ESP32 กลับมาเชื่อมต่อปกติ',
            url: './index.html?tab=notif',
            priority: 'high',
            data: { event: 'online', type: 'system', source: 'connectivity-watchdog', lastSeen: lastSeenMs }
          }).then(result => {
            if (result && result.message) broadcastSSE('new_message', result.message);
          }).catch(err => {
            console.error('[Connectivity Watchdog] Online push error:', err.message);
          });
        }
      }
    }

    if (dbModified) {
      writeDb(db);
    }
  }
}

function startOnlineOfflineWatchdog() {
  const tick = () => {
    try {
      const db = readDb();
      evaluateConnectivityWatchdog(db, Date.now());
    } catch (_) {}
  };
  setTimeout(tick, 4000);
  setInterval(tick, 15000);
}

// -------------------------------------------------------------
// 24/7 AUTOMATION SCHEDULER (Countdown Timers, Recurring Schedules & Auto-Safety Cutoff)
// -------------------------------------------------------------
function runAutomationTick(db, now = Date.now()) {
  ensureAppConfig(db);
  db.relays = db.relays || { relay1: false, relay2: false, relay3: false, relay4: false };
  const relayNames = { ...DEFAULT_RELAY_NAMES, ...(db.relayNames || {}) };
  let relayChanged = false;
  let configChanged = false;
  let pushReason = 'AutomationEngine';

  // 1. Countdown Timers (active in BOTH auto & manual modes)
  for (const [relayKey, timer] of Object.entries(db.timers || {})) {
    if (!timer || !['relay1', 'relay2', 'relay3', 'relay4'].includes(relayKey)) {
      delete db.timers[relayKey];
      configChanged = true;
      continue;
    }
    if (now >= Number(timer.executeAt || 0)) {
      const targetState = Boolean(timer.targetState);
      db.relays[relayKey] = targetState;
      delete db.timers[relayKey];
      relayChanged = true;
      configChanged = true;
      pushReason = 'CountdownTimer';

      const stateLabel = targetState ? 'เปิด' : 'ปิด';
      const rName = relayNames[relayKey] || relayKey;
      console.log(`[CountdownTimer] ⏱️ Executed: ${stateLabel} ${rName} (${relayKey})`);
      if (!isInQuietHours(db.quietHours, now)) {
        notifyEngine.sendNotification({
          appId: 'my-webapp',
          appName: 'Smart Power',
          title: 'ครบเวลานับถอยหลัง',
          body: `${stateLabel} ${rName} แล้ว`,
          url: './index.html?tab=control',
          priority: 'normal',
          data: { event: 'timer', relay: relayKey, targetState, source: 'automation-scheduler' }
        }).then(result => {
          if (result && result.message) broadcastSSE('new_message', result.message);
        }).catch(() => {});
      }
    }
  }

  // 2. Recurring Schedules (active ONLY in auto mode)
  if (liveControlMode === 'auto' && Array.isArray(db.schedules) && db.schedules.length > 0) {
    const actions = evaluateSchedulesAt(db.schedules, now);
    for (const act of actions) {
      if (act.reason === 'start') act.schedule.lastOnKey = act.key;
      else act.schedule.lastOffKey = act.key;
      db.relays[act.relay] = act.targetState;
      relayChanged = true;
      configChanged = true;
      pushReason = 'ScheduleEngine';

      const stateLabel = act.targetState ? 'เปิด' : 'ปิด';
      const rName = relayNames[act.relay] || act.relay;
      const labelSuffix = act.schedule.label ? ` (${act.schedule.label})` : '';
      console.log(`[ScheduleEngine] 🗓️ Triggered: ${stateLabel} ${rName}${labelSuffix} @ ${act.key}`);
      if (!isInQuietHours(db.quietHours, now)) {
        notifyEngine.sendNotification({
          appId: 'my-webapp',
          appName: 'Smart Power',
          title: 'ตารางเวลาอัตโนมัติ',
          body: `${stateLabel} ${rName}${labelSuffix} ตามเวลาที่ตั้งไว้`,
          url: './index.html?tab=control',
          priority: 'normal',
          data: { event: 'schedule', scheduleId: act.scheduleId, relay: act.relay, targetState: act.targetState, source: 'automation-scheduler' }
        }).then(result => {
          if (result && result.message) broadcastSSE('new_message', result.message);
        }).catch(() => {});
      }
    }
  }

  // 3. Auto-Safety Overload Cutoff (active ONLY in auto mode when enabled)
  const isOnline = Boolean(db.device && db.device.lastSeen && (now - Number(db.device.lastSeen) < ONLINE_TIMEOUT_MS));
  const powerMax = Number((db.targets && db.targets.powerMax) || DEFAULT_TARGETS.powerMax);
  const currentW = Number((db.telemetry && db.telemetry.power) || 0);
  const anyRelayOn = Boolean(db.relays.relay1 || db.relays.relay2 || db.relays.relay3 || db.relays.relay4);

  if (liveControlMode === 'auto' && db.safety.autoCutoffEnabled === true && isOnline && currentW > powerMax && anyRelayOn) {
    if (autoSafetyOverloadSince === 0) {
      autoSafetyOverloadSince = now;
    }
    const delayMs = Math.max(5, Number(db.safety.autoCutoffDelaySec || 30)) * 1000;
    if (now - autoSafetyOverloadSince >= delayMs) {
      autoSafetyOverloadSince = 0;
      db.relays.relay1 = false;
      db.relays.relay2 = false;
      db.relays.relay3 = false;
      db.relays.relay4 = false;
      relayChanged = true;
      pushReason = 'AutoSafetyCutoff';

      console.log(`[AutoSafety] 🚨 Overload ${currentW.toFixed(0)}W > ${powerMax}W sustained >= ${delayMs / 1000}s — cutting off all relays!`);
      triggerSensorAlert(
        'ตัดโหลดอัตโนมัติ (ไฟเกินพิกัด)',
        `กำลังไฟ ${currentW.toFixed(0)} W เกิน ${powerMax} W ต่อเนื่อง ${Math.round(delayMs / 1000)} วินาที ระบบปิด Relay 1–4 ทั้งหมดแล้ว`,
        { metric: 'safety_cutoff', val: currentW, powerMax, critical: true },
        'high'
      );
    }
  } else {
    autoSafetyOverloadSince = 0;
  }

  if (relayChanged || configChanged) {
    writeDb(db);
    if (configChanged) scheduleConfigFlush(8000);
    if (relayChanged) {
      localMutationHoldUntil = now + 5500;
      broadcastStateUpdate(db);
      scheduleGithubCommandPush(pushReason);
      forwardEventToS3(pushReason.toLowerCase(), db.relays, db.telemetry);
    }
  }
}

function startAutomationScheduler() {
  const tick = () => {
    try {
      const db = readDb();
      runAutomationTick(db, Date.now());
    } catch (_) {}
  };
  setTimeout(tick, 5000);
  setInterval(tick, 15000);
}

function startKeepAlive() {
  setInterval(async () => {
    const targetUrl = activeTunnelUrl || process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
    try { await fetch(`${targetUrl.replace(/\/$/, '')}/api/health`); } catch (_) {}
    if (activeTunnelUrl) publishTunnelUrlToCloud(activeTunnelUrl);
    else fetch(`${CLOUD_RENDER_URL}/api/status`).catch(() => {});
  }, 3 * 60 * 1000);
}

let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Shutdown] Received ${signal} — flushing local DB & pending GitHub snapshots...`);
  try { flushDbNow(); } catch (_) {}

  const flushTasks = [];
  if (historyDirty && BRIDGE_CFG.githubToken) {
    flushTasks.push(persistHistoryToGithub(true, historyPendingOverwrite).catch(() => {}));
  }
  if (configDirty && BRIDGE_CFG.githubToken) {
    flushTasks.push(persistAppConfigToGithub(true).catch(() => {}));
  }
  if (flushTasks.length > 0) {
    await Promise.race([
      Promise.allSettled(flushTasks),
      new Promise(resolve => setTimeout(resolve, 4000))
    ]);
  }

  for (const res of sseClients) {
    try { res.end(); } catch (_) {}
  }
  sseClients.clear();
  try { server.close(() => process.exit(0)); } catch (_) { process.exit(0); }
  setTimeout(() => process.exit(0), 1000).unref();
}

function startServer(listenPort = PORT) {
  process.on('uncaughtException', (err) => {
    console.error('⚠️ Uncaught Exception (Server kept alive):', err.message);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('⚠️ Unhandled Rejection (Server kept alive):', reason);
  });
  process.removeAllListeners('SIGINT');
  process.removeAllListeners('SIGTERM');
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

  return server.listen(listenPort, '0.0.0.0', () => {
    console.log(`=======================================================`);
    console.log(`⚡ Smart Power IoT v${APP_VERSION} (Ultra-Fast SSE + ETag Sync) Running!`);
    console.log(`💻 Local URL:      http://localhost:${listenPort}`);
    console.log(`🛠️ Admin Center:   http://localhost:${listenPort}/admin.html`);
    console.log(`☁️ GitHub 2-Way:   ${BRIDGE_CFG.githubOwner}/${BRIDGE_CFG.githubRepo} (${BRIDGE_CFG.githubToken ? 'ACTIVE (ETag 2.5s)' : 'READ-ONLY'})`);
    console.log(`💾 ESP32-S3 Sync:  ${BRIDGE_CFG.s3ServerUrl}`);
    console.log(`=======================================================`);
    startSseHeartbeat();
    startHistoryPersistenceScheduler();
    startGitHubTelemetryPoller();
    startOnlineOfflineWatchdog();
    startAutomationScheduler();
    startS3LocalServerSync();
    startAutoTunnel();
    startCloudBridgeWatcher();
    startKeepAlive();
  });
}

if (require.main === module) {
  startServer();
}

module.exports = {
  APP_VERSION,
  server,
  startServer,
  isPzemReadingSane,
  sanitizeHistoryArray,
  compactHistoryMultiRes,
  getBangkokParts,
  evaluateSchedulesAt,
  isInQuietHours,
  calculatePeaBill,
  hashPin,
  verifyAdminPin,
  ensureAppConfig,
  runAutomationTick
};
