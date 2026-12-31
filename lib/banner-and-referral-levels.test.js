import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  buildReferralGraph,
  buildReferralTreeForUser,
  buildReferralDashboardPayload,
  buildReferralMembersPagePayload,
  hasConfirmedTelegramJoin,
  applyReferralMembershipCheckToState,
  evaluateTelegramChatMemberResponse
} from './referrals.js';

const TEST_BOT_TOKEN = '123456:TEST_BANNER_REF_LEVELS_TOKEN';
const TEST_ADMIN_SECRET = 'test_banner_ref_admin_secret_01234';
const TEST_APP_URL = 'https://zenithearn.github.io/zenith-dashboard/';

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

function userHeaders(userId) {
  return {
    'X-Telegram-Init-Data': signTelegramInitData({ id: Number(userId), username: `u_${userId}` }),
    'Content-Type': 'application/json'
  };
}

function createSharedKV(initialEntries = {}) {
  const store = new Map(
    Object.entries(initialEntries).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])
  );
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, value) {
      store.set(key, String(value));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '', limit = 1000, cursor } = {}) {
      const all = [...store.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) || 0 : 0;
      const page = all.slice(start, start + limit);
      const next = start + limit < all.length ? String(start + limit) : undefined;
      return { keys: page.map((name) => ({ name })), list_complete: !next, cursor: next };
    }
  };
}

function makeEnv(kv) {
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = {
    ZENIVORA_KV: kv,
    REFERRAL_GIFT_DO: doNs,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    ADMIN_SECRET: TEST_ADMIN_SECRET,
    WEBAPP_URL: TEST_APP_URL
  };
  doNs.bindEnv(env);
  return env;
}

function verifiedProof(ts) {
  return {
    channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'member', checkedAt: ts, source: 'telegram_bot_api', chatTarget: '@ZenivoraUpdate' },
    group: { joined: true, verified: true, status: 'verified', telegramStatus: 'member', checkedAt: ts, source: 'telegram_bot_api', chatTarget: '@ZenivoraCommunity' }
  };
}

function buildControlledFiveLevelFixture(now) {
  const root = '810000';
  const users = [
    {
      userId: root,
      firstName: 'Root',
      username: 'root_user',
      status: 'active',
      createdAt: now - 100000,
      referralData: {
        referredBy: null,
        referrals: [
          // Pending L1 who has legitimate L2-L5 descendants!
          { userId: '810001', verified: false, status: 'pending', referredAt: now - 90000 },
          // Duplicate stale unverified entry followed by newer verified entry for 810002
          { userId: '810002', verified: false, status: 'pending', referredAt: now - 95000 },
          { userId: '810002', verified: true, status: 'verified', referredAt: now - 95000, verifiedAt: now - 80000 },
          // Self-edge & invalid parent & Pass-2-only member carrying identity metadata
          { userId: root, verified: true, status: 'verified' },
          { userId: 'bad_id', verified: true, status: 'verified' },
          { userId: '810099', firstName: 'GhostPass2', username: 'ghost_p2', verified: false, status: 'pending', referredAt: now - 70000 }
        ]
      }
    },
    // L1 pending with descendants
    {
      userId: '810001',
      firstName: 'L1 Pending',
      username: 'l1_pending',
      status: 'active',
      createdAt: now - 90000,
      referralData: {
        referredBy: root,
        verified: false,
        status: 'pending',
        referredAt: now - 90000,
        mandatoryTasks: {},
        referrals: [
          { userId: '810011', verified: true, status: 'verified', verifiedAt: now - 75000 },
          { userId: '810012', verified: true, status: 'verified', verifiedAt: now - 74000 }, // legacy_unconfirmed (no proof)
          { userId: '810013', verified: false, status: 'pending', referredAt: now - 73000 },
          { userId: '810014', verified: true, status: 'verified', verifiedAt: now - 72000 },
          { userId: '810015', verified: true, status: 'verified', verifiedAt: now - 71000 }
        ]
      }
    },
    // L1 verified (even with duplicate stale pending entry before verified entry!)
    {
      userId: '810002',
      firstName: 'L1 Verified',
      username: 'l1_verified',
      status: 'active',
      createdAt: now - 95000,
      referralData: {
        referredBy: root,
        verified: true,
        status: 'verified',
        referredAt: now - 95000,
        verifiedAt: now - 80000,
        mandatoryTasks: verifiedProof(now - 80000),
        referrals: []
      }
    },
    // L2 members (5 total under Pending L1!)
    {
      userId: '810011',
      firstName: 'L2 Verified A',
      username: 'l2_ver_a',
      status: 'active',
      createdAt: now - 75000,
      referralData: {
        referredBy: '810001',
        verified: true,
        status: 'verified',
        verifiedAt: now - 75000,
        mandatoryTasks: verifiedProof(now - 75000),
        referrals: [{ userId: '810021', verified: false, status: 'reverification_required' }]
      }
    },
    {
      userId: '810012',
      firstName: 'L2 Legacy',
      username: 'l2_legacy',
      status: 'active',
      createdAt: now - 74000,
      referralData: {
        referredBy: '810001',
        verified: true,
        status: 'verified',
        verifiedAt: now - 74000,
        mandatoryTasks: {}, // Missing authoritative proof -> legacy_unconfirmed!
        referrals: [{ userId: '810022', verified: true, status: 'verified', verifiedAt: now - 60000 }]
      }
    },
    {
      userId: '810013',
      firstName: 'L2 Pending',
      username: 'l2_pending',
      status: 'active',
      createdAt: now - 73000,
      referralData: { referredBy: '810001', verified: false, status: 'pending', referredAt: now - 73000, mandatoryTasks: {}, referrals: [] }
    },
    {
      userId: '810014',
      firstName: 'L2 Verified B',
      username: 'l2_ver_b',
      status: 'active',
      createdAt: now - 72000,
      referralData: { referredBy: '810001', verified: true, status: 'verified', verifiedAt: now - 72000, mandatoryTasks: verifiedProof(now - 72000), referrals: [] }
    },
    {
      userId: '810015',
      firstName: 'L2 Verified C',
      username: 'l2_ver_c',
      status: 'active',
      createdAt: now - 71000,
      referralData: { referredBy: '810001', verified: true, status: 'verified', verifiedAt: now - 71000, mandatoryTasks: verifiedProof(now - 71000), referrals: [] }
    },
    // L3 members (810021 is re-verify with L4 descendant; 810022 is verified under L2 Legacy!)
    {
      userId: '810021',
      firstName: 'L3 Reverify',
      username: 'l3_reverify',
      status: 'active',
      createdAt: now - 61000,
      referralData: {
        referredBy: '810011',
        verified: false,
        status: 'reverification_required',
        reverificationRequiredAt: now - 5000,
        mandatoryTasks: {},
        referrals: [{ userId: '810031', verified: true, status: 'verified', verifiedAt: now - 50000 }]
      }
    },
    {
      userId: '810022',
      firstName: 'L3 Verified',
      username: 'l3_ver',
      status: 'active',
      createdAt: now - 60000,
      referralData: {
        referredBy: '810012',
        verified: true,
        status: 'verified',
        verifiedAt: now - 60000,
        mandatoryTasks: verifiedProof(now - 60000),
        referrals: []
      }
    },
    // L4 verified under L3 Reverify
    {
      userId: '810031',
      firstName: 'L4 Verified',
      username: 'l4_ver',
      status: 'active',
      createdAt: now - 50000,
      referralData: {
        referredBy: '810021',
        verified: true,
        status: 'verified',
        verifiedAt: now - 50000,
        mandatoryTasks: verifiedProof(now - 50000),
        referrals: [{ userId: '810041', verified: true, status: 'verified', verifiedAt: now - 40000 }]
      }
    },
    // L5 verified with cycle back to root!
    {
      userId: '810041',
      firstName: 'L5 Verified',
      username: 'l5_ver',
      status: 'active',
      createdAt: now - 40000,
      referralData: {
        referredBy: '810031',
        verified: true,
        status: 'verified',
        verifiedAt: now - 40000,
        mandatoryTasks: verifiedProof(now - 40000),
        referrals: [{ userId: root, verified: true, status: 'verified' }] // cycle!
      }
    },
    // Suspended L1 with hidden descendant (must intentionally stop traversal per existing suspension rule)
    {
      userId: '810098',
      firstName: 'Suspended L1',
      username: 'sus_l1',
      status: 'suspended',
      createdAt: now - 65000,
      referralData: { referredBy: root, verified: false, status: 'suspended', referrals: [{ userId: '810097', verified: true }] }
    }
  ];

  // Add explicit duplicate negative entry test: parent lists rejected:true before verified:true -> MUST stay rejected!
  users.push({
    userId: '810088',
    firstName: 'Duplicate Negative',
    username: 'dup_neg',
    status: 'active',
    createdAt: now - 55000,
    referralData: {
      referredBy: root,
      verified: true,
      status: 'verified',
      verifiedAt: now - 55000,
      mandatoryTasks: verifiedProof(now - 55000),
      referrals: []
    }
  });
  users[0].referralData.referrals.push(
    { userId: '810088', verified: false, rejected: true, status: 'rejected', referredAt: now - 55000 },
    { userId: '810088', verified: true, status: 'verified', verifiedAt: now - 50000 }
  );

  return { root, users };
}

test('Referral L1-L5: Pending/Legacy/Re-verify intermediates never hide descendants; duplicates, cycles, and counts stay exact', async () => {
  const now = Date.now();
  const { root, users } = buildControlledFiveLevelFixture(now);

  // 1. Verify pure lib/referrals.js traversal
  const graph = buildReferralGraph(users);
  const tree = buildReferralTreeForUser(root, graph, 5);

  // Level 1: 810001 (pending), 810002 (verified), 810099 (Pass-2 pending), 810098 (suspended), 810088 (rejected via duplicate negative flag)
  assert.equal(tree.levelCounts[1].total, 5);
  assert.equal(tree.levelCounts[1].verified, 1, 'Only 810002 is strictly verified at L1');
  assert.equal(tree.levelCounts[1].rejected, 1, 'Duplicate rejected entry must override stale verified entry');

  // Level 2: all 5 descendants under PENDING L1 (810001) MUST appear!
  assert.equal(tree.levelCounts[2].total, 5);
  assert.equal(tree.levelCounts[2].verified, 3); // 810011, 810014, 810015
  assert.equal(tree.levelCounts[2].needsVerify, 1); // 810012 (legacy_unconfirmed)
  assert.equal(tree.levelCounts[2].strictlyPending, 1); // 810013

  // Level 3: 810021 (re-verify) + 810022 (verified under legacy L2)
  assert.equal(tree.levelCounts[3].total, 2);
  assert.equal(tree.levelCounts[3].verified, 1);
  assert.equal(tree.levelCounts[3].reverify, 1);

  // Level 4 & Level 5 descendants under Re-verify L3 MUST appear!
  assert.equal(tree.levelCounts[4].total, 1);
  assert.equal(tree.levelCounts[4].verified, 1);
  assert.equal(tree.levelCounts[5].total, 1);
  assert.equal(tree.levelCounts[5].verified, 1);

  // Zero duplicate users across all 5 levels
  const allSeen = new Set();
  for (let lvl = 1; lvl <= 5; lvl++) {
    for (const m of tree.allLevels[lvl]) {
      assert.equal(allSeen.has(m._internalId), false, `Duplicate user ${m._internalId} found across levels`);
      allSeen.add(m._internalId);
    }
  }
  assert.equal(allSeen.has(root), false, 'Root user must never appear in its own tree due to cycle');
  assert.equal(allSeen.has('810097'), false, 'Suspended intermediate must not leak descendants');

  // 2. Verify Worker dashboard + members endpoints match identically across snapshot projection & pagination
  const entries = {
    'zenivora:config:app': {
      depositMiningRate: 33.33,
      referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 }
    },
    'zenivora:users:index': users.map((u) => u.userId)
  };
  for (const u of users) entries[`zenivora:user:${u.userId}`] = u;
  const kv = createSharedKV(entries);
  const env = makeEnv(kv);

  const dashRes = await worker.fetch(
    new Request(`https://test.local/api/referrals/dashboard?userId=${root}`, { headers: userHeaders(root) }),
    env,
    { waitUntil() {} }
  );
  assert.equal(dashRes.status, 200);
  const dash = await dashRes.json();
  assert.equal(dash.levels.length, 5);
  assert.deepEqual(
    dash.levels.map((l) => [l.level, l.totalHistoryMembers, l.verifiedMembers]),
    [[1, 5, 1], [2, 5, 3], [3, 2, 1], [4, 1, 1], [5, 1, 1]]
  );

  // Verify Pass-2-only member preserved firstName/username inside snapshot projection!
  const l1All = await (await worker.fetch(
    new Request(`https://test.local/api/referrals/members?userId=${root}&level=1&page=1&limit=10&includePending=1`, { headers: userHeaders(root) }),
    env,
    { waitUntil() {} }
  )).json();
  const ghostMember = l1All.members.find((m) => m.username === 'ghost_p2');
  assert.ok(ghostMember, 'Pass-2 fallback member must retain username after snapshot projection');
  assert.equal(ghostMember.displayName, 'GhostPass2');

  // Verify multi-page pagination on L2 (5 members, limit=2 -> 3 pages: 2, 2, 1) with zero skips/duplicates
  const p1 = await (await worker.fetch(
    new Request(`https://test.local/api/referrals/members?userId=${root}&level=2&page=1&limit=2&includePending=1`, { headers: userHeaders(root) }),
    env,
    { waitUntil() {} }
  )).json();
  const p2 = await (await worker.fetch(
    new Request(`https://test.local/api/referrals/members?userId=${root}&level=2&page=2&limit=2&includePending=1`, { headers: userHeaders(root) }),
    env,
    { waitUntil() {} }
  )).json();
  const p3 = await (await worker.fetch(
    new Request(`https://test.local/api/referrals/members?userId=${root}&level=2&page=3&limit=2&includePending=1`, { headers: userHeaders(root) }),
    env,
    { waitUntil() {} }
  )).json();
  assert.equal(p1.total, 5);
  assert.equal(p1.totalPages, 3);
  assert.equal(p1.hasMore, true);
  assert.equal(p2.hasMore, true);
  assert.equal(p3.hasMore, false);
  const pagedNames = [...p1.members, ...p2.members, ...p3.members].map((m) => m.username);
  assert.equal(new Set(pagedNames).size, 5, 'Paginated L2 members must contain all 5 unique members with zero duplicates');

  // Verify status filtering before pagination (reverification_required on L3)
  const l3Reverify = await (await worker.fetch(
    new Request(`https://test.local/api/referrals/members?userId=${root}&level=3&page=1&limit=10&includePending=1&status=reverification_required`, { headers: userHeaders(root) }),
    env,
    { waitUntil() {} }
  )).json();
  assert.equal(l3Reverify.total, 1);
  assert.equal(l3Reverify.members[0].username, 'l3_reverify');

  // Verify legacy_unconfirmed filter on L2
  const l2Legacy = await (await worker.fetch(
    new Request(`https://test.local/api/referrals/members?userId=${root}&level=2&page=1&limit=10&includePending=1&status=legacy_unconfirmed`, { headers: userHeaders(root) }),
    env,
    { waitUntil() {} }
  )).json();
  assert.equal(l2Legacy.total, 1);
  assert.equal(l2Legacy.members[0].username, 'l2_legacy');
  assert.equal(l2Legacy.members[0].verified, false);

  // Verify L4 & L5 member list endpoints match dashboard counts
  const l4 = await (await worker.fetch(
    new Request(`https://test.local/api/referrals/members?userId=${root}&level=4&page=1&limit=10&includePending=1`, { headers: userHeaders(root) }),
    env,
    { waitUntil() {} }
  )).json();
  const l5 = await (await worker.fetch(
    new Request(`https://test.local/api/referrals/members?userId=${root}&level=5&page=1&limit=10&includePending=1`, { headers: userHeaders(root) }),
    env,
    { waitUntil() {} }
  )).json();
  assert.equal(l4.total, 1);
  assert.equal(l4.members[0].username, 'l4_ver');
  assert.equal(l5.total, 1);
  assert.equal(l5.members[0].username, 'l5_ver');

  // Verify lib/referrals.js payload helper stays 100% consistent with Worker
  const libDash = buildReferralDashboardPayload(users[0], users, { referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 } }, { now });
  const libPage = buildReferralMembersPagePayload(root, users, { level: 2, page: 1, limit: 10, includePending: true });
  assert.deepEqual(libDash.levels.map((l) => l.totalHistoryMembers), dash.levels.map((l) => l.totalHistoryMembers));
  assert.equal(libPage.total, 5);
});

test('Referral small DB parity: /api/referrals/members passes rootState so referredBy-only child matches /api/referrals/dashboard', async () => {
  const now = Date.now();
  const root = '820000';
  const child = '820001'; // linked ONLY via child.referralData.referredBy (NOT inside root.referralData.referrals)
  const kv = createSharedKV({
    'zenivora:config:app': {
      depositMiningRate: 33.33,
      referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 }
    },
    'zenivora:users:index': [root, child],
    [`zenivora:user:${root}`]: {
      userId: root,
      firstName: 'SmallRoot',
      status: 'active',
      referralData: { referredBy: null, referrals: [] }
    },
    [`zenivora:user:${child}`]: {
      userId: child,
      firstName: 'ReferredByOnly',
      username: 'refby_only',
      status: 'active',
      referralData: {
        referredBy: root,
        referredAt: now - 5000,
        verified: true,
        status: 'verified',
        verifiedAt: now - 5000,
        mandatoryTasks: verifiedProof(now - 5000),
        referrals: []
      }
    }
  });
  const env = makeEnv(kv);

  // Hit /api/referrals/members FIRST on cold small DB (<=5 users)
  const membersRes = await (await worker.fetch(
    new Request(`https://test.local/api/referrals/members?userId=${root}&level=1&page=1&limit=10&includePending=1`, { headers: userHeaders(root) }),
    env,
    { waitUntil() {} }
  )).json();
  const dashRes = await (await worker.fetch(
    new Request(`https://test.local/api/referrals/dashboard?userId=${root}`, { headers: userHeaders(root) }),
    env,
    { waitUntil() {} }
  )).json();

  assert.equal(membersRes.total, 1, 'Small DB /api/referrals/members must find referredBy-only child');
  assert.equal(membersRes.members[0].username, 'refby_only');
  assert.equal(dashRes.levels[0].totalHistoryMembers, membersRes.total);
  assert.equal(dashRes.levels[0].verifiedMembers, 1);
});

test('Banner: placed immediately above Daily Claim, renders all required text, uses real asset with fallback, and entire banner opens existing Deposit modal', () => {
  const html = fs.readFileSync(path.resolve('index.html'), 'utf8');
  const assetPath = path.resolve('public/assets/deposit-promo-banner.jpg');
  assert.equal(fs.existsSync(assetPath), true, 'deposit-promo-banner.jpg must exist in public/assets/');
  assert.ok(fs.statSync(assetPath).size > 5000, 'deposit-promo-banner.jpg must be a valid non-empty image');

  // Verify placement immediately above .free-card (Daily Mining / Daily Claim)
  const bannerIdx = html.indexOf('id="depositPromoBanner"');
  const freeCardIdx = html.indexOf('<div class="free-card">', bannerIdx);
  assert.ok(bannerIdx > 0 && freeCardIdx > bannerIdx, 'depositPromoBanner must appear immediately above .free-card');
  const between = html.slice(bannerIdx, freeCardIdx);
  assert.ok(between.includes('</button>'), 'Banner must be a complete clickable <button> right before .free-card');

  // Verify exact required copy inside the banner markup
  const bannerMarkup = between;
  for (const text of [
    'ZENIVORA',
    '33.33<span>%</span>',
    'DAILY RETURN',
    '$3 &asymp; <strong>$1 DAILY</strong>',
    '&middot;',
    '$15 &asymp; <strong>$5 DAILY</strong>',
    'GROW YOUR DIGITAL JOURNEY',
    'Invest &bull; Earn &bull; Refer &bull; Grow',
    'EXPLORE DEPOSIT &rarr;',
    'deposit-promo-usdt-wm',
    'onclick="openDepositFromPromoBanner(event)"',
    './assets/deposit-promo-banner.jpg',
    'referrerpolicy="no-referrer"',
    'data-fallback-src="./public/assets/deposit-promo-banner.jpg"',
    'onerror="handleZenivoraBannerImgError(this)"'
  ]) {
    assert.ok(bannerMarkup.includes(text), `Banner markup missing required token: ${text}`);
  }
  assert.equal(/120\s*-?\s*h|120\s*-?\s*hour|\block\b/i.test(bannerMarkup), false, 'Banner must NOT contain 120H/120-Hour Lock or any lock wording');

  // Verify watermark styling keeps subtle 4-7% opacity behind banner content
  const wmCssMatch = html.match(/\.deposit-promo-usdt-wm\s*\{([^}]*)\}/);
  assert.ok(wmCssMatch, 'Missing .deposit-promo-usdt-wm CSS rule');
  const opacityMatch = wmCssMatch[1].match(/opacity:\s*([0-9.]+)/);
  assert.ok(opacityMatch, 'Watermark CSS must declare opacity');
  const wmOpacity = Number(opacityMatch[1]);
  assert.ok(wmOpacity >= 0.04 && wmOpacity <= 0.07, `Watermark opacity ${wmOpacity} must be within 4%-7%`);
  assert.ok(wmCssMatch[1].includes('pointer-events: none'), 'Watermark must not intercept clicks');

  // Verify server.js serves the banner image asset
  const serverJs = fs.readFileSync(path.resolve('server.js'), 'utf8');
  assert.ok(serverJs.includes("'/assets/deposit-promo-banner.jpg'"), 'server.js must expose /assets/deposit-promo-banner.jpg');

  // Verify post-verification/recovery handlers force-refresh Friends dashboard so in-flight fetches never mask updates
  assert.equal((html.match(/loadFriendsDashboard\(true, \{ force: true \}\)/g) || []).length >= 2, true, 'Post-verification/recovery handlers must force-refresh Friends dashboard');

  // Verify Daily Claim card remains unchanged
  const freeCardEnd = html.indexOf('<!-- DEPOSIT MINING SECTION -->', freeCardIdx);
  const freeCardMarkup = html.slice(freeCardIdx, freeCardEnd);
  assert.ok(freeCardMarkup.includes('id="freeClaimBtn"'));
  assert.ok(freeCardMarkup.includes('onclick="claimFreeMining()"'));
  assert.ok(freeCardMarkup.includes('id="freeTimer"'));

  // VM-verify entire banner click handler calls preventDefault, stopPropagation, haptic, and existing openDepositModal()
  const fnStart = html.indexOf('function openDepositFromPromoBanner(event)');
  const fnEnd = html.indexOf('function openDepositModal(', fnStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  let prevented = false;
  let stopped = false;
  let depositOpened = 0;
  let hapticCalled = false;
  const ctx = vm.createContext({
    window: {
      Telegram: {
        WebApp: {
          HapticFeedback: { impactOccurred: (style) => { if (style === 'light') hapticCalled = true; } }
        }
      }
    },
    openDepositModal: () => { depositOpened++; }
  });
  vm.runInContext(html.slice(fnStart, fnEnd), ctx);
  ctx.openDepositFromPromoBanner({
    preventDefault: () => { prevented = true; },
    stopPropagation: () => { stopped = true; }
  });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(hapticCalled, true);
  assert.equal(depositOpened, 1, 'Clicking anywhere on the banner must invoke the existing openDepositModal()');
});

test('Friends Frontend VM: clears stale L1-L5 cache on refresh, aborts stale tab loads, retries errored tabs, and avoids cascading errors', async () => {
  const html = fs.readFileSync(path.resolve('index.html'), 'utf8');
  const start = html.indexOf('function renderFriendsSummaryAndChart(data) {');
  const end = html.indexOf('// =======================================================\n// MANDATORY REFERRAL VERIFICATION', start);
  assert.ok(start > 0 && end > start, 'Could not locate Friends UI JS section');

  const els = new Map();
  const makeEl = (id) => ({
    id,
    innerHTML: '',
    textContent: '',
    style: { display: '' },
    disabled: false,
    dataset: {},
    classList: {
      set: new Set(),
      toggle(c, on) { if (on) this.set.add(c); else this.set.delete(c); }
    },
    getAttribute() { return ''; }
  });
  for (const id of [
    'friendsStatTotalReferrals', 'friendsStatVerifiedReferrals', 'friendsStatTotalCommission',
    'friendsStatusBreakdownLine', 'refLink', 'friendsCommissionChartGrid', 'friendsMembersList',
    'friendsMembersLoadMoreBtn', 'profileTotalReferrals',
    'friendsTabCount1', 'friendsTabCount2', 'friendsTabCount3', 'friendsTabCount4', 'friendsTabCount5'
  ]) {
    els.set(id, makeEl(id));
  }

  const calls = [];
  let failDash = false;
  const ctx = vm.createContext({
    API_BASE: 'https://test.local',
    friendsDashboardState: {
      activeLevel: 1,
      statusFilter: 'all',
      loadingDashboard: false,
      loadingMembers: false,
      dashboard: null,
      membersByLevel: {
        2: { level: 2, statusFilter: 'all', errorMessage: 'Previous L2 error', allowRetry: true, members: [] }
      }
    },
    _friendsMembersReqSeq: 0,
    _friendsMembersAbortCtrl: null,
    _friendsMembersInFlightKey: '',
    _friendsMembersInFlightPromise: null,
    _friendsDashboardReqSeq: 0,
    _friendsDashboardAbortCtrl: null,
    _friendsDashboardInFlight: null,
    document: {
      getElementById: (id) => els.get(id) || null,
      querySelectorAll: () => []
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    window: { zvT: (s) => s },
    getActiveTelegramUserId: () => '900001',
    buildReferralRequestHeaders: () => ({}),
    getFriendsActiveReferralRates: () => ({ level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 }),
    renderFriendsChartError: (msg) => { els.get('friendsCommissionChartGrid').innerHTML = `ERR:${msg}`; },
    formatClientUsdValue: (n) => Number(n || 0).toFixed(2),
    formatFriendsDate: () => 'Dec 26, 2026',
    escapeHtml: (s) => String(s),
    zvNormalizeLanguage: () => 'en',
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: async (url) => {
      calls.push(String(url));
      if (failDash) throw new Error('Network down');
      if (String(url).includes('/api/referrals/dashboard')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            referralLink: 'https://t.me/ZenivoraBot?start=900001',
            summary: {
              lifetimeTotalReferrals: 4,
              totalVerifiedReferrals: 1,
              totalStrictlyPendingReferrals: 1,
              totalNeedsVerifyReferrals: 1,
              totalReverifyReferrals: 1,
              totalCommissionEarned: 0
            },
            levels: [
              { level: 1, rate: 10, totalHistoryMembers: 2, verifiedMembers: 1, strictlyPendingMembers: 1, totalCommission: 0 },
              { level: 2, rate: 5, totalHistoryMembers: 1, verifiedMembers: 0, needsVerifyMembers: 1, totalCommission: 0 },
              { level: 3, rate: 3, totalHistoryMembers: 1, verifiedMembers: 0, reverifyMembers: 1, totalCommission: 0 },
              { level: 4, rate: 2, totalHistoryMembers: 0, verifiedMembers: 0, totalCommission: 0 },
              { level: 5, rate: 1, totalHistoryMembers: 0, verifiedMembers: 0, totalCommission: 0 }
            ],
            initialMembers: {
              ok: true, level: 1, rate: 10, totalMembers: 2, totalHistoryMembers: 2,
              verifiedMembers: 1, pendingMembers: 1, strictlyPendingMembers: 1,
              page: 1, totalPages: 1, hasMore: false,
              members: [{ displayName: 'Alice', verified: true, status: 'verified' }]
            }
          })
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true, level: 2, rate: 5, totalMembers: 1, totalHistoryMembers: 1,
          verifiedMembers: 0, pendingMembers: 1, needsVerifyMembers: 1,
          page: 1, totalPages: 1, hasMore: false,
          members: [{ displayName: 'Bob', verified: false, status: 'legacy_unconfirmed', statusLabel: 'Needs Verify' }]
        })
      };
    }
  });
  vm.runInContext(html.slice(start, end), ctx);

  // 1. Force refresh clears stale cached L2 error bucket and updates all 5 levels including zero-member L4/L5
  await ctx.loadFriendsDashboard(true, { force: true });
  assert.equal(ctx.friendsDashboardState.membersByLevel[2], undefined, 'Force refresh must clear stale cached L2 bucket');
  assert.equal(els.get('friendsTabCount1').textContent, '2');
  assert.equal(els.get('friendsTabCount2').textContent, '1');
  assert.equal(els.get('friendsTabCount3').textContent, '1');
  assert.equal(els.get('friendsTabCount4').textContent, '0');
  assert.equal(els.get('friendsTabCount5').textContent, '0');
  assert.ok(els.get('friendsStatusBreakdownLine').textContent.includes('Re-verify: 1'));
  assert.ok(els.get('friendsCommissionChartGrid').innerHTML.includes('1 re-verify'));
  assert.ok(els.get('friendsCommissionChartGrid').innerHTML.includes('Level 4'));
  assert.ok(els.get('friendsCommissionChartGrid').innerHTML.includes('Level 5'));

  // 2. Switching to errored L2 tab retries automatically
  ctx.friendsDashboardState.membersByLevel[2] = { level: 2, statusFilter: 'all', errorMessage: 'Timeout', allowRetry: true, members: [] };
  const callsBeforeL2 = calls.length;
  ctx.selectFriendsLevelTab(2);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(calls.length, callsBeforeL2 + 1, 'Selecting errored L2 tab must retry fetch');
  assert.equal(ctx.friendsDashboardState.membersByLevel[2].members[0].displayName, 'Bob');

  // 3. Dashboard network error must NOT cascade a second /api/referrals/members request
  failDash = true;
  const callsBeforeFail = calls.length;
  ctx.friendsDashboardState.activeLevel = 3;
  delete ctx.friendsDashboardState.membersByLevel[3];
  await ctx.loadFriendsDashboard(true, { force: true });
  assert.equal(calls.length, callsBeforeFail + 1, 'Dashboard network failure must not trigger redundant members request');
  assert.ok(els.get('friendsMembersList').innerHTML.includes('Network error'));
});

test('Referral recovery: unindexed L4 and L5 descendants missing from zenivora:users:index are loaded in index_built_snapshot', async () => {
  const now = Date.now();
  const root = '830000';
  const l1 = '830001';
  const l2 = '830002';
  const l3 = '830003';
  const l4 = '830004'; // MISSING from zenivora:users:index
  const l5 = '830005'; // MISSING from zenivora:users:index
  const filler = ['830010', '830011', '830012']; // push DB > 5 so path is index_built_snapshot

  const entries = {
    'zenivora:config:app': {
      depositMiningRate: 33.33,
      referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 }
    },
    'zenivora:users:index': [root, l1, l2, l3, ...filler],
    [`zenivora:user:${root}`]: {
      userId: root, firstName: 'Root', status: 'active',
      referralData: { referredBy: null, referrals: [{ userId: l1, verified: false, status: 'pending' }] }
    },
    [`zenivora:user:${l1}`]: {
      userId: l1, firstName: 'L1', status: 'active',
      referralData: { referredBy: root, verified: false, status: 'pending', mandatoryTasks: {}, referrals: [{ userId: l2, verified: false, status: 'pending' }] }
    },
    [`zenivora:user:${l2}`]: {
      userId: l2, firstName: 'L2', status: 'active',
      referralData: { referredBy: l1, verified: false, status: 'pending', mandatoryTasks: {}, referrals: [{ userId: l3, verified: false, status: 'pending' }] }
    },
    [`zenivora:user:${l3}`]: {
      userId: l3, firstName: 'L3', status: 'active',
      referralData: { referredBy: l2, verified: false, status: 'pending', mandatoryTasks: {}, referrals: [{ userId: l4, verified: true, status: 'verified', verifiedAt: now - 5000 }] }
    },
    [`zenivora:user:${l4}`]: {
      userId: l4, firstName: 'UnindexedL4', username: 'unidx_l4', status: 'active',
      referralData: { referredBy: l3, verified: true, status: 'verified', verifiedAt: now - 5000, mandatoryTasks: verifiedProof(now - 5000), referrals: [{ userId: l5, verified: true, status: 'verified', verifiedAt: now - 4000 }] }
    },
    [`zenivora:user:${l5}`]: {
      userId: l5, firstName: 'UnindexedL5', username: 'unidx_l5', status: 'active',
      referralData: { referredBy: l4, verified: true, status: 'verified', verifiedAt: now - 4000, mandatoryTasks: verifiedProof(now - 4000), referrals: [] }
    }
  };
  for (const id of filler) {
    entries[`zenivora:user:${id}`] = { userId: id, firstName: `F${id}`, status: 'active', referralData: { referredBy: null, referrals: [] } };
  }

  const kv = createSharedKV(entries);
  const env = makeEnv(kv);

  const dash = await (await worker.fetch(
    new Request(`https://test.local/api/referrals/dashboard?userId=${root}`, { headers: userHeaders(root) }),
    env,
    { waitUntil() {} }
  )).json();

  assert.deepEqual(
    dash.levels.map((l) => [l.level, l.totalHistoryMembers, l.verifiedMembers]),
    [[1, 1, 0], [2, 1, 0], [3, 1, 0], [4, 1, 1], [5, 1, 1]]
  );
  assert.equal(dash.summary.lifetimeTotalReferrals, 5);
  assert.equal(dash.summary.totalVerifiedReferrals, 2);

  const l4Page = await (await worker.fetch(
    new Request(`https://test.local/api/referrals/members?userId=${root}&level=4&page=1&limit=10&includePending=1`, { headers: userHeaders(root) }),
    env,
    { waitUntil() {} }
  )).json();
  const l5Page = await (await worker.fetch(
    new Request(`https://test.local/api/referrals/members?userId=${root}&level=5&page=1&limit=10&includePending=1`, { headers: userHeaders(root) }),
    env,
    { waitUntil() {} }
  )).json();
  assert.equal(l4Page.members[0].username, 'unidx_l4');
  assert.equal(l5Page.members[0].username, 'unidx_l5');
});

test('Referral restricted membership: propagates is_member=true across rebuilds and rejects restricted without is_member=true', () => {
  const now = Date.now();
  const parsedMember = evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'restricted', is_member: true } }, true, 200);
  const parsedLeft = evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'restricted', is_member: false } }, true, 200);
  assert.equal(parsedMember.joined, true);
  assert.equal(parsedMember.is_member, true);
  assert.equal(parsedLeft.joined, false);
  assert.equal(parsedLeft.is_member, false);

  assert.equal(hasConfirmedTelegramJoin({ joined: true, status: 'verified', telegramStatus: 'restricted', is_member: true }), true);
  assert.equal(hasConfirmedTelegramJoin({ joined: true, status: 'verified', telegramStatus: 'restricted' }), false);
  assert.equal(hasConfirmedTelegramJoin({ joined: true, status: 'verified', telegramStatus: 'restricted', is_member: false }), false);

  const child = {
    userId: '840001',
    status: 'active',
    referralData: {
      referredBy: '840000',
      verified: true,
      status: 'verified',
      verifiedAt: now - 10000,
      commissionEligible: true,
      mandatoryTasks: {}
    }
  };
  const res = applyReferralMembershipCheckToState(child, {
    channel: parsedMember,
    group: evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'member' } }, true, 200)
  }, now);
  assert.equal(res.changed, true);
  assert.equal(child.referralData.mandatoryTasks.channel.is_member, true);
  assert.equal(child.referralData.mandatoryTasks.channel.source, 'telegram_bot_api');

  const graph = buildReferralGraph([
    { userId: '840000', status: 'active', referralData: { referrals: [{ userId: '840001', verified: true, status: 'verified' }] } },
    child
  ]);
  const tree = buildReferralTreeForUser('840000', graph, 5);
  assert.equal(tree.levelCounts[1].verified, 1, 'Restricted user with persisted is_member=true must stay verified on rebuild');
});

test('Referral verification-status: cached=1 avoids live Telegram calls & KV writes; transient error preserves verified=true', async () => {
  const now = Date.now();
  const root = '850000';
  const child = '850001';
  const kv = createSharedKV({
    'zenivora:tasks:config': { tasks: [] },
    'zenivora:users:index': [root, child],
    [`zenivora:user:${root}`]: { userId: root, status: 'active', referralData: { referrals: [{ userId: child, verified: true, status: 'verified' }] } },
    [`zenivora:user:${child}`]: {
      userId: child,
      status: 'active',
      giftPackStats: { welcomePackGranted: true },
      referralData: {
        referredBy: root,
        verified: true,
        status: 'verified',
        verifiedAt: now - 60000,
        commissionEligible: true,
        mandatoryTasks: verifiedProof(now - 60000)
      }
    }
  });
  let kvWrites = 0;
  const origPut = kv.put.bind(kv);
  kv.put = async (k, v) => { kvWrites++; return origPut(k, v); };
  const env = makeEnv(kv);

  const origFetch = globalThis.fetch;
  let tgCalls = 0;
  try {
    globalThis.fetch = async () => {
      tgCalls++;
      return new Response(JSON.stringify({ ok: false, error_code: 500, description: 'Internal error' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    };

    // 1. cached=1 -> 0 Telegram calls, 0 KV writes, verified stays true
    const cachedRes = await worker.fetch(
      new Request(`https://test.local/api/referrals/verification-status?userId=${child}&cached=1`, { headers: userHeaders(child) }),
      env,
      { waitUntil() {} }
    );
    assert.equal(cachedRes.status, 200);
    const cachedJson = await cachedRes.json();
    assert.equal(tgCalls, 0, 'cached=1 must not call Telegram API');
    assert.equal(kvWrites, 0, 'cached=1 must not mutate KV');
    assert.equal(cachedJson.referralVerification.verified, true);
    assert.equal(cachedJson.liveChecked, false);

    // 2. Live check hitting temporary Telegram 500 -> preserves persisted verified=true while marking liveChecked=false
    const liveRes = await worker.fetch(
      new Request(`https://test.local/api/referrals/verification-status?userId=${child}`, { headers: userHeaders(child) }),
      env,
      { waitUntil() {} }
    );
    const liveJson = await liveRes.json();
    assert.ok(tgCalls > 0, 'Live verification-status should call Telegram API');
    assert.equal(liveJson.referralVerification.verified, true, 'Transient Telegram error must preserve persisted verified=true');
    assert.equal(liveJson.liveChecked, false);
    assert.equal(liveJson.referralVerification.liveCheckOk, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Frontend Profile/Friends/Farm tab switches use cachedOnly status check and surface partial tree warning', () => {
  const html = fs.readFileSync(path.resolve('index.html'), 'utf8');
  const cachedCalls = html.match(/fetchReferralVerificationStatus\(false, \{ cachedOnly: true \}\)/g) || [];
  assert.equal(cachedCalls.length >= 3, true, 'farm, friends, and profile tabs must use cachedOnly referral status checks');
  assert.ok(html.includes('Partial tree loaded — refreshing full network'), 'Partial graph truncation must be surfaced in Friends UI');
  const fnStart = html.indexOf('async function fetchReferralVerificationStatus(');
  const fnEnd = html.indexOf('async function verifyReferralMembership(', fnStart);
  const fnBody = html.slice(fnStart, fnEnd);
  assert.equal(fnBody.includes('applyReferralVerificationUI(clearedRv);\n    setProfileVerifyFeedback('), false, 'Catch block must not unconditionally overwrite verified feedback on transient errors');
});

