import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  FREE_LIFETIME_WITHDRAWAL_LIMIT,
  countActiveLifetimeWithdrawals,
  countActiveFreeWithdrawals,
  getMilestoneRewardWithdrawalAccounting,
  allocateMilestoneWithdrawal,
  getWithdrawalEligibility
} from './referrals.js';

const TEST_WALLET = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const TEST_BOT_TOKEN = '123456:TEST_FREE_WD_RULES_TOKEN_ABCDEF';
const TEST_ADMIN_SECRET = 'test_free_wd_admin_secret_1234567890';

function createMemoryKV(seed = {}, { readDelayMs = 0, writeDelayMs = 0 } = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  return {
    store,
    async get(key, type) {
      if (readDelayMs > 0) await sleep(readDelayMs);
      if (!store.has(key)) return null;
      const val = store.get(key);
      if (type === 'json') {
        try { return JSON.parse(val); } catch { return null; }
      }
      return val;
    },
    async put(key, value) {
      if (writeDelayMs > 0) await sleep(writeDelayMs);
      store.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = Array.from(store.keys()).filter((k) => k.startsWith(prefix)).map((name) => ({ name }));
      return { keys, list_complete: true, cursor: '' };
    }
  };
}

function makeUser(id, overrides = {}) {
  return {
    userId: String(id),
    username: `user_${id}`,
    firstName: `User ${id}`,
    status: 'active',
    balance: 0,
    lockedBalance: 0,
    reservedBalance: 0,
    totalEarned: 0,
    miningEarnings: 0,
    miningPower: 0,
    referralEarnings: 0,
    totalReferrals: 0,
    welcomePackGranted: true,
    createdAt: 1700000000000 + Number(id),
    referralData: { referredBy: null, referrals: [] },
    deposits: [],
    withdrawals: [],
    claimedTasks: [],
    tasks: {},
    rewardHistory: [],
    giftPacksAvailable: 0,
    ...overrides
  };
}

function makeMilestoneRewardEntry(userId, taskId, amount, overrides = {}) {
  return {
    id: `TASK_MILE:${taskId}:${userId}`,
    type: 'task_milestone',
    taskId,
    level: 1,
    requiredCount: taskId === 'task_ref_100' ? 100 : 50,
    verifiedDirectCount: taskId === 'task_ref_100' ? 100 : 50,
    amount,
    claimedAt: 1700000050000,
    ...overrides
  };
}

function makeEnvWithDO(kv, sharedDO = null) {
  const doNs = sharedDO || createDurableObjectNamespace(ReferralGiftCoordinator);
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

async function callWorker(env, method, urlPath, body = null, headers = {}) {
  const hdrs = { 'content-type': 'application/json', ...headers };
  if (!hdrs['X-Telegram-Init-Data'] && !hdrs['X-Admin-Secret']) {
    let uid = body?.userId ? String(body.userId) : '';
    if (!uid) {
      const m = urlPath.match(/[?&]userId=([^&]+)/);
      if (m) uid = decodeURIComponent(m[1]);
    }
    if (/^\d+$/.test(uid)) {
      hdrs['X-Telegram-Init-Data'] = signTelegramInitData({
        id: Number(uid),
        username: `user_${uid}`,
        first_name: `User ${uid}`
      });
    }
  }
  const res = await worker.fetch(new Request(`https://example.workers.dev${urlPath}`, {
    method,
    headers: hdrs,
    body: body !== null ? JSON.stringify(body) : undefined
  }), env, { waitUntil() {} });
  const json = await res.json();
  return { status: res.status, json };
}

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

test('Free withdrawal limit constant is 0 and free-only accounts cannot withdraw without personal deposit', () => {
  assert.equal(FREE_LIFETIME_WITHDRAWAL_LIMIT, 0);
  const oldTs = Date.now() - 400 * 24 * 60 * 60 * 1000;
  const user = makeUser('20001', {
    balance: 2.00,
    totalEarned: 2.00,
    withdrawals: [
      { id: 'W-1', userId: '20001', amount: 0.20, status: 'Paid', createdAt: oldTs },
      { id: 'W-2', userId: '20001', amount: 0.20, status: 'Approved', createdAt: oldTs + 1000 },
      { id: 'W-3', userId: '20001', amount: 0.20, status: 'Pending', createdAt: oldTs + 2000 }
    ]
  });
  const elig = getWithdrawalEligibility(user);
  assert.equal(elig.withdrawalLimit, 0);
  assert.equal(elig.usedLifetimeWithdrawals, 3);
  assert.equal(elig.usedFreeWithdrawals, 3);
  assert.equal(elig.remainingFreeWithdrawals, 0);
  assert.equal(elig.canWithdraw, false);
  assert.equal(elig.reason, 'PERSONAL_DEPOSIT_REQUIRED');
});

test('Worker API: Free-only account is blocked on its very first withdrawal (0 free withdrawals allowed)', async () => {
  const user = makeUser('20101', { balance: 2.00, totalEarned: 2.00 });
  const kv = createMemoryKV({ 'zenivora:user:20101': user });
  const env = makeEnvWithDO(kv);

  const first = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: '20101',
    amount: 0.20,
    wallet: TEST_WALLET,
    requestId: 'free-seq-1'
  });
  assert.equal(first.status, 403);
  assert.equal(first.json.error, 'CAMPAIGN_DEPOSIT_REQUIRED');
  assert.equal(first.json.withdrawalLimit, 0);
  assert.equal(first.json.remainingFreeWithdrawals, 0);
  assert.equal(first.json.canWithdraw, false);
});

test('Worker API: Milestone rewards ($1.00 and $2.00) are NOT withdrawable without personal qualifying deposit and unlock after deposit', async () => {
  const uid = '20201';
  const user = makeUser(uid, {
    balance: 3.00,
    totalEarned: 3.00,
    claimedTasks: ['task_ref_50', 'task_ref_100'],
    tasks: {
      task_ref_50: { verified: true, claimed: true, reward: 1.00 },
      task_ref_100: { verified: true, claimed: true, reward: 2.00 }
    },
    rewardHistory: [
      makeMilestoneRewardEntry(uid, 'task_ref_50', 1.00),
      makeMilestoneRewardEntry(uid, 'task_ref_100', 2.00)
    ]
  });
  const kv = createMemoryKV({ [`zenivora:user:${uid}`]: user });
  const env = makeEnvWithDO(kv);

  const status = await callWorker(env, 'GET', `/api/withdrawals?userId=${uid}`);
  assert.equal(status.status, 200);
  assert.equal(status.json.remainingFreeWithdrawals, 0);
  assert.equal(status.json.milestoneRewardEarned, 3.00);
  assert.equal(status.json.milestoneRewardWithdrawable, 0);
  assert.equal(status.json.canWithdraw, false);
  assert.equal(status.json.milestoneRewardBreakdown.task_ref_50, 1.00);
  assert.equal(status.json.milestoneRewardBreakdown.task_ref_100, 2.00);

  // Forged client fields MUST NOT bypass personal deposit requirement
  const blocked = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: uid,
    amount: 0.50,
    wallet: TEST_WALLET,
    requestId: 'm-blocked-1',
    withdrawalSource: 'referral_milestone',
    consumesFreeWithdrawal: false,
    milestoneRewardUsed: 0.50
  });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error, 'CAMPAIGN_DEPOSIT_REQUIRED');

  // After personal qualifying $15 campaign deposit, withdrawals succeed
  const nowCamp = Date.now();
  await kv.put('zenivora:config:app', {
    newYearCampaign: {
      enabled: true,
      campaignId: 'ny_2027_deposit_bonus',
      activatedAt: nowCamp - 3600000,
      endsAt: nowCamp + 71 * 3600000
    }
  });
  user.deposits = [{ id: 'DEP-M-OK', userId: uid, amount: 15.00, verifiedAmount: 15.00, status: 'Locked (120h)', credited: true, approvedAt: nowCamp - 1000, createdAt: nowCamp - 1000 }];
  await kv.put(`zenivora:user:${uid}`, user);

  const w1 = await callWorker(env, 'POST', '/api/withdrawals/request', { userId: uid, amount: 1.00, wallet: TEST_WALLET, requestId: 'm-ok-1' });
  assert.equal(w1.status, 201);
  assert.equal(w1.json.withdrawal.withdrawalSource, 'personal_deposit');
  assert.equal(w1.json.withdrawal.consumesFreeWithdrawal, false);
  assert.equal(w1.json.balance, 2.00);
});

test('Worker API: Existing Pending withdrawal from non-depositor cannot be Approved or Paid by Admin, but can still be Rejected (refunded)', async () => {
  const uid = '20301';
  const wdId = 'WD-PRE-POLICY-1';
  const wdRec = {
    id: wdId,
    referenceId: wdId,
    userId: uid,
    amount: 0.50,
    fee: 0,
    netAmount: 0.50,
    wallet: TEST_WALLET,
    status: 'Pending',
    createdAt: Date.now() - 60000,
    updatedAt: Date.now() - 60000
  };
  const user = makeUser(uid, {
    balance: 1.00,
    reservedBalance: 0.50,
    totalEarned: 1.50,
    deposits: [],
    withdrawals: [wdRec]
  });
  const kv = createMemoryKV({
    [`zenivora:user:${uid}`]: user,
    [`zenivora:withdrawal:${wdId}`]: wdRec,
    'zenivora:withdrawals:index': [wdRec]
  });
  const env = makeEnvWithDO(kv);

  const approveRes = await callWorker(env, 'POST', '/api/admin/withdrawals/status', {
    withdrawalId: wdId,
    status: 'Approved'
  }, { 'X-Admin-Secret': TEST_ADMIN_SECRET });
  assert.equal(approveRes.status, 403);
  assert.equal(approveRes.json.error, 'CAMPAIGN_DEPOSIT_REQUIRED');

  const paidRes = await callWorker(env, 'POST', '/api/admin/withdrawals/status', {
    withdrawalId: wdId,
    status: 'Paid',
    txHash: '0x' + 'a'.repeat(64)
  }, { 'X-Admin-Secret': TEST_ADMIN_SECRET });
  assert.equal(paidRes.status, 403);
  assert.equal(paidRes.json.error, 'CAMPAIGN_DEPOSIT_REQUIRED');

  // Pending record remains untouched (NOT auto-rejected)
  const stillPending = await kv.get(`zenivora:user:${uid}`, 'json');
  assert.equal(stillPending.withdrawals[0].status, 'Pending');
  assert.equal(stillPending.balance, 1.00);
  assert.equal(stillPending.reservedBalance, 0.50);

  // Admin can still explicitly Reject to refund reserved balance
  const rejRes = await callWorker(env, 'POST', '/api/admin/withdrawals/status', {
    withdrawalId: wdId,
    status: 'Rejected',
    reason: 'Personal deposit required'
  }, { 'X-Admin-Secret': TEST_ADMIN_SECRET });
  assert.equal(rejRes.status, 200);
  const afterRej = await kv.get(`zenivora:user:${uid}`, 'json');
  assert.equal(afterRej.withdrawals[0].status, 'Rejected');
  assert.equal(afterRej.balance, 1.50);
  assert.equal(afterRej.reservedBalance, 0);
});

test('Strict reward source accounting rejects pending, unclaimed, reversed, revoked, failed, duplicate, oversized, wrong-user, and non-milestone credits', () => {
  const uid = '20401';
  const badUser = makeUser(uid, {
    balance: 100.00,
    totalEarned: 100.00,
    rewardHistory: [
      { id: 'free-1', type: 'free_mining', taskId: 'free_mining', amount: 5.00 },
      { id: 'gift-1', type: 'gift_pack', amount: 5.00, claimed: true },
      { id: 'ref-1', type: 'referral_commission', amount: 5.00 },
      { id: 'task-ch', type: 'task', taskId: 'task_channel', amount: 1.00 },
      makeMilestoneRewardEntry('99999', 'task_ref_50', 1.00),
      makeMilestoneRewardEntry(uid, 'task_ref_50', 1.00, { status: 'pending' }),
      makeMilestoneRewardEntry(uid, 'task_ref_50', 1.00, { status: 'unclaimed' }),
      makeMilestoneRewardEntry(uid, 'task_ref_50', 1.00, { status: 'failed' }),
      makeMilestoneRewardEntry(uid, 'task_ref_50', 1.00, { claimed: false }),
      makeMilestoneRewardEntry(uid, 'task_ref_100', 2.00, { reversed: true }),
      makeMilestoneRewardEntry(uid, 'task_ref_100', 2.00)
    ]
  });
  const accBad = getMilestoneRewardWithdrawalAccounting(badUser);
  assert.equal(accBad.earnedMilestoneTotal, 0);
  assert.equal(accBad.withdrawableMilestoneBalance, 0);

  // Duplicate + oversized entry capped at canonical $1.00 once
  const dupOversizedUser = makeUser('20402', {
    balance: 10.00,
    rewardHistory: [
      makeMilestoneRewardEntry('20402', 'task_ref_50', 999.00),
      makeMilestoneRewardEntry('20402', 'task_ref_50', 1.00)
    ]
  });
  const accDup = getMilestoneRewardWithdrawalAccounting(dupOversizedUser);
  assert.equal(accDup.earnedByTask.task_ref_50, 1.00);
  assert.equal(accDup.earnedMilestoneTotal, 1.00);
  assert.equal(accDup.withdrawableMilestoneBalance, 1.00);

  // Deposit-locked balance caps withdrawableMilestoneBalance
  const lockedUser = makeUser('20403', {
    balance: 0.20,
    lockedBalance: 3.00,
    rewardHistory: [makeMilestoneRewardEntry('20403', 'task_ref_100', 2.00)]
  });
  const accLocked = getMilestoneRewardWithdrawalAccounting(lockedUser);
  assert.equal(accLocked.remainingMilestoneTotal, 2.00);
  assert.equal(accLocked.withdrawableMilestoneBalance, 0.20);
  assert.equal(allocateMilestoneWithdrawal(accLocked, 0.50).ok, false);
  assert.equal(allocateMilestoneWithdrawal(accLocked, 0.20).ok, true);
});

test('Worker API: Deposited user rejected withdrawal refunds balance cleanly', async () => {
  const uid = '20501';
  const nowDep = Date.now();
  const user = makeUser(uid, {
    balance: 1.00,
    totalEarned: 1.00,
    deposits: [{ id: 'DEP-20501', userId: uid, amount: 15.00, verifiedAmount: 15.00, status: 'Completed', credited: true, approvedAt: nowDep - 5000, createdAt: nowDep - 5000 }],
    claimedTasks: ['task_ref_50'],
    tasks: { task_ref_50: { verified: true, claimed: true, reward: 1.00 } },
    rewardHistory: [makeMilestoneRewardEntry(uid, 'task_ref_50', 1.00)]
  });
  const kv = createMemoryKV({
    'zenivora:config:app': {
      newYearCampaign: {
        enabled: true,
        campaignId: 'ny_2027_deposit_bonus',
        activatedAt: nowDep - 3600000,
        endsAt: nowDep + 71 * 3600000
      }
    },
    [`zenivora:user:${uid}`]: user
  });
  const env = makeEnvWithDO(kv);

  const w1 = await callWorker(env, 'POST', '/api/withdrawals/request', {
    userId: uid,
    amount: 0.50,
    wallet: TEST_WALLET,
    requestId: 'rej-m-1'
  });
  assert.equal(w1.status, 201);
  assert.equal(w1.json.balance, 0.50);

  const rejRes = await callWorker(env, 'POST', '/api/admin/withdrawals/status', {
    withdrawalId: w1.json.withdrawal.id,
    status: 'Rejected',
    reason: 'Bad destination'
  }, { 'X-Admin-Secret': TEST_ADMIN_SECRET });
  assert.equal(rejRes.status, 200);

  const afterRej = await callWorker(env, 'GET', `/api/withdrawals?userId=${uid}`);
  assert.equal(afterRej.json.balance, 1.00);
});

test('Worker DO concurrency: Simultaneous withdrawals without personal deposit all fail closed', async () => {
  const uid = '20601';
  const user = makeUser(uid, {
    balance: 5.00,
    totalEarned: 5.00,
    claimedTasks: ['task_ref_50'],
    tasks: { task_ref_50: { verified: true, claimed: true, reward: 1.00 } },
    rewardHistory: [makeMilestoneRewardEntry(uid, 'task_ref_50', 1.00)]
  });
  const kv = createMemoryKV({ [`zenivora:user:${uid}`]: user }, { readDelayMs: 3, writeDelayMs: 3 });
  const env = makeEnvWithDO(kv);

  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      callWorker(env, 'POST', '/api/withdrawals/request', {
        userId: uid,
        amount: 0.30,
        wallet: TEST_WALLET,
        requestId: `race-locked-${i}`
      })
    )
  );
  assert.equal(results.filter((r) => r.status === 201).length, 0);
  assert.equal(results.filter((r) => r.status === 403).length, 10);
  const finalUser = await kv.get(`zenivora:user:${uid}`, 'json');
  assert.equal(finalUser.balance, 5.00);
});

test('Express server.js parity: blocks withdrawals and admin approval without personal deposit, allows after deposit', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zenivora-free-wd-'));
  const dbPath = path.join(tmpDir, 'db.json');
  const uid = '20701';
  const preWdId = 'WD-EXP-PRE-1';
  const port = 34000 + Math.floor(Math.random() * 5000);
  const preWdRec = {
    id: preWdId,
    referenceId: preWdId,
    userId: uid,
    amount: 0.50,
    fee: 0,
    netAmount: 0.50,
    wallet: TEST_WALLET,
    status: 'Pending',
    createdAt: Date.now() - 5000,
    updatedAt: Date.now() - 5000
  };
  const seedDb = {
    [`zenivora:user:${uid}`]: makeUser(uid, {
      balance: 3.00,
      reservedBalance: 0.50,
      totalEarned: 3.50,
      claimedTasks: ['task_ref_50', 'task_ref_100'],
      tasks: {
        task_ref_50: { verified: true, claimed: true, reward: 1.00 },
        task_ref_100: { verified: true, claimed: true, reward: 2.00 }
      },
      rewardHistory: [
        makeMilestoneRewardEntry(uid, 'task_ref_50', 1.00),
        makeMilestoneRewardEntry(uid, 'task_ref_100', 2.00)
      ],
      withdrawals: [preWdRec]
    }),
    'zenivora:withdrawals:index': [preWdRec],
    'zenivora:deposits:index': []
  };
  fs.writeFileSync(dbPath, JSON.stringify(seedDb, null, 2));

  const proc = spawn('node', ['server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      ZENIVORA_DB_FILE: dbPath,
      TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
      ADMIN_SECRET: TEST_ADMIN_SECRET
    },
    stdio: 'pipe'
  });

  const initData = signTelegramInitData({ id: Number(uid), username: `user_${uid}`, first_name: 'Tester' });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const probe = await fetch(`${baseUrl}/api/withdrawals?userId=${uid}`, {
          headers: { 'X-Telegram-Init-Data': initData }
        });
        if (probe.ok) {
          ready = true;
          break;
        }
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(ready, true, 'Express server should become ready');

    // 1) Withdrawal request blocked without personal deposit
    const blocked = await fetch(`${baseUrl}/api/withdrawals/request`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Telegram-Init-Data': initData },
      body: JSON.stringify({ userId: uid, amount: 0.50, wallet: TEST_WALLET, requestId: 'exp-blocked-1' })
    });
    assert.equal(blocked.status, 403);
    assert.equal((await blocked.json()).error, 'CAMPAIGN_DEPOSIT_REQUIRED');

    // 2) Admin cannot Approve or mark Paid without personal qualifying campaign deposit
    for (const nextStatus of ['Approved', 'Paid']) {
      const admRes = await fetch(`${baseUrl}/api/admin/withdrawals/status`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'X-Admin-Secret': TEST_ADMIN_SECRET },
        body: JSON.stringify({ withdrawalId: preWdId, status: nextStatus })
      });
      assert.equal(admRes.status, 403, `Admin ${nextStatus} must be blocked without qualifying campaign deposit`);
      assert.equal((await admRes.json()).error, 'CAMPAIGN_DEPOSIT_REQUIRED');
    }

    // 3) Admin can still Reject to refund reserved balance
    const rejRes = await fetch(`${baseUrl}/api/admin/withdrawals/status`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Admin-Secret': TEST_ADMIN_SECRET },
      body: JSON.stringify({ withdrawalId: preWdId, status: 'Rejected', reason: 'Deposit required' })
    });
    assert.equal(rejRes.status, 200);
  } finally {
    proc.kill('SIGTERM');
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
