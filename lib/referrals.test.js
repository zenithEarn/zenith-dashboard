import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_REFERRAL_RATES,
  LEADERBOARD_LIMIT,
  hasCircularReferralAncestor,
  buildReferralGraph,
  buildReferralTreeForUser,
  buildTopReferrersLeaderboard,
  buildReferralDashboardPayload,
  buildReferralMembersPagePayload,
  creditReferralCommissionsForTransaction,
  authorizeReferralCaller
} from './referrals.js';
import { verifyAndCreditReferral } from './gifts.js';

function makeTestUser(id, overrides = {}) {
  return {
    userId: String(id),
    username: `user_${id}`,
    firstName: `User ${id}`,
    status: 'active',
    balance: 1.00,
    lockedBalance: 0,
    totalEarned: 1.00,
    referralEarnings: 0,
    totalReferrals: 0,
    createdAt: 1700000000000 + Number(id),
    referralData: { referredBy: null, referrals: [] },
    deposits: [],
    withdrawals: [],
    claimedTasks: [],
    rewardHistory: [],
    giftPacksAvailable: 0,
    ...overrides
  };
}

test('Test 1 & 2: Summary counts, preserved referral code/link, and 5-level hierarchy L1..L5 without duplicates', () => {
  const now = 1790000000000;
  // Chain: U1 -> U2 -> U3 -> U4 -> U5 -> U6 -> U7 (U7 is Level 6 and must NOT appear in U1's 5-level tree)
  const u1 = makeTestUser('1001', { firstName: 'Root Alpha', username: 'alpha' });
  const u2 = makeTestUser('1002', { firstName: 'Level1 Bob', username: 'bob', referralData: { referredBy: '1001', verifiedAt: now + 1, referrals: [] } });
  const u2b = makeTestUser('1009', { firstName: 'Level1 Unverified', username: null, referralData: { referredBy: '1001', verified: false, referrals: [] } });
  const u3 = makeTestUser('1003', { firstName: 'Level2 Cara', username: 'cara', referralData: { referredBy: '1002', verifiedAt: now + 2, referrals: [] } });
  const u4 = makeTestUser('1004', { firstName: 'Level3 Dan', username: 'dan', referralData: { referredBy: '1003', verifiedAt: now + 3, referrals: [] } });
  const u5 = makeTestUser('1005', { firstName: 'Level4 Eve', username: 'eve', referralData: { referredBy: '1004', verifiedAt: now + 4, referrals: [] } });
  const u6 = makeTestUser('1006', { firstName: 'Level5 Fay', username: 'fay', referralData: { referredBy: '1005', verifiedAt: now + 5, referrals: [] } });
  const u7 = makeTestUser('1007', { firstName: 'Level6 Gus', username: 'gus', referralData: { referredBy: '1006', verifiedAt: now + 6, referrals: [] } });

  // Inject duplicate entry into u1.referrals for u2 and cross-level contamination attempt
  u1.referralData.referrals = [
    { userId: '1002', username: 'bob', firstName: 'Level1 Bob', verifiedAt: now + 1, packAwarded: true },
    { userId: '1002', username: 'bob', firstName: 'Level1 Bob', verifiedAt: now + 1, packAwarded: true },
    { userId: '1009', username: null, firstName: 'Level1 Unverified', verified: false }
  ];

  const allUsers = [u1, u2, u2b, u3, u4, u5, u6, u7];
  const dash = buildReferralDashboardPayload(u1, allUsers, { referralRates: DEFAULT_REFERRAL_RATES }, { now });

  assert.equal(dash.referralCode, '1001');
  assert.equal(dash.referralLink, 'https://t.me/ZenivoraBot?start=1001');
  assert.deepEqual(dash.referralRates, { level1: 10, level2: 3, level3: 2, level4: 1, level5: 1 });
  assert.equal(dash.summary.totalReferrals, 6); // U2, U2b (L1), U3 (L2), U4 (L3), U5 (L4), U6 (L5)
  assert.equal(dash.summary.totalVerifiedReferrals, 5); // excludes U2b
  assert.equal(dash.summary.directReferrals, 2);
  assert.equal(dash.summary.verifiedDirectReferrals, 1);
  assert.equal(dash.summary.availableReferralCommissionSupported, false);
  assert.equal(dash.summary.availableReferralCommission, null);

  assert.equal(dash.levels.length, 5);
  assert.equal(dash.levels[0].verifiedMembers, 1);
  assert.equal(dash.levels[0].totalMembers, 2);
  assert.equal(dash.levels[1].verifiedMembers, 1);
  assert.equal(dash.levels[2].verifiedMembers, 1);
  assert.equal(dash.levels[3].verifiedMembers, 1);
  assert.equal(dash.levels[4].verifiedMembers, 1);

  // Inspect each level member list + confirm privacy sanitization (NO userId/wallet/balance!)
  const l1 = buildReferralMembersPagePayload('1001', allUsers, { level: 1, page: 1, limit: 10 });
  assert.equal(l1.members.length, 2);
  assert.equal(l1.verifiedMembers, 1);
  assert.equal(l1.members.some(m => m.displayName === 'Level1 Bob' && m.username === 'bob' && m.verified === true), true);
  assert.equal(l1.members.some(m => m.displayName === 'Level1 Unverified' && m.username === null && m.verified === false), true);
  for (const m of l1.members) {
    assert.equal('userId' in m, false);
    assert.equal('wallet' in m, false);
    assert.equal('balance' in m, false);
  }

  const l5 = buildReferralMembersPagePayload('1001', allUsers, { level: 5, page: 1, limit: 10 });
  assert.equal(l5.members.length, 1);
  assert.equal(l5.members[0].displayName, 'Level5 Fay');
  assert.equal(JSON.stringify(l5).includes('Level6 Gus'), false);
});

test('Test 5 & 6 & 7: Top 20 Leaderboard, verified direct count sorting, privacy fields only, and Your Rank outside Top 20', () => {
  const users = [];
  // Create 24 referrers:
  // Top 23 have 3..25 verified direct referrals; Rank #24 (user 2024) has 2 verified + 5 unverified/suspended (must count only 2!)
  for (let i = 1; i <= 24; i++) {
    const uid = String(2000 + i);
    const verifiedCount = i <= 23 ? (26 - i) : 2;
    const referrer = makeTestUser(uid, {
      firstName: `Leader ${i}`,
      username: `leader_${i}`,
      wallet: `0x${uid.repeat(10).slice(0, 40)}`,
      balance: 999.99,
      referralEarnings: 50.25,
      createdAt: 1700000000000 + i * 1000
    });
    users.push(referrer);

    for (let c = 1; c <= verifiedCount; c++) {
      const childId = String(500000 + i * 100 + c);
      users.push(makeTestUser(childId, {
        firstName: `Child ${uid}-${c}`,
        referralData: { referredBy: uid, verifiedAt: 1790000000000 + c, referrals: [] }
      }));
    }

    // Add 3 fake/suspended/unverified referrals for user 2024 so we confirm they NEVER inflate rank
    if (i === 24) {
      users.push(makeTestUser('900001', { status: 'suspended', referralData: { referredBy: uid, verifiedAt: 1790000000000, referrals: [] } }));
      users.push(makeTestUser('900002', { referralData: { referredBy: uid, verified: false, referrals: [] } }));
    }
  }

  // Also create a suspended high referrer who MUST be excluded from leaderboard
  const banned = makeTestUser('2999', { status: 'suspended', firstName: 'Banned King', username: 'banned' });
  users.push(banned);
  for (let b = 1; b <= 30; b++) {
    users.push(makeTestUser(String(800000 + b), { referralData: { referredBy: '2999', verifiedAt: 1790000000000, referrals: [] } }));
  }

  const lbRes = buildTopReferrersLeaderboard(users, '2024');
  assert.equal(lbRes.leaderboard.length, LEADERBOARD_LIMIT);
  assert.equal(lbRes.leaderboard[0].rank, 1);
  assert.equal(lbRes.leaderboard[0].displayName, 'Leader 1');
  assert.equal(lbRes.leaderboard[0].verifiedDirectReferrals, 25);
  assert.equal(lbRes.leaderboard[19].rank, 20);
  assert.equal(lbRes.leaderboard[19].verifiedDirectReferrals, 6);

  // Suspended user excluded
  assert.equal(lbRes.leaderboard.some(r => r.displayName === 'Banned King'), false);

  // Privacy check: NO userId, wallet, balance, or commission earnings exposed anywhere
  for (const row of lbRes.leaderboard) {
    assert.deepEqual(Object.keys(row).sort(), ['displayName', 'isCurrentUser', 'rank', 'username', 'verifiedDirectReferrals']);
  }
  const serialized = JSON.stringify(lbRes);
  assert.equal(serialized.includes('999.99'), false);
  assert.equal(serialized.includes('50.25'), false);
  assert.equal(serialized.includes('0x2001'), false);
  assert.equal(serialized.includes('2001'), false);

  // Rank #24 outside Top 20 still sees exact Your Rank with verifiedDirectReferrals = 2
  assert.equal(lbRes.yourRank.rank, 24);
  assert.equal(lbRes.yourRank.inTop20, false);
  assert.equal(lbRes.yourRank.verifiedDirectReferrals, 2);
  assert.equal(lbRes.yourRank.unranked, false);
});

test('Test 8 & 9: Circular referral chains (multi-hop), self-referrals, and idempotent 5-level commission payouts', () => {
  const now = 1790000000000;
  const u1 = makeTestUser('3001', { balance: 0, totalEarned: 0 });
  const u2 = makeTestUser('3002', { balance: 0, totalEarned: 0 });
  const u3 = makeTestUser('3003', { balance: 0, totalEarned: 0 });
  const usersMap = new Map([['3001', u1], ['3002', u2], ['3003', u3]]);

  // u1 -> u2 -> u3
  assert.equal(verifyAndCreditReferral(u1, u2, { now, lookupUser: id => usersMap.get(id) }).ok, true);
  assert.equal(verifyAndCreditReferral(u2, u3, { now, lookupUser: id => usersMap.get(id) }).ok, true);

  // Attempt multi-hop cycle: u3 -> u1 must be rejected cleanly!
  assert.equal(hasCircularReferralAncestor('3003', '3001', id => usersMap.get(id)), true);
  const circ = verifyAndCreditReferral(u3, u1, { now, allowExistingUser: true, lookupUser: id => usersMap.get(id) });
  assert.equal(circ.ok, false);
  assert.equal(circ.error, 'CIRCULAR_REFERRAL');

  // Even if corrupted DB already contains cycle u1 <-> u2 <-> u3, BFS tree traversal terminates safely with zero duplicates
  u1.referralData.referredBy = '3003';
  const tree = buildReferralTreeForUser('3001', [u1, u2, u3]);
  assert.equal(tree.totalReferrals, 2); // u2 (L1) and u3 (L2), never includes u1 itself
  u1.referralData.referredBy = null;

  // Idempotent 5-level commission calculation on a $100 qualifying event from u3:
  // u2 (L1 = 10% -> $10), u1 (L2 = 3% -> $3)
  const firstRun = creditReferralCommissionsForTransaction('3003', 100, 'TX-QUAL-1', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now });
  assert.equal(firstRun.ok, true);
  assert.equal(firstRun.totalCredited, 13);
  assert.equal(u2.referralEarnings, 10);
  assert.equal(u2.balance, 10);
  assert.equal(u1.referralEarnings, 3);
  assert.equal(u1.balance, 3);

  // Replay same transaction TX-QUAL-1 -> zero duplicate payout!
  const replayRun = creditReferralCommissionsForTransaction('3003', 100, 'TX-QUAL-1', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now: now + 1000 });
  assert.equal(replayRun.ok, true);
  assert.equal(replayRun.totalCredited, 0);
  assert.equal(u2.referralEarnings, 10);
  assert.equal(u1.referralEarnings, 3);

  // Dashboard reflects exact level-wise commission breakdown and real transaction history
  const dashU1 = buildReferralDashboardPayload(u1, [u1, u2, u3], { referralRates: DEFAULT_REFERRAL_RATES }, { now });
  assert.equal(dashU1.summary.totalCommissionEarned, 3);
  assert.equal(dashU1.levels[0].totalCommission, 0);
  assert.equal(dashU1.levels[1].totalCommission, 3);
  assert.equal(dashU1.commissionHistory.items.length, 1);
  assert.equal(dashU1.commissionHistory.items[0].level, 2);
  assert.equal(dashU1.commissionHistory.items[0].amount, 3);
});

test('Test 10 & 11: Pagination boundaries & cross-user authorization isolation', () => {
  const root = makeTestUser('4001', { firstName: 'Root Paginator' });
  const users = [root];
  for (let i = 1; i <= 15; i++) {
    users.push(makeTestUser(String(4100 + i), {
      firstName: `Invite ${String(i).padStart(2, '0')}`,
      username: i % 2 === 0 ? `inv_${i}` : null,
      referralData: { referredBy: '4001', verifiedAt: 1790000000000 + i * 100, referrals: [] }
    }));
  }

  const page1 = buildReferralMembersPagePayload('4001', users, { level: 1, page: 1, limit: 10 });
  assert.equal(page1.ok, true);
  assert.equal(page1.total, 15);
  assert.equal(page1.totalPages, 2);
  assert.equal(page1.hasMore, true);
  assert.equal(page1.members.length, 10);

  const page2 = buildReferralMembersPagePayload('4001', users, { level: 1, page: 2, limit: 10 });
  assert.equal(page2.ok, true);
  assert.equal(page2.hasMore, false);
  assert.equal(page2.members.length, 5);

  const badLevel = buildReferralMembersPagePayload('4001', users, { level: 6, page: 1, limit: 10 });
  assert.equal(badLevel.ok, false);
  assert.equal(badLevel.statusCode, 400);

  // Authorization checks:
  // 1) Bot configured without valid Telegram initData -> 401
  const noAuth = authorizeReferralCaller({ botConfigured: true, queryUserId: '4001', tgCheck: { ok: false } });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.statusCode, 401);

  // 2) Authenticated as user 4002 trying to read user 4001 -> 403
  const crossUserProd = authorizeReferralCaller({
    botConfigured: true,
    queryUserId: '4001',
    tgCheck: { ok: true, userId: '4002' }
  });
  assert.equal(crossUserProd.ok, false);
  assert.equal(crossUserProd.statusCode, 403);

  // 3) Local dev mismatch (header user 4002 requesting queryUserId 4001 or targetUserId 4001) -> 403
  const crossUserLocal = authorizeReferralCaller({
    botConfigured: false,
    headerUserId: '4002',
    queryUserId: '4001'
  });
  assert.equal(crossUserLocal.ok, false);
  assert.equal(crossUserLocal.statusCode, 403);

  const crossTarget = authorizeReferralCaller({
    botConfigured: false,
    headerUserId: '4002',
    queryUserId: '4002',
    targetUserId: '4001'
  });
  assert.equal(crossTarget.ok, false);
  assert.equal(crossTarget.statusCode, 403);

  // 4) Matching user passes cleanly
  const validUser = authorizeReferralCaller({
    botConfigured: true,
    queryUserId: '4001',
    tgCheck: { ok: true, userId: '4001' }
  });
  assert.equal(validUser.ok, true);
  assert.equal(validUser.userId, '4001');
});
