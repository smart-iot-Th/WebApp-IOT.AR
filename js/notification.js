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
  const LAST_ONLINE_KEY = 'smartpower_last_online_v1';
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
  try {
    const savedOnline = localStorage.getItem(LAST_ONLINE_KEY);
    if (savedOnline === 'true') lastOnlineState = true;
    else if (savedOnline === 'false') lastOnlineState = false;
  } catch (_) {}
  let lastServerConnNotifTs = 0;
  let lastServerConnEvent = null;
  let consecutiveClientOfflinePolls = 0;
  let clientOfflineFirstAt = 0;
  let lastClientConnAlertAt = 0;
  const CLIENT_CONN_COOLDOWN_MS = 10 * 60 * 1000;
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
    const port = window.location.port;
    if (
      ((host === 'localhost' || host === '127.0.0.1') && port === '3000') ||
      host.endsWith('.trycloudflare.com') ||
      host.endsWith('.onrender.com')
    ) {
      return window.location.origin;
    }
    return CLOUD_RENDER_HUB;
  }

  function isQuietHoursActive(isCritical = false) {
    try {
      const qh = window.FarmStorage && typeof window.FarmStorage.getQuietHours === 'function'
        ? window.FarmStorage.getQuietHours()
        : null;
      if (!qh || !qh.enabled) return false;
      if (isCritical && qh.allowCritical !== false) return false;

      const parseMin = (str, fallback) => {
        const parts = String(str || '').split(':');
        if (parts.length !== 2) return fallback;
        const h = Number(parts[0]);
        const m = Number(parts[1]);
        if (!Number.isFinite(h) || !Number.isFinite(m)) return fallback;
        return h * 60 + m;
      };
      const startMin = parseMin(qh.start, 23 * 60);
      const endMin = parseMin(qh.end, 7 * 60);
      const now = new Date();
      const curMin = now.getHours() * 60 + now.getMinutes();

      if (startMin === endMin) return false;
      if (startMin < endMin) {
        return curMin >= startMin && curMin < endMin;
      }
      return curMin >= startMin || curMin < endMin;
    } catch (_) {
      return false;
    }
  }

  function isCriticalAlert(title = '', meta = {}) {
    const metric = String((meta && meta.metric) || '').toLowerCase();
    if (['outage', 'power', 'current', 'voltage', 'overload', 'safety'].includes(metric)) return true;
    const t = String(title || '');
    return /ไฟดับ|เกินโหลด|overload|ตัดโหลด|แรงดันไฟสูง|กระแสไฟเกิน/i.test(t);
  }

  async function uiConfirm(opts) {
    if (window.AppUI && typeof window.AppUI.confirm === 'function') {
      return await window.AppUI.confirm(opts);
    }
    return true;
  }

  function uiToast(msg, type = 'info') {
    if (window.AppUI && typeof window.AppUI.toast === 'function') {
      window.AppUI.toast(msg, type);
    } else if (typeof window.showPowerToast === 'function') {
      window.showPowerToast(msg);
    }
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

  function isDismissed(id, rawId, time, deletedSet = null, clearedBeforeVal = null) {
    const deleted = deletedSet || loadDeletedIds();
    if (id && deleted.has(String(id))) return true;
    if (rawId && (deleted.has(String(rawId)) || deleted.has('hub_' + String(rawId)))) return true;
    const clearedBefore = clearedBeforeVal !== null ? clearedBeforeVal : getClearedBeforeTs();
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
        const critical = isCriticalAlert(title, meta);
        if (!isQuietHoursActive(critical)) {
          model.playAlertSound(type === 'warning' ? 'high' : 'normal');
        }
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

    async clearAll() {
      const ok = await uiConfirm({
        title: 'ล้างประวัติการแจ้งเตือน',
        message: 'คุณต้องการล้างประวัติการแจ้งเตือนทั้งหมดใช่หรือไม่?',
        confirmText: 'ล้างทั้งหมด',
        cancelText: 'ยกเลิก',
        danger: true
      });
      if (!ok) return;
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
      uiToast('🗑️ ล้างประวัติการแจ้งเตือนแล้ว', 'success');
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
          unreadTextEl.textContent = `ยังไม่ได้อ่าน ${unreadCount} รายการ`;
          unreadTextEl.classList.add('has-unread');
        } else {
          unreadTextEl.textContent = 'อ่านครบทุกรายการแล้ว';
          unreadTextEl.classList.remove('has-unread');
        }
      }
    },

    render(containerId = 'notifListContainer') {
      const container = document.getElementById(containerId);
      if (!container) return;

      if (!container.dataset.notifEventsBound) {
        container.dataset.notifEventsBound = '1';
        container.addEventListener('click', (e) => {
          const delBtn = e.target && e.target.closest('button[data-notif-del]');
          if (delBtn) {
            e.stopPropagation();
            const id = delBtn.dataset.notifDel;
            if (id) IoTNotification.deleteItem(id);
            return;
          }
          const row = e.target && e.target.closest('.notif-item-row[data-notif-id]');
          if (row && row.dataset.notifId) {
            IoTNotification.markAsRead(row.dataset.notifId);
          }
        });
      }

      const list = loadNotifs();
      const filtered = currentFilter === 'all'
        ? list
        : list.filter(item => item.type === currentFilter);

      if (filtered.length === 0) {
        const emptyTitle = currentFilter === 'warning'
          ? 'ไม่มีรายการเตือนไฟฟ้า'
          : currentFilter === 'system'
            ? 'ไม่มีบันทึกเหตุการณ์ระบบ'
            : currentFilter === 'message'
              ? 'ไม่มีข้อความแจ้งเตือน'
              : 'ยังไม่มีรายการแจ้งเตือน';
        container.innerHTML = `
          <div class="notif-empty-box">
            <div class="notif-empty-icon">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path>
                <path d="M13.73 21a2 2 0 0 1-3.46 0"></path>
              </svg>
            </div>
            <div class="notif-empty-title">${escapeHtml(emptyTitle)}</div>
            <div class="notif-empty-sub">เมื่อเกิดเหตุการณ์สำคัญหรือความผิดปกติ ระบบจะแสดงรายการที่นี่อัตโนมัติ</div>
          </div>
        `;
        return;
      }

      container.innerHTML = filtered.map(item => {
        const isUnread = !item.read;
        const iconHtml = getCategoryIcon(item.type, item.title);
        const timeFormatted = formatRelativeTime(item.time);

        let typeBadgeClass = 'warning';
        if (item.type === 'system') typeBadgeClass = 'system';
        else if (item.type === 'message') typeBadgeClass = 'message';

        const cleanTitle = String(item.title || '').replace(/^[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\uFE0F\s]+/u, '').trim() || item.title;
        const cleanDesc = window.NotifyModel && window.NotifyModel.parseTargetTag
          ? window.NotifyModel.parseTargetTag(item.desc || '').cleanBody
          : (item.desc || '');

        const safeIdAttr = escapeHtml(String(item.id));

        return `
          <div class="notif-item-row ${isUnread ? 'unread' : 'read'}" data-notif-id="${safeIdAttr}">
            <div class="notif-item-icon ${typeBadgeClass}">
              ${iconHtml}
            </div>
            <div class="notif-item-body">
              <div class="notif-item-top">
                <h3 class="notif-item-title">${escapeHtml(cleanTitle)}</h3>
                <div class="notif-item-meta">
                  ${isUnread ? '<span class="notif-item-dot" title="ยังไม่อ่าน"></span>' : ''}
                  <span class="notif-item-time">${escapeHtml(timeFormatted)}</span>
                </div>
              </div>
              <p class="notif-item-desc">${escapeHtml(cleanDesc)}</p>
            </div>
            <button class="notif-item-del" type="button" data-notif-del="${safeIdAttr}" aria-label="ลบรายการนี้" title="ลบรายการนี้">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
            </button>
          </div>
        `;
      }).join('');
    },

    noteServerConnectivityMessages(data) {
      if (!data || !Array.isArray(data.messages)) return;
      const now = Date.now();
      for (const m of data.messages) {
        if (!m) continue;
        const meta = m.data || m.meta || {};
        const isConn = meta.source === 'connectivity-watchdog' || meta.event === 'offline' || meta.event === 'online';
        if (!isConn) continue;
        const ts = m.createdAt ? new Date(m.createdAt).getTime() : (Number(m.time) || 0);
        if (ts >= (now - 90000)) {
          lastServerConnNotifTs = Math.max(lastServerConnNotifTs, ts);
          lastServerConnEvent = meta.event || (String(m.title || '').includes('ออฟไลน์') ? 'offline' : 'online');
        }
      }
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

      // When connected to an active Server Hub (Render / Local Hub), the 24/7 server watchdog handles
      // online/offline alerts authoritatively — suppress client-side duplicate alerts completely.
      const hasServerWatchdog = Boolean(window.__hasAuthoritativeServerWatchdog || data.github !== undefined);
      const isNonAuthoritative = Boolean(data.fromRawCdn || data.authoritativeOffline === false);

      if (hasServerWatchdog) {
        consecutiveClientOfflinePolls = 0;
        clientOfflineFirstAt = 0;
        lastOnlineState = isOnline;
        try { localStorage.setItem(LAST_ONLINE_KEY, String(isOnline)); } catch (_) {}
      } else if (!isNonAuthoritative) {
        // GitHub-only fallback mode: require 3 consecutive offline polls (>= 30s) + 10-min cooldown
        if (!isOnline) {
          consecutiveClientOfflinePolls++;
          if (clientOfflineFirstAt === 0) clientOfflineFirstAt = now;
          const sustainedOffline = consecutiveClientOfflinePolls >= 3 && (now - clientOfflineFirstAt) >= 30000;
          if (lastOnlineState === true && sustainedOffline) {
            const alreadySentByServer = (lastServerConnEvent === 'offline' && (now - lastServerConnNotifTs) < 90000);
            const cooldownOk = (now - lastClientConnAlertAt) >= CLIENT_CONN_COOLDOWN_MS;
            if (!alreadySentByServer && cooldownOk) {
              lastClientConnAlertAt = now;
              const connTitle = 'ระบบออฟไลน์';
              const connDesc = 'ขาดการเชื่อมต่อจากบอร์ด ESP32 เกินกำหนด';
              this.addNotif({
                title: connTitle,
                desc: connDesc,
                type: 'warning',
                meta: { event: 'offline' },
                sendToHub: false,
                playSound: true
              });
              try {
                getNotifyModel().showLocalNotification(connTitle, connDesc, { id: `conn_offline_${now}` }).catch(() => {});
              } catch (_) {}
            }
            lastOnlineState = false;
            try { localStorage.setItem(LAST_ONLINE_KEY, 'false'); } catch (_) {}
          } else if (lastOnlineState === null) {
            lastOnlineState = false;
            try { localStorage.setItem(LAST_ONLINE_KEY, 'false'); } catch (_) {}
          }
        } else {
          consecutiveClientOfflinePolls = 0;
          clientOfflineFirstAt = 0;
          if (lastOnlineState === false) {
            const alreadySentByServer = (lastServerConnEvent === 'online' && (now - lastServerConnNotifTs) < 90000);
            if (!alreadySentByServer) {
              lastClientConnAlertAt = now;
              const connTitle = 'ระบบออนไลน์แล้ว';
              const connDesc = 'บอร์ด ESP32 กลับมาเชื่อมต่อปกติ';
              this.addNotif({
                title: connTitle,
                desc: connDesc,
                type: 'system',
                meta: { event: 'online' },
                sendToHub: false,
                playSound: true
              });
              try {
                getNotifyModel().showLocalNotification(connTitle, connDesc, { id: `conn_online_${now}` }).catch(() => {});
              } catch (_) {}
            }
          }
          lastOnlineState = true;
          try { localStorage.setItem(LAST_ONLINE_KEY, 'true'); } catch (_) {}
        }
      }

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
              title: 'แจ้งเตือนไฟดับ',
              desc: `แรงดัน 0.0 V ต่อเนื่อง ${minsOut} นาที กรุณาตรวจสอบระบบไฟ`,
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
            title: 'ไฟฟ้ากลับมาปกติ',
            desc: `แรงดันกลับมาที่ ${v.toFixed(1)} V (${hz.toFixed(1)} Hz)`,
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
            title: 'แรงดันไฟสูงเกินเกณฑ์',
            desc: `แรงดัน ${v.toFixed(1)} V (เกณฑ์ ${targets.voltageMin}–${targets.voltageMax} V)`,
            type: 'warning',
            meta: { metric: 'voltage', val: v }
          });
          lastAlertTimes.voltage = now;
        } else if (v > 0 && v < targets.voltageMin) {
          this.addNotif({
            title: 'แรงดันไฟตก',
            desc: `แรงดัน ${v.toFixed(1)} V (เกณฑ์ ${targets.voltageMin}–${targets.voltageMax} V)`,
            type: 'warning',
            meta: { metric: 'voltage', val: v }
          });
          lastAlertTimes.voltage = now;
        }
      }

      if (now - lastAlertTimes.current > COOLDOWN_MS && a > targets.currentMax) {
        this.addNotif({
          title: 'กระแสไฟเกินพิกัด',
          desc: `กระแส ${a.toFixed(2)} A (สูงสุด ${targets.currentMax} A)`,
          type: 'warning',
          meta: { metric: 'current', val: a }
        });
        lastAlertTimes.current = now;
      }

      if (now - lastAlertTimes.power > COOLDOWN_MS && w > targets.powerMax) {
        this.addNotif({
          title: 'กำลังไฟเกินโหลด',
          desc: `กำลังไฟ ${w.toFixed(0)} W (สูงสุด ${targets.powerMax} W)`,
          type: 'warning',
          meta: { metric: 'power', val: w }
        });
        lastAlertTimes.power = now;
      }

      if (hz > 0 && now - lastAlertTimes.frequency > COOLDOWN_MS && (hz < targets.freqMin || hz > targets.freqMax)) {
        this.addNotif({
          title: 'ความถี่ไฟผิดปกติ',
          desc: `ความถี่ ${hz.toFixed(1)} Hz (เกณฑ์ ${targets.freqMin}–${targets.freqMax} Hz)`,
          type: 'warning',
          meta: { metric: 'frequency', val: hz }
        });
        lastAlertTimes.frequency = now;
      }

      if (w > 50 && pf > 0 && now - lastAlertTimes.pf > COOLDOWN_MS && pf < targets.pfMin) {
        this.addNotif({
          title: 'Power Factor ต่ำ',
          desc: `ค่า PF ${pf.toFixed(2)} (ขั้นต่ำ ${targets.pfMin})`,
          type: 'warning',
          meta: { metric: 'pf', val: pf }
        });
        lastAlertTimes.pf = now;
      }

      if (targets.energyMax > 0 && kwh >= targets.energyMax && now - lastAlertTimes.energy > COOLDOWN_MS) {
        this.addNotif({
          title: 'พลังงานสะสมถึงเป้า',
          desc: `ใช้ไปแล้ว ${kwh.toFixed(2)} kWh (~${(kwh * (targets.tariffRate || 4.2)).toFixed(2)} ฿)`,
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
          const ok = await uiConfirm({
            title: 'ปิดรับการแจ้งเตือน',
            message: 'เครื่องนี้เปิดรับแจ้งเตือนอยู่แล้ว ต้องการปิดรับการแจ้งเตือนตอนดับหน้าจอบนเครื่องนี้หรือไม่?',
            confirmText: 'ปิดรับแจ้งเตือน',
            cancelText: 'ยกเลิก',
            danger: true
          });
          if (ok) {
            await model.unsubscribe();
            uiToast('🔕 ปิดรับการแจ้งเตือนบนเครื่องนี้แล้ว', 'info');
          }
        } else {
          const result = await model.subscribe({ appId: '*' });
          const devName = (result && result.device && result.device.deviceName) || model._detectDeviceName();

          // ส่งสัญญาณ Web Push จริงผ่านเซิร์ฟเวอร์เพื่อยืนยันว่าแจ้งเตือนตอนดับหน้าจอพร้อมทำงานแล้ว
          await model.send({
            appId: DEFAULT_APP_ID,
            targetDeviceId: model.getDeviceId(),
            title: 'เปิดรับแจ้งเตือนแล้ว',
            body: `${devName} พร้อมรับแจ้งเตือน`,
            priority: 'high'
          });
          uiToast('🔔 เปิดรับการแจ้งเตือนบนเครื่องนี้แล้ว', 'success');
        }

        await this.updatePushCardUI();
      } catch (err) {
        uiToast('⚠️ ' + err.message, 'error');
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
          statusPill.className = 'notif-status-dot-inline online';
          statusText.textContent = 'เปิดรับการแจ้งเตือนบนเครื่องนี้แล้ว';
        } else {
          statusPill.className = 'notif-status-dot-inline offline';
          statusText.textContent = 'ยังไม่ได้เปิดรับแจ้งเตือนบนเครื่องนี้';
        }
      }

      if (toggleBtn) {
        if (subscribed) {
          toggleBtn.textContent = 'เปิดอยู่';
          toggleBtn.className = 'settings-push-pill active';
        } else {
          toggleBtn.textContent = 'เปิดรับ';
          toggleBtn.className = 'settings-push-pill';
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
              appName: 'Smart Power'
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
            meta: { appId: m.appId, appName: 'Smart Power' }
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
      const deletedSet = loadDeletedIds();
      const clearedBeforeTs = getClearedBeforeTs();
      let hasNew = false;

      const nowIngest = Date.now();
      for (const item of incoming) {
        // ตรวจจับแจ้งเตือน Online/Offline จาก Server Watchdog เพื่อป้องกัน Client แจ้งซ้ำภายใน 90 วินาที
        const isConnWatchdog = Boolean(
          item.meta && (
            item.meta.source === 'connectivity-watchdog' ||
            item.meta.event === 'offline' ||
            item.meta.event === 'online'
          )
        );
        if (isConnWatchdog && item.time >= (nowIngest - 90000)) {
          lastServerConnNotifTs = Math.max(lastServerConnNotifTs, Number(item.time) || nowIngest);
          lastServerConnEvent = item.meta.event || (String(item.title || '').includes('ออฟไลน์') ? 'offline' : 'online');
        }

        // กรองเฉพาะข้อความที่ส่งหาทุกเครื่อง หรือระบุตรงกับเครื่องนี้เท่านั้น
        if (item.targetDeviceId && item.targetDeviceId !== myDeviceId) {
          continue;
        }
        // ข้ามข้อความที่ผู้ใช้กดลบหรือล้างไปแล้ว ไม่ให้เด้งกลับมาอีก
        if (isDismissed(item.id, item.rawId, item.time, deletedSet, clearedBeforeTs)) {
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
          if ((subscribed || isConnWatchdog) && (initialServerSyncDone || isRecent) && !model._hasDelivered(item.rawId)) {
            model._markDelivered(item.rawId);
            const critical = isCriticalAlert(item.title, item.meta);
            if (!isQuietHoursActive(critical)) {
              model.playAlertSound((item.type === 'warning' || isConnWatchdog) ? 'high' : 'normal');
              if (subscribed) {
                await model.showLocalNotification(item.title, item.desc, { id: item.id });
              }
            }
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
      if (this._initialized) return;
      this._initialized = true;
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
            meta: { appId: m.appId, appName: 'Smart Power' },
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
              const critical = isCriticalAlert(p.title, p.data || {});
              if (!isQuietHoursActive(critical)) {
                model.playAlertSound(p.priority === 'high' ? 'high' : 'normal');
              }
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
