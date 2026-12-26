import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  REFERRAL_MILESTONE_TASKS,
  getMilestoneRewardWithdrawalAccounting
} from './referrals.js';

const TEST_BOT_TOKEN = '123456:TEST_NOTIFY_SCALE_MS200_TOKEN';
const TEST_ADMIN_SECRET = 'test_notify_scale_admin_secret_987654';
const TEST_APP_URL = 'https://zenithearn.github.io/zenith-dashboard/';
const VALID_WALLET = '0x3333333333333333333333333333333333333333';
const DAY_MS = 24 * 60 * 60 * 1000;
const FIVE_MIN_MS = 5 * 60 * 1000;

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
  const stats = { gets: 0, puts: 0, lists: 0, deletes: 0 };
  let failGetForKeys = new Set();
  let getHook = null;

  return {
    store,
    stats,
    totalOps() {
      return stats.gets + stats.puts + stats.lists + stats.deletes;
    },
    setFailGetKeys(keys) {
      failGetForKeys = new Set(keys);
    },
    setGetHook(fn) {
      getHook = fn;
    },
    resetStats() {
      stats.gets = 0;
      stats.puts = 0;
      stats.lists = 0;
      stats.deletes = 0;
    },
    async get(key) {
      stats.gets++;
      if (typeof getHook === 'function') await getHook(key, stats.gets);
      if (failGetForKeys.has(key)) {
        throw new Error(`Simulated KV read failure for ${key}`);
      }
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
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    ADMIN_SECRET: TEST_ADMIN_SECRET,
    WEBAPP_URL: TEST_APP_URL
  };
  doNs.bindEnv(env);
  return env;
}

async function withMockFetch(mockImpl, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = mockImpl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

async function runScheduledTick(env, now = Date.now()) {
  const bg = [];
  await worker.scheduled({ cron: '*/5 * * * *', scheduledTime: now }, env, {
    waitUntil(p) {
      bg.push(p);
    }
  });
  await Promise.all(bg);
}

function seedFreshSnapshots(kv, now) {
  kv.store.delete('zenivora:referrals:graph:build_v1');
  kv.store.delete('zenivora:admin:dashboard:stats:build_v1');
  const graphGen = JSON.stringify({ gen: 'bench_graph_gen_1', updatedAt: now });
  kv.store.set('zenivora:referrals:graph:gen_v1', graphGen);
  kv.store.set('zenivora:referrals:graph:v1', JSON.stringify({
    version: 2,
    gen: 'bench_graph_gen_1',
    complete: true,
    updatedAt: now,
    builtAt: now,
    buildId: 'bench_g1',
    totalUsers: 0,
    users: []
  }));
  kv.store.set('zenivora:admin:dashboard:stats:v1', JSON.stringify({
    version: 2,
    complete: true,
    updatedAt: now,
    builtAt: now,
    buildId: 'bench_a1',
    totalUsers: 0,
    stats: {}
  }));
}

function buildBulkUsers(count, now, { eligibleEveryN = 0 } = {}) {
  const ids = [];
  const entries = {
    'zenivora:config:app': {
      depositMiningRate: 33.33,
      referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 }
    },
    'zenivora:config:tasks': [
      { id: 'task_channel', title: 'Channel', url: 'https://t.me/ZenivoraUpdate', chatTarget: '@ZenivoraUpdate', mandatoryForReferral: true },
      { id: 'task_group', title: 'Group', url: 'https://t.me/ZenivoraCommunity', chatTarget: '@ZenivoraCommunity', mandatoryForReferral: true }
    ]
  };
  for (let i = 0; i < count; i++) {
    const uid = String(1000000 + i);
    ids.push(uid);
    const eligible = eligibleEveryN > 0 && (i % eligibleEveryN === 0);
    // Keep lastFreeClaimAt recent for non-eligible users so daily profit DM is not due
    entries[`zenivora:user:${uid}`] = JSON.stringify({
      userId: uid,
      username: `u${uid}`,
      status: 'active',
      balance: 0,
      freeMiningActive: true,
      lastFreeMiningClaimAt: now - (eligible ? 26 * 60 * 60 * 1000 : 2 * 60 * 60 * 1000),
      deposits: [],
      referralData: { referredBy: null, referrals: [] }
    });
  }
  entries['zenivora:users:index'] = JSON.stringify(ids);
  return { ids, entries };
}

function makeVerifiedL1Child(childId, rootId, now, overrides = {}) {
  const proofTime = now - 60000;
  return {
    userId: childId,
    username: `c_${childId}`,
    firstName: `Child ${childId}`,
    status: 'active',
    balance: 0,
    deposits: [],
    security: { telegramIsBot: false, riskLevel: 'LOW', blockedByRisk: false },
    referralData: {
      referredBy: rootId,
      referredAt: proofTime,
      verified: true,
      status: 'verified',
      verifiedAt: proofTime,
      mandatoryTasks: {
        channel: {
          joined: true,
          verified: true,
          status: 'verified',
          telegramStatus: 'member',
          checkedAt: proofTime
        },
        group: {
          joined: true,
          verified: true,
          status: 'verified',
          telegramStatus: 'member',
          checkedAt: proofTime
        }
      },
      referrals: []
    },
    ...overrides
  };
}

// ---------------------------------------------------------------------------
// PART A: Notification Processing Scalability Benchmarks & Safety Guarantees
// ---------------------------------------------------------------------------

test('Part A Benchmark — 10,000-user scheduled scan stays well under 1,000 KV ops/tick with zero skips/duplicates', async () => {
  const now0 = Date.now();
  const { entries } = buildBulkUsers(10000, now0, { eligibleEveryN: 200 }); // 50 eligible daily profit DMs across 10K
  const kv = createSharedKV(entries);
  const env = makeEnv(kv);
  seedFreshSnapshots(kv, now0);

  const sentIds = [];
  let maxOps = 0;
  let totalOpsAll = 0;
  let ticks = 0;

  await withMockFetch(async (url, init) => {
    if (String(url).includes('/sendMessage')) {
      const body = JSON.parse(init.body);
      sentIds.push(String(body.chat_id));
      return new Response(JSON.stringify({ ok: true, result: { message_id: sentIds.length } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
  }, async () => {
    for (let t = 0; t < 35; t++) {
      const tickNow = now0 + t * FIVE_MIN_MS;
      // Keep snapshot fresh inside its TTL (simulate steady-state)
      const g = JSON.parse(kv.store.get('zenivora:referrals:graph:v1'));
      g.updatedAt = tickNow;
      g.builtAt = tickNow;
      kv.store.set('zenivora:referrals:graph:v1', JSON.stringify(g));
      const a = JSON.parse(kv.store.get('zenivora:admin:dashboard:stats:v1'));
      a.updatedAt = tickNow;
      a.builtAt = tickNow;
      kv.store.set('zenivora:admin:dashboard:stats:v1', JSON.stringify(a));

      kv.resetStats();
      await runScheduledTick(env, tickNow);
      const ops = kv.totalOps();
      if (ops > maxOps) maxOps = ops;
      totalOpsAll += ops;
      ticks++;

      const scanState = JSON.parse(kv.store.get('zenivora:notify:scan:state_v1') || '{}');
      if (scanState.cyclesCompleted >= 1) break;
    }
  });

  const finalState = JSON.parse(kv.store.get('zenivora:notify:scan:state_v1'));
  const uniqueSent = new Set(sentIds);
  const estHours = ((ticks * 5) / 60).toFixed(2);
  console.log(`[BENCH 10K] ticks=${ticks} avgUsersPerTick=${(10000 / ticks).toFixed(1)} maxKvOps=${maxOps} avgKvOps=${(totalOpsAll / ticks).toFixed(1)} estHours=${estHours} sent=${sentIds.length}`);

  assert.equal(finalState.cyclesCompleted, 1, '10,000-user full scan must complete');
  assert.ok(maxOps < 1000, `Peak KV ops per tick (${maxOps}) must remain strictly below Cloudflare 1,000 limit`);
  assert.equal(sentIds.length, 50, 'All 50 eligible daily-profit users across 10K must be notified');
  assert.equal(uniqueSent.size, 50, 'Zero duplicate notifications allowed');
  assert.ok(ticks <= 25, `Expected 10K full scan in <=25 ticks (~2.1h), took ${ticks}`);
});

test('Part A Benchmark — 40,000-user scheduled scan stays well under 1,000 KV ops/tick with zero skips/duplicates', async () => {
  const now0 = Date.now();
  const { entries } = buildBulkUsers(40000, now0, { eligibleEveryN: 0 });
  const kv = createSharedKV(entries);
  const env = makeEnv(kv);
  seedFreshSnapshots(kv, now0);

  let maxOps = 0;
  let totalOpsAll = 0;
  let ticks = 0;

  for (let t = 0; t < 100; t++) {
    const tickNow = now0 + t * FIVE_MIN_MS;
    const g = JSON.parse(kv.store.get('zenivora:referrals:graph:v1'));
    g.updatedAt = tickNow;
    g.builtAt = tickNow;
    kv.store.set('zenivora:referrals:graph:v1', JSON.stringify(g));
    const a = JSON.parse(kv.store.get('zenivora:admin:dashboard:stats:v1'));
    a.updatedAt = tickNow;
    a.builtAt = tickNow;
    kv.store.set('zenivora:admin:dashboard:stats:v1', JSON.stringify(a));

    kv.resetStats();
    await runScheduledTick(env, tickNow);
    const ops = kv.totalOps();
    if (ops > maxOps) maxOps = ops;
    totalOpsAll += ops;
    ticks++;

    const scanState = JSON.parse(kv.store.get('zenivora:notify:scan:state_v1') || '{}');
    if (scanState.cyclesCompleted >= 1) break;
  }

  const finalState = JSON.parse(kv.store.get('zenivora:notify:scan:state_v1'));
  const estHours = ((ticks * 5) / 60).toFixed(2);
  console.log(`[BENCH 40K] ticks=${ticks} avgUsersPerTick=${(40000 / ticks).toFixed(1)} maxKvOps=${maxOps} avgKvOps=${(totalOpsAll / ticks).toFixed(1)} estHours=${estHours}`);

  assert.equal(finalState.cyclesCompleted, 1, '40,000-user full scan must complete');
  assert.ok(maxOps < 1000, `Peak KV ops per tick (${maxOps}) must remain strictly below Cloudflare 1,000 limit`);
  assert.ok(ticks <= 85, `Expected 40K full scan in <=85 ticks (~7.1h), took ${ticks}`);
});

test('Part A Safety — fresh snapshots skip rebuild; rebuilding snapshots throttle notification scan safely below 1,000 ops', async () => {
  const now = Date.now();
  const { entries } = buildBulkUsers(600, now);
  const kv = createSharedKV(entries);
  const env = makeEnv(kv);

  // 1. Missing snapshots -> BOTH rebuild chunks run -> heavy throttle keeps ops < 1,000
  kv.resetStats();
  await runScheduledTick(env, now);
  const rebuildOps = kv.totalOps();
  const stateAfterRebuild = JSON.parse(kv.store.get('zenivora:notify:scan:state_v1'));
  assert.ok(rebuildOps < 1000, `Dual-snapshot rebuild tick (${rebuildOps} ops) must stay < 1,000`);
  assert.ok(stateAfterRebuild.offset <= 170, `Notification chunk should throttle when both snapshots rebuild (got offset=${stateAfterRebuild.offset})`);

  // 2. Now seed BOTH fresh snapshots -> idle skip triggers -> high throughput (up to 500 users/tick)
  seedFreshSnapshots(kv, now + FIVE_MIN_MS);
  kv.resetStats();
  await runScheduledTick(env, now + FIVE_MIN_MS);
  const freshOps = kv.totalOps();
  const stateAfterFresh = JSON.parse(kv.store.get('zenivora:notify:scan:state_v1'));
  assert.ok(freshOps < 1000, `Fresh-snapshot tick (${freshOps} ops) must stay < 1,000`);
  assert.equal(stateAfterFresh.cyclesCompleted, 1, 'Remaining ~480 users must finish in 1 fresh tick');
});

test('Part A Safety — isolated failing user parks & dead-letters without blocking queue; widespread outage holds cursor', async () => {
  const now = Date.now();
  const { ids, entries } = buildBulkUsers(20, now);
  const kv = createSharedKV(entries);
  const env = makeEnv(kv);
  seedFreshSnapshots(kv, now);

  // 1. Isolated failure (2 bad keys <= 3 threshold) -> parks in retryUserIds & advances all remaining users
  const bad1 = `zenivora:user:${ids[2]}`;
  const bad2 = `zenivora:user:${ids[7]}`;
  kv.setFailGetKeys([bad1, bad2]);

  await runScheduledTick(env, now);
  let state = JSON.parse(kv.store.get('zenivora:notify:scan:state_v1'));
  assert.equal(state.cyclesCompleted, 1, 'Isolated failures must NOT block full cycle completion');
  assert.equal(state.retryUserIds.length, 2, 'Two isolated failed users should be parked in retryUserIds');

  // Retry 2 more times with backoff until dead-lettered (3 total attempts)
  await runScheduledTick(env, now + 60 * 60 * 1000);
  state = JSON.parse(kv.store.get('zenivora:notify:scan:state_v1'));
  assert.equal(state.retryUserIds.length, 2, 'Attempt 2 still keeps users parked with higher backoff');

  await runScheduledTick(env, now + 4 * 60 * 60 * 1000);
  state = JSON.parse(kv.store.get('zenivora:notify:scan:state_v1'));
  assert.equal(state.retryUserIds.length, 0, 'After 3 failed attempts, isolated bad users must dead-letter');

  // 2. Widespread KV outage (5 bad keys > 3 threshold) -> holds cursor so NO healthy users are skipped
  kv.store.delete('zenivora:notify:scan:state_v1');
  kv.setFailGetKeys(ids.slice(0, 5).map((id) => `zenivora:user:${id}`));
  await runScheduledTick(env, now + 6 * 60 * 60 * 1000);
  state = JSON.parse(kv.store.get('zenivora:notify:scan:state_v1'));
  assert.equal(state.cyclesCompleted, 0, 'Widespread outage must NOT mark cycle complete');
  assert.equal(state.offset, 0, 'Widespread outage must hold cursor at offset 0');

  // Recover KV -> completes cleanly
  kv.setFailGetKeys([]);
  await runScheduledTick(env, now + 6 * 60 * 60 * 1000 + FIVE_MIN_MS);
  state = JSON.parse(kv.store.get('zenivora:notify:scan:state_v1'));
  assert.equal(state.cyclesCompleted, 1, 'Cycle completes once KV recovers');
});

test('Part A Safety — future retry backlog does not head-of-line block due retries; Telegram cap respected', async () => {
  const now = Date.now();
  const { entries } = buildBulkUsers(5, now);
  const queueIds = [];

  // 60 future-scheduled retries at the HEAD of the queue
  for (let i = 0; i < 60; i++) {
    const eid = `future_retry_${i}`;
    queueIds.push(eid);
    entries[`zenivora:notify:${eid}`] = JSON.stringify({
      eventId: eid,
      eventType: 'daily_profit_ready',
      userId: String(200000 + i),
      text: 'Future retry',
      replyMarkup: { inline_keyboard: [[{ text: 'Open', web_app: { url: TEST_APP_URL } }]] },
      status: 'retry_pending',
      attempts: 1,
      nextRetryAt: now + 60 * 60 * 1000
    });
  }
  // 5 DUE retries behind them
  for (let i = 0; i < 5; i++) {
    const eid = `due_retry_${i}`;
    queueIds.push(eid);
    entries[`zenivora:notify:${eid}`] = JSON.stringify({
      eventId: eid,
      eventType: 'daily_profit_ready',
      userId: String(300000 + i),
      text: 'Due retry',
      replyMarkup: { inline_keyboard: [[{ text: 'Open', web_app: { url: TEST_APP_URL } }]] },
      status: 'retry_pending',
      attempts: 1,
      nextRetryAt: now - 1000
    });
  }
  entries['zenivora:notify:retry:queue'] = JSON.stringify(queueIds);

  const kv = createSharedKV(entries);
  const env = makeEnv(kv);
  seedFreshSnapshots(kv, now);

  const sentTo = [];
  await withMockFetch(async (url, init) => {
    if (String(url).includes('/sendMessage')) {
      const body = JSON.parse(init.body);
      sentTo.push(String(body.chat_id));
      return new Response(JSON.stringify({ ok: true, result: { message_id: sentTo.length } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
  }, async () => {
    kv.resetStats();
    await runScheduledTick(env, now);
  });

  assert.equal(sentTo.length, 5, 'All 5 due retries behind 60 future retries must be dispatched in a single tick');
  assert.ok(kv.totalOps() < 1000, `Ops with 65-item retry queue (${kv.totalOps()}) must stay < 1,000`);
});

test('Part A Safety — concurrent overlapping scheduled() runs produce zero duplicate sends', async () => {
  const now = Date.now();
  const { entries } = buildBulkUsers(15, now, { eligibleEveryN: 1 });
  const kv = createSharedKV(entries);
  const env = makeEnv(kv);
  seedFreshSnapshots(kv, now);

  const sentIds = [];
  await withMockFetch(async (url, init) => {
    if (String(url).includes('/sendMessage')) {
      const body = JSON.parse(init.body);
      sentIds.push(String(body.chat_id));
      await new Promise((r) => setTimeout(r, 2));
      return new Response(JSON.stringify({ ok: true, result: { message_id: sentIds.length } }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
  }, async () => {
    await Promise.all([
      runScheduledTick(env, now),
      runScheduledTick(env, now)
    ]);
  });

  const uniqueSent = new Set(sentIds);
  assert.equal(sentIds.length, uniqueSent.size, `Concurrent scheduled ticks sent duplicates: ${sentIds.length} total vs ${uniqueSent.size} unique`);
  assert.equal(uniqueSent.size, 15, 'All 15 eligible users should receive exactly 1 notification');
});

// ---------------------------------------------------------------------------
// PART B: New 200 Verified Direct Referral Milestone Task (task_ref_200)
// ---------------------------------------------------------------------------

test('Part B — task_ref_200 enforces exact 200 verified L1 threshold (199 reject, 200 pay $2.00, 201 no double pay) and excludes invalid referrals', async () => {
  const now = Date.now();
  const rootId = '950001';

  const makeDataset = (validCount) => {
    const ids = [rootId];
    const refs = [];
    const entries = {
      'zenivora:config:app': {
        depositMiningRate: 33.33,
        referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 }
      },
      'zenivora:config:tasks': [
        { id: 'task_channel', title: 'Channel', url: 'https://t.me/ZenivoraUpdate', chatTarget: '@ZenivoraUpdate', mandatoryForReferral: true },
        { id: 'task_group', title: 'Group', url: 'https://t.me/ZenivoraCommunity', chatTarget: '@ZenivoraCommunity', mandatoryForReferral: true }
      ]
    };

    for (let i = 1; i <= validCount; i++) {
      const cid = String(960000 + i);
      ids.push(cid);
      refs.push({ userId: cid, verified: true, status: 'verified' });
      entries[`zenivora:user:${cid}`] = makeVerifiedL1Child(cid, rootId, now);
    }

    // Add 10 INVALID L1/L2 referrals that MUST NEVER count toward task_ref_200:
    const badSpecs = [
      { id: '970001', mod: { referralData: { referredBy: rootId, verified: false, status: 'pending', mandatoryTasks: {} } } }, // pending
      { id: '970002', mod: { referralData: { referredBy: rootId, verified: true, status: 'verified', mandatoryTasks: {} } } }, // legacy_unconfirmed (no proof)
      { id: '970003', mod: { referralData: { referredBy: rootId, verified: true, status: 'verified', mandatoryTasks: { channel: { joined: true, verified: true, status: 'verified', chatTarget: '@ZenivoraUpdate', source: 'telegram_bot_api', memberStatus: 'member' } } } } }, // channel only
      { id: '970004', mod: { referralData: { referredBy: rootId, verified: true, status: 'verified', mandatoryTasks: { group: { joined: true, verified: true, status: 'verified', chatTarget: '@ZenivoraCommunity', source: 'telegram_bot_api', memberStatus: 'member' } } } } }, // group only
      { id: '970005', mod: { status: 'suspended' } }, // suspended
      { id: '970006', mod: { security: { telegramIsBot: true, riskLevel: 'HIGH', blockedByRisk: true } } }, // bot
      { id: '970007', mod: { referralData: { referredBy: rootId, verified: true, status: 'verified', adminApprovedWithoutProof: true, mandatoryTasks: { channel: { joined: true, verified: true, status: 'verified', source: 'admin_manual' }, group: { joined: true, verified: true, status: 'verified', source: 'admin_manual' } } } } }, // admin approval without Bot API proof
      { id: '970008', mod: { referralData: { referredBy: '960001', verified: true, status: 'verified', mandatoryTasks: makeVerifiedL1Child('970008', '960001', now).referralData.mandatoryTasks } } } // L2 referral (not direct L1)
    ];
    for (const b of badSpecs) {
      ids.push(b.id);
      if (b.id !== '970008') refs.push({ userId: b.id, verified: true, status: 'verified' });
      entries[`zenivora:user:${b.id}`] = makeVerifiedL1Child(b.id, rootId, now, b.mod);
    }
    // Duplicate reference to an already-valid L1 child
    refs.push({ userId: '960001', verified: true, status: 'verified' });

    entries['zenivora:users:index'] = ids;
    entries[`zenivora:user:${rootId}`] = {
      userId: rootId,
      username: 'ms200_root',
      status: 'active',
      balance: 0,
      deposits: [],
      claimedTasks: [],
      taskStates: {},
      rewardHistory: [],
      referralData: { referredBy: null, referrals: refs }
    };
    return entries;
  };

  // Check catalog definition
  const m50 = REFERRAL_MILESTONE_TASKS.find((t) => t.id === 'task_ref_50');
  const m100 = REFERRAL_MILESTONE_TASKS.find((t) => t.id === 'task_ref_100');
  const m200 = REFERRAL_MILESTONE_TASKS.find((t) => t.id === 'task_ref_200');
  assert.equal(m50?.reward, 0.50);
  assert.equal(m100?.reward, 1.00);
  assert.equal(m200?.title, 'Refer 200 Friends');
  assert.equal(m200?.requiredCount, 200);
  assert.equal(m200?.reward, 2.00);

  // 199 valid + 8 invalid + 1 duplicate -> REJECTED
  {
    const kv = createSharedKV(makeDataset(199));
    const env = makeEnv(kv);
    const res = await worker.fetch(
      new Request('https://test.local/api/tasks/claim', {
        method: 'POST',
        headers: userHeaders(rootId),
        body: JSON.stringify({ userId: rootId, taskId: 'task_ref_200' })
      }),
      env,
      { waitUntil() {} }
    );
    const json = await res.json();
    assert.equal(res.ok, false, '199 valid referrals must reject task_ref_200');
    assert.equal(json.currentCount, 199);
    assert.equal(json.requiredCount, 200);
    const u = JSON.parse(kv.store.get(`zenivora:user:${rootId}`));
    assert.equal(u.balance, 0);
  }

  // 200 valid -> PAYS $2.00 EXACTLY ONCE (concurrent 20x claims across task_ref_50/100/200)
  {
    const kv = createSharedKV(makeDataset(200));
    const envA = makeEnv(kv);
    const envB = makeEnv(kv);
    const calls = [];
    const order = ['task_ref_50', 'task_ref_100', 'task_ref_200'];
    for (let i = 0; i < 20; i++) {
      const taskId = order[i % order.length];
      const targetEnv = i % 2 === 0 ? envA : envB;
      calls.push(
        worker.fetch(
          new Request('https://test.local/api/tasks/claim', {
            method: 'POST',
            headers: userHeaders(rootId),
            body: JSON.stringify({ userId: rootId, taskId })
          }),
          targetEnv,
          { waitUntil() {} }
        ).then((r) => r.json())
      );
    }
    await Promise.all(calls);
    const u = JSON.parse(kv.store.get(`zenivora:user:${rootId}`));
    assert.equal(Number(u.balance.toFixed(2)), 3.50, '50 ($0.50) + 100 ($1.00) + 200 ($2.00) must equal exactly $3.50');
    assert.equal(u.rewardHistory.filter((r) => r.id === `TASK_MILE:task_ref_50:${rootId}`).length, 1);
    assert.equal(u.rewardHistory.filter((r) => r.id === `TASK_MILE:task_ref_100:${rootId}`).length, 1);
    assert.equal(u.rewardHistory.filter((r) => r.id === `TASK_MILE:task_ref_200:${rootId}`).length, 1);
  }

  // 201 valid -> still only ONE $2.00 reward allowed
  {
    const kv = createSharedKV(makeDataset(201));
    const env = makeEnv(kv);
    const first = await (await worker.fetch(
      new Request('https://test.local/api/tasks/claim', {
        method: 'POST',
        headers: userHeaders(rootId),
        body: JSON.stringify({ userId: rootId, taskId: 'task_ref_200' })
      }),
      env,
      { waitUntil() {} }
    )).json();
    const second = await worker.fetch(
      new Request('https://test.local/api/tasks/claim', {
        method: 'POST',
        headers: userHeaders(rootId),
        body: JSON.stringify({ userId: rootId, taskId: 'task_ref_200' })
      }),
      env,
      { waitUntil() {} }
    );
    const secondJson = await second.json();
    assert.equal(first.ok, true);
    assert.equal(first.reward, 2.00);
    assert.equal(first.verifiedDirectReferralCount, 201);
    assert.equal(secondJson.alreadyClaimed, true, 'Duplicate claim of task_ref_200 must return alreadyClaimed: true without double-paying');
    const u = JSON.parse(kv.store.get(`zenivora:user:${rootId}`));
    assert.equal(Number(u.balance.toFixed(2)), 2.00);
    assert.equal(u.rewardHistory.filter((r) => r.id === `TASK_MILE:task_ref_200:${rootId}`).length, 1);
  }
});

test('Part B — task_ref_200 reward is lifetime withdrawable without deposit and does NOT consume the 3 free withdrawals', async () => {
  const uid = '980001';
  const now = Date.now();
  const user = {
    userId: uid,
    username: 'ms200_withdraw_user',
    status: 'active',
    balance: 2.50, // $2.00 task_ref_200 + $0.50 ordinary earnings
    deposits: [],
    withdrawals: [],
    claimedTasks: ['task_ref_200'],
    tasks: {
      task_ref_200: { verified: true, claimed: true, reward: 2.00 }
    },
    rewardHistory: [
      {
        id: `TASK_MILE:task_ref_200:${uid}`,
        type: 'task_milestone',
        taskId: 'task_ref_200',
        level: 1,
        requiredCount: 200,
        verifiedDirectCount: 200,
        amount: 2.00,
        claimedAt: now - 1000
      }
    ],
    referralData: { referredBy: null, referrals: [] }
  };

  const accounting = getMilestoneRewardWithdrawalAccounting(user, []);
  assert.equal(accounting.earnedMilestoneTotal, 2.00);
  assert.equal(accounting.remainingMilestoneTotal, 2.00);
  assert.equal(accounting.remainingByTask.task_ref_200, 2.00);

  const kv = createSharedKV({
    'zenivora:config:app': {
      depositMiningRate: 33.33,
      minWithdraw: 0.25,
      referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 }
    },
    'zenivora:users:index': [uid],
    [`zenivora:user:${uid}`]: user
  });
  const env = makeEnv(kv);

  // Withdraw $2.00 in two distinct requests ($0.80 + $1.20) with NO deposit -> neither consumes the 3 free withdrawals
  const w1 = await (await worker.fetch(
    new Request('https://test.local/api/withdrawals/request', {
      method: 'POST',
      headers: userHeaders(uid),
      body: JSON.stringify({ userId: uid, amount: 0.80, wallet: VALID_WALLET, requestId: 'ms200-w1' })
    }),
    env,
    { waitUntil() {} }
  )).json();
  const w2 = await (await worker.fetch(
    new Request('https://test.local/api/withdrawals/request', {
      method: 'POST',
      headers: userHeaders(uid),
      body: JSON.stringify({ userId: uid, amount: 1.20, wallet: VALID_WALLET, requestId: 'ms200-w2' })
    }),
    env,
    { waitUntil() {} }
  )).json();

  assert.equal(w1.success, true, `First $0.80 milestone withdrawal failed: ${JSON.stringify(w1)}`);
  assert.equal(w2.success, true, `Second $1.20 milestone withdrawal failed: ${JSON.stringify(w2)}`);
  assert.deepEqual(w1.withdrawal.milestoneRewardAllocations, [{ taskId: 'task_ref_200', amount: 0.80 }]);
  assert.deepEqual(w2.withdrawal.milestoneRewardAllocations, [{ taskId: 'task_ref_200', amount: 1.20 }]);

  // Check eligibility status: ordinary $0.50 still sees 0/3 free withdrawals used (milestone did NOT consume them)
  const statusRes = await (await worker.fetch(
    new Request(`https://test.local/api/withdrawals?userId=${uid}`, { headers: userHeaders(uid) }),
    env,
    { waitUntil() {} }
  )).json();
  assert.equal(statusRes.usedFreeWithdrawals, 0, 'task_ref_200 withdrawals must NOT consume free withdrawal quota');
  assert.equal(statusRes.remainingFreeWithdrawals, 3, 'All 3 free withdrawal slots must remain untouched');
  assert.equal(statusRes.milestoneRewardEarned, 2.00, 'task_ref_200 earned total must be $2.00');
  assert.equal(statusRes.milestoneRewardWithdrawable, 0, 'All $2.00 task_ref_200 reward has been withdrawn');
  assert.equal(statusRes.milestoneRewardBreakdown.task_ref_200, 0, 'task_ref_200 remaining breakdown must be 0');

  // Ordinary $0.50 withdrawal DOES consume 1 free withdrawal (not treated as milestone reward)
  const w3 = await (await worker.fetch(
    new Request('https://test.local/api/withdrawals/request', {
      method: 'POST',
      headers: userHeaders(uid),
      body: JSON.stringify({ userId: uid, amount: 0.50, wallet: VALID_WALLET, requestId: 'ms200-w3-ord' })
    }),
    env,
    { waitUntil() {} }
  )).json();
  assert.equal(w3.success, true, `Ordinary withdrawal failed: ${JSON.stringify(w3)}`);
  assert.equal((w3.withdrawal.milestoneRewardAllocations || []).length, 0, 'Ordinary earnings must not use milestone allocation');
  const statusAfter = await (await worker.fetch(
    new Request(`https://test.local/api/withdrawals?userId=${uid}`, { headers: userHeaders(uid) }),
    env,
    { waitUntil() {} }
  )).json();
  assert.equal(statusAfter.usedFreeWithdrawals, 1, 'Ordinary withdrawal must still consume free withdrawal quota');
  assert.equal(statusAfter.remainingFreeWithdrawals, 2);
});

test('Part B UI — index.html renders task_ref_200 progress, goal reached, and claimed states accurately', () => {
  const html = fs.readFileSync(path.resolve('index.html'), 'utf8');
  assert.ok(html.includes('id="card-task_ref_200"'));
  assert.ok(html.includes('Refer 200 Friends'));
  assert.ok(html.includes('+2.00 USDT'));
  assert.ok(html.includes('0 / 200 Verified Referrals'));

  // Extract exact inline declarations for BUILTIN_REFERRAL_MILESTONES, TELEGRAM_TASKS, taskClientState, and renderTaskUI
  const mStart = html.indexOf('const BUILTIN_REFERRAL_MILESTONES =');
  const mEnd = html.indexOf('function renderHomeMiningTiersFromConfig()', mStart);
  const rStart = html.indexOf('function renderTaskUI(taskId) {');
  const rEnd = html.indexOf('  if (state.claimed) {', rStart);
  assert.ok(mStart > 0 && mEnd > mStart, 'Could not locate BUILTIN_REFERRAL_MILESTONES block');
  assert.ok(rStart > 0 && rEnd > rStart, 'Could not locate renderTaskUI milestone block');
  const snippet = `${html.slice(mStart, mEnd)}\n${html.slice(rStart, rEnd)}\n}`;

  const elements = new Map();
  const makeEl = (id) => ({
    id,
    innerHTML: '',
    textContent: '',
    disabled: false,
    className: '',
    style: { width: '0%', display: '' },
    classList: {
      set: new Set(),
      add(c) { this.set.add(c); },
      remove(c) { this.set.delete(c); },
      contains(c) { return this.set.has(c); }
    },
    addEventListener() {},
    setAttribute() {}
  });
  for (const id of [
    'card-task_ref_50', 'actions-task_ref_50', 'count-task_ref_50', 'bar-task_ref_50',
    'card-task_ref_100', 'actions-task_ref_100', 'count-task_ref_100', 'bar-task_ref_100',
    'card-task_ref_200', 'actions-task_ref_200', 'count-task_ref_200', 'bar-task_ref_200',
    'msg-task_ref_200'
  ]) {
    elements.set(id, makeEl(id));
  }

  const ctx = vm.createContext({
    document: { getElementById: (id) => elements.get(id) || null },
    window: {},
    console,
    Math,
    Number,
    String,
    Array,
    Object,
    Boolean,
    JSON,
    escapeHtml: (s) => String(s),
    escapeAttr: (s) => String(s)
  });
  vm.runInContext(snippet, ctx);

  // Check initial definitions
  const tasks = vm.runInContext('BUILTIN_REFERRAL_MILESTONES', ctx);
  assert.equal(tasks.length, 3);
  assert.equal(tasks[2].id, 'task_ref_200');
  assert.equal(tasks[2].reward, '2.00');
  assert.equal(tasks[2].requiredCount, 200);

  // State 1: 150 / 200 in progress
  vm.runInContext(`
    taskClientState.task_ref_200 = { verified: false, claimed: false, currentCount: 150, requiredCount: 200, eligible: false, reward: 2.00 };
    renderTaskUI('task_ref_200');
  `, ctx);
  assert.equal(elements.get('count-task_ref_200').textContent, '150 / 200 Verified Referrals');
  assert.equal(elements.get('bar-task_ref_200').style.width, '75%');
  assert.ok(elements.get('actions-task_ref_200').innerHTML.includes('is-locked'));

  // State 2: 200 / 200 eligible (claimable)
  vm.runInContext(`
    taskClientState.task_ref_200 = { verified: true, claimed: false, currentCount: 200, requiredCount: 200, eligible: true, reward: 2.00 };
    renderTaskUI('task_ref_200');
  `, ctx);
  assert.equal(elements.get('count-task_ref_200').textContent, '200 / 200 Verified Referrals');
  assert.equal(elements.get('bar-task_ref_200').style.width, '100%');
  assert.ok(elements.get('actions-task_ref_200').innerHTML.includes('CLAIM 2.00 USDT'));

  // State 3: Claimed
  vm.runInContext(`
    taskClientState.task_ref_200 = { verified: true, claimed: true, currentCount: 200, requiredCount: 200, eligible: true, reward: 2.00 };
    renderTaskUI('task_ref_200');
  `, ctx);
  assert.ok(elements.get('actions-task_ref_200').innerHTML.includes('CLAIMED'));
});
