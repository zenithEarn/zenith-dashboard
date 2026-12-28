import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import { DEFAULT_REFERRAL_RATES, FREE_LIFETIME_WITHDRAWAL_LIMIT } from './referrals.js';

const TEST_ADMIN_SECRET = 'test-admin-secret-final-policy';

function makeUser(id, overrides = {}) {
  const uid = String(id);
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
    createdAt: 1700000000000 + Number(uid),
    referralData: { referredBy: null, referrals: [] },
    deposits: [],
    withdrawals: [],
    claimedTasks: [],
    rewardHistory: [],
    giftPacksAvailable: 0,
    ...overrides
  };
}

function createPaginatedMemoryKV(seed = {}, { pageSize = 1000, onList = null } = {}) {
  const store = new Map(
    Object.entries(seed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])
  );
  const stats = { listCalls: 0, getCalls: 0, putCalls: 0, deleteCalls: 0 };
  return {
    store,
    stats,
    async get(key, type) {
      stats.getCalls += 1;
      if (!store.has(key)) return null;
      const val = store.get(key);
      if (type === 'json') {
        try { return JSON.parse(val); } catch { return null; }
      }
      return val;
    },
    async put(key, value) {
      stats.putCalls += 1;
      store.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    },
    async delete(key) {
      stats.deleteCalls += 1;
      store.delete(key);
    },
    async list({ prefix = '', limit = 1000, cursor } = {}) {
      stats.listCalls += 1;
      if (typeof onList === 'function') {
        await onList({ prefix, limit, cursor, callNumber: stats.listCalls, store });
      }
      const all = Array.from(store.keys())
        .filter((k) => k.startsWith(prefix))
        .sort();
      const effLimit = Math.min(pageSize, Number(limit) || pageSize);
      const start = cursor ? Number(cursor) : 0;
      const slice = all.slice(start, start + effLimit);
      const nextOffset = start + slice.length;
      const done = nextOffset >= all.length;
      return {
        keys: slice.map((name) => ({ name })),
        list_complete: done,
        cursor: done ? '' : String(nextOffset)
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
    APP_URL: 'https://zenithearn.github.io/zenith-dashboard/'
  };
  doNs.bindEnv(env);
  return env;
}

async function runScheduledTick(env, scheduledTime) {
  const pending = [];
  await worker.scheduled(
    { cron: '*/5 * * * *', scheduledTime },
    env,
    { waitUntil(p) { pending.push(p); } }
  );
  await Promise.allSettled(pending);
}

test('worker.js, _worker.js, server.js, and lib/referrals.js share exact 10/5/3/2/1 defaults and zero free withdrawals', () => {
  const w1 = fs.readFileSync(new URL('../worker.js', import.meta.url));
  const w2 = fs.readFileSync(new URL('../_worker.js', import.meta.url));
  assert.equal(w1.equals(w2), true, 'worker.js and _worker.js must be byte-for-byte identical');

  assert.deepEqual(DEFAULT_REFERRAL_RATES, {
    level1: 10,
    level2: 5,
    level3: 3,
    level4: 2,
    level5: 1
  });
  assert.equal(FREE_LIFETIME_WITHDRAWAL_LIMIT, 0);

  const workerText = w1.toString('utf8');
  const serverText = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
  for (const [label, src] of [['worker.js', workerText], ['server.js', serverText]]) {
    const m = src.match(/const DEFAULT_REFERRAL_RATES = \{([\s\S]*?)\};/);
    assert.ok(m, `${label} must declare DEFAULT_REFERRAL_RATES`);
    assert.match(m[1], /level1:\s*10/);
    assert.match(m[1], /level2:\s*5/);
    assert.match(m[1], /level3:\s*3/);
    assert.match(m[1], /level4:\s*2/);
    assert.match(m[1], /level5:\s*1/);
  }
});

test('Referral graph snapshot paginates cursor-based KV listing beyond 1,000 keys, deduplicates IDs, and handles LIST_READ_ERROR + gen bump', async () => {
  // 1,250 users total: 100 in USER_INDEX_KEY (overlapping with list pages) + 1,150 raw keys
  const totalUsers = 1250;
  const seed = {};
  const indexedIds = [];
  for (let i = 1; i <= totalUsers; i++) {
    const uid = String(100000 + i);
    const parentId = i === 1 ? null : String(100000 + (i - 1 > 5 ? 1 : i - 1));
    seed[`zenivora:user:${uid}`] = makeUser(uid, {
      referralData: {
        referredBy: parentId,
        verifiedAt: parentId ? 1700000001000 + i : null,
        mandatoryTasks: parentId
          ? {
              channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' },
              group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }
            }
          : undefined,
        referrals: []
      }
    });
    if (i <= 100) indexedIds.push(uid);
  }
  seed['zenivora:users:index'] = indexedIds;

  let failSecondListOnce = true;
  const kv = createPaginatedMemoryKV(seed, {
    pageSize: 1000,
    onList({ cursor }) {
      if (cursor === '1000' && failSecondListOnce) {
        failSecondListOnce = false;
        throw new Error('SIMULATED_KV_LIST_TIMEOUT');
      }
    }
  });
  const env = makeEnv(kv);

  let now = 1790000000000;
  // Tick 1: first kv.list page (1,000 keys) -> stays in 'listing' phase with cursor '1000'
  await runScheduledTick(env, now);
  const stateAfterPage1 = await kv.get('zenivora:referrals:graph:build_v1', 'json');
  assert.ok(stateAfterPage1, 'build state must exist after page 1');
  assert.equal(stateAfterPage1.scanPhase, 'listing');
  assert.equal(stateAfterPage1.listComplete, false);
  assert.equal(stateAfterPage1.listCursor, '1000');
  assert.equal(stateAfterPage1.ids.length, 1000, 'overlapping index IDs must be deduplicated');

  // Tick 2: simulated LIST_READ_ERROR on cursor '1000' -> keeps cursor retryable with leaseUntil=0
  now += 60_000;
  await runScheduledTick(env, now);
  const stateAfterErr = await kv.get('zenivora:referrals:graph:build_v1', 'json');
  assert.ok(stateAfterErr);
  assert.equal(stateAfterErr.scanPhase, 'listing');
  assert.equal(stateAfterErr.listComplete, false);
  assert.equal(stateAfterErr.listCursor, '1000');
  assert.equal(stateAfterErr.hadReadError, true);
  assert.equal(stateAfterErr.leaseUntil, 0);

  // Tick 3: retry succeeds -> finishes listing all 1,250 unique IDs and runs first fetch chunk
  now += 60_000;
  await runScheduledTick(env, now);
  const stateAfterPage2 = await kv.get('zenivora:referrals:graph:build_v1', 'json');
  assert.ok(stateAfterPage2);
  assert.equal(stateAfterPage2.scanPhase, 'fetching');
  assert.equal(stateAfterPage2.listComplete, true);
  assert.equal(stateAfterPage2.ids.length, totalUsers);
  assert.equal(new Set(stateAfterPage2.ids).size, totalUsers);

  // Advance fetching chunks until complete snapshot is published
  for (let tick = 0; tick < 12; tick++) {
    const snap = await kv.get('zenivora:referrals:graph:v1', 'json');
    if (snap && snap.complete !== false && Array.isArray(snap.users) && snap.users.length === totalUsers) {
      break;
    }
    now += 60_000;
    await runScheduledTick(env, now);
  }

  const finalSnap = await kv.get('zenivora:referrals:graph:v1', 'json');
  assert.ok(finalSnap, 'complete referral graph snapshot must be published');
  assert.equal(finalSnap.complete, true);
  assert.equal(finalSnap.users.length, totalUsers);
  const snapIds = new Set(finalSnap.users.map((u) => u.userId));
  assert.equal(snapIds.size, totalUsers);
  assert.ok(snapIds.has(String(100000 + totalUsers)), 'key past 1,000 must be included in snapshot');

  // Verify mid-build generation bump discards stale partial build and restarts cleanly
  await kv.put('zenivora:referrals:graph:build_v1', {
    buildId: 'stale-build-id',
    gen: 'old-gen',
    partialKey: 'zenivora:referrals:graph:partial_v1:stale-build-id',
    ids: ['100001'],
    offset: 1,
    scanPhase: 'fetching',
    listCursor: null,
    listComplete: true,
    startedAt: now,
    updatedAt: now,
    leaseOwner: 'other',
    leaseUntil: 0
  });
  await kv.put('zenivora:referrals:graph:partial_v1:stale-build-id', { buildId: 'stale-build-id', gen: 'old-gen', users: [] });
  await kv.put('zenivora:referrals:graph:gen_v1', { gen: 'new-gen', updatedAt: now + 1 });

  now += 60_000;
  await runScheduledTick(env, now);
  const restarted = await kv.get('zenivora:referrals:graph:build_v1', 'json');
  assert.ok(restarted);
  assert.notEqual(restarted.buildId, 'stale-build-id');
  assert.equal(restarted.gen, 'new-gen');
  assert.equal(await kv.get('zenivora:referrals:graph:partial_v1:stale-build-id'), null);
});

test('Worker and Express GET /api/admin/referrals match exactly on L1-L5 chain with no double-counting', async () => {
  const now = 1791000000000;
  const verifiedProof = {
    channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' },
    group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }
  };
  const users = {
    '100001': makeUser('100001', { referralEarnings: 1.5, referralData: { referredBy: null, referrals: [{ userId: '100002', verifiedAt: now, verified: true, status: 'verified' }] } }),
    '100002': makeUser('100002', { referralData: { referredBy: '100001', verifiedAt: now, status: 'verified', mandatoryTasks: verifiedProof, referrals: [{ userId: '100003', verifiedAt: now, verified: true, status: 'verified' }, { userId: '100007', verified: false, status: 'pending' }] } }),
    '100003': makeUser('100003', { referralData: { referredBy: '100002', verifiedAt: now, status: 'verified', mandatoryTasks: verifiedProof, referrals: [{ userId: '100004', verifiedAt: now, verified: true, status: 'verified' }] } }),
    '100004': makeUser('100004', { referralData: { referredBy: '100003', verifiedAt: now, status: 'verified', mandatoryTasks: verifiedProof, referrals: [{ userId: '100005', verifiedAt: now, verified: true, status: 'verified' }] } }),
    '100005': makeUser('100005', { referralData: { referredBy: '100004', verifiedAt: now, status: 'verified', mandatoryTasks: verifiedProof, referrals: [{ userId: '100006', verifiedAt: now, verified: true, status: 'verified' }] } }),
    '100006': makeUser('100006', { referralData: { referredBy: '100005', verifiedAt: now, status: 'verified', mandatoryTasks: verifiedProof, referrals: [] } }),
    '100007': makeUser('100007', { referralData: { referredBy: '100002', verifiedAt: null, status: 'pending', referrals: [] } }),
    '100008': makeUser('100008', { referralData: { referredBy: '100001', verifiedAt: null, status: 'flagged_high_risk', riskFlags: ['same_ip'], referrals: [] } }),
    '100009': makeUser('100009', { referralData: { referredBy: '100001', verifiedAt: null, status: 'rejected_risk', rejected: true, referrals: [] } })
  };
  users['100001'].referralData.referrals.push(
    { userId: '100008', verified: false, status: 'flagged_high_risk' },
    { userId: '100009', verified: false, status: 'rejected_risk', rejected: true }
  );

  const seed = { 'zenivora:users:index': Object.keys(users) };
  for (const [uid, u] of Object.entries(users)) seed[`zenivora:user:${uid}`] = u;

  // 1. Query Worker
  const kv = createPaginatedMemoryKV(seed);
  const env = makeEnv(kv);
  const workerRes = await worker.fetch(
    new Request('https://example.workers.dev/api/admin/referrals', {
      headers: { Authorization: `Bearer ${TEST_ADMIN_SECRET}` }
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(workerRes.status, 200);
  const workerJson = await workerRes.json();

  // 2. Query Express server.js
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zenivora-admin-ref-parity-'));
  const dbPath = path.join(tmpDir, 'db.json');
  fs.writeFileSync(dbPath, JSON.stringify(seed, null, 2));
  const port = 36000 + Math.floor(Math.random() * 3000);
  const proc = spawn(process.execPath, ['server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      ZENIVORA_DB_FILE: dbPath,
      ADMIN_SECRET: TEST_ADMIN_SECRET
    },
    stdio: 'pipe'
  });

  try {
    let expressJson = null;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/admin/referrals`, {
          headers: { Authorization: `Bearer ${TEST_ADMIN_SECRET}` }
        });
        if (res.ok) {
          expressJson = await res.json();
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(expressJson, 'Express /api/admin/referrals must respond 200');

    // Exact default commission rates
    assert.deepEqual(workerJson.referralRates, { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 });
    assert.deepEqual(expressJson.referralRates, workerJson.referralRates);

    // Unique canonical relationships: 5 verified edges (100002..100006), 3 non-verified edges (100007 pending, 100008 on hold, 100009 rejected) = 8 total
    assert.equal(workerJson.stats.countingGrain, 'unique_canonical_relationships');
    assert.equal(workerJson.stats.totalVerifiedReferrals, 5);
    assert.equal(workerJson.stats.lifetimeTotalReferrals, 8);
    assert.equal(workerJson.stats.totalPendingReferrals, 3);
    assert.equal(workerJson.stats.totalStrictlyPendingReferrals, 1);
    assert.equal(workerJson.stats.totalOnHoldReferrals, 1);
    assert.equal(workerJson.stats.totalRejectedReferrals, 1);

    // Confirm Express matches Worker identically across all headline and slot totals
    assert.equal(expressJson.stats.countingGrain, workerJson.stats.countingGrain);
    assert.equal(expressJson.stats.totalVerifiedReferrals, workerJson.stats.totalVerifiedReferrals);
    assert.equal(expressJson.stats.lifetimeTotalReferrals, workerJson.stats.lifetimeTotalReferrals);
    assert.equal(expressJson.stats.totalPendingReferrals, workerJson.stats.totalPendingReferrals);
    assert.equal(expressJson.stats.totalStrictlyPendingReferrals, workerJson.stats.totalStrictlyPendingReferrals);
    assert.equal(expressJson.stats.totalOnHoldReferrals, workerJson.stats.totalOnHoldReferrals);
    assert.equal(expressJson.stats.totalRejectedReferrals, workerJson.stats.totalRejectedReferrals);
    assert.deepEqual(expressJson.stats.networkSlotTotals, workerJson.stats.networkSlotTotals);
    // Network slot total must be strictly larger than unique edges because L2-L5 appear in ancestors' tree slots
    assert.ok(workerJson.stats.networkSlotTotals.totalVerifiedSlots > workerJson.stats.totalVerifiedReferrals);
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Worker GET /api/admin/users cold-cache mirror excludes captcha-held, risk-blocked, and suspended entries without extra KV reads', async () => {
  const now = 1791000000000;
  const targetUser = makeUser('999111', {
    totalReferrals: 99,
    referralData: {
      referredBy: null,
      referrals: [
        { userId: '200001', verified: true, status: 'verified', verifiedAt: now },
        // Duplicate for same child ID must deduplicate
        { userId: '200001', verified: true, status: 'verified', verifiedAt: now + 10 },
        // Excluded by requiresAdditionalCaptcha
        { userId: '200002', verified: true, status: 'verified', verifiedAt: now, requiresAdditionalCaptcha: true, captchaVerified: false },
        // Excluded by blockedByRisk
        { userId: '200003', verified: true, status: 'verified', verifiedAt: now, blockedByRisk: true },
        // Excluded by suspended
        { userId: '200004', verified: true, status: 'verified', verifiedAt: now, suspended: true },
        // Normal pending
        { userId: '200005', verified: false, status: 'pending' }
      ]
    }
  });
  const kv = createPaginatedMemoryKV({
    'zenivora:users:index': ['999111'],
    'zenivora:user:999111': targetUser
  });
  const env = makeEnv(kv);

  const res = await worker.fetch(
    new Request('https://example.workers.dev/api/admin/users?search=999111', {
      headers: { Authorization: `Bearer ${TEST_ADMIN_SECRET}` }
    }),
    env,
    { waitUntil() {} }
  );
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(kv.stats.listCalls, 0, 'cold-cache exact ID search must perform zero KV list calls');
  assert.ok(kv.stats.getCalls <= 10, `expected <= 10 KV gets, saw ${kv.stats.getCalls}`);
  assert.equal(data.users.length, 1);
  const u = data.users[0];
  assert.equal(u.verifiedDirectReferralCount, 1);
  assert.equal(u.pendingDirectReferralCount, 4);
  assert.equal(u.lifetimeTotalReferrals, 99);
  assert.equal(u.totalVerifiedReferrals, 99, 'storedTotal preserved up to lifetimeBound when full L1-L5 graph is cold');
  assert.ok(u.totalVerifiedReferrals >= u.verifiedDirectReferralCount);
  assert.ok(u.totalVerifiedReferrals <= u.lifetimeTotalReferrals);
});
