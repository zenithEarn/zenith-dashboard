import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  buildReferralTreeForUser,
  buildReferralMembersPagePayload,
  countStrictVerifiedDirectReferrals,
  buildReferralVerificationAuditReport,
  hasDirectReferralQualifyingDeposit,
  isReferralVerified,
  isReferralCommissionEligible,
  hasAuthoritativeMandatoryMemberships,
  creditReferralCommissionsForTransaction,
  applyReferralMembershipCheckToState,
  getReferralVerificationStatusPayload
} from './referrals.js';
import { adminResolveFlaggedReferral, verifyMandatoryReferralMembership } from './gifts.js';

const TEST_BOT_TOKEN = '123456:TEST_FIN_CONC_BOT_TOKEN';
const TEST_ADMIN_SECRET = 'test_fin_conc_admin_secret_987654321';
const SHARED_DEPOSIT_ADDRESS = '0x3cCe1f7643f8FbB427c2439e712FA95550178Cf1';
const BSC_USDT_CONTRACT = '0x55d398326f99059ff775485246999027b3197955';
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const VALID_BEP20_WALLET = '0x1111111111111111111111111111111111111111';

function createMemoryKV(seed = {}) {
  const store = new Map(Object.entries(seed).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return {
    store,
    async get(key, type) {
      if (!store.has(key)) return null;
      const val = store.get(key);
      if (type === 'json') {
        try { return JSON.parse(val); } catch { return null; }
      }
      return val;
    },
    async put(key, value) {
      // Tiny async tick increases interleaving across concurrent callers.
      await Promise.resolve();
      store.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    },
    async delete(key) {
      await Promise.resolve();
      store.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = Array.from(store.keys()).filter(k => k.startsWith(prefix)).map(name => ({ name }));
      return { keys, list_complete: true, cursor: '' };
    }
  };
}

function buildSignedInitData(userObj, botToken = TEST_BOT_TOKEN, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams();
  params.set('auth_date', String(authDate));
  params.set('query_id', `AA${Math.floor(Math.random() * 1e9)}`);
  params.set('user', JSON.stringify(userObj));
  const sorted = [...params.entries()].sort(([a], [b]) => a.localeCompare(b));
  const dataCheckString = sorted.map(([k, v]) => `${k}=${v}`).join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

function makeUser(id, overrides = {}) {
  const uid = String(id);
  const now = Date.now();
  return {
    userId: uid,
    username: `user_${uid}`,
    firstName: `User ${uid}`,
    status: 'active',
    miningDisabled: false,
    balance: 0,
    lockedBalance: 0,
    reservedBalance: 0,
    totalEarned: 0,
    miningEarnings: 0,
    miningPower: 0,
    referralEarnings: 0,
    totalReferrals: 0,
    createdAt: now - 86400000 * 5,
    lastActive: now - 5000,
    walletAddress: '',
    walletNetwork: 'BEP20',
    referralData: {
      referredBy: null,
      referrals: [],
      verified: false,
      status: 'pending',
      mandatoryTasks: { channel: { joined: true }, group: { joined: true } }
    },
    tasks: {
      task_channel: { verified: true, claimed: true },
      task_group: { verified: true, claimed: true }
    },
    claimedTasks: [],
    deposits: [],
    withdrawals: [],
    rewardHistory: [],
    welcomePackGranted: true,
    giftPacksAvailable: 0,
    giftPackStats: {
      welcomePackGranted: true,
      welcomePackGrantedAt: now - 86400000 * 5
    },
    giftPackState: {
      welcomeGranted: true,
      dailyOpenedDate: '',
      dailyOpenedCount: 0,
      dailyDepositBonusDate: '',
      recentHistory: [],
      claimedOpeningIds: [],
      pendingOpening: null,
      awardedReferralIds: []
    },
    security: {
      riskLevel: 'LOW',
      blockedByRisk: false,
      failedCaptchaAttempts: 0
    },
    ...overrides
  };
}

function makeEnv(kv, { withDO = true, onOperation = null } = {}) {
  const env = {
    ZENIVORA_KV: kv,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    ADMIN_SECRET: TEST_ADMIN_SECRET,
    ADMIN_TELEGRAM_IDS: '999999',
    BSC_RPC_URL: 'https://mock-bsc-rpc.test',
    APP_URL: 'https://zenithearn.github.io/zenith-dashboard/'
  };
  let doNs = null;
  if (withDO) {
    doNs = createDurableObjectNamespace(ReferralGiftCoordinator, { onOperation });
    env.REFERRAL_GIFT_DO = doNs;
    doNs.bindEnv(env);
  }
  return { env, doNs };
}

function makeTxid(seedHex) {
  return '0x' + String(seedHex).toLowerCase().replace(/^0x/, '').padStart(64, '0').slice(-64);
}

function encodeTransferData(amountUsdt) {
  const wei = BigInt(Math.round(amountUsdt * 100)) * 10n ** 16n;
  return '0x' + wei.toString(16).padStart(64, '0');
}

function installMockBscFetch({ txid, amountUsdt, recipient = SHARED_DEPOSIT_ADDRESS, confirmations = 20, delayMs = 0 }) {
  const origFetch = globalThis.fetch;
  const cleanTx = txid.toLowerCase();
  const paddedTo = '0x' + recipient.toLowerCase().replace(/^0x/, '').padStart(64, '0');
  const paddedFrom = '0x' + '2'.repeat(64);
  const blockNum = 100000;
  const latestHex = '0x' + (blockNum + confirmations - 1).toString(16);
  const blockHex = '0x' + blockNum.toString(16);

  globalThis.fetch = async (url, init) => {
    const urlStr = String(url);
    if (urlStr.includes('mock-bsc-rpc.test') || urlStr.includes('bsc-dataseed')) {
      if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
      const payload = init?.body ? JSON.parse(init.body) : {};
      const method = payload.method;
      let result = null;
      if (method === 'eth_chainId') result = '0x38';
      else if (method === 'eth_call') result = '0x' + (18).toString(16).padStart(64, '0');
      else if (method === 'eth_blockNumber') result = latestHex;
      else if (method === 'eth_getTransactionByHash') {
        result = { hash: cleanTx, blockNumber: blockHex, from: '0x' + '2'.repeat(40), to: BSC_USDT_CONTRACT };
      } else if (method === 'eth_getTransactionReceipt') {
        result = {
          transactionHash: cleanTx,
          blockNumber: blockHex,
          status: '0x1',
          logs: [{
            address: BSC_USDT_CONTRACT,
            removed: false,
            topics: [ERC20_TRANSFER_TOPIC, paddedFrom, paddedTo],
            data: encodeTransferData(amountUsdt)
          }]
        };
      }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: payload.id || 1, result }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    return new Response(JSON.stringify({ ok: true, result: { status: 'member' } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };
  return () => { globalThis.fetch = origFetch; };
}

async function callW(env, method, urlPath, { body = null, headers = {} } = {}, workerMod = worker) {
  const reqHeaders = { ...headers };
  if (body !== null && !reqHeaders['Content-Type']) {
    reqHeaders['Content-Type'] = 'application/json';
  }
  const req = new Request(`https://zenivora.test${urlPath}`, {
    method,
    headers: reqHeaders,
    body: body !== null ? JSON.stringify(body) : undefined
  });
  const res = await workerMod.fetch(req, env, { waitUntil() {} });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json };
}

function adminHeaders() {
  return { 'X-Admin-Secret': TEST_ADMIN_SECRET };
}

function userHeaders(id) {
  return { 'X-Telegram-Init-Data': buildSignedInitData({ id: Number(id), is_bot: false, username: `user_${id}`, first_name: `User ${id}` }) };
}

async function readUser(kv, id) {
  return JSON.parse(await kv.get(`zenivora:user:${id}`));
}

// ---------------------------------------------------------------------------
// 1. Fail-closed 503 ATOMIC_COORDINATOR_UNAVAILABLE across ALL financial routes
// ---------------------------------------------------------------------------
test('All financial and state-critical Worker endpoints fail closed with 503 ATOMIC_COORDINATOR_UNAVAILABLE when REFERRAL_GIFT_DO is unbound', async () => {
  const txid = makeTxid('aa11');
  const wdId = 'WD-FAILCLOSED-1';
  const depId = 'DEP-FAILCLOSED-1';
  const kv = createMemoryKV({
    'zenivora:users:index': ['1001'],
    'zenivora:user:1001': makeUser('1001', {
      balance: 2,
      reservedBalance: 0.5,
      giftPacksAvailable: 1,
      tasks: { task_channel: { verified: true, claimed: true }, task_group: { verified: true, claimed: true }, task_custom: { verified: true, claimed: false } },
      withdrawals: [{ id: wdId, referenceId: wdId, userId: '1001', amount: 0.5, netAmount: 0.5, fee: 0, walletAddress: VALID_BEP20_WALLET, network: 'BEP20', status: 'Pending', createdAt: Date.now() }],
      deposits: [{ id: depId, referenceId: depId, userId: '1001', amount: 10, txid, status: 'Pending Review', createdAt: Date.now() }],
      heldCommissions: [{ id: 'COMM-HOLD-1', sourceUserId: '1002', sourceTxId: 'DEP-1', level: 1, amount: 1, status: 'on_hold', reason: 'risk', createdAt: Date.now() }]
    }),
    [`zenivora:withdrawal:${wdId}`]: { id: wdId, referenceId: wdId, userId: '1001', amount: 0.5, netAmount: 0.5, fee: 0, walletAddress: VALID_BEP20_WALLET, network: 'BEP20', status: 'Pending', createdAt: Date.now() },
    'zenivora:withdrawals:index': [wdId],
    [`zenivora:deposit:${depId}`]: { id: depId, referenceId: depId, userId: '1001', amount: 10, txid, status: 'Pending Review', createdAt: Date.now() },
    'zenivora:deposits:index': [depId],
    'zenivora:tasks:config': [{ id: 'task_custom', title: 'Custom', reward: 0.05, url: 'https://example.com', verificationType: 'manual', enabled: true }],
    'zenivora:gifts:config': [{ id: 'G1', code: 'SAFE50', reward: 0.25, maxUses: 5, usedCount: 0, enabled: true, redeemedBy: [] }]
  });
  const { env } = makeEnv(kv, { withDO: false });

  const checks = [
    ['POST', '/api/mining/claim', { body: { userId: '1001' }, headers: userHeaders('1001') }],
    ['POST', '/api/user/wallet', { body: { userId: '1001', wallet: VALID_BEP20_WALLET }, headers: userHeaders('1001') }],
    ['POST', '/api/gifts/redeem', { body: { userId: '1001', code: 'SAFE50' }, headers: userHeaders('1001') }],
    ['POST', '/api/gifts/packs/open', { body: { userId: '1001' }, headers: userHeaders('1001') }],
    ['POST', '/api/gifts/packs/claim', { body: { userId: '1001', openingId: 'GP-NONE' }, headers: userHeaders('1001') }],
    ['POST', '/api/withdrawals/request', { body: { userId: '1001', amount: 0.5, walletAddress: VALID_BEP20_WALLET, network: 'BEP20' }, headers: userHeaders('1001') }],
    ['POST', '/api/deposits/request', { body: { userId: '1001', amount: 10, txid }, headers: userHeaders('1001') }],
    ['POST', '/api/tasks/claim', { body: { userId: '1001', taskId: 'task_custom' }, headers: userHeaders('1001') }],
    ['POST', '/api/admin/users/status', { body: { userId: '1001', status: 'suspended' }, headers: adminHeaders() }],
    ['POST', '/api/admin/users/balance', { body: { userId: '1001', balanceType: 'main', operation: 'credit', amount: 1, reason: 'test adj', idempotencyKey: 'K1' }, headers: adminHeaders() }],
    ['POST', '/api/admin/deposits/approve', { body: { depositId: depId }, headers: adminHeaders() }],
    ['POST', '/api/admin/deposits/reject', { body: { depositId: depId, reason: 'invalid tx' }, headers: adminHeaders() }],
    ['POST', '/api/admin/withdrawals/status', { body: { withdrawalId: wdId, status: 'Rejected', reason: 'bad wallet' }, headers: adminHeaders() }],
    ['POST', '/api/admin/withdrawals/txhash', { body: { withdrawalId: wdId, txHash: makeTxid('bb22') }, headers: adminHeaders() }],
    ['POST', '/api/admin/anti-fraud/commission-decision', { body: { userId: '1001', commissionId: 'COMM-HOLD-1', decision: 'release' }, headers: adminHeaders() }],
    ['POST', '/api/admin/anti-fraud/decision', { body: { userId: '1001', decision: 'reject', reason: 'fraud confirmed' }, headers: adminHeaders() }]
  ];

  for (const [method, urlPath, opts] of checks) {
    const res = await callW(env, method, urlPath, opts);
    assert.equal(res.status, 503, `${method} ${urlPath} should return 503 when REFERRAL_GIFT_DO is unbound (got ${res.status}: ${JSON.stringify(res.json)})`);
    assert.equal(res.json.error, 'ATOMIC_COORDINATOR_UNAVAILABLE', `${method} ${urlPath} error code mismatch`);
  }
});

// ---------------------------------------------------------------------------
// 2. Deposit auto-verify racing admin approval + crash recovery + stale lease
// ---------------------------------------------------------------------------
test('Deposit auto-verify vs admin approval, crash recovery, and stale lease reclaim credit exactly once', async () => {
  const txid = makeTxid('de01');
  const depId = 'DEP-RACE-1';
  const kv = createMemoryKV({
    'zenivora:users:index': ['2001', '2002'],
    'zenivora:user:2001': makeUser('2001', {
      lockedBalance: 0,
      referralData: { referredBy: null, referrals: [{ userId: '2002', verified: true, status: 'verified', verifiedAt: Date.now() - 86400000 }] }
    }),
    'zenivora:user:2002': makeUser('2002', {
      referralData: { referredBy: '2001', verified: true, status: 'verified', verifiedAt: Date.now() - 86400000, commissionEligible: true, mandatoryTasks: { channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' }, group: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' } } },
      deposits: [{ id: depId, referenceId: depId, userId: '2002', amount: 15, txid, status: 'Pending Review', createdAt: Date.now() - 2000 }]
    }),
    [`zenivora:deposit:${depId}`]: { id: depId, referenceId: depId, userId: '2002', amount: 15, txid, status: 'Pending Review', createdAt: Date.now() - 2000 },
    'zenivora:deposits:index': [depId]
  });
  const { env, doNs } = makeEnv(kv);
  const restoreFetch = installMockBscFetch({ txid, amountUsdt: 15, delayMs: 15 });
  try {
    // Race 1: 5 concurrent auto-verify submissions + 5 concurrent admin approvals on same TXID
    const calls = [
      ...Array.from({ length: 5 }, () => callW(env, 'POST', '/api/deposits/request', { body: { userId: '2002', amount: 15, txid }, headers: userHeaders('2002') })),
      ...Array.from({ length: 5 }, () => callW(env, 'POST', '/api/admin/deposits/approve', { body: { depositId: depId }, headers: adminHeaders() }))
    ];
    const results = await Promise.all(calls);
    const successes = results.filter(r => r.status === 200 && r.json?.ok === true);
    assert.equal(successes.length, 1, `Expected exactly 1 deposit credit across auto-verify + admin race, got ${successes.length}`);

    const depUser = await readUser(kv, '2002');
    const l1User = await readUser(kv, '2001');
    assert.equal(Number(depUser.lockedBalance.toFixed(2)), 15.00, 'Depositor must be credited exactly $15 once');
    assert.equal(Number(l1User.referralEarnings.toFixed(2)), 1.50, 'L1 referrer must receive exactly 10% ($1.50) once');

    // Race 2: Crash recovery — simulate state where saveUserState ran on user:2002 but tx_dep lease was abandoned (>60s)
    const txid2 = makeTxid('de02');
    const depId2 = 'DEP-CRASH-2';
    const u2002 = await readUser(kv, '2002');
    u2002.lockedBalance = 25; // already credited before simulated crash
    u2002.deposits.push({ id: depId2, referenceId: depId2, userId: '2002', amount: 10, txid: txid2, status: 'Locked (120h)', credited: true, createdAt: Date.now() - 120000 });
    await kv.put('zenivora:user:2002', JSON.stringify(u2002));
    // Seed stale lease (>60s old) on tx_dep:<txid2>
    doNs._seedRaw(`tx_dep:${txid2}`, 'deposit_tx_meta', {
      txid: txid2,
      status: 'processing',
      claimToken: 'crashed-token',
      epoch: 1,
      claimedAt: Date.now() - 120000,
      leaseExpiresAt: Date.now() - 60000
    });
    const restoreFetch2 = installMockBscFetch({ txid: txid2, amountUsdt: 10 });
    try {
      const retryRes = await callW(env, 'POST', '/api/deposits/request', { body: { userId: '2002', amount: 10, txid: txid2 }, headers: userHeaders('2002') });
      assert.equal(retryRes.status, 409, 'Reclaimed stale lease after crash recovery must detect already-credited deposit and return 409');
      const afterCrash = await readUser(kv, '2002');
      assert.equal(Number(afterCrash.lockedBalance.toFixed(2)), 25.00, 'Crash recovery must NEVER double-credit deposit');
    } finally {
      restoreFetch2();
    }

    // Race 3: Fresh stale lease (>60s) on an uncredited TXID CAN be reclaimed and credited once
    const txid3 = makeTxid('de03');
    doNs._seedRaw(`tx_dep:${txid3}`, 'deposit_tx_meta', {
      txid: txid3,
      status: 'processing',
      claimToken: 'abandoned-token',
      epoch: 1,
      claimedAt: Date.now() - 120000,
      leaseExpiresAt: Date.now() - 60000
    });
    const restoreFetch3 = installMockBscFetch({ txid: txid3, amountUsdt: 5 });
    try {
      const reclaimRes = await callW(env, 'POST', '/api/deposits/request', { body: { userId: '2002', amount: 5, txid: txid3 }, headers: userHeaders('2002') });
      assert.ok(reclaimRes.status === 200 || reclaimRes.status === 201, `Uncredited expired lease (>60s) must be reclaimable (got ${reclaimRes.status})`);
      const afterReclaim = await readUser(kv, '2002');
      assert.equal(Number(afterReclaim.lockedBalance.toFixed(2)), 30.00);
    } finally {
      restoreFetch3();
    }
  } finally {
    restoreFetch();
  }
});

// ---------------------------------------------------------------------------
// 3. Mining claim concurrency (2, 10, 50, 100 concurrent) + deterministic commission ID
// ---------------------------------------------------------------------------
test('Mining claim concurrency (2, 10, 50, 100 concurrent) pays exactly once with 0 free-mining commissions and 1 deterministic deposit-mining commission', async () => {
  const now = Date.now();
  const prevAnchor = now - 24 * 3600 * 1000;

  for (const concurrency of [2, 10, 50, 100]) {
    const kv = createMemoryKV({
      'zenivora:users:index': ['3001', '3002', '3003'],
      'zenivora:user:3001': makeUser('3001', {
        balance: 0,
        referralData: {
          referredBy: null,
          referrals: [
            { userId: '3002', verified: true, status: 'verified', verifiedAt: now - 86400000 * 3 },
            { userId: '3003', verified: true, status: 'verified', verifiedAt: now - 86400000 * 3 }
          ]
        }
      }),
      // Free-only miner (0 commissions allowed)
      'zenivora:user:3002': makeUser('3002', {
        balance: 0,
        lastFreeMiningClaimAt: prevAnchor,
        referralData: { referredBy: '3001', verified: true, status: 'verified', verifiedAt: now - 86400000 * 3, commissionEligible: true, mandatoryTasks: { channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' }, group: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' } } }
      }),
      // Deposit-qualified miner ($15 Bronze 3%/day = $0.45/day + $0.01/day free = $0.46/day)
      'zenivora:user:3003': makeUser('3003', {
        balance: 0,
        lockedBalance: 15,
        lastFreeMiningClaimAt: prevAnchor,
        depositMining: { lastAccruedAt: prevAnchor, pendingAccrued: 0, totalMined: 0, tierName: 'Bronze' },
        deposits: [{ id: 'DEP-M1', referenceId: 'DEP-M1', userId: '3003', amount: 15, status: 'Locked (120h)', credited: true, createdAt: now - 86400000 * 2, approvedAt: now - 86400000 * 2 }],
        referralData: { referredBy: '3001', verified: true, status: 'verified', verifiedAt: now - 86400000 * 3, commissionEligible: true, mandatoryTasks: { channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' }, group: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' } } }
      })
    });
    const { env } = makeEnv(kv);

    // Free mining burst
    const freeRes = await Promise.all(Array.from({ length: concurrency }, () =>
      callW(env, 'POST', '/api/mining/claim', { body: { userId: '3002' }, headers: userHeaders('3002') })
    ));
    const freeWins = freeRes.filter(r => r.status === 200 && r.json?.claimed === true);
    assert.equal(freeWins.length, 1, `Free mining concurrency=${concurrency} must succeed exactly once`);
    const u3002 = await readUser(kv, '3002');
    assert.equal(Number(u3002.balance.toFixed(2)), 0.01, `Free mining concurrency=${concurrency} must credit $0.01 exactly once`);
    const l1AfterFree = await readUser(kv, '3001');
    assert.equal(Number(l1AfterFree.referralEarnings.toFixed(4)), 0, 'Free mining must NEVER pay referral commissions');

    // Deposit mining burst
    const depRes = await Promise.all(Array.from({ length: concurrency }, () =>
      callW(env, 'POST', '/api/mining/claim', { body: { userId: '3003' }, headers: userHeaders('3003') })
    ));
    const depWins = depRes.filter(r => r.status === 200 && r.json?.claimed === true);
    assert.equal(depWins.length, 1, `Deposit mining concurrency=${concurrency} must succeed exactly once`);
    const u3003 = await readUser(kv, '3003');
    assert.equal(Number(u3003.balance.toFixed(2)), 5.01, `Combined daily mining ($0.01 free + $4.999 at 33.33%) concurrency=${concurrency} must credit $5.01 exactly once`);
    const l1AfterDep = await readUser(kv, '3001');
    const l1CommEntries = (l1AfterDep.rewardHistory || []).filter(h => h && h.type === 'referral_commission' && h.sourceUserId === '3003');
    assert.equal(l1CommEntries.length, 1, `L1 must receive exactly 1 commission entry from deposit mining at concurrency=${concurrency}`);
    assert.equal(Number(l1CommEntries[0].amount), 0.4999, `L1 commission rewardHistory amount must be exact 10% of $4.999 ($0.4999) at concurrency=${concurrency}`);
    assert.equal(Number(l1AfterDep.referralEarnings.toFixed(2)), 0.50, `L1 normalized referralEarnings must equal roundUsd(0.4999)=$0.50 at concurrency=${concurrency}`);
  }
});

// ---------------------------------------------------------------------------
// 4. Gift Pack open & claim concurrency (2, 10, 50 concurrent) + daily UTC cap
// ---------------------------------------------------------------------------
test('Gift Pack open/claim concurrency enforces 5/UTC day cap with zero duplicate opens or double-claims', async () => {
  const now = Date.now();
  const kv = createMemoryKV({
    'zenivora:users:index': ['4001'],
    'zenivora:user:4001': makeUser('4001', {
      balance: 0,
      lockedBalance: 10,
      deposits: [{ id: 'DEP-GP1', amount: 10, status: 'Locked (120h)', credited: true, createdAt: now - 3600000, approvedAt: now - 3600000 }],
      giftPacksAvailable: 8,
      giftPackState: {
        welcomeGranted: true,
        dailyOpenedDate: '',
        dailyOpenedCount: 0,
        dailyDepositBonusDate: '',
        recentHistory: [],
        claimedOpeningIds: [],
        pendingOpening: null,
        awardedReferralIds: []
      }
    })
  });
  const { env } = makeEnv(kv);

  // Trigger daily deposit bonus once across 20 concurrent status calls
  await Promise.all(Array.from({ length: 20 }, () => callW(env, 'GET', '/api/gifts/packs/status?userId=4001', { headers: userHeaders('4001') })));
  const afterBonus = await readUser(kv, '4001');
  assert.equal(afterBonus.giftPacksAvailable, 9, 'Daily deposit-qualified bonus (+1) must grant exactly once');

  // Fire bursts of 20 concurrent opens until daily UTC cap (5) is exhausted, claiming any pending reward with 50x concurrency
  let totalOpened = 0;
  let totalExpectedReward = 0;
  for (let round = 0; round < 7; round++) {
    const burst = await Promise.all(Array.from({ length: 20 }, () =>
      callW(env, 'POST', '/api/gifts/packs/open', { body: { userId: '4001' }, headers: userHeaders('4001') })
    ));
    const won = burst.filter(r => r.status === 200 && r.json?.ok === true);
    totalOpened += won.length;
    assert.ok(totalOpened <= 5, `Daily UTC cap of 5 must never be exceeded (opened=${totalOpened})`);
    for (const w of won) {
      const resObj = w.json.result || {};
      const oid = resObj.openingId || w.json.openingId;
      const amt = Number(resObj.amount || resObj.reward || w.json.reward || 0);
      if (amt > 0 && oid) {
        totalExpectedReward += amt;
        const claimBurst = await Promise.all(Array.from({ length: 50 }, () =>
          callW(env, 'POST', '/api/gifts/packs/claim', { body: { userId: '4001', openingId: oid }, headers: userHeaders('4001') })
        ));
        assert.equal(claimBurst.filter(r => r.status === 200 && r.json?.ok === true).length, 1, `Opening ${oid} must claim exactly once across 50 concurrent requests`);
      }
    }
    if (totalOpened === 5) break;
  }
  assert.equal(totalOpened, 5, 'Should successfully open exactly 5 packs up to daily UTC cap');
  // One extra burst of 20 concurrent opens after reaching cap must return 0 successes
  const overCapBurst = await Promise.all(Array.from({ length: 20 }, () =>
    callW(env, 'POST', '/api/gifts/packs/open', { body: { userId: '4001' }, headers: userHeaders('4001') })
  ));
  assert.equal(overCapBurst.filter(r => r.status === 200 && r.json?.ok === true).length, 0, 'Daily UTC limit of 5 must strictly block further opens');

  const finalUser = await readUser(kv, '4001');
  assert.equal(Number(finalUser.balance.toFixed(2)), Number(totalExpectedReward.toFixed(2)), 'Exact sum of pack rewards must be credited with zero double-claims');
  assert.equal(finalUser.giftPacksAvailable, 4, '9 available minus 5 opened must leave exactly 4');
});

// ---------------------------------------------------------------------------
// 5. Gift code maxUses race (2, 10, 50, 100 concurrent users + same-user retries)
// ---------------------------------------------------------------------------
test('Gift code redemption enforces maxUses across 100 concurrent users and blocks same-user double redemptions', async () => {
  const maxUses = 5;
  const userIds = Array.from({ length: 100 }, (_, i) => String(5001 + i));
  const seed = {
    'zenivora:users:index': userIds,
    'zenivora:gifts:config': [{
      id: 'GC-RACE-1',
      code: 'LIMITED5',
      reward: 0.20,
      maxUses,
      usedCount: 0,
      enabled: true,
      redeemedBy: [],
      createdAt: Date.now()
    }]
  };
  for (const uid of userIds) seed[`zenivora:user:${uid}`] = makeUser(uid);
  const kv = createMemoryKV(seed);
  const { env } = makeEnv(kv);

  // 100 distinct users racing for 5 slots
  const results = await Promise.all(userIds.map(uid =>
    callW(env, 'POST', '/api/gifts/redeem', { body: { userId: uid, code: 'LIMITED5' }, headers: userHeaders(uid) })
  ));
  const winners = results.filter(r => r.status === 200 && r.json?.ok === true);
  assert.equal(winners.length, maxUses, `Expected exactly ${maxUses} winners among 100 concurrent users, got ${winners.length}`);

  let totalCredited = 0;
  let winnerCount = 0;
  for (const uid of userIds) {
    const u = await readUser(kv, uid);
    totalCredited += Number(u.balance) || 0;
    if (u.balance > 0) winnerCount += 1;
  }
  assert.equal(winnerCount, maxUses);
  assert.equal(Number(totalCredited.toFixed(2)), Number((maxUses * 0.20).toFixed(2)));

  // Same user firing 50 duplicate redemptions on a fresh code
  const cfg = JSON.parse(await kv.get('zenivora:gifts:config'));
  cfg.push({ id: 'GC-SAME-1', code: 'ONCEONLY', reward: 0.50, maxUses: 10, usedCount: 0, enabled: true, redeemedBy: [], createdAt: Date.now() });
  await kv.put('zenivora:gifts:config', JSON.stringify(cfg));
  const dupRes = await Promise.all(Array.from({ length: 50 }, () =>
    callW(env, 'POST', '/api/gifts/redeem', { body: { userId: '5001', code: 'ONCEONLY' }, headers: userHeaders('5001') })
  ));
  const dupWins = dupRes.filter(r => r.status === 200 && r.json?.ok === true);
  assert.equal(dupWins.length, 1, 'Same user must never redeem the same code twice');
});

// ---------------------------------------------------------------------------
// 6. Admin withdrawal Rejected refund racing user withdrawal request + duplicate rejects
// ---------------------------------------------------------------------------
test('Admin withdrawal Rejected refund racing live user withdrawal and duplicate rejects stay exact and preserve 3 lifetime free slots', async () => {
  const wdId = 'WD-RACE-REFUND-1';
  const now = Date.now();
  const wdRecord = {
    id: wdId,
    referenceId: wdId,
    userId: '6001',
    amount: 1.00,
    fee: 0,
    netAmount: 1.00,
    walletAddress: VALID_BEP20_WALLET,
    network: 'BEP20',
    status: 'Pending',
    createdAt: now - 5000,
    updatedAt: now - 5000
  };
  const kv = createMemoryKV({
    'zenivora:users:index': ['6001'],
    'zenivora:user:6001': makeUser('6001', {
      balance: 0.50,
      reservedBalance: 1.00,
      totalEarned: 1.50,
      withdrawals: [wdRecord]
    }),
    [`zenivora:withdrawal:${wdId}`]: wdRecord,
    'zenivora:withdrawals:index': [wdId]
  });
  const { env } = makeEnv(kv);

  // Race: 10 duplicate admin Rejected refunds + 5 live user withdrawal requests of $0.50
  const race = await Promise.all([
    ...Array.from({ length: 10 }, () =>
      callW(env, 'POST', '/api/admin/withdrawals/status', {
        body: { withdrawalId: wdId, status: 'Rejected', reason: 'invalid destination' },
        headers: adminHeaders()
      })
    ),
    ...Array.from({ length: 5 }, () =>
      callW(env, 'POST', '/api/withdrawals/request', {
        body: { userId: '6001', amount: 0.50, walletAddress: VALID_BEP20_WALLET, network: 'BEP20' },
        headers: userHeaders('6001')
      })
    )
  ]);

  const userAfter = await readUser(kv, '6001');
  const activeNewWds = (userAfter.withdrawals || []).filter(w => w.id !== wdId && w.status !== 'Rejected');
  const rejectedOrig = (userAfter.withdrawals || []).find(w => w.id === wdId);
  assert.equal(rejectedOrig?.status, 'Rejected');
  assert.ok(activeNewWds.length <= 3, 'Free-only account must NEVER exceed 3 lifetime active withdrawals');
  const expectedBalance = Number((1.50 - activeNewWds.reduce((s, w) => s + Number(w.amount), 0)).toFixed(2));
  const expectedReserved = Number(activeNewWds.reduce((s, w) => s + Number(w.amount), 0).toFixed(2));
  assert.equal(Number(userAfter.balance.toFixed(2)), expectedBalance, 'Balance must reflect exact 1 refund minus accepted new withdrawals');
  assert.equal(Number(userAfter.reservedBalance.toFixed(2)), expectedReserved, 'Reserved balance must match active withdrawals exactly');
  assert.ok(race.some(r => r.status === 200));
});

// ---------------------------------------------------------------------------
// 7. Duplicate non-milestone task claim, admin balance idempotency, held commission release
// ---------------------------------------------------------------------------
test('Non-milestone task claims, admin balance adjustments, and held commission releases are strictly idempotent under 50x concurrency', async () => {
  const kv = createMemoryKV({
    'zenivora:users:index': ['7001'],
    'zenivora:user:7001': makeUser('7001', {
      balance: 1.00,
      totalEarned: 1.00,
      tasks: {
        task_channel: { verified: true, claimed: true },
        task_group: { verified: true, claimed: true },
        task_social: { verified: true, claimed: false }
      },
      heldCommissions: [{
        id: 'COMM-REL-1',
        sourceUserId: '7002',
        sourceTxId: 'DEP-HOLD-1',
        level: 1,
        amount: 0.75,
        status: 'on_hold',
        reason: 'manual review',
        createdAt: Date.now() - 1000
      }]
    }),
    'zenivora:tasks:config': [{
      id: 'task_social',
      title: 'Follow Social',
      reward: 0.15,
      url: 'https://example.com',
      verificationType: 'manual',
      enabled: true
    }]
  });
  const { env } = makeEnv(kv);

  const [taskRes, adjRes, commRes] = await Promise.all([
    Promise.all(Array.from({ length: 50 }, () =>
      callW(env, 'POST', '/api/tasks/claim', { body: { userId: '7001', taskId: 'task_social' }, headers: userHeaders('7001') })
    )),
    Promise.all(Array.from({ length: 50 }, () =>
      callW(env, 'POST', '/api/admin/users/balance', {
        body: { userId: '7001', balanceType: 'main', operation: 'credit', amount: 2.00, reason: 'Support bonus', idempotencyKey: 'ADMIN-ADJ-IDEM-1' },
        headers: adminHeaders()
      })
    )),
    Promise.all(Array.from({ length: 50 }, () =>
      callW(env, 'POST', '/api/admin/anti-fraud/commission-decision', {
        body: { userId: '7001', commissionId: 'COMM-REL-1', decision: 'release', reason: 'Verified clean' },
        headers: adminHeaders()
      })
    ))
  ]);

  assert.equal(taskRes.filter(r => r.status === 200 && r.json?.claimed === true && !r.json?.alreadyClaimed).length, 1, 'Non-milestone task must pay once');
  const freshAdjs = adjRes.filter(r => r.status === 200 && r.json?.ok && !r.json?.duplicate);
  const dupAdjs = adjRes.filter(r => r.status === 200 && r.json?.ok && r.json?.duplicate);
  assert.equal(freshAdjs.length, 1, 'Admin balance adjustment must apply exactly once');
  assert.equal(dupAdjs.length, 49, 'Duplicate retries with same idempotencyKey must return duplicate: true');
  assert.equal(dupAdjs[0].json.adjustment.id, freshAdjs[0].json.adjustment.id, 'Duplicate response must return original adjustment record');
  assert.equal(commRes.filter(r => r.status === 200 && r.json?.ok && !r.json?.alreadyResolved).length, 1, 'Held commission release must apply exactly once');
  assert.equal(commRes.filter(r => r.status === 200 && r.json?.ok && r.json?.alreadyResolved).length, 49, 'Duplicate held commission releases must return alreadyResolved: true');

  const u = await readUser(kv, '7001');
  // 1.00 initial + 0.15 task + 2.00 admin adj + 0.75 held commission = 3.90
  assert.equal(Number(u.balance.toFixed(2)), 3.90, 'All 3 concurrent mutation types must compose without lost updates');
});

// ---------------------------------------------------------------------------
// 8. Multi-downline concurrent commissions to the same L1–L5 ancestor
// ---------------------------------------------------------------------------
test('50 simultaneous downline commission credits to the same ancestor preserve every cent with zero duplicate tx IDs', async () => {
  const kv = createMemoryKV({
    'zenivora:users:index': ['8001'],
    'zenivora:user:8001': makeUser('8001', { balance: 0, referralEarnings: 0 })
  });
  const { env, doNs } = makeEnv(kv);
  const userStub = doNs.get(doNs.idFromName('user:8001'));

  const calls = Array.from({ length: 50 }, (_, i) => {
    const req = new Request('https://do.internal/user/commission-credit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipientId: '8001',
        commissionId: `REFCOM:DEP-MULTI-${i}:L${(i % 5) + 1}:8001`,
        sourceUserId: String(8100 + i),
        sourceTxId: `DEP-MULTI-${i}`,
        level: (i % 5) + 1,
        rate: 10,
        amount: 0.25,
        sourceType: 'deposit',
        now: Date.now()
      })
    });
    return userStub.fetch(req).then(r => r.json());
  });
  const results = await Promise.all(calls);
  assert.equal(results.filter(r => r.ok && !r.duplicated).length, 50);

  const ancestor = await readUser(kv, '8001');
  assert.equal(Number(ancestor.balance.toFixed(2)), 12.50, '50 × $0.25 commissions must equal exact $12.50');
  assert.equal(Number(ancestor.referralEarnings.toFixed(2)), 12.50);
});

// ---------------------------------------------------------------------------
// 9. Concurrent wallet / admin status / profile updates alongside balance edits
// ---------------------------------------------------------------------------
test('Concurrent wallet, admin status, and balance updates never overwrite each other', async () => {
  const kv = createMemoryKV({
    'zenivora:users:index': ['9001'],
    'zenivora:user:9001': makeUser('9001', { balance: 1.00, totalEarned: 1.00 })
  });
  const { env } = makeEnv(kv);

  await Promise.all([
    callW(env, 'POST', '/api/user/wallet', { body: { userId: '9001', wallet: VALID_BEP20_WALLET }, headers: userHeaders('9001') }),
    callW(env, 'POST', '/api/admin/users/status', { body: { userId: '9001', miningDisabled: true, reason: 'check' }, headers: adminHeaders() }),
    ...Array.from({ length: 10 }, (_, i) =>
      callW(env, 'POST', '/api/admin/users/balance', {
        body: { userId: '9001', balanceType: 'main', operation: 'credit', amount: 0.50, reason: `adj ${i}`, idempotencyKey: `MIX-ADJ-${i}` },
        headers: adminHeaders()
      })
    )
  ]);

  const u = await readUser(kv, '9001');
  assert.equal(u.wallet.toLowerCase(), VALID_BEP20_WALLET.toLowerCase(), 'Wallet update must persist');
  assert.equal(u.miningDisabled, true, 'Admin status toggle must persist');
  assert.equal(Number(u.balance.toFixed(2)), 6.00, '1.00 + 10 × 0.50 = 6.00 with zero lost balance updates');
});

// ---------------------------------------------------------------------------
// 10. Express server.js & Worker/underscore parity checks
// ---------------------------------------------------------------------------
test('Express server.js enforces cross-locked admin deposit approval and deterministic mining commission tx ID; worker.js matches _worker.js', () => {
  const w1 = fs.readFileSync('worker.js');
  const w2 = fs.readFileSync('_worker.js');
  assert.equal(w1.equals(w2), true, 'worker.js and _worker.js must remain byte-for-byte identical');

  const serverSrc = fs.readFileSync('server.js', 'utf8');
  assert.match(serverSrc, /MINING-DEP-\$\{cleanId\}-\$\{claimResult\.lastFreeMiningClaimAt/, 'server.js must use deterministic mining commission tx ID');
  const approveIdx = serverSrc.indexOf("app.post('/api/admin/deposits/approve'");
  assert.ok(approveIdx > 0, 'server.js must define /api/admin/deposits/approve');
  const approveBlock = serverSrc.slice(approveIdx, approveIdx + 9500);
  assert.match(approveBlock, /depositTxLocks\.has\(/, 'server.js admin deposit approve must share depositTxLocks');
  assert.match(approveBlock, /zenivora:deposit:credited:\$\{txidLower\}/, 'server.js admin deposit approve must check/write normalized lowercase credit guard key');
  assert.match(approveBlock, /depositTxLocks\.delete\(/, 'server.js admin deposit approve must release depositTxLocks in finally');
});

// ---------------------------------------------------------------------------
// 11. Matured 120h deposit unlock inside user:<id> DO (no self-deadlock & safe write ordering)
// ---------------------------------------------------------------------------
test('Matured 120h deposit unlock inside user DO (mining claim & gift open) avoids self-deadlock and writes unlockGuardKey strictly AFTER user state', async () => {
  const now = Date.now();
  const maturedDep = {
    id: 'DEP-MATURE-1',
    referenceId: 'DEP-MATURE-1',
    userId: '9101',
    amount: 10.00,
    verifiedAmount: 10.00,
    txid: makeTxid('9101'),
    status: 'Locked (120h)',
    credited: true,
    unlocked: false,
    approvedAt: now - 130 * 3600 * 1000,
    unlockAt: now - 10 * 3600 * 1000,
    createdAt: now - 130 * 3600 * 1000
  };
  const writeOrder = [];
  const kv = createMemoryKV({
    'zenivora:users:index': ['9101'],
    'zenivora:user:9101': makeUser('9101', {
      balance: 0,
      lockedBalance: 10.00,
      lastFreeMiningClaimAt: now - 24 * 3600 * 1000,
      depositMining: { lastAccruedAt: now - 24 * 3600 * 1000, pendingAccrued: 0, totalMined: 0, tierName: 'Bronze' },
      deposits: [maturedDep],
      giftPacksAvailable: 1
    }),
    'zenivora:deposit:DEP-MATURE-1': maturedDep,
    'zenivora:deposits:index': ['DEP-MATURE-1']
  });
  const origPut = kv.put.bind(kv);
  kv.put = async (k, v) => {
    if (k === 'zenivora:user:9101' || k === 'zenivora:deposit:unlocked:DEP-MATURE-1') {
      writeOrder.push(k);
    }
    return origPut(k, v);
  };
  const { env } = makeEnv(kv);

  // Concurrent mining claim + gift pack open must NOT deadlock even with matured deposit!
  const [mineRes, giftRes] = await Promise.race([
    Promise.all([
      callW(env, 'POST', '/api/mining/claim', { body: { userId: '9101' }, headers: userHeaders('9101') }),
      callW(env, 'POST', '/api/gifts/packs/open', { body: { userId: '9101' }, headers: userHeaders('9101') })
    ]),
    new Promise((_, reject) => setTimeout(() => reject(new Error('SELF_DEADLOCK_DETECTED_IN_USER_DO')), 4000))
  ]);
  assert.equal(mineRes.status, 200, 'Mining claim must succeed without deadlocking on matured deposit unlock');
  assert.equal(giftRes.status, 200, 'Gift open must succeed without deadlocking on matured deposit unlock');

  const userAfter = await readUser(kv, '9101');
  assert.equal(userAfter.lockedBalance, 0, 'Matured principal must move out of lockedBalance');
  assert.ok(userAfter.balance >= 10.01, `Unlocked $10.00 principal + mining reward must be credited once (got ${userAfter.balance})`);
  const depAfter = userAfter.deposits.find(d => d.id === 'DEP-MATURE-1');
  assert.equal(depAfter.status, 'Completed');
  assert.equal(depAfter.unlocked, true);

  const userWriteIdx = writeOrder.indexOf('zenivora:user:9101');
  const guardWriteIdx = writeOrder.indexOf('zenivora:deposit:unlocked:DEP-MATURE-1');
  assert.ok(userWriteIdx >= 0 && guardWriteIdx > userWriteIdx, `User state must be written BEFORE unlock guard key (order=${JSON.stringify(writeOrder)})`);
  assert.ok(await kv.get('zenivora:deposit:unlocked:DEP-MATURE-1'), 'Unlock guard key must exist after commit');
});

// ---------------------------------------------------------------------------
// 12. Crash after saveUserState before DO/KV markers (admin-balance, deposit, commission, gift-code, task)
// ---------------------------------------------------------------------------
test('Crash after saveUserState before DO/KV markers recovers idempotently with zero double-credits and backfills missing markers', async () => {
  const now = Date.now();
  const txid = makeTxid('c501');
  const kv = createMemoryKV({
    'zenivora:users:index': ['9201', '9202'],
    'zenivora:user:9201': makeUser('9201', {
      balance: 5.00,
      lockedBalance: 12.00,
      totalEarned: 5.00,
      // Simulate crash right after saveUserState on admin balance adjustment (NO DO/KV markers exist!)
      balanceAdjustments: [{
        id: 'ADJ-CRASH-1',
        idempotencyKey: 'CRASH-ADJ-KEY-1',
        balanceType: 'main',
        operation: 'credit',
        amount: 2.00,
        previousBalance: 3.00,
        newBalance: 5.00,
        reason: 'Support credit',
        adminId: 'admin',
        createdAt: now - 5000
      }],
      // Simulate crash right after saveUserState on deposit credit (NO DO/KV markers, global record still Pending Review!)
      deposits: [{
        id: 'DEP-CRASH-REC-1',
        referenceId: 'DEP-CRASH-REC-1',
        userId: '9201',
        amount: 12.00,
        verifiedAmount: 12.00,
        txid,
        status: 'Locked (120h)',
        credited: true,
        approvedAt: now - 5000,
        createdAt: now - 6000
      }],
      // Simulate crash right after saveUserState on commission credit (NO DO/KV markers!)
      rewardHistory: [{
        id: 'REFCOM:DEP-X:L1:9201',
        type: 'referral_commission',
        level: 1,
        rate: 10,
        sourceUserId: '9202',
        sourceTxId: 'DEP-X',
        amount: 1.00,
        claimedAt: now - 5000
      }],
      // Simulate crash right after saveUserState on gift code redeem & task claim (NO DO markers!)
      redeemedGiftCodes: ['CRASHGC'],
      tasks: { task_channel: { verified: true, claimed: true }, task_group: { verified: true, claimed: true }, task_crash: { verified: true, claimed: true } },
      claimedTasks: ['task_crash']
    }),
    'zenivora:user:9202': makeUser('9202', { balance: 1.00, totalEarned: 1.00 }),
    'zenivora:deposit:DEP-CRASH-REC-1': {
      id: 'DEP-CRASH-REC-1',
      referenceId: 'DEP-CRASH-REC-1',
      userId: '9201',
      amount: 12.00,
      txid,
      status: 'Pending Review',
      credited: false,
      createdAt: now - 6000
    },
    'zenivora:deposits:index': ['DEP-CRASH-REC-1']
  });
  const { env, doNs } = makeEnv(kv);

  // 1) Admin balance retry after crash
  const adjRetry = await callW(env, 'POST', '/api/admin/users/balance', {
    body: { userId: '9201', balanceType: 'main', operation: 'credit', amount: 2.00, reason: 'Support credit', idempotencyKey: 'CRASH-ADJ-KEY-1' },
    headers: adminHeaders()
  });
  assert.equal(adjRetry.status, 200);
  assert.equal(adjRetry.json.duplicate, true);
  assert.equal(adjRetry.json.adjustment.id, 'ADJ-CRASH-1');
  assert.ok(await kv.get('zenivora:admin:adj:CRASH-ADJ-KEY-1'), 'Admin adj KV mirror must be backfilled');

  // Reusing same idempotencyKey on a DIFFERENT user must NOT return 9201's adjustment
  const adjOtherUser = await callW(env, 'POST', '/api/admin/users/balance', {
    body: { userId: '9202', balanceType: 'main', operation: 'credit', amount: 3.00, reason: 'Different user', idempotencyKey: 'CRASH-ADJ-KEY-1' },
    headers: adminHeaders()
  });
  assert.equal(adjOtherUser.status, 200);
  assert.equal(adjOtherUser.json.duplicate, undefined, 'Different user must not collide with 9201 idempotency record');
  assert.equal((await readUser(kv, '9202')).balance, 4.00);

  // 2) Deposit credit retry after crash backfills DO marker, KV guard, tx index, and global deposit record
  const uStub = doNs.get(doNs.idFromName('user:9201'));
  const depRetry = await uStub.fetch(new Request('https://do.internal/user/deposit-credit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      userId: '9201',
      deposit: { id: 'DEP-CRASH-REC-1', txid, amount: 12.00, verifiedAmount: 12.00, status: 'Locked (120h)', credited: true },
      now
    })
  })).then(r => r.json());
  assert.equal(depRetry.alreadyCredited, true);
  assert.ok(await kv.get(`zenivora:deposit:credited:${txid}`), 'Deposit credit guard KV must be backfilled');
  assert.equal(await kv.get(`zenivora:deposit:tx:${txid}`), 'DEP-CRASH-REC-1', 'Deposit tx index KV must be backfilled');
  assert.equal(JSON.parse(await kv.get('zenivora:deposit:DEP-CRASH-REC-1')).status, 'Locked (120h)', 'Global deposit record must be repaired');

  // 3) Commission credit retry after crash backfills KV mirror
  const commRetry = await uStub.fetch(new Request('https://do.internal/user/commission-credit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recipientId: '9201',
      commissionId: 'REFCOM:DEP-X:L1:9201',
      sourceUserId: '9202',
      sourceTxId: 'DEP-X',
      level: 1,
      rate: 10,
      amount: 1.00,
      now
    })
  })).then(r => r.json());
  assert.equal(commRetry.duplicated, true);
  assert.ok(await kv.get('zenivora:idemp:ref_comm:DEP-X:L1:9201'), 'Commission idempotency KV mirror must be backfilled');

  // 4) Gift code & task claim retries after crash backfill DO markers
  const gcRetry = await uStub.fetch(new Request('https://do.internal/user/gift-redeem', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: '9201', code: 'CRASHGC', reward: 0.50, now })
  })).then(r => r.json());
  assert.equal(gcRetry.error, 'ALREADY_REDEEMED');
  const taskRetry = await uStub.fetch(new Request('https://do.internal/user/task-claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: '9201', taskId: 'task_crash', reward: 0.25, now })
  })).then(r => r.json());
  assert.equal(taskRetry.alreadyClaimed, true);

  // Confirm 9201 balances were NEVER double-credited across all 5 recovery retries
  const u9201After = await readUser(kv, '9201');
  assert.equal(u9201After.balance, 5.00);
  assert.equal(u9201After.lockedBalance, 12.00);
  const inspected = doNs._inspect('user:9201');
  assert.ok(inspected['redeemed_gc:CRASHGC'], 'Gift code DO marker must be backfilled');
  assert.ok(inspected['claimed_task:task_crash'], 'Task claim DO marker must be backfilled');
  assert.ok(inspected['credited_tx:' + txid], 'Deposit DO marker must be backfilled');
  assert.ok(inspected['admin_adj:CRASH-ADJ-KEY-1'], 'Admin adj DO marker must be backfilled');
});

// ---------------------------------------------------------------------------
// 13. Stale referrer mirror recovery via GET /api/referrals/verification-status
// ---------------------------------------------------------------------------
test('GET /api/referrals/verification-status restores stale parent referral mirror entry without awarding duplicate Gift Packs', async () => {
  const now = Date.now();
  const kv = createMemoryKV({
    'zenivora:users:index': ['9301', '9302'],
    'zenivora:user:9301': makeUser('9301', {
      giftPacksAvailable: 1,
      giftPackStats: { welcomePackGranted: true, awardedReferralIds: ['9302'] },
      referralData: {
        referredBy: null,
        referrals: [{
          userId: '9302',
          verified: false,
          status: 'reverification_required',
          commissionEligible: false,
          membershipRevokedAt: now - 3600000,
          verifiedAt: now - 86400000 * 2,
          packAwarded: true
        }]
      }
    }),
    'zenivora:user:9302': makeUser('9302', {
      referralData: {
        referredBy: '9301',
        verified: true,
        status: 'reverification_required',
        commissionEligible: false,
        membershipRevokedAt: now - 3600000,
        verifiedAt: now - 86400000 * 2,
        packAwarded: true,
        mandatoryTasks: {
          channel: { joined: false, verified: false, status: 'not_joined' },
          group: { joined: false, verified: false, status: 'not_joined' }
        }
      }
    })
  });
  const { env } = makeEnv(kv);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true, result: { status: 'member' } }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
  try {
    const res = await callW(env, 'GET', '/api/referrals/verification-status?userId=9302', { headers: userHeaders('9302') });
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);

    const parent = await readUser(kv, '9301');
    const child = await readUser(kv, '9302');
    assert.equal(child.referralData.status, 'verified');
    assert.equal(child.referralData.verified, true);
    assert.equal(child.referralData.commissionEligible, true);
    assert.equal(child.referralData.membershipRevokedAt, null);

    // Parent mirror MUST be restored to verified with NO duplicate Gift Pack!
    const entry = parent.referralData.referrals.find(e => String(e.userId) === '9302');
    assert.equal(entry.verified, true, 'Stale referrer mirror entry must be restored to verified');
    assert.equal(entry.status, 'verified');
    assert.equal(entry.commissionEligible, true);
    assert.equal(entry.membershipRevokedAt, null);
    assert.equal(parent.giftPacksAvailable, 1, 'Recovery must NOT award a duplicate Gift Pack');

    // Milestone counter & L1–L5 tree immediately recognize restored referral
    assert.equal(countStrictVerifiedDirectReferrals('9301', [parent, child]), 1);
    const tree = buildReferralTreeForUser('9301', [parent, child]);
    assert.equal(tree.totalVerifiedReferrals, 1);
    assert.equal(tree.levels[1].length, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 14. Deterministic L1–L5 pagination tie-breaker & pending ancestor descendant visibility
// ---------------------------------------------------------------------------
test('Referral tree keeps descendants visible through pending L1/L2 ancestors and paginates tied members deterministically with zero duplicates or omissions', () => {
  const fixedTs = 1750000000000;
  const users = [
    makeUser('9400', { firstName: 'Root' }),
    // Pending L1 ancestor with identical displayName/joinedAt ties across siblings
    makeUser('9401', { firstName: 'Same Name', username: '', createdAt: fixedTs, referralData: { referredBy: '9400', verified: false, status: 'pending', mandatoryTasks: { channel: { joined: false, verified: false }, group: { joined: false, verified: false } } } }),
    makeUser('9402', { firstName: 'Same Name', username: '', createdAt: fixedTs, referralData: { referredBy: '9400', verified: false, status: 'pending', mandatoryTasks: { channel: { joined: false, verified: false }, group: { joined: false, verified: false } } } }),
    makeUser('9403', { firstName: 'Same Name', username: '', createdAt: fixedTs, referralData: { referredBy: '9400', verified: false, status: 'pending', mandatoryTasks: { channel: { joined: false, verified: false }, group: { joined: false, verified: false } } } }),
    makeUser('9404', { firstName: 'Same Name', username: '', createdAt: fixedTs, referralData: { referredBy: '9400', verified: false, status: 'pending', mandatoryTasks: { channel: { joined: false, verified: false }, group: { joined: false, verified: false } } } }),
    // Pending L2 under pending L1
    makeUser('9411', { firstName: 'Pending L2', createdAt: fixedTs, referralData: { referredBy: '9401', verified: false, status: 'pending', mandatoryTasks: { channel: { joined: false, verified: false }, group: { joined: false, verified: false } } } }),
    // Verified L3 under pending L2 under pending L1
    makeUser('9421', { firstName: 'Verified L3', createdAt: fixedTs, referralData: { referredBy: '9411', verified: true, status: 'verified', verifiedAt: fixedTs, mandatoryTasks: { channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' }, group: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' } } } }),
    // Verified L4 & L5 descendants
    makeUser('9431', { firstName: 'Verified L4', createdAt: fixedTs, referralData: { referredBy: '9421', verified: true, status: 'verified', verifiedAt: fixedTs, mandatoryTasks: { channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' }, group: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' } } } }),
    makeUser('9441', { firstName: 'Verified L5', createdAt: fixedTs, referralData: { referredBy: '9431', verified: true, status: 'verified', verifiedAt: fixedTs, mandatoryTasks: { channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' }, group: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' } } } })
  ];

  // Reverse input order must produce IDENTICAL pagination ordering thanks to _internalId tie-breaker
  const p1A = buildReferralMembersPagePayload('9400', users, { level: 1, page: 1, limit: 2, includePending: true });
  const p2A = buildReferralMembersPagePayload('9400', users, { level: 1, page: 2, limit: 2, includePending: true });
  const p1B = buildReferralMembersPagePayload('9400', [...users].reverse(), { level: 1, page: 1, limit: 2, includePending: true });
  const p2B = buildReferralMembersPagePayload('9400', [...users].reverse(), { level: 1, page: 2, limit: 2, includePending: true });
  assert.deepEqual(p1A.members, p1B.members);
  assert.deepEqual(p2A.members, p2B.members);
  assert.equal(p1A.members.length + p2A.members.length, 4);

  const tree = buildReferralTreeForUser('9400', users);
  assert.equal(tree.lifetimeTotalReferrals, 8);
  assert.equal(tree.totalVerifiedReferrals, 3); // L3, L4, L5
  assert.equal(tree.levels[1].length, 0);
  assert.equal(tree.levels[2].length, 0);
  assert.equal(tree.levels[3].length, 1);
  assert.equal(tree.levels[4].length, 1);
  assert.equal(tree.levels[5].length, 1);
  assert.equal(countStrictVerifiedDirectReferrals('9400', users), 0, 'L3–L5 descendants must never count toward direct L1 milestones');

  const htmlSrc = fs.readFileSync('index.html', 'utf8');
  assert.match(htmlSrc, /Number\(data\.page\)\s*>\s*Number\(prev\.page \|\| 0\)/, 'index.html Load More pagination must append only strictly subsequent pages without dropping distinct same-name members');
});

// ---------------------------------------------------------------------------
// 15. Worker/Express parity checks for verification-status mirror sync & admin-balance recovery
// ---------------------------------------------------------------------------
test('Worker and Express both mirror restored/revoked referral status to referrer and recover admin balanceAdjustments before applying', () => {
  const workerSrc = fs.readFileSync('worker.js', 'utf8');
  const serverSrc = fs.readFileSync('server.js', 'utf8');
  assert.match(workerSrc, /\/referrer\/sync-entry-status/);
  assert.match(workerSrc, /state\.balanceAdjustments\.find\(a => a && a\.idempotencyKey === cleanIdem\)/);
  assert.match(workerSrc, /flushDepositUnlockGuardsKV/);
  assert.match(serverSrc, /state\.balanceAdjustments\.find\(a => a && a\.idempotencyKey === cleanIdem\)/);
  assert.match(serverSrc, /refreshReferrerTotalCountBestEffortDisk\(refParentId\)/);
  assert.match(serverSrc, /syncDepositMiningForUser\(state, appPayload, now, \{ accrueOnly: true, skipSave: true \}\)/);
});

// ---------------------------------------------------------------------------
// 16. Admin anti-fraud approve MUST require live Telegram membership in BOTH chats
// ---------------------------------------------------------------------------
test('POST /api/admin/anti-fraud/decision approve blocks fake verification unless BOTH @ZenivoraUpdate and @ZenivoraCommunity are confirmed joined', async () => {
  const now = Date.now();
  const kv = createMemoryKV({
    'zenivora:users:index': ['9501', '9502'],
    'zenivora:user:9501': makeUser('9501', { giftPacksAvailable: 0, giftPackStats: { welcomePackGranted: true, awardedReferralIds: [] } }),
    'zenivora:user:9502': makeUser('9502', {
      referralData: {
        referredBy: '9501',
        verified: false,
        status: 'flagged_high_risk',
        blockedByRisk: true,
        commissionEligible: false,
        mandatoryTasks: {
          channel: { joined: false, verified: false, status: 'not_joined' },
          group: { joined: false, verified: false, status: 'not_joined' }
        }
      },
      security: { riskLevel: 'HIGH', blockedByRisk: true, riskScore: 85 }
    })
  });
  const { env } = makeEnv(kv);
  const origFetch = globalThis.fetch;

  const mockChats = (channelPayload, groupPayload, httpStatus = 200) => {
    globalThis.fetch = async (url) => {
      const s = String(url);
      const isChannel = s.includes('ZenivoraUpdate');
      return new Response(JSON.stringify(isChannel ? channelPayload : groupPayload), {
        status: httpStatus,
        headers: { 'Content-Type': 'application/json' }
      });
    };
  };

  try {
    // 1) Telegram 500 error -> fail closed (502), NOT verified, 0 Gift Packs
    mockChats({ ok: false, error_code: 500, description: 'Internal error' }, { ok: false, error_code: 500, description: 'Internal error' }, 500);
    const errRes = await callW(env, 'POST', '/api/admin/anti-fraud/decision', {
      body: { userId: '9502', decision: 'approve', reason: 'Manual review' },
      headers: adminHeaders()
    });
    assert.equal(errRes.status, 502);
    assert.equal(errRes.json.verified, false);
    assert.equal((await readUser(kv, '9501')).giftPacksAvailable, 0);

    // 2) Channel joined, group restricted non-member (is_member: false) -> risk cleared, remains Pending, 0 Gift Packs
    mockChats(
      { ok: true, result: { status: 'member' } },
      { ok: true, result: { status: 'restricted', is_member: false } }
    );
    const partialRes = await callW(env, 'POST', '/api/admin/anti-fraud/decision', {
      body: { userId: '9502', decision: 'approve', reason: 'Manual review' },
      headers: adminHeaders()
    });
    assert.equal(partialRes.status, 200);
    assert.equal(partialRes.json.verified, false);
    assert.equal(partialRes.json.packsAwarded, 0);
    assert.equal((await readUser(kv, '9501')).giftPacksAvailable, 0);
    const childAfterPartial = await readUser(kv, '9502');
    assert.equal(childAfterPartial.referralData.verified, false);
    assert.equal(childAfterPartial.referralData.status, 'pending');
    assert.equal(childAfterPartial.referralData.commissionEligible, false);

    // 3) Both joined authoritatively -> Verified + EXACTLY 1 Gift Pack
    mockChats(
      { ok: true, result: { status: 'member' } },
      { ok: true, result: { status: 'restricted', is_member: true } }
    );
    const okRes = await callW(env, 'POST', '/api/admin/anti-fraud/decision', {
      body: { userId: '9502', decision: 'approve', reason: 'Confirmed joined both' },
      headers: adminHeaders()
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.verified, true);
    assert.equal(okRes.json.packsAwarded, 1);
    assert.equal((await readUser(kv, '9501')).giftPacksAvailable, 1);

    // 4) Repeated approve -> idempotent, 0 additional Gift Packs
    const dupRes = await callW(env, 'POST', '/api/admin/anti-fraud/decision', {
      body: { userId: '9502', decision: 'approve', reason: 'Retry' },
      headers: adminHeaders()
    });
    assert.equal(dupRes.status, 200);
    assert.equal(dupRes.json.packsAwarded, 0);
    assert.equal((await readUser(kv, '9501')).giftPacksAvailable, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

// ---------------------------------------------------------------------------
// 17. Direct adminResolveFlaggedReferral never fabricates admin_approved membership
// ---------------------------------------------------------------------------
test('adminResolveFlaggedReferral refuses fake verification without membership evidence or live check', () => {
  const now = Date.now();
  const ref = makeUser('9511', { giftPacksAvailable: 0 });
  const childNoEvidence = makeUser('9512', {
    referralData: { referredBy: '9511', verified: false, status: 'flagged_high_risk', blockedByRisk: true }
  });

  const liveReqFail = adminResolveFlaggedReferral(ref, childNoEvidence, 'approve', {
    now,
    adminId: 'admin',
    requireLiveMembership: true
  });
  assert.equal(liveReqFail.ok, false);
  assert.equal(liveReqFail.verified, false);
  assert.equal(liveReqFail.packsAwarded, 0);
  assert.equal(liveReqFail.error, 'MEMBERSHIP_CHECK_REQUIRED');
  assert.equal(ref.giftPacksAvailable, 0);

  const noEvidenceRes = adminResolveFlaggedReferral(ref, childNoEvidence, 'approve', {
    now,
    adminId: 'admin'
  });
  assert.equal(noEvidenceRes.ok, true);
  assert.equal(noEvidenceRes.verified, false);
  assert.equal(noEvidenceRes.packsAwarded, 0);
  assert.equal(childNoEvidence.referralData.verified, false);
  assert.equal(childNoEvidence.referralData.status, 'pending');
  assert.equal(ref.giftPacksAvailable, 0);
});

// ---------------------------------------------------------------------------
// 18. Privacy-safe read-only admin referral verification audit endpoint & classifier
// ---------------------------------------------------------------------------
test('GET /api/admin/referrals/audit requires admin auth, classifies all 9 categories without PII, and never mutates data', async () => {
  const now = Date.now();
  const users = [
    makeUser('9600', { username: 'SecretRoot', referralData: { referredBy: null, referrals: [{ userId: '9999', verified: true }] } }),
    makeUser('9601', { referralData: { referredBy: '9600', verified: true, status: 'verified', verifiedAt: now, mandatoryTasks: { channel: { joined: true, verified: true, telegramStatus: 'member' }, group: { joined: true, verified: true, telegramStatus: 'member' } } } }),
    makeUser('9602', { deposits: [{ id: 'D1', amount: 5, status: 'Locked (120h)', credited: true }], referralData: { referredBy: '9600', verified: true, status: 'verified', verifiedAt: now, packAwarded: true, commissionEligible: true, mandatoryTasks: { channel: { joined: true, verified: true, telegramStatus: 'admin_approved' }, group: { joined: true, verified: true, telegramStatus: 'admin_approved' } } } }),
    makeUser('9603', { referralData: { referredBy: '9600', verified: false, status: 'pending', mandatoryTasks: { channel: { joined: true, verified: false, telegramStatus: 'member' }, group: { joined: false, verified: false, telegramStatus: 'left' } } } }),
    makeUser('9604', { referralData: { referredBy: '9600', verified: false, status: 'pending', mandatoryTasks: { channel: { joined: false, verified: false, telegramStatus: 'left' }, group: { joined: true, verified: false, telegramStatus: 'member' } } } }),
    makeUser('9605', { referralData: { referredBy: '9600', verified: false, status: 'pending', packAwarded: true, commissionEligible: true, mandatoryTasks: { channel: { joined: false, verified: false, telegramStatus: 'left' }, group: { joined: false, verified: false, telegramStatus: 'left' } } } }),
    makeUser('9606', { referralData: { referredBy: '9600', verified: true, status: 'reverification_required', commissionEligible: false, membershipRevokedAt: now - 1000 } }),
    makeUser('9607', { status: 'suspended', referralData: { referredBy: '9600', verified: false, status: 'pending' } })
  ];
  const seed = { 'zenivora:users:index': users.map(u => u.userId) };
  for (const u of users) seed['zenivora:user:' + u.userId] = u;
  const kv = createMemoryKV(seed);
  const { env } = makeEnv(kv);

  const unauth = await callW(env, 'GET', '/api/admin/referrals/audit');
  assert.equal(unauth.status, 401);

  const res = await callW(env, 'GET', '/api/admin/referrals/audit', { headers: adminHeaders() });
  assert.equal(res.status, 200);
  assert.equal(res.json.readOnly, true);
  assert.equal(res.json.categories.verifiedBothConfirmed.count, 1);
  assert.equal(res.json.categories.verifiedMembershipUnavailable.count, 1);
  assert.equal(res.json.categories.pendingChannelOnly.count, 1);
  assert.equal(res.json.categories.pendingGroupOnly.count, 1);
  assert.equal(res.json.categories.pendingNeitherJoined.count, 1);
  assert.equal(res.json.categories.reverificationRequired.count, 1);
  assert.equal(res.json.categories.suspendedOrFlagged.count, 1);
  assert.equal(res.json.categories.invalidCircularSelfOrOrphan.count, 1);
  assert.equal(res.json.financialRiskSummary.uncertainAdminApprovedCount, 1);
  assert.equal(res.json.financialRiskSummary.uncertainWithQualifyingDeposit, 1);
  assert.equal(res.json.financialRiskSummary.pendingWithPackAwarded, 1);
  assert.equal(JSON.stringify(res.json).includes('SecretRoot'), false, 'Audit payload must not expose private usernames');

  // Verify shared library helper matches Worker endpoint
  const libReport = buildReferralVerificationAuditReport(users);
  assert.deepEqual(libReport.categories.verifiedBothConfirmed.count, res.json.categories.verifiedBothConfirmed.count);
  assert.deepEqual(libReport.categories.verifiedMembershipUnavailable.count, res.json.categories.verifiedMembershipUnavailable.count);
});

// ---------------------------------------------------------------------------
// 19. Invalid direct L1 referral cannot unlock commissions, milestones, or unlimited withdrawals
// ---------------------------------------------------------------------------
test('Invalid direct L1 referral with deposit cannot unlock unlimited withdrawals, commissions, or milestones; mandatory tasks cannot use link_visit shortcut', () => {
  const now = Date.now();
  const parent = makeUser('9700', {
    referralData: {
      referredBy: null,
      referrals: [
        { userId: '9701', verified: false, status: 'pending' },
        { userId: '9702', verified: true, status: 'verified', verifiedAt: now }
      ]
    }
  });
  const pendingChildWithDeposit = makeUser('9701', {
    deposits: [{ id: 'DEP-INV-1', amount: 5, status: 'Locked (120h)', credited: true }],
    referralData: {
      referredBy: '9700',
      verified: false,
      status: 'pending',
      commissionEligible: false,
      mandatoryTasks: {
        channel: { joined: true, verified: false, telegramStatus: 'member' },
        group: { joined: false, verified: false, telegramStatus: 'restricted' }
      }
    }
  });
  const adminApprovedOnlyChild = makeUser('9702', {
    referralData: {
      referredBy: '9700',
      verified: true,
      status: 'verified',
      verifiedAt: now,
      mandatoryTasks: {
        channel: { joined: true, verified: true, telegramStatus: 'admin_approved' },
        group: { joined: true, verified: true, telegramStatus: 'admin_approved' }
      }
    }
  });

  const lookup = (id) => ({ '9701': pendingChildWithDeposit, '9702': adminApprovedOnlyChild })[id] || null;
  assert.equal(hasDirectReferralQualifyingDeposit(parent, lookup, 3), false);
  assert.equal(isReferralCommissionEligible('9700', pendingChildWithDeposit), false);
  assert.equal(countStrictVerifiedDirectReferrals('9700', [parent, pendingChildWithDeposit, adminApprovedOnlyChild]), 0);

  const workerSrc = fs.readFileSync('worker.js', 'utf8');
  const serverSrc = fs.readFileSync('server.js', 'utf8');
  const htmlSrc = fs.readFileSync('index.html', 'utf8');
  assert.match(workerSrc, /!mandatoryKind && \(taskDef\.verificationType === 'link_visit'/);
  assert.match(serverSrc, /!mandatoryKind && \(taskDef\.verificationType === 'link_visit'/);
  assert.match(htmlSrc, /_lastAutoVerifyMembershipAt/);
});

// ---------------------------------------------------------------------------
// 20. Legacy verified:true records without authoritative proof earn ZERO financial benefits
// ---------------------------------------------------------------------------
test('Legacy verified records (missing mandatoryTasks, missing telegramStatus, admin_approved, orphan parent entry) generate zero financial benefits while preserved in history', () => {
  const now = Date.now();
  const parent = makeUser('9800', {
    balance: 2.50,
    referralEarnings: 1.25,
    giftPacksAvailable: 1,
    referralData: {
      referredBy: null,
      referrals: [
        { userId: '9801', firstName: 'Missing MT', verified: true, status: 'verified', verifiedAt: now - 50000, packAwarded: true },
        { userId: '9802', firstName: 'Missing TG Status', verified: true, status: 'verified', verifiedAt: now - 40000, packAwarded: true },
        { userId: '9803', firstName: 'Admin Approved', verified: true, status: 'verified', verifiedAt: now - 30000, packAwarded: true },
        { userId: '9804', firstName: 'Orphan Entry', verified: true, status: 'verified', verifiedAt: now - 20000, packAwarded: true }
      ]
    }
  });
  const missingMt = makeUser('9801', {
    firstName: 'Missing MT',
    deposits: [{ id: 'DEP-LEG-1', userId: '9801', amount: 10, verifiedAmount: 10, status: 'Locked (120h)', credited: true }],
    referralData: { referredBy: '9800', verified: true, status: 'verified', verifiedAt: now - 50000, commissionEligible: true }
  });
  const missingTgStatus = makeUser('9802', {
    firstName: 'Missing TG Status',
    deposits: [{ id: 'DEP-LEG-2', userId: '9802', amount: 10, verifiedAmount: 10, status: 'Locked (120h)', credited: true }],
    referralData: {
      referredBy: '9800',
      verified: true,
      status: 'verified',
      verifiedAt: now - 40000,
      commissionEligible: true,
      mandatoryTasks: {
        channel: { joined: true, verified: true, status: 'verified' },
        group: { joined: true, verified: true, status: 'verified' }
      }
    }
  });
  const adminApprovedTag = makeUser('9803', {
    firstName: 'Admin Approved',
    deposits: [{ id: 'DEP-LEG-3', userId: '9803', amount: 10, verifiedAmount: 10, status: 'Locked (120h)', credited: true }],
    referralData: {
      referredBy: '9800',
      verified: true,
      status: 'verified',
      verifiedAt: now - 30000,
      commissionEligible: true,
      mandatoryTasks: {
        channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'admin_approved' },
        group: { joined: true, verified: true, status: 'verified', telegramStatus: 'admin_approved' }
      }
    }
  });

  const users = [parent, missingMt, missingTgStatus, adminApprovedTag];
  const usersMap = new Map(users.map(u => [u.userId, u]));
  const lookup = (id) => usersMap.get(String(id)) || null;

  for (const child of [missingMt, missingTgStatus, adminApprovedTag]) {
    assert.equal(hasAuthoritativeMandatoryMemberships(child), false);
    assert.equal(isReferralVerified('9800', child), false);
    assert.equal(isReferralCommissionEligible('9800', child), false);
    const comm = creditReferralCommissionsForTransaction(child.userId, 50, `DEP-COMM-${child.userId}`, usersMap, {}, { sourceType: 'deposit', now });
    assert.equal(comm.totalCredited, 0, `Legacy child ${child.userId} must NOT generate commissions`);
    const selfStatus = getReferralVerificationStatusPayload(child, [], { botConfigured: true });
    assert.equal(selfStatus.verified, false);
    assert.equal(selfStatus.legacyUnconfirmed, true);
    assert.equal(selfStatus.status, 'legacy_unconfirmed');
    assert.equal(selfStatus.statusLabel, 'Needs Verify');
  }

  // Orphan parent-entry only with no child record
  assert.equal(isReferralVerified('9800', null, parent.referralData.referrals[3]), false);
  assert.equal(isReferralCommissionEligible('9800', null, parent.referralData.referrals[3]), false);

  // Direct-referral deposit unlock and strict milestone counter must BOTH reject all 4
  assert.equal(hasDirectReferralQualifyingDeposit(parent, lookup, 3), false);
  assert.equal(countStrictVerifiedDirectReferrals('9800', users), 0);

  // History is preserved distinctly without deletion or balance deduction
  const tree = buildReferralTreeForUser('9800', users);
  assert.equal(tree.totalDirectHistoryReferrals, 4);
  assert.equal(tree.verifiedDirectReferrals, 0);
  assert.ok(tree.directHistory.every(m => m.verified === false && m.status === 'legacy_unconfirmed' && m.statusLabel === 'Needs Verify'));
  assert.equal(parent.balance, 2.50);
  assert.equal(parent.referralEarnings, 1.25);
  assert.equal(parent.giftPacksAvailable, 1);

  // adminResolveFlaggedReferral fallback (no live membershipResult) must NOT verify missing telegramStatus or admin_approved
  const fallbackApproveMissing = adminResolveFlaggedReferral(parent, missingTgStatus, 'approve', { adminId: 'adm_1', now });
  assert.equal(fallbackApproveMissing.verified, false);
  assert.equal(fallbackApproveMissing.packsAwarded, 0);
  const fallbackApproveAdminTag = adminResolveFlaggedReferral(parent, adminApprovedTag, 'approve', { adminId: 'adm_1', now });
  assert.equal(fallbackApproveAdminTag.verified, false);
  assert.equal(fallbackApproveAdminTag.packsAwarded, 0);
});

// ---------------------------------------------------------------------------
// 21. Safe legacy recovery restores eligibility once with 0 duplicate packs and survives API errors
// ---------------------------------------------------------------------------
test('Legacy referral recovery restores eligibility once (0 duplicate Gift Packs) and never punishes users on Telegram API or unknown-status failures', () => {
  const now = Date.now();
  const referrer = makeUser('9850', {
    giftPacksAvailable: 1,
    giftPackStats: { welcomePackGranted: true, totalAwarded: 1, totalOpened: 0, totalRewards: 0, awardedReferralIds: ['9851'] },
    referralData: {
      referredBy: null,
      referrals: [{ userId: '9851', verified: true, status: 'verified', verifiedAt: now - 86400000, packAwarded: true }]
    }
  });
  const legacyChild = makeUser('9851', {
    deposits: [{ id: 'DEP-REC-1', userId: '9851', amount: 10, verifiedAmount: 10, status: 'Locked (120h)', credited: true }],
    referralData: {
      referredBy: '9850',
      verified: true,
      status: 'verified',
      verifiedAt: now - 86400000,
      commissionEligible: true,
      membershipRevokedAt: now - 3600000
    }
  });

  // 1. Temporary API error (429/5xx/timeout) leaves legacy record untouched
  const apiFail = applyReferralMembershipCheckToState(legacyChild, {
    channel: { ok: false, error: 'RATE_LIMITED', statusCode: 429 },
    group: { ok: true, joined: true, telegramStatus: 'member' }
  }, now);
  assert.equal(apiFail.skipped, true);
  assert.equal(apiFail.changed, false);
  assert.equal(legacyChild.referralData.status, 'verified');

  // 2. Ambiguous/unknown telegramStatus (or synthetic admin_approved) leaves legacy record untouched
  const unknownStatus = applyReferralMembershipCheckToState(legacyChild, {
    channel: { ok: true, joined: true, telegramStatus: 'admin_approved' },
    group: { ok: true, joined: true, telegramStatus: 'member' }
  }, now);
  assert.equal(unknownStatus.skipped, true);
  assert.equal(unknownStatus.changed, false);

  const vUnconfirmed = verifyMandatoryReferralMembership(referrer, legacyChild, {
    channel: { ok: true, joined: true, telegramStatus: 'admin_approved' },
    group: { ok: true, joined: true, telegramStatus: 'member' }
  }, { now });
  assert.equal(vUnconfirmed.ok, false);
  assert.equal(vUnconfirmed.error, 'TELEGRAM_STATUS_UNCONFIRMED');
  assert.equal(referrer.giftPacksAvailable, 1);

  // 3. Authoritative confirmation of BOTH chats restores eligibility ONCE without duplicating Gift Pack
  const recovered = applyReferralMembershipCheckToState(legacyChild, {
    channel: { ok: true, joined: true, telegramStatus: 'member' },
    group: { ok: true, joined: true, telegramStatus: 'restricted', is_member: true }
  }, now);
  assert.equal(recovered.changed, true);
  assert.equal(recovered.restored, true);
  assert.equal(legacyChild.referralData.verified, true);
  assert.equal(legacyChild.referralData.status, 'verified');
  assert.equal(legacyChild.referralData.commissionEligible, true);
  assert.equal(legacyChild.referralData.membershipRevokedAt, null);
  assert.equal(isReferralVerified('9850', legacyChild), true);
  assert.equal(isReferralCommissionEligible('9850', legacyChild), true);
  assert.equal(hasDirectReferralQualifyingDeposit(referrer, (id) => id === '9851' ? legacyChild : null, 3), true);

  // 4. Subsequent check is idempotent; verifyMandatoryReferralMembership awards 0 duplicate Gift Packs
  const repeat = applyReferralMembershipCheckToState(legacyChild, {
    channel: { ok: true, joined: true, telegramStatus: 'member' },
    group: { ok: true, joined: true, telegramStatus: 'restricted', is_member: true }
  }, now + 1000);
  assert.equal(repeat.changed, false);
  assert.equal(repeat.restored, false);

  const vRepeat = verifyMandatoryReferralMembership(referrer, legacyChild, {
    channel: { ok: true, joined: true, telegramStatus: 'member' },
    group: { ok: true, joined: true, telegramStatus: 'restricted', is_member: true }
  }, { now: now + 2000 });
  assert.equal(vRepeat.ok, true);
  assert.equal(vRepeat.verified, true);
  assert.equal(vRepeat.packsAwarded, 0);
  assert.equal(referrer.giftPacksAvailable, 1);
});

// ---------------------------------------------------------------------------
// 22. Admin audit endpoint breaks down missingMandatoryTasks, missingTelegramStatus, admin_approved, and parentEntryOnly
// ---------------------------------------------------------------------------
test('GET /api/admin/referrals/audit explicitly breaks down legacy unconfirmed evidence types and reports 0 active commission-eligible legacy records', async () => {
  const now = Date.now();
  const users = [
    makeUser('9900', {
      referralData: {
        referredBy: null,
        referrals: [
          { userId: '9999', verified: true, status: 'verified', verifiedAt: now, packAwarded: true }
        ]
      }
    }),
    makeUser('9901', { referralData: { referredBy: '9900', verified: true, status: 'verified', verifiedAt: now, commissionEligible: true } }),
    makeUser('9902', { referralData: { referredBy: '9900', verified: true, status: 'verified', verifiedAt: now, commissionEligible: true, mandatoryTasks: { channel: { joined: true, verified: true }, group: { joined: true, verified: true } } } }),
    makeUser('9903', { referralData: { referredBy: '9900', verified: true, status: 'verified', verifiedAt: now, commissionEligible: true, mandatoryTasks: { channel: { joined: true, verified: true, telegramStatus: 'admin_approved' }, group: { joined: true, verified: true, telegramStatus: 'admin_approved' } } } }),
    makeUser('9904', { referralData: { referredBy: '9900', verified: true, status: 'verified', verifiedAt: now, commissionEligible: true, mandatoryTasks: { channel: { joined: true, verified: true, telegramStatus: 'member' }, group: { joined: true, verified: true, telegramStatus: 'member' } } } })
  ];
  const kvSeed = { 'zenivora:users:index': users.map(u => u.userId) };
  for (const u of users) kvSeed[`zenivora:user:${u.userId}`] = u;
  const { env } = makeEnv(createMemoryKV(kvSeed));

  const res = await callW(env, 'GET', '/api/admin/referrals/audit', { headers: adminHeaders() });
  assert.equal(res.status, 200);
  assert.equal(res.json.categories.verifiedBothConfirmed.count, 1);
  assert.equal(res.json.categories.verifiedMembershipUnavailable.count, 3);
  assert.equal(res.json.financialRiskSummary.missingMandatoryTasksCount, 1);
  assert.equal(res.json.financialRiskSummary.missingTelegramStatusCount, 1);
  assert.equal(res.json.financialRiskSummary.uncertainAdminApprovedCount, 1);
  assert.equal(res.json.financialRiskSummary.parentEntryOnlyCount, 1);
  assert.equal(res.json.financialRiskSummary.uncertainActiveCommissionEligible, 0);

  const libReport = buildReferralVerificationAuditReport(users);
  assert.deepEqual(libReport.financialRiskSummary.missingMandatoryTasksCount, res.json.financialRiskSummary.missingMandatoryTasksCount);
  assert.deepEqual(libReport.financialRiskSummary.missingTelegramStatusCount, res.json.financialRiskSummary.missingTelegramStatusCount);
  assert.deepEqual(libReport.financialRiskSummary.uncertainAdminApprovedCount, res.json.financialRiskSummary.uncertainAdminApprovedCount);
  assert.deepEqual(libReport.financialRiskSummary.parentEntryOnlyCount, res.json.financialRiskSummary.parentEntryOnlyCount);
  assert.equal(libReport.financialRiskSummary.uncertainActiveCommissionEligible, 0);
});


