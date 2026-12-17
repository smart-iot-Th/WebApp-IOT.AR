/**
 * ============================================================
 * Smart Power IoT - Admin Control Center Logic (js/admin.js)
 * ขับเคลื่อนด้วยระบบแจ้งเตือนและเสียงเตือนในตัว Web App (NotifyModel)
 * ซิงค์รายชื่ออุปกรณ์และสถานะการเปิดรับแจ้งเตือนกับหน้าบ้าน (index.html) แบบเรียลไทม์
 * ============================================================
 */

(function (window) {
  'use strict';

  const STORAGE_AUTH_KEY = 'iot_admin_auth_v1';
  const STORAGE_THEME_KEY = 'iot_admin_theme';
  const STORAGE_APP_ID_KEY = 'iot_notifyhub_appid';
  const CLOUD_RENDER_HUB = 'https://webapp-iot-ar.onrender.com';
  const STORAGE_CACHED_HUB_KEY = 'smartpower_cached_hub_v1';
  const GITHUB_RAW_STATE_URL = 'https://raw.githubusercontent.com/smart-iot-Th/Server-ESP32/main/data/state.json';

  function uiToast(msg, type = 'info', opts = {}) {
    if (window.AppUI && typeof window.AppUI.toast === 'function') {
      window.AppUI.toast(msg, type, opts);
    } else {
      console.log(`[Admin ${type}]`, msg);
    }
  }

  async function uiConfirm(opts) {
    if (window.AppUI && typeof window.AppUI.confirm === 'function') {
      return await window.AppUI.confirm(opts);
    }
    return true;
  }

  async function uiPrompt(opts) {
    if (window.AppUI && typeof window.AppUI.prompt === 'function') {
      return await window.AppUI.prompt(opts);
    }
    return opts && opts.defaultValue !== undefined ? opts.defaultValue : null;
  }

  let currentAdminData = null;
  let discoveredTunnelUrl = localStorage.getItem(STORAGE_CACHED_HUB_KEY) || '';
  let pollInterval = null;
  let isFetchingStatus = false;
  let onMessageBound = false;
  let devicesTableEventsBound = false;
  let lastHealthFetchAt = 0;
  let cachedHealthData = null;
  let activeTab = 'overview';

  function getHubBaseUrl() {
    const host = window.location.hostname;
    const port = window.location.port;
    if (
      ((host === 'localhost' || host === '127.0.0.1') && port === '3000') ||
      host.endsWith('.trycloudflare.com') ||
      host.endsWith('.onrender.com')
    ) {
      return window.location.origin;
    }
    if (discoveredTunnelUrl && discoveredTunnelUrl.startsWith('https://')) {
      return discoveredTunnelUrl;
    }
    return CLOUD_RENDER_HUB;
  }

  function getAppId() {
    return localStorage.getItem(STORAGE_APP_ID_KEY) || 'my-webapp';
  }

  function getAdminNotifyModel() {
    const hubUrl = getHubBaseUrl();
    const appId = getAppId();
    if (!window.adminNotifyInstance) {
      window.adminNotifyInstance = new window.NotifyModel({
        hubUrl,
        appId,
        appName: 'Smart Power',
        swPath: './sw.js'
      });
    } else {
      window.adminNotifyInstance.hubUrl = hubUrl;
      window.adminNotifyInstance.appId = appId;
    }
    return window.adminNotifyInstance;
  }

  function resolveApiUrl(path) {
    return getHubBaseUrl() + path;
  }

  // ============================================================
  // 1. Authentication (PIN Lock)
  // ============================================================
  function checkAdminAuth() {
    const isAuthed = sessionStorage.getItem(STORAGE_AUTH_KEY) === 'true';
    const modal = document.getElementById('adminAuthModal');
    if (!isAuthed) {
      if (modal) modal.style.display = 'flex';
      return false;
    } else {
      if (modal) modal.style.display = 'none';
      return true;
    }
  }

  window.handleAdminUnlock = async function (e) {
    if (e) e.preventDefault();
    const input = document.getElementById('adminPinInput');
    const errEl = document.getElementById('adminPinError');
    const submitBtn = document.querySelector('#adminPinForm button[type="submit"]');
    const pin = (input ? input.value : '').trim();

    if (!pin) {
      if (errEl) {
        errEl.textContent = 'กรุณาระบุรหัสผ่านแอดมิน';
        errEl.style.display = 'block';
      }
      if (input) input.focus();
      return;
    }

    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = '⏳ กำลังตรวจสอบ...';
    }

    try {
      const res = await fetch(resolveApiUrl('/api/admin/verify'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin })
      });
      const data = await res.json().catch(() => ({}));
      const isValid = res.ok && Boolean(data.valid || data.ok || data.success);

      if (isValid) {
        sessionStorage.setItem(STORAGE_AUTH_KEY, 'true');
        const modal = document.getElementById('adminAuthModal');
        if (modal) modal.style.display = 'none';
        if (errEl) errEl.style.display = 'none';
        initAdminDashboard();
      } else {
        if (errEl) {
          errEl.textContent = data.error || (res.status === 429
            ? 'ลองผิดหลายครั้งเกินไป กรุณารอสักครู่แล้วลองใหม่'
            : 'รหัสผ่านไม่ถูกต้อง กรุณาลองใหม่อีกครั้ง');
          errEl.style.display = 'block';
        }
        if (input) {
          input.value = '';
          input.focus();
        }
      }
    } catch (_) {
      if (errEl) {
        errEl.textContent = 'ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์เพื่อตรวจสอบรหัสผ่านได้ กรุณาลองใหม่';
        errEl.style.display = 'block';
      }
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = 'ปลดล็อค 🔓';
      }
    }
  };

  window.changeAdminPin = async function () {
    const curEl = document.getElementById('adminCurrentPinInput');
    const newEl = document.getElementById('adminNewPinInput');
    const cfmEl = document.getElementById('adminConfirmPinInput');
    const btn = document.getElementById('btnChangeAdminPin');

    const currentPin = (curEl ? curEl.value : '').trim();
    const newPin = (newEl ? newEl.value : '').trim();
    const confirmPin = (cfmEl ? cfmEl.value : '').trim();

    if (!currentPin || !newPin) {
      uiToast('กรุณากรอกรหัสผ่านเดิมและรหัสผ่านใหม่ให้ครบถ้วน', 'warning');
      return;
    }
    if (newPin.length < 4) {
      uiToast('รหัสผ่านใหม่ต้องมีอย่างน้อย 4 ตัวอักษร', 'warning');
      return;
    }
    if (newPin !== confirmPin) {
      uiToast('รหัสผ่านใหม่และการยืนยันไม่ตรงกัน', 'warning');
      return;
    }

    if (btn) { btn.disabled = true; btn.textContent = '⏳ กำลังบันทึก...'; }
    try {
      const res = await fetch(resolveApiUrl('/api/admin/pin'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPin, newPin })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && (data.success || data.ok)) {
        uiToast('🔐 เปลี่ยนรหัสผ่านแอดมินเรียบร้อยแล้ว', 'success');
        if (curEl) curEl.value = '';
        if (newEl) newEl.value = '';
        if (cfmEl) cfmEl.value = '';
      } else {
        uiToast('⚠️ ' + (data.error || `เปลี่ยนรหัสผ่านไม่สำเร็จ (HTTP ${res.status})`), 'error');
      }
    } catch (e) {
      uiToast('⚠️ ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์: ' + e.message, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🔐 บันทึกรหัสผ่านใหม่'; }
    }
  };

  window.lockAdminPortal = async function () {
    const ok = await uiConfirm({
      title: 'ล็อคหน้าแอดมิน',
      message: 'คุณต้องการออกจากระบบแอดมินและล็อคหน้านี้ใช่หรือไม่?',
      confirmText: 'ล็อคหน้านี้',
      cancelText: 'ยกเลิก',
      danger: true
    });
    if (ok) {
      sessionStorage.removeItem(STORAGE_AUTH_KEY);
      if (pollInterval) {
        clearInterval(pollInterval);
        pollInterval = null;
      }
      const modal = document.getElementById('adminAuthModal');
      if (modal) {
        modal.style.display = 'flex';
        const input = document.getElementById('adminPinInput');
        if (input) { input.value = ''; input.focus(); }
      }
    }
  };

  // ============================================================
  // 2. Tabs & Theme Switching
  // ============================================================
  window.switchAdminTab = function (tabName) {
    activeTab = tabName;
    document.querySelectorAll('.admin-tab-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-tab') === tabName);
    });
    document.querySelectorAll('.admin-panel').forEach(panel => {
      panel.classList.toggle('active', panel.id === `panel-${tabName}`);
    });
  };

  window.toggleAdminTheme = function () {
    const cur = document.documentElement.getAttribute('data-theme') || 'dark';
    const next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem(STORAGE_THEME_KEY, next);
    const iconEl = document.getElementById('themeBtnIcon');
    if (iconEl) iconEl.textContent = next === 'dark' ? '☀️' : '🌙';
  };

  function initTheme() {
    const saved = localStorage.getItem(STORAGE_THEME_KEY) || 'dark';
    document.documentElement.setAttribute('data-theme', saved);
    const iconEl = document.getElementById('themeBtnIcon');
    if (iconEl) iconEl.textContent = saved === 'dark' ? '☀️' : '🌙';
  }

  // ============================================================
  // 3. API & Real-time Telemetry Polling
  // ============================================================
  function formatUptime(totalSeconds) {
    const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const parts = [];
    if (d > 0) parts.push(`${d} วัน`);
    if (h > 0 || d > 0) parts.push(`${h} ชม.`);
    if (m > 0 || h > 0 || d > 0) parts.push(`${m} นาที`);
    parts.push(`${s} วินาที`);
    return parts.join(' ');
  }

  async function fetchServerHealth(force = false) {
    const now = Date.now();
    if (!force && now - lastHealthFetchAt < 10000 && cachedHealthData) {
      return cachedHealthData;
    }
    lastHealthFetchAt = now;
    try {
      const res = await fetch(resolveApiUrl('/api/health'), { cache: 'no-store' });
      if (res.ok) {
        cachedHealthData = await res.json();
        return cachedHealthData;
      }
    } catch (_) {}
    return cachedHealthData;
  }

  async function fetchStatus() {
    if (isFetchingStatus) return;
    isFetchingStatus = true;
    try {
      let url = resolveApiUrl('/api/status?appId=*');
      let res = await fetch(url, { cache: 'no-store' }).catch(() => null);

      if ((!res || !res.ok) && discoveredTunnelUrl) {
        discoveredTunnelUrl = '';
        localStorage.removeItem(STORAGE_CACHED_HUB_KEY);
        res = await fetch(`${CLOUD_RENDER_HUB}/api/status?appId=*`, { cache: 'no-store' }).catch(() => null);
      }

      if (res && res.ok) {
        let data = await res.json();
        const advHub = data.relays && data.relays._hubUrl ? String(data.relays._hubUrl).replace(/\/+$/, '') : '';
        if (advHub && advHub.startsWith('https://') && advHub !== discoveredTunnelUrl && !window.location.origin.includes(advHub)) {
          try {
            const tunRes = await fetch(`${advHub}/api/status?appId=*`, { cache: 'no-store' });
            if (tunRes.ok) {
              discoveredTunnelUrl = advHub;
              localStorage.setItem(STORAGE_CACHED_HUB_KEY, advHub);
              data = await tunRes.json();
            }
          } catch (_) {}
        }

        // Merge live GitHub Cloud PZEM data if Render fallback has no live board data
        if (!data.github || !data.online) {
          try {
            const ghRes = await fetch(`${GITHUB_RAW_STATE_URL}?t=${Math.floor(Date.now() / 15000)}`, { cache: 'no-store' });
            if (ghRes.ok) {
              const gh = await ghRes.json();
              if (gh && gh.telemetry) {
                const lastMs = gh.telemetry.last_seen ? new Date(gh.telemetry.last_seen).getTime() : Date.now();
                const secAgo = Math.max(0, Math.round((Date.now() - lastMs) / 1000));
                data.online = secAgo < 180;
                data.secondsAgo = secAgo;
                data.lastSeen = lastMs;
                data.device = { id: 'esp32-relay-x4', name: 'บอร์ด ESP32 Relay + PZEM-004T', ip: gh.telemetry.ip_address };
                data.telemetry = gh.telemetry;
                if (gh.commands) {
                  data.relays = { ...data.relays, relay1: !!gh.commands.relay1, relay2: !!gh.commands.relay2, relay3: !!gh.commands.relay3, relay4: !!gh.commands.relay4 };
                }
              }
            }
          } catch (_) {}
        }

        await fetchServerHealth();
        currentAdminData = data;
        await renderAdminData(data);
        updateTopPill(true);
      } else {
        await renderAdminData(currentAdminData || {});
        updateTopPill(false);
      }
    } catch (e) {
      await renderAdminData(currentAdminData || {});
      updateTopPill(false);
    } finally {
      isFetchingStatus = false;
    }
  }

  function updateTopPill(online) {
    const pill = document.getElementById('topServerPill');
    const text = document.getElementById('topServerText');
    if (pill && text) {
      pill.className = `admin-status-pill ${online ? 'online' : 'offline'}`;
      text.textContent = online ? 'ระบบออนไลน์พร้อมซิงค์' : 'โหมดทำงานในตัวแอป (Local)';
    }
  }

  async function renderAdminData(data) {
    const safeData = data || {};
    const model = getAdminNotifyModel();

    const isOnline = Boolean(safeData.online);
    const badge = document.getElementById('esp32StatusBadge');
    const badgeText = document.getElementById('esp32StatusText');
    if (badge && badgeText) {
      badge.className = `admin-status-pill ${isOnline ? 'online' : 'offline'}`;
      badgeText.textContent = isOnline ? 'ออนไลน์ ✅' : 'ออฟไลน์ ⏹️';
    }

    const devNameEl = document.getElementById('esp32DeviceName');
    if (devNameEl && safeData.device) {
      devNameEl.textContent = `${safeData.device.name || 'ตู้ควบคุม IoT'} (${safeData.device.id || 'esp32'})`;
    }

    const devIpEl = document.getElementById('esp32Ip');
    if (devIpEl && safeData.device) {
      devIpEl.textContent = safeData.device.ip || (isOnline ? 'เชื่อมต่อผ่านคลาวด์' : 'ไม่มีสัญญาณ');
    }

    const lastSeenEl = document.getElementById('esp32LastSeen');
    if (lastSeenEl) {
      lastSeenEl.textContent = safeData.secondsAgo !== null && safeData.secondsAgo !== undefined
        ? `${safeData.secondsAgo} วินาทีที่แล้ว (${new Date(safeData.lastSeen).toLocaleTimeString('th-TH')})`
        : 'ยังไม่เคยเชื่อมต่อ';
    }

    const t = safeData.telemetry || {};
    const vEl = document.getElementById('metricVoltage');
    const cEl = document.getElementById('metricCurrent');
    const pEl = document.getElementById('metricPower');
    const eEl = document.getElementById('metricEnergy');
    const fEl = document.getElementById('metricFrequency');
    const pfEl = document.getElementById('metricPf');

    if (vEl) vEl.textContent = t.voltage !== null && t.voltage !== undefined ? `${Number(t.voltage).toFixed(1)} V` : '-- V';
    if (cEl) cEl.textContent = t.current !== null && t.current !== undefined ? `${Number(t.current).toFixed(3)} A` : '-- A';
    if (pEl) pEl.textContent = t.power !== null && t.power !== undefined ? `${Number(t.power).toFixed(1)} W` : '-- W';
    if (eEl) eEl.textContent = t.energy !== null && t.energy !== undefined ? `${Number(t.energy).toFixed(3)} kWh` : '-- kWh';
    if (fEl) fEl.textContent = t.frequency !== null && t.frequency !== undefined ? `${Number(t.frequency).toFixed(1)} Hz` : '-- Hz';
    if (pfEl) pfEl.textContent = t.pf !== null && t.pf !== undefined ? `${Number(t.pf).toFixed(2)}` : '--';

    const relays = safeData.relays || {};
    ['relay1', 'relay2', 'relay3', 'relay4'].forEach(r => {
      const sw = document.getElementById(`adminSwitch${r.charAt(0).toUpperCase() + r.slice(1)}`);
      if (sw && document.activeElement !== sw) {
        sw.checked = Boolean(relays[r]);
      }
    });

    renderOverviewRelayGrid(relays);

    if (safeData.targets && !window._adminTargetsLoaded) {
      window._adminTargetsLoaded = true;
      const targets = safeData.targets;
      const setVal = (id, val) => {
        const el = document.getElementById(id);
        if (el && val !== undefined) el.value = val;
      };
      setVal('targetVoltageMin', targets.voltageMin);
      setVal('targetVoltageMax', targets.voltageMax);
      setVal('targetCurrentMax', targets.currentMax);
      setVal('targetPowerMax', targets.powerMax);
      setVal('targetFreqMin', targets.freqMin);
      setVal('targetFreqMax', targets.freqMax);
      setVal('targetPfMin', targets.pfMin);
      setVal('targetEnergyMax', targets.energyMax);
      setVal('targetTariffRate', targets.tariffRate);
    }

    // รวมข้อมูลอุปกรณ์จากทั้งหน้าบ้าน (Shared Registry) และ Cloud
    const devices = model.ingestCloudStatus(safeData);
    await renderNotifyHubCard(safeData, devices);
    renderDevicesTable(devices);
    renderLogsTable(safeData, devices);

    const uptimeEl = document.getElementById('adminServerUptime');
    if (uptimeEl) {
      if (cachedHealthData && cachedHealthData.uptimeSeconds !== undefined) {
        const sseInfo = cachedHealthData.sseClients !== undefined ? ` (SSE: ${cachedHealthData.sseClients} เครื่อง)` : '';
        uptimeEl.textContent = `${formatUptime(cachedHealthData.uptimeSeconds)}${sseInfo}`;
      } else {
        uptimeEl.textContent = 'กำลังเชื่อมต่อเซิร์ฟเวอร์...';
      }
    }
    const hostEl = document.getElementById('adminServerHost');
    if (hostEl) {
      hostEl.textContent = getHubBaseUrl();
    }

    const endpointEl = document.getElementById('adminEsp32EndpointUrl');
    if (endpointEl) {
      endpointEl.value = resolveApiUrl('/api/esp32/telemetry');
    }

    const vapidEl = document.getElementById('adminVapidKeyDisplay');
    if (vapidEl && safeData.publicKey) {
      vapidEl.value = safeData.publicKey;
    }

    const graphCountEl = document.getElementById('adminGraphPointsCount');
    if (graphCountEl) {
      const hist = Array.isArray(safeData.history) ? safeData.history : [];
      graphCountEl.textContent = `จำนวนข้อมูลกราฟปัจจุบัน: ${hist.length} จุด`;
      graphCountEl.className = hist.length > 0 ? 'admin-status-pill online' : 'admin-status-pill offline';
    }
  }

  function renderOverviewRelayGrid(relays) {
    const container = document.getElementById('overviewRelayGrid');
    if (!container) return;

    const items = [
      { key: 'relay1', name: 'อุปกรณ์ช่องที่ 1 (Relay 1)', icon: '⚡', desc: 'สวิตช์โหลดหลักช่อง 1' },
      { key: 'relay2', name: 'อุปกรณ์ช่องที่ 2 (Relay 2)', icon: '🔌', desc: 'สวิตช์โหลดรองช่อง 2' },
      { key: 'relay3', name: 'อุปกรณ์ช่องที่ 3 (Relay 3)', icon: '💡', desc: 'สวิตช์ระบบแสงสว่างช่อง 3' },
      { key: 'relay4', name: 'อุปกรณ์ช่องที่ 4 (Relay 4)', icon: '🔋', desc: 'สวิตช์โหลดสำรองช่อง 4' }
    ];

    container.innerHTML = items.map(item => {
      const active = Boolean(relays[item.key]);
      return `
        <div class="admin-relay-item">
          <div class="admin-relay-left">
            <span style="font-size: 1.3rem;">${item.icon}</span>
            <div>
              <div class="admin-relay-name">${item.name}</div>
              <div class="admin-relay-sub">${item.desc}</div>
            </div>
          </div>
          <span class="admin-status-pill ${active ? 'online' : 'offline'}">
            ${active ? 'เปิดทำงาน ✅' : 'ปิดทำงาน ⏹️'}
          </span>
        </div>
      `;
    }).join('');
  }

  // ============================================================
  // 4. Built-in Web App Notification & Sound Control
  // ============================================================
  async function renderNotifyHubCard(data, devices) {
    const activeCount = devices.filter(d => d.enabled !== false).length;
    const model = getAdminNotifyModel();
    const isReceiving = await model.isSubscribed();
    const soundEnabled = model.isSoundEnabled();

    const statusBadge = document.getElementById('adminNotifStatusBadge');
    const statusText = document.getElementById('adminNotifStatusText');
    if (statusBadge && statusText) {
      if (isReceiving) {
        statusBadge.className = 'notif-status-pill online';
        statusText.textContent = 'เครื่องนี้เปิดรับแล้ว ✅';
      } else {
        statusBadge.className = 'notif-status-pill offline';
        statusText.textContent = 'เครื่องนี้ยังไม่เปิดรับ';
      }
    }

    const hubConnBadge = document.getElementById('adminHubConnBadge');
    if (hubConnBadge) {
      hubConnBadge.textContent = `🟢 ระบบแจ้งเตือนในแอปพร้อมใช้งาน (${activeCount} เครื่องที่เปิดรับ)`;
    }

    const summary = document.getElementById('adminHubDevicesSummary');
    if (summary) {
      const myDev = model._detectDeviceName();
      const myStateText = isReceiving
        ? `<span style="color:#10b981;font-weight:700;">เปิดรับข้อความแล้ว ✅</span>`
        : `<span style="color:#ef4444;font-weight:700;">ยังไม่เปิดรับ</span>`;
      const soundText = soundEnabled
        ? `<span style="color:#10b981;font-weight:600;">🔊 เสียงเตือนในแอป: เปิดอยู่</span>`
        : `<span style="color:#f59e0b;font-weight:600;">🔇 เสียงเตือนในแอป: ปิดอยู่</span>`;
      summary.innerHTML = `📱 สถานะเครื่องนี้ (${escapeHtml(myDev)}): ${myStateText} • ซิงค์ข้อมูลร่วมกัน ${activeCount} อุปกรณ์ • ${soundText}`;
    }

    const toggleBtn = document.getElementById('adminBtnTogglePush');
    if (toggleBtn) {
      if (isReceiving) {
        toggleBtn.textContent = '🔕 ปิดรับแจ้งเตือนบนเครื่องนี้';
        toggleBtn.className = 'btn-push-toggle active';
      } else {
        toggleBtn.textContent = '🔔 เปิดรับแจ้งเตือนบนเครื่องนี้';
        toggleBtn.className = 'btn-push-toggle';
      }
    }

    const soundBtn = document.getElementById('adminBtnSoundToggle');
    if (soundBtn) {
      soundBtn.textContent = soundEnabled
        ? '🔊 เสียงเตือนในตัวแอป: เปิดอยู่ ✅ (คลิกเพื่อปิด)'
        : '🔇 เสียงเตือนในตัวแอป: ปิดอยู่ (คลิกเพื่อเปิด)';
    }

    const targetSelect = document.getElementById('adminTargetDeviceSelect');
    const bcastSelect = document.getElementById('bcastTargetSelect');
    const renderOptions = () => {
      let opts = `<option value="">🌐 ส่งทุกอุปกรณ์ที่เปิดรับแจ้งเตือน (${activeCount} เครื่อง)</option>`;
      devices.forEach(d => {
        const status = d.enabled !== false ? '🟢' : '🔴 [ปิดแจ้งเตือน]';
        const ch = d.appId === '*' ? 'ทุกแชนแนล' : d.appId;
        opts += `<option value="${escapeHtml(d.id)}">${status} ${escapeHtml(d.deviceName)} (${escapeHtml(ch)})</option>`;
      });
      return opts;
    };

    if (targetSelect && document.activeElement !== targetSelect) {
      const curVal = targetSelect.value;
      targetSelect.innerHTML = renderOptions();
      if (curVal && devices.some(d => d.id === curVal)) targetSelect.value = curVal;
    }

    if (bcastSelect && document.activeElement !== bcastSelect) {
      const curVal = bcastSelect.value;
      bcastSelect.innerHTML = renderOptions();
      if (curVal && devices.some(d => d.id === curVal)) bcastSelect.value = curVal;
    }
  }

  window.toggleAdminDevicePush = async function () {
    const btn = document.getElementById('adminBtnTogglePush');
    const model = getAdminNotifyModel();
    try {
      const flagEnabled = localStorage.getItem('iot_device_notif_enabled') === 'true';
      const hasPerm = ('Notification' in window) ? Notification.permission === 'granted' : true;
      const currentlyActive = flagEnabled && hasPerm && !model.checkSupport().needsHomeScreen;

      if (btn) btn.disabled = true;
      if (currentlyActive) {
        const ok = await uiConfirm({
          title: 'ปิดรับการแจ้งเตือน',
          message: 'เครื่องนี้เปิดรับแจ้งเตือนอยู่แล้ว ต้องการปิดรับการแจ้งเตือนบนเครื่องนี้หรือไม่?',
          confirmText: 'ปิดรับแจ้งเตือน',
          cancelText: 'ยกเลิก',
          danger: true
        });
        if (ok) {
          await model.unsubscribe();
          uiToast('🔕 ปิดรับแจ้งเตือนบนเครื่องนี้แล้ว', 'info');
        }
      } else {
        const res = await model.subscribe({ appId: '*' });
        const devName = (res && res.device && res.device.deviceName) || model._detectDeviceName();
        await model.send({
          appId: getAppId(),
          targetDeviceId: model.getDeviceId(),
          title: 'เปิดรับแจ้งเตือนแล้ว',
          body: `${devName} พร้อมรับแจ้งเตือน`,
          priority: 'high'
        });
        uiToast('🔔 เปิดรับแจ้งเตือนบนเครื่องนี้แล้ว', 'success');
      }
      await fetchStatus();
    } catch (err) {
      uiToast('⚠️ ' + err.message, 'error');
    } finally {
      if (btn) btn.disabled = false;
    }
  };

  window.toggleAdminSoundAlert = function () {
    const model = getAdminNotifyModel();
    const next = !model.isSoundEnabled();
    model.setSoundEnabled(next);
    renderAdminData(currentAdminData || {});
  };

  window.testAdminSoundAlert = function (priority = 'high') {
    const model = getAdminNotifyModel();
    model.playAlertSound(priority, true);
  };

  window.toggleAdminHubConfig = function () {
    const panel = document.getElementById('adminHubConfigCollapse');
    if (panel) {
      panel.style.display = panel.style.display === 'none' ? 'flex' : 'none';
    }
  };

  window.sendAdminTestAlert = async function (e) {
    const btn = e?.currentTarget || document.getElementById('adminBtnTestAlert');
    const targetDeviceId = document.getElementById('adminTargetDeviceSelect')?.value || null;
    if (btn) { btn.disabled = true; btn.textContent = '⏳ กำลังส่งสัญญาณ...'; }
    try {
      const res = await getAdminNotifyModel().send({
        appId: getAppId(),
        targetDeviceId,
        title: 'ทดสอบการแจ้งเตือน',
        body: 'ระบบแจ้งเตือน Smart Power ทำงานปกติ',
        priority: 'high'
      });
      const sentCount = res && res.delivery ? res.delivery.sentCount : 0;
      uiToast(`✅ ส่งแจ้งเตือนและเสียงเตือนสำเร็จ! (ส่งเข้า ${sentCount} เครื่อง)`, 'success');
      await fetchStatus();
    } catch (err) {
      uiToast('⚠️ เกิดข้อผิดพลาดในการส่ง: ' + err.message, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🚀 ทดสอบส่งแจ้งเตือน'; }
    }
  };

  window.sendAdminCustomMessage = async function (e) {
    const btn = e?.currentTarget || document.getElementById('adminBtnSendCustom');
    const titleInput = document.getElementById('adminCustomTitle');
    const bodyInput = document.getElementById('adminCustomBody');
    const targetSelect = document.getElementById('adminTargetDeviceSelect');
    const title = (titleInput ? titleInput.value.trim() : '') || 'มีรายการใหม่จาก Web App!';
    const body = (bodyInput ? bodyInput.value.trim() : '') || 'คลิกเพื่อดูรายละเอียดได้เลย';
    const targetDeviceId = targetSelect ? (targetSelect.value || null) : null;

    if (btn) { btn.disabled = true; btn.textContent = '⏳ กำลังส่ง...'; }
    try {
      const res = await getAdminNotifyModel().send({
        appId: getAppId(),
        targetDeviceId,
        title,
        body,
        priority: 'high'
      });
      const sentCount = res && res.delivery ? res.delivery.sentCount : 0;
      uiToast(`✅ ส่งข้อความแจ้งเตือนสำเร็จ! (ส่งเข้า ${sentCount} เครื่อง)`, 'success');
      if (titleInput) titleInput.value = '';
      if (bodyInput) bodyInput.value = '';
      await fetchStatus();
    } catch (err) {
      uiToast('⚠️ ส่งข้อความไม่สำเร็จ: ' + err.message, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🚀 ส่งแจ้งเตือนเข้าอุปกรณ์ทันที'; }
    }
  };

  // ============================================================
  // 5. Registered Devices Table Management
  // ============================================================
  function bindDevicesTableEvents() {
    if (devicesTableEventsBound) return;
    const tbody = document.getElementById('adminDevicesTableBody');
    if (!tbody) return;
    devicesTableEventsBound = true;

    tbody.addEventListener('change', (e) => {
      const target = e.target;
      if (target && target.matches('input[data-action="toggle-device"]')) {
        const id = target.dataset.deviceId;
        if (id) window.toggleDeviceEnabled(id, target.checked);
      }
    });

    tbody.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest('button[data-action]');
      if (!btn) return;
      const action = btn.dataset.action;
      const id = btn.dataset.deviceId;
      if (!id) return;
      if (action === 'test-device') {
        window.sendTestToDevice(id, btn.dataset.deviceName || 'อุปกรณ์');
      } else if (action === 'delete-device') {
        window.deleteDevice(id);
      }
    });
  }

  function renderDevicesTable(devices) {
    const tbody = document.getElementById('adminDevicesTableBody');
    const countEl = document.getElementById('adminTotalDevicesCount');
    if (!tbody) return;
    bindDevicesTableEvents();

    const list = devices || [];
    const myId = getAdminNotifyModel().getDeviceId();

    if (countEl) {
      countEl.textContent = `${list.length} อุปกรณ์`;
    }

    if (list.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="6" style="text-align: center; color: var(--admin-text-muted); padding: 24px;">
            ยังไม่มีอุปกรณ์ลงทะเบียนในระบบ (กดปุ่ม <strong>"🔔 เปิดรับแจ้งเตือนบนเครื่องนี้"</strong> ที่หน้าแอปหรือด้านบนเพื่อเชื่อมต่อทันที)
          </td>
        </tr>
      `;
      return;
    }

    tbody.innerHTML = list.map(d => {
      const isEnabled = d.enabled !== false;
      const isMe = d.id === myId;
      const dateStr = d.updatedAt
        ? new Date(d.updatedAt).toLocaleString('th-TH')
        : (d.createdAt ? new Date(d.createdAt).toLocaleString('th-TH') : '-');
      const channelLabel = d.appId === '*' ? 'ทุกแชนแนล (*)' : (d.appId || 'my-webapp');

      return `
        <tr>
          <td>
            <strong>${escapeHtml(d.deviceName || 'อุปกรณ์')}</strong>
            ${isMe ? '<span class="admin-badge-tag" style="margin-left: 4px; font-size: 0.65rem; background: rgba(99, 102, 241, 0.2); color: #818cf8;">เครื่องนี้</span>' : ''}
            <span class="admin-badge-tag" style="margin-left: 6px; font-size: 0.68rem; background: ${isEnabled ? 'rgba(16, 185, 129, 0.15)' : 'rgba(239, 68, 68, 0.15)'}; color: ${isEnabled ? '#10b981' : '#ef4444'}; border: 1px solid ${isEnabled ? 'rgba(16, 185, 129, 0.3)' : 'rgba(239, 68, 68, 0.3)'};">
              ${isEnabled ? '🟢 เปิดรับ' : '🔴 ปิดอยู่'}
            </span>
          </td>
          <td>
            <code style="font-size: 0.75rem; background: var(--admin-surface); padding: 2px 6px; border-radius: 4px; border: 1px solid var(--admin-border);">
              ${escapeHtml(String(d.id).length > 20 ? (String(d.id).substring(0, 18) + '...') : String(d.id))}
            </code>
          </td>
          <td>
            <span class="admin-badge-tag" style="font-size: 0.7rem; background: rgba(59, 130, 246, 0.2); color: #60a5fa;">
              ${escapeHtml(channelLabel)}
            </span>
          </td>
          <td>
            <label class="admin-switch">
              <input type="checkbox" ${isEnabled ? 'checked' : ''} data-action="toggle-device" data-device-id="${escapeHtml(d.id)}">
              <span class="admin-slider"></span>
            </label>
          </td>
          <td style="font-size: 0.8rem; color: var(--admin-text-muted);">
            ${dateStr}
          </td>
          <td>
            <div style="display: flex; gap: 6px; align-items: center;">
              <button type="button" class="admin-btn primary" style="padding: 4px 10px; font-size: 0.75rem; white-space: nowrap;" data-action="test-device" data-device-id="${escapeHtml(d.id)}" data-device-name="${escapeHtml(d.deviceName || 'อุปกรณ์')}">
                🚀 ส่งหาเครื่องนี้
              </button>
              <button type="button" class="admin-btn outline" style="padding: 4px 8px; font-size: 0.75rem; color: #ef4444;" data-action="delete-device" data-device-id="${escapeHtml(d.id)}">
                🗑️ ลบ
              </button>
            </div>
          </td>
        </tr>
      `;
    }).join('');
  }

  window.sendTestToDevice = async function (id, name) {
    const ok = await uiConfirm({
      title: 'ส่งแจ้งเตือนทดสอบ',
      message: `ต้องการส่งข้อความและเสียงเตือนเจาะจงไปยัง "${name}" ใช่หรือไม่?`,
      confirmText: 'ส่งเลย',
      cancelText: 'ยกเลิก'
    });
    if (!ok) return;
    try {
      const res = await getAdminNotifyModel().send({
        appId: getAppId(),
        targetDeviceId: id,
        title: 'ทดสอบการแจ้งเตือน',
        body: `ทดสอบส่งถึง ${name} สำเร็จ`,
        priority: 'high'
      });
      const sentCount = res && res.delivery ? res.delivery.sentCount : 0;
      uiToast(`✅ ส่งข้อความไปยัง "${name}" สำเร็จ! (${sentCount} เครื่อง)`, 'success');
      await fetchStatus();
    } catch (err) {
      uiToast('⚠️ ไม่สามารถส่งข้อความได้: ' + err.message, 'error');
    }
  };

  window.toggleDeviceEnabled = async function (id, enabled) {
    try {
      await getAdminNotifyModel().setDeviceEnabled(id, enabled);
      await fetchStatus();
    } catch (err) {
      uiToast('⚠️ เกิดข้อผิดพลาด: ' + err.message, 'error');
      await fetchStatus();
    }
  };

  window.deleteDevice = async function (id) {
    const ok = await uiConfirm({
      title: 'ลบอุปกรณ์ออกจากระบบ',
      message: 'ยืนยันการลบอุปกรณ์นี้ออกจากระบบหรือไม่?\nเมื่อลบแล้ว อุปกรณ์นี้จะไม่ได้รับแจ้งเตือนอีกต่อไป',
      confirmText: 'ลบอุปกรณ์',
      cancelText: 'ยกเลิก',
      danger: true
    });
    if (!ok) return;
    try {
      await getAdminNotifyModel().removeDevice(id);
      uiToast('🗑️ ลบอุปกรณ์ออกจากระบบแล้ว', 'success');
      await fetchStatus();
    } catch (err) {
      uiToast('⚠️ ไม่สามารถลบอุปกรณ์ได้: ' + err.message, 'error');
    }
  };

  window.sendAdminBroadcast = async function (e) {
    const btn = e?.currentTarget || document.getElementById('adminBtnSendBcast');
    const title = (document.getElementById('bcastTitle')?.value || '').trim();
    const body = (document.getElementById('bcastBody')?.value || '').trim();
    const priority = document.getElementById('bcastPriority')?.value || 'normal';
    const targetDeviceId = document.getElementById('bcastTargetSelect')?.value || null;
    const delaySeconds = Number(document.getElementById('bcastDelay')?.value) || 0;

    if (!title || !body) {
      uiToast('กรุณาระบุทั้งหัวข้อและข้อความรายละเอียด', 'warning');
      return;
    }

    if (btn) { btn.disabled = true; btn.textContent = '⏳ กำลังส่งประกาศ...'; }
    try {
      const res = await getAdminNotifyModel().send({
        appId: getAppId(),
        targetDeviceId,
        title,
        body,
        priority,
        delaySeconds
      });
      if (res.scheduled) {
        uiToast(`✅ ${res.message}`, 'success');
      } else {
        const sentCount = res && res.delivery ? res.delivery.sentCount : 0;
        uiToast(`✅ ส่งข้อความประกาศสำเร็จ! (ส่งเข้า ${sentCount} เครื่อง)`, 'success');
      }
      const tInput = document.getElementById('bcastTitle');
      const bInput = document.getElementById('bcastBody');
      if (tInput) tInput.value = '';
      if (bInput) bInput.value = '';
      await fetchStatus();
    } catch (err) {
      uiToast('⚠️ ส่งข้อความไม่สำเร็จ: ' + err.message, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🚀 ยิงข้อความประกาศทันที'; }
    }
  };

  // ============================================================
  // 6. Master Relays Control
  // ============================================================
  window.setAdminRelay = async function (name, state) {
    const sw = document.getElementById(`adminSwitch${name.charAt(0).toUpperCase() + name.slice(1)}`);
    try {
      const res = await fetch(resolveApiUrl('/api/control'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relay: name, state: Boolean(state) })
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      fetchStatus();
    } catch (e) {
      if (sw) sw.checked = !Boolean(state);
      console.warn('Set relay error:', e);
      uiToast(`⚠️ ไม่สามารถสั่งงาน ${name} ได้: ${e.message}`, 'error');
    }
  };

  // ============================================================
  // 7. Sensor Simulator
  // ============================================================
  window.updateSimLabel = function (metric, val, unit) {
    const el = document.getElementById(`simVal${metric.charAt(0).toUpperCase() + metric.slice(1)}`);
    if (!el) return;
    let dec = 1;
    if (metric === 'current' || metric === 'energy') dec = 3;
    else if (metric === 'pf') dec = 2;
    el.textContent = unit ? `${Number(val).toFixed(dec)} ${unit}` : `${Number(val).toFixed(dec)}`;
  };

  window.applySimPreset = function (type) {
    if (type === 'normal') {
      document.getElementById('simRangeVoltage').value = 232.0;
      document.getElementById('simRangeCurrent').value = 1.85;
      document.getElementById('simRangePower').value = 420;
      document.getElementById('simRangeEnergy').value = 1.25;
      document.getElementById('simRangeFrequency').value = 50.0;
      document.getElementById('simRangePf').value = 0.98;
    } else if (type === 'overvoltage') {
      document.getElementById('simRangeVoltage').value = 255.0;
      document.getElementById('simRangeCurrent').value = 2.1;
      document.getElementById('simRangePower').value = 520;
      document.getElementById('simRangeEnergy').value = 1.30;
      document.getElementById('simRangeFrequency').value = 50.1;
      document.getElementById('simRangePf').value = 0.97;
    } else if (type === 'overload') {
      document.getElementById('simRangeVoltage').value = 228.5;
      document.getElementById('simRangeCurrent').value = 13.0;
      document.getElementById('simRangePower').value = 2800;
      document.getElementById('simRangeEnergy').value = 2.50;
      document.getElementById('simRangeFrequency').value = 49.9;
      document.getElementById('simRangePf').value = 0.94;
    }
    updateSimLabel('voltage', document.getElementById('simRangeVoltage').value, 'V');
    updateSimLabel('current', document.getElementById('simRangeCurrent').value, 'A');
    updateSimLabel('power', document.getElementById('simRangePower').value, 'W');
    updateSimLabel('energy', document.getElementById('simRangeEnergy').value, 'kWh');
    updateSimLabel('frequency', document.getElementById('simRangeFrequency').value, 'Hz');
    updateSimLabel('pf', document.getElementById('simRangePf').value, '');
  };

  window.submitSimulateTelemetry = async function () {
    const voltage = Number(document.getElementById('simRangeVoltage').value);
    const current = Number(document.getElementById('simRangeCurrent').value);
    const power = Number(document.getElementById('simRangePower').value);
    const energy = Number(document.getElementById('simRangeEnergy').value);
    const frequency = Number(document.getElementById('simRangeFrequency').value);
    const pf = Number(document.getElementById('simRangePf').value);

    try {
      let res = await fetch(resolveApiUrl('/api/simulate'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ voltage, current, power, energy, frequency, pf })
      });
      if (!res.ok) {
        res = await fetch(resolveApiUrl('/api/telemetry'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: 'esp32-simulator', voltage, current, power, energy, frequency, pf })
        });
      }
      if (res.ok) {
        uiToast('🚀 ฉีดข้อมูลจำลอง PZEM-004T เข้าสู่ระบบสำเร็จ!', 'success');
        fetchStatus();
      } else {
        uiToast(`⚠️ ไม่สามารถส่งข้อมูลจำลองได้ (HTTP ${res.status})`, 'error');
      }
    } catch (e) {
      uiToast('⚠️ เกิดข้อผิดพลาดในการจำลอง: ' + e.message, 'error');
    }
  };

  // ============================================================
  // 8. Thresholds & Presets
  // ============================================================
  window.saveAdminTargets = async function () {
    const payload = {
      voltageMin: Number(document.getElementById('targetVoltageMin').value),
      voltageMax: Number(document.getElementById('targetVoltageMax').value),
      currentMax: Number(document.getElementById('targetCurrentMax').value),
      powerMax: Number(document.getElementById('targetPowerMax').value),
      freqMin: Number(document.getElementById('targetFreqMin').value),
      freqMax: Number(document.getElementById('targetFreqMax').value),
      pfMin: Number(document.getElementById('targetPfMin').value),
      energyMax: Number(document.getElementById('targetEnergyMax').value),
      tariffRate: Number(document.getElementById('targetTariffRate').value)
    };

    try {
      localStorage.setItem('iot_admin_targets_v1', JSON.stringify(payload));
      const res = await fetch(resolveApiUrl('/api/targets'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      uiToast('💾 บันทึกเกณฑ์ความปลอดภัยไฟฟ้าเรียบร้อยแล้ว!', 'success');
      fetchStatus();
    } catch (e) {
      uiToast('⚠️ บันทึกเกณฑ์ขึ้นเซิร์ฟเวอร์ไม่สำเร็จ (บันทึกไว้เฉพาะเครื่องนี้ชั่วคราว): ' + e.message, 'warning');
    }
  };

  window.applyPowerPreset = function (preset) {
    if (preset === 'light5a') {
      document.getElementById('targetVoltageMin').value = 200;
      document.getElementById('targetVoltageMax').value = 245;
      document.getElementById('targetCurrentMax').value = 5.0;
      document.getElementById('targetPowerMax').value = 1100;
    } else if (preset === 'home10a') {
      document.getElementById('targetVoltageMin').value = 200;
      document.getElementById('targetVoltageMax').value = 245;
      document.getElementById('targetCurrentMax').value = 10.0;
      document.getElementById('targetPowerMax').value = 2200;
    } else if (preset === 'heavy20a') {
      document.getElementById('targetVoltageMin').value = 195;
      document.getElementById('targetVoltageMax').value = 248;
      document.getElementById('targetCurrentMax').value = 20.0;
      document.getElementById('targetPowerMax').value = 4400;
    }
    saveAdminTargets();
  };

  // ============================================================
  // 9. Cloud Infrastructure & One-Tap Pairing
  // ============================================================
  window.generateMobilePairingLink = async function () {
    const input = document.getElementById('adminPairTokenInput');
    const out = document.getElementById('adminPairLinkOutput');
    const raw = (input ? input.value : '').trim();
    const match = raw.match(/(github_pat_[A-Za-z0-9_]+|ghp_[A-Za-z0-9]+)/);
    const clean = match ? match[1] : raw.replace(/^["'`\s]+|["'`\s]+$/g, '');
    if (!clean) {
      uiToast('กรุณาวาง GitHub Token ก่อนสร้างลิงก์จับคู่ครับ', 'warning');
      return;
    }
    const encoded = btoa(clean).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const pairUrl = `https://smart-iot-th.github.io/WebApp-IOT.AR/?pair=${encoded}`;
    if (out) out.value = pairUrl;
    try {
      await navigator.clipboard.writeText(pairUrl);
      uiToast('✅ สร้างและคัดลอกลิงก์จับคู่มือถือแล้ว! ส่งเข้า LINE/AirDrop ได้เลย', 'success');
    } catch (_) {
      uiToast('✅ สร้างลิงก์จับคู่แล้ว สามารถคัดลอกได้จากช่องด้านล่างครับ', 'info');
    }
  };

  function updateFirebaseStatusPill(url) {
    const pill = document.getElementById('adminFirebaseStatusPill');
    if (!pill) return;
    if (url) {
      pill.className = 'admin-status-pill online';
      pill.textContent = 'กำหนดค่าแล้ว ✅';
    } else {
      pill.className = 'admin-status-pill offline';
      pill.textContent = 'ยังไม่ได้ตั้งค่า';
    }
  }

  window.saveAdminFirebaseUrl = function () {
    const input = document.getElementById('adminFirebaseUrlInput');
    const val = (input ? input.value : '').trim();
    if (val && !val.startsWith('https://')) {
      uiToast('URL ของ Firebase ต้องขึ้นต้นด้วย https://', 'warning');
      return;
    }
    if (val) {
      localStorage.setItem('iot_firebase_url', val);
      updateFirebaseStatusPill(val);
      uiToast('💾 บันทึกการตั้งค่า Firebase Realtime Database แล้ว', 'success');
    } else {
      localStorage.removeItem('iot_firebase_url');
      updateFirebaseStatusPill('');
      uiToast('ลบค่า Firebase URL แล้ว', 'info');
    }
  };

  function initFirebaseUrl() {
    const input = document.getElementById('adminFirebaseUrlInput');
    const saved = localStorage.getItem('iot_firebase_url') || '';
    if (input) {
      input.value = saved;
    }
    updateFirebaseStatusPill(saved);
  }

  // ============================================================
  // 10. Data Logs & CSV Export
  // ============================================================
  function renderLogsTable(data, devices = []) {
    const tbody = document.getElementById('adminLogsTableBody');
    if (!tbody) return;

    const model = getAdminNotifyModel();
    const combined = [];
    const seenKeys = new Set();

    const pushLog = (item) => {
      if (!item) return;
      const rawBody = item.body || item.desc || '';
      const parsed = window.NotifyModel.parseTargetTag(rawBody);
      const cleanBody = parsed.cleanBody;
      const targetId = item.targetDeviceId || parsed.targetDeviceId || null;
      const ts = item.time || (item.createdAt ? new Date(item.createdAt).getTime() : Date.now());
      const dedupKey = `${item.title}|${cleanBody}|${Math.floor(ts / 5000)}`;
      if (seenKeys.has(dedupKey)) return;
      seenKeys.add(dedupKey);

      let targetLabel = '';
      if (targetId) {
        const dev = devices.find(d => d.id === targetId);
        targetLabel = ` [ส่งเฉพาะ: ${dev ? dev.deviceName : targetId}]`;
      } else if (item.delivery) {
        targetLabel = ` (ส่งเข้า ${item.delivery.sentCount}/${item.delivery.totalTargets} เครื่อง)`;
      }

      combined.push({
        time: ts,
        title: item.title || 'แจ้งเตือนระบบ',
        body: cleanBody + targetLabel,
        isWarn: item.priority === 'high' || item.type === 'warning',
        appIcon: item.appIcon || '🔔',
        appName: 'Smart Power'
      });
    };

    if (data && Array.isArray(data.messages)) data.messages.forEach(pushLog);
    if (data && Array.isArray(data.notifications)) data.notifications.forEach(pushLog);
    model.getSharedMessages().forEach(pushLog);

    combined.sort((a, b) => b.time - a.time);

    if (combined.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="4" style="text-align: center; color: var(--admin-text-muted); padding: 24px;">
            ไม่มีบันทึกเหตุการณ์ในระบบ
          </td>
        </tr>
      `;
      return;
    }

    tbody.innerHTML = combined.slice(0, 50).map(item => {
      const timeStr = new Date(item.time).toLocaleString('th-TH');
      return `
        <tr>
          <td style="white-space: nowrap; font-size: 0.8rem; color: var(--admin-text-muted);">${escapeHtml(timeStr)}</td>
          <td>
            <span class="admin-status-pill ${item.isWarn ? 'offline' : 'online'}" style="font-size: 0.72rem;">
              ${escapeHtml(item.appIcon)} ${escapeHtml(item.appName)}
            </span>
          </td>
          <td><strong>${escapeHtml(item.title)}</strong></td>
          <td style="color: var(--admin-text-muted); font-size: 0.82rem;">${escapeHtml(item.body)}</td>
        </tr>
      `;
    }).join('');
  }

  window.downloadCsvExport = function () {
    window.open(resolveApiUrl('/api/export/csv'), '_blank');
  };

  window.seedDemoHistory = async function (days) {
    const ok = await uiConfirm({
      title: 'สร้างข้อมูลจำลอง',
      message: `คุณต้องการสร้างข้อมูลจำลองประวัติย้อนหลัง ${days} วันใช่หรือไม่?`,
      confirmText: `สร้างข้อมูล ${days} วัน`,
      cancelText: 'ยกเลิก'
    });
    if (!ok) return;
    try {
      const res = await fetch(resolveApiUrl('/api/history/seed-demo'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ days })
      });
      if (res.ok) {
        uiToast(`🌱 สร้างข้อมูลจำลองย้อนหลัง ${days} วันเรียบร้อยแล้ว!`, 'success');
        fetchStatus();
      } else {
        uiToast(`⚠️ ไม่สามารถสร้างข้อมูลจำลองได้ (HTTP ${res.status})`, 'error');
      }
    } catch (e) {
      uiToast('⚠️ ผิดพลาด: ' + e.message, 'error');
    }
  };

  window.clearAdminGraphHistory = async function () {
    const ok = await uiConfirm({
      title: 'ล้างข้อมูลกราฟทั้งหมด',
      message: 'คุณต้องการล้างข้อมูลกราฟวิเคราะห์พลังงานทั้งหมด (กำลังไฟฟ้า, แรงดัน, กระแส, พลังงานสะสม) บนหน้า Web App ใช่หรือไม่?\nการดำเนินการนี้จะรีเซ็ตกราฟทุกเครื่องเป็นค่าว่างทันที',
      confirmText: 'ล้างข้อมูลกราฟ',
      cancelText: 'ยกเลิก',
      danger: true
    });
    if (!ok) return;
    const btn = document.getElementById('btnClearGraphHistory');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ กำลังล้างข้อมูลกราฟ...'; }
    try {
      const targets = [resolveApiUrl('/api/history/clear')];
      const cloudClearUrl = CLOUD_RENDER_HUB + '/api/history/clear';
      if (!targets.includes(cloudClearUrl)) targets.push(cloudClearUrl);

      const results = await Promise.allSettled(
        targets.map(url => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } }))
      );
      const okCount = results.filter(r => r.status === 'fulfilled' && r.value && r.value.ok).length;
      if (okCount > 0) {
        uiToast('🗑️ ล้างข้อมูลกราฟวิเคราะห์พลังงานเรียบร้อยแล้ว!', 'success');
        await fetchStatus();
      } else {
        uiToast('⚠️ ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์เพื่อล้างข้อมูลกราฟได้ กรุณาลองใหม่อีกครั้ง', 'error');
      }
    } catch (e) {
      uiToast('⚠️ เกิดข้อผิดพลาดในการล้างข้อมูลกราฟ: ' + e.message, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🗑️ ล้างข้อมูลกราฟทั้งหมด (Clear Graph History)'; }
    }
  };

  window.cleanAdminGraphSpikes = async function () {
    const ok = await uiConfirm({
      title: 'ล้างค่าพุ่งผิดปกติ (EMI Spike)',
      message: 'ต้องการตรวจสอบและลบเฉพาะจุดข้อมูลที่พุ่งผิดปกติ (EMI Spike) โดยเก็บข้อมูลกราฟที่ปกติไว้ใช่หรือไม่?',
      confirmText: 'สแกนและล้างค่า',
      cancelText: 'ยกเลิก'
    });
    if (!ok) return;
    const btn = document.getElementById('btnCleanGraphSpikes');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ กำลังสแกนและล้างค่าผิดปกติ...'; }
    try {
      const targets = [resolveApiUrl('/api/history/clean-spikes')];
      const cloudCleanUrl = CLOUD_RENDER_HUB + '/api/history/clean-spikes';
      if (!targets.includes(cloudCleanUrl)) targets.push(cloudCleanUrl);

      const results = await Promise.allSettled(
        targets.map(async (url) => {
          const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' } });
          return r.ok ? await r.json() : null;
        })
      );
      const valid = results.filter(r => r.status === 'fulfilled' && r.value && r.value.success).map(r => r.value);
      if (valid.length > 0) {
        const primary = valid[0];
        const removed = Number(primary.removedCount ?? primary.removed) || 0;
        const remaining = primary.after ?? primary.remaining ?? 0;
        uiToast(`🧹 ล้างค่าพุ่งผิดปกติออก ${removed} จุด (คงเหลือ ${remaining} จุด)`, 'success');
        await fetchStatus();
      } else {
        uiToast('⚠️ ไม่สามารถเชื่อมต่อเซิร์ฟเวอร์เพื่อล้างค่าผิดปกติได้ กรุณาลองใหม่อีกครั้ง', 'error');
      }
    } catch (e) {
      uiToast('⚠️ เกิดข้อผิดพลาด: ' + e.message, 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🧹 ล้างเฉพาะค่าพุ่งผิดปกติ (Clean EMI Spikes)'; }
    }
  };

  window.clearServerNotifications = async function () {
    const ok = await uiConfirm({
      title: 'ล้างประวัติการแจ้งเตือน',
      message: 'คุณต้องการล้างประวัติการแจ้งเตือนทั้งหมดใช่หรือไม่?',
      confirmText: 'ล้างประวัติ',
      cancelText: 'ยกเลิก',
      danger: true
    });
    if (!ok) return;
    try {
      getAdminNotifyModel().saveSharedMessages([]);
      const res = await fetch(resolveApiUrl('/api/messages?appId=*'), { method: 'DELETE' });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      uiToast('🗑️ ล้างประวัติแจ้งเตือนสำเร็จ', 'success');
      fetchStatus();
    } catch (e) {
      uiToast('⚠️ ล้างประวัติบนเซิร์ฟเวอร์ไม่สำเร็จ: ' + e.message, 'error');
    }
  };

  window.copyToClipboard = async function (text) {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      uiToast('📋 คัดลอกลงคลิปบอร์ดแล้ว', 'success');
    } catch (_) {
      await uiPrompt({
        title: 'คัดลอกข้อความ',
        message: 'คัดลอกข้อความด้านล่างนี้:',
        defaultValue: text,
        confirmText: 'ปิด'
      });
    }
  };

  window.refreshAdminData = function () {
    fetchStatus();
  };

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function initAdminDashboard() {
    initTheme();
    initFirebaseUrl();
    const model = getAdminNotifyModel();

    if (!onMessageBound) {
      onMessageBound = true;
      model.onMessage(() => {
        renderAdminData(currentAdminData || {});
      });
    }

    fetchStatus();

    if (!pollInterval) {
      pollInterval = setInterval(fetchStatus, 2500);
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    if (checkAdminAuth()) {
      initAdminDashboard();
    }
  });

})(window);
