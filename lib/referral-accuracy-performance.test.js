import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import worker from '../worker.js';
import {
  buildReferralGraph,
  buildReferralTreeForUser,
  buildReferralDashboardPayload,
  buildReferralMembersPagePayload,
  applyReferralMembershipCheckToState
} from './referrals.js';

const NOW = 1_760_000_000_000;
const ADMIN_SECRET = 'test-admin-secret-perf-audit-99999';

function createAuthTasks() {
  return {
    task_channel: { verified: true, claimed: false, verifiedAt: NOW - 10_000, telegramStatus: 'member' },
    task_group: { verified: true, claimed: false, verifiedAt: NOW - 10_000, telegramStatus: 'member' }
  };
}

function makeUser(userId, opts = {}) {
  const uid = String(userId);
  const verified = opts.verified === true;
  const legacy = opts.legacyUnconfirmed === true;
  const status = opts.status || (verified ? 'verified' : (legacy ? 'verified' : 'pending'));
  return {
    userId: uid,
    username: opts.username ?? null,
    firstName: opts.firstName ?? `User${uid}`,
    status: opts.accountStatus || 'active',
    balance: opts.balance ?? 0,
    lockedBalance: opts.lockedBalance ?? 0,
    reservedBalance: opts.reservedBalance ?? 0,
    totalEarned: opts.totalEarned ?? 0,
    miningEarnings: opts.miningEarnings ?? 0,
    referralEarnings: opts.referralEarnings ?? 0,
    totalReferrals: opts.totalReferrals ?? 0,
    createdAt: opts.createdAt ?? (NOW - 100_000),
    withdrawals: opts.withdrawals || [],
    deposits: opts.deposits || [],
    rewardHistory: opts.rewardHistory || [],
    tasks: opts.tasks || (verified ? createAuthTasks() : {
      task_channel: { verified: false, claimed: false },
      task_group: { verified: false, claimed: false }
    }),
    referralData: {
      referredBy: opts.referredBy ? String(opts.referredBy) : null,
      referredAt: opts.referredAt ?? (NOW - 50_000),
      verified: verified || legacy,
      verifiedAt: (verified || legacy) ? (opts.verifiedAt ?? NOW - 40_000) : null,
      status: opts.referralStatus || (verified ? 'verified' : (legacy ? 'verified' : 'pending')),
      mandatoryTasks: opts.mandatoryTasks !== undefined
        ? opts.mandatoryTasks
        : (verified ? {
            channel: { joined: true, verified: true, telegramStatus: 'member', checkedAt: NOW - 10_000 },
            group: { joined: true, verified: true, telegramStatus: 'member', checkedAt: NOW - 10_000 }
          } : undefined),
      referrals: opts.referrals || []
    }
  };
}

function createInstrumentedKV(initialEntries = {}) {
  const store = new Map();
  let listCalls = 0;
  let getCalls = 0;
  let putCalls = 0;
  const getsByKey = new Map();

  for (const [k, v] of Object.entries(initialEntries)) {
    store.set(k, typeof v === 'string' ? v : JSON.stringify(v));
  }

  return {
    store,
    stats() {
      return { listCalls, getCalls, putCalls, getsByKey };
    },
    resetStats() {
      listCalls = 0;
      getCalls = 0;
      putCalls = 0;
      getsByKey.clear();
    },
    async get(key) {
      getCalls += 1;
      getsByKey.set(key, (getsByKey.get(key) || 0) + 1);
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, val) {
      putCalls += 1;
      store.set(key, typeof val === 'string' ? val : JSON.stringify(val));
    },
    async delete(key) {
      store.delete(key);
    },
    async list(opts = {}) {
      listCalls += 1;
      const prefix = String(opts.prefix || '');
      const keys = [];
      for (const name of store.keys()) {
        if (!prefix || name.startsWith(prefix)) keys.push({ name });
      }
      return { keys, list_complete: true };
    }
  };
}

function createMockAdminEnv(kv) {
  return {
    ZENIVORA_KV: kv,
    ADMIN_SECRET,
    WEBAPP_URL: 'https://zenivora.example.com'
  };
}

// 1-4: L1-L5 hierarchy with pending L1, pending L2/L3, and legacy_unconfirmed ancestors
test('L1-L5: Pending and legacy_unconfirmed ancestors never hide deeper L2-L5 descendants', () => {
  const root = makeUser('1000', { referrals: [{ userId: '1001', verified: false, status: 'pending' }, { userId: '1002', verified: true, status: 'verified' }] });
  // L1 (1001) is strictly pending -> has L2 (2001) verified
  const l1Pending = makeUser('1001', { referredBy: '1000', verified: false, referrals: [{ userId: '2001', verified: true, status: 'verified' }] });
  // L1 (1002) is legacy_unconfirmed (verified:true WITHOUT mandatoryTasks) -> has L2 (2002) pending
  const l1Legacy = makeUser('1002', { referredBy: '1000', legacyUnconfirmed: true, referrals: [{ userId: '2002', verified: false, status: 'pending' }] });
  // L2 (2001) verified -> L3 (3001) pending
  const l2Verified = makeUser('2001', { referredBy: '1001', verified: true, referrals: [{ userId: '3001', verified: false, status: 'pending' }] });
  // L2 (2002) pending -> L3 (3002) verified
  const l2Pending = makeUser('2002', { referredBy: '1002', verified: false, referrals: [{ userId: '3002', verified: true, status: 'verified' }] });
  // L3 (3001) pending -> L4 (4001) legacy_unconfirmed
  const l3Pending = makeUser('3001', { referredBy: '2001', verified: false, referrals: [{ userId: '4001', verified: true, status: 'verified' }] });
  // L3 (3002) verified -> L4 (4002) verified
  const l3Verified = makeUser('3002', { referredBy: '2002', verified: true, referrals: [{ userId: '4002', verified: true, status: 'verified' }] });
  // L4 (4001) legacy_unconfirmed -> L5 (5001) verified
  const l4Legacy = makeUser('4001', { referredBy: '3001', legacyUnconfirmed: true, referrals: [{ userId: '5001', verified: true, status: 'verified' }] });
  // L4 (4002) verified -> L5 (5002) reverification_required
  const l4Verified = makeUser('4002', { referredBy: '3002', verified: true, referrals: [{ userId: '5002', verified: false, status: 'reverification_required' }] });
  const l5Verified = makeUser('5001', { referredBy: '4001', verified: true });
  const l5Reverify = makeUser('5002', { referredBy: '4002', verified: false, referralStatus: 'reverification_required' });
  // L6 (6001) should NOT appear in L1-L5
  l5Verified.referralData.referrals.push({ userId: '6001', verified: true, status: 'verified' });
  const l6Out = makeUser('6001', { referredBy: '5001', verified: true });

  const all = [root, l1Pending, l1Legacy, l2Verified, l2Pending, l3Pending, l3Verified, l4Legacy, l4Verified, l5Verified, l5Reverify, l6Out];
  const graph = buildReferralGraph(all);
  const tree = buildReferralTreeForUser('1000', graph);
  const dash = buildReferralDashboardPayload(root, all, {}, { graph, now: NOW });

  // Exact placement per level (no hidden descendants, L6 excluded)
  assert.deepEqual(tree.allLevels[1].map(m => m._internalId).sort(), ['1001', '1002']);
  assert.deepEqual(tree.allLevels[2].map(m => m._internalId).sort(), ['2001', '2002']);
  assert.deepEqual(tree.allLevels[3].map(m => m._internalId).sort(), ['3001', '3002']);
  assert.deepEqual(tree.allLevels[4].map(m => m._internalId).sort(), ['4001', '4002']);
  assert.deepEqual(tree.allLevels[5].map(m => m._internalId).sort(), ['5001', '5002']);

  // Separate counts per level match across tree and dashboard
  assert.equal(tree.lifetimeTotalReferrals, 10);
  assert.equal(tree.totalVerifiedReferrals, 4); // 2001, 3002, 4002, 5001
  assert.equal(tree.totalStrictlyPendingReferrals, 3); // 1001, 2002, 3001
  assert.equal(tree.totalNeedsVerifyReferrals, 2); // 1002, 4001
  assert.equal(tree.totalReverifyReferrals, 1); // 5002

  assert.equal(dash.summary.lifetimeTotalReferrals, 10);
  assert.equal(dash.summary.totalVerifiedReferrals, 4);
  assert.equal(dash.summary.totalStrictlyPendingReferrals, 3);
  assert.equal(dash.summary.totalNeedsVerifyReferrals, 2);
  assert.equal(dash.summary.totalReverifyReferrals, 1);

  assert.equal(dash.levels[0].needsVerifyMembers, 1);
  assert.equal(dash.levels[0].strictlyPendingMembers, 1);
  assert.equal(dash.levels[0].verifiedMembers, 0);
  assert.equal(dash.levels[3].needsVerifyMembers, 1);
  assert.equal(dash.levels[3].verifiedMembers, 1);
  assert.equal(dash.levels[4].reverifyMembers, 1);
  assert.equal(dash.levels[4].verifiedMembers, 1);
});

// 5 & 10: No duplicates across levels, safe handling of missing/orphaned/circular/inconsistent records
test('L1-L5: Deduplicates users across levels and safely handles circular, orphaned, and conflicting records', () => {
  const root = makeUser('100', {
    referrals: [
      { userId: '101', verified: true, status: 'verified' },
      { userId: '101', verified: true, status: 'verified' }, // duplicate entry
      { userId: '999', verified: false, status: 'pending' }, // missing/orphaned user object
      { userId: '100', verified: true, status: 'verified' }  // self-referral
    ]
  });
  // Circular edge back to root (100) and duplicate edge pointing 102 under both 100 and 101
  const u101 = makeUser('101', {
    referredBy: '100',
    verified: true,
    referrals: [
      { userId: '100', verified: true, status: 'verified' }, // cycle
      { userId: '102', verified: true, status: 'verified' }  // conflict: canonically referred by 101
    ]
  });
  const u102 = makeUser('102', { referredBy: '101', verified: true });
  root.referralData.referrals.push({ userId: '102', verified: true, status: 'verified' }); // stale parent claim

  const all = [root, u101, u102];
  const tree = buildReferralTreeForUser('100', all);

  // 102 appears ONLY in L2 (under canonical parent 101), never duplicated at L1
  assert.deepEqual(tree.allLevels[1].map(m => m._internalId).sort(), ['101', '999']);
  assert.deepEqual(tree.allLevels[2].map(m => m._internalId), ['102']);
  assert.equal(tree.allLevels[1].some(m => m._internalId === '100'), false);
  // Orphaned 999 has no authoritative membership evidence and is marked pending -> stays pending, never verified
  const orphan = tree.allLevels[1].find(m => m._internalId === '999');
  assert.equal(orphan.verified, false);
  assert.equal(orphan.status, 'pending');
  assert.equal(tree.totalVerifiedReferrals, 2); // 101 and 102
  assert.equal(tree.totalStrictlyPendingReferrals, 1); // 999

  // Parent-entry-only orphan marked verified:true MUST be Needs Verify (legacy_unconfirmed), never verified
  root.referralData.referrals.push({ userId: '998', verified: true, status: 'verified' });
  const tree2 = buildReferralTreeForUser('100', all);
  const legacyOrphan = tree2.allLevels[1].find(m => m._internalId === '998');
  assert.equal(legacyOrphan.verified, false);
  assert.equal(legacyOrphan.status, 'legacy_unconfirmed');
  assert.equal(tree2.totalNeedsVerifyReferrals, 1);
  assert.equal(tree2.totalVerifiedReferrals, 2);
});

// 6 & 7: No missing referrals during pagination or status/search filtering (including identical displayName, no username)
test('L1-L5: Pagination and status/search filters preserve every distinct member without collisions', () => {
  const root = makeUser('500', { referrals: [] });
  const users = [root];
  for (let i = 1; i <= 15; i++) {
    const uid = String(5000 + i);
    const isVer = i <= 6;
    const isLeg = i > 6 && i <= 10;
    const child = makeUser(uid, {
      referredBy: '500',
      firstName: 'Alex', // identical display name, no username
      username: null,
      verified: isVer,
      legacyUnconfirmed: isLeg,
      referredAt: NOW - 10_000, // identical timestamp!
      verifiedAt: (isVer || isLeg) ? NOW - 10_000 : null
    });
    root.referralData.referrals.push({ userId: uid, verified: isVer || isLeg, status: (isVer || isLeg) ? 'verified' : 'pending' });
    users.push(child);
  }

  const graph = buildReferralGraph(users);
  const p1 = buildReferralMembersPagePayload('500', users, { level: 1, page: 1, limit: 6, includePending: true, graph });
  const p2 = buildReferralMembersPagePayload('500', users, { level: 1, page: 2, limit: 6, includePending: true, graph });
  const p3 = buildReferralMembersPagePayload('500', users, { level: 1, page: 3, limit: 6, includePending: true, graph });

  assert.equal(p1.totalHistoryMembers, 15);
  assert.equal(p1.verifiedMembers, 6);
  assert.equal(p1.needsVerifyMembers, 4);
  assert.equal(p1.strictlyPendingMembers, 5);
  assert.equal(p1.members.length + p2.members.length + p3.members.length, 15);

  const fVerified = buildReferralMembersPagePayload('500', users, { level: 1, page: 1, limit: 20, includePending: true, status: 'verified', graph });
  const fPending = buildReferralMembersPagePayload('500', users, { level: 1, page: 1, limit: 20, includePending: true, status: 'pending', graph });
  const fNeeds = buildReferralMembersPagePayload('500', users, { level: 1, page: 1, limit: 20, includePending: true, status: 'needs_verify', graph });
  assert.equal(fVerified.members.length, 6);
  assert.equal(fPending.members.length, 5);
  assert.equal(fNeeds.members.length, 4);
  assert.ok(fNeeds.members.every(m => m.status === 'legacy_unconfirmed' && m.statusLabel === 'Needs Verify'));
});

// 8: Hierarchy and counts preserved after legitimate recovery
test('L1-L5: Recovering a legacy_unconfirmed L1 referral preserves hierarchy and moves count cleanly to Verified', () => {
  const root = makeUser('700', { referrals: [{ userId: '701', verified: true, status: 'verified' }] });
  const l1 = makeUser('701', { referredBy: '700', legacyUnconfirmed: true, referrals: [{ userId: '702', verified: true, status: 'verified' }] });
  const l2 = makeUser('702', { referredBy: '701', verified: true });

  const before = buildReferralTreeForUser('700', [root, l1, l2]);
  assert.equal(before.totalNeedsVerifyReferrals, 1);
  assert.equal(before.totalVerifiedReferrals, 1); // only 702
  assert.equal(before.lifetimeTotalReferrals, 2);

  const rec = applyReferralMembershipCheckToState(
    l1,
    {
      channel: { ok: true, joined: true, telegramStatus: 'member' },
      group: { ok: true, joined: true, telegramStatus: 'member' }
    },
    NOW
  );
  assert.equal(rec.restored, true);
  assert.equal(l1.referralData.verified, true);
  assert.equal(l1.referralData.status, 'verified');
  // Sync parent mirror entry cleanly as Worker/Express do on recovery
  root.referralData.referrals[0].verified = true;
  root.referralData.referrals[0].status = 'verified';
  root.referralData.referrals[0].verifiedAt = NOW;

  const after = buildReferralTreeForUser('700', [root, l1, l2]);
  assert.equal(after.totalNeedsVerifyReferrals, 0);
  assert.equal(after.totalVerifiedReferrals, 2);
  assert.equal(after.lifetimeTotalReferrals, 2);
  assert.deepEqual(after.allLevels[1].map(m => m._internalId), ['701']);
  assert.deepEqual(after.allLevels[2].map(m => m._internalId), ['702']);
});

// 9 + Admin referrals > 50 cap fix + KV index fast-path + exact ID lookup
test('Worker Admin API: totalReferrers > 50 fix, L1-L5 breakdown, KV list avoidance, and unfiltered pagination fast-path', async () => {
  const entries = {};
  const userIds = [];
  // Create 55 referrers each with 1 child -> 110 users total
  for (let i = 1; i <= 55; i++) {
    const rid = String(800000 + i);
    const cid = String(900000 + i);
    userIds.push(rid, cid);
    const isLegacy = i <= 10;
    const isVerified = i > 10 && i <= 40;
    entries[`zenivora:user:${rid}`] = makeUser(rid, {
      username: `ref${i}`,
      createdAt: NOW - (200_000 - i),
      referrals: [{ userId: cid, verified: isVerified || isLegacy, status: (isVerified || isLegacy) ? 'verified' : 'pending' }]
    });
    entries[`zenivora:user:${cid}`] = makeUser(cid, {
      username: `child${i}`,
      referredBy: rid,
      createdAt: NOW - (100_000 - i),
      verified: isVerified,
      legacyUnconfirmed: isLegacy
    });
  }
  entries['zenivora:users:index'] = userIds;

  const kv = createInstrumentedKV(entries);
  const env = createMockAdminEnv(kv);

  // A. Unfiltered GET /api/admin/users?page=1&limit=5 must NOT call kv.list and must NOT read all 110 users
  kv.resetStats();
  const usersRes = await worker.fetch(new Request('https://zenivora.example.com/api/admin/users?page=1&limit=5', {
    headers: { 'X-Admin-Secret': ADMIN_SECRET }
  }), env);
  assert.equal(usersRes.status, 200);
  const usersJson = await usersRes.json();
  assert.equal(usersJson.total, 110);
  assert.equal(usersJson.users.length, 5);
  assert.equal(kv.stats().listCalls, 0, 'Unfiltered users page must not run kv.list');
  assert.ok(kv.stats().getCalls <= 10, `Expected <= 10 KV gets for page=1&limit=5, got ${kv.stats().getCalls}`);

  // B. Exact numeric Telegram ID search must do O(1) lookup without kv.list
  kv.resetStats();
  const exactRes = await worker.fetch(new Request('https://zenivora.example.com/api/admin/users?search=800012', {
    headers: { 'X-Admin-Secret': ADMIN_SECRET }
  }), env);
  assert.equal(exactRes.status, 200);
  const exactJson = await exactRes.json();
  assert.equal(exactJson.total, 1);
  assert.equal(exactJson.users[0].userId, '800012');
  assert.equal(kv.stats().listCalls, 0);
  assert.ok(kv.stats().getCalls <= 5);

  // C. GET /api/admin/referrals must report totalReferrers === 55 (not capped at 50) with accurate L1-L5 breakdown
  kv.resetStats();
  const refRes = await worker.fetch(new Request('https://zenivora.example.com/api/admin/referrals?page=1&limit=50', {
    headers: { 'X-Admin-Secret': ADMIN_SECRET }
  }), env);
  assert.equal(refRes.status, 200);
  const refJson = await refRes.json();
  assert.equal(kv.stats().listCalls, 0, 'Populated index must avoid kv.list on /api/admin/referrals');
  assert.equal(refJson.stats.totalReferrers, 55);
  assert.equal(refJson.referrers.length, 50);
  assert.equal(refJson.totalPages, 2);
  assert.equal(refJson.stats.lifetimeTotalReferrals, 55);
  assert.equal(refJson.stats.totalVerifiedReferrals, 30);
  assert.equal(refJson.stats.totalNeedsVerifyReferrals, 10);
  assert.equal(refJson.stats.totalStrictlyPendingReferrals, 15);
  assert.equal(refJson.stats.levels[0].verified, 30);
  assert.equal(refJson.stats.levels[0].needsVerify, 10);
  assert.equal(refJson.stats.levels[0].strictlyPending, 15);

  // Page 2 returns the remaining 5 referrers
  const refPage2Res = await worker.fetch(new Request('https://zenivora.example.com/api/admin/referrals?page=2&limit=50', {
    headers: { 'X-Admin-Secret': ADMIN_SECRET }
  }), env);
  const refPage2 = await refPage2Res.json();
  assert.equal(refPage2.referrers.length, 5);

  // D. Cached second call to /api/admin/anti-fraud reuses user snapshot without re-reading all 110 users
  kv.resetStats();
  const fraudRes = await worker.fetch(new Request('https://zenivora.example.com/api/admin/anti-fraud', {
    headers: { 'X-Admin-Secret': ADMIN_SECRET }
  }), env);
  assert.equal(fraudRes.status, 200);
  assert.ok(kv.stats().getCalls <= 5, `Expected cached user snapshot to avoid re-reading all users, got ${kv.stats().getCalls}`);
});

// Verify index.html syntax compiles cleanly with inline scripts
test('index.html inline scripts parse cleanly with zero syntax errors', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const scriptRegex = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  let count = 0;
  while ((match = scriptRegex.exec(html)) !== null) {
    const code = match[1];
    if (!code.trim()) continue;
    count += 1;
    assert.doesNotThrow(() => new vm.Script(code, { filename: `index.html#script-${count}` }));
  }
  assert.ok(count > 0, 'Expected at least one inline script block');
});
