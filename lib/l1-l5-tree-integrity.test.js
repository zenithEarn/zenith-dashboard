import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  DEFAULT_REFERRAL_RATES,
  FREE_LIFETIME_WITHDRAWAL_LIMIT,
  MAX_REFERRAL_LEVELS,
  MIN_QUALIFYING_DEPOSIT_USDT,
  QUALIFIED_DEPOSIT_STATUSES,
  REFERRAL_MILESTONE_TASKS,
  buildReferralDashboardPayload,
  buildReferralGraph,
  buildReferralMembersPagePayload,
  buildReferralMilestoneIdempKey,
  buildReferralMilestoneStatus,
  buildReferralTreeForUser,
  creditReferralCommissionsForTransaction,
  isReferralCommissionEligible,
  isReferralVerified
} from './referrals.js';

const TEST_BOT_TOKEN = '123456:TEST_L1_L5_TREE_TOKEN';
const TEST_ADMIN_SECRET = 'test-admin-secret-l1-l5';

function signInitData(userObj, botToken = TEST_BOT_TOKEN) {
  const authDate = Math.floor(Date.now() / 1000);
  const params = new URLSearchParams({
    auth_date: String(authDate),
    user: JSON.stringify(userObj)
  });
  const checkStr = Array.from(params.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(checkStr).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

function makeAuthMandatoryTasks(verified, now = Date.now()) {
  const joined = Boolean(verified);
  return {
    channel: {
      joined,
      verified: joined,
      is_member: joined,
      isMember: joined,
      status: joined ? 'verified' : 'not_joined',
      telegramStatus: joined ? 'member' : 'left',
      source: 'telegram_get_chat_member',
      chatTarget: '@ZenivoraUpdate',
      checkedAt: now,
      verifiedAt: joined ? now : 0
    },
    group: {
      joined,
      verified: joined,
      is_member: joined,
      isMember: joined,
      status: joined ? 'verified' : 'not_joined',
      telegramStatus: joined ? 'member' : 'left',
      source: 'telegram_get_chat_member',
      chatTarget: '@ZenivoraCommunity',
      checkedAt: now,
      verifiedAt: joined ? now : 0
    }
  };
}

function makeUser(id, overrides = {}) {
  const uid = String(id);
  const now = overrides.createdAt || (1700000000000 + Number(uid));
  const rdOverride = overrides.referralData || {};
  return {
    userId: uid,
    username: `user_${uid}`,
    firstName: `User ${uid}`,
    status: 'active',
    balance: 0,
    lockedBalance: 0,
    reservedBalance: 0,
    totalEarned: 0,
    miningEarnings: 0,
    miningPower: 0,
    referralEarnings: 0,
    totalReferrals: 0,
    createdAt: now,
    tasks: {},
    deposits: [],
    withdrawals: [],
    claimedTasks: [],
    rewardHistory: [],
    giftPacksAvailable: 0,
    giftPackStats: {
      totalAwarded: 0,
      totalOpened: 0,
      dailyOpenCount: 0,
      dailyOpenDate: null,
      totalWonUsd: 0,
      welcomePackGranted: true,
      awardedReferralIds: [],
      recentHistory: []
    },
    ...overrides,
    referralData: {
      referredBy: null,
      referrals: [],
      mandatoryTasks: {},
      ...rdOverride
    }
  };
}

function makeVerifiedChild(id, parentId, overrides = {}) {
  const now = Date.now();
  const rdOverride = overrides.referralData || {};
  return makeUser(id, {
    ...overrides,
    referralData: {
      referredBy: String(parentId),
      verified: true,
      verifiedAt: now,
      status: 'verified',
      commissionEligible: true,
      mandatoryTasks: makeAuthMandatoryTasks(true, now),
      referrals: [],
      ...rdOverride
    }
  });
}

function makePendingChild(id, parentId, status = 'pending', overrides = {}) {
  const now = Date.now();
  const rdOverride = overrides.referralData || {};
  const isAuthRevoked = status === 'reverification_required';
  return makeUser(id, {
    ...overrides,
    referralData: {
      referredBy: String(parentId),
      verified: false,
      status,
      commissionEligible: false,
      mandatoryTasks: isAuthRevoked ? makeAuthMandatoryTasks(false, now) : {},
      referrals: [],
      ...rdOverride
    }
  });
}

function createMemoryKV(seed = {}, options = {}) {
  const store = new Map(
    Object.entries(seed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])
  );
  const pageLimitCap = options.listPageSize || 1000;
  const failOnceKeys = new Set(options.failOnceKeys || []);
  const stats = { getCalls: 0, listCalls: 0, putCalls: 0 };

  return {
    store,
    stats,
    async get(key, type) {
      stats.getCalls++;
      if (failOnceKeys.has(key)) {
        failOnceKeys.delete(key);
        throw new Error(`TRANSIENT_KV_GET_ERROR:${key}`);
      }
      if (!store.has(key)) return null;
      const val = store.get(key);
      if (type === 'json') {
        try { return JSON.parse(val); } catch { return null; }
      }
      return val;
    },
    async put(key, value) {
      stats.putCalls++;
      store.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '', limit = 1000, cursor } = {}) {
      stats.listCalls++;
      const effectiveLimit = Math.min(pageLimitCap, Math.max(1, Number(limit) || 1000));
      const matched = Array.from(store.keys())
        .filter((k) => k.startsWith(prefix))
        .sort();
      const startIdx = cursor ? parseInt(cursor, 10) : 0;
      const slice = matched.slice(startIdx, startIdx + effectiveLimit);
      const nextIdx = startIdx + slice.length;
      const complete = nextIdx >= matched.length;
      return {
        keys: slice.map((name) => ({ name })),
        list_complete: complete,
        cursor: complete ? '' : String(nextIdx)
      };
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
    APP_URL: 'https://zenithearn.github.io/zenith-dashboard/'
  };
  doNs.bindEnv(env);
  return env;
}

test('Scenario 1-3 & 5: L1-L5 traversal preserves descendants through unverified intermediates, stops at suspended, deduplicates mirrors/cycles', () => {
  const rootId = '10000';
  // Branch A: L1 (pending) -> L2 (reverification_required) -> L3 (legacy_unconfirmed) -> L4 (verified) -> L5 (verified) -> L6 (excluded)
  const l1a = makePendingChild('10001', rootId, 'pending', {
    referralData: { referrals: [{ userId: '10002' }, { userId: '10002' }] }
  });
  const l2a = makePendingChild('10002', '10001', 'reverification_required', {
    referralData: { referrals: [{ userId: '10003' }] }
  });
  const l3a = makePendingChild('10003', '10002', 'legacy_unconfirmed', {
    referralData: { legacyUnconfirmed: true, referrals: [{ userId: '10004' }] }
  });
  const l4a = makeVerifiedChild('10004', '10003', {
    referralData: { referrals: [{ userId: '10005' }] }
  });
  const l5a = makeVerifiedChild('10005', '10004', {
    referralData: { referrals: [{ userId: '10006' }, { userId: rootId }] } // includes L6 + cycle back to root
  });
  const l6a = makeVerifiedChild('10006', '10005');

  // Branch B: L1 (suspended) -> L2 (should NOT appear)
  const l1Susp = makeVerifiedChild('10011', rootId, {
    status: 'suspended',
    referralData: { referrals: [{ userId: '10012' }] }
  });
  const l2Hidden = makeVerifiedChild('10012', '10011');

  // Branch C: L1 (verified) with duplicate mirror pointing to 10004 (already at L4 via primary referredBy=10003).
  // Canonical referredBy must win and 10004 must appear ONLY ONCE (at L4, never duplicated at L2).
  const l1c = makeVerifiedChild('10021', rootId, {
    referralData: { referrals: [{ userId: '10004', verified: true, status: 'verified' }] }
  });

  const root = makeUser(rootId, {
    referralData: {
      referredBy: null,
      referrals: [
        { userId: '10001', verified: false, status: 'pending' },
        { userId: '10001', verified: false, status: 'pending' }, // duplicate mirror
        { userId: '10011', verified: true, status: 'verified' },
        { userId: '10021', verified: true, status: 'verified' }
      ]
    }
  });

  const allUsers = [root, l1a, l2a, l3a, l4a, l5a, l6a, l1Susp, l2Hidden, l1c];
  const tree = buildReferralTreeForUser(rootId, allUsers, MAX_REFERRAL_LEVELS);

  // Confirm L1..L5 presence despite unverified intermediate parents
  assert.deepEqual(tree.allLevels[1].map((m) => m._internalId).sort(), ['10001', '10011', '10021']);
  assert.deepEqual(tree.allLevels[2].map((m) => m._internalId), ['10002']);
  assert.deepEqual(tree.allLevels[3].map((m) => m._internalId), ['10003']);
  assert.deepEqual(tree.allLevels[4].map((m) => m._internalId), ['10004']);
  assert.deepEqual(tree.allLevels[5].map((m) => m._internalId), ['10005']);

  // No duplicates across all levels, L6 excluded, suspended child excluded
  const seenAcrossLevels = new Set();
  for (let lvl = 1; lvl <= 5; lvl++) {
    for (const m of tree.allLevels[lvl]) {
      assert.equal(seenAcrossLevels.has(m._internalId), false, `duplicate user ${m._internalId} found at level ${lvl}`);
      seenAcrossLevels.add(m._internalId);
    }
  }
  assert.equal(seenAcrossLevels.has('10006'), false, 'L6 must be outside 5-level tree');
  assert.equal(seenAcrossLevels.has('10012'), false, 'child of suspended parent must stop traversal');
  assert.equal(seenAcrossLevels.has(rootId), false, 'root must never appear in its own tree');

  // Toggle intermediate L1 parent 10001 from pending -> verified (with synced parent mirror): L4/L5 remain untouched, L1 verified increases by 1
  const rootWith10001Verified = makeUser(rootId, {
    referralData: {
      referredBy: null,
      referrals: [
        { userId: '10001', verified: true, status: 'verified' },
        { userId: '10011', verified: true, status: 'verified' },
        { userId: '10021', verified: true, status: 'verified' }
      ]
    }
  });
  const l1Verified = makeVerifiedChild('10001', rootId, {
    referralData: { referrals: [{ userId: '10002' }] }
  });
  const treeAfterVerify = buildReferralTreeForUser(
    rootId,
    [rootWith10001Verified, l1Verified, l2a, l3a, l4a, l5a, l6a, l1Susp, l2Hidden, l1c],
    MAX_REFERRAL_LEVELS
  );
  assert.equal(treeAfterVerify.levelCounts[1].verified, tree.levelCounts[1].verified + 1);
  assert.equal(treeAfterVerify.levelCounts[4].total, 1);
  assert.equal(treeAfterVerify.levelCounts[5].total, 1);

  // Toggle intermediate L2 parent 10002 back to unverified/reverification_required: L4/L5 STILL remain visible
  const treeAfterUnverify = buildReferralTreeForUser(
    rootId,
    [rootWith10001Verified, l1Verified, makePendingChild('10002', '10001', 'reverification_required'), l3a, l4a, l5a, l6a, l1Susp, l2Hidden, l1c],
    MAX_REFERRAL_LEVELS
  );
  assert.equal(treeAfterUnverify.levelCounts[2].verified, 0);
  assert.equal(treeAfterUnverify.levelCounts[2].reverify, 1);
  assert.equal(treeAfterUnverify.levelCounts[4].total, 1);
  assert.equal(treeAfterUnverify.levelCounts[5].total, 1);
});

test('Scenario 4 (part A): transient KV read error in subtree_bfs does not truncate L4/L5 traversal', async () => {
  const rootId = '20000';
  // Create a 5-generation tree with a sibling at L2 whose KV read transiently fails.
  // Force Path 4 (subtree_bfs) by leaving zenivora:users:index sparse (<= 5 entries) and uncached.
  const seed = {
    'zenivora:users:index': [rootId, '20001'],
    [`zenivora:user:${rootId}`]: makeUser(rootId, {
      referralData: { referredBy: null, referrals: [{ userId: '20001', verified: true, status: 'verified' }] }
    }),
    'zenivora:user:20001': makeVerifiedChild('20001', rootId, {
      referralData: { referrals: [{ userId: '20002', verified: true, status: 'verified' }, { userId: '20099', verified: false, status: 'pending' }] }
    }),
    'zenivora:user:20002': makePendingChild('20002', '20001', 'pending', {
      referralData: { referrals: [{ userId: '20003', verified: false, status: 'pending' }] }
    }),
    'zenivora:user:20099': makePendingChild('20099', '20001', 'pending'),
    'zenivora:user:20003': makePendingChild('20003', '20002', 'reverification_required', {
      referralData: { referrals: [{ userId: '20004', verified: true, status: 'verified' }] }
    }),
    'zenivora:user:20004': makeVerifiedChild('20004', '20003', {
      referralData: { referrals: [{ userId: '20005', verified: true, status: 'verified' }] }
    }),
    'zenivora:user:20005': makeVerifiedChild('20005', '20004')
  };

  const kv = createMemoryKV(seed, { failOnceKeys: ['zenivora:user:20099'] });
  const env = makeEnv(kv);
  const res = await worker.fetch(
    new Request(`https://test.local/api/referrals/dashboard?userId=${rootId}`, {
      headers: { 'X-Telegram-Init-Data': signInitData({ id: Number(rootId), username: `user_${rootId}` }) }
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.referralGraphPartial, true, 'transient read failure must still flag partial');
  assert.equal(await kv.get('zenivora:referrals:graph:v1'), null, 'must never publish snapshot when descendant read failed');
  assert.equal(data.levels[3].totalHistoryMembers, 1, 'L4 must still load despite transient KV error on sibling at L2');
  assert.equal(data.levels[4].totalHistoryMembers, 1, 'L5 must still load despite transient KV error on sibling at L2');
  assert.equal(data.levels[3].verifiedMembers, 1);
  assert.equal(data.levels[4].verifiedMembers, 1);

  // Also explicitly force Path 4 (subtree_bfs) by populating > 850 index entries (no snapshot yet)
  const bigSeed = {
    ...seed,
    'zenivora:users:index': Array.from({ length: 900 }, (_, i) => String(700000 + i))
  };
  const bigKv = createMemoryKV(bigSeed, { failOnceKeys: ['zenivora:user:20099'] });
  const bigEnv = makeEnv(bigKv);
  const bigRes = await worker.fetch(
    new Request(`https://test.local/api/referrals/dashboard?userId=${rootId}`, {
      headers: { 'X-Telegram-Init-Data': signInitData({ id: Number(rootId), username: `user_${rootId}` }) }
    }),
    bigEnv,
    { waitUntil() {} }
  );
  assert.equal(bigRes.status, 200);
  const bigData = await bigRes.json();
  assert.equal(bigData.referralGraphPartial, true, 'subtree_bfs must flag partial on transient KV read failure');
  assert.equal(bigData.levels[3].totalHistoryMembers, 1, 'subtree_bfs must NOT abort L4 after a single L2 transient KV error');
  assert.equal(bigData.levels[4].totalHistoryMembers, 1, 'subtree_bfs must NOT abort L5 after a single L2 transient KV error');
});

test('Scenario 4 (part B): index-based read discovers > 50 unindexed L3-L5 descendants when under 850 budget', async () => {
  const rootId = '30000';
  const indexIds = [rootId];
  const seed = {};

  // Put 6 L1 users in the index so Path 3 executes (indexIds.length > 5 && <= 850)
  const l1Ids = [];
  for (let i = 1; i <= 6; i++) {
    const id = String(30000 + i);
    indexIds.push(id);
    l1Ids.push(id);
  }
  seed['zenivora:users:index'] = indexIds;
  seed[`zenivora:user:${rootId}`] = makeUser(rootId, {
    referralData: {
      referredBy: null,
      referrals: l1Ids.map((id) => ({ userId: id, verified: true, status: 'verified' }))
    }
  });

  // Attach 60 unindexed L2 descendants (exceeds old 50-user choke point), plus an L3->L4->L5 chain off the 60th!
  const l2Ids = [];
  for (let i = 1; i <= 60; i++) {
    const id = String(30100 + i);
    l2Ids.push(id);
    seed[`zenivora:user:${id}`] = makeVerifiedChild(id, l1Ids[(i - 1) % l1Ids.length], {
      referralData: i === 60 ? { referrals: [{ userId: '30201', verified: true, status: 'verified' }] } : { referrals: [] }
    });
  }
  seed['zenivora:user:30201'] = makeVerifiedChild('30201', '30160', {
    referralData: { referrals: [{ userId: '30301', verified: true, status: 'verified' }] }
  });
  seed['zenivora:user:30301'] = makeVerifiedChild('30301', '30201', {
    referralData: { referrals: [{ userId: '30401', verified: true, status: 'verified' }] }
  });
  seed['zenivora:user:30401'] = makeVerifiedChild('30401', '30301');

  for (let i = 0; i < l1Ids.length; i++) {
    const assignedL2 = l2Ids.filter((_, idx) => idx % l1Ids.length === i);
    seed[`zenivora:user:${l1Ids[i]}`] = makeVerifiedChild(l1Ids[i], rootId, {
      referralData: { referrals: assignedL2.map((id) => ({ userId: id, verified: true, status: 'verified' })) }
    });
  }

  const kv = createMemoryKV(seed);
  const env = makeEnv(kv);
  const res = await worker.fetch(
    new Request(`https://test.local/api/referrals/dashboard?userId=${rootId}`, {
      headers: { 'X-Telegram-Init-Data': signInitData({ id: Number(rootId), username: `user_${rootId}` }) }
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.levels[0].totalHistoryMembers, 6);
  assert.equal(data.levels[1].totalHistoryMembers, 60, 'all 60 unindexed L2 descendants must be discovered');
  assert.equal(data.levels[2].totalHistoryMembers, 1, 'L3 off the 60th unindexed L2 must be discovered');
  assert.equal(data.levels[3].totalHistoryMembers, 1, 'L4 must be discovered');
  assert.equal(data.levels[4].totalHistoryMembers, 1, 'L5 must be discovered');
  // Must NOT publish incomplete snapshot when unindexed records existed
  assert.equal(await kv.get('zenivora:referrals:graph:v1'), null);
});

test('Scenario 4 (part C), 6, 7 & 8: pagination never omits L4/L5, Worker matches Express canonical counts, pending & all status filters reconcile', async () => {
  const rootId = '40000';
  const users = [];
  const l1Ids = [];
  const l1StatusSpecs = [
    { id: '40001', kind: 'verified' },
    { id: '40002', kind: 'pending' },
    { id: '40003', kind: 'blank_unverified' }, // unverified record with empty status — MUST match strictlyPending & status=pending
    { id: '40004', kind: 'legacy_unconfirmed' },
    { id: '40005', kind: 'reverification_required' },
    { id: '40006', kind: 'on_hold' },
    { id: '40007', kind: 'rejected' }
  ];

  for (const spec of l1StatusSpecs) {
    l1Ids.push(spec.id);
    if (spec.kind === 'verified') {
      users.push(makeVerifiedChild(spec.id, rootId));
    } else if (spec.kind === 'pending') {
      users.push(makePendingChild(spec.id, rootId, 'pending'));
    } else if (spec.kind === 'blank_unverified') {
      users.push(makeUser(spec.id, { referralData: { referredBy: rootId, verified: false, referrals: [] } }));
    } else if (spec.kind === 'legacy_unconfirmed') {
      // Historically verified WITHOUT authoritative Telegram mandatoryTasks confirmation => legacy_unconfirmed ("Needs Verify")
      users.push(makeUser(spec.id, { referralData: { referredBy: rootId, verified: true, verifiedAt: Date.now() - 86400000, status: 'verified', mandatoryTasks: {}, referrals: [] } }));
    } else if (spec.kind === 'reverification_required') {
      users.push(makePendingChild(spec.id, rootId, 'reverification_required'));
    } else if (spec.kind === 'on_hold') {
      users.push(makePendingChild(spec.id, rootId, 'flagged_high_risk', { referralData: { blockedByRisk: true, commissionHold: true } }));
    } else if (spec.kind === 'rejected') {
      users.push(makePendingChild(spec.id, rootId, 'rejected_risk'));
    }
  }

  // Build chain: 40002 -> L2 (40020) -> L3 (40030) -> 12 L4 users (40040..40051) -> 11 L5 users (40060..40070)
  users[1].referralData.referrals = [{ userId: '40020' }];
  users.push(makePendingChild('40020', '40002', 'pending', { referralData: { referrals: [{ userId: '40030' }] } }));
  const l4Ids = Array.from({ length: 12 }, (_, i) => String(40040 + i));
  users.push(makeVerifiedChild('40030', '40020', { referralData: { referrals: l4Ids.map((id) => ({ userId: id })) } }));
  const l5Ids = Array.from({ length: 11 }, (_, i) => String(40060 + i));
  for (let i = 0; i < l4Ids.length; i++) {
    users.push(i % 2 === 0
      ? makeVerifiedChild(l4Ids[i], '40030', { referralData: { referrals: i === 0 ? l5Ids.map((id) => ({ userId: id })) : [] } })
      : makePendingChild(l4Ids[i], '40030', 'pending', { referralData: { referrals: [] } }));
  }
  for (let i = 0; i < l5Ids.length; i++) {
    users.push(i % 3 === 0 ? makeVerifiedChild(l5Ids[i], l4Ids[0]) : makePendingChild(l5Ids[i], l4Ids[0], i % 3 === 1 ? 'reverification_required' : 'pending'));
  }

  const root = makeUser(rootId, {
    referralData: { referredBy: null, referrals: l1Ids.map((id) => ({ userId: id })) }
  });
  const allUsers = [root, ...users];

  const seed = {
    'zenivora:users:index': allUsers.map((u) => u.userId),
    ...Object.fromEntries(allUsers.map((u) => [`zenivora:user:${u.userId}`, u]))
  };
  const kv = createMemoryKV(seed);
  const env = makeEnv(kv);
  const authHeaders = { 'X-Telegram-Init-Data': signInitData({ id: Number(rootId), username: `user_${rootId}` }) };

  // Express uses lib/referrals.js canonical builders directly
  const expressDashboard = buildReferralDashboardPayload(root, allUsers, { referralRates: DEFAULT_REFERRAL_RATES });

  // Worker API response
  const workerDashRes = await worker.fetch(
    new Request(`https://test.local/api/referrals/dashboard?userId=${rootId}`, { headers: authHeaders }),
    env,
    { waitUntil() {} }
  );
  assert.equal(workerDashRes.status, 200);
  const workerDashboard = await workerDashRes.json();

  // Identical canonical summary & level counts between Worker and Express
  assert.deepEqual(workerDashboard.summary.levelCounts, expressDashboard.summary.levelCounts);
  assert.equal(workerDashboard.summary.lifetimeTotalReferrals, expressDashboard.summary.lifetimeTotalReferrals);
  assert.equal(workerDashboard.summary.totalVerifiedReferrals, expressDashboard.summary.totalVerifiedReferrals);
  assert.equal(workerDashboard.summary.verifiedDirectReferralCount, expressDashboard.summary.verifiedDirectReferralCount);
  assert.equal(workerDashboard.summary.pendingDirectReferralCount, expressDashboard.summary.pendingDirectReferralCount);

  // Check exact reconciliation at every level: verified + strictlyPending + needsVerify + reverify + onHold + rejected === totalHistoryMembers
  for (const lvl of workerDashboard.levels) {
    const sum = lvl.verifiedMembers + lvl.strictlyPendingMembers + lvl.needsVerifyMembers + lvl.reverifyMembers + lvl.onHoldMembers + lvl.rejectedMembers;
    assert.equal(sum, lvl.totalHistoryMembers, `level ${lvl.level} status buckets must sum to totalHistoryMembers`);
  }

  // Check every L1 status filter returns the exact count from summary
  const expectedL1ByFilter = {
    all: 7,
    verified: 1,
    pending: 2, // 40002 ('pending') AND 40003 (blank status unverified)
    legacy_unconfirmed: 1,
    reverification_required: 1,
    on_hold: 1,
    rejected: 1
  };
  for (const [status, expectedCount] of Object.entries(expectedL1ByFilter)) {
    const wRes = await worker.fetch(
      new Request(`https://test.local/api/referrals/members?userId=${rootId}&level=1&includePending=true&status=${status}&limit=20`, { headers: authHeaders }),
      env,
      { waitUntil() {} }
    );
    assert.equal(wRes.status, 200);
    const wPage = await wRes.json();
    const ePage = buildReferralMembersPagePayload(rootId, allUsers, { level: 1, includePending: true, status, limit: 20 });
    assert.equal(wPage.total, expectedCount, `Worker L1 status=${status} count mismatch`);
    assert.equal(ePage.total, expectedCount, `Express L1 status=${status} count mismatch`);
    assert.equal(wPage.members.length, expectedCount);
    assert.deepEqual(wPage.levelCounts, ePage.levelCounts);
  }

  // Paginate L4 (12 items, limit=5 -> 3 pages: 5 + 5 + 2) and L5 (11 items, limit=4 -> 3 pages: 4 + 4 + 3)
  const collectAllPages = async (level, limit) => {
    const ids = new Set();
    let page = 1;
    while (true) {
      const r = await worker.fetch(
        new Request(`https://test.local/api/referrals/members?userId=${rootId}&level=${level}&includePending=true&page=${page}&limit=${limit}`, { headers: authHeaders }),
        env,
        { waitUntil() {} }
      );
      assert.equal(r.status, 200);
      const j = await r.json();
      for (const m of j.members) {
        assert.equal(ids.has(m.displayName), false, `duplicate member ${m.displayName} across pages at L${level}`);
        ids.add(m.displayName);
      }
      if (!j.hasMore) break;
      page++;
    }
    return ids;
  };
  assert.equal((await collectAllPages(4, 5)).size, 12, 'pagination must return all 12 L4 records');
  assert.equal((await collectAllPages(5, 4)).size, 11, 'pagination must return all 11 L5 records');
});

test('Scenario 9 & 10: commission eligibility requires authoritative verification; no duplicate commissions, milestones, or Gift Packs', () => {
  const root = makeUser('50000');
  const l1Unverified = makePendingChild('50001', '50000', 'pending');
  const l1Reverify = makePendingChild('50002', '50000', 'reverification_required');
  const l1Verified = makeVerifiedChild('50003', '50000');
  const l2Verified = makeVerifiedChild('50004', '50003', {
    deposits: [{ id: 'DEP-50004-1', userId: '50004', amount: 10.00, verifiedAmount: 10.00, credited: true, status: 'Locked (120h)', createdAt: Date.now() }]
  });
  const l2UnderUnverified = makeVerifiedChild('50005', '50001', {
    deposits: [{ id: 'DEP-50005-1', userId: '50005', amount: 10.00, verifiedAmount: 10.00, credited: true, status: 'Locked (120h)', createdAt: Date.now() }]
  });

  assert.equal(isReferralVerified('50000', l1Unverified), false);
  assert.equal(isReferralCommissionEligible('50000', l1Unverified), false);
  assert.equal(isReferralCommissionEligible('50000', l1Reverify), false);
  assert.equal(isReferralCommissionEligible('50000', l1Verified), true);

  // Authoritatively verified chain (l2Verified -> l1Verified -> root) pays L1=10% ($1.00) and L2=5% ($0.50) ONCE
  const usersMap = new Map([
    [root.userId, root],
    [l1Unverified.userId, l1Unverified],
    [l1Reverify.userId, l1Reverify],
    [l1Verified.userId, l1Verified],
    [l2Verified.userId, l2Verified],
    [l2UnderUnverified.userId, l2UnderUnverified]
  ]);
  const firstRun = creditReferralCommissionsForTransaction(
    l2Verified.userId,
    10.00,
    'DEP-50004-1',
    usersMap,
    { referralRates: DEFAULT_REFERRAL_RATES },
    { sourceType: 'deposit' }
  );
  assert.equal(firstRun.ok, true);
  assert.equal(firstRun.credits.length, 2);
  assert.equal(firstRun.credits.find((c) => c.level === 1)?.amount, 1.00);
  assert.equal(firstRun.credits.find((c) => c.level === 2)?.amount, 0.50);

  // Replay same sourceTxId -> zero duplicate credits
  const secondRun = creditReferralCommissionsForTransaction(
    l2Verified.userId,
    10.00,
    'DEP-50004-1',
    usersMap,
    { referralRates: DEFAULT_REFERRAL_RATES },
    { sourceType: 'deposit' }
  );
  assert.equal(secondRun.credits.every((c) => c.duplicated === true && c.amount === 0), true);
  assert.equal(secondRun.totalCredited, 0);

  // Unverified L1 (50001) does NOT earn L1 commission from l2UnderUnverified; L2 (root) still checked independently
  const unverifiedChainRun = creditReferralCommissionsForTransaction(
    l2UnderUnverified.userId,
    10.00,
    'DEP-50005-1',
    usersMap,
    { referralRates: DEFAULT_REFERRAL_RATES },
    { sourceType: 'deposit' }
  );
  assert.equal(unverifiedChainRun.credits.some((c) => c.recipientUserId === '50001'), false);

  // Milestone idempotency key deterministic & milestones reflect exact $1/$2/$4
  assert.equal(buildReferralMilestoneIdempKey('50000', 'task_ref_50'), 'zenivora:idemp:task_milestone:50000:task_ref_50');
  const msStatus = buildReferralMilestoneStatus(root, Array.from(usersMap.values()));
  assert.equal(msStatus.verifiedDirectReferralCount, 1);
  assert.equal(msStatus.milestones.task_ref_50.reward, 1.00);
  assert.equal(msStatus.milestones.task_ref_100.reward, 2.00);
  assert.equal(msStatus.milestones.task_ref_200.reward, 4.00);
});

test('Scenario 11: > 1,000 users paginated KV snapshot build + interrupted partial recovery publishes complete L1-L5 graph', async () => {
  const rootId = '60000';
  const totalUsers = 1050;
  const seed = {};
  const indexIds = [];

  // Chain: root -> L1 (60001) -> L2 (60002) -> L3 (60003) -> L4 (60004) -> L5 (60005)
  // Plus 1,044 additional users attached to root/L1..L5 so KV list pagination MUST cross 1,000-key boundary.
  seed[`zenivora:user:${rootId}`] = makeUser(rootId, {
    referralData: { referredBy: null, referrals: [{ userId: '60001', verified: true, status: 'verified' }] }
  });
  indexIds.push(rootId);
  for (let i = 1; i < totalUsers; i++) {
    const uid = String(60000 + i);
    indexIds.push(uid);
    const parentId = i <= 5 ? String(60000 + i - 1) : (i % 5 === 0 ? '60004' : rootId);
    const childRefs = i <= 4 ? [{ userId: String(60000 + i + 1), verified: true, status: 'verified' }] : [];
    seed[`zenivora:user:${uid}`] = makeVerifiedChild(uid, parentId, { referralData: { referrals: childRefs } });
  }
  seed['zenivora:users:index'] = indexIds;

  // Simulate an interrupted build left behind with missing partialKey (corrupted/evicted mid-build)
  seed['zenivora:referrals:graph:build_v1'] = {
    buildId: 'rg-b-interrupted',
    gen: 'initial',
    partialKey: 'zenivora:referrals:graph:partial_v1:rg-b-interrupted',
    ids: indexIds.slice(0, 50),
    offset: 25,
    scanPhase: 'fetching',
    listCursor: null,
    listComplete: false,
    hadReadError: false,
    startedAt: Date.now() - 120_000,
    updatedAt: Date.now() - 120_000,
    leaseOwner: '',
    leaseUntil: 0
  };

  const kv = createMemoryKV(seed, { listPageSize: 1000 });
  const env = makeEnv(kv);

  // Trigger scheduled() repeatedly until the snapshot is completely rebuilt across paginated list + chunk fetches
  let snap = null;
  for (let round = 0; round < 12; round++) {
    await worker.scheduled({ scheduledTime: Date.now() + round * 1000 }, env, null);
    const rawSnap = await kv.get('zenivora:referrals:graph:v1', 'json');
    if (rawSnap && rawSnap.complete === true) {
      snap = rawSnap;
      break;
    }
  }

  assert.ok(snap, 'interrupted snapshot must recover and publish a complete snapshot');
  assert.ok(kv.stats.listCalls >= 2, 'must paginate kv.list across the 1,000-key boundary');
  assert.equal(snap.count, totalUsers, `snapshot must include all ${totalUsers} users`);
  assert.equal(snap.users.length, totalUsers);

  const tree = buildReferralTreeForUser(rootId, snap.users, MAX_REFERRAL_LEVELS);
  assert.ok(tree.levelCounts[1].total >= 1);
  assert.equal(tree.levelCounts[2].total, 1);
  assert.equal(tree.levelCounts[3].total, 1);
  assert.equal(tree.levelCounts[4].total, 1);
  assert.ok(tree.levelCounts[5].total >= 1, 'L5 descendants must be present in rebuilt >1,000 user snapshot');
});

test('Scenario 12: financial/withdrawal policies, admin generation cache check, and worker/_worker parity remain intact', async () => {
  assert.deepEqual(DEFAULT_REFERRAL_RATES, { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 });
  assert.equal(FREE_LIFETIME_WITHDRAWAL_LIMIT, 0);
  assert.equal(MIN_QUALIFYING_DEPOSIT_USDT, 3.00);
  assert.deepEqual(QUALIFIED_DEPOSIT_STATUSES, ['Locked (120h)', 'Completed']);
  assert.equal(REFERRAL_MILESTONE_TASKS.find((t) => t.id === 'task_ref_50')?.reward, 1.00);
  assert.equal(REFERRAL_MILESTONE_TASKS.find((t) => t.id === 'task_ref_100')?.reward, 2.00);
  assert.equal(REFERRAL_MILESTONE_TASKS.find((t) => t.id === 'task_ref_200')?.reward, 4.00);

  // Worker source invariants from this fix
  const wSrc = fs.readFileSync('worker.js', 'utf8');
  assert.match(wSrc, /if \(budgetExhausted\) break;/);
  assert.match(wSrc, /const unindexedBudget = Math\.max\(0, MAX_REFERRAL_SUBTREE_USERS - indexIds\.length\);/);
  assert.match(wSrc, /\(referralSnapshotReadCache\.gen \|\| 'initial'\) === currentGen/);

  // index.html keeps tab counts synced & re-fetches partial graph buckets
  const html = fs.readFileSync('index.html', 'utf8');
  assert.ok(html.includes('getElementById("friendsTabCount" + i)'), 'index.html must sync friendsTabCount badges');
  assert.ok(html.includes('referralGraphPartial === true'), 'index.html must re-fetch partial graph buckets');

  // worker.js and _worker.js byte-for-byte identical
  assert.ok(fs.readFileSync('worker.js').equals(fs.readFileSync('_worker.js')));
});
