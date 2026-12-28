import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  DEFAULT_REFERRAL_RATES,
  selectBestReferralEntry,
  upsertReferralMirrorEntry,
  syncAllReferralMirrorEntries,
  evaluateTelegramChatMemberResponse,
  buildReferralGraph,
  buildReferralTreeForUser,
  countStrictVerifiedDirectReferrals,
  creditReferralCommissionsForTransaction,
  auditReferralRecords,
  getWithdrawalEligibility
} from './referrals.js';
import {
  recordPendingReferralAttribution,
  verifyAndCreditReferral,
  verifyMandatoryReferralMembership,
  adminResolveFlaggedReferral
} from './gifts.js';

const TEST_BOT_TOKEN = '123456789:TEST_AUDIT_REPAIR_TOKEN';
const TEST_ADMIN_SECRET = 'test_admin_secret_audit_repair';
const TEST_WEBHOOK_SECRET = 'test_webhook_secret_audit_repair';
const ADMIN_ID = '9990009';

const DEFAULT_TASKS = [
  { id: 'task_channel', title: 'Channel', url: 'https://t.me/ZenivoraUpdate', chatTarget: '@ZenivoraUpdate', verificationType: 'telegram_channel', reward: 0.01, enabled: true },
  { id: 'task_group', title: 'Group', url: 'https://t.me/ZenivoraCommunity', chatTarget: '@ZenivoraCommunity', verificationType: 'telegram_group', reward: 0.01, enabled: true }
];

function createSharedKV(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  let listCalls = 0;
  let getCalls = 0;
  return {
    store,
    resetStats() {
      listCalls = 0;
      getCalls = 0;
    },
    stats() {
      return { listCalls, getCalls };
    },
    async get(key) {
      getCalls += 1;
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, val) {
      store.set(key, typeof val === 'string' ? val : JSON.stringify(val));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '', limit = 1000, cursor } = {}) {
      listCalls += 1;
      const all = [...store.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? parseInt(cursor, 10) || 0 : 0;
      const slice = all.slice(start, start + limit);
      const next = start + slice.length;
      const done = next >= all.length;
      return {
        keys: slice.map((name) => ({ name })),
        list_complete: done,
        ...(done ? {} : { cursor: String(next) })
      };
    }
  };
}

function makeEnv(kv, overrides = {}) {
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = {
    ZENIVORA_KV: kv,
    REFERRAL_GIFT_DO: doNs,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    TELEGRAM_WEBHOOK_SECRET: TEST_WEBHOOK_SECRET,
    ADMIN_SECRET: TEST_ADMIN_SECRET,
    ADMIN_TELEGRAM_ID: ADMIN_ID,
    ...overrides
  };
  doNs.bindEnv(env);
  return env;
}

function signInitData(user, botToken = TEST_BOT_TOKEN, authDateSec = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams();
  params.set('auth_date', String(authDateSec));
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

function makeVerifiedMembership(channelStatus = 'member', groupStatus = 'member', extra = {}) {
  const now = Date.now();
  return {
    channel: { ok: true, joined: true, status: channelStatus, telegramStatus: channelStatus, ...(extra.channel || {}), checkedAt: now },
    group: { ok: true, joined: true, status: groupStatus, telegramStatus: groupStatus, ...(extra.group || {}), checkedAt: now }
  };
}

function makeUser(userId, overrides = {}) {
  const { referralData: rdOverride, security: secOverride, ...rest } = overrides;
  return {
    userId: String(userId),
    username: `user_${userId}`,
    firstName: `User${userId}`,
    status: 'active',
    balance: 0,
    lockedBalance: 0,
    totalEarned: 0,
    referralEarnings: 0,
    totalReferrals: 0,
    giftPacksAvailable: 0,
    deposits: [],
    withdrawals: [],
    rewardHistory: [],
    claimedTasks: [],
    tasks: {},
    createdAt: Date.now() - 86400000,
    referralData: {
      referredBy: null,
      referrals: [],
      ...(rdOverride || {})
    },
    security: {
      ...(secOverride || {})
    },
    ...rest
  };
}

function makeConfirmedTasks(now = Date.now()) {
  return {
    channel: { joined: true, confirmed: true, telegramStatus: 'member', checkedAt: now },
    group: { joined: true, confirmed: true, telegramStatus: 'member', checkedAt: now }
  };
}

// ---------- A. REGISTRATION & PARENT MIRROR ----------

test('A1: recordPendingReferralAttribution creates single mirror entry, deduplicates retries, blocks overwrite and cycles', () => {
  const parent = makeUser('1000');
  const other = makeUser('2000');
  const child = makeUser('1001');

  const first = recordPendingReferralAttribution(parent, child, { now: 1000 });
  assert.equal(first.ok, true);
  assert.equal(first.pending, true);
  assert.equal(first.verified, false);
  assert.equal(child.referralData.referredBy, '1000');
  assert.equal(parent.referralData.referrals.length, 1);
  assert.equal(parent.referralData.referrals[0].userId, '1001');
  assert.equal(parent.referralData.referrals[0].verified, false);
  assert.equal(parent.totalReferrals, 0);

  // Inject an extra duplicate mirror entry and retry same referrer -> collapsed to 1
  parent.referralData.referrals.push({ userId: '1001', verified: false, status: 'pending', referredAt: 999 });
  const retry = recordPendingReferralAttribution(parent, child, { now: 2000 });
  assert.equal(retry.ok, true);
  assert.equal(parent.referralData.referrals.length, 1);
  assert.equal(parent.totalReferrals, 0);

  // Different referrer cannot overwrite legitimate referrer
  const overwrite = recordPendingReferralAttribution(other, child, { now: 3000 });
  assert.equal(overwrite.ok, false);
  assert.equal(overwrite.error, 'ALREADY_REFERRED');
  assert.equal(child.referralData.referredBy, '1000');
  assert.equal(other.referralData.referrals.length, 0);

  // Multi-hop cycle rejected (1000 -> 1001 -> 1002; attempting 1000 referredBy 1002)
  const grandChild = makeUser('1002', { referralData: { referredBy: '1001', referrals: [] } });
  const lookup = (id) => ({ '1000': parent, '1001': child, '1002': grandChild }[String(id)] || null);
  const cyc = recordPendingReferralAttribution(grandChild, parent, { now: 4000, lookupUser: lookup });
  assert.equal(cyc.ok, false);
  assert.equal(cyc.error, 'CIRCULAR_REFERRAL');
});

test('A2: POST /api/referrals/register and Telegram /start webhook persist parent mirror via DO idempotently', async () => {
  const parent = makeUser('5100');
  const kv = createSharedKV({
    'zenivora:tasks:config': DEFAULT_TASKS,
    'zenivora:users:index': ['5100'],
    'zenivora:user:5100': parent
  });
  const env = makeEnv(kv);

  const childInit = signInitData({ id: 5101, username: 'alice', first_name: 'Alice' });
  const regReq1 = new Request('https://zenivora.example.com/api/referrals/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': childInit },
    body: JSON.stringify({ userId: '5101', referrerId: '5100', initData: childInit })
  });
  const regRes1 = await worker.fetch(regReq1, env);
  assert.equal(regRes1.status, 200);
  const savedParent1 = JSON.parse(await kv.get('zenivora:user:5100'));
  const savedChild1 = JSON.parse(await kv.get('zenivora:user:5101'));
  assert.equal(savedChild1.referralData.referredBy, '5100');
  assert.equal(savedParent1.referralData.referrals.length, 1);
  assert.equal(savedParent1.referralData.referrals[0].userId, '5101');
  assert.equal(savedParent1.totalReferrals, 0);

  // Retry registration -> still 1 mirror entry
  const regReq2 = new Request('https://zenivora.example.com/api/referrals/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': childInit },
    body: JSON.stringify({ userId: '5101', referrerId: '5100', initData: childInit })
  });
  const regRes2 = await worker.fetch(regReq2, env);
  assert.equal(regRes2.status, 200);
  const savedParent2 = JSON.parse(await kv.get('zenivora:user:5100'));
  assert.equal(savedParent2.referralData.referrals.length, 1);

  // Telegram /start webhook for a second child
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
  try {
    const whReq = new Request('https://zenivora.example.com/api/telegram/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': TEST_WEBHOOK_SECRET
      },
      body: JSON.stringify({
        update_id: 901,
        message: {
          message_id: 901,
          chat: { id: 5102, type: 'private' },
          from: { id: 5102, username: 'bob', first_name: 'Bob' },
          text: '/start 5100'
        }
      })
    });
    const whRes = await worker.fetch(whReq, env);
    assert.equal(whRes.status, 200);
  } finally {
    globalThis.fetch = origFetch;
  }

  const savedParent3 = JSON.parse(await kv.get('zenivora:user:5100'));
  const savedChild2 = JSON.parse(await kv.get('zenivora:user:5102'));
  assert.equal(savedChild2.referralData.referredBy, '5100');
  const ids = savedParent3.referralData.referrals.map((e) => e.userId);
  assert.equal(ids.length, 2);
  assert.ok(ids.includes('5101'));
  assert.ok(ids.includes('5102'));
});

// ---------- B. TREE & SNAPSHOT COMPLETENESS ----------

test('B1: L1-L5 descendants remain visible under Pending/Legacy intermediates and when parent mirrors are missing', () => {
  const now = Date.now();
  const root = makeUser('100'); // intentionally empty parent mirror!
  const l1 = makeUser('101', { referralData: { referredBy: '100', verified: false, status: 'pending', referrals: [] } });
  const l2 = makeUser('102', { referralData: { referredBy: '101', verified: false, status: 'legacy_unconfirmed', referrals: [] } });
  const l3 = makeUser('103', { referralData: { referredBy: '102', verified: true, status: 'verified', verifiedAt: now, mandatoryTasks: makeConfirmedTasks(now), referrals: [] } });
  const l4 = makeUser('104', { referralData: { referredBy: '103', verified: true, status: 'verified', verifiedAt: now, mandatoryTasks: makeConfirmedTasks(now), referrals: [] } });
  const l5 = makeUser('105', { referralData: { referredBy: '104', verified: true, status: 'verified', verifiedAt: now, mandatoryTasks: makeConfirmedTasks(now), referrals: [] } });
  // Suspended intermediate keeps traversal semantics unchanged (blocks descendants below suspended account)
  const l1Susp = makeUser('111', { status: 'suspended', referralData: { referredBy: '100', verified: false, status: 'pending', referrals: [] } });
  const l2Hidden = makeUser('112', { referralData: { referredBy: '111', verified: true, status: 'verified', verifiedAt: now, mandatoryTasks: makeConfirmedTasks(now), referrals: [] } });

  const graph = buildReferralGraph([root, l1, l2, l3, l4, l5, l1Susp, l2Hidden]);
  const tree = buildReferralTreeForUser('100', graph);

  assert.equal(tree.allLevels[1].length, 2); // 101 + 111
  assert.equal(tree.allLevels[2].map((m) => m._internalId).join(','), '102');
  assert.equal(tree.allLevels[3].map((m) => m._internalId).join(','), '103');
  assert.equal(tree.allLevels[4].map((m) => m._internalId).join(','), '104');
  assert.equal(tree.allLevels[5].map((m) => m._internalId).join(','), '105');
  assert.equal(tree.totalVerifiedReferrals, 3); // 103, 104, 105
  assert.equal(tree.verifiedDirectReferralCount, 0);
  assert.equal(tree.pendingDirectReferralCount, 2);
});

test('B2: >650 users dashboard load does not silently truncate below MAX_REFERRAL_SUBTREE_USERS=850', async () => {
  const now = Date.now();
  const users = [makeUser('70000')];
  const index = ['70000'];
  for (let i = 1; i <= 700; i++) {
    const uid = String(70000 + i);
    const parentId = i <= 5 ? '70000' : String(70000 + ((i - 1) % 5) + 1);
    users.push(makeUser(uid, {
      referralData: {
        referredBy: parentId,
        verified: true,
        status: 'verified',
        verifiedAt: now,
        mandatoryTasks: makeConfirmedTasks(now),
        referrals: []
      }
    }));
    index.push(uid);
  }
  const kv = createSharedKV({
    'zenivora:tasks:config': DEFAULT_TASKS,
    'zenivora:users:index': index,
    ...Object.fromEntries(users.map((u) => [`zenivora:user:${u.userId}`, u]))
  });
  const env = makeEnv(kv);
  const initData = signInitData({ id: 70000, username: 'root700', first_name: 'Root' });
  const res = await worker.fetch(new Request('https://zenivora.example.com/api/referrals/dashboard?userId=70000', {
    headers: { 'X-Telegram-Init-Data': initData }
  }), env);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.summary.totalVerifiedReferrals, 700);
  assert.equal(data.summary.lifetimeTotalReferrals, 700);
  assert.notEqual(data.referralGraphPartial, true);
});

test('B3: scheduled snapshot rebuild scans unindexed users even when index has >= 50 users', async () => {
  const now = Date.now();
  const seed = { 'zenivora:tasks:config': DEFAULT_TASKS };
  const index = [];
  for (let i = 1; i <= 55; i++) {
    const uid = String(90000 + i);
    index.push(uid);
    seed[`zenivora:user:${uid}`] = makeUser(uid);
  }
  // Unindexed user present directly under zenivora:user:*
  seed['zenivora:user:99999'] = makeUser('99999', {
    referralData: {
      referredBy: '90001',
      verified: true,
      status: 'verified',
      verifiedAt: now,
      mandatoryTasks: makeConfirmedTasks(now),
      referrals: []
    }
  });
  seed['zenivora:users:index'] = index;

  const kv = createSharedKV(seed);
  const env = makeEnv(kv);

  // Trigger scheduled snapshot rebuild and await ctx.waitUntil promises
  for (let tick = 0; tick < 3; tick++) {
    const pending = [];
    await worker.scheduled({ cron: '*/5 * * * *' }, env, { waitUntil(p) { pending.push(p); } });
    await Promise.all(pending);
  }

  const snapRaw = await kv.get('zenivora:referrals:graph:v1');
  assert.ok(snapRaw, 'Snapshot should exist after scheduled rebuild');
  const snap = JSON.parse(snapRaw);
  const snapIds = new Set((snap.users || []).map((u) => String(u.userId)));
  assert.ok(snapIds.has('99999'), 'Unindexed user 99999 must be included even when index has >= 50 users');
  assert.equal(snapIds.size, snap.users.length, 'Snapshot must contain no duplicate user entries');
});

// ---------- C. MEMBERSHIP VERIFICATION & PENDING RECOVERY ----------

test('C1: restricted preserves is_member across evaluator, verifyMandatoryReferralMembership, and adminResolveFlaggedReferral', () => {
  const restrictedMember = evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'restricted', is_member: true } }, true, 200);
  assert.equal(restrictedMember.ok, true);
  assert.equal(restrictedMember.joined, true);
  assert.equal(restrictedMember.is_member, true);

  const restrictedLeft = evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'restricted', is_member: false } }, true, 200);
  assert.equal(restrictedLeft.ok, true);
  assert.equal(restrictedLeft.joined, false);
  assert.equal(restrictedLeft.is_member, false);

  // Retryable errors never report NOT_JOINED
  for (const [payload, httpOk, httpStatus] of [
    [{ ok: false, error_code: 429, description: 'Too Many Requests' }, false, 429],
    [{ ok: false, error_code: 502, description: 'Bad Gateway' }, false, 502],
    [{ ok: true, result: { status: 'unexpected_unknown_state' } }, true, 200]
  ]) {
    const out = evaluateTelegramChatMemberResponse(payload, httpOk, httpStatus);
    assert.equal(out.ok, false);
    assert.notEqual(out.error, 'NOT_JOINED');
  }

  // Partial join with restricted(is_member:true) saves is_member=true on channel task
  const parent = makeUser('2000');
  const child = makeUser('2001', { referralData: { referredBy: '2000', verified: false, status: 'pending', referrals: [] } });
  const partialRes = verifyMandatoryReferralMembership(parent, child, {
    channel: { ok: true, joined: true, status: 'restricted', telegramStatus: 'restricted', is_member: true, checkedAt: 100 },
    group: { ok: true, joined: false, status: 'left', telegramStatus: 'left', checkedAt: 100 }
  }, { now: 100 });
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.verified, false);
  assert.equal(child.referralData.mandatoryTasks.channel.is_member, true);

  // Completing both joins with restricted(is_member:true) verifies and preserves is_member
  const fullRes = verifyMandatoryReferralMembership(parent, child, {
    channel: { ok: true, joined: true, status: 'restricted', telegramStatus: 'restricted', is_member: true, checkedAt: 200 },
    group: { ok: true, joined: true, status: 'member', telegramStatus: 'member', checkedAt: 200 }
  }, { now: 200 });
  assert.equal(fullRes.verified, true);
  assert.equal(child.referralData.mandatoryTasks.channel.is_member, true);
  assert.equal(parent.giftPacksAvailable, 1);

  // Admin reject syncs ALL duplicate mirror entries without awarding extra packs
  parent.referralData.referrals.push({ userId: '2001', verified: true, status: 'verified', verifiedAt: 200 });
  const rejRes = adminResolveFlaggedReferral(parent, child, 'reject', { adminId: ADMIN_ID, reason: 'fraud test', now: 300 });
  assert.equal(rejRes.ok, true);
  assert.equal(parent.referralData.referrals.length, 1);
  assert.equal(parent.referralData.referrals[0].status, 'rejected_risk');
  assert.equal(parent.referralData.referrals[0].verified, false);
  assert.equal(parent.giftPacksAvailable, 1);
});

test('C2: downgrade to reverification_required and recovery sync all parent mirrors with zero duplicate Gift Packs', () => {
  const parent = makeUser('3000');
  const child = makeUser('3001', { referralData: { referredBy: '3000', verified: false, status: 'pending', referrals: [] } });
  const v1 = verifyMandatoryReferralMembership(parent, child, makeVerifiedMembership('member', 'member'), { now: 100 });
  assert.equal(v1.verified, true);
  assert.equal(parent.giftPacksAvailable, 1);

  // Inject duplicate stale verified mirror entry
  parent.referralData.referrals.push({ userId: '3001', verified: true, status: 'verified', verifiedAt: 100 });

  // Leave group -> downgrade child AND all parent mirror entries
  const leftRes = verifyMandatoryReferralMembership(parent, child, {
    channel: { ok: true, joined: true, status: 'member', telegramStatus: 'member', checkedAt: 200 },
    group: { ok: true, joined: false, status: 'left', telegramStatus: 'left', checkedAt: 200 }
  }, { now: 200 });
  assert.equal(leftRes.reverificationRequired, true);
  assert.equal(child.referralData.status, 'reverification_required');
  assert.equal(child.referralData.commissionEligible, false);
  assert.equal(parent.referralData.referrals.length, 1);
  assert.equal(parent.referralData.referrals[0].status, 'reverification_required');
  assert.equal(parent.referralData.referrals[0].commissionEligible, false);
  assert.equal(parent.referralData.referrals[0].verified, Boolean(child.referralData.verified));

  // Rejoin both -> recover without second Gift Pack
  const recRes = verifyMandatoryReferralMembership(parent, child, makeVerifiedMembership('member', 'member'), { now: 300 });
  assert.equal(recRes.verified, true);
  assert.equal(parent.referralData.referrals.length, 1);
  assert.equal(parent.referralData.referrals[0].status, 'verified');
  assert.equal(parent.referralData.referrals[0].verified, true);
  assert.equal(parent.giftPacksAvailable, 1);
});

// ---------- D. STRICT COUNTING & STANDARDIZED SEMANTICS ----------

test('D1: selectBestReferralEntry and countStrictVerifiedDirectReferrals enforce strict exclusions and duplicate safety', () => {
  const now = Date.now();
  const picked = selectBestReferralEntry([
    { userId: '2', verified: true, status: 'verified' },
    { userId: '2', verified: false, status: 'rejected_risk', rejected: true }
  ], '2');
  assert.equal(picked.status, 'rejected_risk');

  const parent = makeUser('4000', {
    referralData: {
      referredBy: null,
      referrals: [
        { userId: '4001', verified: true, status: 'verified' }, // valid
        { userId: '4002', verified: true, status: 'verified' }, // held by commissionHold
        { userId: '4003', verified: true, status: 'verified' }, // requiresAdditionalCaptcha w/o captchaVerified
        { userId: '4004', verified: true, status: 'legacy_unconfirmed' }, // legacy_unconfirmed
        { userId: '4005', verified: true, status: 'verified' },
        { userId: '4005', verified: false, status: 'reverification_required' } // duplicate mirror conflict
      ]
    }
  });
  const users = [
    parent,
    makeUser('4001', { referralData: { referredBy: '4000', verified: true, status: 'verified', mandatoryTasks: makeConfirmedTasks(now) } }),
    makeUser('4002', { referralData: { referredBy: '4000', verified: true, status: 'verified', commissionHold: true, mandatoryTasks: makeConfirmedTasks(now) } }),
    makeUser('4003', { referralData: { referredBy: '4000', verified: true, status: 'verified', mandatoryTasks: makeConfirmedTasks(now) }, security: { requiresAdditionalCaptcha: true, captchaVerified: false } }),
    makeUser('4004', { referralData: { referredBy: '4000', verified: true, status: 'legacy_unconfirmed', mandatoryTasks: makeConfirmedTasks(now) } }),
    makeUser('4005', { referralData: { referredBy: '4000', verified: true, status: 'verified', mandatoryTasks: makeConfirmedTasks(now) } }),
    // L2 under 4001 must NOT count toward direct L1 milestone count
    makeUser('4006', { referralData: { referredBy: '4001', verified: true, status: 'verified', mandatoryTasks: makeConfirmedTasks(now) } })
  ];
  assert.equal(countStrictVerifiedDirectReferrals('4000', users), 1);
});

test('D2: /api/admin/referrals counts unique canonical relationships and /api/admin/referrals/audit checks L1-L5 & mirror status drift', async () => {
  const now = Date.now();
  const u1 = makeUser('6001', {
    totalReferrals: 3, // legitimate L1+L2+L3 verified total
    referralData: {
      referredBy: null,
      referrals: [{ userId: '6002', verified: true, status: 'verified', verifiedAt: now }]
    }
  });
  const u2 = makeUser('6002', {
    totalReferrals: 2,
    referralData: {
      referredBy: '6001',
      verified: true,
      status: 'verified',
      verifiedAt: now,
      mandatoryTasks: makeConfirmedTasks(now),
      referrals: [{ userId: '6003', verified: true, status: 'verified', verifiedAt: now }]
    }
  });
  const u3 = makeUser('6003', {
    totalReferrals: 1,
    referralData: {
      referredBy: '6002',
      verified: true,
      status: 'verified',
      verifiedAt: now,
      mandatoryTasks: makeConfirmedTasks(now),
      referrals: [{ userId: '6004', verified: true, status: 'verified', verifiedAt: now }]
    }
  });
  const u4 = makeUser('6004', {
    referralData: {
      referredBy: '6003',
      verified: true,
      status: 'verified',
      verifiedAt: now,
      mandatoryTasks: makeConfirmedTasks(now),
      referrals: []
    }
  });

  const kv = createSharedKV({
    'zenivora:tasks:config': DEFAULT_TASKS,
    'zenivora:users:index': ['6001', '6002', '6003', '6004'],
    'zenivora:user:6001': u1,
    'zenivora:user:6002': u2,
    'zenivora:user:6003': u3,
    'zenivora:user:6004': u4
  });
  const env = makeEnv(kv);

  const adminRefRes = await worker.fetch(new Request('https://zenivora.example.com/api/admin/referrals', {
    headers: { 'X-Admin-Secret': TEST_ADMIN_SECRET }
  }), env);
  assert.equal(adminRefRes.status, 200);
  const adminRef = await adminRefRes.json();
  // Unique canonical relationships: ONLY 3 edges (6002, 6003, 6004), NOT 6 tree slots!
  assert.equal(adminRef.stats.countingGrain, 'unique_canonical_relationships');
  assert.equal(adminRef.stats.lifetimeTotalReferrals, 3);
  assert.equal(adminRef.stats.totalVerifiedReferrals, 3);
  assert.equal(adminRef.stats.networkSlotTotals.lifetimeSlots, 6);
  assert.equal(adminRef.stats.networkSlotTotals.totalVerifiedSlots, 6);

  const auditRes = await worker.fetch(new Request('https://zenivora.example.com/api/admin/referrals/audit', {
    headers: { 'X-Admin-Secret': TEST_ADMIN_SECRET }
  }), env);
  assert.equal(auditRes.status, 200);
  const auditJson = await auditRes.json();
  assert.equal(auditJson.financialRiskSummary.countMismatchUsers, 0);
  assert.equal(auditJson.categories.inconsistentParentChild.count, 0);

  // Local auditReferralRecords matches
  const localAudit = auditReferralRecords([u1, u2, u3, u4]);
  assert.equal(localAudit.countMismatches.length, 0);

  // Standardized fields on /api/admin/users
  const usersRes = await worker.fetch(new Request('https://zenivora.example.com/api/admin/users?page=1&limit=5', {
    headers: { 'X-Admin-Secret': TEST_ADMIN_SECRET }
  }), env);
  const usersJson = await usersRes.json();
  const row6001 = usersJson.users.find((u) => u.userId === '6001');
  assert.ok(row6001);
  assert.equal(row6001.verifiedDirectReferralCount, 1);
  assert.equal(row6001.totalVerifiedReferrals, 3);
});

// ---------- E. FINANCIAL SAFETY ----------

test('E1: existing commission rates (10/5/3/2/1), duplicate protection, and withdrawal rules remain intact', () => {
  assert.deepEqual(DEFAULT_REFERRAL_RATES, { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 });

  const now = Date.now();
  const parent = makeUser('7001');
  const child = makeUser('7002', {
    deposits: [{ id: 'DEP_1', userId: '7002', amount: 10, status: 'Completed', credited: true, createdAt: now }],
    referralData: {
      referredBy: '7001',
      verified: true,
      status: 'verified',
      commissionEligible: true,
      verifiedAt: now,
      mandatoryTasks: makeConfirmedTasks(now),
      referrals: []
    }
  });
  const pendingChild = makeUser('7003', {
    referralData: { referredBy: '7001', verified: false, status: 'pending', referrals: [] }
  });
  const usersById = new Map([['7001', parent], ['7002', child], ['7003', pendingChild]]);
  const firstCredit = creditReferralCommissionsForTransaction(child.userId, 10, 'DEP_1', usersById, { referralRates: DEFAULT_REFERRAL_RATES }, { now });
  const dupCredit = creditReferralCommissionsForTransaction(child.userId, 10, 'DEP_1', usersById, { referralRates: DEFAULT_REFERRAL_RATES }, { now });
  assert.equal(firstCredit.totalCredited, 1);
  assert.equal(dupCredit.totalCredited, 0);
  assert.equal(parent.balance, 1);

  // Pending/unconfirmed referral does NOT unlock withdrawals
  const elig = getWithdrawalEligibility(pendingChild, []);
  assert.equal(elig.hasQualifiedDeposit, false);
  assert.equal(elig.withdrawalUnlocked, false);
});

// ---------- F. FRONTEND RACE GUARD ----------

test('F1: index.html guards verification status fetches with epoch/sequence checks and promise-ref cleanup', () => {
  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(html, /let _referralVerifyEpoch = 0;/);
  assert.match(html, /let _lastAuthoritativeLiveRvAt = 0;/);
  assert.match(html, /if \(reqSeq !== _referralStatusReqSeq \|\| reqEpoch !== _referralVerifyEpoch\) return;/);
  assert.match(html, /if \(_referralStatusFetchInFlight === myPromise\)/);
  assert.match(html, /Unique Total:/);
});
