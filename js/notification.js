/**
 * ===================================================================
 * IoT Notification Module (Built-in Web App Notification & Sound System)
 * ขับเคลื่อนด้วย NotifyModel (sdk/notify-model.js)
 * - ระบบเสียงเตือนอัจฉริยะในตัว Web App (Web Audio Synthesizer)
 * - ระบบแจ้งเตือนหน้าจอล็อค (Service Worker & Web Push)
 * - ซิงค์รายชื่ออุปกรณ์และสถานะเปิด/ปิดรับแจ้งเตือนกับหน้าหลังบ้าน (admin.html) อัตโนมัติ
 * ===================================================================
 */

(function (window) {
  'use strict';

  const STORAGE_KEY = 'smartfarm_notifs';
  const DELETED_IDS_KEY = 'smartpower_deleted_notifs_v1';
  const CLEARED_BEFORE_KEY = 'smartpower_cleared_before_v1';
  const STORAGE_HUB_URL_KEY = 'iot_notifyhub_url_v3';
  const CLOUD_RENDER_HUB = 'https://webapp-iot-ar.onrender.com';
  const DEFAULT_APP_ID = 'my-webapp';
  const COOLDOWN_MS = 5 * 60 * 1000;

  let currentFilter = 'all';
  let initialServerSyncDone = false;
  const pageLoadTime = Date.now();

  const lastAlertTimes = {
    voltage: 0,
    current: 0,
    power: 0,
    energy: 0,
    frequency: 0,
    pf: 0,
    outage: 0
  };
  const POWER_OUTAGE_GRACE_MS = 150 * 1000; // รอ 2.5 นาทีหลังเปิดบอร์ด/เริ่มไฟดับก่อนแจ้งเตือน
  let powerOutageSince = 0;
  let powerOutageAlerted = false;
  let lastOnlineState = null;
  const lastRelayStates = {
    relay1: null,
    relay2: null,
    relay3: null,
    relay4: null
  };

  function getHubUrl() {
    if (window.__discoveredHubUrl) {
      return window.__discoveredHubUrl;
    }
    const host = window.location.hostname;
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.endsWith('.trycloudflare.com') ||
      host.endsWith('.onrender.com')
    ) {
      return window.location.origin;
    }
    return CLOUD_RENDER_HUB;
  }

  function getNotifyModel() {
    const hubUrl = getHubUrl();
    if (!window.notifyModelInstance) {
      window.notifyModelInstance = new window.NotifyModel({
        hubUrl,
        appId: DEFAULT_APP_ID,
        appName: 'Smart Power IoT',
        swPath: './sw.js'
      });
    } else {
      window.notifyModelInstance.hubUrl = hubUrl;
    }
    return window.notifyModelInstance;
  }

  function loadNotifs() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch (_) {
      return [];
    }
  }

  function saveNotifs(list) {
    try {
      const trimmed = list.slice(0, 100);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
      return trimmed;
    } catch (_) {
      return list;
    }
  }

  function loadDeletedIds() {
    try {
      const raw = localStorage.getItem(DELETED_IDS_KEY);
      if (!raw) return new Set();
      const arr = JSON.parse(raw);
      return new Set(Array.isArray(arr) ? arr : []);
    } catch (_) {
      return new Set();
    }
  }

  function saveDeletedIds(setObj) {
    try {
      const arr = Array.from(setObj).slice(-300);
      localStorage.setItem(DELETED_IDS_KEY, JSON.stringify(arr));
    } catch (_) {}
  }

  function getClearedBeforeTs() {
    try {
      return Number(localStorage.getItem(CLEARED_BEFORE_KEY) || 0);
    } catch (_) {
      return 0;
    }
  }

  function isDismissed(id, rawId, time) {
    const deleted = loadDeletedIds();
    if (id && deleted.has(String(id))) return true;
    if (rawId && (deleted.has(String(rawId)) || deleted.has('hub_' + String(rawId)))) return true;
    const clearedBefore = getClearedBeforeTs();
    if (clearedBefore > 0 && time && Number(time) <= clearedBefore) return true;
    return false;
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatRelativeTime(ts) {
    if (!ts) return 'เมื่อสักครู่';
    const now = Date.now();
    const diffSec = Math.floor((now - ts) / 1000);

    if (diffSec < 45) return 'เมื่อสักครู่';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} นาทีที่แล้ว`;

    const d = new Date(ts);
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    const timeStr = `${hours}:${minutes}`;

    if (d.toDateString() === new Date().toDateString()) return `วันนี้ ${timeStr}`;

    const yesterday = new Date();
    yesterday.setDate(yesterday.getDate() - 1);
    if (d.toDateString() === yesterday.toDateString()) return `เมื่อวาน ${timeStr}`;

    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    return `${day}/${month} ${timeStr}`;
  }

  function getCategoryIcon(type, title = '') {
    if (type === 'warning') {
      if (title.includes('แรงดัน') || title.includes('กำลังไฟ') || title.includes('Overload') || title.includes('ไฟ')) {
        return `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon></svg>`;
      }
      if (title.includes('กระแส')) {
        return `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 2c1.5 3.5 4 5.5 4 9a4 4 0 1 1-8 0c0-2 1-3.5 2-5 0 2 1.5 2.5 2 1-0.5-2 0-3.5 0-5z"></path></svg>`;
      }
      return `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>`;
    }

    if (type === 'system') {
      return `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>`;
    }

    return `<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path></svg>`;
  }

  const IoTNotification = {
    getHubUrl,

    getAll() {
      return loadNotifs();
    },

    getUnreadCount() {
      return loadNotifs().filter(item => !item.read).length;
    },

    addNotif({
      id = null,
      title,
      desc,
      type = 'warning',
      time = null,
      meta = {},
      sendToHub = true,
      playSound = false
    }) {
      if (!title) return null;

      const cleanDesc = window.NotifyModel && window.NotifyModel.parseTargetTag
        ? window.NotifyModel.parseTargetTag(desc || '').cleanBody
        : (desc || '');

      const list = loadNotifs();
      const itemId = id || ('notif_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6));

      if (id && list.some(item => item.id === id)) {
        return null;
      }

      const newItem = {
        id: itemId,
        title,
        desc: cleanDesc,
        type,
        time: time || Date.now(),
        read: false,
        meta
      };

      list.unshift(newItem);
      saveNotifs(list);

      const model = getNotifyModel();

      if (playSound) {
        model.playAlertSound(type === 'warning' ? 'high' : 'normal');
      }

      if (sendToHub) {
        model.send({
          appId: DEFAULT_APP_ID,
          title,
          body: cleanDesc || 'คลิกเพื่อดูรายละเอียดได้เลย',
          priority: type === 'warning' ? 'high' : 'normal',
          data: meta
        }).catch(() => {});
      }

      this.render();
      this.updateBadges();
      return newItem;
    },

    recordConfigChange(label, oldVal, newVal) {
      if (oldVal === newVal) return;
      this.addNotif({
        title: `⚙️ อัปเดตการตั้งค่า${label}`,
        desc: `เปลี่ยนค่าเกณฑ์มาตรฐานจาก "${oldVal}" เป็น "${newVal}" เรียบร้อยแล้ว`,
        type: 'system',
        meta: { config: label, oldVal, newVal },
        sendToHub: false
      });
    },

    markAsRead(id) {
      const updated = loadNotifs().map(item => item.id === id ? { ...item, read: true } : item);
      saveNotifs(updated);
      this.render();
      this.updateBadges();
    },

    markAllAsRead() {
      const updated = loadNotifs().map(item => ({ ...item, read: true }));
      saveNotifs(updated);
      this.render();
      this.updateBadges();
    },

    deleteItem(id) {
      if (!id) return;
      const deleted = loadDeletedIds();
      deleted.add(String(id));
      deleted.add(String(id).replace(/^hub_/, ''));
      saveDeletedIds(deleted);

      const updated = loadNotifs().filter(item => String(item.id) !== String(id));
      saveNotifs(updated);
      this.render();
      this.updateBadges();
    },

    clearAll() {
      if (!confirm('คุณต้องการล้างประวัติการแจ้งเตือนทั้งหมดใช่หรือไม่?')) return;
      const deleted = loadDeletedIds();
      loadNotifs().forEach(item => {
        if (item && item.id) {
          deleted.add(String(item.id));
          deleted.add(String(item.id).replace(/^hub_/, ''));
        }
      });
      saveDeletedIds(deleted);
      try {
        localStorage.setItem(CLEARED_BEFORE_KEY, String(Date.now()));
      } catch (_) {}
      saveNotifs([]);
      this.render();
      this.updateBadges();
    },

    setFilter(cat) {
      currentFilter = cat || 'all';
      document.querySelectorAll('.filter-pill').forEach(pill => {
        const id = pill.id;
        const isActive =
          (currentFilter === 'all' && id === 'btnFilterAll') ||
          (currentFilter === 'warning' && id === 'btnFilterWarn') ||
          (currentFilter === 'system' && id === 'btnFilterSys') ||
          (currentFilter === 'message' && id === 'btnFilterMsg');
        pill.classList.toggle('active', isActive);
      });
      this.render();
    },

    updateBadges() {
      const unreadCount = this.getUnreadCount();
      const navBadge = document.getElementById('navNotifBadge');
      if (navBadge) {
        if (unreadCount > 0) {
          navBadge.style.display = 'flex';
          navBadge.textContent = unreadCount > 99 ? '99+' : unreadCount;
        } else {
          navBadge.style.display = 'none';
        }
      }

      const unreadTextEl = document.getElementById('notifUnreadBadgeText');
      if (unreadTextEl) {
        if (unreadCount > 0) {
          unreadTextEl.textContent = `ยังไม่อ่าน ${unreadCount} รายการ`;
          unreadTextEl.style.background = 'rgba(239, 68, 68, 0.12)';
          unreadTextEl.style.color = '#ef4444';
          unreadTextEl.style.borderColor = 'rgba(239, 68, 68, 0.25)';
        } else {
          unreadTextEl.textContent = 'อ่านครบทั้งหมดแล้ว';
          unreadTextEl.style.background = 'rgba(16, 185, 129, 0.12)';
          unreadTextEl.style.color = '#059669';
          unreadTextEl.style.borderColor = 'rgba(16, 185, 129, 0.25)';
        }
      }
    },

    render(containerId = 'notifListContainer') {
      const container = document.getElementById(containerId);
      if (!container) return;

      const list = loadNotifs();
      const filtered = currentFilter === 'all'
        ? list
        : list.filter(item => item.type === currentFilter);

      if (filtered.length === 0) {
        container.innerHTML = `
          <div style="text-align: center; padding: 48px 16px; color: var(--text-muted);">
            <div style="width: 56px; height: 56px; border-radius: 50%; background: var(--bg-card); border: 1px solid var(--border-card); display: flex; align-items: center; justify-content: center; margin: 0 auto 12px auto; color: var(--text-muted); opacity: 0.7;">
              <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path>
                <path d="M13.73 21a2 2 0 0 1-3.46 0"></path>
              </svg>
            </div>
            <div style="font-weight: 600; font-size: 0.95rem; color: var(--text-title); margin-bottom: 4px;">ไม่มีประวัติการแจ้งเตือน</div>
            <div style="font-size: 0.8rem;">ระบบจะบันทึกประวัติอัตโนมัติเมื่อเกิดเหตุการณ์หรือรับข้อความแจ้งเตือน</div>
          </div>
        `;
        return;
      }

      container.innerHTML = filtered.map(item => {
        const isUnread = !item.read;
        const iconHtml = getCategoryIcon(item.type, item.title);
        const timeFormatted = formatRelativeTime(item.time);

        let typeBadgeClass = 'warning';
        let typeBadgeLabel = 'คำเตือน';
        if (item.type === 'system') {
          typeBadgeClass = 'system';
          typeBadgeLabel = 'ระบบ';
        } else if (item.type === 'message') {
          typeBadgeClass = 'message';
          typeBadgeLabel = (item.meta && item.meta.appName) ? item.meta.appName : 'ข้อความ';
        }

        const cleanDesc = window.NotifyModel && window.NotifyModel.parseTargetTag
          ? window.NotifyModel.parseTargetTag(item.desc || '').cleanBody
          : (item.desc || '');

        const safeId = escapeHtml(String(item.id)).replace(/'/g, "\\'");

        return `
          <div class="notif-card ${isUnread ? 'unread' : 'read'}" onclick="IoTNotification.markAsRead('${safeId}')">
            <div class="notif-card-header">
              <div class="notif-header-left">
                <div class="notif-icon-circle ${typeBadgeClass}">
                  ${iconHtml}
                </div>
                <div class="notif-meta">
                  <span class="notif-type-tag ${typeBadgeClass}">${escapeHtml(typeBadgeLabel)}</span>
                  <span class="notif-time">${timeFormatted}</span>
                  ${!isUnread ? '<span class="notif-read-pill">อ่านแล้ว</span>' : ''}
                </div>
              </div>
              <button class="notif-delete-btn" type="button" onclick="event.stopPropagation(); IoTNotification.deleteItem('${safeId}')" title="ลบข้อความนี้">
                ลบ
              </button>
            </div>

            <div class="notif-title-row">
              <h3 class="notif-title">${escapeHtml(item.title)}</h3>
              ${isUnread ? '<span class="notif-unread-dot" title="ยังไม่ได้อ่าน"></span>' : ''}
            </div>

            <p class="notif-desc">${escapeHtml(cleanDesc)}</p>
          </div>
        `;
      }).join('');
    },

    evaluateTelemetry(data) {
      if (!data) return;

      const now = Date.now();
      const isOnline = Boolean(data.online);
      const telemetry = data.telemetry || {};
      const relays = data.relays || {};
      const relayNames = data.relayNames || (window.FarmStorage ? window.FarmStorage.getRelayNames() : {
        relay1: 'อุปกรณ์ช่องที่ 1',
        relay2: 'อุปกรณ์ช่องที่ 2',
        relay3: 'อุปกรณ์ช่องที่ 3',
        relay4: 'อุปกรณ์ช่องที่ 4'
      });
      const targets = data.targets || (window.FarmStorage ? window.FarmStorage.getTargets() : {
        voltageMin: 200, voltageMax: 245,
        currentMax: 10.0, powerMax: 2200,
        energyMax: 100.0, freqMin: 49.0, freqMax: 51.0, pfMin: 0.70, tariffRate: 4.20
      });

      if (lastOnlineState !== null && lastOnlineState !== isOnline) {
        this.addNotif({
          title: isOnline ? 'ESP32 เชื่อมต่อสำเร็จ (ออนไลน์)' : 'ESP32 ขาดการเชื่อมต่อ (ออฟไลน์)',
          desc: isOnline
            ? `บอร์ด ${data.device?.name || 'ESP32 + PZEM-004T'} เริ่มส่งค่าพลังงานเข้าสู่ระบบแล้ว`
            : 'ไม่ได้รับสัญญาณจากบอร์ดเกินกำหนด ระบบเปลี่ยนเป็นสถานะออฟไลน์',
          type: isOnline ? 'system' : 'warning',
          meta: { event: isOnline ? 'online' : 'offline' }
        });
      }
      lastOnlineState = isOnline;

      if (relays) {
        ['relay1', 'relay2', 'relay3', 'relay4'].forEach(k => {
          if (relays[k] !== undefined && lastRelayStates[k] !== null && lastRelayStates[k] !== relays[k]) {
            const label = relayNames[k] || k;
            const stateStr = relays[k] ? 'เปิดทำงาน ✅' : 'ปิดทำงาน ⏹️';
            this.addNotif({
              title: `${label}: ${stateStr}`,
              desc: `สวิตช์ควบคุม ${label} เปลี่ยนเป็นสถานะ ${relays[k] ? 'เปิด' : 'ปิด'}`,
              type: 'system',
              meta: { relay: k, state: relays[k] },
              sendToHub: false
            });
          }
          if (relays[k] !== undefined) {
            lastRelayStates[k] = relays[k];
          }
        });
      }

      if (!isOnline || telemetry.voltage === null || telemetry.voltage === undefined) return;

      const v = Number(telemetry.voltage);
      const a = Number(telemetry.current || 0);
      const w = Number(telemetry.power || 0);
      const kwh = Number(telemetry.energy || 0);
      const hz = Number(telemetry.frequency || 0);
      const pf = Number(telemetry.pf || 0);
      const uptimeSec = telemetry.uptime_sec !== undefined && telemetry.uptime_sec !== null
        ? Number(telemetry.uptime_sec)
        : 999;

      // ตรวจจับสถานะไฟดับ (0V / PZEM Timeout) — ข้ามช่วง 2.5 นาทีแรกหลังเสียบไฟ และแจ้งเตือนซ้ำทุก 5 นาที
      const isPowerOutage = (telemetry.pzem_valid === false && v <= 10) || (v === 0 && w === 0 && hz === 0);
      if (isPowerOutage) {
        if (powerOutageSince === 0) powerOutageSince = now;
        const persistedMs = now - powerOutageSince;
        if (uptimeSec >= 150 && persistedMs >= POWER_OUTAGE_GRACE_MS) {
          if (now - lastAlertTimes.outage >= COOLDOWN_MS) {
            lastAlertTimes.outage = now;
            powerOutageAlerted = true;
            const minsOut = Math.max(2, Math.round(persistedMs / 60000));
            this.addNotif({
              title: '⚡ แจ้งเตือนไฟดับ! (Power Outage)',
              desc: `ตรวจพบแรงดันไฟฟ้า 0.0 V / เซนเซอร์ PZEM ไม่ได้รับไฟ AC ต่อเนื่องประมาณ ${minsOut} นาที กรุณาตรวจสอบระบบไฟฟ้าและเบรกเกอร์`,
              type: 'warning',
              meta: { metric: 'outage', val: 0 },
              sendToHub: false
            });
          }
        }
        return;
      } else {
        if (powerOutageAlerted && v >= 60) {
          powerOutageAlerted = false;
          powerOutageSince = 0;
          lastAlertTimes.outage = 0;
          this.addNotif({
            title: '✅ ไฟฟ้ากลับมาปกติแล้ว!',
            desc: `ตรวจพบแรงดันไฟฟ้ากลับมาที่ ${v.toFixed(1)} V (${hz.toFixed(1)} Hz) ระบบจ่ายไฟกลับมาทำงานตามปกติ`,
            type: 'system',
            meta: { metric: 'outage_recovered', val: v },
            sendToHub: false
          });
        } else if (v >= 60) {
          powerOutageSince = 0;
        }
      }

      if (now - lastAlertTimes.voltage > COOLDOWN_MS) {
        if (v > targets.voltageMax) {
          this.addNotif({
            title: '⚡ แรงดันไฟฟ้าสูงเกินกำหนด!',
            desc: `แรงดันไฟฟ้าปัจจุบัน ${v.toFixed(1)} V สูงกว่าเกณฑ์ (${targets.voltageMin} - ${targets.voltageMax} V)`,
            type: 'warning',
            meta: { metric: 'voltage', val: v }
          });
          lastAlertTimes.voltage = now;
        } else if (v > 0 && v < targets.voltageMin) {
          this.addNotif({
            title: '⚠️ แรงดันไฟฟ้าตกต่ำกว่าเกณฑ์!',
            desc: `แรงดันไฟฟ้าปัจจุบัน ${v.toFixed(1)} V ต่ำกว่าเกณฑ์ (${targets.voltageMin} - ${targets.voltageMax} V)`,
            type: 'warning',
            meta: { metric: 'voltage', val: v }
          });
          lastAlertTimes.voltage = now;
        }
      }

      if (now - lastAlertTimes.current > COOLDOWN_MS && a > targets.currentMax) {
        this.addNotif({
          title: '🔥 กระแสไฟฟ้าเกินพิกัด!',
          desc: `กระแสไฟฟ้าปัจจุบัน ${a.toFixed(3)} A สูงกว่าเกณฑ์ (≤ ${targets.currentMax} A)`,
          type: 'warning',
          meta: { metric: 'current', val: a }
        });
        lastAlertTimes.current = now;
      }

      if (now - lastAlertTimes.power > COOLDOWN_MS && w > targets.powerMax) {
        this.addNotif({
          title: '🚨 กำลังไฟฟ้าเกินโหลด (Overload)!',
          desc: `กำลังไฟฟ้า ${w.toFixed(1)} W เกินพิกัด (≤ ${targets.powerMax} W) แนะนำปิดอุปกรณ์บางส่วน`,
          type: 'warning',
          meta: { metric: 'power', val: w }
        });
        lastAlertTimes.power = now;
      }

      if (hz > 0 && now - lastAlertTimes.frequency > COOLDOWN_MS && (hz < targets.freqMin || hz > targets.freqMax)) {
        this.addNotif({
          title: '〰️ ความถี่ไฟฟ้าผิดปกติ!',
          desc: `ความถี่ไฟฟ้าปัจจุบัน ${hz.toFixed(1)} Hz อยู่นอกช่วง (${targets.freqMin} - ${targets.freqMax} Hz)`,
          type: 'warning',
          meta: { metric: 'frequency', val: hz }
        });
        lastAlertTimes.frequency = now;
      }

      if (w > 50 && pf > 0 && now - lastAlertTimes.pf > COOLDOWN_MS && pf < targets.pfMin) {
        this.addNotif({
          title: '📉 Power Factor ต่ำผิดปกติ!',
          desc: `ค่า PF ลดลงเหลือ ${pf.toFixed(2)} ต่ำกว่าเกณฑ์ (≥ ${targets.pfMin})`,
          type: 'warning',
          meta: { metric: 'pf', val: pf }
        });
        lastAlertTimes.pf = now;
      }

      if (targets.energyMax > 0 && kwh >= targets.energyMax && now - lastAlertTimes.energy > COOLDOWN_MS) {
        this.addNotif({
          title: '💰 พลังงานสะสมถึงเป้าหมาย!',
          desc: `ใช้พลังงานสะสมแล้ว ${kwh.toFixed(3)} kWh (ประมาณ ${(kwh * (targets.tariffRate || 4.2)).toFixed(2)} บาท)`,
          type: 'warning',
          meta: { metric: 'energy', val: kwh }
        });
        lastAlertTimes.energy = now;
      }
    },

    /**
     * สลับเปิด/ปิดรับแจ้งเตือนและเสียงเตือนในตัว Web App บนเครื่องนี้
     * พร้อมลงทะเบียนอุปกรณ์เข้าสู่หน้าหลังบ้าน (Admin Control Center) ทันที
     */
    async togglePush() {
      const btn = document.getElementById('btnTogglePushAlert');
      const model = getNotifyModel();

      try {
        // กรณีที่ยังไม่เคยอนุญาตสิทธิ์ หรือยังไม่เปิดรับ ให้เรียก subscribe() ทันทีในจังหวะกดปุ่ม (ไม่ใส่ await ก่อนหน้า เพื่อรักษา User Gesture บนมือถือ)
        const flagEnabled = localStorage.getItem('iot_device_notif_enabled') === 'true';
        const hasPerm = ('Notification' in window) ? Notification.permission === 'granted' : true;
        const currentlyActive = flagEnabled && hasPerm && !model.checkSupport().needsHomeScreen;

        if (btn) btn.disabled = true;

        if (currentlyActive) {
          if (confirm('เครื่องนี้เปิดรับแจ้งเตือนอยู่แล้ว ต้องการปิดรับการแจ้งเตือนตอนดับหน้าจอบนเครื่องนี้หรือไม่?')) {
            await model.unsubscribe();
          }
        } else {
          const result = await model.subscribe({ appId: '*' });
          const devName = (result && result.device && result.device.deviceName) || model._detectDeviceName();

          // ส่งสัญญาณ Web Push จริงผ่านเซิร์ฟเวอร์เพื่อยืนยันว่าแจ้งเตือนตอนดับหน้าจอพร้อมทำงานแล้ว
          await model.send({
            appId: DEFAULT_APP_ID,
            targetDeviceId: model.getDeviceId(),
            title: '🔔 เปิดรับแจ้งเตือนหน้าจอล็อคสำเร็จ!',
            body: `อุปกรณ์ ${devName} พร้อมรับแจ้งเตือนแม้ดับหน้าจอมือถือหรือปิดแอปแล้ว`,
            priority: 'high'
          });
        }

        await this.updatePushCardUI();
      } catch (err) {
        alert('⚠️ ' + err.message);
      } finally {
        if (btn) btn.disabled = false;
      }
    },

    async updatePushCardUI() {
      const statusPill = document.getElementById('notifSystemStatusBadge');
      const statusText = document.getElementById('notifStatusText');
      const toggleBtn = document.getElementById('btnTogglePushAlert');
      const iosTip = document.getElementById('iosPushNoticeCard');

      const model = getNotifyModel();
      const support = model.checkSupport();
      const subscribed = await model.isSubscribed();

      if (iosTip) {
        iosTip.style.display = (!subscribed && support.needsHomeScreen) ? 'block' : 'none';
      }

      if (statusPill && statusText) {
        if (subscribed) {
          statusPill.className = 'notif-status-pill online';
          statusText.textContent = 'เครื่องนี้เปิดรับแล้ว ✅';
        } else {
          statusPill.className = 'notif-status-pill offline';
          statusText.textContent = 'เครื่องนี้ยังไม่เปิดรับ';
        }
      }

      if (toggleBtn) {
        if (subscribed) {
          toggleBtn.textContent = '🔕 ปิดรับแจ้งเตือนบนเครื่องนี้';
          toggleBtn.className = 'btn-push-toggle active';
        } else {
          toggleBtn.textContent = '🔔 เปิดรับแจ้งเตือนบนเครื่องนี้';
          toggleBtn.className = 'btn-push-toggle';
        }
      }
    },

    async ingestServerStatus(data) {
      const model = getNotifyModel();
      const myDeviceId = model.getDeviceId();

      if (data) {
        model.ingestCloudStatus(data);
      }
      await this.updatePushCardUI();

      const subscribed = await model.isSubscribed();

      const rawItems = [];
      if (data && Array.isArray(data.messages)) {
        data.messages.forEach(m => {
          rawItems.push({
            rawId: String(m.id),
            title: m.title || 'แจ้งเตือนใหม่',
            rawBody: m.body || '',
            type: (m.data && m.data.type) ? m.data.type : (m.priority === 'high' ? 'warning' : 'message'),
            time: m.createdAt ? new Date(m.createdAt).getTime() : Date.now(),
            targetDeviceId: m.targetDeviceId || (m.data && m.data.targetDeviceId) || null,
            meta: {
              ...(m.data || {}),
              appId: m.appId,
              appName: m.appName || m.appId || 'IoT WebApp'
            }
          });
        });
      }

      if (data && Array.isArray(data.notifications)) {
        data.notifications.forEach(n => {
          rawItems.push({
            rawId: String(n.id),
            title: n.title || 'แจ้งเตือนใหม่',
            rawBody: n.desc || n.body || '',
            type: n.type || 'message',
            time: n.time || Date.now(),
            targetDeviceId: (n.meta && n.meta.targetDeviceId) || null,
            meta: n.meta || {}
          });
        });
      }

      const sharedMsgs = model.getSharedMessages();
      if (Array.isArray(sharedMsgs)) {
        sharedMsgs.forEach(m => {
          rawItems.push({
            rawId: String(m.id),
            title: m.title || 'แจ้งเตือนใหม่',
            rawBody: m.body || '',
            type: m.priority === 'high' ? 'warning' : 'message',
            time: m.time || (m.createdAt ? new Date(m.createdAt).getTime() : Date.now()),
            targetDeviceId: m.targetDeviceId || null,
            meta: { appId: m.appId, appName: m.appName || 'IoT WebApp' }
          });
        });
      }

      if (rawItems.length === 0) {
        initialServerSyncDone = true;
        return;
      }

      const incoming = rawItems
        .slice(0, 60)
        .map(item => {
          const parsed = window.NotifyModel.parseTargetTag(item.rawBody);
          return {
            id: item.rawId.startsWith('hub_') ? item.rawId : ('hub_' + item.rawId),
            rawId: item.rawId,
            title: item.title,
            desc: parsed.cleanBody,
            type: item.type,
            time: item.time,
            targetDeviceId: item.targetDeviceId || parsed.targetDeviceId || null,
            meta: item.meta
          };
        })
        .sort((a, b) => a.time - b.time);

      const localList = loadNotifs();
      const existingIds = new Set(localList.map(n => n.id));
      let hasNew = false;

      for (const item of incoming) {
        // กรองเฉพาะข้อความที่ส่งหาทุกเครื่อง หรือระบุตรงกับเครื่องนี้เท่านั้น
        if (item.targetDeviceId && item.targetDeviceId !== myDeviceId) {
          continue;
        }
        // ข้ามข้อความที่ผู้ใช้กดลบหรือล้างไปแล้ว ไม่ให้เด้งกลับมาอีก
        if (isDismissed(item.id, item.rawId, item.time)) {
          continue;
        }

        if (!existingIds.has(item.id)) {
          // ถ้าระบบบนเครื่องนี้ปิดรับแจ้งเตือนอยู่ และเป็นข้อความที่เพิ่งส่งมาใหม่ ไม่ต้องนำเข้า
          if (!subscribed && initialServerSyncDone) {
            continue;
          }

          localList.unshift({
            id: item.id,
            title: item.title,
            desc: item.desc,
            type: item.type,
            time: item.time,
            read: !initialServerSyncDone,
            meta: item.meta
          });
          existingIds.add(item.id);
          hasNew = true;

          // หากเครื่องนี้เปิดรับอยู่ และเป็นข้อความใหม่หลังจากเปิดหน้าเว็บ ให้เล่นเสียงเตือนในตัว Web App + เด้งแจ้งเตือนทันที
          const isRecent = item.time >= (pageLoadTime - 5000);
          if (subscribed && (initialServerSyncDone || isRecent) && !model._hasDelivered(item.rawId)) {
            model._markDelivered(item.rawId);
            model.playAlertSound(item.type === 'warning' ? 'high' : 'normal');
            await model.showLocalNotification(item.title, item.desc, { id: item.id });
          }
        }
      }

      initialServerSyncDone = true;

      if (hasNew) {
        saveNotifs(localList);
        this.render();
        this.updateBadges();
      }
    },

    async syncServerNotifications() {
      try {
        const res = await fetch(`${getHubUrl()}/api/status?appId=*`, { cache: 'no-store' });
        if (res.ok) {
          const data = await res.json();
          await this.ingestServerStatus(data);
        }
      } catch (_) {}
      await this.updatePushCardUI();
    },

    init() {
      const model = getNotifyModel();
      this.render();
      this.updateBadges();
      this.updatePushCardUI();
      this.syncServerNotifications();

      model.onMessage((evt) => {
        if (!evt) return;
        if (evt.type === 'REGISTRY_UPDATED') {
          this.updatePushCardUI();
        } else if (evt.type === 'NEW_MESSAGE' && evt.message) {
          const m = evt.message;
          this.addNotif({
            id: 'hub_' + m.id,
            title: m.title || 'แจ้งเตือนใหม่',
            desc: m.body || '',
            type: m.priority === 'high' ? 'warning' : 'message',
            meta: { appId: m.appId, appName: m.appName || 'IoT WebApp' },
            sendToHub: false,
            playSound: false
          });
        }
      });

      if ('serviceWorker' in navigator && !this._swBound) {
        this._swBound = true;
        navigator.serviceWorker.addEventListener('message', async (event) => {
          const msgData = event.data;
          if (msgData && msgData.type === 'NOTIFYHUB_PUSH_RECEIVED' && msgData.payload) {
            const p = msgData.payload;
            const subscribed = await model.isSubscribed();
            if (!subscribed) return;
            if (p.targetDeviceId && p.targetDeviceId !== model.getDeviceId()) return;

            const rawId = String(p.id || ('push_' + Date.now()));
            if (!model._hasDelivered(rawId)) {
              model._markDelivered(rawId);
              model.playAlertSound(p.priority === 'high' ? 'high' : 'normal');
            }

            this.addNotif({
              id: rawId.startsWith('hub_') ? rawId : ('hub_' + rawId),
              title: p.title || 'แจ้งเตือนใหม่',
              desc: p.body || '',
              type: p.priority === 'high' ? 'warning' : 'message',
              meta: { appId: p.appId, appName: p.appName },
              sendToHub: false,
              playSound: false
            });
          }
        });
      }
    }
  };

  window.IoTNotification = IoTNotification;
  window.filterNotifs = (cat) => IoTNotification.setFilter(cat);
  window.markAllNotifsAsRead = () => IoTNotification.markAllAsRead();
  window.clearAllNotifs = () => IoTNotification.clearAll();
  window.deleteNotif = (id) => IoTNotification.deleteItem(id);
  window.addCustomNotif = (title, desc, type, meta) => IoTNotification.addNotif({ title, desc, type, meta });
  window.togglePushAlert = () => IoTNotification.togglePush();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => IoTNotification.init());
  } else {
    IoTNotification.init();
  }
})(window);
