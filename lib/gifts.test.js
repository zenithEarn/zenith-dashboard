import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DAILY_GIFT_PACK_LIMIT,
  getDhakaDateKey,
  getNextDhakaMidnightMs,
  rollHiddenGiftOutcome,
  getGiftPackStatus,
  verifyAndCreditReferral,
  openUserGiftPack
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

test('user can open up to 5 packs per day, 6th is blocked, remaining packs carry over and reset at Asia/Dhaka midnight', () => {
  const user = makeUser('2001', { balance: 1.00, totalEarned: 1.00, giftPacksAvailable: 10 });

  // 2026-12-12 23:55:00 Asia/Dhaka = 2026-12-12 17:55:00 UTC
  const beforeMidnightUtc = Date.UTC(2026, 11, 12, 17, 55, 0);
  assert.equal(getDhakaDateKey(beforeMidnightUtc), '2026-12-12');

  // Open 5 packs on 2026-12-12
  for (let i = 1; i <= DAILY_GIFT_PACK_LIMIT; i++) {
    const res = openUserGiftPack(user, { now: beforeMidnightUtc + i * 1000, rngFn: () => 50 });
    assert.equal(res.ok, true);
    assert.equal(res.giftPacks.openedToday, i);
    assert.equal(res.giftPacks.remainingToday, DAILY_GIFT_PACK_LIMIT - i);
    assert.equal(res.giftPacks.availablePacks, 10 - i);
  }

  // 6th opening on same Dhaka date is blocked while 5 unopened packs remain saved
  const sixth = openUserGiftPack(user, { now: beforeMidnightUtc + 60000, rngFn: () => 5 });
  assert.equal(sixth.ok, false);
  assert.equal(sixth.statusCode, 429);
  assert.equal(sixth.error, 'DAILY_LIMIT_REACHED');
  assert.equal(sixth.message, 'Daily limit reached. Come back tomorrow!');
  assert.equal(user.giftPacksAvailable, 5);

  // Advance just past midnight Asia/Dhaka: 2026-12-13 00:00:05 Dhaka = 2026-12-12 18:00:05 UTC
  const nextMidnightMs = getNextDhakaMidnightMs(beforeMidnightUtc);
  const afterMidnightUtc = nextMidnightMs + 5000;
  assert.equal(getDhakaDateKey(afterMidnightUtc), '2026-12-13');

  const statusNextDay = getGiftPackStatus(user, afterMidnightUtc);
  assert.equal(statusNextDay.availablePacks, 5);
  assert.equal(statusNextDay.openedToday, 0);
  assert.equal(statusNextDay.remainingToday, 5);
  assert.equal(statusNextDay.canOpen, true);

  // Open 6th total pack (1st of new day) -> succeeds!
  const nextDayOpen = openUserGiftPack(user, { now: afterMidnightUtc, rngFn: () => 35 });
  assert.equal(nextDayOpen.ok, true);
  assert.equal(nextDayOpen.reward, 0.02);
  assert.equal(nextDayOpen.newBalance, 1.02);
  assert.equal(nextDayOpen.giftPacks.availablePacks, 4);
  assert.equal(nextDayOpen.giftPacks.openedToday, 1);
});

test('all three hidden probability buckets map accurately and credit balance / transaction history correctly', () => {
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

  // 1) Better Luck Next Time gives zero reward and still logs opening & consumes 1 pack
  const rLuck = openUserGiftPack(user, { now, rngFn: () => 80 });
  assert.equal(rLuck.ok, true);
  assert.equal(rLuck.outcome, 'better_luck');
  assert.equal(rLuck.reward, 0);
  assert.equal(user.balance, 0.50);
  assert.equal(user.totalEarned, 0.50);
  assert.equal(user.giftPacksAvailable, 2);

  // 2) $0.01 win credits $0.01 once
  const r01 = openUserGiftPack(user, { now: now + 1000, rngFn: () => 12 });
  assert.equal(r01.ok, true);
  assert.equal(r01.outcome, 'reward');
  assert.equal(r01.reward, 0.01);
  assert.equal(user.balance, 0.51);
  assert.equal(user.totalEarned, 0.51);
  assert.equal(user.giftPacksAvailable, 1);

  // 3) $0.02 win credits $0.02 once
  const r02 = openUserGiftPack(user, { now: now + 2000, rngFn: () => 34 });
  assert.equal(r02.ok, true);
  assert.equal(r02.outcome, 'reward');
  assert.equal(r02.reward, 0.02);
  assert.equal(user.balance, 0.53);
  assert.equal(user.totalEarned, 0.53);
  assert.equal(user.giftPacksAvailable, 0);

  // Transaction history recorded all 3 openings
  assert.equal(user.rewardHistory.length, 3);
  assert.equal(user.rewardHistory[0].type, 'gift_pack');
  assert.equal(user.rewardHistory[0].amount, 0);
  assert.equal(user.rewardHistory[1].amount, 0.01);
  assert.equal(user.rewardHistory[2].amount, 0.02);

  // Status never exposes odds, probabilities, or chance metadata
  const statusObj = getGiftPackStatus(user, now + 3000);
  const statusKeys = Object.keys(statusObj);
  assert.equal(statusKeys.some(k => /prob|odds|chance|weight|rate|table/i.test(k)), false);
  const statusJson = JSON.stringify(statusObj);
  assert.equal(/probab|odds|dropRate|winRate|30%|60%/i.test(statusJson), false);
});
