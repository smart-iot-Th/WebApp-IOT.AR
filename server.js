const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const notifyEngine = require('./src/NotifyEngine');
const { readDb, writeDb, DEFAULT_TARGETS, DEFAULT_RELAY_NAMES } = require('./src/storage');

const PORT = process.env.PORT || 3000;
const CLOUD_RENDER_URL = 'https://webapp-iot-ar.onrender.com';
let activeTunnelUrl = process.env.PUBLIC_URL || null;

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
let pendingWriteReason = 'SmartPowerWebApp';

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

function buildCompactStateSnapshot(db) {
  const now = Date.now();
  const isOnline = Boolean(db.device && db.device.lastSeen && (now - db.device.lastSeen < 120000));
  const secondsAgo = db.device && db.device.lastSeen ? Math.max(0, Math.round((now - db.device.lastSeen) / 1000)) : null;
  return {
    online: isOnline,
    lastSeen: db.device ? db.device.lastSeen : null,
    secondsAgo,
    device: db.device,
    telemetry: db.telemetry,
    relays: db.relays,
    controlMode: liveControlMode,
    relayNames: db.relayNames || DEFAULT_RELAY_NAMES,
    targets: { ...DEFAULT_TARGETS, ...(db.targets || {}) },
    s3Server: liveS3Status,
    display: liveDisplayStatus,
    serverTs: now
  };
}

function broadcastStateUpdate(db) {
  if (sseClients.size === 0) return;
  broadcastSSE('state_updated', buildCompactStateSnapshot(db));
}

// SSE keep-alive heartbeat every 25s so mobile Safari / Cloudflare never drops the stream
setInterval(() => {
  for (const res of sseClients) {
    try {
      res.write(`: ping\n\n`);
    } catch (_) {
      sseClients.delete(res);
    }
  }
}, 25000);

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

// Hardware Sanity Bounds Filter for PZEM-004T-100A (rejects EMI/SoftwareSerial glitch spikes!)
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
  if (a < 0 || a > 100) return false;
  if (w < 0 || w > 25000) return false;
  if (v > 0 && a >= 0.1 && w > (v * a + 80)) return false;
  if (kwh < 0 || kwh > 99999) return false;
  if (hz !== 0 && (hz < 45 || hz > 65)) return false;
  if (pf < 0 || pf > 1.05) return false;
  return true;
}

function sanitizeHistoryArray(list) {
  if (!Array.isArray(list)) return [];
  return list.filter(h => h && h.time && isPzemReadingSane(h));
}

// Multi-Resolution History Compaction: retains full 24h (3m res) + 7d (30m res) + 30d (2h res) cleanly (~1000 pts max)
function compactHistoryMultiRes(list, now = Date.now()) {
  const clean = sanitizeHistoryArray(list).sort((a, b) => a.time - b.time);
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
    if (!existing) {
      buckets.set(key, {
        time: h.time,
        voltage: Number(h.voltage),
        current: Number(h.current),
        power: Number(h.power),
        energy: Number(h.energy),
        frequency: Number(h.frequency || 0),
        pf: Number(h.pf || 0),
        _n: 1
      });
    } else {
      const n = existing._n + 1;
      existing.time = Math.max(existing.time, h.time);
      existing.voltage = (existing.voltage * existing._n + Number(h.voltage)) / n;
      existing.current = Math.max(existing.current, Number(h.current));
      existing.power = Math.max(existing.power, Number(h.power));
      existing.energy = Math.max(existing.energy, Number(h.energy));
      existing.frequency = (existing.frequency * existing._n + Number(h.frequency || 0)) / n;
      existing.pf = (existing.pf * existing._n + Number(h.pf || 0)) / n;
      existing._n = n;
    }
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.time - b.time)
    .map(b => ({
      time: b.time,
      voltage: Number(b.voltage.toFixed(1)),
      current: Number(b.current.toFixed(3)),
      power: Number(b.power.toFixed(1)),
      energy: Number(b.energy.toFixed(3)),
      frequency: Number(b.frequency.toFixed(1)),
      pf: Number(b.pf.toFixed(2))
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
  }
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
    const result = await notifyEngine.sendNotification({
      appId: 'my-webapp',
      appName: 'Smart Power IoT',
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
          '⚡ แจ้งเตือนไฟดับ! (Power Outage)',
          `ตรวจพบแรงดันไฟฟ้า 0.0 V / เซนเซอร์ PZEM ไม่ได้รับไฟ AC ต่อเนื่องประมาณ ${minsOut} นาที กรุณาตรวจสอบระบบไฟฟ้าและเบรกเกอร์ (แจ้งเตือนซ้ำทุก 5 นาที)`,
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
        '✅ ไฟฟ้ากลับมาปกติแล้ว!',
        `ตรวจพบแรงดันไฟฟ้ากลับมาที่ ${v.toFixed(1)} V (${hz.toFixed(1)} Hz) ระบบจ่ายไฟกลับมาทำงานตามปกติ`,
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
        '⚡ แรงดันไฟฟ้าสูงเกินกำหนด!',
        `แรงดันไฟฟ้าปัจจุบัน ${v.toFixed(1)} V สูงกว่าเกณฑ์ความปลอดภัย (${activeTargets.voltageMin} - ${activeTargets.voltageMax} V)`,
        { metric: 'voltage', val: v },
        'high'
      );
    } else if (v > 0 && v < activeTargets.voltageMin) {
      serverAlertCooldowns.voltage = now;
      triggerSensorAlert(
        '⚠️ แรงดันไฟฟ้าตกต่ำกว่าเกณฑ์!',
        `แรงดันไฟฟ้าปัจจุบัน ${v.toFixed(1)} V ต่ำกว่าเกณฑ์ความปลอดภัย (${activeTargets.voltageMin} - ${activeTargets.voltageMax} V)`,
        { metric: 'voltage', val: v },
        'high'
      );
    }
  }

  if (now - serverAlertCooldowns.current > ALERT_COOLDOWN_MS && a > activeTargets.currentMax) {
    serverAlertCooldowns.current = now;
    triggerSensorAlert(
      '🔥 กระแสไฟฟ้าเกินพิกัด!',
      `กระแสไฟฟ้าปัจจุบัน ${a.toFixed(3)} A สูงกว่าเกณฑ์สูงสุด (≤ ${activeTargets.currentMax} A) ควรตรวจสอบโหลด`,
      { metric: 'current', val: a },
      'high'
    );
  }

  if (now - serverAlertCooldowns.power > ALERT_COOLDOWN_MS && w > activeTargets.powerMax) {
    serverAlertCooldowns.power = now;
    triggerSensorAlert(
      '🚨 กำลังไฟฟ้าเกินโหลด (Overload)!',
      `กำลังไฟฟ้าใช้งาน ${w.toFixed(1)} W เกินพิกัดที่ตั้งไว้ (≤ ${activeTargets.powerMax} W) แนะนำปิดอุปกรณ์บางส่วน`,
      { metric: 'power', val: w },
      'high'
    );
  }

  if (hz > 0 && now - serverAlertCooldowns.frequency > ALERT_COOLDOWN_MS) {
    if (hz < activeTargets.freqMin || hz > activeTargets.freqMax) {
      serverAlertCooldowns.frequency = now;
      triggerSensorAlert(
        '〰️ ความถี่ไฟฟ้าผิดปกติ!',
        `ความถี่ไฟฟ้าปัจจุบัน ${hz.toFixed(1)} Hz อยู่นอกช่วงมาตรฐาน (${activeTargets.freqMin} - ${activeTargets.freqMax} Hz)`,
        { metric: 'frequency', val: hz },
        'high'
      );
    }
  }

  if (w > 50 && pf > 0 && now - serverAlertCooldowns.pf > ALERT_COOLDOWN_MS && pf < activeTargets.pfMin) {
    serverAlertCooldowns.pf = now;
    triggerSensorAlert(
      '📉 Power Factor ต่ำผิดปกติ!',
      `ค่าตัวประกอบกำลังไฟฟ้า (PF) ลดลงเหลือ ${pf.toFixed(2)} ต่ำกว่าเกณฑ์ (≥ ${activeTargets.pfMin})`,
      { metric: 'pf', val: pf },
      'normal'
    );
  }

  if (activeTargets.energyMax > 0 && kwh >= activeTargets.energyMax && now - serverAlertCooldowns.energy > ALERT_COOLDOWN_MS) {
    serverAlertCooldowns.energy = now;
    const estCost = (kwh * (activeTargets.tariffRate || 4.2)).toFixed(2);
    triggerSensorAlert(
      '💰 พลังงานสะสมถึงเกณฑ์ที่ตั้งไว้!',
      `ใช้พลังงานสะสมแล้ว ${kwh.toFixed(3)} kWh (ประมาณ ${estCost} บาท) เกินเป้า ${activeTargets.energyMax} kWh`,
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

  const res = await fetch(apiUrl, { headers, cache: 'no-store' });
  if (res.status === 304) {
    return { notModified: true };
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
        const putRes = await fetch(apiUrl, {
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
        });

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

  githubWriteInFlight = false;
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

function parseRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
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
    const limit = Math.min(200, Math.max(1, Number(url.searchParams.get('limit') || 50)));
    try {
      const r = await fetch(`${BRIDGE_CFG.s3ServerUrl}/api/v1/recent?limit=${limit}`, {
        headers: { 'X-API-Key': BRIDGE_CFG.s3ApiKey },
        cache: 'no-store'
      });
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
    const id = decodeURIComponent(pathname.replace('/api/apps/', ''));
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
    const id = decodeURIComponent(pathname.replace('/api/devices/', ''));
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

  // 8. Clear Chat History
  if (req.method === 'DELETE' && pathname === '/api/messages') {
    const appId = url.searchParams.get('appId') || '*';
    notifyEngine.clearMessages(appId);
    broadcastSSE('messages_cleared', { appId });
    sendJson(res, 200, { success: true });
    return;
  }

  // 8.1 Clear All Graph History (DELETE /api/history or POST /api/history/clear)
  if ((req.method === 'DELETE' && pathname === '/api/history') || (req.method === 'POST' && pathname === '/api/history/clear')) {
    const db = readDb();
    const removedCount = Array.isArray(db.history) ? db.history.length : 0;
    db.history = [];
    writeDb(db);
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
    broadcastSSE('history_updated', { historyCount: db.history.length, removedCount });
    sendJson(res, 200, { success: true, before, after: db.history.length, removedCount });
    return;
  }

  // 9. Health Check
  if (req.method === 'GET' && pathname === '/api/health') {
    sendJson(res, 200, {
      status: 'alive',
      app: 'Smart Power IoT (PZEM-004T Fast SSE)',
      githubTwoWay: Boolean(BRIDGE_CFG.githubToken),
      s3Online: liveS3Status.online,
      sseClients: sseClients.size,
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
      const db = readDb();
      const now = Date.now();

      const incomingTelemetry = {
        voltage: payload.voltage !== undefined ? Number(payload.voltage) : db.telemetry.voltage,
        current: payload.current !== undefined ? Number(payload.current) : db.telemetry.current,
        power: payload.power !== undefined ? Number(payload.power) : db.telemetry.power,
        energy: payload.energy !== undefined ? Number(payload.energy) : db.telemetry.energy,
        frequency: payload.frequency !== undefined ? Number(payload.frequency) : db.telemetry.frequency,
        pf: payload.pf !== undefined ? Number(payload.pf) : db.telemetry.pf
      };

      const readingSane = isPzemReadingSane(incomingTelemetry);
      if (readingSane) {
        db.telemetry = {
          ...incomingTelemetry,
          pzem_valid: payload.pzem_valid !== undefined ? Boolean(payload.pzem_valid) : true,
          rssi: payload.rssi !== undefined ? Number(payload.rssi) : db.telemetry.rssi,
          uptime_sec: payload.uptime_sec !== undefined ? Number(payload.uptime_sec) : db.telemetry.uptime_sec,
          timestamp: now
        };
      } else {
        console.warn(`[EMI-Filter] Rejected abnormal POST telemetry: V=${incomingTelemetry.voltage} A=${incomingTelemetry.current} W=${incomingTelemetry.power} kWh=${incomingTelemetry.energy} Hz=${incomingTelemetry.frequency} PF=${incomingTelemetry.pf}`);
        db.telemetry.rssi = payload.rssi !== undefined ? Number(payload.rssi) : db.telemetry.rssi;
        db.telemetry.uptime_sec = payload.uptime_sec !== undefined ? Number(payload.uptime_sec) : db.telemetry.uptime_sec;
        db.telemetry.timestamp = now;
      }

      db.device = db.device || {};
      db.device.lastSeen = now;
      db.device.ip = payload.ip_address || req.socket.remoteAddress || req.headers['x-forwarded-for'];
      if (payload.rssi !== undefined) db.device.rssi = Number(payload.rssi);
      if (payload.uptime_sec !== undefined) db.device.uptime_sec = Number(payload.uptime_sec);
      if (payload.deviceId) db.device.id = payload.deviceId;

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

      let relayChanged = false;
      if (payload.emergencyOff) {
        db.relays.relay1 = false;
        db.relays.relay2 = false;
        db.relays.relay3 = false;
        db.relays.relay4 = false;
        relayChanged = true;
      } else if (payload.relays) {
        ['relay1', 'relay2', 'relay3', 'relay4'].forEach(k => {
          if (payload.relays[k] !== undefined) {
            db.relays[k] = Boolean(payload.relays[k]);
            relayChanged = true;
          }
        });
        // Preserve cloud bridge metadata keys (_hubUrl, _subs, _d) without triggering relay sync
        Object.keys(payload.relays).forEach(k => {
          if (k.startsWith('_')) db.relays[k] = payload.relays[k];
        });
      } else if (payload.relay !== undefined && payload.state !== undefined) {
        db.relays[payload.relay] = Boolean(payload.state);
        relayChanged = true;
      }

      if (payload.mode === 'auto' || payload.mode === 'manual') {
        liveControlMode = payload.mode;
        relayChanged = true;
      }

      if (payload.relayNames && typeof payload.relayNames === 'object') {
        db.relayNames = { ...(db.relayNames || DEFAULT_RELAY_NAMES), ...payload.relayNames };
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
      db.targets = {
        voltageMin: payload.voltageMin !== undefined ? Number(payload.voltageMin) : prev.voltageMin,
        voltageMax: payload.voltageMax !== undefined ? Number(payload.voltageMax) : prev.voltageMax,
        currentMax: payload.currentMax !== undefined ? Number(payload.currentMax) : prev.currentMax,
        powerMax: payload.powerMax !== undefined ? Number(payload.powerMax) : prev.powerMax,
        energyMax: payload.energyMax !== undefined ? Number(payload.energyMax) : prev.energyMax,
        freqMin: payload.freqMin !== undefined ? Number(payload.freqMin) : prev.freqMin,
        freqMax: payload.freqMax !== undefined ? Number(payload.freqMax) : prev.freqMax,
        pfMin: payload.pfMin !== undefined ? Number(payload.pfMin) : prev.pfMin,
        tariffRate: payload.tariffRate !== undefined ? Number(payload.tariffRate) : prev.tariffRate
      };
      writeDb(db);
      broadcastStateUpdate(db);
      sendJson(res, 200, { success: true, targets: db.targets });
    } catch (err) {
      sendJson(res, 400, { success: false, error: err.message });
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
      const days = parsed.days ? Number(parsed.days) : 7;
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
    const history = db.history || [];
    let csv = '\uFEFFTimestamp,Date,Time,Voltage(V),Current(A),Power(W),Energy(kWh),Frequency(Hz),PowerFactor(PF)\n';
    history.forEach(h => {
      const d = new Date(h.time);
      csv += `${h.time},"${d.toLocaleDateString('th-TH')}","${d.toLocaleTimeString('th-TH')}",${h.voltage ?? ''},${h.current ?? ''},${h.power ?? ''},${h.energy ?? ''},${h.frequency ?? ''},${h.pf ?? ''}\n`;
    });

    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=UTF-8',
      'Content-Disposition': `attachment; filename="pzem004t-power-export-${Date.now()}.csv"`
    });
    res.end(csv);
    return;
  }

  // Static File Serving
  let reqPath = pathname;
  if (reqPath === '/' || reqPath === '') reqPath = '/index.html';
  else if (reqPath === '/admin' || reqPath === '/admin.html') reqPath = '/admin.html';

  const filePath = path.join(__dirname, reqPath);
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
    if (githubWriteInFlight || githubWritePending) return;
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
      if (isSane && hasPzem && (Number(t.voltage) > 0 || db.telemetry.pzem_valid)) {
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

      if (isFresh) {
        evaluateServerAlerts(db.telemetry, db.targets);
      }
    } catch (_) {}
  };

  setTimeout(pollGithub, 800);
  setInterval(pollGithub, 2500);
}

function startS3LocalServerSync() {
  if (!BRIDGE_CFG.s3ServerUrl || process.env.RENDER || process.env.RENDER_EXTERNAL_URL) return;

  const syncS3 = async () => {
    try {
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 2500);
      const hRes = await fetch(`${BRIDGE_CFG.s3ServerUrl}/api/v1/health`, { signal: controller.signal, cache: 'no-store' });
      clearTimeout(tid);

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

        const rRes = await fetch(`${BRIDGE_CFG.s3ServerUrl}/api/v1/recent?limit=500`, {
          headers: { 'X-API-Key': BRIDGE_CFG.s3ApiKey },
          cache: 'no-store'
        });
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
        if (!liveS3Status._lastFileBackfill || (Date.now() - liveS3Status._lastFileBackfill >= 10 * 60 * 1000)) {
          liveS3Status._lastFileBackfill = Date.now();
          try {
            const fRes = await fetch(`${BRIDGE_CFG.s3ServerUrl}/api/v1/files`, {
              headers: { 'X-API-Key': BRIDGE_CFG.s3ApiKey },
              cache: 'no-store'
            });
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
                  const expRes = await fetch(`${BRIDGE_CFG.s3ServerUrl}/api/v1/export?file=${encodeURIComponent(fname)}`, {
                    headers: { 'X-API-Key': BRIDGE_CFG.s3ApiKey },
                    cache: 'no-store'
                  });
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
      const res = await fetch(`${CLOUD_RENDER_URL}/api/status`, { cache: 'no-store' });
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

      if (Array.isArray(data.notifications)) {
        for (const n of data.notifications) {
          if (!n || !n.id) continue;
          if (!initialCloudWatchDone) { processedCloudNotifIds.add(n.id); continue; }
          if (!processedCloudNotifIds.has(n.id)) {
            processedCloudNotifIds.add(n.id);
            const rawBody = String(n.desc || n.body || '');
            const match = rawBody.match(/\s*#tgt:([a-zA-Z0-9_-]+)/);
            const targetDeviceId = match ? match[1] : null;
            const cleanBody = rawBody.replace(/\s*#tgt:[a-zA-Z0-9_-]+/g, '').trim();

            await notifyEngine.sendNotification({
              appId: 'my-webapp', appName: 'Smart Power IoT',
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

function startKeepAlive() {
  setInterval(async () => {
    const targetUrl = activeTunnelUrl || process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`;
    try { await fetch(`${targetUrl.replace(/\/$/, '')}/api/health`); } catch (_) {}
    if (activeTunnelUrl) publishTunnelUrlToCloud(activeTunnelUrl);
    else fetch(`${CLOUD_RENDER_URL}/api/status`).catch(() => {});
  }, 3 * 60 * 1000);
}

process.on('uncaughtException', (err) => {
  console.error('⚠️ Uncaught Exception (Server kept alive):', err.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('⚠️ Unhandled Rejection (Server kept alive):', reason);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`=======================================================`);
  console.log(`⚡ Smart Power IoT (Ultra-Fast SSE + ETag Sync) Running!`);
  console.log(`💻 Local URL:      http://localhost:${PORT}`);
  console.log(`🛠️ Admin Center:   http://localhost:${PORT}/admin.html`);
  console.log(`☁️ GitHub 2-Way:   ${BRIDGE_CFG.githubOwner}/${BRIDGE_CFG.githubRepo} (${BRIDGE_CFG.githubToken ? 'ACTIVE (ETag 2.5s)' : 'READ-ONLY'})`);
  console.log(`💾 ESP32-S3 Sync:  ${BRIDGE_CFG.s3ServerUrl}`);
  console.log(`=======================================================`);
  startGitHubTelemetryPoller();
  startS3LocalServerSync();
  startAutoTunnel();
  startCloudBridgeWatcher();
  startKeepAlive();
});
