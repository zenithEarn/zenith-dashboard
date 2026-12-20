import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {
  DAILY_GIFT_PACK_LIMIT,
  DAILY_DEPOSIT_BONUS_PACKS,
  MYSTERY_PACK_COLORS,
  getPackColorForSequence,
  getUtcDateKey,
  getNextUtcMidnightMs,
  getDhakaDateKey,
  getNextDhakaMidnightMs,
  rollHiddenGiftOutcome,
  ensureWelcomePackGranted,
  ensureDailyDepositGiftPackBonus,
  getGiftPackStatus,
  verifyAndCreditReferral,
  recordPendingReferralAttribution,
  verifyMandatoryReferralMembership,
  openUserGiftPack,
  claimUserGiftPackReward,
  normalizeGiftPackState,
  ensureGiftPackFields,
  LIVE_GIFT_ACTIVITY_LIMIT,
  resolvePublicGiftActorName,
  buildLiveGiftActivity,
  mergeStoredGiftActivityFeed,
  validateGiftPackConfig,
  normalizeGiftPackConfig
} from './gifts.js';

function makeUser(id, overrides = {}) {
  return {
    userId: String(id),
    username: `user_${id}`,
    firstName: `User ${id}`,
    status: 'active',
    balance: 0.50,
    lockedBalance: 0,
    totalEarned: 0.50,
    totalReferrals: 0,
    referralData: { referredBy: null, referrals: [] },
    deposits: [],
    withdrawals: [],
    claimedTasks: [],
    rewardHistory: [],
    giftPacksAvailable: 0,
    ...overrides
  };
}

test('1 verified unique referral adds exactly 1 Gift Pack and blocks duplicates, fake/circular, and self-referrals', () => {
  const now = Date.UTC(2026, 11, 12, 10, 0, 0);
  const alice = makeUser('1001');
  const bob = makeUser('1002');

  // Self-referral blocked
  const selfRes = verifyAndCreditReferral(alice, alice, { now });
  assert.equal(selfRes.credited, false);
  assert.equal(selfRes.error, 'SELF_REFERRAL');
  assert.equal(alice.giftPacksAvailable, 0);

  // Valid unique referral adds 1 pack
  const res1 = verifyAndCreditReferral(alice, bob, { now });
  assert.equal(res1.ok, true);
  assert.equal(res1.credited, true);
  assert.equal(res1.packsAwarded, 1);
  assert.equal(alice.giftPacksAvailable, 1);
  assert.equal(alice.totalReferrals, 1);
  assert.equal(bob.referralData.referredBy, '1001');

  // Duplicate referral of Bob to Alice or Charlie blocked
  const charlie = makeUser('1003');
  const dupRes1 = verifyAndCreditReferral(alice, bob, { now: now + 1000 });
  const dupRes2 = verifyAndCreditReferral(charlie, bob, { now: now + 2000 });
  assert.equal(dupRes1.credited, false);
  assert.equal(dupRes2.credited, false);
  assert.equal(alice.giftPacksAvailable, 1);
  assert.equal(charlie.giftPacksAvailable, 0);

  // Circular referral (Bob referring Alice back) blocked
  const circRes = verifyAndCreditReferral(bob, alice, { now: now + 3000 });
  assert.equal(circRes.credited, false);
  assert.equal(circRes.error, 'CIRCULAR_REFERRAL');

  // Pre-existing active user cannot be retroactively credited as a new referral
  const veteran = makeUser('1004', { claimedTasks: ['task_channel'] });
  const vetRes = verifyAndCreditReferral(alice, veteran, { now: now + 4000 });
  assert.equal(vetRes.credited, false);
  assert.equal(vetRes.error, 'EXISTING_ACCOUNT');
  assert.equal(alice.giftPacksAvailable, 1);
});

test('user can open up to 5 packs per UTC day, 6th is blocked, remaining packs carry over and reset at UTC 00:00', () => {
  const user = makeUser('2001', { balance: 1.00, totalEarned: 1.00, giftPacksAvailable: 10 });

  // 2026-12-12 23:55:00 UTC (already 2026-12-13 in Asia/Dhaka UTC+6 — must NOT reset until UTC 00:00!)
  const beforeMidnightUtc = Date.UTC(2026, 11, 12, 23, 55, 0);
  assert.equal(getUtcDateKey(beforeMidnightUtc), '2026-12-12');
  assert.equal(getDhakaDateKey(beforeMidnightUtc), '2026-12-13');

  // Open 5 packs on 2026-12-12 UTC
  for (let i = 1; i <= DAILY_GIFT_PACK_LIMIT; i++) {
    const res = openUserGiftPack(user, { now: beforeMidnightUtc + i * 1000, rngFn: () => 50 });
    assert.equal(res.ok, true);
    assert.equal(res.giftPacks.openedToday, i);
    assert.equal(res.giftPacks.remainingToday, DAILY_GIFT_PACK_LIMIT - i);
    assert.equal(res.giftPacks.availablePacks, 10 - i);
    assert.equal(res.giftPacks.resetTimezone, 'UTC');
    assert.equal(res.giftPacks.utcDate, '2026-12-12');
  }

  // 6th opening on same UTC date is blocked while 5 unopened packs remain saved
  const sixth = openUserGiftPack(user, { now: beforeMidnightUtc + 60000, rngFn: () => 5 });
  assert.equal(sixth.ok, false);
  assert.equal(sixth.statusCode, 429);
  assert.equal(sixth.error, 'DAILY_LIMIT_REACHED');
  assert.equal(sixth.message, 'Daily limit reached. Come back tomorrow!');
  assert.equal(user.giftPacksAvailable, 5);

  // Advance just past UTC midnight: 2026-12-13 00:00:05 UTC
  const nextMidnightMs = getNextUtcMidnightMs(beforeMidnightUtc);
  assert.equal(nextMidnightMs, Date.UTC(2026, 11, 13, 0, 0, 0));
  const afterMidnightUtc = nextMidnightMs + 5000;
  assert.equal(getUtcDateKey(afterMidnightUtc), '2026-12-13');
  assert.equal(typeof getNextDhakaMidnightMs(beforeMidnightUtc), 'number');

  const statusNextDay = getGiftPackStatus(user, afterMidnightUtc);
  assert.equal(statusNextDay.availablePacks, 5);
  assert.equal(statusNextDay.openedToday, 0);
  assert.equal(statusNextDay.remainingToday, 5);
  assert.equal(statusNextDay.canOpen, true);

  // Open 6th total pack (1st of new UTC day) -> unlocks pending $0.02 reward without crediting yet
  const nextDayOpen = openUserGiftPack(user, { now: afterMidnightUtc, rngFn: () => 35 });
  assert.equal(nextDayOpen.ok, true);
  assert.equal(nextDayOpen.reward, 0.02);
  assert.equal(nextDayOpen.pendingClaim, true);
  assert.equal(nextDayOpen.claimed, false);
  assert.equal(nextDayOpen.newBalance, 1.00);
  assert.equal(nextDayOpen.giftPacks.availablePacks, 4);
  assert.equal(nextDayOpen.giftPacks.openedToday, 1);
  assert.equal(nextDayOpen.giftPacks.hasPendingReward, true);

  // Claiming credits the balance once
  const nextDayClaim = claimUserGiftPackReward(user, { now: afterMidnightUtc + 1000, openingId: nextDayOpen.openingId });
  assert.equal(nextDayClaim.ok, true);
  assert.equal(nextDayClaim.claimed, true);
  assert.equal(nextDayClaim.message, 'Reward Successfully Added!');
  assert.equal(nextDayClaim.newBalance, 1.02);
  assert.equal(nextDayClaim.giftPacks.hasPendingReward, false);
});

test('all three hidden probability buckets map accurately, hold wins pending until Claim Reward, and log history cleanly', () => {
  // Rolls 0..29 -> $0.01 (30%)
  assert.deepEqual(rollHiddenGiftOutcome(() => 0), { outcome: 'reward', amount: 0.01, label: '+$0.01 USDT' });
  assert.deepEqual(rollHiddenGiftOutcome(() => 29), { outcome: 'reward', amount: 0.01, label: '+$0.01 USDT' });

  // Rolls 30..39 -> $0.02 (10%)
  assert.deepEqual(rollHiddenGiftOutcome(() => 30), { outcome: 'reward', amount: 0.02, label: '+$0.02 USDT' });
  assert.deepEqual(rollHiddenGiftOutcome(() => 39), { outcome: 'reward', amount: 0.02, label: '+$0.02 USDT' });

  // Rolls 40..99 -> Better Luck Next Time (60%)
  assert.deepEqual(rollHiddenGiftOutcome(() => 40), { outcome: 'better_luck', amount: 0, label: 'Better Luck Next Time' });
  assert.deepEqual(rollHiddenGiftOutcome(() => 99), { outcome: 'better_luck', amount: 0, label: 'Better Luck Next Time' });

  const user = makeUser('3001', { balance: 0.50, totalEarned: 0.50, giftPacksAvailable: 3 });
  const now = Date.UTC(2026, 11, 12, 12, 0, 0);

  // 1) Better Luck Next Time gives zero reward, no pending reward, consumes 1 pack & logs immediately
  const rLuck = openUserGiftPack(user, { now, rngFn: () => 80 });
  assert.equal(rLuck.ok, true);
  assert.equal(rLuck.outcome, 'better_luck');
  assert.equal(rLuck.reward, 0);
  assert.equal(rLuck.pendingClaim, false);
  assert.equal(user.balance, 0.50);
  assert.equal(user.totalEarned, 0.50);
  assert.equal(user.giftPacksAvailable, 2);

  // Trying to claim when no win is pending fails safely
  const claimLuck = claimUserGiftPackReward(user, { now: now + 500, openingId: rLuck.openingId });
  assert.equal(claimLuck.ok, false);
  assert.equal(claimLuck.statusCode, 404);
  assert.equal(claimLuck.error, 'NO_PENDING_REWARD');
  assert.equal(user.balance, 0.50);

  // 2) $0.01 win holds reward pending until Claim Reward is called
  const r01 = openUserGiftPack(user, { now: now + 1000, rngFn: () => 12 });
  assert.equal(r01.ok, true);
  assert.equal(r01.outcome, 'reward');
  assert.equal(r01.reward, 0.01);
  assert.equal(r01.pendingClaim, true);
  assert.equal(r01.claimed, false);
  assert.equal(user.balance, 0.50);
  assert.equal(user.totalEarned, 0.50);
  assert.equal(user.giftPacksAvailable, 1);

  const c01 = claimUserGiftPackReward(user, { now: now + 1500, openingId: r01.openingId });
  assert.equal(c01.ok, true);
  assert.equal(c01.claimed, true);
  assert.equal(c01.message, 'Reward Successfully Added!');
  assert.equal(user.balance, 0.51);
  assert.equal(user.totalEarned, 0.51);

  // 3) $0.02 win holds reward pending until Claim Reward is called
  const r02 = openUserGiftPack(user, { now: now + 2000, rngFn: () => 34 });
  assert.equal(r02.ok, true);
  assert.equal(r02.outcome, 'reward');
  assert.equal(r02.reward, 0.02);
  assert.equal(r02.pendingClaim, true);
  assert.equal(user.balance, 0.51);
  assert.equal(user.giftPacksAvailable, 0);

  const c02 = claimUserGiftPackReward(user, { now: now + 2500, openingId: r02.openingId });
  assert.equal(c02.ok, true);
  assert.equal(user.balance, 0.53);
  assert.equal(user.totalEarned, 0.53);

  // Transaction history recorded all 3 openings (2 claimed wins + 1 better luck)
  assert.equal(user.rewardHistory.length, 3);
  assert.equal(user.rewardHistory[0].type, 'gift_pack');
  assert.equal(user.rewardHistory[0].amount, 0);
  assert.equal(user.rewardHistory[1].amount, 0.01);
  assert.equal(user.rewardHistory[1].claimed, true);
  assert.equal(user.rewardHistory[2].amount, 0.02);
  assert.equal(user.rewardHistory[2].claimed, true);

  // Status never exposes odds, probabilities, or chance metadata
  const statusObj = getGiftPackStatus(user, now + 3000);
  const statusKeys = Object.keys(statusObj);
  assert.equal(statusKeys.some(k => /prob|odds|chance|weight|rate|table/i.test(k)), false);
  const statusJson = JSON.stringify(statusObj);
  assert.equal(/probab|odds|dropRate|winRate|30%|60%/i.test(statusJson), false);
});

test('pending rewards block concurrent pack opening, persist across reloads, and prevent duplicate or post-claim credits', () => {
  const user = makeUser('3501', { balance: 2.00, totalEarned: 2.00, giftPacksAvailable: 3 });
  const now = Date.UTC(2026, 11, 12, 14, 0, 0);

  // Open pack -> $0.02 win pending
  const openRes = openUserGiftPack(user, { now, rngFn: () => 35 });
  assert.equal(openRes.ok, true);
  assert.equal(openRes.reward, 0.02);
  assert.equal(openRes.pendingClaim, true);
  assert.equal(user.balance, 2.00);

  // Opening a second pack before claiming is blocked without consuming a pack or incrementing daily opens
  const blockedOpen = openUserGiftPack(user, { now: now + 500, rngFn: () => 10 });
  assert.equal(blockedOpen.ok, false);
  assert.equal(blockedOpen.statusCode, 409);
  assert.equal(blockedOpen.error, 'PENDING_REWARD_UNCLAIMED');
  assert.equal(user.giftPacksAvailable, 2);
  assert.equal(user.giftPackStats.dailyOpenCount, 1);

  // Simulating reload / status normalization preserves the pending reward until claimed
  const reloadedUser = ensureGiftPackFields(JSON.parse(JSON.stringify(user)));
  const statusBeforeClaim = getGiftPackStatus(reloadedUser, now + 1000);
  assert.equal(statusBeforeClaim.hasPendingReward, true);
  assert.equal(statusBeforeClaim.canOpen, false);
  assert.equal(statusBeforeClaim.pendingReward.openingId, openRes.openingId);
  assert.equal(statusBeforeClaim.pendingReward.reward, 0.02);

  // Claim with wrong openingId is rejected cleanly
  const mismatch = claimUserGiftPackReward(reloadedUser, { now: now + 1200, openingId: 'GP-WRONG-ID' });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.statusCode, 409);
  assert.equal(mismatch.error, 'REWARD_ID_MISMATCH');
  assert.equal(reloadedUser.balance, 2.00);

  // Valid claim credits balance exactly once
  const claimed = claimUserGiftPackReward(reloadedUser, { now: now + 1500, openingId: openRes.openingId });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.message, 'Reward Successfully Added!');
  assert.equal(reloadedUser.balance, 2.02);
  assert.equal(reloadedUser.totalEarned, 2.02);
  assert.equal(claimed.giftPacks.hasPendingReward, false);
  assert.equal(claimed.giftPacks.canOpen, true);

  // Duplicate claim / double click with same openingId is rejected (409 ALREADY_CLAIMED) and never credits twice
  const dupClaim = claimUserGiftPackReward(reloadedUser, { now: now + 1600, openingId: openRes.openingId });
  assert.equal(dupClaim.ok, false);
  assert.equal(dupClaim.statusCode, 409);
  assert.equal(dupClaim.error, 'ALREADY_CLAIMED');
  assert.equal(reloadedUser.balance, 2.02);

  // Subsequent claim without openingId sees NO_PENDING_REWARD
  const emptyClaim = claimUserGiftPackReward(reloadedUser, { now: now + 1700 });
  assert.equal(emptyClaim.ok, false);
  assert.equal(emptyClaim.statusCode, 404);
  assert.equal(emptyClaim.error, 'NO_PENDING_REWARD');
  assert.equal(reloadedUser.balance, 2.02);

  // Even if stale state tries to re-inject the already claimed pendingReward, normalization strips it
  reloadedUser.giftPackStats.pendingReward = { ...openRes, claimed: false, reward: 0.02 };
  const sanitized = normalizeGiftPackState(reloadedUser);
  assert.equal(sanitized.giftPackStats.pendingReward, null);
});

test('mystery pack rotates through blue, purple, green, gold, red and repeats across consecutive opens', () => {
  assert.deepEqual(MYSTERY_PACK_COLORS, ['blue', 'purple', 'green', 'gold', 'red']);
  assert.equal(getPackColorForSequence(0), 'blue');
  assert.equal(getPackColorForSequence(1), 'purple');
  assert.equal(getPackColorForSequence(2), 'green');
  assert.equal(getPackColorForSequence(3), 'gold');
  assert.equal(getPackColorForSequence(4), 'red');
  assert.equal(getPackColorForSequence(5), 'blue');

  const user = makeUser('4001', { giftPacksAvailable: 7 });
  const day1 = Date.UTC(2026, 11, 12, 10, 0, 0);
  const day2 = day1 + 24 * 60 * 60 * 1000;
  const expectedSequence = ['blue', 'purple', 'green', 'gold', 'red', 'blue', 'purple'];
  const openedColors = [];

  for (let i = 0; i < 7; i++) {
    const statusBefore = getGiftPackStatus(user, i < 5 ? day1 : day2);
    assert.equal(statusBefore.currentPackIndex, i);
    assert.equal(statusBefore.currentPackColor, expectedSequence[i]);

    const res = openUserGiftPack(user, { now: (i < 5 ? day1 : day2) + i * 1000, rngFn: () => 50 });
    assert.equal(res.ok, true);
    assert.equal(res.packIndex, i);
    assert.equal(res.packColor, expectedSequence[i]);
    openedColors.push(res.packColor);
  }

  assert.deepEqual(openedColors, expectedSequence);
  assert.equal(getGiftPackStatus(user, day2 + 10000).currentPackColor, 'green');
  assert.equal(user.giftPackStats.recentHistory[0].packColor, 'purple');
  assert.equal(user.giftPackStats.recentHistory[0].packIndex, 6);
});

test('one-time free Welcome Pack grants exactly 1 pack once per account and never duplicates or blocks referral attribution', () => {
  const now = Date.UTC(2026, 11, 12, 12, 0, 0);
  const existingUser = makeUser('5001', {
    claimedTasks: ['task_channel'],
    rewardHistory: [{ id: 'R1', type: 'task', amount: 0.01, claimedAt: now - 10000 }]
  });

  // First migration/login grants 1 Welcome Pack
  const g1 = ensureWelcomePackGranted(existingUser, { now });
  assert.equal(g1.ok, true);
  assert.equal(g1.granted, true);
  assert.equal(g1.alreadyGranted, false);
  assert.equal(g1.grantId, 'WELCOME_5001');
  assert.equal(existingUser.giftPacksAvailable, 1);
  assert.equal(existingUser.welcomePackGranted, true);
  assert.equal(existingUser.giftPackStats.welcomePackGranted, true);
  assert.equal(existingUser.giftPackStats.totalAwarded, 1);

  // Repeated logins / restarts / status checks NEVER grant a second Welcome Pack
  const g2 = ensureWelcomePackGranted(existingUser, { now: now + 5000 });
  assert.equal(g2.granted, false);
  assert.equal(g2.alreadyGranted, true);
  assert.equal(existingUser.giftPacksAvailable, 1);
  assert.equal(existingUser.giftPackStats.totalAwarded, 1);

  // Even after opening Welcome Pack and passing midnight, no second Welcome Pack is granted
  const openRes = openUserGiftPack(existingUser, { now: now + 6000, rngFn: () => 10 });
  assert.equal(openRes.ok, true);
  assert.equal(openRes.packColor, 'blue');
  assert.equal(existingUser.giftPacksAvailable, 0);

  const g3 = ensureWelcomePackGranted(existingUser, { now: now + 30 * 60 * 60 * 1000 });
  assert.equal(g3.granted, false);
  assert.equal(existingUser.giftPacksAvailable, 0);

  // New user gets 1 Welcome Pack on creation AND can still be attributed as a valid referral
  const referrer = makeUser('6001');
  const referred = makeUser('6002');
  ensureWelcomePackGranted(referrer, { now });
  ensureWelcomePackGranted(referred, { now });

  const refRes = verifyAndCreditReferral(referrer, referred, { now: now + 1000 });
  assert.equal(refRes.ok, true);
  assert.equal(refRes.credited, true);
  assert.equal(referrer.giftPacksAvailable, 2); // 1 Welcome + 1 Referral
  assert.equal(referred.giftPacksAvailable, 1); // 1 Welcome
});

test('mandatory referral verification keeps referral pending on 0/1 task joined, verifies + grants 1 Gift Pack only on 2/2, and is idempotent', () => {
  const now = Date.UTC(2026, 11, 14, 12, 0, 0);
  const referrer = makeUser('8001');
  const otherReferrer = makeUser('8003');
  const referred = makeUser('8002');
  const usersMap = new Map([['8001', referrer], ['8002', referred], ['8003', otherReferrer]]);
  const lookupUser = (id) => usersMap.get(id);

  // Step 1: Opening referral link records pending only (0 packs, 0 totalReferrals)
  const attr = recordPendingReferralAttribution(referrer, referred, { now, lookupUser });
  assert.equal(attr.ok, true);
  assert.equal(attr.pending, true);
  assert.equal(referred.referralData.referredBy, '8001');
  assert.equal(referred.referralData.status, 'pending');
  assert.equal(referrer.giftPacksAvailable, 0);
  assert.equal(referrer.totalReferrals, 0);

  // Original referrer cannot be hijacked by another referrer
  const hijack = recordPendingReferralAttribution(otherReferrer, referred, { now: now + 100, lookupUser });
  assert.equal(hijack.ok, false);
  assert.equal(hijack.error, 'ALREADY_REFERRED');
  assert.equal(referred.referralData.referredBy, '8001');

  // Step 2: Neither destination joined -> 403 MEMBERSHIP_INCOMPLETE, stays pending
  const noneRes = verifyMandatoryReferralMembership(
    referrer,
    referred,
    { channel: { ok: true, joined: false, telegramStatus: 'left' }, group: { ok: true, joined: false, telegramStatus: 'left' } },
    { now: now + 200, lookupUser }
  );
  assert.equal(noneRes.ok, false);
  assert.equal(noneRes.statusCode, 403);
  assert.equal(noneRes.error, 'MEMBERSHIP_INCOMPLETE');
  assert.equal(referred.referralData.status, 'pending');
  assert.equal(referrer.giftPacksAvailable, 0);

  // Step 3: Only Channel joined -> stays pending
  const chOnlyRes = verifyMandatoryReferralMembership(
    referrer,
    referred,
    { channel: { ok: true, joined: true, telegramStatus: 'member' }, group: { ok: true, joined: false, telegramStatus: 'left' } },
    { now: now + 300, lookupUser }
  );
  assert.equal(chOnlyRes.ok, false);
  assert.equal(chOnlyRes.statusCode, 403);
  assert.equal(chOnlyRes.error, 'MEMBERSHIP_INCOMPLETE');
  assert.equal(referred.referralData.mandatoryTasks.channel.status, 'joined');
  assert.equal(referred.referralData.mandatoryTasks.group.status, 'not_joined');
  assert.equal(referred.referralData.status, 'pending');
  assert.equal(referrer.giftPacksAvailable, 0);

  // Step 4: Only Group joined -> stays pending
  const grpOnlyRes = verifyMandatoryReferralMembership(
    referrer,
    referred,
    { channel: { ok: true, joined: false, telegramStatus: 'left' }, group: { ok: true, joined: true, telegramStatus: 'member' } },
    { now: now + 400, lookupUser }
  );
  assert.equal(grpOnlyRes.ok, false);
  assert.equal(grpOnlyRes.statusCode, 403);
  assert.equal(referred.referralData.mandatoryTasks.channel.status, 'not_joined');
  assert.equal(referred.referralData.mandatoryTasks.group.status, 'joined');
  assert.equal(referred.referralData.status, 'pending');
  assert.equal(referrer.giftPacksAvailable, 0);

  // Step 5: Both Channel & Group joined -> VERIFIED + 1 Gift Pack + exact congratulations message
  const bothRes = verifyMandatoryReferralMembership(
    referrer,
    referred,
    { channel: { ok: true, joined: true, telegramStatus: 'member' }, group: { ok: true, joined: true, telegramStatus: 'restricted', is_member: true } },
    { now: now + 500, lookupUser }
  );
  assert.equal(bothRes.ok, true);
  assert.equal(bothRes.statusCode, 200);
  assert.equal(bothRes.verified, true);
  assert.equal(bothRes.newlyVerified, true);
  assert.equal(bothRes.packsAwarded, 1);
  assert.equal(bothRes.message, 'Congratulations! Your referral is now verified.');
  assert.equal(referred.referralData.verified, true);
  assert.equal(referred.referralData.status, 'verified');
  assert.equal(referred.referralData.mandatoryTasks.channel.verified, true);
  assert.equal(referred.referralData.mandatoryTasks.group.verified, true);
  assert.equal(referrer.giftPacksAvailable, 1);
  assert.equal(referrer.totalReferrals, 1);

  // Step 6: Repeat verify click -> idempotent, 0 extra Gift Packs or duplicate entries
  const repeatRes = verifyMandatoryReferralMembership(
    referrer,
    referred,
    { channel: { ok: true, joined: true, telegramStatus: 'member' }, group: { ok: true, joined: true, telegramStatus: 'member' } },
    { now: now + 600, lookupUser }
  );
  assert.equal(repeatRes.ok, true);
  assert.equal(repeatRes.verified, true);
  assert.equal(repeatRes.newlyVerified, false);
  assert.equal(repeatRes.alreadyVerified, true);
  assert.equal(repeatRes.packsAwarded, 0);
  assert.equal(referrer.giftPacksAvailable, 1);
  assert.equal(referrer.referralData.referrals.length, 1);
});

test('buildLiveGiftActivity prefers @username then actual display name, excludes generic placeholders, unclaimed rewards, and better_luck', () => {
  const baseTs = Date.UTC(2026, 11, 16, 8, 0, 0);

  // Empty or zero gift history returns strictly empty (never generates fake activity)
  assert.deepEqual(buildLiveGiftActivity([]), []);
  assert.deepEqual(buildLiveGiftActivity([makeUser('9101', { firstName: 'Rahim', username: 'rahim' })]), []);

  const rahim = makeUser('999000111', { firstName: 'Rahim', username: 'rahim', giftPacksAvailable: 2 });
  const karim = makeUser('999000222', { firstName: 'Karim', lastName: 'Ahmed', username: '', giftPacksAvailable: 2 });
  const tanvir = makeUser('999000333', { firstName: 'Tanvir', username: 'tanvir_x', giftPacksAvailable: 2 });
  const numericOnly = makeUser('999000444', { firstName: '999000444', username: '999000444', giftPacksAvailable: 2 });
  const namelessUser = makeUser('999000445', { firstName: '', lastName: '', username: '', giftPacksAvailable: 2 });
  const suspendedUser = makeUser('999000555', { firstName: 'Blocked', username: 'blocked_u', status: 'suspended', giftPacksAvailable: 2 });

  // Rahim opens a winning pack ($0.02) -> unclaimed pending reward must NOT appear yet
  const rOpen = openUserGiftPack(rahim, { now: baseTs, rngFn: () => 35 });
  assert.equal(rOpen.pendingClaim, true);
  assert.deepEqual(buildLiveGiftActivity([rahim]), []);

  // Rahim claims the $0.02 reward -> appears once as @rahim (username preferred)
  const rClaim = claimUserGiftPackReward(rahim, { now: baseTs + 2000, openingId: rOpen.openingId });
  assert.equal(rClaim.claimed, true);

  // Karim Ahmed (no username -> actual full display name) wins & claims $0.01
  const kOpen = openUserGiftPack(karim, { now: baseTs + 3000, rngFn: () => 5 });
  claimUserGiftPackReward(karim, { now: baseTs + 5000, openingId: kOpen.openingId });

  // Tanvir opens Better Luck Next Time -> NOT a claimed reward, so excluded
  openUserGiftPack(tanvir, { now: baseTs + 8000, rngFn: () => 65 });

  // Numeric-only or nameless users never emit generic 'Zenivora Member' or numeric IDs
  const nOpen = openUserGiftPack(numericOnly, { now: baseTs + 9000, rngFn: () => 10 });
  claimUserGiftPackReward(numericOnly, { now: baseTs + 10000, openingId: nOpen.openingId });
  const nlOpen = openUserGiftPack(namelessUser, { now: baseTs + 10500, rngFn: () => 10 });
  claimUserGiftPackReward(namelessUser, { now: baseTs + 11000, openingId: nlOpen.openingId });

  // Suspended user excluded
  const sOpen = openUserGiftPack(suspendedUser, { now: baseTs + 12000, rngFn: () => 10 });
  assert.equal(sOpen.ok, false);

  const feed = buildLiveGiftActivity([rahim, karim, tanvir, numericOnly, namelessUser, suspendedUser]);
  assert.equal(feed.length, 2);

  // Ordered newest first
  assert.deepEqual(
    feed.map(item => [item.displayName, item.rewardText]),
    [
      ['Karim Ahmed', '$0.01 USDT'],
      ['@rahim', '$0.02 USDT']
    ]
  );

  // Strict privacy & no generic names anywhere
  const serialized = JSON.stringify(feed);
  assert.equal(/999000|userId|openingId|balance|Zenivora Member|Zenivora User/i.test(serialized), false);
  for (const item of feed) {
    assert.deepEqual(Object.keys(item).sort(), ['displayName', 'outcome', 'rewardText', 'timestamp']);
  }

  // resolvePublicGiftActorName & mergeStoredGiftActivityFeed edge cases
  assert.equal(resolvePublicGiftActorName({ firstName: '123456', username: 'alice_tg' }), '@alice_tg');
  assert.equal(resolvePublicGiftActorName({ firstName: 'Nusrat', lastName: 'Jahan', username: '' }), 'Nusrat Jahan');
  assert.equal(resolvePublicGiftActorName({ firstName: 'Zenivora Member', username: '' }), null);
  assert.equal(resolvePublicGiftActorName({ firstName: '', username: '987654321' }), null);

  const merged = mergeStoredGiftActivityFeed(
    [
      { _dedupKey: 'GP-OLD', displayName: 'Zenivora Member', outcome: 'reward', amount: 0.01, timestamp: baseTs + 1000 },
      { _dedupKey: 'GP-1', displayName: '@rahim', outcome: 'reward', amount: 0.02, timestamp: baseTs + 2000 }
    ],
    [
      { _dedupKey: 'GP-1', displayName: '@rahim', outcome: 'reward', amount: 0.02, timestamp: baseTs + 2000 },
      { _dedupKey: 'GP-LOSS', displayName: 'Tanvir', outcome: 'better_luck', amount: 0, timestamp: baseTs + 3000 },
      { _dedupKey: 'GP-2', displayName: 'Karim Ahmed', outcome: 'reward', amount: 0.01, timestamp: baseTs + 4000 }
    ],
    LIVE_GIFT_ACTIVITY_LIMIT
  );
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map(m => m.displayName), ['Karim Ahmed', '@rahim']);
});

test('validateGiftPackConfig enforces exact 100% sum, dailyLimit bounds, and custom weights', () => {
  const def = normalizeGiftPackConfig(null);
  assert.equal(def.dailyLimit, 5);
  assert.deepEqual(def.probabilities, { betterLuckPct: 60, reward001Pct: 30, reward002Pct: 10 });

  assert.equal(validateGiftPackConfig({ dailyLimit: 5, probabilities: { betterLuckPct: 50, reward001Pct: 30, reward002Pct: 10 } }).ok, false);
  assert.equal(validateGiftPackConfig({ dailyLimit: 0, probabilities: { betterLuckPct: 60, reward001Pct: 30, reward002Pct: 10 } }).ok, false);
  assert.equal(validateGiftPackConfig({ dailyLimit: 51, probabilities: { betterLuckPct: 60, reward001Pct: 30, reward002Pct: 10 } }).ok, false);
  assert.equal(validateGiftPackConfig({ dailyLimit: 5, probabilities: { betterLuckPct: -5, reward001Pct: 95, reward002Pct: 10 } }).ok, false);

  const frac = validateGiftPackConfig({
    dailyLimit: 7,
    probabilities: { betterLuckPct: 50.5, reward001Pct: 39.25, reward002Pct: 10.25 }
  });
  assert.equal(frac.ok, true);
  assert.equal(frac.config.dailyLimit, 7);

  // Fractional roll bounds out of 10000: [0..3924] => $0.01, [3925..4949] => $0.02, [4950..9999] => better_luck
  assert.equal(rollHiddenGiftOutcome(() => 0, frac.config).amount, 0.01);
  assert.equal(rollHiddenGiftOutcome(() => 3924, frac.config).amount, 0.01);
  assert.equal(rollHiddenGiftOutcome(() => 3925, frac.config).amount, 0.02);
  assert.equal(rollHiddenGiftOutcome(() => 4949, frac.config).amount, 0.02);
  assert.equal(rollHiddenGiftOutcome(() => 4950, frac.config).outcome, 'better_luck');

  // Public gift pack status reflects custom dailyLimit but NEVER exposes probabilities
  const status = getGiftPackStatus(makeUser(777), Date.now(), frac.config);
  assert.equal(status.dailyLimit, 7);
  assert.equal(JSON.stringify(status).includes('betterLuckPct'), false);
  assert.equal(JSON.stringify(status).includes('reward001Pct'), false);
  assert.equal(JSON.stringify(status).includes('probabilities'), false);
});

test('deposit-qualified users receive +1 daily bonus Gift Pack per UTC day idempotently while keeping hard 5-open UTC cap', () => {
  const day1 = Date.UTC(2026, 11, 15, 10, 0, 0);
  const day2 = Date.UTC(2026, 11, 16, 0, 0, 10);

  // Non-qualifying users (no deposit, pending, rejected, under-$3, uncredited) get 0 daily bonus packs
  const noDep = makeUser('9001', { giftPacksAvailable: 2 });
  const pendingDep = makeUser('9002', {
    deposits: [{ id: 'D1', userId: '9002', amount: 10, verifiedAmount: 10, status: 'Pending', credited: false }]
  });
  const rejectedDep = makeUser('9003', {
    deposits: [{ id: 'D2', userId: '9003', amount: 10, verifiedAmount: 10, status: 'Rejected', credited: true }]
  });
  const smallDep = makeUser('9004', {
    deposits: [{ id: 'D3', userId: '9004', amount: 2.99, verifiedAmount: 2.99, status: 'Completed', credited: true }]
  });
  const uncreditedDep = makeUser('9005', {
    deposits: [{ id: 'D4', userId: '9005', amount: 5, verifiedAmount: 5, status: 'Locked (120h)', credited: false }]
  });

  for (const ineligible of [noDep, pendingDep, rejectedDep, smallDep, uncreditedDep]) {
    const res = ensureDailyDepositGiftPackBonus(ineligible, { now: day1 });
    assert.equal(res.ok, true);
    assert.equal(res.qualified, false);
    assert.equal(res.granted, false);
    assert.equal(res.packsAwarded, 0);
  }
  assert.equal(noDep.giftPacksAvailable, 2); // existing earned packs untouched

  // Qualified user (>= $3.00 credited Locked/Completed) with 5 existing packs gets +1 bonus pack once on Day 1
  const qualified = makeUser('9010', {
    giftPacksAvailable: 5,
    deposits: [{ id: 'D10', userId: '9010', amount: 3.00, verifiedAmount: 3.00, status: 'Locked (120h)', credited: true }]
  });
  const b1 = ensureDailyDepositGiftPackBonus(qualified, { now: day1 });
  assert.equal(b1.ok, true);
  assert.equal(b1.qualified, true);
  assert.equal(b1.granted, true);
  assert.equal(b1.packsAwarded, DAILY_DEPOSIT_BONUS_PACKS);
  assert.equal(qualified.giftPacksAvailable, 6);

  // Repeated refresh/retry on same UTC day never duplicates bonus
  const b1Dup = ensureDailyDepositGiftPackBonus(qualified, { now: day1 + 60000 });
  assert.equal(b1Dup.granted, false);
  assert.equal(b1Dup.alreadyGranted, true);
  assert.equal(qualified.giftPacksAvailable, 6);

  // Hard cap of 5 openings per UTC day is STILL enforced (1 pack carries over safely)
  for (let i = 0; i < 5; i++) {
    const op = openUserGiftPack(qualified, { now: day1 + 1000 * (i + 1), rngFn: () => 50 });
    assert.equal(op.ok, true);
  }
  const sixth = openUserGiftPack(qualified, { now: day1 + 9000, rngFn: () => 50 });
  assert.equal(sixth.ok, false);
  assert.equal(sixth.error, 'DAILY_LIMIT_REACHED');
  assert.equal(qualified.giftPacksAvailable, 1);

  // After UTC 00:00 reset, carried-over pack stays AND Day 2 bonus adds +1 once -> 2 available, 5 opens allowed
  const b2 = ensureDailyDepositGiftPackBonus(qualified, { now: day2 });
  assert.equal(b2.granted, true);
  assert.equal(b2.packsAwarded, 1);
  assert.equal(qualified.giftPacksAvailable, 2);

  const st2 = getGiftPackStatus(qualified, day2);
  assert.equal(st2.depositQualified, true);
  assert.equal(st2.dailyBonusGrantedToday, true);
  assert.equal(st2.dailyLimit, 5);
  assert.equal(st2.openedToday, 0);
  assert.equal(st2.remainingToday, 5);
});

test('upgrading a pending referral entry inside referrer.referralData.referrals awards exactly 1 pack with zero duplicates', () => {
  const now = Date.UTC(2026, 11, 17, 9, 0, 0);
  const referrer = makeUser('9201', {
    referralData: {
      referredBy: null,
      referrals: [{ userId: '9202', username: 'bob_p', firstName: 'Bob', referredAt: now - 5000, verified: false, status: 'pending', packAwarded: false }]
    }
  });
  const referred = makeUser('9202', {
    username: 'bob_p',
    firstName: 'Bob',
    referralData: { referredBy: '9201', referredAt: now - 5000, verified: false, status: 'pending', referrals: [] }
  });

  const res = verifyAndCreditReferral(referrer, referred, { now, completingPendingVerification: true });
  assert.equal(res.ok, true);
  assert.equal(res.credited, true);
  assert.equal(res.packsAwarded, 1);
  assert.equal(referrer.giftPacksAvailable, 1);
  assert.equal(referrer.referralData.referrals.length, 1);
  assert.equal(referrer.referralData.referrals[0].verified, true);
  assert.equal(referrer.referralData.referrals[0].packAwarded, true);

  // Repeat call must reject as duplicate
  const dup = verifyAndCreditReferral(referrer, referred, { now: now + 1000, completingPendingVerification: true });
  assert.equal(dup.credited, false);
  assert.equal(referrer.giftPacksAvailable, 1);
  assert.equal(referrer.referralData.referrals.length, 1);
});

test('Gift Pack reset uses exact UTC 00:00 (Bangladesh 6:00 AM BST), ignores Dhaka midnight, and fixes legacy dailyOpenDate', () => {
  const user = makeUser('9301', { giftPacksAvailable: 8 });

  // 17:59:59 UTC (23:59:59 BST) -> open 5 packs
  const beforeDhakaMidnightUtc = Date.UTC(2026, 11, 18, 17, 59, 59);
  for (let i = 0; i < 5; i++) {
    const res = openUserGiftPack(user, { now: beforeDhakaMidnightUtc - (5 - i) * 1000, rngFn: () => 50 });
    assert.equal(res.ok, true);
  }

  // 18:00:05 UTC (00:00:05 BST — Dhaka midnight!) MUST STILL BE LOCKED!
  const atDhakaMidnightUtc = Date.UTC(2026, 11, 18, 18, 0, 5);
  assert.equal(getDhakaDateKey(atDhakaMidnightUtc), '2026-12-19');
  assert.equal(getUtcDateKey(atDhakaMidnightUtc), '2026-12-18');
  const stDhakaMidnight = getGiftPackStatus(user, atDhakaMidnightUtc);
  assert.equal(stDhakaMidnight.openedToday, 5);
  assert.equal(stDhakaMidnight.remainingToday, 0);
  assert.equal(stDhakaMidnight.canOpen, false);
  assert.equal(stDhakaMidnight.resetTimezone, 'UTC');
  assert.equal(stDhakaMidnight.bangladeshResetTime, '06:00 AM');
  assert.equal(stDhakaMidnight.nextResetAt, Date.UTC(2026, 11, 19, 0, 0, 0));
  assert.equal(stDhakaMidnight.nextResetAt + 6 * 60 * 60 * 1000, Date.UTC(2026, 11, 19, 6, 0, 0)); // 06:00 AM BST
  assert.equal(stDhakaMidnight.resetInMs, (6 * 3600 - 5) * 1000);
  assert.equal(stDhakaMidnight.resetInSeconds, 6 * 3600 - 5);

  // 23:59:59 UTC (05:59:59 BST) -> 1 second remaining, still locked
  const oneSecBeforeUtc = Date.UTC(2026, 11, 18, 23, 59, 59);
  const stOneSec = getGiftPackStatus(user, oneSecBeforeUtc);
  assert.equal(stOneSec.openedToday, 5);
  assert.equal(stOneSec.remainingToday, 0);
  assert.equal(stOneSec.resetInMs, 1000);
  assert.equal(stOneSec.resetInSeconds, 1);

  // 00:00:00 UTC (06:00:00 BST) -> EXACT RESET! All 3 remaining packs carried over and openable
  const exactUtcMidnight = Date.UTC(2026, 11, 19, 0, 0, 0);
  const stReset = getGiftPackStatus(user, exactUtcMidnight);
  assert.equal(stReset.utcDate, '2026-12-19');
  assert.equal(stReset.openedToday, 0);
  assert.equal(stReset.remainingToday, 5);
  assert.equal(stReset.availablePacks, 3);
  assert.equal(stReset.canOpen, true);
  assert.equal(stReset.resetInMs, 24 * 60 * 60 * 1000);

  // Legacy record saved under old Dhaka dailyOpenDate ('2026-12-19') with NO dailyOpenUtcDate
  // opened at 2026-12-18 20:00 UTC -> MUST derive UTC date '2026-12-18' from lastOpenedAt and unlock at 2026-12-19 00:00 UTC
  const legacyUser = makeUser('9302', {
    giftPacksAvailable: 4,
    giftPackStats: {
      totalAwarded: 9,
      totalOpened: 5,
      totalWonUsd: 0,
      awardedReferralIds: [],
      claimedOpeningIds: [],
      welcomePackGranted: true,
      dailyOpenUtcDate: null,
      dailyOpenDate: '2026-12-19',
      dailyOpenCount: 5,
      lastOpenedAt: Date.UTC(2026, 11, 18, 20, 0, 0),
      recentHistory: []
    }
  });
  const legacyBefore = getGiftPackStatus(legacyUser, Date.UTC(2026, 11, 18, 23, 59, 0));
  assert.equal(legacyBefore.openedToday, 5);
  assert.equal(legacyBefore.remainingToday, 0);
  const legacyAfter = getGiftPackStatus(legacyUser, Date.UTC(2026, 11, 19, 0, 0, 1));
  assert.equal(legacyAfter.openedToday, 0);
  assert.equal(legacyAfter.remainingToday, 5);
  assert.equal(legacyAfter.canOpen, true);

  // Welcome pack stays strictly one-time
  const newbie = makeUser('9303');
  const w1 = ensureWelcomePackGranted(newbie, { now: exactUtcMidnight });
  const w2 = ensureWelcomePackGranted(newbie, { now: exactUtcMidnight + 1000 });
  assert.equal(w1.granted, true);
  assert.equal(w2.granted, false);
  assert.equal(w2.alreadyGranted, true);
  assert.equal(newbie.giftPacksAvailable, 1);
});

test('Frontend Gift Pack UTC countdown ticks in HH:MM:SS with 06:00 AM BST and lime button theme has no conflicting overrides', () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');

  // Part 1: Gift Pack UTC 00:00 (06:00 AM BST) countdown visible & ticking
  assert.match(html, /id="giftPackMetaNote"[^>]*>Resets in --:--:-- \(UTC 00:00 \/ 06:00 AM BST\)</);
  assert.match(html, /\.gift-pack-meta-note\s*\{[\s\S]*?font-variant-numeric:\s*tabular-nums;/);
  assert.match(html, /else if \(tab === "gift"\)\s*\{\s*if \(typeof startGiftPackResetCountdownTimer === "function"\) startGiftPackResetCountdownTimer\(\);/);
  assert.match(html, /visibilitychange[\s\S]{0,220}updateGiftPackResetCountdownUI\(\)/);

  // Extract actual countdown JS functions and verify HH:MM:SS formatting + midnight rollover refresh
  const fnStart = html.indexOf('let giftPackResetCountdownTimer = null;');
  const fnEnd = html.indexOf('function applyGiftPackStatusUI(');
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'Expected countdown timer functions in index.html');
  const countdownSrc = html.slice(fnStart, fnEnd);

  let fakeNow = Date.UTC(2026, 11, 18, 23, 59, 55);
  let refreshCount = 0;
  const metaNoteEl = { textContent: '', innerHTML: '' };
  const statusNoteEl = { textContent: '' };
  const ctx = {
    Date: class FakeDate extends Date {
      constructor(...args) { super(...(args.length ? args : [fakeNow])); }
      static now() { return fakeNow; }
      static UTC(...args) { return Date.UTC(...args); }
    },
    giftPackClientState: {
      dailyLimit: 5,
      openedToday: 5,
      remainingToday: 0,
      depositQualified: false,
      dailyBonusGrantedToday: false,
      dailyBonusPackCount: 1,
      nextResetAt: Date.UTC(2026, 11, 19, 0, 0, 0)
    },
    pendingGiftReveal: null,
    escapeHtml: (s) => String(s),
    document: {
      getElementById: (id) => {
        if (id === 'giftPackMetaNote') return metaNoteEl;
        if (id === 'giftPackStatusNote') return statusNoteEl;
        return null;
      }
    },
    fetchGiftPackStatus: () => { refreshCount += 1; },
    setInterval: () => 1
  };

  vm.runInNewContext(countdownSrc, ctx);

  // 5 seconds before UTC midnight
  ctx.updateGiftPackResetCountdownUI();
  assert.equal(metaNoteEl.textContent, 'Max 5 opens per UTC day · Resets in 00:00:05 (UTC 00:00 / 06:00 AM BST)');
  assert.equal(statusNoteEl.textContent, 'Daily limit reached. Resets in 00:00:05 (UTC 00:00 / 06:00 AM BST).');
  assert.equal(refreshCount, 0);

  // 1 second before UTC midnight
  fakeNow = Date.UTC(2026, 11, 18, 23, 59, 59);
  ctx.updateGiftPackResetCountdownUI();
  assert.equal(metaNoteEl.textContent, 'Max 5 opens per UTC day · Resets in 00:00:01 (UTC 00:00 / 06:00 AM BST)');
  assert.equal(refreshCount, 0);

  // Exact UTC midnight (06:00 AM BST) -> refreshes once and rolls countdown to 24:00:00
  fakeNow = Date.UTC(2026, 11, 19, 0, 0, 0);
  ctx.updateGiftPackResetCountdownUI();
  assert.equal(refreshCount, 1);
  assert.equal(metaNoteEl.textContent, 'Max 5 opens per UTC day · Resets in 24:00:00 (UTC 00:00 / 06:00 AM BST)');

  // Next tick same UTC day -> does not loop refresh
  fakeNow = Date.UTC(2026, 11, 19, 0, 0, 1);
  ctx.updateGiftPackResetCountdownUI();
  assert.equal(refreshCount, 1);
  assert.equal(metaNoteEl.textContent, 'Max 5 opens per UTC day · Resets in 23:59:59 (UTC 00:00 / 06:00 AM BST)');

  // Stale cached nextResetAt from previous UTC day triggers immediate single refresh on load
  const staleCtx = { ...ctx, fetchGiftPackStatus: () => { staleRefreshes += 1; } };
  let staleRefreshes = 0;
  staleCtx.giftPackClientState = {
    ...ctx.giftPackClientState,
    nextResetAt: Date.UTC(2026, 11, 19, 0, 0, 0)
  };
  fakeNow = Date.UTC(2026, 11, 19, 1, 0, 0);
  vm.runInNewContext(countdownSrc, staleCtx);
  staleCtx.updateGiftPackResetCountdownUI();
  assert.equal(staleRefreshes, 1);
  assert.equal(metaNoteEl.textContent, 'Max 5 opens per UTC day · Resets in 23:00:00 (UTC 00:00 / 06:00 AM BST)');

  // Part 2: Exact lime green theme tokens & zero conflicting overrides
  assert.match(html, /--cta-lime-bg:\s*linear-gradient\(180deg,#C5EF55 0%,#B7E43D 50%,#ADDE30 100%\);/);
  assert.match(html, /--cta-lime-text:\s*#17251A;/);

  const limeSelectors = [
    '.mystery-open-cta',
    '.mystery-collect-btn',
    '.mystery-continue-btn',
    '.calc-submit-btn',
    '.friends-share-btn',
    '.friends-level-tab.is-active',
    '.profile-btn-blue',
    '.ref-invite-btn',
    '.ref-verify-join-btn',
    '.ref-verify-cta',
    '.task-btn-verify',
    '.task-action-btn',
    '.wallet-btn-save',
    '.deposit-submit-btn',
    '.admin-btn-blue',
    '.admin-top-pill-btn.is-primary'
  ];

  const styleBlock = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
  for (const sel of limeSelectors) {
    const escaped = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const baseRe = new RegExp(`${escaped}\\s*\\{[^}]*background:\\s*var\\(--cta-lime-bg\\)[^}]*color:\\s*var\\(--cta-lime-text\\)`, 's');
    const baseAltRe = new RegExp(`${escaped}\\s*\\{[^}]*color:\\s*var\\(--cta-lime-text\\)[^}]*background:\\s*var\\(--cta-lime-bg\\)`, 's');
    assert.ok(baseRe.test(styleBlock) || baseAltRe.test(styleBlock), `Expected lime theme on ${sel}`);

    const conflictDayRe = new RegExp(`html\\[data-theme="day"\\]\\s+${escaped}\\s*\\{`);
    const conflictNightRe = new RegExp(`html\\[data-theme="night"\\]\\s+${escaped}\\s*\\{`);
    assert.equal(conflictDayRe.test(styleBlock), false, `Found conflicting day override for ${sel}`);
    assert.equal(conflictNightRe.test(styleBlock), false, `Found conflicting night override for ${sel}`);
  }

  // Conflicting Day Mode white SVG icon override removed
  assert.equal(/html\[data-theme="day"\]\s+\.ref-invite-btn svg\s*\{/.test(styleBlock), false);

  // Non-target / intentionally colored / nav / destructive buttons preserved
  assert.match(styleBlock, /\.friends-copy-btn,\s*\.friends-share-btn\s*\{[\s\S]*?linear-gradient\(180deg,\s*#2db7ff 0%,\s*#0066eb 100%\)/);
  assert.match(styleBlock, /\.task-btn-claim\s*\{[\s\S]*?linear-gradient\(135deg,\s*#22c55e 0%,\s*#059669 100%\)/);
  assert.match(styleBlock, /\.admin-nav-btn\.active\s*\{\s*background:\s*#ffffff;/);
  assert.match(styleBlock, /\.admin-mobile-nav-btn\.active\s*\{\s*background:\s*#ffffff;/);
  assert.match(styleBlock, /\.zv-turnstile-retry-btn\s*\{[\s\S]*?linear-gradient\(135deg,\s*#0ea5e9 0%,\s*#0284c7 100%\)/);
  assert.match(styleBlock, /\.free-claim-btn\s*\{[\s\S]*?background:\s*var\(--cta-bright-yellow\);/);
  assert.match(styleBlock, /\.deposit-btn\s*\{[\s\S]*?background:\s*var\(--cta-bright-yellow\);/);
});

test('Gift referral reward box removes blinking, traces all 4 rounded corners, streams behind-box USDT/USD coins smoothly, and honors reduced motion', () => {
  const html = fs.readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');
  const styleBlock = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
  const exactMsg = 'Every 1 verified friend you invite adds 1 Mystery Pack to your account.';

  // Exact message preserved word-for-word in renderGiftPackUI
  assert.ok(html.includes(`const emptyMsg = "${exactMsg}";`));
  assert.match(html, /noteEl\.classList\.add\("is-referral-cta"\);/);
  assert.match(html, /noteEl\.innerHTML = buildGiftReferralNoteMarkup\(emptyMsg, displayMsg\);/);

  // Blinking / ON-OFF pulse keyframes completely removed
  assert.equal(/@keyframes\s+giftRefPopupFloat\b/.test(styleBlock), false);
  assert.equal(/@keyframes\s+giftRefBorderBreathe\b/.test(styleBlock), false);
  assert.equal(/@keyframes\s+giftRefAuraBreathe\b/.test(styleBlock), false);

  // Continuous smooth four-corner conic light trace around rounded border
  assert.match(styleBlock, /\.gift-ref-border-trace\s*\{[\s\S]*?border-radius:\s*inherit;[\s\S]*?z-index:\s*2;[\s\S]*?mask-composite:\s*exclude;/);
  assert.match(styleBlock, /\.gift-ref-border-trace::before\s*\{[\s\S]*?conic-gradient\([\s\S]*?animation:\s*giftRefBorderTrace\s+5\.2s\s+linear\s+infinite;/);
  assert.match(styleBlock, /@keyframes\s+giftRefBorderTrace\s*\{[\s\S]*?rotate\(0deg\)[\s\S]*?rotate\(360deg\)/);

  // Stacking order: outer halo (-1) < floating coins (0) < card surface ::before (1) < border trace (2) < text (3)
  assert.match(styleBlock, /\.gift-pack-status-note\.is-referral-cta\s*\{[\s\S]*?z-index:\s*0;/);
  assert.match(styleBlock, /\.gift-pack-status-note\.is-referral-cta::before\s*\{[\s\S]*?z-index:\s*1;/);
  assert.match(styleBlock, /\.gift-pack-status-note\.is-referral-cta::after\s*\{[\s\S]*?z-index:\s*-1;/);
  assert.match(styleBlock, /\.gift-ref-float-layer\s*\{[\s\S]*?z-index:\s*0;[\s\S]*?pointer-events:\s*none;/);
  assert.match(styleBlock, /\.gift-ref-note-text\s*\{[\s\S]*?z-index:\s*3;/);

  // Continuous staggered negative delays across all 8 coins
  for (let i = 1; i <= 8; i++) {
    assert.match(styleBlock, new RegExp(`\\.gift-ref-coin\\.c${i}\\s*\\{[^}]*--mx:[^}]*--my:[^}]*--del:\\s*-[0-9.]+s;`));
  }

  // Day Mode, offscreen pause & prefers-reduced-motion support present
  assert.match(styleBlock, /html\[data-theme="day"\]\s+\.gift-pack-status-note\.is-referral-cta::before/);
  assert.match(styleBlock, /html\[data-theme="day"\]\s+\.gift-pack-status-note\.is-referral-cta\s+\.gift-ref-border-trace::before/);
  assert.match(styleBlock, /#referralGiftModal\[style\*="none"\]\s+\.gift-ref-border-trace::before,[\s\S]*?animation-play-state:\s*paused;/);
  assert.match(styleBlock, /@media \(prefers-reduced-motion: reduce\)[\s\S]*?\.gift-pack-status-note\.is-referral-cta \.gift-ref-border-trace\s*\{\s*display:\s*none;/);

  // Execute buildGiftReferralNoteMarkup to confirm exact text, escaping, border trace, and decorative coin markup
  const fnStart = html.indexOf('function buildGiftReferralNoteMarkup(');
  const fnEnd = html.indexOf('function handleGiftStatusNoteClick(');
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const ctx = {
    escapeHtml: (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  };
  vm.runInNewContext(html.slice(fnStart, fnEnd), ctx);
  const markup = ctx.buildGiftReferralNoteMarkup(exactMsg, exactMsg);

  assert.ok(markup.includes(`class="gift-ref-float-layer" aria-hidden="true"`));
  assert.ok(markup.includes(`class="gift-ref-border-trace" aria-hidden="true"`));
  assert.ok(markup.includes(`class="gift-ref-note-text" data-i18n-key="${exactMsg}">${exactMsg}</span>`));
  assert.equal((markup.match(/class="gift-ref-coin is-usdt /g) || []).length, 4);
  assert.equal((markup.match(/class="gift-ref-coin is-usd /g) || []).length, 4);
  assert.match(styleBlock, /\.gift-pack-status-note\s*\{[\s\S]*?margin-top:\s*10px;[\s\S]*?padding:\s*11px 14px;[\s\S]*?font-size:\s*12\.5px;/);
});


