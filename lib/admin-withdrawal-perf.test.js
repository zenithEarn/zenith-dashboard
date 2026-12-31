import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';

const TEST_ADMIN_SECRET = 'test_admin_perf_secret_9876543210';
const TEST_BOT_TOKEN = '123456:TEST_ADMIN_WD_PERF_TOKEN';
const VALID_WALLET = '0x1111111111111111111111111111111111111111';
const VALID_TX = '0x' + 'a'.repeat(64);

function makeTrackedKV(initialEntries = {}) {
  const store = new Map(Object.entries(initialEntries).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const stats = { gets: 0, puts: 0, lists: 0, deletes: 0 };
  return {
    store,
    stats,
    resetStats() {
      stats.gets = 0;
      stats.puts = 0;
      stats.lists = 0;
      stats.deletes = 0;
    },
    async get(key) {
      stats.gets++;
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      stats.puts++;
      store.set(key, String(value));
    },
    async delete(key) {
      stats.deletes++;
      store.delete(key);
    },
    async list({ prefix = '', limit = 1000, cursor } = {}) {
      stats.lists++;
      const all = [...store.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) || 0 : 0;
      const page = all.slice(start, start + limit);
      const next = start + limit < all.length ? String(start + limit) : undefined;
      return {
        keys: page.map((name) => ({ name })),
        list_complete: !next,
        cursor: next
      };
    }
  };
}

function makeEnv(kv) {
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = {
    ZENIVORA_KV: kv,
    REFERRAL_GIFT_DO: doNs,
    ADMIN_SECRET: TEST_ADMIN_SECRET,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN
  };
  doNs.bindEnv(env);
  return env;
}

function adminHeaders() {
  return {
    'X-Admin-Secret': TEST_ADMIN_SECRET,
    'Content-Type': 'application/json'
  };
}

function userHeaders(userId) {
  const params = new URLSearchParams();
  params.set('auth_date', String(Math.floor(Date.now() / 1000)));
  params.set('user', JSON.stringify({ id: Number(userId), username: `u_${userId}` }));
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(TEST_BOT_TOKEN).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return { 'X-Telegram-Init-Data': params.toString() };
}

function makeUser(userId, extra = {}) {
  const now = Date.now();
  return {
    userId: String(userId),
    username: `u_${userId}`,
    firstName: `User`,
    status: 'active',
    balance: 10.0,
    lockedBalance: 5.0,
    reservedBalance: 0.0,
    totalEarned: 15.0,
    miningEarnings: 2.0,
    referralEarnings: 1.0,
    createdAt: now - 100000,
    deposits: [],
    withdrawals: [],
    referralData: { referredBy: null, referrals: [] },
    ...extra
  };
}

test('Admin Dashboard 1,500+ users: cold & warm stay strictly under 1,000 subrequests, snapshot matches exact aggregates, no-store headers set', async () => {
  const now = Date.now();
  const entries = {};
  const ids = [];
  let expectedSuspended = 0;
  let expectedMain = 0;
  let expectedLocked = 0;
  let expectedMining = 0;
  let expectedRef = 0;

  for (let i = 0; i < 1500; i++) {
    const uid = String(3000000 + i);
    const isSusp = i % 10 === 0;
    const main = 1 + (i % 5);
    const locked = i % 3 === 0 ? 3 : 0;
    const mining = 0.5;
    const refEarn = 0.25;
    if (isSusp) expectedSuspended++;
    expectedMain += main;
    expectedLocked += locked;
    expectedMining += mining;
    expectedRef += refEarn;
    ids.push(uid);
    entries[`zenivora:user:${uid}`] = makeUser(uid, {
      status: isSusp ? 'suspended' : 'active',
      balance: main,
      lockedBalance: locked,
      miningEarnings: mining,
      referralEarnings: refEarn,
      createdAt: now - (1500 - i) * 1000
    });
  }
  entries['zenivora:users:index'] = ids;

  // Add 300 withdrawals and 100 deposits
  const wds = [];
  for (let i = 0; i < 300; i++) {
    const status = i < 50 ? 'Pending' : (i < 100 ? 'Approved' : (i < 250 ? 'Paid' : 'Rejected'));
    const wd = {
      id: `WD-PERF-${i}`,
      referenceId: `WD-PERF-${i}`,
      userId: ids[i],
      amount: 1.0,
      fee: 0,
      netAmount: 1.0,
      wallet: VALID_WALLET,
      status,
      createdAt: now - i * 1000,
      updatedAt: now - i * 1000
    };
    wds.push(wd);
    entries[`zenivora:withdrawal:${wd.id}`] = wd;
  }
  entries['zenivora:withdrawals:index'] = wds;

  const kv = makeTrackedKV(entries);
  const env = makeEnv(kv);

  // Cold dashboard call must stay strictly under 1,000 subrequests (bounded recent slice + index count)
  kv.resetStats();
  const coldBg = [];
  const coldRes = await worker.fetch(
    new Request('https://test.local/api/admin/dashboard', { headers: adminHeaders() }),
    env,
    { waitUntil(p) { coldBg.push(p); } }
  );
  await Promise.all(coldBg);
  assert.equal(coldRes.status, 200);
  assert.ok((coldRes.headers.get('Cache-Control') || '').includes('no-store'));
  const coldOps = kv.stats.gets + kv.stats.lists + kv.stats.puts;
  assert.ok(coldOps < 500, `Cold 1,500-user admin dashboard must stay under 500 KV ops, got ${coldOps}`);
  const coldData = await coldRes.json();
  assert.equal(coldData.ok, true);
  assert.equal(coldData.stats.totalUsers, 1500);
  assert.equal(coldData.stats.pendingWithdrawalsCount, 100);
  assert.equal(coldData.stats.completedWithdrawalsCount, 150);

  // Build admin stats snapshot cleanly via scheduled chunks (<= 300 users/chunk)
  let ticks = 0;
  while (!kv.store.has('zenivora:admin:dashboard:stats:v1') && ticks < 10) {
    const bg = [];
    await worker.scheduled({ cron: '*/5 * * * *' }, env, { waitUntil(p) { bg.push(p); } });
    await Promise.all(bg);
    ticks++;
  }
  assert.equal(kv.store.has('zenivora:admin:dashboard:stats:v1'), true, 'Admin stats snapshot must complete');

  // Fresh isolate warm dashboard read
  const kvFresh = makeTrackedKV(Object.fromEntries(kv.store.entries()));
  const envFresh = makeEnv(kvFresh);
  kvFresh.resetStats();
  const warmRes = await worker.fetch(
    new Request('https://test.local/api/admin/dashboard', { headers: adminHeaders() }),
    envFresh,
    { waitUntil() {} }
  );
  assert.equal(warmRes.status, 200);
  const warmOps = kvFresh.stats.gets + kvFresh.stats.lists;
  assert.ok(warmOps <= 12, `Fresh-isolate warm admin dashboard should use <=12 KV ops, got ${warmOps}`);
  const warmData = await warmRes.json();
  assert.equal(warmData.statsPartial, false);
  assert.equal(warmData.stats.totalUsers, 1500);
  assert.equal(warmData.stats.suspendedUsers, expectedSuspended);
  assert.equal(warmData.stats.activeUsers, 1500 - expectedSuspended);
  assert.equal(warmData.stats.totalMainBalance, expectedMain);
  assert.equal(warmData.stats.totalLockedBalance, expectedLocked);
  assert.equal(warmData.stats.totalMiningEarnings, expectedMining);
  assert.equal(warmData.stats.totalReferralEarnings, expectedRef);

  // Admin withdrawals pagination + no-store
  kvFresh.resetStats();
  const wdRes = await worker.fetch(
    new Request('https://test.local/api/admin/withdrawals?page=1&limit=25', { headers: adminHeaders() }),
    envFresh,
    { waitUntil() {} }
  );
  assert.equal(wdRes.status, 200);
  assert.ok((wdRes.headers.get('Cache-Control') || '').includes('no-store'));
  const wdData = await wdRes.json();
  assert.equal(wdData.withdrawals.length, 25);
  assert.equal(wdData.statusCounts.total, 300);
  assert.equal(wdData.statusCounts.pending, 50);
  assert.equal(wdData.statusCounts.approved, 50);
  assert.equal(wdData.statusCounts.paid, 150);
  assert.equal(wdData.statusCounts.rejected, 50);

  // Admin users fast-path pagination on cold fresh isolate (20 users + index + cfg = ~22 gets, NOT 1,500)
  kvFresh.resetStats();
  const usersRes = await worker.fetch(
    new Request('https://test.local/api/admin/users?page=1&limit=20', { headers: adminHeaders() }),
    envFresh,
    { waitUntil() {} }
  );
  assert.equal(usersRes.status, 200);
  assert.ok((usersRes.headers.get('Cache-Control') || '').includes('no-store'));
  assert.ok(kvFresh.stats.gets < 40, `Cold admin users page 1 must read only page slice, got ${kvFresh.stats.gets} gets`);
});

test('Withdrawal Pending -> Paid: immediate authoritative persistence, async notification, user-side instant Paid read, lost-response idempotency, and 10x concurrent safety', async () => {
  const wdId = 'WD-PAID-FAST-1';
  const userId = '500001';
  const now = Date.now();
  const wdRecord = {
    id: wdId,
    referenceId: wdId,
    userId,
    amount: 2.50,
    fee: 0,
    netAmount: 2.50,
    wallet: VALID_WALLET,
    status: 'Pending',
    createdAt: now - 5000,
    updatedAt: now - 5000
  };
  const kv = makeTrackedKV({
    'zenivora:config:app': {
      newYearCampaign: {
        enabled: true,
        campaignId: 'ny_2027_deposit_bonus',
        activatedAt: now - 3600000,
        endsAt: now + 71 * 3600000
      }
    },
    'zenivora:users:index': [userId],
    [`zenivora:user:${userId}`]: makeUser(userId, {
      balance: 7.50,
      reservedBalance: 2.50,
      deposits: [{ id: 'DEP-PAID-FAST-1', userId, amount: 15.00, verifiedAmount: 15.00, status: 'Locked (120h)', credited: true, approvedAt: now - 10000, createdAt: now - 10000 }],
      withdrawals: [wdRecord]
    }),
    [`zenivora:withdrawal:${wdId}`]: wdRecord,
    'zenivora:withdrawals:index': [wdRecord]
  });
  const env = makeEnv(kv);

  // 1) Fire 10 concurrent Mark Paid calls (with one passing txHash)
  const bgTasks = [];
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, idx) =>
      worker.fetch(
        new Request('https://test.local/api/admin/withdrawals/status', {
          method: 'POST',
          headers: adminHeaders(),
          body: JSON.stringify({
            withdrawalId: wdId,
            status: 'Paid',
            txHash: idx === 0 ? VALID_TX : undefined
          })
        }),
        env,
        { waitUntil(p) { bgTasks.push(p); } }
      )
    )
  );
  const bodies = await Promise.all(results.map((r) => r.json()));
  for (const r of results) {
    assert.equal(r.status, 200, 'Same-status concurrent replay must return 200 idempotently');
    assert.ok((r.headers.get('Cache-Control') || '').includes('no-store'));
  }
  const primaryPaid = bodies.filter((b) => !b.idempotent);
  assert.equal(primaryPaid.length, 1, 'Exactly ONE request must perform the Paid state transition');
  assert.ok(bodies.every((b) => b.ok && b.withdrawal.status === 'Paid'));

  // 2) Confirm authoritative persistence & exact single reservedBalance deduction
  const userAfter = JSON.parse(kv.store.get(`zenivora:user:${userId}`));
  assert.equal(userAfter.reservedBalance, 0, 'reservedBalance must be deducted EXACTLY once');
  assert.equal(userAfter.balance, 7.50);
  const userWd = userAfter.withdrawals.find((w) => w.id === wdId);
  assert.equal(userWd.status, 'Paid');
  assert.ok(userWd.paidAt > 0);
  assert.equal(userWd.txHash, VALID_TX);

  const globalWds = JSON.parse(kv.store.get('zenivora:withdrawals:index'));
  assert.equal(globalWds[0].status, 'Paid');

  // 3) Audit log contains EXACTLY 1 WITHDRAWAL_PAID entry (no duplicate audit records)
  const auditRes = await worker.fetch(
    new Request('https://test.local/api/admin/audit-logs?action=WITHDRAWAL_PAID', { headers: adminHeaders() }),
    env,
    { waitUntil() {} }
  );
  const auditData = await auditRes.json();
  assert.equal(auditData.logs.length, 1, 'Concurrent Paid retries must create exactly 1 WITHDRAWAL_PAID audit log');

  // 4) Immediate user-side GET /api/withdrawals reflects Paid with no-store
  const userRes = await worker.fetch(
    new Request(`https://test.local/api/withdrawals?userId=${userId}`, { headers: userHeaders(userId) }),
    env,
    { waitUntil() {} }
  );
  assert.equal(userRes.status, 200);
  assert.ok((userRes.headers.get('Cache-Control') || '').includes('no-store'));
  const userData = await userRes.json();
  assert.equal(userData.withdrawals[0].status, 'Paid');
  assert.equal(userData.reservedBalance, 0);

  // 5) Cross-terminal transition Paid -> Rejected remains strictly blocked
  const badRes = await worker.fetch(
    new Request('https://test.local/api/admin/withdrawals/status', {
      method: 'POST',
      headers: adminHeaders(),
      body: JSON.stringify({ withdrawalId: wdId, status: 'Rejected', reason: 'should fail' })
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(badRes.status, 400);
  assert.equal((await badRes.json()).error, 'INVALID_STATUS_TRANSITION');
});

test('GET /api/withdrawals direct referral check uses single batched KV read per referral (no double-reads)', async () => {
  const parentId = '600001';
  const now = Date.now();
  const entries = {};
  const refs = [];
  for (let i = 0; i < 40; i++) {
    const cid = String(610000 + i);
    refs.push({ userId: cid, verified: true, status: 'verified' });
    entries[`zenivora:user:${cid}`] = makeUser(cid, {
      deposits: [],
      referralData: {
        referredBy: parentId,
        verified: true,
        verifiedAt: now,
        status: 'verified',
        mandatoryTasks: {
          channel: { joined: true, verified: true, telegramStatus: 'member' },
          group: { joined: true, verified: true, telegramStatus: 'member' }
        }
      }
    });
  }
  entries[`zenivora:user:${parentId}`] = makeUser(parentId, {
    deposits: [],
    referralData: { referredBy: null, referrals: refs }
  });
  const kv = makeTrackedKV(entries);
  const env = makeEnv(kv);

  kv.resetStats();
  const res = await worker.fetch(
    new Request(`https://test.local/api/withdrawals?userId=${parentId}`, { headers: userHeaders(parentId) }),
    env,
    { waitUntil() {} }
  );
  assert.equal(res.status, 200);
  assert.ok(kv.stats.gets < 55, `40 direct referrals must take <55 KV gets (single read per child), got ${kv.stats.gets}`);
});

test('Frontend withdrawal monotonic merge, force refresh, admin in-place confirmed update, and scoped cache invalidation', async () => {
  const html = fs.readFileSync('index.html', 'utf8');

  // Extract withdrawal sync helpers
  const wdStart = html.indexOf('let _withdrawalFetchInFlight = null;');
  const wdEnd = html.indexOf('async function openWithdrawModal()');
  assert.ok(wdStart > 0 && wdEnd > wdStart);
  const wdSnippet = html.slice(wdStart, wdEnd);

  const toasts = [];
  const wdSandbox = {
    API_BASE: 'https://test.local',
    withdrawalClientState: { withdrawals: [], balance: 0, lockedBalance: 0, reservedBalance: 0 },
    console, setTimeout, clearTimeout, setInterval, clearInterval, AbortController, Date, Map, Set,
    document: { visibilityState: 'visible', getElementById: () => null, addEventListener: () => {} },
    window: { addEventListener: () => {} },
    localStorage: { getItem: () => null, setItem: () => {} },
    getActiveTelegramUserId: () => '500001',
    getTelegramInitData: () => 'init=1',
    updateDisplayedBalance: () => {},
    updateDisplayedLockedBalance: () => {},
    renderWithdrawSummaryUI: () => {},
    renderWithdrawLists: () => {},
    showZenivoraToast: (msg, type) => toasts.push({ msg, type }),
    fetch: async () => ({ ok: true, status: 200, async json() { return { ok: true, balance: 5, lockedBalance: 0, withdrawals: [] }; } })
  };
  vm.createContext(wdSandbox);
  vm.runInContext(wdSnippet, wdSandbox);

  // 1) Monotonic terminal status protection: Pending/Approved NEVER overwrites Paid or Rejected
  const paidRec = { id: 'WD-1', status: 'Paid', txHash: VALID_TX, paidAt: 2000, updatedAt: 2000 };
  const stalePending = { id: 'WD-1', status: 'Pending', updatedAt: 1000 };
  const m1 = wdSandbox.mergeAuthoritativeWithdrawals([paidRec], [stalePending]);
  assert.equal(m1.merged[0].status, 'Paid', 'Stale Pending must NEVER overwrite Paid');
  assert.equal(m1.merged[0].txHash, VALID_TX);

  const m2 = wdSandbox.mergeAuthoritativeWithdrawals([stalePending], [paidRec]);
  assert.equal(m2.merged[0].status, 'Paid');
  assert.deepEqual(Array.from(m2.newlyPaidIds), ['WD-1']);

  // 2) Out-of-order response guard with force refresh
  let resolveOld;
  let fetchCount = 0;
  wdSandbox.fetch = async (url) => {
    fetchCount++;
    if (fetchCount === 1) {
      await new Promise((r) => { resolveOld = r; });
      return { ok: true, status: 200, async json() { return { ok: true, balance: 5, withdrawals: [{ id: 'WD-2', status: 'Pending', updatedAt: 100 }] }; } };
    }
    return { ok: true, status: 200, async json() { return { ok: true, balance: 5, withdrawals: [{ id: 'WD-2', status: 'Paid', updatedAt: 200 }] }; } };
  };
  const pOld = wdSandbox.loadWithdrawalData({ silent: true });
  await wdSandbox.loadWithdrawalData({ force: true });
  assert.equal(wdSandbox.withdrawalClientState.withdrawals[0].status, 'Paid');
  resolveOld();
  await pOld;
  assert.equal(wdSandbox.withdrawalClientState.withdrawals[0].status, 'Paid', 'Slow stale poll must NOT overwrite newer Paid state');

  // 3) Admin in-place confirmed update & scoped cache invalidation
  const adminStart = html.indexOf('const _adminApiCache = new Map();');
  const adminEnd = html.indexOf('function renderAdminNav()');
  const wdAdminStart = html.indexOf('function applyConfirmedAdminWithdrawalUpdate(');
  const wdAdminEnd = html.indexOf('async function loadAdminWithdrawals(');
  assert.ok(adminStart > 0 && adminEnd > adminStart && wdAdminStart > 0 && wdAdminEnd > wdAdminStart);

  const adminSandbox = {
    API_BASE: 'https://test.local',
    adminSessionSecret: 'sec',
    activeAdminTab: 'withdrawals',
    adminUiState: {
      dashboard: { stats: { pendingWithdrawalsCount: 2, pendingWithdrawalsAmount: 10, completedWithdrawalsCount: 1, completedWithdrawalsAmount: 5 } },
      withdrawals: [{ id: 'WD-9', userId: '999', amount: 5, status: 'Pending' }],
      withdrawalCounts: { pending: 2, approved: 0, paid: 1, rejected: 0 }
    },
    console, setTimeout, clearTimeout, AbortController, Date, Map, Set,
    getTelegramInitData: () => '',
    getAdminAuthHeaders: (isJson) => (isJson ? { 'X-Admin-Secret': 'sec', 'Content-Type': 'application/json' } : { 'X-Admin-Secret': 'sec' }),
    lockAdminPanel: () => {},
    renderAdminNav: () => {},
    renderAdminWithdrawalsView: () => {},
    fetch: async (url, opts) => ({
      ok: true, status: 200,
      async json() { return { ok: true, url, method: opts.method }; }
    })
  };
  vm.createContext(adminSandbox);
  vm.runInContext(html.slice(adminStart, adminEnd) + '\n' + html.slice(wdAdminStart, wdAdminEnd), adminSandbox);
  const cacheMap = vm.runInContext('_adminApiCache', adminSandbox);

  // Cache unrelated tab (settings) and dashboard
  await adminSandbox.adminApiFetch('/api/admin/settings', { cacheTtlMs: 30000 });
  await adminSandbox.adminApiFetch('/api/admin/dashboard', { cacheTtlMs: 30000 });
  await adminSandbox.adminApiFetch('/api/admin/withdrawals/status', {
    method: 'POST',
    body: { withdrawalId: 'WD-9', status: 'Paid' },
    invalidatePrefixes: ['/api/admin/dashboard', '/api/admin/withdrawals']
  });
  assert.equal(cacheMap.has('/api/admin/dashboard'), false, 'Dashboard cache must be invalidated');
  assert.equal(cacheMap.has('/api/admin/settings'), true, 'Unrelated settings cache must be preserved');

  // Apply confirmed update
  adminSandbox.applyConfirmedAdminWithdrawalUpdate('WD-9', {
    ok: true,
    idempotent: false,
    previousStatus: 'Pending',
    withdrawal: { id: 'WD-9', userId: '999', amount: 5, status: 'Paid', txHash: VALID_TX }
  });
  assert.equal(adminSandbox.adminUiState.withdrawals[0].status, 'Paid');
  assert.equal(adminSandbox.adminUiState.withdrawalCounts.pending, 1);
  assert.equal(adminSandbox.adminUiState.withdrawalCounts.paid, 2);
  assert.equal(adminSandbox.adminUiState.dashboard.stats.pendingWithdrawalsCount, 1);
  assert.equal(adminSandbox.adminUiState.dashboard.stats.completedWithdrawalsCount, 2);

  // Replaying idempotent Paid MUST NOT double-count stats
  adminSandbox.applyConfirmedAdminWithdrawalUpdate('WD-9', {
    ok: true,
    idempotent: true,
    previousStatus: 'Paid',
    withdrawal: { id: 'WD-9', userId: '999', amount: 5, status: 'Paid', txHash: VALID_TX }
  });
  assert.equal(adminSandbox.adminUiState.withdrawalCounts.pending, 1);
  assert.equal(adminSandbox.adminUiState.withdrawalCounts.paid, 2);
});
