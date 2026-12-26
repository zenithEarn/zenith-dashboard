import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  buildReferralGraph,
  buildReferralDashboardPayload,
  buildReferralMembersPagePayload
} from './referrals.js';

const TEST_BOT_TOKEN = '123456:TEST_FRIENDS_LOAD_BOT_TOKEN_XYZ';

function signTelegramInitData(user, botToken = TEST_BOT_TOKEN, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams();
  params.set('auth_date', String(authDate));
  params.set('user', JSON.stringify(user));
  const dataCheckString = [...params.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

function makeVerifiedChild(userId, parentId, extra = {}) {
  const now = Date.now();
  return {
    userId: String(userId),
    username: `user_${userId}`,
    firstName: `User`,
    lastName: String(userId),
    status: 'active',
    createdAt: now - 100000,
    security: { telegramIsBot: false, blockedByRisk: false, ...(extra.security || {}) },
    referralData: {
      referredBy: String(parentId),
      referredAt: now - 90000,
      verified: true,
      verifiedAt: now - 80000,
      status: 'verified',
      mandatoryTasks: {
        channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'member', checkedAt: now - 80000 },
        group: { joined: true, verified: true, status: 'verified', telegramStatus: 'member', checkedAt: now - 80000 }
      },
      referrals: [],
      ...(extra.referralData || {})
    }
  };
}

function makeTrackedKV(initialEntries = {}) {
  const store = new Map(Object.entries(initialEntries));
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

function build1500UserKV() {
  const now = Date.now();
  const rootId = '1000001';
  const users = [];
  const entries = {};

  // Build rich L1..L5 + L6 graph + pending + legacy_unconfirmed + bot + fake + duplicate edge
  const l1Verified = makeVerifiedChild('2000001', rootId);
  const l1Legacy = {
    userId: '2000002',
    username: 'legacy_u',
    firstName: 'Legacy',
    status: 'active',
    createdAt: now - 500000,
    referralData: {
      referredBy: rootId,
      referredAt: now - 490000,
      verified: true,
      verifiedAt: now - 480000,
      status: 'verified',
      referrals: [] // missing mandatoryTasks -> legacy_unconfirmed
    }
  };
  const l1Pending = {
    userId: '2000003',
    username: 'pend_u',
    firstName: 'Pending',
    status: 'active',
    createdAt: now - 400000,
    referralData: {
      referredBy: rootId,
      referredAt: now - 390000,
      verified: false,
      status: 'pending',
      referrals: []
    }
  };
  const l1Bot = makeVerifiedChild('2000004', rootId, { security: { telegramIsBot: true } });

  const l2 = makeVerifiedChild('3000001', '2000001');
  const l2UnderLegacy = makeVerifiedChild('3000002', '2000002');
  const l2UnderPending = makeVerifiedChild('3000003', '2000003');
  const l3 = makeVerifiedChild('4000001', '3000001');
  const l4 = makeVerifiedChild('5000001', '4000001');
  const l5 = makeVerifiedChild('6000001', '5000001');
  const l6 = makeVerifiedChild('7000001', '6000001'); // MUST be excluded from L1..L5

  // Wire forward edges
  l1Verified.referralData.referrals = [{ userId: l2.userId, verified: true, status: 'verified' }];
  l1Legacy.referralData.referrals = [{ userId: l2UnderLegacy.userId, verified: true, status: 'verified' }];
  l1Pending.referralData.referrals = [{ userId: l2UnderPending.userId, verified: true, status: 'verified' }];
  l2.referralData.referrals = [{ userId: l3.userId, verified: true, status: 'verified' }];
  l3.referralData.referrals = [{ userId: l4.userId, verified: true, status: 'verified' }];
  l4.referralData.referrals = [{ userId: l5.userId, verified: true, status: 'verified' }];
  l5.referralData.referrals = [{ userId: l6.userId, verified: true, status: 'verified' }];

  // Add 15 more L1 verified children to root to test pagination
  const extraL1 = Array.from({ length: 15 }, (_, i) => makeVerifiedChild(String(2000010 + i), rootId));

  const rootUser = {
    userId: rootId,
    username: 'root_user',
    firstName: 'Root',
    status: 'active',
    balance: 10,
    referralEarnings: 1.5,
    rewardHistory: [
      { id: 'c1', type: 'referral_commission', level: 1, rate: 10, amount: 1.0, createdAt: now - 10000 },
      { id: 'c2', type: 'referral_commission', level: 2, rate: 5, amount: 0.5, createdAt: now - 9000 }
    ],
    referralData: {
      referredBy: null,
      referrals: [
        { userId: l1Verified.userId, verified: true, status: 'verified' },
        { userId: l1Verified.userId, verified: true, status: 'verified' }, // duplicate
        { userId: l1Legacy.userId, verified: true, status: 'verified' },
        { userId: l1Pending.userId, verified: false, status: 'pending' },
        { userId: l1Bot.userId, verified: true, status: 'verified' },
        ...extraL1.map((c) => ({ userId: c.userId, verified: true, status: 'verified' }))
      ]
    }
  };

  // Add unrelated filler users to exceed 1,500 total users
  const coreUsers = [rootUser, l1Verified, l1Legacy, l1Pending, l1Bot, l2, l2UnderLegacy, l2UnderPending, l3, l4, l5, l6, ...extraL1];
  users.push(...coreUsers);
  for (let i = 0; i < 1500; i++) {
    users.push(makeVerifiedChild(String(8000000 + i), i % 2 === 0 ? '9999999' : String(8000000 + Math.max(0, i - 1))));
  }

  for (const u of users) {
    entries[`zenivora:user:${u.userId}`] = JSON.stringify(u);
  }
  entries['zenivora:users:index'] = JSON.stringify(users.map((u) => u.userId));
  entries['zenivora:config:app'] = JSON.stringify({
    depositMiningRate: 33.33,
    referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 }
  });

  return { kv: makeTrackedKV(entries), rootId, users };
}

function makeEnv(kv) {
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = {
    ZENIVORA_KV: kv,
    REFERRAL_GIFT_DO: doNs,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN
  };
  doNs.bindEnv(env);
  return env;
}

function makeAuthHeaders(userId) {
  return {
    'X-Telegram-Init-Data': signTelegramInitData({ id: Number(userId), username: `u_${userId}` })
  };
}

test('Backend 1,500+ users: cold Friends dashboard & members stay strictly under 1,000 subrequests, include initialMembers, and warm snapshot matches full graph parity', async () => {
  const { kv, rootId, users } = build1500UserKV();
  const env = makeEnv(kv);
  const headers = makeAuthHeaders(rootId);

  // Cold request (no snapshot yet) -> bounded subtree BFS, NEVER scans all 1,500+ users
  kv.resetStats();
  const coldDashRes = await worker.fetch(
    new Request(`https://test.local/api/referrals/dashboard?userId=${rootId}`, { headers }),
    env,
    { waitUntil() {} }
  );
  assert.equal(coldDashRes.status, 200);
  const coldSubrequests = kv.stats.gets + kv.stats.lists + kv.stats.puts;
  assert.ok(coldSubrequests < 1000, `Cold dashboard must stay strictly under 1000 subrequests, got ${coldSubrequests}`);
  const coldDash = await coldDashRes.json();
  assert.equal(coldDash.ok, true);
  assert.deepEqual(coldDash.referralRates, { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 });
  assert.ok(coldDash.initialMembers && coldDash.initialMembers.ok === true, 'Dashboard must embed initialMembers for L1');
  assert.equal(coldDash.initialMembers.level, 1);
  assert.equal(coldDash.initialMembers.page, 1);
  assert.equal(coldDash.initialMembers.members.length, 10);
  assert.equal(coldDash.initialMembers.hasMore, true);

  // Cold members L2..L5 also stay strictly under 1,000 subrequests
  for (const level of [1, 2, 3, 4, 5]) {
    kv.resetStats();
    const res = await worker.fetch(
      new Request(`https://test.local/api/referrals/members?userId=${rootId}&level=${level}&page=1&limit=10&includePending=1`, { headers }),
      env,
      { waitUntil() {} }
    );
    assert.equal(res.status, 200);
    assert.ok(kv.stats.gets + kv.stats.lists < 1000, `Cold members L${level} exceeded subrequest limit`);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.level, level);
    assert.ok(body.members.length >= 1, `Level ${level} should contain at least 1 member`);
  }

  // Build compact snapshot via scheduled cron chunking (<=350 users per chunk)
  // Note: worker.scheduled() also runs pre-existing processScheduledUserNotifications (full scan).
  let complete = false;
  let ticks = 0;
  while (!complete && ticks < 10) {
    kv.resetStats();
    const bg = [];
    await worker.scheduled({ cron: '*/5 * * * *' }, env, { waitUntil(p) { bg.push(p); } });
    await Promise.all(bg);
    complete = kv.store.has('zenivora:referrals:graph:v1');
    ticks++;
  }
  assert.equal(complete, true, 'Chunked snapshot build must complete within a few cron ticks');
  assert.ok(ticks <= 6, `1,527-user snapshot at 350 users/chunk should finish in <=6 ticks, took ${ticks}`);

  // Warm dashboard & members use 1 KV read (or 0 in memory)
  kv.resetStats();
  const warmDashRes = await worker.fetch(
    new Request(`https://test.local/api/referrals/dashboard?userId=${rootId}`, { headers }),
    env,
    { waitUntil() {} }
  );
  assert.equal(warmDashRes.status, 200);
  const warmDashSubrequests = kv.stats.gets + kv.stats.lists;
  assert.ok(warmDashSubrequests <= 15, `Warm dashboard should hit compact snapshot (<=15 KV ops), got ${warmDashSubrequests}`);
  const warmDash = await warmDashRes.json();

  // Compare parity directly against full unprojected graph
  const fullGraph = buildReferralGraph(users);
  const rootUser = users.find((u) => u.userId === rootId);
  const expectedDash = buildReferralDashboardPayload(rootUser, users, {
    referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 }
  }, { graph: fullGraph });

  assert.equal(warmDash.summary.lifetimeTotalReferrals, expectedDash.summary.lifetimeTotalReferrals);
  assert.equal(warmDash.summary.totalVerifiedReferrals, expectedDash.summary.totalVerifiedReferrals);
  assert.equal(warmDash.summary.totalNeedsVerifyReferrals, expectedDash.summary.totalNeedsVerifyReferrals);
  assert.equal(warmDash.summary.totalStrictlyPendingReferrals, expectedDash.summary.totalStrictlyPendingReferrals);
  for (let lvl = 1; lvl <= 5; lvl++) {
    assert.equal(
      warmDash.levels.find((l) => l.level === lvl).verifiedMembers,
      expectedDash.levels.find((l) => l.level === lvl).verifiedMembers,
      `Level ${lvl} verifiedMembers parity mismatch`
    );
    assert.equal(
      warmDash.levels.find((l) => l.level === lvl).totalHistoryMembers,
      expectedDash.levels.find((l) => l.level === lvl).totalHistoryMembers,
      `Level ${lvl} totalHistoryMembers parity mismatch`
    );
  }

  // Verify L1..L5 member pages & status filters match full graph parity
  for (const level of [1, 2, 3, 4, 5]) {
    const res = await worker.fetch(
      new Request(`https://test.local/api/referrals/members?userId=${rootId}&level=${level}&page=1&limit=20&includePending=1`, { headers }),
      env,
      { waitUntil() {} }
    );
    const body = await res.json();
    const expectedMembers = buildReferralMembersPagePayload(rootId, users, {
      level,
      page: 1,
      limit: 20,
      includePending: true,
      status: 'all',
      graph: fullGraph,
      config: { referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 } }
    });
    assert.equal(body.totalMembers, expectedMembers.totalMembers, `L${level} totalMembers mismatch`);
    assert.equal(body.verifiedMembers, expectedMembers.verifiedMembers, `L${level} verifiedMembers mismatch`);
  }

  // Verify legacy_unconfirmed filter isolates legacy referral properly
  const legacyRes = await worker.fetch(
    new Request(`https://test.local/api/referrals/members?userId=${rootId}&level=1&page=1&limit=10&includePending=1&status=legacy_unconfirmed`, { headers }),
    env,
    { waitUntil() {} }
  );
  const legacyBody = await legacyRes.json();
  assert.equal(legacyBody.ok, true);
  assert.equal(legacyBody.members.length, 1);
  assert.equal(legacyBody.members[0].legacyUnconfirmed, true);
  assert.equal(legacyBody.members[0].verified, false);
});

// Helper to load the exact Friends controller JS extracted from index.html into a clean VM sandbox
function createFriendsFrontendHarness(fetchImpl, opts = {}) {
  const html = fs.readFileSync('index.html', 'utf8');
  const startMarker = '// FRIENDS & 5-LEVEL REFERRAL DASHBOARD CONTROLLER';
  const endMarker = '// MANDATORY REFERRAL VERIFICATION & CLOUDFLARE TURNSTILE UI';
  const startIdx = html.indexOf(startMarker);
  const endIdx = html.indexOf(endMarker);
  assert.ok(startIdx > 0 && endIdx > startIdx, 'Friends controller markers must exist in index.html');
  const snippet = html.slice(startIdx, endIdx);

  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) {
      elements.set(id, {
        id,
        innerHTML: '',
        textContent: '',
        style: {},
        disabled: false,
        dataset: {}
      });
    }
    return elements.get(id);
  };
  const lsMap = new Map();

  const sandbox = {
    API_BASE: 'https://zenith-backend.hamidalipq.workers.dev',
    currentBalanceVal: 0,
    liveAppConfig: opts.liveAppConfig || { referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 } },
    publicAppConfig: opts.publicAppConfig || null,
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    fetch: fetchImpl,
    URL,
    Date,
    localStorage: {
      getItem: (k) => (lsMap.has(k) ? lsMap.get(k) : null),
      setItem: (k, v) => lsMap.set(k, String(v))
    },
    window: {
      zvT: (s) => s,
      crypto: { randomUUID: () => '12345678-1234-4123-8123-1234567890ab' }
    },
    document: {
      getElementById: getEl,
      querySelectorAll: () => []
    },
    escapeHtml: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    formatClientUsdValue: (n) => Number(n || 0).toFixed(2),
    getActiveTelegramUserId: () => opts.userId || '1000001',
    getTelegramInitData: () => opts.initData ?? 'auth_date=1&user=%7B%22id%22%3A1000001%7D&hash=abc',
    getActiveCaptchaSessionToken: () => '',
    showZenivoraToast: () => {},
    zvNormalizeLanguage: (l) => (l === 'ru' ? 'ru' : 'en')
  };

  vm.createContext(sandbox);
  vm.runInContext(snippet, sandbox, { filename: 'index.html#friends-controller' });
  return { sandbox, elements, getEl };
}

test('Frontend Friends controller: single-call initialMembers, dedup, fallback when missing/failed, retry recovery, 401 live rates, and L1->L2 race guards', async () => {
  const sampleDash = (withInitial = true) => ({
    ok: true,
    referralLink: 'https://t.me/ZenivoraBot?start=1000001',
    referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 },
    summary: {
      lifetimeTotalReferrals: 12,
      totalReferrals: 12,
      totalVerifiedReferrals: 10,
      totalStrictlyPendingReferrals: 1,
      totalNeedsVerifyReferrals: 1,
      totalCommissionEarned: 1.5
    },
    levels: [1, 2, 3, 4, 5].map((lvl) => ({
      level: lvl,
      rate: [10, 5, 3, 2, 1][lvl - 1],
      verifiedMembers: lvl === 1 ? 10 : 0,
      totalHistoryMembers: lvl === 1 ? 12 : 0,
      totalCommission: lvl === 1 ? 1.5 : 0
    })),
    ...(withInitial ? {
      initialMembers: {
        ok: true,
        level: 1,
        rate: 10,
        totalMembers: 12,
        totalHistoryMembers: 12,
        verifiedMembers: 10,
        pendingMembers: 2,
        page: 1,
        totalPages: 2,
        hasMore: true,
        members: [{ displayName: 'Alice', username: 'alice', verified: true, status: 'verified', referredAt: Date.now() }]
      }
    } : {})
  });

  // 1) Single-call initialMembers + in-flight dedup
  let calls = [];
  const h1 = createFriendsFrontendHarness(async (url) => {
    calls.push(url);
    await new Promise((r) => setTimeout(r, 20));
    return { ok: true, status: 200, async json() { return sampleDash(true); } };
  });
  await Promise.all([
    h1.sandbox.loadFriendsDashboard(true),
    h1.sandbox.loadFriendsDashboard(true)
  ]);
  assert.equal(calls.length, 1, 'Embedded initialMembers + dedup must send exactly 1 HTTP request on initial L1 load');
  assert.ok(h1.getEl('friendsCommissionChartGrid').innerHTML.includes('10%'));
  assert.ok(h1.getEl('friendsCommissionChartGrid').innerHTML.includes('5%'));
  assert.ok(h1.getEl('friendsMembersList').innerHTML.includes('Alice'));

  // 2) Fallback to /api/referrals/members when initialMembers is absent
  calls = [];
  const h2 = createFriendsFrontendHarness(async (url) => {
    calls.push(url);
    if (url.includes('/dashboard')) {
      return { ok: true, status: 200, async json() { return sampleDash(false); } };
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          ok: true, level: 1, rate: 10, totalMembers: 1, verifiedMembers: 1, page: 1, totalPages: 1, hasMore: false,
          members: [{ displayName: 'Bob', username: 'bob', verified: true, status: 'verified' }]
        };
      }
    };
  });
  await h2.sandbox.loadFriendsDashboard(true);
  assert.equal(calls.length, 2, 'Must fall back to /api/referrals/members when initialMembers is absent');
  assert.ok(h2.getEl('friendsMembersList').innerHTML.includes('Bob'));

  // 3) Timeout/abort recovery + Retry button on both chart and members
  let attempt = 0;
  const h3 = createFriendsFrontendHarness(async (url) => {
    attempt++;
    if (attempt <= 1) {
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      throw err;
    }
    return { ok: true, status: 200, async json() { return sampleDash(true); } };
  });
  await h3.sandbox.loadFriendsDashboard(true);
  assert.equal(attempt, 1, 'Failed dashboard must not cascade a redundant members request');
  assert.ok(h3.getEl('friendsCommissionChartGrid').innerHTML.includes('timed out'));
  assert.ok(h3.getEl('friendsCommissionChartGrid').innerHTML.includes('retryFriendsDashboard()'));
  assert.ok(h3.getEl('friendsMembersList').innerHTML.includes('retryFriendsMembersLoad(1)'));
  await h3.sandbox.retryFriendsDashboard();
  assert.ok(h3.getEl('friendsCommissionChartGrid').innerHTML.includes('10%'));
  assert.ok(h3.getEl('friendsMembersList').innerHTML.includes('Alice'));

  // 4) Rapid L1 -> L2 switch ignores stale response and preserves loading state
  let resolveL1;
  const h4 = createFriendsFrontendHarness(async (url) => {
    if (url.includes('level=1')) {
      await new Promise((r) => { resolveL1 = r; });
      return {
        ok: true, status: 200,
        async json() { return { ok: true, level: 1, totalMembers: 1, verifiedMembers: 1, page: 1, totalPages: 1, hasMore: false, members: [{ displayName: 'StaleL1', verified: true }] }; }
      };
    }
    return {
      ok: true, status: 200,
      async json() { return { ok: true, level: 2, totalMembers: 1, verifiedMembers: 1, page: 1, totalPages: 1, hasMore: false, members: [{ displayName: 'FreshL2', verified: true }] }; }
    };
  });
  const p1 = h4.sandbox.fetchFriendsMembersPage(1, 1, false);
  h4.sandbox.selectFriendsLevelTab(2);
  await new Promise((r) => setTimeout(r, 15));
  resolveL1();
  await p1;
  assert.ok(h4.getEl('friendsMembersList').innerHTML.includes('FreshL2'), 'Stale L1 response must not overwrite L2 view');
  assert.ok(!h4.getEl('friendsMembersList').innerHTML.includes('StaleL1'));

  // 5) 401 preview uses live rates (10/5/3/2/1) and does NOT cascade extra members request
  calls = [];
  const h5 = createFriendsFrontendHarness(async (url) => {
    calls.push(url);
    return { ok: false, status: 401, async json() { return { ok: false, error: 'TELEGRAM_VERIFICATION_REQUIRED' }; } };
  }, { liveAppConfig: { referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 } } });
  await h5.sandbox.loadFriendsDashboard(true);
  assert.equal(calls.length, 1, '401 auth gate must not cascade redundant members call');
  assert.ok(h5.getEl('friendsCommissionChartGrid').innerHTML.includes('5%'), '401 preview must display live L2 rate (5%), not stale 3%');
  assert.ok(h5.getEl('friendsMembersList').innerHTML.includes('Open Zenivora inside Telegram'));
  assert.ok(!h5.getEl('friendsMembersList').innerHTML.includes('retryFriendsMembersLoad'));
});
