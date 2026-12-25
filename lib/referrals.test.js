import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_REFERRAL_RATES,
  hasCircularReferralAncestor,
  buildReferralGraph,
  buildReferralTreeForUser,
  buildReferralDashboardPayload,
  buildReferralMembersPagePayload,
  creditReferralCommissionsForTransaction,
  auditReferralRecords,
  authorizeReferralCaller,
  extractTelegramChatTargetFromUrl,
  resolveMandatoryReferralDestinations,
  evaluateTelegramChatMemberResponse,
  isReferralCommissionEligible,
  getReferralVerificationStatusPayload
} from './referrals.js';
import {
  verifyAndCreditReferral,
  recordPendingReferralAttribution,
  verifyMandatoryReferralMembership
} from './gifts.js';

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

const MT_CONFIRMED = () => ({
  channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' },
  group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }
});

test('Scenario 1, 2, 3 & 10: Referral attribution, 5-level hierarchy L1..L5, privacy sanitization, and no leaderboard fields', () => {
  const now = 1790000000000;
  // Chain: U1 -> U2 -> U3 -> U4 -> U5 -> U6 -> U7 (U7 is Level 6 and must NOT appear in U1's 5-level tree)
  const u1 = makeTestUser('1001', { firstName: 'Root Alpha', username: 'alpha' });
  const u2 = makeTestUser('1002', { firstName: 'Level1 Bob', username: 'bob', referralData: { referredBy: '1001', verifiedAt: now + 1, mandatoryTasks: MT_CONFIRMED(), referrals: [] } });
  const u2b = makeTestUser('1009', { firstName: 'Level1 Unverified', username: null, referralData: { referredBy: '1001', verified: false, referrals: [] } });
  const u3 = makeTestUser('1003', { firstName: 'Level2 Cara', username: 'cara', referralData: { referredBy: '1002', verifiedAt: now + 2, mandatoryTasks: MT_CONFIRMED(), referrals: [] } });
  const u4 = makeTestUser('1004', { firstName: 'Level3 Dan', username: 'dan', referralData: { referredBy: '1003', verifiedAt: now + 3, mandatoryTasks: MT_CONFIRMED(), referrals: [] } });
  const u5 = makeTestUser('1005', { firstName: 'Level4 Eve', username: 'eve', referralData: { referredBy: '1004', verifiedAt: now + 4, mandatoryTasks: MT_CONFIRMED(), referrals: [] } });
  const u6 = makeTestUser('1006', { firstName: 'Level5 Fay', username: 'fay', referralData: { referredBy: '1005', verifiedAt: now + 5, mandatoryTasks: MT_CONFIRMED(), referrals: [] } });
  const u7 = makeTestUser('1007', { firstName: 'Level6 Gus', username: 'gus', referralData: { referredBy: '1006', verifiedAt: now + 6, mandatoryTasks: MT_CONFIRMED(), referrals: [] } });

  // Inject duplicate entry into u1.referrals for u2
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
  // Pending/unverified U2b MUST NOT count in totals or appear in level lists
  assert.equal(dash.summary.totalReferrals, 5); // U2 (L1), U3 (L2), U4 (L3), U5 (L4), U6 (L5)
  assert.equal(dash.summary.totalVerifiedReferrals, 5);
  assert.equal(dash.summary.directReferrals, 1);
  assert.equal(dash.summary.verifiedDirectReferrals, 1);
  assert.equal(dash.summary.availableReferralCommissionSupported, false);
  assert.equal(dash.summary.availableReferralCommission, null);

  // Ensure leaderboard fields are completely absent from dashboard payload
  assert.equal('leaderboard' in dash, false);
  assert.equal('yourRank' in dash, false);
  assert.equal('totalRankedUsers' in dash, false);

  assert.equal(dash.levels.length, 5);
  assert.equal(dash.levels[0].verifiedMembers, 1);
  assert.equal(dash.levels[0].totalMembers, 1);
  assert.equal(dash.levels[1].verifiedMembers, 1);
  assert.equal(dash.levels[2].verifiedMembers, 1);
  assert.equal(dash.levels[3].verifiedMembers, 1);
  assert.equal(dash.levels[4].verifiedMembers, 1);

  // Inspect member list + confirm privacy sanitization (NO userId/wallet/balance!) and exclusion of unverified U2b
  const l1 = buildReferralMembersPagePayload('1001', allUsers, { level: 1, page: 1, limit: 10 });
  assert.equal(l1.members.length, 1);
  assert.equal(l1.verifiedMembers, 1);
  assert.equal(l1.members.some(m => m.displayName === 'Level1 Bob' && m.username === 'bob' && m.verified === true), true);
  assert.equal(l1.members.some(m => m.displayName === 'Level1 Unverified'), false);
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

test('Scenario 4, 5 & 6: Exact 5-level commission rates (10/3/2/1/1%), recipient balances, dashboard ledger, and idempotency', () => {
  const now = 1790000000000;
  const usersMap = new Map();
  const chainIds = ['2000', '2001', '2002', '2003', '2004', '2005', '2006'];
  for (const id of chainIds) {
    usersMap.set(id, makeTestUser(id, { balance: 0, totalEarned: 0 }));
  }
  for (let i = 0; i < chainIds.length - 1; i++) {
    const parent = usersMap.get(chainIds[i]);
    const child = usersMap.get(chainIds[i + 1]);
    const res = verifyAndCreditReferral(parent, child, { now: now + i, lookupUser: id => usersMap.get(id) });
    assert.equal(res.ok, true);
    assert.equal(res.packsAwarded, 1);
    child.referralData.mandatoryTasks = MT_CONFIRMED();
  }

  // User 2006 completes a successful qualifying >= $3 USDT deposit before commissions are eligible
  usersMap.get('2006').deposits = [{
    id: 'DEP-2006-1',
    userId: '2006',
    amount: 100,
    verifiedAmount: 100,
    status: 'Locked (120h)',
    credited: true,
    createdAt: now,
    approvedAt: now
  }];

  // Trigger $100 qualifying event on 2006 -> pays 2005 (L1=10%), 2004 (L2=3%), 2003 (L3=2%), 2002 (L4=1%), 2001 (L5=1%); 2000 is L6 (0%)
  const run1 = creditReferralCommissionsForTransaction('2006', 100, 'TX-FIVE-TIER', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now, sourceType: 'deposit' });
  assert.equal(run1.ok, true);
  assert.equal(run1.totalCredited, 17);
  assert.equal(usersMap.get('2005').referralEarnings, 10);
  assert.equal(usersMap.get('2005').balance, 10);
  assert.equal(usersMap.get('2004').referralEarnings, 3);
  assert.equal(usersMap.get('2003').referralEarnings, 2);
  assert.equal(usersMap.get('2002').referralEarnings, 1);
  assert.equal(usersMap.get('2001').referralEarnings, 1);
  assert.equal(usersMap.get('2000').referralEarnings, 0);

  // Replay identical TX-FIVE-TIER -> zero duplicate payout
  const replay = creditReferralCommissionsForTransaction('2006', 100, 'TX-FIVE-TIER', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now: now + 5000, sourceType: 'deposit' });
  assert.equal(replay.ok, true);
  assert.equal(replay.totalCredited, 0);
  assert.equal(usersMap.get('2005').balance, 10);

  // Dashboard reflects exact level-wise commission breakdown for Level 5 recipient (2001)
  const allUsers = Array.from(usersMap.values());
  const dash2001 = buildReferralDashboardPayload(usersMap.get('2001'), allUsers, { referralRates: DEFAULT_REFERRAL_RATES }, { now });
  assert.equal(dash2001.summary.totalCommissionEarned, 1);
  assert.equal(dash2001.levels[4].totalCommission, 1);
  assert.equal(dash2001.commissionHistory.items.length, 1);
  assert.equal(dash2001.commissionHistory.items[0].level, 5);
  assert.equal(dash2001.commissionHistory.items[0].amount, 1);
});

test('Scenario 7 & 8: Self-referrals, circular chains, suspended accounts, and unverified/fake links blocked cleanly', () => {
  const now = 1790000000000;
  const u1 = makeTestUser('3001', { balance: 0, totalEarned: 0 });
  const u2 = makeTestUser('3002', { balance: 0, totalEarned: 0 });
  const u3 = makeTestUser('3003', { balance: 0, totalEarned: 0 });
  const usersMap = new Map([['3001', u1], ['3002', u2], ['3003', u3]]);

  // Self-referral rejected
  const selfRes = verifyAndCreditReferral(u1, u1, { now });
  assert.equal(selfRes.ok, false);
  assert.equal(selfRes.error, 'SELF_REFERRAL');

  // Valid chain u1 -> u2 -> u3
  assert.equal(verifyAndCreditReferral(u1, u2, { now, lookupUser: id => usersMap.get(id) }).ok, true);
  u2.referralData.mandatoryTasks = MT_CONFIRMED();
  assert.equal(verifyAndCreditReferral(u2, u3, { now, lookupUser: id => usersMap.get(id) }).ok, true);
  u3.referralData.mandatoryTasks = MT_CONFIRMED();

  // Multi-hop circular chain u3 -> u1 rejected
  assert.equal(hasCircularReferralAncestor('3003', '3001', id => usersMap.get(id)), true);
  const circ = verifyAndCreditReferral(u3, u1, { now, allowExistingUser: true, lookupUser: id => usersMap.get(id) });
  assert.equal(circ.ok, false);
  assert.equal(circ.error, 'CIRCULAR_REFERRAL');

  // Even if corrupted DB has cycle u1 <-> u2 <-> u3, BFS traversal terminates cleanly without duplicates
  u1.referralData.referredBy = '3003';
  const tree = buildReferralTreeForUser('3001', [u1, u2, u3]);
  assert.equal(tree.totalReferrals, 2);
  u1.referralData.referredBy = null;

  // Unverified / fake child link does NOT generate commission
  const uUnverified = makeTestUser('3004', { balance: 0, totalEarned: 0, referralData: { referredBy: '3003', verified: false, referrals: [] } });
  usersMap.set('3004', uUnverified);
  const fakeRes = creditReferralCommissionsForTransaction('3004', 100, 'TX-UNVERIFIED', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now });
  assert.equal(fakeRes.ok, true);
  assert.equal(fakeRes.totalCredited, 0);

  // Suspended source user is rejected before computing commissions
  const uSusp = makeTestUser('3005', { status: 'suspended', referralData: { referredBy: '3003', verifiedAt: now, referrals: [] } });
  usersMap.set('3005', uSusp);
  const suspRes = creditReferralCommissionsForTransaction('3005', 100, 'TX-SUSP', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now });
  assert.equal(suspRes.ok, false);
  assert.equal(suspRes.error, 'SOURCE_USER_SUSPENDED');
});

test('Scenario 9: Reconciliation audit detects count mismatches, commission mismatches, and parent conflicts cleanly', () => {
  const now = 1790000000000;
  const p1 = makeTestUser('6001', { totalReferrals: 1 });
  const c1 = makeTestUser('6002', { referralData: { referredBy: '6001', verifiedAt: now, mandatoryTasks: MT_CONFIRMED(), referrals: [] } });
  p1.referralData.referrals = [{ userId: '6002', verifiedAt: now, packAwarded: true }];

  const cleanReport = auditReferralRecords([p1, c1], { referralRates: DEFAULT_REFERRAL_RATES });
  assert.equal(cleanReport.healthy, true);
  assert.equal(cleanReport.totalUsersChecked, 2);

  // Inject drift: p1 claims referralEarnings = 5 with no rewardHistory, and totalReferrals = 9
  const drifted = makeTestUser('6001', {
    totalReferrals: 9,
    referralEarnings: 5,
    referralData: { referredBy: null, referrals: [{ userId: '6002', verifiedAt: now, packAwarded: true }] }
  });
  const driftReport = auditReferralRecords([drifted, c1], { referralRates: DEFAULT_REFERRAL_RATES });
  assert.equal(driftReport.healthy, false);
  assert.equal(driftReport.countMismatches.length, 1);
  assert.equal(driftReport.commissionMismatches.length, 1);
});

test('Scenario 11 & 12: Pagination boundaries and cross-user authorization isolation', () => {
  const root = makeTestUser('4001', { firstName: 'Root Paginator' });
  const users = [root];
  for (let i = 1; i <= 15; i++) {
    users.push(makeTestUser(String(4100 + i), {
      firstName: `Invite ${String(i).padStart(2, '0')}`,
      username: i % 2 === 0 ? `inv_${i}` : null,
      referralData: { referredBy: '4001', verifiedAt: 1790000000000 + i * 100, mandatoryTasks: MT_CONFIRMED(), referrals: [] }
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

  // Bot configured without valid Telegram initData -> 401
  const noAuth = authorizeReferralCaller({ botConfigured: true, queryUserId: '4001', tgCheck: { ok: false } });
  assert.equal(noAuth.ok, false);
  assert.equal(noAuth.statusCode, 401);

  // Authenticated as user 4002 trying to read user 4001 -> 403
  const crossUserProd = authorizeReferralCaller({
    botConfigured: true,
    queryUserId: '4001',
    tgCheck: { ok: true, userId: '4002' }
  });
  assert.equal(crossUserProd.ok, false);
  assert.equal(crossUserProd.statusCode, 403);

  // Local dev mismatch -> 403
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

  // Matching user passes cleanly
  const validUser = authorizeReferralCaller({
    botConfigured: true,
    queryUserId: '4001',
    tgCheck: { ok: true, userId: '4001' }
  });
  assert.equal(validUser.ok, true);
  assert.equal(validUser.userId, '4001');
});

test('Scenario 13: Mandatory Telegram destinations extraction, Bot API status evaluation, and missing-config reporting', () => {
  assert.equal(extractTelegramChatTargetFromUrl('https://t.me/ZenivoraUpdate'), '@ZenivoraUpdate');
  assert.equal(extractTelegramChatTargetFromUrl('https://t.me/ZenivoraCommunity/'), '@ZenivoraCommunity');
  assert.equal(extractTelegramChatTargetFromUrl('https://example.com/not-telegram'), '');

  const validTasks = [
    { id: 'task_channel', title: 'Join Our Telegram Channel', url: 'https://t.me/ZenivoraUpdate', chatTarget: '@ZenivoraUpdate', enabled: true },
    { id: 'task_group', title: 'Join Our Telegram Group', url: 'https://t.me/ZenivoraCommunity', chatTarget: '@ZenivoraCommunity', enabled: true }
  ];
  const resolved = resolveMandatoryReferralDestinations(validTasks);
  assert.equal(resolved.ok, true);
  assert.equal(resolved.channel.chatTarget, '@ZenivoraUpdate');
  assert.equal(resolved.group.chatTarget, '@ZenivoraCommunity');
  assert.deepEqual(resolved.missing, []);

  // Missing group must report honestly instead of inventing a fake chat ID
  const incompleteResolved = resolveMandatoryReferralDestinations([validTasks[0]]);
  assert.equal(incompleteResolved.ok, false);
  assert.equal(incompleteResolved.error, 'MISSING_MANDATORY_DESTINATION');
  assert.deepEqual(incompleteResolved.missing, ['group']);

  // Bot API getChatMember evaluation rules (and token redaction)
  assert.equal(evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'member' } }).joined, true);
  assert.equal(evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'administrator' } }).joined, true);
  assert.equal(evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'creator' } }).joined, true);
  assert.equal(evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'restricted', is_member: true } }).joined, true);

  const restLeft = evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'restricted', is_member: false } });
  assert.equal(restLeft.ok, true);
  assert.equal(restLeft.joined, false);
  assert.equal(restLeft.telegramStatus, 'restricted_left');

  const kicked = evaluateTelegramChatMemberResponse({ ok: true, result: { status: 'kicked' } });
  assert.equal(kicked.ok, true);
  assert.equal(kicked.joined, false);

  const notFoundErr = evaluateTelegramChatMemberResponse({ ok: false, description: 'Bad Request: user not found' });
  assert.equal(notFoundErr.ok, true);
  assert.equal(notFoundErr.joined, false);
  assert.equal(notFoundErr.error, 'NOT_JOINED');

  const botPermErr = evaluateTelegramChatMemberResponse({ ok: false, error_code: 403, description: 'Forbidden: bot123456:ABC_SECRET was kicked from the supergroup chat' });
  assert.equal(botPermErr.ok, false);
  assert.equal(botPermErr.error, 'BOT_PERMISSION_ERROR');
  assert.equal(botPermErr.details.includes('ABC_SECRET'), false);
  assert.equal(botPermErr.details.includes('bot[REDACTED]'), true);
});

test('Scenario 14: Pending referrals earn zero commission until BOTH Telegram checks pass, and leaving pauses future commissions non-destructively', () => {
  const now = 1791000000000;
  const referrer = makeTestUser('7001', { balance: 0, totalEarned: 0 });
  const referred = makeTestUser('7002', { balance: 0, totalEarned: 0 });
  const usersMap = new Map([['7001', referrer], ['7002', referred]]);

  // 1. Record pending referral attribution
  const pendingRes = recordPendingReferralAttribution(referrer, referred, { now, lookupUser: id => usersMap.get(id) });
  assert.equal(pendingRes.ok, true);
  assert.equal(pendingRes.pending, true);
  assert.equal(pendingRes.verified, false);
  assert.equal(referrer.giftPacksAvailable, 0);
  assert.equal(referrer.totalReferrals, 0);

  // Pending referral must NOT appear in dashboard counts or earn commissions
  const dashPending = buildReferralDashboardPayload(referrer, [referrer, referred], { referralRates: DEFAULT_REFERRAL_RATES }, { now });
  assert.equal(dashPending.summary.totalReferrals, 0);
  assert.equal(dashPending.summary.totalVerifiedReferrals, 0);
  const pendingComm = creditReferralCommissionsForTransaction('7002', 100, 'TX-PENDING-NO-PAY', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now });
  assert.equal(pendingComm.totalCredited, 0);
  assert.equal(referrer.referralEarnings, 0);

  // Verification status payload accurately reports pending + both Not Joined
  const tasksCfg = [
    { id: 'task_channel', title: 'Join Our Telegram Channel', link: 'https://t.me/ZenivoraUpdate', chatId: '@ZenivoraUpdate' },
    { id: 'task_group', title: 'Join Our Telegram Group', link: 'https://t.me/ZenivoraCommunity', chatId: '@ZenivoraCommunity' }
  ];
  const stPending = getReferralVerificationStatusPayload(referred, tasksCfg, { botConfigured: true });
  assert.equal(stPending.hasReferrer, true);
  assert.equal(stPending.pending, true);
  assert.equal(stPending.verified, false);
  assert.equal(stPending.channel.statusLabel, 'Not Joined');
  assert.equal(stPending.group.statusLabel, 'Not Joined');

  // 2. Verify BOTH joined -> verified + commission eligible + 1 Gift Pack
  const vRes = verifyMandatoryReferralMembership(
    referrer,
    referred,
    { channel: { ok: true, joined: true, telegramStatus: 'member' }, group: { ok: true, joined: true, telegramStatus: 'member' } },
    { now: now + 5000, lookupUser: id => usersMap.get(id) }
  );
  assert.equal(vRes.ok, true);
  assert.equal(vRes.verified, true);
  assert.equal(vRes.newlyVerified, true);
  assert.equal(vRes.packsAwarded, 1);
  assert.equal(referrer.giftPacksAvailable, 1);
  assert.equal(isReferralCommissionEligible('7001', referred), true);

  // Qualifying successful >= $3 deposit unlocks referral commissions
  referred.deposits = [{
    id: 'DEP-7002-1',
    userId: '7002',
    amount: 10,
    verifiedAmount: 10,
    status: 'Locked (120h)',
    credited: true,
    createdAt: now + 5500,
    approvedAt: now + 5500
  }];
  const verifiedComm = creditReferralCommissionsForTransaction('7002', 10, 'TX-VERIFIED-PAY', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now: now + 6000, sourceType: 'deposit' });
  assert.equal(verifiedComm.totalCredited, 1); // 10% of $10 = $1.00
  assert.equal(referrer.referralEarnings, 1);

  // 3. Member later leaves Group -> pauses future commissions cleanly WITHOUT deleting history or reversing prior payouts
  const leaveCheck = verifyMandatoryReferralMembership(
    referrer,
    referred,
    { channel: { ok: true, joined: true, telegramStatus: 'member' }, group: { ok: true, joined: false, telegramStatus: 'left' } },
    { now: now + 10000, lookupUser: id => usersMap.get(id) }
  );
  assert.equal(leaveCheck.ok, false);
  assert.equal(leaveCheck.statusCode, 403);
  assert.equal(leaveCheck.reverificationRequired, true);
  assert.equal(referred.referralData.status, 'reverification_required');
  assert.equal(referred.referralData.commissionEligible, false);
  assert.equal(referrer.referralEarnings, 1); // prior payout preserved
  assert.equal(referrer.giftPacksAvailable, 1); // prior pack preserved
  assert.equal(referrer.referralData.referrals.length, 1); // historical record preserved
  assert.equal(isReferralCommissionEligible('7001', referred), false);

  // Subsequent transaction while unsubscribed credits $0
  const pausedComm = creditReferralCommissionsForTransaction('7002', 50, 'TX-PAUSED-NO-PAY', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now: now + 11000 });
  assert.equal(pausedComm.totalCredited, 0);
  assert.equal(referrer.referralEarnings, 1);

  // 4. Rejoining BOTH restores commission eligibility without duplicate Gift Pack or duplicate referral count
  const rejoinRes = verifyMandatoryReferralMembership(
    referrer,
    referred,
    { channel: { ok: true, joined: true, telegramStatus: 'member' }, group: { ok: true, joined: true, telegramStatus: 'member' } },
    { now: now + 15000, lookupUser: id => usersMap.get(id) }
  );
  assert.equal(rejoinRes.ok, true);
  assert.equal(rejoinRes.verified, true);
  assert.equal(rejoinRes.packsAwarded, 0);
  assert.equal(referrer.giftPacksAvailable, 1);
  assert.equal(isReferralCommissionEligible('7001', referred), true);

  const resumedComm = creditReferralCommissionsForTransaction('7002', 20, 'TX-RESUMED-PAY', usersMap, { referralRates: DEFAULT_REFERRAL_RATES }, { now: now + 16000, sourceType: 'deposit' });
  assert.equal(resumedComm.totalCredited, 2); // 10% of $20
  assert.equal(referrer.referralEarnings, 3);
});

test('Scenario 15: Permanent referral history persists with no daily referral reset counter, and Profile/Friends counts match', () => {
  const day1 = Date.UTC(2026, 11, 18, 23, 50, 0); // 2026-12-18 23:50 UTC
  const day2 = Date.UTC(2026, 11, 19, 0, 0, 5);   // 2026-12-19 00:00:05 UTC

  const root = makeTestUser('8801', { firstName: 'Root Owner', username: 'owner' });
  const oldVerified = makeTestUser('8802', {
    firstName: 'Old Verified',
    username: 'old_v',
    referralData: { referredBy: '8801', referredAt: day1 - 10000, verifiedAt: day1 - 5000, verified: true, status: 'verified', mandatoryTasks: MT_CONFIRMED(), referrals: [] }
  });
  const oldPending = makeTestUser('8803', {
    firstName: 'Old Pending',
    username: 'old_p',
    referralData: { referredBy: '8801', referredAt: day1 - 8000, verifiedAt: null, verified: false, status: 'pending', referrals: [] }
  });
  const newToday = makeTestUser('8804', {
    firstName: 'New Today',
    username: 'new_t',
    referralData: { referredBy: '8801', referredAt: day2, verifiedAt: null, verified: false, status: 'pending', referrals: [] }
  });
  const leftMember = makeTestUser('8805', {
    firstName: 'Left Reverify',
    username: 'left_u',
    referralData: {
      referredBy: '8801',
      referredAt: day1 - 20000,
      verifiedAt: day1 - 15000,
      verified: true,
      status: 'reverification_required',
      mandatoryTasks: { channel: { verified: false }, group: { verified: true } },
      referrals: []
    }
  });

  // Duplicate raw entry for oldPending must never double-count
  root.referralData.referrals = [
    { userId: '8802', username: 'old_v', firstName: 'Old Verified', referredAt: day1 - 10000, verifiedAt: day1 - 5000, verified: true, packAwarded: true },
    { userId: '8803', username: 'old_p', firstName: 'Old Pending', referredAt: day1 - 8000, verified: false, status: 'pending' },
    { userId: '8803', username: 'old_p', firstName: 'Old Pending', referredAt: day1 - 8000, verified: false, status: 'pending' }
  ];

  const allUsers = [root, oldVerified, oldPending, newToday, leftMember];

  // No daily referral reset counter is returned in dashboard payload
  const dashDay1 = buildReferralDashboardPayload(root, allUsers, { referralRates: DEFAULT_REFERRAL_RATES }, { now: day1 });
  const dashDay2 = buildReferralDashboardPayload(root, allUsers, { referralRates: DEFAULT_REFERRAL_RATES }, { now: day2 });
  assert.equal('dailyReferrals' in dashDay1, false);
  assert.equal('dailyReferrals' in dashDay2, false);

  // Permanent history & lifetime counts remain identical before and after UTC midnight
  assert.equal(dashDay1.referralHistory.length, 4);
  assert.equal(dashDay2.referralHistory.length, 4);
  assert.equal(dashDay2.summary.totalVerifiedReferrals, 1);
  assert.equal(dashDay2.summary.totalPendingDirectReferrals, 3);
  assert.equal(dashDay2.summary.totalDirectHistoryReferrals, 4);
  assert.equal(dashDay2.summary.lifetimeTotalReferrals, 4);
  assert.equal(dashDay2.levels[0].totalHistoryMembers, 4);

  // Level-1 includePending: true returns ALL 4 permanently with privacy sanitization (no userId/balance/wallet)
  const l1All = buildReferralMembersPagePayload('8801', allUsers, { level: 1, page: 1, limit: 10, includePending: true });
  assert.equal(l1All.ok, true);
  assert.equal(l1All.includePending, true);
  assert.equal(l1All.total, 4);
  assert.equal(l1All.verifiedMembers, 1);
  assert.equal(l1All.pendingMembers, 3);
  assert.equal(l1All.members.some(m => m.username === 'old_v' && m.verified === true && m.statusLabel === 'Verified'), true);
  assert.equal(l1All.members.some(m => m.username === 'old_p' && m.verified === false && m.statusLabel === 'Pending'), true);
  assert.equal(l1All.members.some(m => m.username === 'left_u' && m.verified === false && m.status === 'reverification_required'), true);
  assert.equal(l1All.members.some(m => m.username === 'new_t' && m.verified === false && m.statusLabel === 'Pending'), true);
  for (const m of l1All.members) {
    assert.equal('userId' in m, false);
    assert.equal('_internalId' in m, false);
    assert.equal('wallet' in m, false);
    assert.equal('balance' in m, false);
  }

  // Default Level-1 without includePending still strictly returns verified only (preserving commission/tree isolation)
  const l1VerifiedOnly = buildReferralMembersPagePayload('8801', allUsers, { level: 1, page: 1, limit: 10 });
  assert.equal(l1VerifiedOnly.total, 1);
  assert.equal(l1VerifiedOnly.members[0].username, 'old_v');

  // Tree lifetime count stays synchronized with dashboard summary
  const tree = buildReferralTreeForUser('8801', allUsers);
  assert.equal(tree.lifetimeTotalReferrals, dashDay2.summary.lifetimeTotalReferrals);
});


