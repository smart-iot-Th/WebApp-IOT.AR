process.env.NODE_ENV = 'test';
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  APP_VERSION,
  server,
  isPzemReadingSane,
  sanitizeHistoryArray,
  compactHistoryMultiRes,
  getBangkokParts,
  evaluateSchedulesAt,
  isInQuietHours,
  calculatePeaBill,
  hashPin,
  verifyAdminPin
} = require('../server');
const { DB_FILE, readDb, writeDb, flushDbNow } = require('../src/storage');

describe('PZEM Sanity, Spike & Compaction Engine', () => {
  it('isPzemReadingSane rejects EMI spikes and accepts valid readings + explicit outage zeros', () => {
    assert.equal(isPzemReadingSane({ voltage: 238.5, current: 1.2, power: 270, energy: 4.5, frequency: 50, pf: 0.94 }), true);
    assert.equal(isPzemReadingSane({ voltage: 0, current: 0, power: 0, energy: 4.5, frequency: 0, pf: 0 }), true);
    assert.equal(isPzemReadingSane({ voltage: 238, current: 25, power: 5000, energy: 4.5, frequency: 50, pf: 0.95 }), false);
    assert.equal(isPzemReadingSane({ voltage: 238, current: 0.2, power: 400, energy: 4.5, frequency: 50, pf: 0.95 }), false);
    assert.equal(isPzemReadingSane({ voltage: 238, current: 1.5, power: 320, energy: 4.5, frequency: 50, pf: 0.01 }), false);
    assert.equal(isPzemReadingSane({ voltage: 42, current: 0.1, power: 4, energy: 4.5, frequency: 50, pf: 0.9 }), false);
  });

  it('sanitizeHistoryArray purges isolated W/A/kWh spikes and brief <=12m zero blips while keeping genuine >12m offline zeros', () => {
    const t0 = Date.UTC(2026, 11, 10, 10, 0, 0);
    const min = 60 * 1000;
    const raw = [
      { time: t0, voltage: 239, current: 0.18, power: 41, energy: 2.0, frequency: 50, pf: 0.95 },
      // Isolated 1-point W/A spike
      { time: t0 + 3 * min, voltage: 239, current: 2.6, power: 620, energy: 2.01, frequency: 50, pf: 0.95 },
      { time: t0 + 6 * min, voltage: 239, current: 0.18, power: 41, energy: 2.02, frequency: 50, pf: 0.95 },
      // Brief 6-minute fake zero blip (<= 12m between two >=60V points)
      { time: t0 + 9 * min, voltage: 0, current: 0, power: 0, energy: 2.02, frequency: 0, pf: 0 },
      { time: t0 + 12 * min, voltage: 239, current: 0.18, power: 41, energy: 2.03, frequency: 50, pf: 0.95 },
      // Isolated kWh jump
      { time: t0 + 15 * min, voltage: 239, current: 0.18, power: 41, energy: 12.5, frequency: 50, pf: 0.95 },
      { time: t0 + 18 * min, voltage: 239, current: 0.18, power: 41, energy: 2.04, frequency: 50, pf: 0.95 },
      // Genuine 30-minute offline zero (> 12m gap)
      { time: t0 + 35 * min, voltage: 0, current: 0, power: 0, energy: 2.04, frequency: 0, pf: 0 },
      { time: t0 + 55 * min, voltage: 239, current: 0.18, power: 41, energy: 2.05, frequency: 50, pf: 0.95 }
    ];

    const cleaned = sanitizeHistoryArray(raw);
    assert.equal(cleaned.length, 6);
    assert.equal(cleaned.some(p => p.power === 620), false);
    assert.equal(cleaned.some(p => p.energy === 12.5), false);
    assert.equal(cleaned.some(p => p.time === t0 + 9 * min), false);
    assert.equal(cleaned.some(p => p.time === t0 + 35 * min && p.voltage === 0), true);
  });

  it('compactHistoryMultiRes averages only non-zero voltage/freq/pf and drops >31d data', () => {
    const now = Date.UTC(2026, 11, 15, 12, 0, 0);
    const bucketBase = Math.floor((now - 60 * 60 * 1000) / (3 * 60 * 1000)) * (3 * 60 * 1000);
    const list = [
      // Too old (>31d)
      { time: now - 35 * 24 * 3600 * 1000, voltage: 235, current: 0.5, power: 110, energy: 0.1, frequency: 50, pf: 0.93 },
      // Mixed 230V and 0V in same 3m bucket: must average only >0V -> 230V (never 115V!)
      { time: bucketBase + 10000, voltage: 230, current: 0.5, power: 110, energy: 1.0, frequency: 50, pf: 0.95 },
      { time: bucketBase + 40000, voltage: 0, current: 0, power: 0, energy: 1.0, frequency: 0, pf: 0 }
    ];
    const compacted = compactHistoryMultiRes(list, now);
    assert.equal(compacted.length, 1);
    assert.equal(compacted[0].voltage, 230);
    assert.equal(compacted[0].frequency, 50);
    assert.equal(compacted[0].pf, 0.95);
    assert.equal(compacted[0].power, 110);
  });
});

describe('Bangkok Time, 24/7 Schedule Engine & Quiet Hours', () => {
  it('getBangkokParts converts UTC to Asia/Bangkok (UTC+7) accurately', () => {
    // 2026-12-14 (Mon) 18:30 BKK = 2026-12-14 11:30 UTC
    const ms = Date.UTC(2026, 11, 14, 11, 30, 0);
    const p = getBangkokParts(ms);
    assert.equal(p.dateKey, '2026-12-14');
    assert.equal(p.hhmm, '18:30');
    assert.equal(p.dayOfWeek, 1); // Monday
  });

  it('evaluateSchedulesAt handles normal, overnight, weekday filtering & per-minute dedup', () => {
    const schedules = [
      { id: 's1', relay: 'relay1', startTime: '08:00', endTime: '17:00', days: [1, 2, 3, 4, 5], active: true },
      { id: 's2', relay: 'relay2', startTime: '18:00', endTime: '06:00', days: [1], active: true }
    ];

    // Monday 08:00 BKK (01:00 UTC) -> s1 ON
    const mon0800 = Date.UTC(2026, 11, 14, 1, 0, 0);
    const acts1 = evaluateSchedulesAt(schedules, mon0800);
    assert.equal(acts1.length, 1);
    assert.equal(acts1[0].relay, 'relay1');
    assert.equal(acts1[0].targetState, true);

    // Mark fired -> same minute must NOT re-trigger
    schedules[0].lastOnKey = acts1[0].key;
    assert.equal(evaluateSchedulesAt(schedules, mon0800 + 20000).length, 0);

    // Sunday 08:00 BKK -> s1 does NOT include Sunday (0)
    const sun0800 = Date.UTC(2026, 11, 13, 1, 0, 0);
    assert.equal(evaluateSchedulesAt(schedules, sun0800).length, 0);

    // Tuesday 06:00 BKK (Monday 23:00 UTC) -> overnight s2 (started Mon 18:00) turns OFF!
    const tue0600 = Date.UTC(2026, 11, 14, 23, 0, 0);
    const acts2 = evaluateSchedulesAt(schedules, tue0600);
    assert.equal(acts2.length, 1);
    assert.equal(acts2[0].relay, 'relay2');
    assert.equal(acts2[0].targetState, false);
  });

  it('isInQuietHours handles normal and overnight ranges accurately', () => {
    const overnight = { enabled: true, start: '23:00', end: '07:00', allowCritical: true };
    // 23:30 BKK = 16:30 UTC
    assert.equal(isInQuietHours(overnight, Date.UTC(2026, 11, 14, 16, 30, 0)), true);
    // 02:15 BKK = 19:15 UTC
    assert.equal(isInQuietHours(overnight, Date.UTC(2026, 11, 14, 19, 15, 0)), true);
    // 10:00 BKK = 03:00 UTC
    assert.equal(isInQuietHours(overnight, Date.UTC(2026, 11, 14, 3, 0, 0)), false);

    const normal = { enabled: true, start: '13:00', end: '15:00' };
    assert.equal(isInQuietHours(normal, Date.UTC(2026, 11, 14, 7, 0, 0)), true);  // 14:00 BKK
    assert.equal(isInQuietHours(normal, Date.UTC(2026, 11, 14, 9, 0, 0)), false); // 16:00 BKK
    assert.equal(isInQuietHours({ enabled: false, start: '00:00', end: '23:59' }, Date.UTC(2026, 11, 14, 7, 0, 0)), false);
  });
});

describe('Smart Billing & Admin PIN Security', () => {
  it('calculatePeaBill computes Flat Rate, PEA Tiered Rate & baselineKwh offset', () => {
    const flat = calculatePeaBill(110, { mode: 'flat', tariffRate: 4.5, baselineKwh: 10 });
    assert.equal(flat.units, 100);
    assert.equal(flat.totalCost, 450);

    const pea = calculatePeaBill(200, { mode: 'pea', ftRate: 0.3972, baselineKwh: 0 });
    assert.equal(pea.units, 200);
    assert.ok(pea.baseCost > 690 && pea.baseCost < 710);
    assert.equal(pea.serviceFee, 24.62);
    assert.ok(pea.vat > 50);
    assert.ok(pea.totalCost > pea.baseCost);
  });

  it('hashPin & verifyAdminPin support default PIN and scrypt-hashed custom PINs', () => {
    assert.equal(verifyAdminPin('admin1234', {}), true);
    assert.equal(verifyAdminPin('wrongpin', {}), false);
    const customHash = hashPin('987654');
    assert.ok(customHash.startsWith('scrypt:'));
    assert.equal(verifyAdminPin('987654', { adminPinHash: customHash }), true);
    assert.equal(verifyAdminPin('admin1234', { adminPinHash: customHash }), false);
  });
});

describe('HTTP API Integration & Security Headers', () => {
  let baseUrl = '';
  let originalDbRaw = null;

  before(async () => {
    if (fs.existsSync(DB_FILE)) {
      originalDbRaw = fs.readFileSync(DB_FILE, 'utf8');
    }
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        baseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    if (originalDbRaw !== null) {
      const parsed = JSON.parse(originalDbRaw);
      writeDb(parsed);
      flushDbNow();
      fs.writeFileSync(DB_FILE, originalDbRaw, 'utf8');
    }
  });

  it('GET /api/health returns v8.0.0 metadata and all HTTP Security Headers', async () => {
    const res = await fetch(`${baseUrl}/api/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(res.headers.get('referrer-policy'), 'strict-origin-when-cross-origin');
    assert.equal(res.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');

    const body = await res.json();
    assert.equal(body.status, 'alive');
    assert.equal(body.version, APP_VERSION);
    assert.equal(typeof body.activeSchedules, 'number');
    assert.equal(typeof body.activeTimers, 'number');
    assert.equal(body.nodeVersion, process.version);
  });

  it('Static allowlist blocks /.env.local.json and /data/db.json with 403', async () => {
    const r1 = await fetch(`${baseUrl}/.env.local.json`);
    assert.equal(r1.status, 403);
    const r2 = await fetch(`${baseUrl}/data/db.json`);
    assert.equal(r2.status, 403);
  });

  it('CRUD lifecycle for /api/schedules, /api/timers, /api/billing & /api/admin/verify', async () => {
    // Create schedule
    const createRes = await fetch(`${baseUrl}/api/schedules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relay: 'relay1', startTime: '08:00', endTime: '17:00', days: [1, 2, 3, 4, 5], label: 'Test Office' })
    });
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    assert.equal(created.success, true);
    const schedId = created.schedule.id;

    // Patch schedule
    const patchRes = await fetch(`${baseUrl}/api/schedules/${encodeURIComponent(schedId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ active: false, label: 'Updated Office' })
    });
    assert.equal(patchRes.status, 200);
    const patched = await patchRes.json();
    assert.equal(patched.schedule.active, false);
    assert.equal(patched.schedule.label, 'Updated Office');

    // Delete schedule
    const delRes = await fetch(`${baseUrl}/api/schedules/${encodeURIComponent(schedId)}`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);

    // Timer set & cancel
    const tSet = await fetch(`${baseUrl}/api/timers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relay: 'relay2', targetState: false, durationSec: 900 })
    });
    assert.equal(tSet.status, 200);
    const tSetJson = await tSet.json();
    assert.equal(tSetJson.timer.relay, 'relay2');

    const tCancel = await fetch(`${baseUrl}/api/timers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ relay: 'relay2', cancel: true })
    });
    assert.equal(tCancel.status, 200);
    const tCancelJson = await tCancel.json();
    assert.equal(tCancelJson.timers.relay2, undefined);

    // Billing update
    const bRes = await fetch(`${baseUrl}/api/billing`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'pea', billingDay: 15 })
    });
    assert.equal(bRes.status, 200);
    const bJson = await bRes.json();
    assert.equal(bJson.billing.mode, 'pea');
    assert.equal(bJson.billing.billingDay, 15);

    // Admin PIN verify
    const vOk = await fetch(`${baseUrl}/api/admin/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: 'admin1234' })
    });
    assert.equal(vOk.status, 200);

    const vBad = await fetch(`${baseUrl}/api/admin/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin: 'definitely-wrong' })
    });
    assert.equal(vBad.status, 401);
  });

  it('GET /api/export/csv?range=7d returns valid CSV with headers', async () => {
    const res = await fetch(`${baseUrl}/api/export/csv?range=7d`);
    assert.equal(res.status, 200);
    assert.ok((res.headers.get('content-type') || '').includes('text/csv'));
    const text = await res.text();
    assert.ok(text.includes('Timestamp,Date,Time,Voltage(V),Current(A),Power(W),Energy(kWh),Frequency(Hz),PowerFactor(PF)'));
  });
});
