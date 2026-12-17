/**
 * Smart Power IoT (PZEM-004T) Application Logic — Ultra-Fast Real-Time Edition
 * - Sub-100ms PC <-> iOS sync via SSE (/api/stream) + iOS visibilitychange resume
 * - Cached Hub Fast-Connect (parallel Tunnel + Render discovery)
 * - Mutation Hold Guard (prevents switch snap-back / flicker)
 * - Zero GitHub 403 Rate-Limit Storms
 */

const CLOUD_API_ORIGIN = 'https://webapp-iot-ar.onrender.com';
const GITHUB_API_STATE_URL = 'https://api.github.com/repos/smart-iot-Th/Server-ESP32/contents/data/state.json';
const GITHUB_RAW_STATE_URL = 'https://raw.githubusercontent.com/smart-iot-Th/Server-ESP32/main/data/state.json';
const GITHUB_RAW_HISTORY_URL = 'https://raw.githubusercontent.com/smart-iot-Th/Server-ESP32/main/data/history.json';
const STORAGE_GH_TOKEN_KEY = 'smartpower_gh_pat';
const STORAGE_CACHED_HUB_KEY = 'smartpower_cached_hub_v1';

let activeApiOrigin = null;
let sseSource = null;
let sseConnected = false;
let sseOrigin = null;
let pollTimer = null;
let esp32Online = false;
let currentChartRange = '24h';
let lastDirectGhFetchAt = 0;
let lastDirectGhEtag = null;
let lastDirectGhCached = null;
let telemetryFetchInFlight = null;
let consecutiveFetchFailures = 0;
const historyRangeFetchAt = {};
let historyFetchInFlight = null;

// Mutation Hold Guard (prevents stale polls from snapping toggles back after user taps)
const relayHoldUntil = { relay1: 0, relay2: 0, relay3: 0, relay4: 0 };
let modeHoldUntil = 0;
const chartBadgeHoldUntil = {};
const chartDrawnPtsMap = {};
let lastTelemetryUpdatedAt = 0;
let lastTelemetryRssi = null;
let activeTimersMap = {};
let timerModalTargetState = false;
let pinBuffer = '';

const THAI_DAYS_SHORT = ['อา', 'จ', 'อ', 'พ', 'พฤ', 'ศ', 'ส'];

const THAI_MONTHS_SHORT = ['ม.ค.', 'ก.พ.', 'มี.ค.', 'เม.ย.', 'พ.ค.', 'มิ.ย.', 'ก.ค.', 'ส.ค.', 'ก.ย.', 'ต.ค.', 'พ.ย.', 'ธ.ค.'];

function sanitizeGithubToken(raw) {
  if (!raw) return '';
  let s = String(raw).trim();
  const patMatch = s.match(/(github_pat_[A-Za-z0-9_]+|ghp_[A-Za-z0-9]+)/);
  if (patMatch) return patMatch[1];
  return s.replace(/^["'`\s]+|["'`\s]+$/g, '');
}

function getSavedGithubToken() {
  const raw = localStorage.getItem(STORAGE_GH_TOKEN_KEY) || '';
  const clean = sanitizeGithubToken(raw);
  if (clean && clean !== raw) {
    localStorage.setItem(STORAGE_GH_TOKEN_KEY, clean);
  }
  return clean;
}

function escHtml(str) {
  return window.AppUI ? window.AppUI.escapeHtml(str) : String(str ?? '').replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]));
}

function showPowerToast(msg, type = 'info', opts = {}) {
  if (window.AppUI && typeof window.AppUI.toast === 'function') {
    return window.AppUI.toast(msg, type, opts);
  }
  let el = document.getElementById('powerToastBanner');
  if (!el) {
    el = document.createElement('div');
    el.id = 'powerToastBanner';
    el.style.cssText = 'position:fixed;top:calc(env(safe-area-inset-top, 0px) + 64px);left:50%;transform:translateX(-50%);z-index:9999;padding:10px 18px;border-radius:999px;font-size:0.84rem;font-weight:600;color:#fff;box-shadow:0 10px 28px rgba(0,0,0,0.42);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);border:1px solid rgba(255,255,255,0.18);max-width:88vw;width:max-content;text-align:center;transition:opacity 0.25s ease, transform 0.25s ease;pointer-events:none;opacity:0;';
    document.body.appendChild(el);
  }
  el.style.background = type === 'success' ? 'rgba(16, 185, 129, 0.92)' : (type === 'error' ? 'rgba(239, 68, 68, 0.92)' : 'rgba(14, 165, 233, 0.92)');
  el.textContent = msg;
  el.style.opacity = '1';
  clearTimeout(window.__powerToastTimer);
  window.__powerToastTimer = setTimeout(() => { el.style.opacity = '0'; }, 2800);
}

function processOneTapPairingFromUrl() {
  try {
    const params = new URLSearchParams(window.location.search);
    const pairParam = params.get('pair');
    if (!pairParam) return;
    let decoded = '';
    try {
      decoded = atob(pairParam.replace(/-/g, '+').replace(/_/g, '/'));
    } catch (_) {
      decoded = pairParam;
    }
    const clean = sanitizeGithubToken(decoded);
    // ลบ ?pair=... ออกจากแถบ URL ทันทีเพื่อความปลอดภัย
    window.history.replaceState({}, document.title, window.location.pathname);
    if (clean) {
      localStorage.setItem(STORAGE_GH_TOKEN_KEY, clean);
      setTimeout(async () => {
        await updateGithubTokenStatusUI(true);
        const st = document.getElementById('githubTokenStatus')?.textContent || '';
        if (st.includes('🟢')) {
          showPowerToast('✅ จับคู่ GitHub Cloud สำเร็จ! พร้อมสั่งรีเลย์ 24 ชม.', 'success');
        } else {
          showPowerToast('⚠️ ลิงก์จับคู่ Token ใช้ไม่ได้ กรุณาตรวจสอบอีกครั้ง', 'error');
        }
      }, 400);
    }
  } catch (_) {}
}

window.toggleGithubTokenVisibility = function() {
  const input = document.getElementById('githubTokenInput');
  const btn = document.getElementById('btnToggleTokenEye');
  if (!input) return;
  const isPass = input.type === 'password';
  input.type = isPass ? 'text' : 'password';
  if (btn) btn.textContent = isPass ? '🙈' : '👁️';
};

window.updateTokenInputMeta = function() {
  const input = document.getElementById('githubTokenInput');
  const hint = document.getElementById('tokenInputMetaHint');
  if (!input || !hint) return;
  const clean = sanitizeGithubToken(input.value);
  if (!clean) {
    hint.textContent = 'ความยาว: 0 ตัวอักษร';
    return;
  }
  const preview = clean.length > 14 ? `${clean.slice(0, 10)}...${clean.slice(-4)}` : clean;
  hint.textContent = `ตรวจพบ Token: ${preview} (${clean.length} ตัวอักษร)`;
};

async function updateGithubTokenStatusUI(verifyLive = false) {
  const el = document.getElementById('githubTokenStatus');
  const diagGh = document.getElementById('diagGithub');
  const token = getSavedGithubToken();
  if (!token) {
    const renderReady = Boolean(window.latestEsp32Data && window.latestEsp32Data.github && window.latestEsp32Data.github.twoWayReady);
    if (el) el.textContent = renderReady ? '🟢 สั่งงานผ่าน Render Cloud 24 ชม. (พร้อมใช้แล้ว)' : '⚪ ยังไม่ได้ใส่ Token สำรอง (แตะเพื่อตั้งค่า)';
    if (diagGh) diagGh.textContent = renderReady ? '🟢 ผ่าน Render 24 ชม.' : '⚪ ยังไม่ใส่ Token';
    return;
  }
  if (!verifyLive && el) {
    el.textContent = '🟡 กำลังตรวจสอบการเชื่อมต่อ GitHub Cloud...';
  }
  try {
    const t0 = performance.now();
    const res = await fetch(`${GITHUB_API_STATE_URL}?ref=main&t=${Date.now()}`, {
      headers: {
        'Accept': 'application/vnd.github+json',
        'Authorization': `Bearer ${token}`
      },
      cache: 'no-store'
    });
    const ms = Math.round(performance.now() - t0);
    if (res.ok) {
      const expHeader = res.headers.get('github-authentication-token-expiration');
      let expLabel = 'ไม่มีวันหมดอายุ';
      let isExpiringSoon = false;
      if (expHeader) {
        const expDate = new Date(expHeader);
        if (!Number.isNaN(expDate.getTime())) {
          const daysLeft = Math.ceil((expDate.getTime() - Date.now()) / (24 * 3600 * 1000));
          const thDate = expDate.toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: 'numeric' });
          expLabel = daysLeft <= 14 ? `⚠️ หมดอายุ ${thDate} (เหลือ ${daysLeft} วัน)` : `หมดอายุ ${thDate}`;
          isExpiringSoon = daysLeft <= 14;
        }
      }
      if (el) el.textContent = `${isExpiringSoon ? '🟠' : '🟢'} เชื่อมต่อสำเร็จ (${expLabel})`;
      if (diagGh) diagGh.textContent = `🟢 ปกติ (${ms}ms)`;
    } else if (res.status === 401) {
      if (el) el.textContent = '🔴 Token ไม่ถูกต้องหรือหมดอายุ (401) — แตะเพื่อใส่ใหม่';
      if (diagGh) diagGh.textContent = '🔴 Token ผิด (401)';
    } else {
      if (el) el.textContent = `🟠 GitHub ตอบกลับ HTTP ${res.status} — แตะเพื่อตรวจสอบ`;
      if (diagGh) diagGh.textContent = `🟠 HTTP ${res.status}`;
    }
  } catch (_) {
    if (el) el.textContent = '🟡 บันทึก Token แล้ว (รอสัญญาณอินเทอร์เน็ต)';
    if (diagGh) diagGh.textContent = '🟡 รออินเทอร์เน็ต';
  }
}

window.openGithubTokenModal = function() {
  const modal = document.getElementById('githubTokenModal');
  const input = document.getElementById('githubTokenInput');
  if (input) {
    input.value = getSavedGithubToken();
    input.type = 'password';
  }
  const eyeBtn = document.getElementById('btnToggleTokenEye');
  if (eyeBtn) eyeBtn.textContent = '👁️';
  updateTokenInputMeta();
  if (modal) modal.style.display = 'flex';
};

window.openS3ServerModal = async function() {
  const modal = document.getElementById('s3ServerModal');
  const box = document.getElementById('s3ModalStatusBox');
  if (modal) modal.style.display = 'flex';
  if (box) box.innerHTML = '⏳ กำลังตรวจสอบการเชื่อมต่อกับ ESP32-S3 (<code>192.168.1.200</code>)...';

  const latest = window.latestEsp32Data;
  if (latest && latest.s3Server && latest.s3Server.online) {
    const s = latest.s3Server;
    const kbUsed = s.flash_used ? (s.flash_used / 1024).toFixed(1) : '--';
    box.innerHTML = `
      <div style="color:#10b981;font-weight:700;margin-bottom:6px;">🟢 ESP32-S3 ออนไลน์ (ผ่าน Hub Proxy)</div>
      <div>• IP: <b>${escHtml(s.ip || '192.168.1.200')}</b> | Wi-Fi: <b>${escHtml(s.rssi ?? '--')} dBm</b></div>
      <div>• บันทึกข้อมูลแล้ว: <b>${escHtml(s.written || 0)}</b> รายการ | Flash ใช้ไป: <b>${escHtml(kbUsed)} KB</b></div>
      <div style="color:var(--text-muted);font-size:0.78rem;margin-top:6px;">หมายเหตุ: การเปิดหน้าเว็บตรง <code>http://192.168.1.200/</code> ต้องต่อ Wi-Fi วงเดียวกับบอร์ด</div>
    `;
    return;
  }

  // Direct 1.8s LAN ping test (no-cors opaque check)
  try {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 1800);
    await fetch('http://192.168.1.200/api/v1/health', { mode: 'no-cors', cache: 'no-store', signal: controller.signal });
    clearTimeout(tid);
    box.innerHTML = `
      <div style="color:#10b981;font-weight:700;margin-bottom:6px;">🟢 อยู่ในวง Wi-Fi เดียวกับ ESP32-S3!</div>
      <div>สามารถกดปุ่ม <b>"เปิดใน Safari"</b> เพื่อเข้าหน้าจัดการ <code>http://192.168.1.200/</code> ได้ทันทีครับ</div>
    `;
  } catch (_) {
    box.innerHTML = `
      <div style="color:#f59e0b;font-weight:700;margin-bottom:6px;">📡 ขณะนี้อยู่นอกวง LAN (หรือใช้ 4G/5G)</div>
      <div>ไม่สามารถเปิด IP ภายใน <code>192.168.1.200</code> โดยตรงจากนอกบ้านได้ แต่บอร์ด S3 ที่บ้านยังเก็บประวัติจาก GitHub อัตโนมัติ 24 ชม. ครับ</div>
    `;
  }
};

window.copyS3Url = async function() {
  try {
    await navigator.clipboard.writeText('http://192.168.1.200/');
    showPowerToast('📋 คัดลอก http://192.168.1.200/ แล้ว', 'success');
  } catch (_) {
    if (window.AppUI) {
      await AppUI.prompt({
        title: 'คัดลอกลิงก์ ESP32-S3',
        message: 'คัดลอกลิงก์ด้านล่างเพื่อเปิดในเบราว์เซอร์:',
        defaultValue: 'http://192.168.1.200/',
        confirmText: 'ปิด'
      });
    }
  }
};

window.runSystemDiagnostics = async function() {
  const elEsp = document.getElementById('diagEsp32');
  const elGh = document.getElementById('diagGithub');
  const elHub = document.getElementById('diagHub');
  const elS3 = document.getElementById('diagS3');

  if (elEsp) elEsp.textContent = '⏳ เช็ค...';
  if (elGh) elGh.textContent = '⏳ เช็ค...';
  if (elHub) elHub.textContent = '⏳ เช็ค...';
  if (elS3) elS3.textContent = '⏳ เช็ค...';

  // 1. ESP32 Board status from latest telemetry
  const d = window.latestEsp32Data;
  if (elEsp) {
    if (d && d.online) {
      elEsp.textContent = `🟢 ออนไลน์ (${d.secondsAgo ?? 0}s)`;
    } else {
      elEsp.textContent = '🔴 ออฟไลน์';
    }
  }

  // 2. GitHub Cloud API + Token Check
  updateGithubTokenStatusUI(true);

  // 3. Cloud Push Hub (Tunnel or Render)
  try {
    const t0 = performance.now();
    const hubTarget = (activeApiOrigin && activeApiOrigin !== '') ? activeApiOrigin : CLOUD_API_ORIGIN;
    const res = await fetch(`${hubTarget}/api/status`, { cache: 'no-store' });
    const ms = Math.round(performance.now() - t0);
    if (elHub) {
      elHub.textContent = res.ok
        ? (sseConnected ? `🟢 SSE สด (${ms}ms)` : `🟢 ออนไลน์ (${ms}ms)`)
        : `🟠 HTTP ${res.status}`;
    }
  } catch (_) {
    if (elHub) elHub.textContent = '🔴 ติดต่อไม่ได้';
  }

  // 4. ESP32-S3 Server (via Proxy or 1.5s LAN check)
  if (d && d.s3Server && d.s3Server.online) {
    if (elS3) elS3.textContent = `🟢 ออนไลน์ (${d.s3Server.written || 0} log)`;
  } else {
    try {
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 1500);
      await fetch('http://192.168.1.200/api/v1/health', { mode: 'no-cors', cache: 'no-store', signal: controller.signal });
      clearTimeout(tid);
      if (elS3) elS3.textContent = '🟢 เจอในวง LAN';
    } catch (_) {
      if (elS3) elS3.textContent = '⚪ นอกวง LAN';
    }
  }
};

window.handleSaveGithubToken = async function() {
  const input = document.getElementById('githubTokenInput');
  const clean = sanitizeGithubToken(input ? input.value : '');
  if (clean) localStorage.setItem(STORAGE_GH_TOKEN_KEY, clean);
  else localStorage.removeItem(STORAGE_GH_TOKEN_KEY);

  const modal = document.getElementById('githubTokenModal');
  if (modal) modal.style.display = 'none';

  if (!clean) {
    updateGithubTokenStatusUI(false);
    showPowerToast('ลบ GitHub Token แล้ว', 'info');
    return;
  }

  await updateGithubTokenStatusUI(true);
  const statusTxt = document.getElementById('githubTokenStatus')?.textContent || '';
  if (statusTxt.includes('🟢')) {
    showPowerToast('✅ เชื่อมต่อ GitHub Cloud สำเร็จ! สั่งรีเลย์ได้ 24 ชม.', 'success');
    fetchEsp32Telemetry();
  } else {
    showPowerToast('⚠️ Token ใช้ไม่ได้ กรุณาตรวจสอบ Token ใหม่อีกครั้ง', 'error');
  }
};

async function fetchDirectGithubState(force = false) {
  const token = getSavedGithubToken();
  const now = Date.now();

  if (!token && !force && lastDirectGhCached && (now - lastDirectGhFetchAt < 45000)) {
    return lastDirectGhCached;
  }

  lastDirectGhFetchAt = now;

  if (token) {
    try {
      const headers = {
        'Accept': 'application/vnd.github+json',
        'Authorization': `Bearer ${token}`
      };
      if (lastDirectGhEtag && !force) headers['If-None-Match'] = lastDirectGhEtag;

      const url = force ? `${GITHUB_API_STATE_URL}?ref=main&t=${now}` : `${GITHUB_API_STATE_URL}?ref=main`;
      const res = await fetch(url, { headers, cache: 'no-store' });
      if (res.status === 304 && lastDirectGhCached) {
        return lastDirectGhCached;
      }
      if (res.ok) {
        const etag = res.headers.get('etag');
        if (etag) lastDirectGhEtag = etag;
        const meta = await res.json();
        if (meta && meta.content) {
          const decoded = atob(meta.content.replace(/\s+/g, ''));
          lastDirectGhCached = { sha: meta.sha, state: JSON.parse(decoded) };
          return lastDirectGhCached;
        }
      } else if (force) {
        return { errorStatus: res.status };
      }
    } catch (e) {
      if (force) return { errorMessage: e.message };
    }
  }

  // Fallback without token: use raw URL (never hits 60/hr API rate limit)
  try {
    const res = await fetch(`${GITHUB_RAW_STATE_URL}?t=${Math.floor(now / 15000)}`, { cache: 'no-store' });
    if (res.ok) {
      lastDirectGhCached = { sha: null, state: await res.json() };
      return lastDirectGhCached;
    }
  } catch (_) {}
  return lastDirectGhCached;
}

async function pushDirectGithubCommand(relaysObj, modeVal = null, reason = 'SmartPowerPWA') {
  const token = getSavedGithubToken();
  if (!token) {
    return { ok: false, error: 'ยังไม่ได้ตั้งค่า GitHub Token (ไปที่ ตั้งค่า > โปรไฟล์ & คลาวด์)' };
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const fetched = await fetchDirectGithubState(true);
      if (fetched && fetched.errorStatus) {
        return { ok: false, error: `GitHub API ตอบกลับ HTTP ${fetched.errorStatus} (ตรวจสอบ Token)` };
      }
      if (!fetched || !fetched.state || !fetched.sha) {
        return { ok: false, error: 'ไม่สามารถดึง SHA ล่าสุดจาก GitHub Cloud ได้' };
      }

      const state = JSON.parse(JSON.stringify(fetched.state));
      state.commands = state.commands || {};
      if (relaysObj) {
        ['relay1', 'relay2', 'relay3', 'relay4'].forEach(k => {
          if (relaysObj[k] !== undefined) state.commands[k] = Boolean(relaysObj[k]);
        });
      }
      if (modeVal) state.commands.mode = modeVal;
      const nowIso = new Date().toISOString();
      state.meta = { ...(state.meta || {}), version: '1.1.0', updated_by: reason, updated_at: nowIso };
      const encoded = btoa(unescape(encodeURIComponent(JSON.stringify(state, null, 2))));

      const putRes = await fetch(GITHUB_API_STATE_URL, {
        method: 'PUT',
        headers: {
          'Accept': 'application/vnd.github+json',
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          message: `${reason}: Update relay commands (${nowIso}) [skip ci] [silent]`,
          content: encoded,
          sha: fetched.sha,
          branch: 'main'
        })
      });

      if (putRes.ok) {
        const result = await putRes.json();
        lastDirectGhCached = { sha: result.content ? result.content.sha : fetched.sha, state };
        lastDirectGhEtag = null;
        return { ok: true };
      }
      if (putRes.status === 409 && attempt < 3) {
        await new Promise(r => setTimeout(r, 250));
        continue;
      }
      return { ok: false, error: `GitHub PUT ไม่สำเร็จ (HTTP ${putRes.status})` };
    } catch (e) {
      if (attempt === 3) return { ok: false, error: e.message || 'เชื่อมต่อ GitHub ไม่ได้' };
    }
  }
  return { ok: false, error: 'ส่งคำสั่งไม่สำเร็จ' };
}

function getCachedHubUrl() {
  return (localStorage.getItem(STORAGE_CACHED_HUB_KEY) || '').trim().replace(/\/+$/, '');
}

function saveCachedHubUrl(url) {
  if (url && url.startsWith('https://')) {
    localStorage.setItem(STORAGE_CACHED_HUB_KEY, url.replace(/\/+$/, ''));
  } else {
    localStorage.removeItem(STORAGE_CACHED_HUB_KEY);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  processOneTapPairingFromUrl();
  initTheme();
  initPinLock();
  initSplashScreen();
  initNavigation();
  try {
    const initTab = new URLSearchParams(window.location.search).get('tab');
    if (initTab && document.getElementById(`tab-${initTab}`)) {
      switchTab(initTab);
    }
  } catch (_) {}
  if (window.NovaPWA && typeof window.NovaPWA.init === 'function') {
    window.NovaPWA.init();
  }
  initDeviceStates();
  initThresholdLabels();
  initBillingUI();
  initQuietHoursUI();
  initSafetyUI();
  initPinStatusLabel();
  initChartScrubbing();
  updateGithubTokenStatusUI(true);
  renderScheduleList();
  renderCountdownBadges();
  updateAutoSummaryCard();

  // Instant chart hydration from localStorage cache before first network poll finishes
  const cachedHistory = FarmStorage.getHistoryCache ? FarmStorage.getHistoryCache() : [];
  if (cachedHistory.length > 0) {
    window.latestEsp32Data = { online: false, telemetry: {}, history: cachedHistory };
    if (window.renderAllEsp32Charts) {
      window.renderAllEsp32Charts(cachedHistory, false, {});
    }
  }

  startEsp32Polling();
  fetchHistoryForRange(currentChartRange, true);
  setInterval(updateFreshnessBar, 5000);
  setInterval(renderCountdownBadges, 1000);
  if (window.IoTFirebase) {
    const input = document.getElementById('firebaseDbUrlInput');
    if (input) input.value = window.IoTFirebase.getUrl();
    window.IoTFirebase.updateBadgeUI();
  }

  // Allow tap-outside-to-close and Escape key dismissal on all modal backdrops
  document.querySelectorAll('.modal-backdrop').forEach(backdrop => {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) backdrop.style.display = 'none';
    });
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    document.querySelectorAll('.modal-backdrop').forEach(backdrop => {
      if (backdrop.style.display && backdrop.style.display !== 'none') {
        backdrop.style.display = 'none';
      }
    });
  });

  // Critical for iOS Safari PWA: immediately re-sync & reconnect SSE when waking screen or returning to app
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      fetchEsp32Telemetry();
      if (activeApiOrigin !== null && !sseConnected) {
        connectRealtimeStream(activeApiOrigin);
      }
    }
  });
  window.addEventListener('focus', () => {
    fetchEsp32Telemetry();
  });
});

// --- REAL-TIME SSE STREAM (Sub-100ms PC <-> iOS Sync) ---
function connectRealtimeStream(origin) {
  if (typeof EventSource === 'undefined') return;
  const targetOrigin = origin || '';
  if (sseSource && sseOrigin === targetOrigin && sseSource.readyState !== EventSource.CLOSED) {
    return;
  }
  if (sseSource) {
    try { sseSource.close(); } catch (_) {}
    sseSource = null;
  }

  sseOrigin = targetOrigin;
  const streamUrl = targetOrigin ? `${targetOrigin}/api/stream` : '/api/stream';
  try {
    sseSource = new EventSource(streamUrl);

    sseSource.addEventListener('connected', () => {
      sseConnected = true;
      reschedulePolling();
    });

    sseSource.addEventListener('state_updated', (e) => {
      sseConnected = true;
      try {
        const snapshot = JSON.parse(e.data);
        const merged = {
          ...(window.latestEsp32Data || {}),
          ...snapshot,
          history: (window.latestEsp32Data && window.latestEsp32Data.history) ? window.latestEsp32Data.history : []
        };
        updateEsp32UI(merged, { fromSSE: true });
      } catch (_) {}
    });

    sseSource.addEventListener('new_message', (e) => {
      try {
        const msg = JSON.parse(e.data);
        if (window.IoTNotification && window.IoTNotification.ingestServerStatus) {
          window.IoTNotification.ingestServerStatus({ messages: [msg] });
        }
      } catch (_) {}
    });

    sseSource.addEventListener('history_cleared', () => {
      if (FarmStorage.clearHistoryCache) FarmStorage.clearHistoryCache();
      Object.keys(historyRangeFetchAt).forEach(k => delete historyRangeFetchAt[k]);
      if (window.latestEsp32Data) {
        window.latestEsp32Data.history = [];
      }
      if (window.renderAllEsp32Charts) {
        window.renderAllEsp32Charts([], esp32Online, (window.latestEsp32Data && window.latestEsp32Data.telemetry) || {});
      }
      showPowerToast('🧹 ล้างข้อมูลกราฟวิเคราะห์เรียบร้อยแล้ว', 'success');
    });

    sseSource.addEventListener('history_updated', () => {
      fetchEsp32Telemetry();
      fetchHistoryForRange(currentChartRange, true);
    });

    sseSource.onerror = () => {
      sseConnected = false;
      reschedulePolling();
    };
  } catch (_) {
    sseConnected = false;
  }
}

function reschedulePolling() {
  if (pollTimer) clearInterval(pollTimer);
  // When SSE is connected, poll every 12s (for chart history/notifications); otherwise poll every 3s
  const intervalMs = sseConnected ? 12000 : 3000;
  pollTimer = setInterval(fetchEsp32Telemetry, intervalMs);
}

// --- FAST SPLASH SCREEN CONTROLLER (<= 250ms, Zero Artificial Wait) ---
function initSplashScreen() {
  const splash = document.getElementById('appSplashScreen');
  const progressFill = document.getElementById('splashProgressFill');
  const statusText = document.getElementById('splashStatusText');
  if (!splash) return;

  if (progressFill) progressFill.style.width = '100%';
  if (statusText) statusText.textContent = 'พร้อมใช้งาน';
  setTimeout(() => {
    splash.classList.add('splash-hidden');
    splash.setAttribute('aria-hidden', 'true');
    setTimeout(() => { splash.style.display = 'none'; }, 220);
  }, 160);
}

// --- THEME CONTROLLER (Light / Dark Mode) ---
function initTheme() {
  const savedTheme = FarmStorage.getTheme();
  selectTheme(savedTheme, false);
}

window.selectTheme = function(theme, save = true) {
  if (save) FarmStorage.setTheme(theme);
  document.documentElement.setAttribute('data-theme', theme);

  const metaColor = document.getElementById('metaThemeColor');
  if (metaColor) {
    metaColor.setAttribute('content', theme === 'dark' ? '#060b16' : '#eef6ff');
  }

  const optLight = document.getElementById('themeOptionLight');
  const optDark = document.getElementById('themeOptionDark');
  if (optLight && optDark) {
    optLight.classList.toggle('active', theme === 'light');
    optDark.classList.toggle('active', theme === 'dark');
  }
};

// --- NAVIGATION (5 TABS) ---
function initNavigation() {
  const navButtons = document.querySelectorAll('.nav-item');
  const tabPanels = document.querySelectorAll('.tab-panel');

  window.switchTab = function(targetTab) {
    navButtons.forEach(btn => {
      const isAct = btn.getAttribute('data-tab') === targetTab;
      btn.classList.toggle('active', isAct);
      btn.setAttribute('aria-selected', isAct ? 'true' : 'false');
    });
    tabPanels.forEach(panel => {
      panel.classList.toggle('active', panel.id === `tab-${targetTab}`);
    });

    if (targetTab === 'notif' && window.IoTNotification) {
      if (window.IoTNotification.render) window.IoTNotification.render();
      if (window.IoTNotification.syncServerNotifications) window.IoTNotification.syncServerNotifications();
    } else if (targetTab === 'settings' && window.IoTNotification) {
      if (window.IoTNotification.updatePushCardUI) window.IoTNotification.updatePushCardUI();
    }

    const body = document.getElementById('appBody');
    if (body) body.scrollTo({ top: 0, behavior: 'smooth' });
  };

  navButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      switchTab(btn.getAttribute('data-tab'));
    });
  });
}

// --- SCREEN 2: CONTROLS & RELAY 1-4 (Instant Optimistic UI + Hold Guard) ---
function initDeviceStates() {
  const devices = FarmStorage.getDevices();
  const names = FarmStorage.getRelayNames();
  const mode = FarmStorage.getControlMode();

  setControlMode(mode, false);
  syncRelayUI(devices, names);
}

function syncRelayUI(devices, names) {
  ['relay1', 'relay2', 'relay3', 'relay4'].forEach((key, idx) => {
    const isOn = Boolean(devices[key]);
    const label = (names && names[key]) ? names[key] : `อุปกรณ์ช่องที่ ${idx + 1}`;

    const capKey = key.charAt(0).toUpperCase() + key.slice(1);
    const sw = document.getElementById(`switch${capKey}`);
    if (sw && sw.checked !== isOn) sw.checked = isOn;

    const badge = document.getElementById(`badge-${key}`);
    if (badge) {
      badge.textContent = isOn ? 'เปิด' : 'ปิด';
      badge.style.color = isOn ? '#10b981' : 'var(--text-muted)';
    }

    const lblEl = document.getElementById(`label${capKey}`);
    if (lblEl) lblEl.textContent = label;

    const pill = document.getElementById(`quickPill${capKey}`);
    if (pill) pill.classList.toggle('on', isOn);

    const qName = document.getElementById(`quickName${capKey}`);
    if (qName) {
      qName.textContent = label;
      qName.title = label;
    }

    const qState = document.getElementById(`quickState${capKey}`);
    if (qState) qState.textContent = isOn ? 'เปิด' : 'ปิด';
  });
}

window.setControlMode = async function(mode, save = true) {
  if (save) {
    modeHoldUntil = Date.now() + 4500;
    FarmStorage.setControlMode(mode);
  }
  const btnAuto = document.getElementById('btnModeAuto');
  const btnManual = document.getElementById('btnModeManual');
  if (btnAuto && btnManual) {
    btnAuto.classList.toggle('active', mode === 'auto');
    btnManual.classList.toggle('active', mode === 'manual');
  }
  if (save) {
    let githubSynced = false;
    const targetHub = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
    try {
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(`${targetHub}/api/control`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode })
      });
      clearTimeout(tid);
      if (res.ok) {
        const j = await res.json();
        githubSynced = Boolean(j && j.githubSynced);
        if (githubSynced) showPowerToast(`⚡ เปลี่ยนโหมดเป็น ${mode.toUpperCase()} สำเร็จ!`, 'success');
      }
    } catch (_) {}
    if (!githubSynced) {
      const ghRes = await pushDirectGithubCommand(null, mode, 'SmartPowerPWA');
      if (ghRes && ghRes.ok) {
        showPowerToast(`✅ เปลี่ยนโหมดเป็น ${mode.toUpperCase()} สำเร็จ!`, 'success');
      } else if (ghRes && ghRes.error) {
        showPowerToast(`⚠️ ${ghRes.error}`, 'error');
      }
    }
  }
};

window.toggleQuickRelay = function(key) {
  const devices = FarmStorage.getDevices();
  window.toggleDevice(key, !devices[key]);
};

window.toggleDevice = async function(name, state) {
  // 1. Instant Optimistic UI + 5s Mutation Hold Guard + pending shimmer
  relayHoldUntil[name] = Date.now() + 5000;
  const devices = FarmStorage.setDevice(name, state);
  syncRelayUI(devices, FarmStorage.getRelayNames());
  const capKey = name.charAt(0).toUpperCase() + name.slice(1);
  const pill = document.getElementById(`quickPill${capKey}`);
  if (pill) pill.classList.add('pending');

  if (window.IoTFirebase && window.IoTFirebase.isConfigured()) {
    window.IoTFirebase.setRelay(name, state);
  }

  try {
    // 2. Tier-1 Fast Path: Send to active Cloud/Local Hub (Render 24/7 with GITHUB_TOKEN or Local SSE Tunnel)
    let githubSynced = false;
    const targetHub = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
    try {
      const controller = new AbortController();
      const tid = setTimeout(() => controller.abort(), 3500);
      const res = await fetch(`${targetHub}/api/control`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relay: name, state: Boolean(state) })
      });
      clearTimeout(tid);
      if (res.ok) {
        const json = await res.json();
        githubSynced = Boolean(json && json.githubSynced);
        if (githubSynced) {
          showPowerToast(`⚡ สั่ง ${name.toUpperCase()} ${state ? 'เปิด' : 'ปิด'} สำเร็จ!`, 'success');
        }
      }
    } catch (err) {
      console.warn('[Power Control] Hub unreachable, falling back to Direct GitHub:', err.message);
      if (targetHub !== '' && targetHub !== CLOUD_API_ORIGIN) {
        saveCachedHubUrl('');
        activeApiOrigin = null;
      }
    }

    // 3. Tier-2 Fallback: Direct GitHub Cloud API (backup if Render is cold-starting)
    if (!githubSynced) {
      showPowerToast(`⏳ กำลังส่งคำสั่ง ${name.toUpperCase()} ขึ้น GitHub Cloud...`, 'info');
      const ghRes = await pushDirectGithubCommand(devices, null, 'SmartPowerPWA');
      if (ghRes && ghRes.ok) {
        showPowerToast(`✅ สั่ง ${name.toUpperCase()} ${state ? 'เปิด' : 'ปิด'} ขึ้น GitHub สำเร็จ!`, 'success');
      } else {
        showPowerToast(`⚠️ ${(ghRes && ghRes.error) || 'ส่งคำสั่งไม่สำเร็จ'}`, 'error');
      }
    }
  } finally {
    if (pill) pill.classList.remove('pending');
  }
};

window.emergencyCutOffAll = async function() {
  const ok = window.AppUI
    ? await AppUI.confirm({
        title: '🛑 ตัดโหลดฉุกเฉินทั้งหมด',
        message: 'ยืนยันปิดโหลดไฟฟ้า Relay 1–4 ทุกช่องทันทีหรือไม่?',
        confirmText: 'ปิดทั้งหมดทันที',
        cancelText: 'ยกเลิก',
        danger: true
      })
    : true;
  if (!ok) return;
  const hold = Date.now() + 5000;
  ['relay1', 'relay2', 'relay3', 'relay4'].forEach(k => {
    relayHoldUntil[k] = hold;
    FarmStorage.setDevice(k, false);
  });
  syncRelayUI(FarmStorage.getDevices(), FarmStorage.getRelayNames());

  let githubSynced = false;
  try {
    const base = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 3500);
    const res = await fetch(`${base}/api/control`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emergencyOff: true })
    });
    clearTimeout(tid);
    if (res.ok) {
      const j = await res.json();
      githubSynced = Boolean(j && j.githubSynced);
    }
  } catch (_) {}

  const ghRes = !githubSynced ? await pushDirectGithubCommand({ relay1: false, relay2: false, relay3: false, relay4: false }, null, 'EmergencyCutoff') : { ok: true };
  if (ghRes && ghRes.ok) {
    showPowerToast('🛑 ตัดโหลดทั้งหมดขึ้น GitHub สำเร็จ!', 'success');
  } else if (ghRes && ghRes.error) {
    showPowerToast(`⚠️ ${ghRes.error}`, 'error');
  }

  if (window.IoTNotification) {
    window.IoTNotification.addNotif({
      title: '🛑 ตัดโหลดไฟฟ้าทั้งหมดฉุกเฉิน!',
      desc: 'สั่งปิด Relay 1–4 ทั้งหมดเรียบร้อยแล้วเพื่อความปลอดภัย',
      type: 'warning',
      sendToHub: false,
      playSound: true
    });
  }
};

// --- SCREEN 3: SMOOTH MONOTONE SPLINE CHARTS (PROPORTIONAL, ZERO-CLIP, ZERO FLOATING DOTS) ---
// Single Source of Truth: เตรียมชุดพิกัดเดียวสำหรับทั้งการลากเส้น (path) และการวาดจุด (circle)
// โดยห้ามให้จุดออฟไลน์ (isOfflineGap, 0V) มาทับลบจุดข้อมูลจริงที่มีค่า Y ต่างกันเด็ดขาด
function prepareSplinePoints(pts) {
  if (!Array.isArray(pts) || pts.length === 0) return [];
  if (pts.length === 1) return [pts[0]];

  const cleanPts = [pts[0]];
  for (let i = 1; i < pts.length; i++) {
    const cur = pts[i];
    const last = cleanPts[cleanPts.length - 1];
    const dx = cur.x - last.x;
    const dy = Math.abs(cur.y - last.y);

    // เก็บไว้เสมอถ้าห่างแกน X >= 1.2px หรือมีการกระโดดของค่าแกน Y >= 1.5px (เช่น พุ่งขึ้นจาก 0 หรือดิ่งลง 0)
    if (dx >= 1.2 || dy >= 1.5) {
      cleanPts.push(cur);
    } else {
      // อยู่พิกเซลใกล้กันและค่าแทบเท่ากัน: ให้ความสำคัญเก็บจุดข้อมูลจริง (ไม่ใช่ isOfflineGap) ไว้ก่อน
      const lastIsGap = Boolean(last.item && last.item.isOfflineGap);
      const curIsGap = Boolean(cur.item && cur.item.isOfflineGap);
      if (lastIsGap || !curIsGap) {
        cleanPts[cleanPts.length - 1] = cur;
      }
    }
  }
  return cleanPts;
}

function getSmoothSplinePath(cleanPts) {
  if (!cleanPts || cleanPts.length === 0) return '';
  if (cleanPts.length === 1) return `M ${cleanPts[0].x.toFixed(1)} ${cleanPts[0].y.toFixed(1)}`;
  if (cleanPts.length === 2) {
    return `M ${cleanPts[0].x.toFixed(1)} ${cleanPts[0].y.toFixed(1)} L ${cleanPts[1].x.toFixed(1)} ${cleanPts[1].y.toFixed(1)}`;
  }

  let d = `M ${cleanPts[0].x.toFixed(1)} ${cleanPts[0].y.toFixed(1)}`;
  for (let i = 0; i < cleanPts.length - 1; i++) {
    const p0 = i > 0 ? cleanPts[i - 1] : cleanPts[i];
    const p1 = cleanPts[i];
    const p2 = cleanPts[i + 1];
    const p3 = i < cleanPts.length - 2 ? cleanPts[i + 2] : p2;
    const dx = p2.x - p1.x;

    // หากจุดชิดกันมาก (< 1.5px เช่น ขอบขึ้น-ลงช่วงออฟไลน์) หรือห่างมาก (> 85px) ให้ลากเส้นตรงสะอาดๆ รับกับทุกจุดเป๊ะ
    if (dx < 1.5 || dx > 85) {
      d += ` L ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
      continue;
    }

    const span1 = p2.x - p0.x;
    const span2 = p3.x - p1.x;
    let s1 = span1 >= 1.0 ? (p2.y - p0.y) / span1 : 0;
    let s2 = span2 >= 1.0 ? (p3.y - p1.y) / span2 : 0;
    if ((p2.y - p1.y) * (p1.y - p0.y) <= 0) s1 = 0;
    if ((p3.y - p2.y) * (p2.y - p1.y) <= 0) s2 = 0;

    // Clamp จุดควบคุมไม่ให้เส้นโค้งพุ่งทะลุกรอบบนหรือมุดต่ำกว่าเส้น 0 เด็ดขาด
    const minY = Math.min(p1.y, p2.y);
    const maxY = Math.max(p1.y, p2.y);
    const cy1 = Math.max(minY, Math.min(maxY, p1.y + (s1 * dx) / 3));
    const cy2 = Math.max(minY, Math.min(maxY, p2.y - (s2 * dx) / 3));

    d += ` C ${(p1.x + dx / 3).toFixed(1)} ${cy1.toFixed(1)}, ${(p2.x - dx / 3).toFixed(1)} ${cy2.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

// คำนวณสเกลแกน Y ให้ได้เลขกลมสมมาตร (Top / Mid / Bot ห่างเท่ากันเป๊ะ ไม่มีเลขซ้ำหรือเลขขาด)
function computeNiceYScale(rawMin, rawMax, metricType) {
  const safeMin = Number.isFinite(rawMin) ? rawMin : 0;
  const safeMax = Number.isFinite(rawMax) ? rawMax : 0;

  if (metricType === 'power') {
    const target = Math.max(20, safeMax * 1.15);
    const steps = [20, 40, 60, 80, 100, 120, 150, 200, 250, 300, 400, 500, 600, 800, 1000, 1200, 1500, 2000, 2500, 3000, 4000, 5000, 6000, 8000, 10000, 15000, 20000, 25000];
    const max = steps.find(s => s >= target) || Math.ceil(target / 1000) * 1000;
    return { min: 0, max, fmt: (v) => v >= 10000 ? `${(v / 1000).toFixed(v % 1000 === 0 ? 0 : 1)}k` : String(Math.round(v)) };
  }

  if (metricType === 'voltage') {
    if (safeMax <= 0) {
      return { min: 0, max: 250, fmt: (v) => String(Math.round(v)) };
    }
    if (safeMin === 0 && safeMax > 0 && safeMax <= 250) {
      return { min: 0, max: 250, fmt: (v) => String(Math.round(v)) };
    }
    if (safeMin >= 200 && safeMax <= 248) {
      return { min: 200, max: 250, fmt: (v) => String(Math.round(v)) };
    }
    const min = Math.max(0, Math.floor((safeMin - 6) / 20) * 20);
    let max = Math.ceil((Math.max(250, safeMax) + 6) / 20) * 20;
    if (max <= min) max = min + 40;
    return { min, max, fmt: (v) => String(Math.round(v)) };
  }

  if (metricType === 'current') {
    const target = Math.max(0.20, safeMax * 1.15);
    const steps = [0.20, 0.40, 0.60, 0.80, 1.00, 1.50, 2.00, 3.00, 4.00, 5.00, 6.00, 8.00, 10.0, 15.0, 20.0, 30.0, 50.0, 100.0];
    const max = steps.find(s => s >= target) || 100.0;
    const dec = max < 10 ? 2 : 1;
    return { min: 0, max, fmt: (v) => Number(v).toFixed(dec) };
  }

  // energy (kWh): สเกลสมมาตรตามช่วงพลังงานสะสมจริง
  if (safeMax <= 1.2) {
    const steps = [0.20, 0.50, 1.00, 1.20, 1.50];
    const max = steps.find(s => s >= Math.max(0.20, safeMax * 1.12)) || 1.50;
    return { min: 0, max, fmt: (v) => Number(v).toFixed(2) };
  }
  const span = Math.max(0.20, (safeMax - safeMin) * 1.3);
  const halfSteps = [0.10, 0.20, 0.25, 0.50, 1.0, 2.0, 5.0, 10, 20, 25, 50, 100, 250, 500, 1000, 5000, 50000];
  const half = halfSteps.find(h => {
    const lo = Math.max(0, Math.floor((safeMin - h * 0.1) / h) * h);
    return (lo + h * 2) >= (safeMax + h * 0.08);
  }) || Math.ceil(span);
  const min = Math.max(0, Math.floor((safeMin - half * 0.1) / half) * half);
  const max = min + half * 2;
  const needsTwoDec = Math.abs((half * 10) - Math.round(half * 10)) > 0.001;
  const dec = (max < 10 || needsTwoDec) ? 2 : (max < 100 ? 1 : 0);
  return { min, max, fmt: (v) => Number(v).toFixed(dec) };
}

window.selectChartPoint = function(badgeId, badgeClass, dateStr, valStr, unit) {
  chartBadgeHoldUntil[badgeId] = Date.now() + 5000;
  const badgeEl = document.getElementById(badgeId);
  if (badgeEl) {
    badgeEl.className = `chart-card-badge ${badgeClass}`;
    badgeEl.textContent = `${dateStr}: ${valStr} ${unit}`;
  }
};

function renderSingleSplineChart({
  areaId, lineId, pointsId, emptyOverlayId, badgeId, axisId,
  yLabelTopId, yLabelMidId, yLabelBotId,
  series, unit, currentVal, isOnline, badgeClass, metricType, decimals = 1
}) {
  const areaEl = document.getElementById(areaId);
  const lineEl = document.getElementById(lineId);
  const pointsEl = document.getElementById(pointsId);
  const emptyEl = document.getElementById(emptyOverlayId);
  const badgeEl = document.getElementById(badgeId);
  const axisEl = document.getElementById(axisId);
  const yLabelTopEl = document.getElementById(yLabelTopId);
  const yLabelMidEl = document.getElementById(yLabelMidId);
  const yLabelBotEl = document.getElementById(yLabelBotId);

  const now = Date.now();
  let windowDuration = 24 * 3600 * 1000;
  let bucketMs = 5 * 60 * 1000; // 24 ชม.: ความละเอียดทุก 5 นาที (ไม่กดทับค่าพีค!)
  if (currentChartRange === '7d') {
    windowDuration = 7 * 24 * 3600 * 1000;
    bucketMs = 60 * 60 * 1000; // 7 วัน: ทุก 1 ชม.
  } else if (currentChartRange === '30d') {
    windowDuration = 30 * 24 * 3600 * 1000;
    bucketMs = 4 * 3600 * 1000; // 30 วัน: ทุก 4 ชม.
  }
  const windowStart = now - windowDuration;

  const rawInWindow = (Array.isArray(series) ? series : [])
    .filter(s => s && s.time && s.val !== null && s.val !== undefined && Number.isFinite(Number(s.val)) && s.time >= windowStart && s.time <= now + 60000)
    .map(s => ({ time: Number(s.time), val: Number(s.val) }))
    .sort((a, b) => a.time - b.time);

  // เชื่อมค่าปัจจุบัน (Live Telemetry) เข้าเป็นจุดขวาสุดของกราฟเสมอ เพื่อให้เส้นกราฟและแกน Y ตรงกับตัวเลข "ปัจจุบัน" 100%
  const hasLiveVal = isOnline && currentVal !== null && currentVal !== undefined && Number.isFinite(Number(currentVal));
  if (hasLiveVal) {
    rawInWindow.push({ time: now, val: Number(currentVal), isLive: true });
  }

  // จัดกลุ่มตามเวลา โดยรักษาค่าสูงสุด (Peak) สำหรับ Power/Current/Energy, เฉลี่ยเฉพาะค่า > 0 สำหรับ Voltage (ไม่เอา 0V มาถ่วงเป็น 125V), และใช้ค่าจริงล่าสุดสำหรับจุดขวาสุด
  const bucketMap = new Map();
  for (const s of rawInWindow) {
    const key = s.isLive ? 'LIVE_NOW' : String(Math.floor(s.time / bucketMs));
    const prev = bucketMap.get(key);
    if (!prev) {
      bucketMap.set(key, {
        time: s.time,
        sum: s.val,
        posSum: s.val > 0 ? s.val : 0,
        posCount: s.val > 0 ? 1 : 0,
        max: s.val,
        lastVal: s.val,
        count: 1,
        isLive: Boolean(s.isLive)
      });
    } else {
      if (s.time >= prev.time) {
        prev.time = s.time;
        prev.lastVal = s.val;
      }
      prev.sum += s.val;
      if (s.val > 0) {
        prev.posSum += s.val;
        prev.posCount += 1;
      }
      prev.max = Math.max(prev.max, s.val);
      prev.count += 1;
      if (s.isLive) prev.isLive = true;
    }
  }

  const bucketed = Array.from(bucketMap.values())
    .sort((a, b) => a.time - b.time)
    .map(b => {
      let val = b.sum / b.count;
      if (b.isLive) val = b.lastVal;
      else if (metricType === 'voltage') val = b.posCount > 0 ? (b.posSum / b.posCount) : 0;
      else if (metricType === 'power' || metricType === 'current' || metricType === 'energy') val = b.max;
      return { time: b.time, val, isLive: b.isLive };
    });

  // สำหรับ W / V / A (ไม่รวม kWh สะสม): ดรอปเส้นกราฟลง 0 ในช่วงที่ระบบออฟไลน์ (ทั้งช่วงอดีตและปัจจุบัน)
  const isDropToZeroMetric = metricType === 'power' || metricType === 'voltage' || metricType === 'current';
  const gapThresholdMs = currentChartRange === '30d'
    ? 5 * 3600 * 1000
    : (currentChartRange === '7d' ? 150 * 60 * 1000 : 15 * 60 * 1000);

  let inWindow = [];
  if (isDropToZeroMetric && bucketed.length >= 2) {
    for (let i = 0; i < bucketed.length - 1; i++) {
      const prev = bucketed[i];
      const next = bucketed[i + 1];
      inWindow.push(prev);
      const gap = next.time - prev.time;
      if (gap > gapThresholdMs) {
        const pad = Math.min(60000, Math.max(1000, Math.floor(gap * 0.05)));
        if (prev.val !== 0) {
          inWindow.push({ time: prev.time + pad, val: 0, isOfflineGap: true });
        }
        if (next.val !== 0) {
          inWindow.push({ time: next.time - pad, val: 0, isOfflineGap: true });
        }
      }
    }
    inWindow.push(bucketed[bucketed.length - 1]);
  } else {
    inWindow = bucketed.slice();
  }

  // กรณีกำลังออฟไลน์อยู่ในขณะนี้: ดรอปปลายกราฟ W/V/A ลง 0 จนถึงเวลาปัจจุบัน (kWh คงค่าสะสมเดิม)
  if (!isOnline && inWindow.length > 0) {
    const lastPt = inWindow[inWindow.length - 1];
    if (isDropToZeroMetric) {
      if (lastPt.val !== 0 && (now - lastPt.time) > 180000) {
        inWindow.push({ time: Math.min(now - 1000, lastPt.time + 60000), val: 0, isOfflineGap: true });
      }
      if ((now - lastPt.time) > 60000 || lastPt.val !== 0) {
        inWindow.push({ time: now, val: 0, isOfflineNow: true });
      }
    } else if ((now - lastPt.time) > 60000) {
      inWindow.push({ time: now, val: lastPt.val, isOfflineNow: true });
    }
  }

  const xMin = 46, plotW = 300, yBotLine = 80, plotH = 60;

  if (inWindow.length === 0) {
    if (areaEl) areaEl.setAttribute('d', '');
    if (lineEl) lineEl.setAttribute('d', '');
    if (pointsEl) pointsEl.innerHTML = '';
    if (axisEl) axisEl.innerHTML = '';
    if (yLabelTopEl) yLabelTopEl.textContent = '--';
    if (yLabelMidEl) yLabelMidEl.textContent = '--';
    if (yLabelBotEl) yLabelBotEl.textContent = '--';
    if (emptyEl) {
      emptyEl.style.display = 'flex';
      const rangeText = currentChartRange === '7d' ? '7 วัน' : currentChartRange === '30d' ? '30 วัน' : '24 ชม.';
      emptyEl.innerHTML = `<span>ยังไม่มีข้อมูลบันทึกในรอบ ${rangeText} (${isOnline ? 'รอเก็บข้อมูล...' : 'ออฟไลน์'})</span>`;
    }
    if (badgeEl) {
      badgeEl.className = `chart-card-badge ${badgeClass} offline`;
      badgeEl.textContent = isOnline
        ? 'รอข้อมูล...'
        : (isDropToZeroMetric ? `ออฟไลน์ • ${(0).toFixed(decimals)} ${unit}` : 'ออฟไลน์');
    }
    return;
  }

  if (emptyEl) emptyEl.style.display = 'none';
  const latestVal = hasLiveVal ? Number(currentVal) : inWindow[inWindow.length - 1].val;
  if (badgeEl && now >= (chartBadgeHoldUntil[badgeId] || 0)) {
    if (!isOnline) {
      badgeEl.className = `chart-card-badge ${badgeClass} offline`;
      badgeEl.textContent = isDropToZeroMetric
        ? `ออฟไลน์ • ${(0).toFixed(decimals)} ${unit}`
        : 'ออฟไลน์';
    } else {
      badgeEl.className = `chart-card-badge ${badgeClass}`;
      badgeEl.textContent = `ปัจจุบัน ${Number(latestVal).toFixed(decimals)} ${unit}`;
    }
  }

  // ดันกราฟชิดซ้ายจากจุดเริ่มมีข้อมูลจริง (ไม่ปล่อยซ้ายแหว่งลอยกลางอากาศ) และขยายออกจนเต็ม 24 ชม. / 7 วัน / 30 วัน เมื่อข้อมูลสะสมครบ
  const actualStart = inWindow.length >= 2
    ? inWindow[0].time
    : Math.min(inWindow[0].time - 30 * 60 * 1000, now - 3600 * 1000);
  const axisStart = Math.max(windowStart, actualStart);
  const axisEnd = now;
  const axisDuration = Math.max(60 * 1000, axisEnd - axisStart);

  if (axisEl) {
    const tickFractions = [0, 0.25, 0.5, 0.75, 1];
    const spanHours = axisDuration / (3600 * 1000);
    axisEl.innerHTML = tickFractions.map((frac, idx) => {
      const tx = xMin + frac * plotW;
      const anchor = idx === 0 ? 'start' : (idx === 4 ? 'end' : 'middle');
      const d = new Date(axisStart + frac * axisDuration);
      const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const txt = currentChartRange === '24h'
        ? hm
        : (spanHours <= 36 ? `${d.getDate()} ${THAI_MONTHS_SHORT[d.getMonth()]} ${hm}` : `${d.getDate()} ${THAI_MONTHS_SHORT[d.getMonth()]}`);
      return `<text x="${tx.toFixed(1)}" y="108" text-anchor="${anchor}" class="chart-x-label">${txt}</text>`;
    }).join('');
  }

  const vals = inWindow.map(s => Number(s.val));
  const rawMin = Math.min(...vals);
  const rawMax = Math.max(...vals);
  const yScale = computeNiceYScale(rawMin, rawMax, metricType);
  const scaleMin = yScale.min;
  const scaleMax = yScale.max;
  const scaleMid = (scaleMax + scaleMin) / 2;

  if (yLabelTopEl) yLabelTopEl.textContent = yScale.fmt(scaleMax);
  if (yLabelMidEl) yLabelMidEl.textContent = yScale.fmt(scaleMid);
  if (yLabelBotEl) yLabelBotEl.textContent = yScale.fmt(scaleMin);

  const pts = inWindow.map(item => {
    const timeRatio = Math.max(0, Math.min(1, (item.time - axisStart) / axisDuration));
    const x = xMin + timeRatio * plotW;
    const ratio = (Number(item.val) - scaleMin) / ((scaleMax - scaleMin) || 1);
    const y = yBotLine - Math.max(0, Math.min(1, ratio)) * plotH;
    return { x, y, item };
  });

  const drawnPts = prepareSplinePoints(pts);
  const linePath = getSmoothSplinePath(drawnPts);
  if (lineEl) lineEl.setAttribute('d', linePath);
  if (areaEl && drawnPts.length > 0) {
    areaEl.setAttribute('d', `${linePath} L ${drawnPts[drawnPts.length - 1].x.toFixed(1)} ${yBotLine} L ${drawnPts[0].x.toFixed(1)} ${yBotLine} Z`);
  }

  // Save drawnPts for interactive touch/mouse crosshair scrubbing
  const capMetric = metricType === 'voltage' ? 'Voltage'
    : (metricType === 'current' ? 'Current' : (metricType === 'energy' ? 'Energy' : 'Power'));
  chartDrawnPtsMap[metricType] = {
    pts: drawnPts,
    badgeId,
    badgeClass,
    unit,
    decimals,
    crosshairId: `crosshair${capMetric}`,
    hoverDotId: `hoverDot${capMetric}`
  };

  // วาดจุดกลมจาก drawnPts (ชุดพิกัดเดียวกับเส้นกราฟ 100% — ไม่มีวันเกิดจุดลอยหลุดจากเส้น!) เว้นระยะห่างตามพิกเซลจริง (>= 32px) และเน้นจุดขวาสุดเสมอ
  if (pointsEl && drawnPts.length > 0) {
    const picked = [];
    let lastDotX = -999;
    const lastDrawn = drawnPts[drawnPts.length - 1];
    for (let i = 0; i < drawnPts.length - 1; i++) {
      const p = drawnPts[i];
      if (p.item && p.item.isOfflineGap) continue;
      if (p.x - lastDotX >= 32) {
        if (lastDrawn.x - p.x >= 14) {
          picked.push(p);
          lastDotX = p.x;
        }
      }
    }
    picked.push(lastDrawn); // จุดขวาสุด (ค่าปัจจุบัน) แสดงเสมอ

    pointsEl.innerHTML = picked.map((p, idx) => {
      const isLast = idx === picked.length - 1;
      const d = new Date(p.item.time);
      const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const label = currentChartRange === '24h'
        ? hm
        : `${d.getDate()} ${THAI_MONTHS_SHORT[d.getMonth()]} ${hm}`;
      const r = isLast ? '4' : '3.2';
      const cls = `chart-point ${badgeClass}${isLast ? ' live' : ''}`;
      return `<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="${r}" class="${cls}" onclick="selectChartPoint('${badgeId}', '${badgeClass}', '${label}', '${Number(p.item.val).toFixed(decimals)}', '${unit}')"></circle>`;
    }).join('');
  }
}

function isSaneHistoryPoint(h) {
  if (!h || typeof h !== 'object') return false;
  const v = Number(h.voltage);
  const c = Number(h.current);
  const p = Number(h.power);
  const e = Number(h.energy);
  const f = h.frequency !== undefined ? Number(h.frequency) : 50;
  const pf = h.pf !== undefined ? Number(h.pf) : 1;

  if (![v, c, p, e, f, pf].every(Number.isFinite)) return false;
  if (v < 0 || v > 300 || (v > 0 && v < 60)) return false;
  if (c < 0 || c > 20) return false;
  if (p < 0 || p > 4800) return false;
  if (e < 0 || e > 99999) return false;
  if (f !== 0 && (f < 45 || f > 65)) return false;
  if (pf < 0 || pf > 1.05) return false;
  if (v > 0 && c >= 0.05 && p > (v * c * 1.05 + 30)) return false;
  if (p > 200 && pf < 0.05) return false;
  return true;
}

function filterIsolatedSpikes(sortedList) {
  if (!Array.isArray(sortedList) || sortedList.length < 3) return Array.isArray(sortedList) ? sortedList : [];
  const out = [];
  for (let i = 0; i < sortedList.length; i++) {
    const cur = sortedList[i];
    if (i > 0 && i < sortedList.length - 1) {
      const prev = sortedList[i - 1];
      const next = sortedList[i + 1];
      const w = Number(cur.power || 0);
      const a = Number(cur.current || 0);
      const e = Number(cur.energy || 0);
      const maxNeighborW = Math.max(Number(prev.power || 0), Number(next.power || 0));
      const maxNeighborA = Math.max(Number(prev.current || 0), Number(next.current || 0));
      const maxNeighborE = Math.max(Number(prev.energy || 0), Number(next.energy || 0));

      if (w > 200 && w > Math.max(maxNeighborW * 3.0, maxNeighborW + 150)) continue;
      if (a > 0.9 && a > Math.max(maxNeighborA * 3.0, maxNeighborA + 0.6)) continue;
      if (e > maxNeighborE + 2.0) continue;

      // Drop isolated brief (< 12 min) fake 0V/0W/0A watchdog blips sandwiched between two >= 60V points
      const v = Number(cur.voltage || 0);
      const prevV = Number(prev.voltage || 0);
      const nextV = Number(next.voltage || 0);
      if (v === 0 && w === 0 && a === 0 && prevV >= 60 && nextV >= 60 && (Number(next.time) - Number(prev.time)) <= 12 * 60 * 1000) {
        continue;
      }

      // Drop stale ghost replay points (active load > 5W replayed > 3h later with identical V/W/A/E during offline period)
      const prevGap = Number(cur.time) - Number(prev.time);
      const nextGap = Number(next.time) - Number(cur.time);
      const sameAsPrev = prevV === v && Number(prev.power || 0) === w && Number(prev.current || 0) === a && Number(prev.energy || 0) === e;
      const sameAsNext = nextV === v && Number(next.power || 0) === w && Number(next.current || 0) === a && Number(next.energy || 0) === e;
      const isStaleReplay = w > 5 && (
        (prevGap > 3 * 3600 * 1000 && sameAsPrev) ||
        (prevGap > 3 * 3600 * 1000 && Number(prev.energy || 0) === e && nextGap > 3 * 3600 * 1000 && sameAsNext) ||
        (prevV === 0 && Number(prev.energy || 0) === e && prevGap > 3 * 3600 * 1000 && (nextV === 0 || nextGap > 3 * 3600 * 1000))
      );
      if (isStaleReplay) continue;
    }
    out.push(cur);
  }
  return out;
}

window.renderAllEsp32Charts = function(history, isOnline, telemetry = {}) {
  const list = Array.isArray(history)
    ? filterIsolatedSpikes(history.filter(isSaneHistoryPoint).sort((a, b) => Number(a.time) - Number(b.time)))
    : [];
  const safeTelemetry = isSaneHistoryPoint(telemetry) ? telemetry : {};
  renderSingleSplineChart({
    areaId: 'pathPowerArea', lineId: 'pathPowerLine', pointsId: 'pointsPower',
    emptyOverlayId: 'emptyChartPower', badgeId: 'chartBadgePower', axisId: 'axisPower',
    yLabelTopId: 'yLabelTopPower', yLabelMidId: 'yLabelMidPower', yLabelBotId: 'yLabelBotPower',
    series: list.map(h => ({ time: h.time, val: h.power })),
    unit: 'W', currentVal: safeTelemetry.power, isOnline, badgeClass: 'power', metricType: 'power', decimals: 1
  });
  renderSingleSplineChart({
    areaId: 'pathVoltageArea', lineId: 'pathVoltageLine', pointsId: 'pointsVoltage',
    emptyOverlayId: 'emptyChartVoltage', badgeId: 'chartBadgeVoltage', axisId: 'axisVoltage',
    yLabelTopId: 'yLabelTopVoltage', yLabelMidId: 'yLabelMidVoltage', yLabelBotId: 'yLabelBotVoltage',
    series: list.map(h => ({ time: h.time, val: h.voltage })),
    unit: 'V', currentVal: safeTelemetry.voltage, isOnline, badgeClass: 'volt', metricType: 'voltage', decimals: 1
  });
  renderSingleSplineChart({
    areaId: 'pathCurrentArea', lineId: 'pathCurrentLine', pointsId: 'pointsCurrent',
    emptyOverlayId: 'emptyChartCurrent', badgeId: 'chartBadgeCurrent', axisId: 'axisCurrent',
    yLabelTopId: 'yLabelTopCurrent', yLabelMidId: 'yLabelMidCurrent', yLabelBotId: 'yLabelBotCurrent',
    series: list.map(h => ({ time: h.time, val: h.current })),
    unit: 'A', currentVal: safeTelemetry.current, isOnline, badgeClass: 'curr', metricType: 'current', decimals: 3
  });
  // Build monotonic cumulative Energy (kWh) series: skip brief energy === 0 dips when surrounding/previous energy > 0.1
  const hasSignificantEnergy = list.some(h => Number(h.energy || 0) > 0.1);
  let lastPositiveEnergy = 0;
  const energySeries = [];
  for (let i = 0; i < list.length; i++) {
    const val = Number(list[i].energy || 0);
    if (val === 0 && (lastPositiveEnergy > 0.1 || hasSignificantEnergy)) {
      continue;
    }
    if (val > 0.1) lastPositiveEnergy = val;
    energySeries.push({ time: list[i].time, val });
  }
  const safeEnergyLive = (Number(safeTelemetry.energy || 0) === 0 && lastPositiveEnergy > 0.1)
    ? undefined
    : safeTelemetry.energy;

  renderSingleSplineChart({
    areaId: 'pathEnergyArea', lineId: 'pathEnergyLine', pointsId: 'pointsEnergy',
    emptyOverlayId: 'emptyChartEnergy', badgeId: 'chartBadgeEnergy', axisId: 'axisEnergy',
    yLabelTopId: 'yLabelTopEnergy', yLabelMidId: 'yLabelMidEnergy', yLabelBotId: 'yLabelBotEnergy',
    series: energySeries,
    unit: 'kWh', currentVal: safeEnergyLive, isOnline, badgeClass: 'energy', metricType: 'energy', decimals: 3
  });
  updateGraphKpis(list, safeTelemetry, isOnline);
};

function mergeHistoryPoints(existing, incoming) {
  const now = Date.now();
  const cutoff = now - 30 * 24 * 3600 * 1000;
  const buckets = new Map();

  const ingest = (arr) => {
    if (!Array.isArray(arr)) return;
    for (const p of arr) {
      if (!isSaneHistoryPoint(p)) continue;
      const t = Number(p.time);
      if (!Number.isFinite(t) || t < cutoff || t > now + 60000) continue;
      const key = Math.floor(t / 60000);
      const prev = buckets.get(key);
      if (!prev || t >= Number(prev.time)) {
        buckets.set(key, {
          time: t,
          voltage: Number(p.voltage || 0),
          current: Number(p.current || 0),
          power: Number(p.power || 0),
          energy: Number(p.energy || 0),
          frequency: Number(p.frequency || 0),
          pf: Number(p.pf || 0)
        });
      }
    }
  };

  ingest(existing);
  ingest(incoming);
  const sorted = Array.from(buckets.values()).sort((a, b) => a.time - b.time);
  return filterIsolatedSpikes(sorted);
}

async function fetchHistoryForRange(range = currentChartRange, force = false) {
  const safeRange = ['24h', '7d', '30d', 'all'].includes(range) ? range : '24h';
  const now = Date.now();
  if (!force && historyRangeFetchAt[safeRange] && (now - historyRangeFetchAt[safeRange] < 30000)) {
    return;
  }
  if (historyFetchInFlight) return historyFetchInFlight;

  historyFetchInFlight = (async () => {
    try {
      const origin = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
      const apiUrl = origin ? `${origin}/api/history?range=${safeRange}` : `/api/history?range=${safeRange}`;
      let fetchedList = null;

      const apiRes = await tryFetchJson(apiUrl, 6000);
      if (apiRes && Array.isArray(apiRes.history) && apiRes.history.length > 0) {
        fetchedList = apiRes.history;
      }

      // Fallback to raw GitHub persistent history.json (0 API rate-limit) if Hub is unreachable or empty
      if (!fetchedList || fetchedList.length === 0) {
        const ghRes = await tryFetchJson(`${GITHUB_RAW_HISTORY_URL}?t=${Math.floor(now / 60000)}`, 6000);
        if (ghRes) {
          const ghArr = Array.isArray(ghRes.history) ? ghRes.history : (Array.isArray(ghRes) ? ghRes : []);
          if (ghArr.length > 0) fetchedList = ghArr;
        }
      }

      historyRangeFetchAt[safeRange] = Date.now();

      if (fetchedList && fetchedList.length > 0) {
        const prevHist = (window.latestEsp32Data && Array.isArray(window.latestEsp32Data.history) && window.latestEsp32Data.history.length > 0)
          ? window.latestEsp32Data.history
          : (FarmStorage.getHistoryCache ? FarmStorage.getHistoryCache() : []);
        const merged = mergeHistoryPoints(prevHist, fetchedList);
        if (merged.length > 0) {
          if (FarmStorage.saveHistoryCache) FarmStorage.saveHistoryCache(merged);
          window.latestEsp32Data = {
            ...(window.latestEsp32Data || { online: esp32Online, telemetry: {} }),
            history: merged
          };
          if (window.renderAllEsp32Charts) {
            window.renderAllEsp32Charts(merged, esp32Online, (window.latestEsp32Data && window.latestEsp32Data.telemetry) || {});
          }
        }
      }
    } catch (_) {
    } finally {
      historyFetchInFlight = null;
    }
  })();
  return historyFetchInFlight;
}

window.setGraphRange = function(range) {
  currentChartRange = range;
  ['24h', '7d', '30d'].forEach(r => {
    const btn = document.getElementById(`btnRange${r}`);
    if (btn) btn.classList.toggle('active', r === range);
  });
  if (window.latestEsp32Data) {
    window.renderAllEsp32Charts(window.latestEsp32Data.history || [], esp32Online, window.latestEsp32Data.telemetry);
  }
  fetchHistoryForRange(range);
};

// --- FAST HUB DISCOVERY + TELEMETRY POLLING ---
async function tryFetchJson(url, timeoutMs = 2200) {
  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: 'no-store', signal: controller.signal });
    clearTimeout(tid);
    if (res.ok) return await res.json();
  } catch (_) {
    clearTimeout(tid);
  }
  return null;
}

async function fetchEsp32Telemetry() {
  if (telemetryFetchInFlight) return telemetryFetchInFlight;
  telemetryFetchInFlight = (async () => {
    try {
      const host = window.location.hostname;
      const isSelfServer = host === 'localhost' || host === '127.0.0.1' || host.endsWith('.trycloudflare.com') || host.endsWith('.onrender.com');
      let successData = null;

      // 1. If we already locked onto a working origin, hit it directly
      if (activeApiOrigin !== null) {
        const data = await tryFetchJson(activeApiOrigin ? `${activeApiOrigin}/api/status` : '/api/status', 4000);
        if (data) {
          successData = data;
        } else {
          // Cached hub went down (e.g. PC restarted with new tunnel), close stale SSE & re-discover immediately
          if (sseSource) {
            try { sseSource.close(); } catch (_) {}
            sseSource = null;
            sseOrigin = null;
          }
          if (activeApiOrigin !== '' && activeApiOrigin !== CLOUD_API_ORIGIN) {
            saveCachedHubUrl('');
          }
          activeApiOrigin = null;
          sseConnected = false;
        }
      }

  // 2. Fast Initial Discovery (parallel race between cached Tunnel & Render!)
  if (activeApiOrigin === null) {
    if (isSelfServer) {
      const data = await tryFetchJson('/api/status', 4000);
      if (data) {
        successData = data;
        activeApiOrigin = '';
        connectRealtimeStream('');
      }
    } else {
      const cachedHub = getCachedHubUrl();
      if (cachedHub) {
        // Race cached Tunnel (fast!) vs Render discovery
        const hubData = await tryFetchJson(`${cachedHub}/api/status`, 3000);
        if (hubData && hubData.github) {
          successData = hubData;
          activeApiOrigin = cachedHub;
          window.__discoveredHubUrl = cachedHub;
          connectRealtimeStream(cachedHub);
        } else {
          saveCachedHubUrl('');
        }
      }

      if (!successData) {
        const renderData = await tryFetchJson(`${CLOUD_API_ORIGIN}/api/status`, 6000);
        if (renderData) {
          const advertisedHub = renderData.relays && renderData.relays._hubUrl ? String(renderData.relays._hubUrl).replace(/\/+$/, '') : '';
          if (advertisedHub.startsWith('https://')) {
            const tunnelData = await tryFetchJson(`${advertisedHub}/api/status`, 4000);
            if (tunnelData) {
              successData = tunnelData;
              activeApiOrigin = advertisedHub;
              window.__discoveredHubUrl = advertisedHub;
              saveCachedHubUrl(advertisedHub);
              connectRealtimeStream(advertisedHub);
            }
          }
          if (!successData) {
            successData = renderData;
            activeApiOrigin = CLOUD_API_ORIGIN;
            connectRealtimeStream(CLOUD_API_ORIGIN);
          }
        }
      }
    }
  }

  // 3. Direct GitHub Cloud merge ONLY when server has no live PZEM/board data (prevents 403 storms!)
  const hasServerBoardData = Boolean(successData && successData.github && successData.online);
  if (!hasServerBoardData) {
    const fetched = await fetchDirectGithubState(false);
    if (fetched && fetched.state && fetched.state.telemetry) {
      const gh = fetched.state;
      const isRawCdn = !fetched.sha;
      const onlineWindowSec = isRawCdn ? 420 : 300;
      const lastMs = gh.telemetry.last_seen ? new Date(gh.telemetry.last_seen).getTime() : Date.now();
      const secAgo = Math.max(0, Math.round((Date.now() - lastMs) / 1000));
      successData = {
        online: secAgo < onlineWindowSec,
        secondsAgo: secAgo,
        fromRawCdn: isRawCdn,
        device: { id: 'esp32-relay-x4', name: 'บอร์ด ESP32 Relay + PZEM-004T (GitHub Cloud)', ip: gh.telemetry.ip_address, rssi: gh.telemetry.rssi },
        telemetry: gh.telemetry,
        relays: {
          relay1: Boolean(gh.commands?.relay1),
          relay2: Boolean(gh.commands?.relay2),
          relay3: Boolean(gh.commands?.relay3),
          relay4: Boolean(gh.commands?.relay4)
        },
        controlMode: gh.commands?.mode || 'manual',
        display: gh.display || null,
        targets: (successData && successData.targets) ? successData.targets : FarmStorage.getTargets(),
        history: (successData && Array.isArray(successData.history)) ? successData.history : [],
        messages: (successData && Array.isArray(successData.messages)) ? successData.messages : [],
        devices: (successData && Array.isArray(successData.devices)) ? successData.devices : [],
        s3Server: (successData && successData.s3Server) ? successData.s3Server : null
      };
    }
  }

  if (successData) {
    consecutiveFetchFailures = 0;
    if (successData.github !== undefined) {
      window.__hasAuthoritativeServerWatchdog = true;
    }
    updateEsp32UI(successData);
  } else {
    consecutiveFetchFailures++;
    // Keep last known UI/online state across 2 transient client network failures; never fire false offline alert
    if (consecutiveFetchFailures >= 3 || !window.latestEsp32Data) {
      updateEsp32UI({ online: false, telemetry: {}, authoritativeOffline: false });
    }
  }
    } finally {
      telemetryFetchInFlight = null;
    }
  })();
  return telemetryFetchInFlight;
}

function setChip(el, text, isWarn) {
  if (!el) return;
  el.textContent = text;
  el.className = `pzem-status-chip ${isWarn ? 'warn' : 'ok'}`;
}

function updateEsp32UI(data, opts = {}) {
  esp32Online = Boolean(data && data.online);
  window.updateEsp32UI = updateEsp32UI;

  const now = Date.now();
  const targets = { ...FarmStorage.getTargets(), ...(data.targets || {}) };
  const t = data.telemetry || {};

  const homeBadge = document.getElementById('homeConnBadge');
  const homeDot = document.getElementById('homeConnDot');
  const homeText = document.getElementById('homeConnText');

  const heroPowerEl = document.getElementById('heroPowerValue');
  const heroCostEl = document.getElementById('heroEstCost');
  const heroFillEl = document.getElementById('heroLoadBarFill');
  const heroPctEl = document.getElementById('heroLoadPercentText');
  const heroTariffEl = document.getElementById('heroTariffText');

  const elVolt = document.getElementById('sensorVoltage');
  const elCurr = document.getElementById('sensorCurrent');
  const elPow = document.getElementById('sensorPower');
  const elEn = document.getElementById('sensorEnergy');
  const elFreq = document.getElementById('sensorFrequency');
  const elPf = document.getElementById('sensorPf');

  const chipVolt = document.getElementById('chipVoltage');
  const chipCurr = document.getElementById('chipCurrent');
  const chipPow = document.getElementById('chipPower');
  const chipEn = document.getElementById('chipEnergy');
  const chipFreq = document.getElementById('chipFrequency');
  const chipPf = document.getElementById('chipPf');

  const bridgeDot = document.getElementById('bridgeStatusDot');
  const bridgeTitle = document.getElementById('bridgeStatusTitle');
  const bridgeBadge = document.getElementById('bridgeStatusBadge');
  const bridgeDesc = document.getElementById('bridgeStatusDesc');

  const devHeaderBadge = document.getElementById('devStatusHeaderBadge');
  const devHeaderDot = document.getElementById('devStatusHeaderDot');
  const devHeaderText = document.getElementById('devStatusHeaderText');
  const badgeIds = ['badgeDeviceSensor', 'badgeDeviceMist', 'badgeDeviceFan', 'badgeDeviceLight', 'badgeDeviceBox'];

  // Apply relay states respecting Mutation Hold Guard (prevents stale polls/SSE ticks from snapping toggles back)
  if (data.relays) {
    ['relay1', 'relay2', 'relay3', 'relay4'].forEach(k => {
      if (data.relays[k] !== undefined) {
        if (now > (relayHoldUntil[k] || 0)) {
          FarmStorage.setDevice(k, Boolean(data.relays[k]));
        }
      }
    });
    syncRelayUI(FarmStorage.getDevices(), data.relayNames || FarmStorage.getRelayNames());
  }

  if (data.controlMode && now > modeHoldUntil) {
    setControlMode(data.controlMode, false);
  }

  if (esp32Online) {
    const hasPzem = t.voltage !== null && t.voltage !== undefined && (t.pzem_valid !== false || Number(t.voltage) > 0);
    const tariff = Number(targets.tariffRate || 4.20);
    const maxPower = Number(targets.powerMax || 2200);
    const syncTag = sseConnected ? '⚡ Live' : `${data.secondsAgo !== null ? data.secondsAgo + 's' : 'Online'}`;

    if (homeBadge) {
      homeBadge.className = 'hero-conn-icon online';
      homeBadge.title = `เชื่อมต่อออนไลน์ (${syncTag})`;
    }

    if (bridgeDot) bridgeDot.className = 'esp32-bridge-dot';
    if (bridgeTitle) bridgeTitle.textContent = 'สถานะ ESP32 + PZEM-004T: ออนไลน์';
    if (bridgeBadge) { bridgeBadge.className = 'esp32-badge-tag'; bridgeBadge.textContent = sseConnected ? 'Real-Time SSE' : 'เชื่อมต่อแล้ว'; }
    if (bridgeDesc) bridgeDesc.textContent = `รับสัญญาณล่าสุดเมื่อ ${data.secondsAgo || 0} วิ (IP: ${data.device?.ip || '--'}, RSSI: ${data.device?.rssi ?? t.rssi ?? '--'} dBm)`;

    if (devHeaderBadge) devHeaderBadge.className = 'sub-online-badge';
    if (devHeaderDot) devHeaderDot.className = 'sub-online-dot';
    if (devHeaderText) devHeaderText.textContent = 'ออนไลน์';
    ['badgeDeviceMist', 'badgeDeviceFan'].forEach(id => {
      const b = document.getElementById(id);
      if (b) { b.className = 'device-card-badge'; b.textContent = 'ออนไลน์'; }
    });

    const sensorBadge = document.getElementById('badgeDeviceSensor');
    if (hasPzem) {
      const v = Number(t.voltage);
      const a = Number(t.current || 0);
      const w = Number(t.power || 0);
      const kwh = Number(t.energy || 0);
      const hz = Number(t.frequency || 0);
      const pf = Number(t.pf || 0);
      const loadPct = Math.min(100, Math.round((w / maxPower) * 100));

      const billing = FarmStorage.getBilling();
      const cycleKwh = Math.max(0, kwh - Number(billing.baselineKwh || 0));
      const cycleCost = calculateElectricityCost(cycleKwh, billing);

      if (heroPowerEl) heroPowerEl.innerHTML = `${w.toFixed(1)} <small>W</small>`;
      if (heroCostEl) heroCostEl.textContent = `฿${cycleCost.toFixed(2)}`;
      const costLblEl = document.getElementById('heroEstCostLabel');
      if (costLblEl) costLblEl.textContent = billing.mode === 'pea' ? 'ค่าไฟรอบบิลนี้ (PEA)' : 'ค่าไฟรอบบิลนี้';
      if (heroFillEl) heroFillEl.style.width = `${loadPct}%`;
      if (heroPctEl) heroPctEl.textContent = `โหลดใช้งาน: ${loadPct}% ของพิกัด ${maxPower} W`;
      if (heroTariffEl) heroTariffEl.textContent = billing.mode === 'pea'
        ? `PEA + Ft ${Number(billing.ftRate || 0.3972).toFixed(2)}`
        : `อัตรา ${Number(billing.tariffRate || tariff).toFixed(2)} ฿/หน่วย`;

      lastTelemetryUpdatedAt = Date.now() - Math.max(0, Number(data.secondsAgo || 0)) * 1000;
      lastTelemetryRssi = data.device?.rssi ?? t.rssi ?? null;
      updateFreshnessBar();
      updateHeroBillingSub(kwh, billing);

      if (elVolt) elVolt.textContent = `${v.toFixed(1)} V`;
      if (elCurr) elCurr.textContent = `${a.toFixed(3)} A`;
      if (elPow) elPow.textContent = `${w.toFixed(1)} W`;
      if (elEn) elEn.textContent = `${kwh.toFixed(3)} kWh`;
      if (elFreq) elFreq.textContent = `${hz.toFixed(1)} Hz`;
      if (elPf) elPf.textContent = `${pf.toFixed(2)}`;

      setChip(chipVolt, v > targets.voltageMax ? 'ไฟเกิน' : (v < targets.voltageMin ? 'ไฟตก' : 'ปกติ'), v > targets.voltageMax || v < targets.voltageMin);
      setChip(chipCurr, a > targets.currentMax ? 'เกินพิกัด' : 'ปกติ', a > targets.currentMax);
      setChip(chipPow, w > targets.powerMax ? 'Overload' : 'ปกติ', w > targets.powerMax);
      setChip(chipEn, `฿${(kwh * tariff).toFixed(2)}`, false);
      setChip(chipFreq, (hz < targets.freqMin || hz > targets.freqMax) ? 'ผิดปกติ' : 'เสถียร', hz < targets.freqMin || hz > targets.freqMax);
      setChip(chipPf, (w > 50 && pf < targets.pfMin) ? 'PF ต่ำ' : 'ดีมาก', w > 50 && pf < targets.pfMin);
      if (sensorBadge) { sensorBadge.className = 'device-card-badge'; sensorBadge.textContent = 'ออนไลน์'; }
    } else {
      if (heroPowerEl) heroPowerEl.innerHTML = `-- <small>W</small>`;
      if (heroCostEl) heroCostEl.textContent = '฿0.00';
      if (heroFillEl) heroFillEl.style.width = '0%';
      if (heroPctEl) heroPctEl.textContent = 'รอสัญญาณไฟ AC จากเซนเซอร์ PZEM-004T';

      if (elVolt) elVolt.textContent = '-- V';
      if (elCurr) elCurr.textContent = '-- A';
      if (elPow) elPow.textContent = '-- W';
      if (elEn) elEn.textContent = '-- kWh';
      if (elFreq) elFreq.textContent = '-- Hz';
      if (elPf) elPf.textContent = '--';

      [chipVolt, chipCurr, chipPow, chipEn, chipFreq, chipPf].forEach(c => {
        if (c) { c.textContent = 'รอค่า PZEM'; c.className = 'pzem-status-chip'; }
      });
      if (sensorBadge) { sensorBadge.className = 'device-card-badge offline'; sensorBadge.textContent = 'รอค่า PZEM'; }
    }
  } else {
    if (homeBadge) {
      homeBadge.className = 'hero-conn-icon offline';
      homeBadge.title = 'ออฟไลน์ (รอสัญญาณ)';
    }

    if (heroPowerEl) heroPowerEl.innerHTML = `-- <small>W</small>`;
    if (heroCostEl) heroCostEl.textContent = '฿0.00';
    if (heroFillEl) heroFillEl.style.width = '0%';

    if (elVolt) elVolt.textContent = '-- V';
    if (elCurr) elCurr.textContent = '-- A';
    if (elPow) elPow.textContent = '-- W';
    if (elEn) elEn.textContent = '-- kWh';
    if (elFreq) elFreq.textContent = '-- Hz';
    if (elPf) elPf.textContent = '--';

    if (bridgeDot) bridgeDot.className = 'esp32-bridge-dot offline';
    if (bridgeTitle) bridgeTitle.textContent = 'สถานะ ESP32: ออฟไลน์';
    if (bridgeBadge) { bridgeBadge.className = 'esp32-badge-tag offline'; bridgeBadge.textContent = 'รอเชื่อมต่อ'; }
    if (bridgeDesc) bridgeDesc.textContent = 'ยังไม่มีสัญญาณจากบอร์ด ESP32 + PZEM-004T';

    if (devHeaderBadge) devHeaderBadge.className = 'sub-online-badge offline';
    if (devHeaderDot) devHeaderDot.className = 'sub-online-dot offline';
    if (devHeaderText) devHeaderText.textContent = 'ออฟไลน์';
    badgeIds.forEach(id => {
      const b = document.getElementById(id);
      if (b) { b.className = 'device-card-badge offline'; b.textContent = 'ออฟไลน์'; }
    });
  }

  // Ingest server messages BEFORE evaluateTelemetry so server watchdog dedup timestamps are populated first
  if (!opts.fromSSE && data && window.IoTNotification) {
    if (typeof window.IoTNotification.noteServerConnectivityMessages === 'function') {
      window.IoTNotification.noteServerConnectivityMessages(data);
    }
    if (typeof window.IoTNotification.ingestServerStatus === 'function') {
      window.IoTNotification.ingestServerStatus(data);
    }
  }

  // Always evaluate telemetry (including offline transitions & 0V/pzem_valid===false power outages)
  if (window.IoTNotification && window.IoTNotification.evaluateTelemetry) {
    window.IoTNotification.evaluateTelemetry(data);
  }

  const s3Badge = document.getElementById('badgeDeviceBox');
  if (s3Badge && data.s3Server) {
    if (data.s3Server.online) {
      s3Badge.className = 'device-card-badge';
      s3Badge.textContent = `ออนไลน์ (${data.s3Server.written || 0} log)`;
    } else {
      s3Badge.className = 'device-card-badge offline';
      s3Badge.textContent = 'ออฟไลน์';
    }
  }

  const lvglBadge = document.getElementById('badgeDeviceLight');
  if (lvglBadge && data.display) {
    const dispTs = data.display.last_seen ? new Date(data.display.last_seen).getTime() : 0;
    const dispOnline = Boolean(data.display.online && (Date.now() - dispTs < 180000));
    lvglBadge.className = dispOnline ? 'device-card-badge' : 'device-card-badge offline';
    lvglBadge.textContent = dispOnline ? 'ออนไลน์' : 'รอเชื่อมต่อ';
  }

  // Sync server-managed schedules, timers, billing, safety, quietHours from /api/status or SSE
  if (Array.isArray(data.schedules)) {
    schedules = data.schedules;
    FarmStorage.setSchedules(schedules);
    renderScheduleList();
    updateAutoSummaryCard();
  }
  if (data.timers && typeof data.timers === 'object') {
    activeTimersMap = data.timers;
    FarmStorage.setTimers(activeTimersMap);
    renderCountdownBadges();
    updateAutoSummaryCard();
  }
  if (data.billing && typeof data.billing === 'object') {
    FarmStorage.setBilling(data.billing);
    initBillingUI();
  }
  if (data.safety && typeof data.safety === 'object') {
    FarmStorage.setSafety(data.safety);
    initSafetyUI();
  }
  if (data.quietHours && typeof data.quietHours === 'object') {
    FarmStorage.setQuietHours(data.quietHours);
    initQuietHoursUI();
  }

  // Non-destructive history merge: never wipe cached/in-memory history when Render restarts with []
  const prevHist = (window.latestEsp32Data && Array.isArray(window.latestEsp32Data.history) && window.latestEsp32Data.history.length > 0)
    ? window.latestEsp32Data.history
    : (FarmStorage.getHistoryCache ? FarmStorage.getHistoryCache() : []);
  const incomingHist = Array.isArray(data.history) ? data.history : [];
  const mergedHistory = incomingHist.length > 0
    ? mergeHistoryPoints(prevHist, incomingHist)
    : prevHist;
  if (incomingHist.length > 0 && mergedHistory.length > 0 && FarmStorage.saveHistoryCache) {
    FarmStorage.saveHistoryCache(mergedHistory);
  }
  const nextData = { ...data, history: mergedHistory };

  window.latestEsp32Data = nextData;
  if (window.renderAllEsp32Charts) {
    const nowRender = Date.now();
    if (!opts.fromSSE || !window._lastSseChartMs || (nowRender - window._lastSseChartMs >= 1500)) {
      window._lastSseChartMs = nowRender;
      const chartTelemetry = esp32Online
        ? t
        : { ...t, voltage: 0, current: 0, power: 0, frequency: 0, pf: 0 };
      window.renderAllEsp32Charts(mergedHistory, esp32Online, chartTelemetry);
    }
  }
}

function startEsp32Polling() {
  fetchEsp32Telemetry();
  reschedulePolling();
}

// --- OPTIONAL 4-DIGIT PIN LOCK (Zero-Friction by Default) ---
function initPinLock() {
  const hash = FarmStorage.getAppPinHash ? FarmStorage.getAppPinHash() : '';
  const screen = document.getElementById('appPinLockScreen');
  if (!screen) return;
  if (hash && sessionStorage.getItem('smartpower_pin_unlocked') !== 'true') {
    pinBuffer = '';
    updatePinDotsUI();
    screen.style.display = 'flex';
  } else {
    screen.style.display = 'none';
  }
}

function updatePinDotsUI() {
  const dots = document.querySelectorAll('#pinLockDots .pin-dot');
  dots.forEach((d, idx) => d.classList.toggle('filled', idx < pinBuffer.length));
}

window.handlePinKey = async function(key) {
  const errEl = document.getElementById('pinLockErrorText');
  if (key === 'clear') {
    pinBuffer = '';
    updatePinDotsUI();
    if (errEl) errEl.textContent = 'ปลดล็อก Smart Power IoT';
    return;
  }
  if (key === 'back') {
    pinBuffer = pinBuffer.slice(0, -1);
    updatePinDotsUI();
    return;
  }
  if (pinBuffer.length >= 4) return;
  pinBuffer += String(key);
  updatePinDotsUI();

  if (pinBuffer.length === 4) {
    const savedHash = FarmStorage.getAppPinHash();
    const enteredHash = await FarmStorage.hashPin(pinBuffer);
    if (enteredHash === savedHash) {
      sessionStorage.setItem('smartpower_pin_unlocked', 'true');
      const screen = document.getElementById('appPinLockScreen');
      if (screen) screen.style.display = 'none';
      pinBuffer = '';
      updatePinDotsUI();
    } else {
      if (errEl) errEl.textContent = '⚠️ รหัส PIN ไม่ถูกต้อง ลองใหม่อีกครั้ง';
      pinBuffer = '';
      setTimeout(updatePinDotsUI, 250);
    }
  }
};

function initPinStatusLabel() {
  const el = document.getElementById('labelPinLock');
  if (!el) return;
  const hasPin = Boolean(FarmStorage.getAppPinHash && FarmStorage.getAppPinHash());
  el.textContent = hasPin ? '🟢 เปิดใช้งาน (ล็อกด้วย PIN 4 หลัก)' : 'ปิดใช้งาน (เข้าดูแดชบอร์ดทันที)';
}

window.openPinSetupModal = function() {
  const modal = document.getElementById('pinSetupModal');
  const input = document.getElementById('pinSetupInput');
  if (input) input.value = '';
  if (modal) modal.style.display = 'flex';
};

window.closePinSetupModal = function() {
  const modal = document.getElementById('pinSetupModal');
  if (modal) modal.style.display = 'none';
};

window.handleSaveAppPin = async function() {
  const input = document.getElementById('pinSetupInput');
  const pin = (input ? input.value : '').trim();
  if (!/^\d{4}$/.test(pin)) {
    showPowerToast('⚠️ กรุณากรอกรหัส PIN เป็นตัวเลข 4 หลัก', 'error');
    return;
  }
  const hash = await FarmStorage.hashPin(pin);
  FarmStorage.setAppPinHash(hash);
  sessionStorage.setItem('smartpower_pin_unlocked', 'true');
  initPinStatusLabel();
  closePinSetupModal();
  showPowerToast('🔒 ตั้งค่ารหัส PIN 4 หลักเรียบร้อยแล้ว', 'success');
};

window.handleDisableAppPin = function() {
  FarmStorage.setAppPinHash('');
  sessionStorage.removeItem('smartpower_pin_unlocked');
  initPinStatusLabel();
  closePinSetupModal();
  showPowerToast('🔓 ปิดการล็อกด้วย PIN แล้ว', 'info');
};

// --- LIVE FRESHNESS BAR & MANUAL REFRESH ---
function updateFreshnessBar() {
  const el = document.getElementById('heroFreshnessText');
  if (!el) return;
  if (!lastTelemetryUpdatedAt) {
    el.textContent = esp32Online ? 'กำลังรับข้อมูลสด...' : 'รอสัญญาณจากบอร์ด ESP32...';
    return;
  }
  const sec = Math.max(0, Math.round((Date.now() - lastTelemetryUpdatedAt) / 1000));
  const ageTxt = sec < 5 ? 'เมื่อสักครู่' : (sec < 60 ? `${sec} วิที่แล้ว` : `${Math.floor(sec / 60)} นาทีที่แล้ว`);
  const rssiTxt = (lastTelemetryRssi !== null && lastTelemetryRssi !== undefined) ? ` • Wi-Fi ${lastTelemetryRssi} dBm` : '';
  const sseTxt = sseConnected ? ' • ⚡ Live' : '';
  el.textContent = `อัปเดตเมื่อ ${ageTxt}${rssiTxt}${sseTxt}`;
}

window.manualRefreshHome = async function() {
  const btn = document.getElementById('btnHomeRefresh');
  if (btn) btn.classList.add('spinning');
  try {
    await fetchEsp32Telemetry();
    await fetchHistoryForRange(currentChartRange, true);
    showPowerToast('🔄 อัปเดตข้อมูลล่าสุดแล้ว', 'success', { duration: 1800 });
  } finally {
    if (btn) setTimeout(() => btn.classList.remove('spinning'), 350);
  }
};

// --- SMART BILLING CALCULATOR (Flat Rate + Thai PEA/MEA Tiered + Ft + 7% VAT) ---
function calculateElectricityCost(kwh, billing) {
  const units = Math.max(0, Number(kwh) || 0);
  const cfg = billing || FarmStorage.getBilling();
  if (cfg.mode !== 'pea') {
    return units * Number(cfg.tariffRate || 4.20);
  }
  // Thai PEA/MEA Residential Type 1.1.2 (>150 units tiered structure) + Service Fee + Ft + 7% VAT
  let base = 0;
  if (units <= 150) {
    base = units * 3.2484;
  } else if (units <= 400) {
    base = 150 * 3.2484 + (units - 150) * 4.2218;
  } else {
    base = 150 * 3.2484 + 250 * 4.2218 + (units - 400) * 4.4217;
  }
  const serviceFee = units > 0 ? 24.62 : 0;
  const ft = units * Number(cfg.ftRate ?? 0.3972);
  return (base + serviceFee + ft) * 1.07;
}

function updateHeroBillingSub(currentTotalKwh, billing) {
  const el = document.getElementById('heroBillingSub');
  if (!el) return;
  const hist = (window.latestEsp32Data && Array.isArray(window.latestEsp32Data.history)) ? window.latestEsp32Data.history : [];
  const startOfDay = new Date();
  startOfDay.setHours(0, 0, 0, 0);
  const dayPts = hist.filter(h => h && Number(h.time) >= startOfDay.getTime() && Number(h.energy) > 0);
  let todayKwh = 0;
  if (dayPts.length > 0 && currentTotalKwh >= dayPts[0].energy) {
    todayKwh = Math.max(0, currentTotalKwh - Number(dayPts[0].energy));
  }
  const now = new Date();
  const hoursPassed = Math.max(1, now.getHours() + now.getMinutes() / 60);
  const estDailyKwh = todayKwh > 0 ? (todayKwh / hoursPassed) * 24 : 0;
  const estMonthlyCost = estDailyKwh > 0 ? calculateElectricityCost(estDailyKwh * 30, billing) : 0;

  const todayTxt = `วันนี้ ${todayKwh.toFixed(2)} kWh`;
  const monthTxt = estMonthlyCost > 0 ? `คาดการณ์เดือนนี้ ~฿${estMonthlyCost.toFixed(0)}` : 'คาดการณ์เดือนนี้ --';
  el.textContent = `${todayTxt} • ${monthTxt}`;
}

function initBillingUI() {
  const b = FarmStorage.getBilling();
  const el = document.getElementById('labelBillingSummary');
  if (el) {
    const modeTxt = b.mode === 'pea' ? `PEA/MEA + Ft ${Number(b.ftRate || 0.3972).toFixed(2)}` : `Flat ${Number(b.tariffRate || 4.20).toFixed(2)} ฿/หน่วย`;
    el.textContent = `${modeTxt} • ตัดรอบวันที่ ${b.billingDay || 1}`;
  }
}

window.openBillingModal = function() {
  const b = FarmStorage.getBilling();
  const modal = document.getElementById('billingModal');
  if (!modal) return;
  const modeSel = document.getElementById('billingModeSelect');
  const tariffIn = document.getElementById('billingTariffInput');
  const ftIn = document.getElementById('billingFtInput');
  const dayIn = document.getElementById('billingDayInput');
  const baseInfo = document.getElementById('billingBaselineInfo');
  if (modeSel) modeSel.value = b.mode || 'flat';
  if (tariffIn) tariffIn.value = Number(b.tariffRate || 4.20).toFixed(2);
  if (ftIn) ftIn.value = Number(b.ftRate ?? 0.3972);
  if (dayIn) dayIn.value = Number(b.billingDay || 1);
  if (baseInfo) baseInfo.textContent = `จุดตั้งต้นรอบบิลปัจจุบัน: ${Number(b.baselineKwh || 0).toFixed(3)} kWh`;
  modal.style.display = 'flex';
};

window.closeBillingModal = function() {
  const modal = document.getElementById('billingModal');
  if (modal) modal.style.display = 'none';
};

window.handleResetBillingCycle = async function() {
  const curKwh = Number(window.latestEsp32Data?.telemetry?.energy || 0);
  const ok = window.AppUI
    ? await AppUI.confirm({
        title: '🔄 เริ่มรอบบิลใหม่',
        message: `บันทึกค่ามิเตอร์ปัจจุบัน (${curKwh.toFixed(3)} kWh) เป็นจุดตั้งต้นรอบบิลใหม่ใช่หรือไม่? (ไม่ลบค่าสะสมในมิเตอร์ PZEM)`,
        confirmText: 'เริ่มรอบบิลใหม่'
      })
    : true;
  if (!ok) return;

  const updated = FarmStorage.setBilling({ baselineKwh: curKwh, baselineSetAt: Date.now() });
  const baseInfo = document.getElementById('billingBaselineInfo');
  if (baseInfo) baseInfo.textContent = `จุดตั้งต้นรอบบิลปัจจุบัน: ${curKwh.toFixed(3)} kWh`;
  initBillingUI();
  showPowerToast(`✅ ตั้งจุดตั้งต้นรอบบิลใหม่ที่ ${curKwh.toFixed(3)} kWh แล้ว`, 'success');
  try {
    const base = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
    await fetch(`${base}/api/billing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updated)
    });
  } catch (_) {}
};

window.handleSaveBilling = async function(e) {
  e.preventDefault();
  const mode = document.getElementById('billingModeSelect')?.value === 'pea' ? 'pea' : 'flat';
  const tariffRate = parseFloat(document.getElementById('billingTariffInput')?.value);
  const ftRate = parseFloat(document.getElementById('billingFtInput')?.value);
  const billingDay = parseInt(document.getElementById('billingDayInput')?.value, 10);

  if (!Number.isFinite(tariffRate) || tariffRate <= 0) {
    showPowerToast('⚠️ กรุณากรอกอัตราค่าไฟที่มากกว่า 0', 'error');
    return;
  }
  const safeDay = (Number.isFinite(billingDay) && billingDay >= 1 && billingDay <= 28) ? billingDay : 1;
  const updated = FarmStorage.setBilling({
    mode,
    tariffRate,
    ftRate: Number.isFinite(ftRate) ? ftRate : 0.3972,
    billingDay: safeDay
  });
  initBillingUI();
  closeBillingModal();
  showPowerToast('✅ บันทึกการตั้งค่าคิดค่าไฟแล้ว', 'success');
  if (window.latestEsp32Data) updateEsp32UI(window.latestEsp32Data, { fromSSE: true });

  try {
    const base = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
    await fetch(`${base}/api/billing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updated)
    });
  } catch (_) {}
};

// --- GRAPH KPI SUMMARY STRIP + CROSSHAIR SCRUBBING + CSV EXPORT ---
function updateGraphKpis(sanitizedList, telemetry, isOnline) {
  const kwhEl = document.getElementById('graphKpiKwh');
  const costEl = document.getElementById('graphKpiCost');
  const avgPeakEl = document.getElementById('graphKpiAvgPeak');
  if (!kwhEl && !costEl && !avgPeakEl) return;

  const now = Date.now();
  const winMs = currentChartRange === '30d'
    ? 30 * 24 * 3600 * 1000
    : (currentChartRange === '7d' ? 7 * 24 * 3600 * 1000 : 24 * 3600 * 1000);
  const inRange = (Array.isArray(sanitizedList) ? sanitizedList : []).filter(h => Number(h.time) >= now - winMs);

  const energyPts = inRange.map(h => Number(h.energy || 0)).filter(v => Number.isFinite(v) && v > 0);
  if (isOnline && telemetry && Number(telemetry.energy) > 0) energyPts.push(Number(telemetry.energy));
  const deltaKwh = energyPts.length >= 2 ? Math.max(0, energyPts[energyPts.length - 1] - energyPts[0]) : 0;

  const powerPts = inRange.map(h => Number(h.power || 0)).filter(v => Number.isFinite(v) && v >= 0);
  if (isOnline && telemetry && Number.isFinite(Number(telemetry.power))) powerPts.push(Number(telemetry.power));
  const peakW = powerPts.length > 0 ? Math.max(...powerPts) : 0;
  const avgW = powerPts.length > 0 ? (powerPts.reduce((s, v) => s + v, 0) / powerPts.length) : 0;

  const cost = calculateElectricityCost(deltaKwh, FarmStorage.getBilling());
  if (kwhEl) kwhEl.textContent = `${deltaKwh.toFixed(2)} kWh`;
  if (costEl) costEl.textContent = `฿${cost.toFixed(2)}`;
  if (avgPeakEl) avgPeakEl.textContent = `${avgW.toFixed(0)} / ${peakW.toFixed(0)} W`;
}

function initChartScrubbing() {
  const chartDefs = [
    { svgId: 'svgChartPower', key: 'power' },
    { svgId: 'svgChartVoltage', key: 'voltage' },
    { svgId: 'svgChartCurrent', key: 'current' },
    { svgId: 'svgChartEnergy', key: 'energy' }
  ];

  chartDefs.forEach(({ svgId, key }) => {
    const svg = document.getElementById(svgId);
    if (!svg || svg.dataset.scrubBound) return;
    svg.dataset.scrubBound = '1';

    const updateScrub = (clientX) => {
      const meta = chartDrawnPtsMap[key];
      if (!meta || !Array.isArray(meta.pts) || meta.pts.length === 0) return;
      const rect = svg.getBoundingClientRect();
      if (!rect.width) return;
      const svgX = ((clientX - rect.left) / rect.width) * 360;

      let nearest = meta.pts[0];
      let bestDist = Math.abs(meta.pts[0].x - svgX);
      for (let i = 1; i < meta.pts.length; i++) {
        const d = Math.abs(meta.pts[i].x - svgX);
        if (d < bestDist) {
          bestDist = d;
          nearest = meta.pts[i];
        }
      }

      const ch = document.getElementById(meta.crosshairId);
      const hd = document.getElementById(meta.hoverDotId);
      if (ch) {
        ch.setAttribute('x1', nearest.x.toFixed(1));
        ch.setAttribute('x2', nearest.x.toFixed(1));
        ch.style.display = 'block';
      }
      if (hd) {
        hd.setAttribute('cx', nearest.x.toFixed(1));
        hd.setAttribute('cy', nearest.y.toFixed(1));
        hd.style.display = 'block';
      }

      const d = new Date(nearest.item.time);
      const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const dateStr = currentChartRange === '24h'
        ? hm
        : `${d.getDate()} ${THAI_MONTHS_SHORT[d.getMonth()]} ${hm}`;
      selectChartPoint(meta.badgeId, meta.badgeClass, dateStr, Number(nearest.item.val).toFixed(meta.decimals), meta.unit);
    };

    const clearScrub = () => {
      const meta = chartDrawnPtsMap[key];
      if (!meta) return;
      const ch = document.getElementById(meta.crosshairId);
      const hd = document.getElementById(meta.hoverDotId);
      if (ch) ch.style.display = 'none';
      if (hd) hd.style.display = 'none';
    };

    let dragging = false;
    svg.addEventListener('pointerdown', (e) => {
      dragging = true;
      updateScrub(e.clientX);
    });
    svg.addEventListener('pointermove', (e) => {
      if (dragging || e.pointerType === 'mouse') {
        updateScrub(e.clientX);
      }
    });
    svg.addEventListener('pointerup', () => { dragging = false; });
    svg.addEventListener('pointercancel', () => { dragging = false; clearScrub(); });
    svg.addEventListener('pointerleave', () => { dragging = false; clearScrub(); });
  });
}

window.downloadGraphCsv = async function() {
  const range = currentChartRange || '24h';
  const base = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
  const csvUrl = `${base}/api/export/csv?range=${encodeURIComponent(range)}`;
  try {
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(csvUrl, { signal: controller.signal });
    clearTimeout(tid);
    if (res.ok) {
      const blob = await res.blob();
      triggerBlobDownload(blob, `smart-power-${range}-${new Date().toISOString().slice(0, 10)}.csv`);
      showPowerToast(`📥 ดาวน์โหลด CSV (${range}) เรียบร้อยแล้ว`, 'success');
      return;
    }
  } catch (_) {}

  // Client-side CSV fallback from cached history
  const hist = (window.latestEsp32Data && Array.isArray(window.latestEsp32Data.history)) ? window.latestEsp32Data.history : [];
  if (hist.length === 0) {
    showPowerToast('⚠️ ยังไม่มีข้อมูลสำหรับส่งออก CSV', 'error');
    return;
  }
  const now = Date.now();
  const winMs = range === '30d' ? 30 * 86400000 : (range === '7d' ? 7 * 86400000 : 86400000);
  const rows = hist.filter(h => Number(h.time) >= now - winMs);
  const lines = ['Timestamp,Voltage(V),Current(A),Power(W),Energy(kWh),Frequency(Hz),PF'];
  rows.forEach(h => {
    lines.push(`${new Date(h.time).toISOString()},${h.voltage ?? 0},${h.current ?? 0},${h.power ?? 0},${h.energy ?? 0},${h.frequency ?? 0},${h.pf ?? 0}`);
  });
  triggerBlobDownload(new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8' }), `smart-power-${range}.csv`);
  showPowerToast(`📥 ส่งออก CSV จากแคช (${rows.length} แถว)`, 'success');
};

function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 300);
}

// --- SETTINGS SUB-VIEWS ---
window.showSettingsView = function(viewName) {
  document.querySelectorAll('.sub-settings-view').forEach(v => v.classList.remove('active'));
  const targetView = document.getElementById(`view-${viewName}`);
  if (targetView) targetView.classList.add('active');
  else document.getElementById('view-settings-main')?.classList.add('active');
  if (viewName === 'schedule') renderScheduleList();
  if (viewName === 'profile') runSystemDiagnostics();
};

// --- AUTO-MODE SUMMARY & AUTO-SAFETY OVERLOAD CUTOFF ---
function updateAutoSummaryCard() {
  const schedEl = document.getElementById('autoScheduleCount');
  const timerEl = document.getElementById('autoTimerCount');
  const activeSchedCount = (Array.isArray(schedules) ? schedules : []).filter(s => s && s.active).length;
  const now = Date.now();
  const activeTimerCount = Object.values(activeTimersMap || {}).filter(t => t && Number(t.executeAt) > now).length;
  if (schedEl) schedEl.textContent = String(activeSchedCount);
  if (timerEl) timerEl.textContent = String(activeTimerCount);
}

function initSafetyUI() {
  const s = FarmStorage.getSafety();
  const sw = document.getElementById('switchAutoSafetyCutoff');
  if (sw) sw.checked = Boolean(s.autoCutoffEnabled);
}

window.toggleAutoSafetyCutoff = async function(enabled) {
  const updated = FarmStorage.setSafety({ autoCutoffEnabled: Boolean(enabled) });
  showPowerToast(enabled ? '🛡️ เปิดระบบตัดโหลดอัตโนมัติเมื่อไฟเกิน (30 วิ)' : '⚪ ปิดระบบตัดโหลดอัตโนมัติแล้ว', 'info');
  try {
    const base = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
    await fetch(`${base}/api/safety`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updated)
    });
  } catch (_) {}
};

// --- SERVER-SYNCED SCHEDULE MANAGER (24/7 Cloud Engine) ---
let activeScheduleCategory = 'relay1';
let schedules = FarmStorage.getSchedules ? FarmStorage.getSchedules() : [];

function formatScheduleDays(daysArr) {
  if (!Array.isArray(daysArr) || daysArr.length === 0 || daysArr.length === 7) return 'ทุกวัน';
  const sorted = [...new Set(daysArr.map(Number))].sort((a, b) => a - b);
  if (sorted.join(',') === '1,2,3,4,5') return 'จ.–ศ.';
  if (sorted.join(',') === '0,6') return 'ส.–อา.';
  return sorted.map(d => THAI_DAYS_SHORT[d] || '').filter(Boolean).join(', ');
}

window.selectScheduleCategory = function(cat) {
  activeScheduleCategory = cat;
  document.querySelectorAll('.schedule-pill-btn').forEach(p => p.classList.remove('active'));
  const cap = cat.charAt(0).toUpperCase() + cat.slice(1);
  document.getElementById(`pill${cap}`)?.classList.add('active');
  renderScheduleList();
};

function renderScheduleList() {
  const container = document.getElementById('scheduleListContainer');
  if (!container) return;
  const filtered = (Array.isArray(schedules) ? schedules : []).filter(s => (s.relay || s.category) === activeScheduleCategory);
  if (filtered.length === 0) {
    container.innerHTML = `<div style="text-align:center;padding:30px;color:var(--text-muted);">ยังไม่มีตารางเวลาสำหรับช่องนี้</div>`;
    return;
  }
  container.innerHTML = filtered.map(item => {
    const timeStr = item.startTime && item.endTime ? `${item.startTime} - ${item.endTime}` : (item.time || '--:--');
    const daysStr = Array.isArray(item.days) ? formatScheduleDays(item.days) : (item.days || 'ทุกวัน');
    const safeId = escHtml(String(item.id));
    return `
      <div class="schedule-item-card">
        <div class="schedule-item-left" onclick="openEditScheduleModal('${safeId}')" style="cursor:pointer;">
          <div>
            <div class="schedule-time-range">${escHtml(timeStr)} <small style="opacity:0.55;">✏️</small></div>
            <div class="schedule-days-text">${escHtml(daysStr)}</div>
          </div>
        </div>
        <div class="schedule-item-right" style="display:flex;align-items:center;gap:10px;">
          <label class="switch">
            <input type="checkbox" ${item.active ? 'checked' : ''} onchange="toggleScheduleActive('${safeId}', this.checked)">
            <span class="slider"></span>
          </label>
          <button type="button" class="notif-delete-btn" onclick="deleteScheduleItem('${safeId}')" title="ลบตารางเวลา">ลบ</button>
        </div>
      </div>
    `;
  }).join('');
}

window.toggleScheduleWeekday = function(btn) {
  if (btn) btn.classList.toggle('active');
};

window.applyScheduleDayPreset = function(preset) {
  const pills = document.querySelectorAll('#scheduleWeekdayPills .weekday-pill');
  pills.forEach(p => {
    const d = Number(p.getAttribute('data-day'));
    if (preset === 'all') p.classList.add('active');
    else if (preset === 'weekdays') p.classList.toggle('active', d >= 1 && d <= 5);
    else if (preset === 'weekends') p.classList.toggle('active', d === 0 || d === 6);
  });
};

window.openAddScheduleModal = function() {
  const modal = document.getElementById('scheduleModal');
  if (!modal) return;
  document.getElementById('scheduleModalTitle').textContent = 'เพิ่มตารางเวลาอัตโนมัติ';
  document.getElementById('scheduleEditId').value = '';
  document.getElementById('scheduleCategory').value = activeScheduleCategory;
  document.getElementById('scheduleStartTime').value = '08:00';
  document.getElementById('scheduleEndTime').value = '17:00';
  applyScheduleDayPreset('all');
  modal.style.display = 'flex';
};

window.openEditScheduleModal = function(id) {
  const item = schedules.find(s => String(s.id) === String(id));
  if (!item) return;
  const modal = document.getElementById('scheduleModal');
  if (!modal) return;
  document.getElementById('scheduleModalTitle').textContent = 'แก้ไขตารางเวลาอัตโนมัติ';
  document.getElementById('scheduleEditId').value = String(item.id);
  document.getElementById('scheduleCategory').value = item.relay || item.category || activeScheduleCategory;
  const [st, en] = item.startTime && item.endTime
    ? [item.startTime, item.endTime]
    : String(item.time || '08:00 - 17:00').split('-').map(x => x.trim());
  document.getElementById('scheduleStartTime').value = st || '08:00';
  document.getElementById('scheduleEndTime').value = en || '17:00';
  const daysSet = new Set(Array.isArray(item.days) ? item.days.map(Number) : [0, 1, 2, 3, 4, 5, 6]);
  document.querySelectorAll('#scheduleWeekdayPills .weekday-pill').forEach(p => {
    p.classList.toggle('active', daysSet.has(Number(p.getAttribute('data-day'))));
  });
  modal.style.display = 'flex';
};

window.closeAddScheduleModal = function() {
  const modal = document.getElementById('scheduleModal');
  if (modal) modal.style.display = 'none';
};

window.handleSaveSchedule = async function(e) {
  e.preventDefault();
  const editId = document.getElementById('scheduleEditId')?.value || '';
  const relay = document.getElementById('scheduleCategory').value;
  const startTime = document.getElementById('scheduleStartTime').value || '08:00';
  const endTime = document.getElementById('scheduleEndTime').value || '17:00';
  const days = Array.from(document.querySelectorAll('#scheduleWeekdayPills .weekday-pill.active'))
    .map(p => Number(p.getAttribute('data-day')));
  if (days.length === 0) {
    showPowerToast('⚠️ กรุณาเลือกอย่างน้อย 1 วันทำงาน', 'error');
    return;
  }

  const base = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
  if (editId) {
    const idx = schedules.findIndex(s => String(s.id) === String(editId));
    if (idx !== -1) {
      schedules[idx] = { ...schedules[idx], relay, startTime, endTime, days };
    }
    FarmStorage.setSchedules(schedules);
    try {
      const res = await fetch(`${base}/api/schedules/${encodeURIComponent(editId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relay, startTime, endTime, days })
      });
      if (res.ok) {
        const j = await res.json();
        if (Array.isArray(j.schedules)) {
          schedules = j.schedules;
          FarmStorage.setSchedules(schedules);
        }
      }
    } catch (_) {}
    showPowerToast('✅ แก้ไขตารางเวลาและซิงค์ขึ้นคลาวด์แล้ว', 'success');
  } else {
    const tempId = 'sch_' + Date.now();
    const newItem = { id: tempId, relay, startTime, endTime, days, active: true };
    schedules.push(newItem);
    FarmStorage.setSchedules(schedules);
    try {
      const res = await fetch(`${base}/api/schedules`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relay, startTime, endTime, days, active: true })
      });
      if (res.ok) {
        const j = await res.json();
        if (Array.isArray(j.schedules)) {
          schedules = j.schedules;
          FarmStorage.setSchedules(schedules);
        }
      }
    } catch (_) {}
    showPowerToast('✅ เพิ่มตารางเวลา 24 ชม. เรียบร้อยแล้ว', 'success');
  }

  closeAddScheduleModal();
  selectScheduleCategory(relay);
  updateAutoSummaryCard();
};

window.toggleScheduleActive = async function(id, isActive) {
  const item = schedules.find(s => String(s.id) === String(id));
  if (item) {
    item.active = Boolean(isActive);
    FarmStorage.setSchedules(schedules);
    updateAutoSummaryCard();
  }
  try {
    const base = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
    await fetch(`${base}/api/schedules/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: Boolean(isActive) })
    });
  } catch (_) {}
};

window.deleteScheduleItem = async function(id) {
  const ok = window.AppUI
    ? await AppUI.confirm({ title: 'ลบตารางเวลา', message: 'ยืนยันการลบตารางเวลานี้หรือไม่?', confirmText: 'ลบ', danger: true })
    : true;
  if (!ok) return;

  schedules = schedules.filter(s => String(s.id) !== String(id));
  FarmStorage.setSchedules(schedules);
  renderScheduleList();
  updateAutoSummaryCard();
  showPowerToast('ลบตารางเวลาแล้ว', 'info');
  try {
    const base = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
    await fetch(`${base}/api/schedules/${encodeURIComponent(id)}`, { method: 'DELETE' });
  } catch (_) {}
};

// --- COUNTDOWN TIMERS (Server-Synced + 1s Live Ticker) ---
window.openTimerModal = function(relayKey) {
  const modal = document.getElementById('timerModal');
  if (!modal) return;
  const names = FarmStorage.getRelayNames();
  const label = names[relayKey] || relayKey.toUpperCase();
  document.getElementById('timerRelayKey').value = relayKey;
  document.getElementById('timerModalTitle').textContent = `⏱️ นับถอยหลัง: ${label}`;

  const curDevices = FarmStorage.getDevices();
  setTimerTargetAction(!curDevices[relayKey]);

  const existing = activeTimersMap[relayKey];
  const cancelBtn = document.getElementById('btnCancelTimer');
  if (cancelBtn) cancelBtn.style.display = (existing && existing.executeAt > Date.now()) ? 'block' : 'none';
  modal.style.display = 'flex';
};

window.closeTimerModal = function() {
  const modal = document.getElementById('timerModal');
  if (modal) modal.style.display = 'none';
};

window.setTimerTargetAction = function(targetOn) {
  timerModalTargetState = Boolean(targetOn);
  document.getElementById('btnTimerActOff')?.classList.toggle('active', !timerModalTargetState);
  document.getElementById('btnTimerActOn')?.classList.toggle('active', timerModalTargetState);
};

window.setTimerPresetMinutes = function(mins) {
  const input = document.getElementById('timerCustomMinutes');
  if (input) input.value = String(mins);
};

window.handleStartTimer = async function() {
  const relay = document.getElementById('timerRelayKey').value;
  const mins = parseInt(document.getElementById('timerCustomMinutes').value, 10);
  if (!Number.isFinite(mins) || mins < 1 || mins > 1440) {
    showPowerToast('⚠️ กรุณาระบุเวลา 1–1440 นาที', 'error');
    return;
  }
  const durationSec = mins * 60;
  const executeAt = Date.now() + durationSec * 1000;
  activeTimersMap[relay] = { relay, targetState: timerModalTargetState, executeAt, durationSec, createdAt: Date.now() };
  FarmStorage.setTimers(activeTimersMap);
  renderCountdownBadges();
  updateAutoSummaryCard();
  closeTimerModal();
  showPowerToast(`⏱️ ตั้งเวลา${timerModalTargetState ? 'เปิด' : 'ปิด'}ในอีก ${mins} นาทีแล้ว`, 'success');

  try {
    const base = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
    await fetch(`${base}/api/timers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relay, targetState: timerModalTargetState, durationSec })
    });
  } catch (_) {}
};

window.handleCancelTimer = async function() {
  const relay = document.getElementById('timerRelayKey').value;
  delete activeTimersMap[relay];
  FarmStorage.setTimers(activeTimersMap);
  renderCountdownBadges();
  updateAutoSummaryCard();
  closeTimerModal();
  showPowerToast('ยกเลิกตัวนับถอยหลังแล้ว', 'info');

  try {
    const base = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
    await fetch(`${base}/api/timers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relay, cancel: true })
    });
  } catch (_) {}
};

function renderCountdownBadges() {
  const now = Date.now();
  ['relay1', 'relay2', 'relay3', 'relay4'].forEach(key => {
    const cap = key.charAt(0).toUpperCase() + key.slice(1);
    const badge = document.getElementById(`timerBadge${cap}`);
    if (!badge) return;
    const t = activeTimersMap[key];
    if (t && Number(t.executeAt) > now) {
      const remSec = Math.max(0, Math.ceil((Number(t.executeAt) - now) / 1000));
      const h = Math.floor(remSec / 3600);
      const m = Math.floor((remSec % 3600) / 60);
      const s = remSec % 60;
      const clock = h > 0
        ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
        : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
      badge.textContent = `⏱️ ${t.targetState ? 'เปิด' : 'ปิด'}ในอีก ${clock}`;
      badge.style.display = 'inline-flex';
    } else {
      badge.style.display = 'none';
    }
  });
}

// --- QUIET HOURS (DND) MODAL ---
function initQuietHoursUI() {
  const qh = FarmStorage.getQuietHours();
  const el = document.getElementById('labelQuietHours');
  if (el) {
    el.textContent = qh.enabled ? `🟢 เปิดอยู่ (${qh.start} – ${qh.end})` : 'ปิดใช้งาน';
  }
}

window.openQuietHoursModal = function() {
  const qh = FarmStorage.getQuietHours();
  const modal = document.getElementById('quietHoursModal');
  if (!modal) return;
  const sw = document.getElementById('qhEnabledSwitch');
  const st = document.getElementById('qhStartInput');
  const en = document.getElementById('qhEndInput');
  const crit = document.getElementById('qhAllowCritical');
  if (sw) sw.checked = Boolean(qh.enabled);
  if (st) st.value = qh.start || '23:00';
  if (en) en.value = qh.end || '07:00';
  if (crit) crit.checked = qh.allowCritical !== false;
  modal.style.display = 'flex';
};

window.closeQuietHoursModal = function() {
  const modal = document.getElementById('quietHoursModal');
  if (modal) modal.style.display = 'none';
};

window.handleSaveQuietHours = async function(e) {
  e.preventDefault();
  const updated = FarmStorage.setQuietHours({
    enabled: Boolean(document.getElementById('qhEnabledSwitch')?.checked),
    start: document.getElementById('qhStartInput')?.value || '23:00',
    end: document.getElementById('qhEndInput')?.value || '07:00',
    allowCritical: Boolean(document.getElementById('qhAllowCritical')?.checked)
  });
  initQuietHoursUI();
  closeQuietHoursModal();
  showPowerToast(updated.enabled ? `🌙 เปิดห้ามรบกวน ${updated.start}–${updated.end}` : '⚪ ปิดช่วงเวลาห้ามรบกวนแล้ว', 'success');
  try {
    const base = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
    await fetch(`${base}/api/quiet-hours`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updated)
    });
  } catch (_) {}
};

// --- SETTINGS BACKUP & RESTORE (JSON) ---
window.exportAppSettings = function() {
  const data = FarmStorage.exportAll();
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  triggerBlobDownload(blob, `smart-power-backup-${new Date().toISOString().slice(0, 10)}.json`);
  showPowerToast('📤 สำรองการตั้งค่าเป็นไฟล์ JSON เรียบร้อยแล้ว', 'success');
};

window.triggerImportSettings = function() {
  const input = document.getElementById('importSettingsFile');
  if (input) {
    input.value = '';
    input.click();
  }
};

window.handleImportSettingsFile = async function(e) {
  const file = e.target && e.target.files && e.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || (!parsed.targets && !parsed.relayNames && !parsed.billing)) {
      showPowerToast('⚠️ ไฟล์สำรองไม่ถูกต้อง', 'error');
      return;
    }
    FarmStorage.importAll(parsed);
    if (Array.isArray(parsed.schedules)) schedules = parsed.schedules;
    initTheme();
    initDeviceStates();
    initThresholdLabels();
    initBillingUI();
    initSafetyUI();
    initQuietHoursUI();
    renderScheduleList();
    updateAutoSummaryCard();
    showPowerToast('✅ กู้คืนการตั้งค่าเรียบร้อยแล้ว', 'success');

    const base = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
    await fetch(`${base}/api/settings/backup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(parsed)
    }).catch(() => {});
  } catch (_) {
    showPowerToast('⚠️ ไม่สามารถอ่านไฟล์ JSON ได้', 'error');
  }
};

window.promptRenameRelay = async function(key) {
  const names = FarmStorage.getRelayNames();
  const current = names[key] || key;
  const next = window.AppUI
    ? await AppUI.prompt({
        title: `เปลี่ยนชื่อ ${key.toUpperCase()}`,
        message: 'ตั้งชื่ออุปกรณ์เพื่อแสดงบนหน้าแรกและหน้าควบคุม',
        defaultValue: current,
        placeholder: 'เช่น แอร์ห้องนอน, ปั๊มน้ำ...',
        confirmText: 'บันทึกชื่อ'
      })
    : null;
  if (!next || !next.trim()) return;
  const cleanName = next.trim().slice(0, 32);
  const updated = FarmStorage.setRelayNames({ [key]: cleanName });
  syncRelayUI(FarmStorage.getDevices(), updated);
  showPowerToast(`✅ เปลี่ยนชื่อเป็น "${cleanName}" แล้ว`, 'success');
  try {
    const base = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
    await fetch(`${base}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relayNames: { [key]: cleanName } })
    });
  } catch (_) {}
};

// --- THRESHOLD MODAL ---
function initThresholdLabels() {
  const t = FarmStorage.getTargets();
  const vEl = document.getElementById('labelThreshVoltage');
  const cEl = document.getElementById('labelThreshCurrent');
  const pEl = document.getElementById('labelThreshPower');
  const fEl = document.getElementById('labelThreshTariff');
  if (vEl) vEl.textContent = `${t.voltageMin} - ${t.voltageMax} V`;
  if (cEl) cEl.textContent = `${t.currentMax} A`;
  if (pEl) pEl.textContent = `${t.powerMax} W`;
  if (fEl) fEl.textContent = `${Number(t.tariffRate).toFixed(2)} บาท/หน่วย`;
}

window.promptEditThreshold = function(key, title, defaultValue) {
  const modal = document.getElementById('thresholdModal');
  if (!modal) return;
  const saved = FarmStorage.getTargets();
  let currentVal = defaultValue;
  if (key === 'voltage') currentVal = `${saved.voltageMin} - ${saved.voltageMax}`;
  else if (key === 'current') currentVal = `${saved.currentMax}`;
  else if (key === 'power') currentVal = `${saved.powerMax}`;
  else if (key === 'tariff') currentVal = `${Number(saved.tariffRate).toFixed(2)}`;

  document.getElementById('thresholdModalTitle').textContent = title;
  document.getElementById('thresholdKey').value = key;
  document.getElementById('thresholdLabelDesc').textContent = `กำหนดค่าใหม่ (${title})`;
  document.getElementById('thresholdInputValue').value = currentVal;
  modal.style.display = 'flex';
};

window.closeThresholdModal = function() {
  const modal = document.getElementById('thresholdModal');
  if (modal) modal.style.display = 'none';
};

window.handleSaveThreshold = async function(e) {
  e.preventDefault();
  const key = document.getElementById('thresholdKey').value;
  const rawVal = document.getElementById('thresholdInputValue').value.trim();
  const updated = {};

  if (key === 'voltage') {
    const nums = (rawVal.match(/\d+(?:\.\d+)?/g) || []).map(Number).filter(n => Number.isFinite(n) && n > 0);
    if (nums.length < 2 || nums[0] >= nums[1]) {
      showPowerToast('⚠️ กรุณากรอกช่วงแรงดันให้ถูกต้อง เช่น 200 - 245', 'error');
      return;
    }
    updated.voltageMin = nums[0];
    updated.voltageMax = nums[1];
  } else if (key === 'current') {
    const num = parseFloat(rawVal);
    if (!Number.isFinite(num) || num <= 0) {
      showPowerToast('⚠️ กรุณากรอกค่ากระแสที่มากกว่า 0', 'error');
      return;
    }
    updated.currentMax = num;
  } else if (key === 'power') {
    const num = parseFloat(rawVal);
    if (!Number.isFinite(num) || num <= 0) {
      showPowerToast('⚠️ กรุณากรอกค่ากำลังไฟที่มากกว่า 0', 'error');
      return;
    }
    updated.powerMax = num;
  } else if (key === 'tariff') {
    const num = parseFloat(rawVal);
    if (!Number.isFinite(num) || num <= 0) {
      showPowerToast('⚠️ กรุณากรอกอัตราค่าไฟที่มากกว่า 0', 'error');
      return;
    }
    updated.tariffRate = num;
  }

  const newTargets = FarmStorage.setTargets(updated);
  initThresholdLabels();
  closeThresholdModal();
  showPowerToast('✅ บันทึกเกณฑ์ความปลอดภัยแล้ว', 'success');

  try {
    const base = activeApiOrigin !== null ? activeApiOrigin : CLOUD_API_ORIGIN;
    await fetch(`${base}/api/targets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newTargets)
    });
  } catch (_) {}
};

window.handleSaveFirebaseUrl = function() {
  const input = document.getElementById('firebaseDbUrlInput');
  if (!input) return;
  const url = input.value.trim();
  if (url && !url.startsWith('https://')) {
    showPowerToast('⚠️ URL ของ Firebase ต้องขึ้นต้นด้วย https://', 'error');
    return;
  }
  if (window.IoTFirebase) {
    window.IoTFirebase.saveUrl(url);
    window.IoTFirebase.updateBadgeUI();
    document.getElementById('firebaseGuideModal').style.display = 'none';
    showPowerToast(url ? '✅ บันทึกการตั้งค่า Firebase แล้ว' : '⚪ ปิดการเชื่อมต่อ Firebase แล้ว', 'info');
  }
};

window.handleClearFirebaseUrl = function() {
  const input = document.getElementById('firebaseDbUrlInput');
  if (input) input.value = '';
  if (window.IoTFirebase) {
    window.IoTFirebase.saveUrl('');
    if (window.IoTFirebase._pollTimer) {
      clearInterval(window.IoTFirebase._pollTimer);
      window.IoTFirebase._pollTimer = null;
    }
    window.IoTFirebase.updateBadgeUI();
  }
  document.getElementById('firebaseGuideModal').style.display = 'none';
  showPowerToast('⚪ ล้างค่า Firebase เรียบร้อยแล้ว', 'info');
};
