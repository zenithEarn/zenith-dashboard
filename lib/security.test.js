import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ANTI_FRAUD_CONFIG,
  isValidInitDataTimestamp,
  extractTrustedClientIp,
  normalizeClientDeviceId,
  computeHmacHexNode,
  createEmptySecurityStore,
  checkAndRecordIpRateLimit,
  linkAccountToSecurityBuckets,
  incrementFailedCaptchaCounters,
  verifyTurnstileServerSide,
  assessReferralRisk,
  collectTrustedRiskSignals,
  deriveRecentRewardClaimTimestamps,
  recordRewardClaimTimestamp,
  buildAdminAntiFraudSummary
} from './security.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  getReferralVerificationStatusPayload,
  isReferralVerified,
  evaluateTelegramChatMemberResponse,
  authorizeReferralCaller,
  creditReferralCommissionsForTransaction,
  resolveHeldCommission,
  buildReferralTreeForUser
} from './referrals.js';
import {
  recordPendingReferralAttribution,
  verifyMandatoryReferralMembership,
  adminResolveFlaggedReferral
} from './gifts.js';

function makeUser(id, overrides = {}) {
  return {
    userId: String(id),
    username: `user_${id}`,
    firstName: `User ${id}`,
    status: 'active',
    balance: 1.50,
    lockedBalance: 0,
    totalEarned: 1.50,
    referralEarnings: 0,
    totalReferrals: 0,
    createdAt: 1790000000000 + Number(id),
    referralData: { referredBy: null, referrals: [] },
    tasks: {
      task_channel: { verified: false, claimed: false },
      task_group: { verified: false, claimed: false }
    },
    security: {},
    deposits: [],
    withdrawals: [],
    claimedTasks: [],
    rewardHistory: [],
    giftPacksAvailable: 0,
    ...overrides
  };
}

test('1 & 2: Valid Turnstile + BOTH existing Telegram tasks auto-verifies referral once; 1/2 tasks stays pending', async () => {
  const now = 1790000000000;
  const store = createEmptySecurityStore();
  const referrer = makeUser('5001');
  const referred = makeUser('5002');
  const ipHash = computeHmacHexNode('198.51.100.10', store.salt);
  const deviceHash = computeHmacHexNode('zd_device_alpha_001', store.salt);

  const rec = recordPendingReferralAttribution(referrer, referred, { now });
  assert.equal(rec.ok, true);
  assert.equal(isReferralVerified('5001', referred), false);

  linkAccountToSecurityBuckets(store, { userId: '5002', ipHash, deviceHash, nowMs: now });

  // Simulated valid Cloudflare Turnstile siteverify response
  const turnstileRes = await verifyTurnstileServerSide({
    token: 'valid-turnstile-token-alpha-123456',
    secretKey: '0x4AAAAAAATestSecretOnlyForUnitTest',
    remoteIp: '198.51.100.10',
    userId: '5002',
    replayStore: store.usedTokens,
    nowMs: now,
    fetchFn: async () => ({
      ok: true,
      json: async () => ({ success: true, hostname: 'zenivora.example', action: 'referral_verify', challenge_ts: '2026-12-15T10:00:00Z' })
    })
  });
  assert.equal(turnstileRes.ok, true);
  referred.security.captchaVerified = true;

  // Step A: Only Channel verified -> stays pending
  referred.tasks.task_channel.verified = true;
  const partialOutcome = verifyMandatoryReferralMembership(referrer, referred, {
    channel: { ok: true, configured: true, verified: true, joined: true, status: 'joined', telegramStatus: 'member' },
    group: { ok: true, configured: true, verified: false, joined: false, status: 'not_joined', telegramStatus: 'left' }
  }, { now });
  assert.equal(partialOutcome.verified, false);
  assert.equal(referrer.giftPacksAvailable, 0);

  // Step B: Group also verified + Risk check LOW -> auto-verifies & credits 1 pack idempotently
  referred.tasks.task_group.verified = true;
  const risk = assessReferralRisk({
    store,
    userState: referred,
    ipHash,
    deviceHash,
    botConfigured: true,
    tgVerified: true,
    turnstileConfigured: true,
    captchaVerified: true,
    nowMs: now
  });
  assert.equal(risk.riskLevel, 'LOW');
  assert.equal(risk.blockedByRisk, false);

  const finalOutcome = verifyMandatoryReferralMembership(referrer, referred, {
    channel: { ok: true, configured: true, verified: true, joined: true, status: 'joined', telegramStatus: 'member' },
    group: { ok: true, configured: true, verified: true, joined: true, status: 'joined', telegramStatus: 'member' }
  }, { now: now + 100 });
  assert.equal(finalOutcome.verified, true);
  assert.equal(finalOutcome.packsAwarded, 1);
  assert.equal(referrer.giftPacksAvailable, 1);
  assert.equal(isReferralVerified('5001', referred), true);

  // Repeat call must NOT duplicate pack or referral credit
  const repeatOutcome = verifyMandatoryReferralMembership(referrer, referred, {
    channel: { ok: true, configured: true, verified: true, joined: true, status: 'joined', telegramStatus: 'member' },
    group: { ok: true, configured: true, verified: true, joined: true, status: 'joined', telegramStatus: 'member' }
  }, { now: now + 200 });
  assert.equal(repeatOutcome.verified, true);
  assert.equal(repeatOutcome.packsAwarded, 0);
  assert.equal(referrer.giftPacksAvailable, 1);
});

test('3 & 4: Failed Turnstile, missing secret config, and expired/reused Turnstile tokens are rejected', async () => {
  const now = 1790000000000;
  const store = createEmptySecurityStore();

  // Missing server secret returns 503 CAPTCHA_NOT_CONFIGURED (never bypasses)
  const noSecret = await verifyTurnstileServerSide({
    token: 'valid-token-xyz-123456',
    secretKey: '',
    replayStore: store.usedTokens,
    nowMs: now
  });
  assert.equal(noSecret.ok, false);
  assert.equal(noSecret.statusCode, 503);
  assert.equal(noSecret.error, 'CAPTCHA_NOT_CONFIGURED');

  // Expired/timeout-or-duplicate response from Cloudflare
  const expired = await verifyTurnstileServerSide({
    token: 'expired-token-xyz-123456',
    secretKey: '0x4AAAAAAATestSecretOnlyForUnitTest',
    replayStore: store.usedTokens,
    nowMs: now,
    fetchFn: async () => ({
      ok: true,
      json: async () => ({ success: false, 'error-codes': ['timeout-or-duplicate'] })
    })
  });
  assert.equal(expired.ok, false);
  assert.equal(expired.error, 'CAPTCHA_EXPIRED');

  // First use succeeds
  const okFirst = await verifyTurnstileServerSide({
    token: 'one-time-token-987654321',
    secretKey: '0x4AAAAAAATestSecretOnlyForUnitTest',
    userId: '5003',
    replayStore: store.usedTokens,
    nowMs: now,
    fetchFn: async () => ({ ok: true, json: async () => ({ success: true }) })
  });
  assert.equal(okFirst.ok, true);

  // Replay with same token MUST fail locally before even hitting Cloudflare
  let fetchCalled = false;
  const replay = await verifyTurnstileServerSide({
    token: 'one-time-token-987654321',
    secretKey: '0x4AAAAAAATestSecretOnlyForUnitTest',
    userId: '5003',
    replayStore: store.usedTokens,
    nowMs: now + 5000,
    fetchFn: async () => {
      fetchCalled = true;
      return { ok: true, json: async () => ({ success: true }) };
    }
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.statusCode, 409);
  assert.equal(replay.error, 'CAPTCHA_TOKEN_REUSED');
  assert.equal(fetchCalled, false);
});

test('5: Telegram initData timestamp validation rejects stale, missing, zero, and future-skewed timestamps', () => {
  const nowSec = 1790000000;
  assert.equal(isValidInitDataTimestamp('', nowSec).ok, false);
  assert.equal(isValidInitDataTimestamp('0', nowSec).ok, false);
  assert.equal(isValidInitDataTimestamp(String(nowSec - 90000), nowSec).reason, 'EXPIRED_INIT_DATA');
  assert.equal(isValidInitDataTimestamp(String(nowSec + 600), nowSec).reason, 'FUTURE_INIT_DATA_TIMESTAMP');
  assert.equal(isValidInitDataTimestamp(String(nowSec - 120), nowSec).ok, true);
  assert.equal(isValidInitDataTimestamp(String(nowSec + 60), nowSec).ok, true);
});

test('6 & 7: Duplicate device triggers MEDIUM/HIGH risk, while genuine shared-IP users are NOT unfairly blocked', () => {
  const now = 1790000000000;
  const store = createEmptySecurityStore();
  const sharedIpHash = computeHmacHexNode('203.0.113.45', store.salt);
  const reusedDevHash = computeHmacHexNode('zd_reused_device_999', store.salt);

  // Device shared across 2 accounts => MEDIUM (requires interactive CAPTCHA)
  linkAccountToSecurityBuckets(store, { userId: '6001', ipHash: computeHmacHexNode('198.51.100.1', store.salt), deviceHash: reusedDevHash, nowMs: now });
  linkAccountToSecurityBuckets(store, { userId: '6002', ipHash: computeHmacHexNode('198.51.100.2', store.salt), deviceHash: reusedDevHash, nowMs: now + 1000 });
  const medUser = makeUser('6002', { security: { captchaVerified: true } });
  const medRisk = assessReferralRisk({
    store,
    userState: medUser,
    ipHash: computeHmacHexNode('198.51.100.2', store.salt),
    deviceHash: reusedDevHash,
    botConfigured: true,
    tgVerified: true,
    turnstileConfigured: true,
    captchaVerified: true,
    nowMs: now + 1000
  });
  assert.equal(medRisk.riskLevel, 'MEDIUM');
  assert.equal(medRisk.requiresAdditionalCaptcha, true);
  assert.equal(medRisk.blockedByRisk, false);

  // Same device across 4 accounts => HIGH (blocked for admin review)
  linkAccountToSecurityBuckets(store, { userId: '6003', ipHash: null, deviceHash: reusedDevHash, nowMs: now + 2000 });
  linkAccountToSecurityBuckets(store, { userId: '6004', ipHash: null, deviceHash: reusedDevHash, nowMs: now + 3000 });
  const highRisk = assessReferralRisk({
    store,
    userState: makeUser('6004'),
    ipHash: null,
    deviceHash: reusedDevHash,
    botConfigured: true,
    tgVerified: true,
    turnstileConfigured: true,
    captchaVerified: true,
    nowMs: now + 3000
  });
  assert.equal(highRisk.riskLevel, 'HIGH');
  assert.equal(highRisk.blockedByRisk, true);

  // Genuine shared Wi-Fi IP across 3 separate devices who passed fresh interactive Turnstile => NOT blocked!
  const genuineStore = createEmptySecurityStore();
  linkAccountToSecurityBuckets(genuineStore, { userId: '7001', ipHash: sharedIpHash, deviceHash: computeHmacHexNode('zd_family_phone_1', genuineStore.salt), nowMs: now });
  linkAccountToSecurityBuckets(genuineStore, { userId: '7002', ipHash: sharedIpHash, deviceHash: computeHmacHexNode('zd_family_phone_2', genuineStore.salt), nowMs: now + 5000 });
  linkAccountToSecurityBuckets(genuineStore, { userId: '7003', ipHash: sharedIpHash, deviceHash: computeHmacHexNode('zd_family_phone_3', genuineStore.salt), nowMs: now + 10000 });
  const sharedIpUser = makeUser('7003');
  const sharedIpFirst = assessReferralRisk({
    store: genuineStore,
    userState: sharedIpUser,
    ipHash: sharedIpHash,
    deviceHash: computeHmacHexNode('zd_family_phone_3', genuineStore.salt),
    botConfigured: true,
    tgVerified: true,
    turnstileConfigured: true,
    captchaVerified: true,
    freshInteractiveChallenge: false,
    nowMs: now + 10000
  });
  assert.equal(sharedIpFirst.riskLevel, 'MEDIUM');
  assert.equal(sharedIpFirst.blockedByRisk, false);

  // After completing interactive Turnstile, genuine shared-IP user drops to LOW and can verify!
  const sharedIpSolved = assessReferralRisk({
    store: genuineStore,
    userState: sharedIpUser,
    ipHash: sharedIpHash,
    deviceHash: computeHmacHexNode('zd_family_phone_3', genuineStore.salt),
    botConfigured: true,
    tgVerified: true,
    turnstileConfigured: true,
    captchaVerified: true,
    freshInteractiveChallenge: true,
    nowMs: now + 12000
  });
  assert.equal(sharedIpSolved.riskLevel, 'LOW');
  assert.equal(sharedIpSolved.blockedByRisk, false);
});

test('8 & 9: High-velocity IP rate limiting works cleanly, and Admin reject NEVER deducts balances or past rewards', () => {
  const now = 1790000000000;
  const store = createEmptySecurityStore();
  const ipHash = computeHmacHexNode('192.0.2.77', store.salt);

  for (let i = 0; i < DEFAULT_ANTI_FRAUD_CONFIG.ipRateLimitMaxActions; i++) {
    const r = checkAndRecordIpRateLimit(store, ipHash, now + i * 100);
    assert.equal(r.allowed, true);
  }
  const blockedRate = checkAndRecordIpRateLimit(store, ipHash, now + 5000);
  assert.equal(blockedRate.allowed, false);
  assert.ok(blockedRate.retryAfterSec >= 1);

  // Admin rejects suspicious referral; referrer's existing balance & past referralEarnings stay intact
  const referrer = makeUser('8001', { balance: 12.50, totalEarned: 25.00, referralEarnings: 4.50, giftPacksAvailable: 2 });
  const referred = makeUser('8002', {
    balance: 3.25,
    totalEarned: 3.25,
    referralData: {
      referredBy: '8001',
      status: 'flagged_high_risk',
      verified: false,
      mandatoryTasks: {
        channel: { joined: true, status: 'joined' },
        group: { joined: true, status: 'joined' }
      }
    },
    security: { riskLevel: 'HIGH', blockedByRisk: true, riskScore: 85 }
  });

  const rejectOutcome = adminResolveFlaggedReferral(referrer, referred, 'rejected', { now, adminId: 'admin_1', reason: 'Multi-account farm' });
  assert.equal(rejectOutcome.ok, true);
  assert.equal(rejectOutcome.decision, 'rejected');
  assert.equal(referred.referralData.status, 'rejected_risk');
  assert.equal(referred.referralData.verified, false);
  assert.equal(referrer.balance, 12.50);
  assert.equal(referrer.referralEarnings, 4.50);
  assert.equal(referrer.giftPacksAvailable, 2);
  assert.equal(referred.balance, 3.25);

  // Admin approve overrides risk flag and awards 1 pack when both tasks were verified
  const referrer2 = makeUser('8010', { giftPacksAvailable: 0 });
  const referred2 = makeUser('8011', {
    referralData: {
      referredBy: '8010',
      status: 'flagged_high_risk',
      verified: false,
      mandatoryTasks: {
        channel: { joined: true, status: 'joined', telegramStatus: 'member' },
        group: { joined: true, status: 'joined', telegramStatus: 'member' }
      }
    },
    security: { riskLevel: 'HIGH', blockedByRisk: true, riskScore: 75 }
  });
  const approveOutcome = adminResolveFlaggedReferral(referrer2, referred2, 'approved', { now, adminId: 'admin_1' });
  assert.equal(approveOutcome.ok, true);
  assert.equal(approveOutcome.verified, true);
  assert.equal(approveOutcome.packsAwarded, 1);
  assert.equal(referrer2.giftPacksAvailable, 1);
  assert.equal(referred2.referralData.riskOverriddenByAdmin, true);
  assert.equal(isReferralVerified('8010', referred2), true);
});

test('10 & 11: Privacy protection (no raw IPs or raw device IDs in Admin summary) and trusted IP header extraction', () => {
  const now = 1790000000000;
  const store = createEmptySecurityStore();
  const secretRawIp = '198.51.100.244';
  const secretRawDevice = 'zd_raw_secret_device_token_123456';
  const ipHash = computeHmacHexNode(secretRawIp, store.salt);
  const deviceHash = computeHmacHexNode(secretRawDevice, store.salt);

  // Spoofed X-Forwarded-For ignored when not behind Cloudflare
  const spoofAttempt = extractTrustedClientIp({
    'x-forwarded-for': '203.0.113.1',
    'cf-connecting-ip': secretRawIp
  }, '127.0.0.1', { isCloudflareWorker: false });
  assert.equal(spoofAttempt, '127.0.0.1');

  // Trusted CF-Connecting-IP accepted when cf-ray or Worker runtime present
  const trustedCfIp = extractTrustedClientIp({
    'cf-ray': '8abc123def456-LAX',
    'cf-connecting-ip': secretRawIp
  }, '127.0.0.1', { isCloudflareWorker: false });
  assert.equal(trustedCfIp, secretRawIp);

  assert.equal(normalizeClientDeviceId('short'), null);
  assert.equal(normalizeClientDeviceId('invalid space token 12345'), null);
  assert.equal(normalizeClientDeviceId(secretRawDevice), secretRawDevice);

  const flaggedUser = makeUser('9001', {
    referralData: { referredBy: '9000', status: 'flagged_high_risk', verified: false },
    security: {
      ipHash,
      deviceHash,
      riskLevel: 'HIGH',
      riskScore: 82,
      blockedByRisk: true,
      captchaVerified: false,
      failedCaptchaAttempts: 3,
      riskReasons: ['Duplicate device activity detected.'],
      riskUpdatedAt: now
    }
  });
  incrementFailedCaptchaCounters(store, { userState: flaggedUser, ipHash, deviceHash, nowMs: now });
  linkAccountToSecurityBuckets(store, { userId: '9001', ipHash, deviceHash, nowMs: now });
  linkAccountToSecurityBuckets(store, { userId: '9002', ipHash, deviceHash, nowMs: now + 100 });

  const summary = buildAdminAntiFraudSummary([makeUser('9000'), flaggedUser], store, now);
  const serialized = JSON.stringify(summary);
  assert.equal(serialized.includes(secretRawIp), false);
  assert.equal(serialized.includes(secretRawDevice), false);
  assert.equal(serialized.includes(ipHash), false);
  assert.equal(serialized.includes(deviceHash), false);
  assert.equal(summary.stats.highRiskAccounts, 1);
  assert.equal(summary.stats.duplicateDeviceDetections, 1);
  assert.equal(summary.flaggedReferrals.length, 1);
  assert.ok(summary.flaggedReferrals[0].devicePreview.startsWith('dev_'));
  assert.ok(summary.flaggedReferrals[0].ipPreview.startsWith('ip_'));

  // Status payload includes Turnstile & risk metadata cleanly
  const statusPayload = getReferralVerificationStatusPayload(flaggedUser, [], { botConfigured: true, turnstileEnabled: true });
  assert.equal(statusPayload.turnstileEnabled, true);
  assert.equal(statusPayload.blockedByRisk, true);
  assert.equal(statusPayload.riskLevel, 'HIGH');
  assert.equal(statusPayload.verified, false);
  assert.equal(statusPayload.statusLabel, 'On Hold');
});

test('Telegram bot accounts are strictly rejected in membership evaluation and referral authorization', () => {
  const botMemberRes = evaluateTelegramChatMemberResponse({
    ok: true,
    result: {
      status: 'member',
      user: { id: 777001, is_bot: true, username: 'fake_helper_bot' }
    }
  });
  assert.equal(botMemberRes.ok, false);
  assert.equal(botMemberRes.joined, false);
  assert.equal(botMemberRes.isBot, true);
  assert.equal(botMemberRes.error, 'BOT_ACCOUNT_REJECTED');

  const humanMemberRes = evaluateTelegramChatMemberResponse({
    ok: true,
    result: {
      status: 'member',
      user: { id: 777002, is_bot: false, username: 'real_user' }
    }
  });
  assert.equal(humanMemberRes.ok, true);
  assert.equal(humanMemberRes.joined, true);
  assert.equal(humanMemberRes.isBot, false);

  const authBot = authorizeReferralCaller({
    botConfigured: true,
    tgCheck: { ok: false, reason: 'BOT_ACCOUNT_REJECTED' }
  });
  assert.equal(authBot.ok, false);
  assert.equal(authBot.statusCode, 403);
  assert.equal(authBot.error, 'BOT_ACCOUNT_REJECTED');
});

test('duplicate referral registration and owner-change attempts are permanently blocked and counted', () => {
  const now = 1_760_000_000_000;
  const referrerA = makeUser('2001');
  const referrerB = makeUser('2002');
  const child = makeUser('2003');

  const first = recordPendingReferralAttribution(referrerA, child, { now });
  assert.equal(first.ok, true);
  assert.equal(first.pending, true);
  assert.equal(child.referralData.referredBy, '2001');

  const repeatSame = recordPendingReferralAttribution(referrerA, child, { now: now + 1000 });
  assert.equal(repeatSame.ok, true);
  assert.equal(repeatSame.duplicateAttempt, true);
  assert.equal(child.referralData.duplicateReferralAttempts, 1);

  const changeOwner = recordPendingReferralAttribution(referrerB, child, { now: now + 2000 });
  assert.equal(changeOwner.ok, false);
  assert.equal(changeOwner.error, 'ALREADY_REFERRED');
  assert.equal(changeOwner.duplicateAttempt, true);
  assert.equal(child.referralData.referredBy, '2001');
  assert.equal(child.referralData.duplicateReferralAttempts, 2);

  const thirdDup = recordPendingReferralAttribution(referrerB, child, { now: now + 3000 });
  assert.equal(thirdDup.ok, false);
  assert.equal(child.referralData.duplicateReferralAttempts, 3);

  const riskAfterDup = assessReferralRisk({
    userState: child,
    botConfigured: true,
    tgVerified: true,
    turnstileConfigured: true,
    captchaVerified: true,
    duplicateReferralAttempt: true,
    nowMs: now + 3500
  });
  assert.equal(riskAfterDup.riskLevel, 'SUSPICIOUS');
  assert.equal(riskAfterDup.decision, 'hold');
  assert.equal(riskAfterDup.holdRewards, true);
  assert.ok(riskAfterDup.signals.includes('repeated_duplicate_referral_attempts'));
});

test('multi-signal risk engine flags bot, conflicting identity, unusual chain, and abnormal reward-claim frequency', () => {
  const now = 1_760_000_000_000;

  const botRisk = assessReferralRisk({
    botAccount: true,
    botConfigured: true,
    tgVerified: true,
    nowMs: now
  });
  assert.equal(botRisk.riskLevel, 'HIGH');
  assert.equal(botRisk.decision, 'block');
  assert.ok(botRisk.signals.includes('bot_account_detected'));

  const conflictRisk = assessReferralRisk({
    identityConflict: true,
    botConfigured: true,
    tgVerified: true,
    turnstileConfigured: true,
    captchaVerified: true,
    nowMs: now
  });
  assert.equal(conflictRisk.riskLevel, 'SUSPICIOUS');
  assert.equal(conflictRisk.decision, 'hold');
  assert.ok(conflictRisk.signals.includes('identity_conflict'));

  const chainRisk = assessReferralRisk({
    unusualChainPattern: true,
    botConfigured: true,
    tgVerified: true,
    turnstileConfigured: true,
    captchaVerified: true,
    nowMs: now
  });
  assert.equal(chainRisk.riskLevel, 'SUSPICIOUS');
  assert.equal(chainRisk.holdRewards, true);
  assert.ok(chainRisk.signals.includes('unusual_referral_chain'));

  const claimBurstUser = makeUser('3009', {
    security: {
      recentRewardClaims: Array.from({ length: 12 }, (_, i) => now - i * 1000)
    }
  });
  const claimBurstRisk = assessReferralRisk({
    userState: claimBurstUser,
    botConfigured: true,
    tgVerified: true,
    turnstileConfigured: true,
    captchaVerified: true,
    nowMs: now
  });
  assert.equal(claimBurstRisk.riskLevel, 'SUSPICIOUS');
  assert.equal(claimBurstRisk.holdRewards, true);
  assert.ok(claimBurstRisk.signals.includes('abnormal_reward_claim_frequency_high'));
});

test('instant Telegram verification awards exact ONE Gift Pack immediately with no delay and zero duplicates', () => {
  const now = 1_760_000_000_000;
  const referrer = makeUser('4001', { giftPacksAvailable: 0 });
  const referred = makeUser('4002');
  recordPendingReferralAttribution(referrer, referred, { now });

  // Missing one group -> stays pending, 0 packs awarded
  const partial = verifyMandatoryReferralMembership(referrer, referred, {
    channel: { ok: true, joined: true, telegramStatus: 'member' },
    group: { ok: true, joined: false, telegramStatus: 'left' }
  }, { now: now + 100 });
  assert.equal(partial.ok, false);
  assert.equal(partial.verified, false);
  assert.equal(partial.packsAwarded, 0);
  assert.equal(referrer.giftPacksAvailable, 0);
  assert.equal(referred.referralData.referredBy, '4001');

  // Both chats joined -> IMMEDIATELY verified and exactly 1 Gift Pack granted (no 24h wait!)
  const instant = verifyMandatoryReferralMembership(referrer, referred, {
    channel: { ok: true, joined: true, telegramStatus: 'member' },
    group: { ok: true, joined: true, telegramStatus: 'member' }
  }, { now: now + 200 });
  assert.equal(instant.ok, true);
  assert.equal(instant.verified, true);
  assert.equal(instant.newlyVerified, true);
  assert.equal(instant.packsAwarded, 1);
  assert.equal(referrer.giftPacksAvailable, 1);

  // Repeated verification call -> idempotent, zero duplicate Gift Packs
  const repeat = verifyMandatoryReferralMembership(referrer, referred, {
    channel: { ok: true, joined: true, telegramStatus: 'member' },
    group: { ok: true, joined: true, telegramStatus: 'member' }
  }, { now: now + 300 });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.alreadyVerified, true);
  assert.equal(repeat.packsAwarded, 0);
  assert.equal(referrer.giftPacksAvailable, 1);
});

test('referral commissions keep exact L1-L5 rates, block free/below-min/duplicate, hold suspicious, and release/reject idempotently', () => {
  const now = 1_760_000_000_000;
  const makeVerifiedChild = (id, parentId, extra = {}) => makeUser(id, {
    deposits: [{ id: `DEP-${id}`, amount: 10, status: 'Locked (120h)', credited: true, createdAt: now }],
    referralData: {
      referredBy: String(parentId),
      referredAt: now - 10_000,
      verified: true,
      verifiedAt: now - 9_000,
      status: 'verified',
      commissionEligible: true,
      mandatoryTasks: {
        channel: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' },
        group: { joined: true, verified: true, status: 'verified', telegramStatus: 'member' }
      },
      referrals: []
    },
    ...extra
  });

  const u0 = makeUser('5000', { balance: 0, totalEarned: 0, referralEarnings: 0 });
  const u1 = makeVerifiedChild('5001', '5000', { balance: 0, totalEarned: 0, referralEarnings: 0 });
  const u2 = makeVerifiedChild('5002', '5001', { balance: 0, totalEarned: 0, referralEarnings: 0 });
  const u3 = makeVerifiedChild('5003', '5002', { balance: 0, totalEarned: 0, referralEarnings: 0 });
  const u4 = makeVerifiedChild('5004', '5003', { balance: 0, totalEarned: 0, referralEarnings: 0 });
  const u5 = makeVerifiedChild('5005', '5004', { balance: 0, totalEarned: 0, referralEarnings: 0 });
  u0.referralData.referrals = [{ userId: '5001', verified: true, status: 'verified', verifiedAt: now }];
  u1.referralData.referrals = [{ userId: '5002', verified: true, status: 'verified', verifiedAt: now }];
  u2.referralData.referrals = [{ userId: '5003', verified: true, status: 'verified', verifiedAt: now }];
  u3.referralData.referrals = [{ userId: '5004', verified: true, status: 'verified', verifiedAt: now }];
  u4.referralData.referrals = [{ userId: '5005', verified: true, status: 'verified', verifiedAt: now }];

  const map = new Map([[u0.userId, u0], [u1.userId, u1], [u2.userId, u2], [u3.userId, u3], [u4.userId, u4], [u5.userId, u5]]);
  const ratesCfg = { referralRates: { level1: 10, level2: 3, level3: 2, level4: 1, level5: 1 } };

  // Free source & <$3 deposit blocked
  assert.equal(creditReferralCommissionsForTransaction('5005', 10, 'GIFT-1', map, ratesCfg, { sourceType: 'gift', now }).totalCredited, 0);
  assert.equal(creditReferralCommissionsForTransaction('5005', 2.99, 'DEP-SMALL', map, ratesCfg, { sourceType: 'deposit', now }).totalCredited, 0);

  // Normal $100 qualifying deposit -> exact 10/3/2/1/1%
  const paid = creditReferralCommissionsForTransaction('5005', 100, 'DEP-100', map, ratesCfg, { sourceType: 'deposit', now });
  assert.equal(paid.ok, true);
  assert.equal(u4.balance, 10);
  assert.equal(u3.balance, 3);
  assert.equal(u2.balance, 2);
  assert.equal(u1.balance, 1);
  assert.equal(u0.balance, 1);

  // Duplicate transaction blocked
  const dup = creditReferralCommissionsForTransaction('5005', 100, 'DEP-100', map, ratesCfg, { sourceType: 'deposit', now });
  assert.equal(dup.totalCredited, 0);
  assert.ok(dup.credits.every(c => c.duplicated));

  // External durable KV idempotency set blocks stale replay
  const externalSet = new Set(['REFCOM:DEP-200:L1:5004']);
  const staleReplay = creditReferralCommissionsForTransaction('5005', 100, 'DEP-200', map, ratesCfg, { sourceType: 'deposit', processedCommissionIds: externalSet, now });
  assert.equal(staleReplay.credits.find(c => c.level === 1).duplicated, true);
  assert.equal(u4.balance, 10);

  // Suspicious account -> commission HELD, NOT credited to withdrawable balance
  u5.security = { riskLevel: 'SUSPICIOUS', commissionHold: true };
  const held = creditReferralCommissionsForTransaction('5005', 50, 'DEP-HOLD-1', map, ratesCfg, { sourceType: 'deposit', now });
  assert.equal(held.totalCredited, 0);
  assert.equal(held.totalHeld, 8.5);
  assert.equal(u4.balance, 10);
  assert.equal(u4.heldCommissions.length, 1);
  assert.equal(u4.heldCommissions[0].status, 'on_hold');

  // Admin releases L1 held commission once, second call is idempotent
  const rel1 = resolveHeldCommission(u4, u4.heldCommissions[0].id, 'release', { adminId: 'admin_1', reason: 'Verified deposit', now: now + 500 });
  assert.equal(rel1.ok, true);
  assert.equal(rel1.decision, 'released');
  assert.equal(rel1.amount, 5);
  assert.equal(u4.balance, 15);
  const rel2 = resolveHeldCommission(u4, u4.heldCommissions[0].id, 'release', { adminId: 'admin_1', now: now + 600 });
  assert.equal(rel2.alreadyResolved, true);
  assert.equal(u4.balance, 15);

  // Admin rejects L2 held commission -> balances untouched
  const u3BeforeReject = u3.balance;
  const rej1 = resolveHeldCommission(u3, u3.heldCommissions[0].id, 'reject', { adminId: 'admin_2', reason: 'Confirmed abuse', now: now + 700 });
  assert.equal(rej1.ok, true);
  assert.equal(rej1.decision, 'rejected');
  assert.equal(u3.balance, u3BeforeReject);
  assert.equal(u3.heldCommissions[0].status, 'rejected');

  // Admin summary includes enriched fields & held commissions
  const tree = buildReferralTreeForUser('5000', Array.from(map.values()));
  assert.equal(tree.verifiedDirectReferrals, 1);
  const adminSummary = buildAdminAntiFraudSummary(Array.from(map.values()), createEmptySecurityStore(), now + 800);
  assert.ok(Array.isArray(adminSummary.heldCommissions));
  assert.ok(adminSummary.heldCommissions.length >= 2);
  assert.ok(adminSummary.stats.heldCommissionsCount >= 3);
});

test('admin decision preserves full review history and On Hold / Rejected labels display cleanly', () => {
  const now = 1_760_000_000_000;
  const referrer = makeUser('6001');
  const referred = makeUser('6002', {
    referralData: {
      referredBy: '6001',
      referredAt: now,
      verified: false,
      status: 'flagged_high_risk',
      blockedByRisk: true,
      duplicateReferralAttempts: 2,
      mandatoryTasks: {
        channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' },
        group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member' }
      }
    },
    security: { riskLevel: 'SUSPICIOUS', riskScore: 60, blockedByRisk: true }
  });

  const holdLabel = getReferralVerificationStatusPayload(referred, [], { botConfigured: true });
  assert.equal(holdLabel.statusLabel, 'On Hold');

  const rej = adminResolveFlaggedReferral(referrer, referred, 'reject', { adminId: 'mod_a', reason: 'Suspicious burst', now: now + 100 });
  assert.equal(rej.decision, 'rejected');
  assert.equal(getReferralVerificationStatusPayload(referred, [], { botConfigured: true }).statusLabel, 'Rejected');

  const app = adminResolveFlaggedReferral(referrer, referred, 'approve', { adminId: 'mod_b', reason: 'Verified genuine user', now: now + 200 });
  assert.equal(app.decision, 'approved');
  assert.equal(app.verified, true);
  assert.equal(referred.security.adminReviewHistory.length, 2);
  assert.equal(referred.security.adminReviewHistory[0].adminId, 'mod_a');
  assert.equal(referred.security.adminReviewHistory[1].adminId, 'mod_b');

  const summary = buildAdminAntiFraudSummary([referrer, referred], createEmptySecurityStore(), now + 300);
  const row = summary.flaggedReferrals.find(r => r.userId === '6002');
  assert.ok(row);
  assert.equal(row.duplicateReferralAttempts, 2);
  assert.equal(row.giftPackRewardStatus, 'awarded');
  assert.equal(row.membershipStatus.channel, 'verified');
  assert.equal(row.membershipStatus.group, 'verified');
  assert.equal(row.adminReviewHistory.length, 2);
});

test('worker.js and server.js enforce bot checks, KV idempotency keys, and commission decision routes without 24h referral delay', () => {
  const workerSrc = fs.readFileSync('worker.js', 'utf8');
  const serverSrc = fs.readFileSync('server.js', 'utf8');

  for (const [name, src] of [['worker.js', workerSrc], ['server.js', serverSrc]]) {
    assert.ok(src.includes("reason: 'BOT_ACCOUNT_REJECTED'"), `${name} must reject bot accounts in verifyTelegramInitData`);
    assert.ok(src.includes('/api/admin/anti-fraud/commission-decision'), `${name} must expose admin commission decision route`);
    assert.ok(src.includes('resolveHeldCommission'), `${name} must support resolving held commissions`);
    assert.ok(src.includes('duplicate_referral_attempt'), `${name} must log duplicate referral attempts`);
  }
  assert.ok(workerSrc.includes('zenivora:idemp:ref_gift:'), 'worker.js must write durable KV idempotency key for instant referral Gift Pack');
  assert.ok(workerSrc.includes('zenivora:idemp:ref_comm:'), 'worker.js must write durable KV idempotency key for referral commissions');
});

function createSecurityMemoryKV(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    async get(key, type) {
      const val = store.has(key) ? store.get(key) : null;
      if (val === null || val === undefined) return null;
      if (type === 'json') return JSON.parse(val);
      return val;
    },
    async put(key, value) {
      store.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = [];
      for (const k of store.keys()) {
        if (!prefix || k.startsWith(prefix)) keys.push({ name: k });
      }
      return { keys, list_complete: true, cursor: '' };
    }
  };
}

function buildSignedInitData(userObj, botToken, authDateSec = Math.floor(Date.now() / 1000), extra = {}) {
  const params = new URLSearchParams();
  params.set('auth_date', String(authDateSec));
  params.set('user', JSON.stringify(userObj));
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null) params.set(k, String(v));
  }
  const pairs = [];
  params.forEach((value, key) => pairs.push(`${key}=${value}`));
  pairs.sort();
  const dataCheckString = pairs.join('\n');
  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  params.set('hash', hash);
  return params.toString();
}

async function withMockFetch(handler, fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const TEST_AUDIT_BOT_TOKEN = '123456789:TEST_AUDIT_BOT_TOKEN_ONLY_FOR_TESTS';
const TEST_AUDIT_ADMIN_SECRET = 'test-audit-admin-secret-only-123456789';

test('Worker fetch(): rejects signed Telegram bot initData and unauthenticated referral registration', async () => {
  const kv = createSecurityMemoryKV({
    'zenivora:users:index': JSON.stringify(['9001', '9002']),
    'zenivora:user:9001': JSON.stringify(makeUser('9001')),
    'zenivora:user:9002': JSON.stringify(makeUser('9002'))
  });
  const env = {
    ZENIVORA_KV: kv,
    TELEGRAM_BOT_TOKEN: TEST_AUDIT_BOT_TOKEN,
    ADMIN_SECRET: TEST_AUDIT_ADMIN_SECRET
  };

  // Unauthenticated request -> 401
  const unauthRes = await worker.fetch(new Request('https://zenivora.example/api/referrals/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: '9002', referrerId: '9001' })
  }), env, {});
  assert.equal(unauthRes.status, 401);

  // Signed initData with is_bot: true -> 403 BOT_ACCOUNT_REJECTED
  const botInitData = buildSignedInitData({ id: 9002, is_bot: true, username: 'sneaky_bot', first_name: 'Bot' }, TEST_AUDIT_BOT_TOKEN);
  const botRes = await worker.fetch(new Request('https://zenivora.example/api/referrals/register', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Telegram-Init-Data': botInitData
    },
    body: JSON.stringify({ userId: '9002', referrerId: '9001', isBot: false })
  }), env, {});
  const botBody = await botRes.json();
  assert.equal(botRes.status, 403);
  assert.equal(botBody.error, 'BOT_ACCOUNT_REJECTED');

  const stored9002 = JSON.parse(kv.store.get('zenivora:user:9002'));
  assert.equal(stored9002.referralData.referredBy, null);
});

test('Worker fetch(): instant membership verification scenarios A-G, concurrent lock, ref_gift KV guard, and rejected_risk enforcement', async () => {
  const makeEnv = (kv) => {
    const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
    const env = {
      ZENIVORA_KV: kv,
      REFERRAL_GIFT_DO: doNs,
      TELEGRAM_BOT_TOKEN: TEST_AUDIT_BOT_TOKEN,
      ADMIN_SECRET: TEST_AUDIT_ADMIN_SECRET,
      ADMIN_TELEGRAM_IDS: '999999',
      NODE_ENV: 'production'
    };
    doNs.bindEnv(env);
    return env;
  };

  const makeTasksSeed = () => JSON.stringify([
    { id: 'task_channel', title: 'Channel', url: 'https://t.me/ZenivoraUpdate', chatTarget: '@ZenivoraUpdate', verificationType: 'telegram_channel', reward: 0.05, enabled: true },
    { id: 'task_group', title: 'Group', url: 'https://t.me/ZenivoraCommunity', chatTarget: '@ZenivoraCommunity', verificationType: 'telegram_group', reward: 0.05, enabled: true }
  ]);

  const seedUsers = (referredOverrides = {}, extraKv = {}) => createSecurityMemoryKV({
    'zenivora:tasks': makeTasksSeed(),
    'zenivora:users:index': JSON.stringify(['9101', '9102']),
    'zenivora:user:9101': JSON.stringify(makeUser('9101', { giftPacksAvailable: 0, welcomePackGranted: true, giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_9101', totalAwarded: 0 } })),
    'zenivora:user:9102': JSON.stringify(makeUser('9102', {
      welcomePackGranted: true,
      giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_9102', totalAwarded: 0 },
      referralData: {
        referredBy: '9101',
        referredAt: Date.now() - 5000,
        verified: false,
        status: 'pending',
        mandatoryTasks: {},
        referrals: []
      },
      ...referredOverrides
    })),
    ...extraKv
  });

  const init9102 = buildSignedInitData({ id: 9102, is_bot: false, username: 'real_friend', first_name: 'Friend' }, TEST_AUDIT_BOT_TOKEN);
  const callVerify = (env, ip = '198.51.100.41', dev = 'zd_friend_real_0001') => worker.fetch(new Request('https://zenivora.example/api/referrals/verify-membership', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Telegram-Init-Data': init9102,
      'CF-Connecting-IP': ip,
      'CF-Ray': 'audit-test-ray'
    },
    body: JSON.stringify({ deviceId: dev })
  }), env, {});

  // Scenario D: Missing 1 chat -> stays pending, 0 packs
  {
    const kv = seedUsers();
    await withMockFetch(async (url) => {
      const s = String(url);
      const status = s.includes('ZenivoraUpdate') ? 'member' : 'left';
      return new Response(JSON.stringify({ ok: true, result: { status, user: { id: 9102, is_bot: false } } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }, async () => {
      const res = await callVerify(makeEnv(kv));
      const data = await res.json();
      assert.equal(res.status, 403);
      assert.equal(data.verified, false);
      assert.equal(data.packsAwarded, 0);
      assert.equal(JSON.parse(kv.store.get('zenivora:user:9101')).giftPacksAvailable, 0);
    });
  }

  // Scenario E: Telegram Bot API error -> never grants Verified or Gift Pack
  {
    const kv = seedUsers();
    await withMockFetch(async () => new Response(JSON.stringify({ ok: false, description: 'Bad Gateway' }), { status: 502, headers: { 'Content-Type': 'application/json' } }), async () => {
      const res = await callVerify(makeEnv(kv));
      const data = await res.json();
      assert.equal(res.ok, false);
      assert.equal(data.verified, false);
      assert.equal(JSON.parse(kv.store.get('zenivora:user:9101')).giftPacksAvailable, 0);
    });
  }

  // Scenario A, B, C: Both joined -> immediate 1 pack; concurrent Promise.all -> 1 pack total; repeat -> 0 extra packs
  {
    const kv = seedUsers();
    const env = makeEnv(kv);
    await withMockFetch(async () => {
      await new Promise(r => setTimeout(r, 15));
      return new Response(JSON.stringify({ ok: true, result: { status: 'member', user: { id: 9102, is_bot: false } } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }, async () => {
      const [r1, r2] = await Promise.all([callVerify(env), callVerify(env)]);
      const statuses = [r1.status, r2.status].sort();
      assert.deepEqual(statuses, [200, 429]);
      const okRes = r1.status === 200 ? r1 : r2;
      const okData = await okRes.json();
      assert.equal(okData.verified, true);
      assert.equal(okData.packsAwarded, 1);
      assert.equal(JSON.parse(kv.store.get('zenivora:user:9101')).giftPacksAvailable, 1);
      assert.ok(kv.store.has('zenivora:idemp:ref_gift:9102'));

      // Scenario B: Repeat call after verification -> 0 extra packs
      const r3 = await callVerify(env);
      const d3 = await r3.json();
      assert.equal(r3.status, 200);
      assert.equal(d3.packsAwarded, 0);
      assert.equal(JSON.parse(kv.store.get('zenivora:user:9101')).giftPacksAvailable, 1);
    });
  }

  // Scenario F: Existing ref_gift idempotency marker blocks duplicate pack even if user record was stale
  {
    const kv = seedUsers({}, { 'zenivora:idemp:ref_gift:9102': JSON.stringify({ referrerId: '9101', referredId: '9102', packsAwarded: 1, awardedAt: Date.now() - 1000 }) });
    await withMockFetch(async () => new Response(JSON.stringify({ ok: true, result: { status: 'member', user: { id: 9102, is_bot: false } } }), { status: 200, headers: { 'Content-Type': 'application/json' } }), async () => {
      const res = await callVerify(makeEnv(kv));
      const data = await res.json();
      assert.equal(data.packsAwarded, 0);
      assert.equal(JSON.parse(kv.store.get('zenivora:user:9101')).giftPacksAvailable, 0);
    });
  }

  // Scenario G: Admin-rejected referral cannot bypass rejection by re-calling verify-membership
  {
    const kv = seedUsers({
      referralData: {
        referredBy: '9101',
        referredAt: Date.now() - 5000,
        verified: false,
        status: 'rejected_risk',
        blockedByRisk: true,
        riskOverriddenByAdmin: false,
        mandatoryTasks: {},
        referrals: []
      },
      security: { riskLevel: 'HIGH', blockedByRisk: true }
    });
    await withMockFetch(async () => new Response(JSON.stringify({ ok: true, result: { status: 'member', user: { id: 9102, is_bot: false } } }), { status: 200, headers: { 'Content-Type': 'application/json' } }), async () => {
      const res = await callVerify(makeEnv(kv), '198.51.100.99', 'zd_clean_new_dev_001');
      const data = await res.json();
      assert.equal(res.status, 403);
      assert.equal(data.error, 'ADMIN_REJECTED');
      assert.equal(data.verified, false);
      assert.equal(JSON.parse(kv.store.get('zenivora:user:9101')).giftPacksAvailable, 0);
    });
  }

  // tryAutoVerifyPendingReferralKV via POST /api/tasks/verify writes ref_gift KV marker and awards exactly 1 pack
  {
    const kv = seedUsers({
      tasks: {
        task_channel: { verified: true, claimed: false },
        task_group: { verified: false, claimed: false }
      },
      referralData: {
        referredBy: '9101',
        referredAt: Date.now() - 5000,
        verified: false,
        status: 'pending',
        mandatoryTasks: {
          channel: { status: 'joined', joined: true, verified: false, telegramStatus: 'member' }
        },
        referrals: []
      }
    });
    const env = makeEnv(kv);
    await withMockFetch(async () => new Response(JSON.stringify({ ok: true, result: { status: 'member', user: { id: 9102, is_bot: false } } }), { status: 200, headers: { 'Content-Type': 'application/json' } }), async () => {
      const rTask = await worker.fetch(new Request('https://zenivora.example/api/tasks/verify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Telegram-Init-Data': init9102,
          'CF-Connecting-IP': '198.51.100.55',
          'CF-Ray': 'audit-task-ray'
        },
        body: JSON.stringify({ taskId: 'task_group', deviceId: 'zd_task_auto_dev_001' })
      }), env, {});
      const dTask = await rTask.json();
      assert.equal(rTask.status, 200);
      assert.equal(dTask.referralAutoVerified, true);
      assert.equal(dTask.packsAwarded, 1);
      assert.ok(kv.store.has('zenivora:idemp:ref_gift:9102'));
      assert.equal(JSON.parse(kv.store.get('zenivora:user:9101')).giftPacksAvailable, 1);

      const rRepeat = await callVerify(env, '198.51.100.55', 'zd_task_auto_dev_001');
      const dRepeat = await rRepeat.json();
      assert.equal(dRepeat.packsAwarded, 0);
      assert.equal(JSON.parse(kv.store.get('zenivora:user:9101')).giftPacksAvailable, 1);
    });
  }
});

test('Worker fetch(): admin anti-fraud auth blocks unauthorized callers and commission-decision is strictly idempotent', async () => {
  const commId = 'REFCOM:DEP-COL:123:L1:9201';
  const secretIp = '203.0.113.88';
  const ipHash = computeHmacHexNode(secretIp, 'salt');
  const kv = createSecurityMemoryKV({
    'zenivora:users:index': JSON.stringify(['9201', '9202']),
    'zenivora:user:9201': JSON.stringify(makeUser('9201', {
      balance: 10,
      totalEarned: 10,
      referralEarnings: 0,
      heldCommissions: [{
        id: commId,
        type: 'referral_commission',
        level: 1,
        rate: 10,
        sourceUserId: '9202',
        sourceTxId: 'DEP-COL:123',
        amount: 5,
        status: 'on_hold',
        reason: 'Suspicious account hold',
        createdAt: Date.now() - 1000
      }]
    })),
    'zenivora:user:9202': JSON.stringify(makeUser('9202', {
      referralData: { referredBy: '9201', status: 'flagged_high_risk', verified: false },
      security: { riskLevel: 'SUSPICIOUS', blockedByRisk: true, ipHash }
    }))
  });
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
  const env = {
    ZENIVORA_KV: kv,
    REFERRAL_GIFT_DO: doNs,
    TELEGRAM_BOT_TOKEN: TEST_AUDIT_BOT_TOKEN,
    ADMIN_SECRET: TEST_AUDIT_ADMIN_SECRET,
    ADMIN_TELEGRAM_IDS: '999999'
  };
  doNs.bindEnv(env);

  // Unauthenticated caller blocked
  const unauthGet = await worker.fetch(new Request('https://zenivora.example/api/admin/anti-fraud'), env, {});
  assert.equal(unauthGet.status, 401);

  // Normal Telegram user blocked from viewing & resolving
  const normalInit = buildSignedInitData({ id: 9202, is_bot: false, username: 'normal' }, TEST_AUDIT_BOT_TOKEN);
  const normGet = await worker.fetch(new Request('https://zenivora.example/api/admin/anti-fraud', {
    headers: { 'X-Telegram-Init-Data': normalInit }
  }), env, {});
  assert.ok(normGet.status === 401 || normGet.status === 403);

  const normPost = await worker.fetch(new Request('https://zenivora.example/api/admin/anti-fraud/commission-decision', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': normalInit },
    body: JSON.stringify({ userId: '9201', commissionId: commId, decision: 'release' })
  }), env, {});
  assert.ok(normPost.status === 401 || normPost.status === 403);

  // Authorized admin reads summary with no raw IP leak
  const adminGet = await worker.fetch(new Request('https://zenivora.example/api/admin/anti-fraud', {
    headers: { 'X-Admin-Secret': TEST_AUDIT_ADMIN_SECRET }
  }), env, {});
  const summaryText = await adminGet.text();
  assert.equal(adminGet.status, 200);
  assert.equal(summaryText.includes(secretIp), false);
  const summary = JSON.parse(summaryText);
  assert.equal(summary.heldCommissions.length, 1);

  // First release credits exact amount and writes ref_comm KV record (even with colon in sourceTxId)
  const rel1 = await worker.fetch(new Request('https://zenivora.example/api/admin/anti-fraud/commission-decision', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Secret': TEST_AUDIT_ADMIN_SECRET },
    body: JSON.stringify({ userId: '9201', commissionId: commId, decision: 'release', reason: 'Manual review passed' })
  }), env, {});
  const d1 = await rel1.json();
  assert.equal(rel1.status, 200);
  assert.equal(d1.alreadyResolved, false);
  assert.equal(d1.amount, 5);
  assert.equal(JSON.parse(kv.store.get('zenivora:user:9201')).balance, 15);
  const idempRec1 = JSON.parse(kv.store.get('zenivora:idemp:ref_comm:DEP-COL:123:L1:9201'));
  assert.equal(idempRec1.status, 'released');
  assert.equal(idempRec1.amount, 5);
  const auditCountAfter1 = JSON.parse(kv.store.get('zenivora:audit:logs') || '[]').length;
  assert.equal(auditCountAfter1, 1);

  // Second release is idempotent: balance unchanged, KV amount NOT clobbered to 0, audit log NOT duplicated
  const rel2 = await worker.fetch(new Request('https://zenivora.example/api/admin/anti-fraud/commission-decision', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Admin-Secret': TEST_AUDIT_ADMIN_SECRET },
    body: JSON.stringify({ userId: '9201', commissionId: commId, decision: 'release' })
  }), env, {});
  const d2 = await rel2.json();
  assert.equal(rel2.status, 200);
  assert.equal(d2.alreadyResolved, true);
  assert.equal(JSON.parse(kv.store.get('zenivora:user:9201')).balance, 15);
  const idempRec2 = JSON.parse(kv.store.get('zenivora:idemp:ref_comm:DEP-COL:123:L1:9201'));
  assert.equal(idempRec2.amount, 5);
  const auditCountAfter2 = JSON.parse(kv.store.get('zenivora:audit:logs') || '[]').length;
  assert.equal(auditCountAfter2, auditCountAfter1);
});

test('Worker fetch(): runtime risk signals integrate rewardClaimCount, identityConflict, unusualChainPattern, botAccount, deep-tree fairness, shared-IP, and forged-flag immunity', async () => {
  const now = Date.now();
  const makeTasksSeed = () => JSON.stringify([
    { id: 'task_channel', title: 'Channel', url: 'https://t.me/ZenivoraUpdate', chatTarget: '@ZenivoraUpdate', verificationType: 'telegram_channel', reward: 0.01, enabled: true },
    { id: 'task_group', title: 'Group', url: 'https://t.me/ZenivoraCommunity', chatTarget: '@ZenivoraCommunity', verificationType: 'telegram_group', reward: 0.01, enabled: true }
  ]);
  const makeEnv = (kv) => {
    const doNs = createDurableObjectNamespace(ReferralGiftCoordinator);
    const env = {
      ZENIVORA_KV: kv,
      REFERRAL_GIFT_DO: doNs,
      TELEGRAM_BOT_TOKEN: TEST_AUDIT_BOT_TOKEN,
      ADMIN_SECRET: TEST_AUDIT_ADMIN_SECRET,
      NODE_ENV: 'production'
    };
    doNs.bindEnv(env);
    return env;
  };
  const callVerify = (env, userId, { ip = '198.51.100.10', dev = `zd_dev_${userId}_0001`, interactive = false, forged = {} } = {}) => {
    const init = buildSignedInitData({ id: Number(userId), is_bot: false }, TEST_AUDIT_BOT_TOKEN);
    return worker.fetch(new Request('https://zenivora.example/api/referrals/verify-membership', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Telegram-Init-Data': init,
        'CF-Connecting-IP': ip,
        'CF-Ray': `runtime-ray-${userId}`
      },
      body: JSON.stringify({ deviceId: dev, interactive, ...forged })
    }), env, {});
  };
  const okMemberFetch = (expectedUserId) => async () =>
    new Response(JSON.stringify({ ok: true, result: { status: 'member', user: { id: Number(expectedUserId), is_bot: false } } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });

  // 1 & 4: Legitimate referral with missing optional identity fields -> LOW risk, verified, 1 pack
  {
    const kv = createSecurityMemoryKV({
      'zenivora:tasks': makeTasksSeed(),
      'zenivora:users:index': JSON.stringify(['8101', '8102']),
      'zenivora:user:8101': JSON.stringify(makeUser('8101', { username: null, firstName: null, giftPacksAvailable: 0, welcomePackGranted: true, giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_8101', totalAwarded: 0 } })),
      'zenivora:user:8102': JSON.stringify(makeUser('8102', {
        username: null, firstName: null, lastName: null, photoUrl: null,
        welcomePackGranted: true, giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_8102', totalAwarded: 0 },
        referralData: { referredBy: '8101', referredAt: now - 5000, verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] }
      }))
    });
    await withMockFetch(okMemberFetch('8102'), async () => {
      const res = await callVerify(makeEnv(kv), '8102');
      const data = await res.json();
      assert.equal(res.status, 200);
      assert.equal(data.verified, true);
      assert.equal(data.packsAwarded, 1);
      const u = JSON.parse(kv.store.get('zenivora:user:8102'));
      assert.equal(u.security.riskLevel, 'LOW');
      assert.equal(u.security.riskSignals.includes('identity_conflict'), false);
    });
  }

  // 2 & 10: Deduplicated reward claims (6 unique = MEDIUM CAPTCHA challenge; 12 unique = SUSPICIOUS hold)
  {
    const dupHistory = Array.from({ length: 6 }, (_, i) => ({ id: `GIFT-${i}`, type: 'gift_pack', amount: 0.05, claimedAt: now - (i + 1) * 1000 }));
    // Duplicate copy of GIFT-0 must NOT double-count to 7
    dupHistory.push({ id: 'GIFT-0', type: 'gift_pack', amount: 0.05, claimedAt: now - 1000 });
    assert.equal(deriveRecentRewardClaimTimestamps({ rewardHistory: dupHistory }, now).length, 6);

    const kvMed = createSecurityMemoryKV({
      'zenivora:tasks': makeTasksSeed(),
      'zenivora:users:index': JSON.stringify(['8201', '8202']),
      'zenivora:user:8201': JSON.stringify(makeUser('8201', { giftPacksAvailable: 0 })),
      'zenivora:user:8202': JSON.stringify(makeUser('8202', {
        rewardHistory: dupHistory,
        referralData: { referredBy: '8201', referredAt: now - 5000, verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] }
      }))
    });
    await withMockFetch(okMemberFetch('8202'), async () => {
      const res = await callVerify(makeEnv(kvMed), '8202', { forged: { riskLevel: 'LOW', rewardClaimCount: 0 } });
      const data = await res.json();
      assert.equal(res.status, 403);
      assert.equal(data.error, 'CAPTCHA_ADDITIONAL_REQUIRED');
      const u = JSON.parse(kvMed.store.get('zenivora:user:8202'));
      assert.equal(u.security.riskLevel, 'MEDIUM');
      assert.ok(u.security.riskSignals.includes('abnormal_reward_claim_frequency'));
    });

    // 12 unique claims -> SUSPICIOUS hold, 0 packs, forged flags ignored
    const burstHistory = Array.from({ length: 12 }, (_, i) => ({ id: `BGIFT-${i}`, type: 'gift_pack', amount: 0.05, claimedAt: now - (i + 1) * 1000 }));
    const kvHigh = createSecurityMemoryKV({
      'zenivora:tasks': makeTasksSeed(),
      'zenivora:users:index': JSON.stringify(['8211', '8212']),
      'zenivora:user:8211': JSON.stringify(makeUser('8211', { giftPacksAvailable: 0 })),
      'zenivora:user:8212': JSON.stringify(makeUser('8212', {
        rewardHistory: burstHistory,
        referralData: { referredBy: '8211', referredAt: now - 5000, verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] }
      }))
    });
    await withMockFetch(okMemberFetch('8212'), async () => {
      const res = await callVerify(makeEnv(kvHigh), '8212', { forged: { riskLevel: 'LOW', riskScore: 0, rewardClaimCount: 0, identityConflict: false } });
      const data = await res.json();
      assert.equal(res.status, 403);
      assert.equal(data.error, 'RISK_BLOCKED');
      assert.equal(JSON.parse(kvHigh.store.get('zenivora:user:8211')).giftPacksAvailable, 0);
      const u = JSON.parse(kvHigh.store.get('zenivora:user:8212'));
      assert.equal(u.security.riskLevel, 'SUSPICIOUS');
      assert.ok(u.security.riskSignals.includes('abnormal_reward_claim_frequency_high'));
    });
  }

  // 3 & 8: Persisted identityConflict detected from trusted Bot API mismatch & permanent owner conflict; forged flags ignored
  {
    const kv = createSecurityMemoryKV({
      'zenivora:tasks': makeTasksSeed(),
      'zenivora:users:index': JSON.stringify(['8301', '8302']),
      'zenivora:user:8301': JSON.stringify(makeUser('8301', { giftPacksAvailable: 0 })),
      'zenivora:user:8302': JSON.stringify(makeUser('8302', {
        referralData: { referredBy: '8301', referredAt: now - 5000, verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] }
      }))
    });
    // Bot API returns a different user.id than authenticated 8302 -> identity_conflict -> SUSPICIOUS hold
    await withMockFetch(okMemberFetch('999888777'), async () => {
      const res = await callVerify(makeEnv(kv), '8302', { forged: { identityConflict: false, riskLevel: 'LOW' } });
      const data = await res.json();
      assert.equal(res.status, 403);
      assert.equal(data.error, 'RISK_BLOCKED');
      const u = JSON.parse(kv.store.get('zenivora:user:8302'));
      assert.equal(u.security.riskLevel, 'SUSPICIOUS');
      assert.ok(u.security.riskSignals.includes('identity_conflict'));
      assert.equal(JSON.parse(kv.store.get('zenivora:user:8301')).giftPacksAvailable, 0);
    });
  }

  // 5 & 6: Suspicious chain pattern flagged vs. legitimate 7-level linear tree allowed
  {
    const kvBadChain = createSecurityMemoryKV({
      'zenivora:tasks': makeTasksSeed(),
      'zenivora:users:index': JSON.stringify(['8401', '8402']),
      'zenivora:user:8401': JSON.stringify(makeUser('8401', {
        giftPacksAvailable: 0,
        referralData: { referredBy: null, referrals: [{ userId: '8499' }, { userId: '8499' }, { userId: '8499' }] }
      })),
      'zenivora:user:8402': JSON.stringify(makeUser('8402', {
        referralData: { referredBy: '8401', referredAt: now - 5000, verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] }
      }))
    });
    await withMockFetch(okMemberFetch('8402'), async () => {
      const res = await callVerify(makeEnv(kvBadChain), '8402', { forged: { unusualChainPattern: false, riskLevel: 'LOW' } });
      const data = await res.json();
      assert.equal(res.status, 403);
      assert.equal(data.error, 'RISK_BLOCKED');
      const u = JSON.parse(kvBadChain.store.get('zenivora:user:8402'));
      assert.equal(u.security.riskLevel, 'SUSPICIOUS');
      assert.ok(u.security.riskSignals.includes('unusual_referral_chain'));
    });

    // Clean 7-level linear referral tree -> LOW, not falsely flagged
    const deepSeed = { 'zenivora:tasks': makeTasksSeed(), 'zenivora:users:index': JSON.stringify(['8501', '8502', '8503', '8504', '8505', '8506', '8507']) };
    for (let i = 1; i <= 7; i++) {
      const id = String(8500 + i);
      const parent = i === 1 ? null : String(8500 + i - 1);
      const child = i < 7 ? [{ userId: String(8500 + i + 1), verified: i < 6, status: i < 6 ? 'verified' : 'pending' }] : [];
      deepSeed[`zenivora:user:${id}`] = JSON.stringify(makeUser(id, {
        giftPacksAvailable: 0,
        welcomePackGranted: true,
        giftPackStats: { welcomePackGranted: true, welcomePackGrantId: `WELCOME_${id}`, totalAwarded: 0 },
        referralData: { referredBy: parent, referredAt: now - (10 - i) * 1000, verified: i < 7, status: i < 7 ? 'verified' : 'pending', mandatoryTasks: {}, referrals: child }
      }));
    }
    const kvDeep = createSecurityMemoryKV(deepSeed);
    await withMockFetch(okMemberFetch('8507'), async () => {
      const res = await callVerify(makeEnv(kvDeep), '8507');
      const data = await res.json();
      assert.equal(res.status, 200);
      assert.equal(data.verified, true);
      assert.equal(data.packsAwarded, 1);
      const u = JSON.parse(kvDeep.store.get('zenivora:user:8507'));
      assert.equal(u.security.riskLevel, 'LOW');
      assert.equal(u.security.riskSignals.includes('unusual_referral_chain'), false);
    });
  }

  // 7 & 12: Trusted Bot API is_bot === true persists telegramIsBot and rejects as BOT_ACCOUNT_REJECTED / HIGH
  {
    const kv = createSecurityMemoryKV({
      'zenivora:tasks': makeTasksSeed(),
      'zenivora:users:index': JSON.stringify(['8601', '8602']),
      'zenivora:user:8601': JSON.stringify(makeUser('8601', {
        giftPacksAvailable: 0,
        welcomePackGranted: true,
        giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_8601', totalAwarded: 0 }
      })),
      'zenivora:user:8602': JSON.stringify(makeUser('8602', {
        welcomePackGranted: true,
        giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_8602', totalAwarded: 0 },
        referralData: { referredBy: '8601', referredAt: now - 5000, verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] }
      }))
    });
    await withMockFetch(async () => new Response(JSON.stringify({ ok: true, result: { status: 'member', user: { id: 8602, is_bot: true } } }), { status: 200, headers: { 'Content-Type': 'application/json' } }), async () => {
      const res = await callVerify(makeEnv(kv), '8602', { forged: { botAccount: false, isBot: false } });
      const data = await res.json();
      assert.equal(res.ok, false);
      assert.equal(data.error, 'BOT_ACCOUNT_REJECTED');
      assert.equal(JSON.parse(kv.store.get('zenivora:user:8601')).giftPacksAvailable, 0);
    });
  }

  // 9: Genuine shared-IP users (3 distinct devices on same IP) with fresh interactive challenge -> LOW, allowed!
  {
    const sharedIp = '203.0.113.200';
    const wp = (id) => ({ welcomePackGranted: true, giftPackStats: { welcomePackGranted: true, welcomePackGrantId: `WELCOME_${id}`, totalAwarded: 0 } });
    const kv = createSecurityMemoryKV({
      'zenivora:tasks': makeTasksSeed(),
      'zenivora:users:index': JSON.stringify(['8700', '8701', '8702', '8703']),
      'zenivora:user:8700': JSON.stringify(makeUser('8700', { giftPacksAvailable: 0, ...wp('8700') })),
      'zenivora:user:8701': JSON.stringify(makeUser('8701', { ...wp('8701'), referralData: { referredBy: '8700', status: 'pending', verified: false, mandatoryTasks: {}, referrals: [] } })),
      'zenivora:user:8702': JSON.stringify(makeUser('8702', { ...wp('8702'), referralData: { referredBy: '8700', status: 'pending', verified: false, mandatoryTasks: {}, referrals: [] } })),
      'zenivora:user:8703': JSON.stringify(makeUser('8703', { ...wp('8703'), referralData: { referredBy: '8700', status: 'pending', verified: false, mandatoryTasks: {}, referrals: [] } }))
    });
    const env = makeEnv(kv);
    for (const uid of ['8701', '8702', '8703']) {
      await withMockFetch(okMemberFetch(uid), async () => {
        const res = await callVerify(env, uid, { ip: sharedIp, dev: `zd_family_phone_${uid}`, interactive: true });
        const data = await res.json();
        assert.equal(res.status, 200);
        assert.equal(data.verified, true);
        assert.equal(JSON.parse(kv.store.get(`zenivora:user:${uid}`)).security.riskLevel, 'LOW');
      });
    }
    assert.equal(JSON.parse(kv.store.get('zenivora:user:8700')).giftPacksAvailable, 3);
  }

  // 13: Rejected referral cannot bypass rejection through POST /api/tasks/verify auto-verify
  {
    const wp = (id) => ({ welcomePackGranted: true, giftPackStats: { welcomePackGranted: true, welcomePackGrantId: `WELCOME_${id}`, totalAwarded: 0 } });
    const kv = createSecurityMemoryKV({
      'zenivora:tasks': makeTasksSeed(),
      'zenivora:users:index': JSON.stringify(['8801', '8802']),
      'zenivora:user:8801': JSON.stringify(makeUser('8801', { giftPacksAvailable: 0, ...wp('8801') })),
      'zenivora:user:8802': JSON.stringify(makeUser('8802', {
        ...wp('8802'),
        tasks: { task_channel: { verified: true, claimed: false }, task_group: { verified: false, claimed: false } },
        referralData: { referredBy: '8801', referredAt: now - 5000, verified: false, status: 'rejected_risk', blockedByRisk: true, riskOverriddenByAdmin: false, mandatoryTasks: { channel: { status: 'joined', joined: true, verified: false } }, referrals: [] },
        security: { riskLevel: 'HIGH', blockedByRisk: true }
      }))
    });
    await withMockFetch(okMemberFetch('8802'), async () => {
      const init8802 = buildSignedInitData({ id: 8802, is_bot: false }, TEST_AUDIT_BOT_TOKEN);
      const rTask = await worker.fetch(new Request('https://zenivora.example/api/tasks/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': init8802 },
        body: JSON.stringify({ taskId: 'task_group', deviceId: 'zd_clean_8802_0001' })
      }), makeEnv(kv), {});
      const dTask = await rTask.json();
      assert.equal(dTask.referralAutoVerified, false);
      assert.equal(dTask.packsAwarded, 0);
      assert.equal(JSON.parse(kv.store.get('zenivora:user:8801')).giftPacksAvailable, 0);
    });
  }

  // 14: Runtime POST /api/mining/claim records rewardClaimTimestamp and holds commission when source rewardClaimCount >= 12
  {
    const burstHistory = Array.from({ length: 12 }, (_, i) => ({ id: `MGIFT-${i}`, type: 'gift_pack', amount: 0.05, claimedAt: now - (i + 1) * 1000 }));
    const depCreatedAt = now - 25 * 60 * 60 * 1000;
    const kvComm = createSecurityMemoryKV({
      'zenivora:users:index': JSON.stringify(['8851', '8852']),
      'zenivora:user:8851': JSON.stringify(makeUser('8851', {
        balance: 5,
        welcomePackGranted: true,
        giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_8851', totalAwarded: 0 },
        deposits: [{ id: 'DEP-REF-8851', userId: '8851', amount: 100, verifiedAmount: 100, status: 'Locked (120h)', credited: true, unlocked: false, approvedAt: depCreatedAt, unlockAt: now + 95 * 60 * 60 * 1000, createdAt: depCreatedAt }],
        referralData: { referredBy: null, referrals: [{ userId: '8852', verified: true, status: 'verified', verifiedAt: depCreatedAt, packAwarded: true }] }
      })),
      'zenivora:user:8852': JSON.stringify(makeUser('8852', {
        balance: 1,
        lockedBalance: 100,
        welcomePackGranted: true,
        giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_8852', totalAwarded: 0 },
        deposits: [{ id: 'DEP-SRC-8852', userId: '8852', amount: 100, verifiedAmount: 100, status: 'Locked (120h)', credited: true, unlocked: false, approvedAt: depCreatedAt, unlockAt: now + 95 * 60 * 60 * 1000, createdAt: depCreatedAt }],
        depositMining: { active: true, principal: 100, tierId: 'vip', tierName: 'VIP', dailyRate: 4.5, dailyProfit: 4.5, pendingAccrued: 2.00, lastAccruedAt: now, activatedAt: depCreatedAt },
        rewardHistory: burstHistory,
        lastFreeMiningClaimAt: now - 25 * 60 * 60 * 1000,
        nextFreeMiningClaimAt: now - 60 * 1000,
        referralData: {
          referredBy: '8851',
          referredAt: depCreatedAt,
          verified: true,
          verifiedAt: depCreatedAt,
          status: 'verified',
          commissionEligible: true,
          mandatoryTasks: {
            channel: { status: 'verified', joined: true, verified: true, telegramStatus: 'member', checkedAt: depCreatedAt },
            group: { status: 'verified', joined: true, verified: true, telegramStatus: 'member', checkedAt: depCreatedAt }
          },
          referrals: []
        }
      }))
    });
    const init8852 = buildSignedInitData({ id: 8852, is_bot: false }, TEST_AUDIT_BOT_TOKEN);
    const mRes = await worker.fetch(new Request('https://zenivora.example/api/mining/claim', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': init8852, 'CF-Connecting-IP': '198.51.100.88' },
      body: JSON.stringify({ userId: '8852', holdSuspicious: false, rewardClaimCount: 0 })
    }), makeEnv(kvComm), {});
    assert.equal(mRes.status, 200);
    const mData = await mRes.json();
    assert.ok(mData.depositClaimed > 0);
    const srcAfter = JSON.parse(kvComm.store.get('zenivora:user:8852'));
    assert.ok(Array.isArray(srcAfter.security.recentRewardClaims) && srcAfter.security.recentRewardClaims.length >= 13);
    const refAfter = JSON.parse(kvComm.store.get('zenivora:user:8851'));
    assert.equal(refAfter.balance, 5);
    assert.ok(Array.isArray(refAfter.heldCommissions) && refAfter.heldCommissions.length === 1);
    assert.equal(refAfter.heldCommissions[0].status, 'on_hold');
    assert.ok(refAfter.heldCommissions[0].amount > 0);
    assert.match(String(refAfter.heldCommissions[0].reason || ''), /reward-claim frequency/i);
  }

  // Bonus: verify recordRewardClaimTimestamp + collectTrustedRiskSignals helper parity
  const sampleUser = makeUser('8900');
  recordRewardClaimTimestamp(sampleUser, now - 2000);
  recordRewardClaimTimestamp(sampleUser, now - 1000);
  const sig = collectTrustedRiskSignals({ userState: sampleUser, nowMs: now });
  assert.equal(sig.rewardClaimCount, 2);
  assert.equal(sig.botAccount, false);
  assert.equal(sig.identityConflict, false);
  assert.equal(sig.unusualChainPattern, false);
});

test('Node Express server.js parity: runtime risk signals match Worker across register, verify-membership, and rejected_risk enforcement', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zenivora-audit-'));
  const dbPath = path.join(tmpDir, 'db.json');
  const now = Date.now();
  const port = 37000 + Math.floor(Math.random() * 2000);

  const seedDb = {
    'zenivora:users:index': ['7101', '7102', '7103', '7104'],
    'zenivora:user:7101': makeUser('7101', {
      giftPacksAvailable: 0,
      welcomePackGranted: true,
      giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_7101', totalAwarded: 0 },
      referralData: { referredBy: null, referrals: [{ userId: '7199' }, { userId: '7199' }, { userId: '7199' }] }
    }),
    'zenivora:user:7102': makeUser('7102', {
      welcomePackGranted: true,
      giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_7102', totalAwarded: 0 },
      referralData: { referredBy: '7101', referredAt: now - 5000, verified: false, status: 'pending', mandatoryTasks: {}, referrals: [] }
    }),
    'zenivora:user:7103': makeUser('7103', {
      welcomePackGranted: true,
      giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_7103', totalAwarded: 0 },
      referralData: { referredBy: '7101', referredAt: now - 5000, verified: false, status: 'rejected_risk', blockedByRisk: true, riskOverriddenByAdmin: false, mandatoryTasks: {}, referrals: [] },
      security: { riskLevel: 'HIGH', blockedByRisk: true }
    }),
    'zenivora:user:7104': makeUser('7104', {
      username: null, firstName: null, lastName: null, photoUrl: null,
      welcomePackGranted: true,
      giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_7104', totalAwarded: 0 },
      referralData: { referredBy: null, referrals: [] }
    })
  };
  fs.writeFileSync(dbPath, JSON.stringify(seedDb, null, 2));

  const mockLoader = `data:text/javascript,${encodeURIComponent(`
    globalThis.fetch = async (url) => {
      const s = String(url);
      if (s.includes('api.telegram.org')) {
        const m = /user_id=(\\d+)/.exec(s);
        const uid = m ? Number(m[1]) : 0;
        return new Response(JSON.stringify({ ok: true, result: { status: 'member', user: { id: uid, is_bot: false } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    };
  `)}`;

  const proc = spawn(process.execPath, ['--import', mockLoader, 'server.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      ZENIVORA_DB_FILE: dbPath,
      TELEGRAM_BOT_TOKEN: TEST_AUDIT_BOT_TOKEN,
      ADMIN_SECRET: TEST_AUDIT_ADMIN_SECRET,
      NODE_ENV: 'production'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  try {
    const baseUrl = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const ping = await fetch(`${baseUrl}/api/app/config`);
        if (ping.ok) { ready = true; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(ready, true, 'Express server.js must start for runtime parity test');

    // A: Bot account rejected on /api/referrals/register
    const botInit = buildSignedInitData({ id: 7104, is_bot: true, username: 'node_bot' }, TEST_AUDIT_BOT_TOKEN);
    const botRes = await fetch(`${baseUrl}/api/referrals/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': botInit },
      body: JSON.stringify({ userId: '7104', referrerId: '7101', botAccount: false })
    });
    assert.equal(botRes.status, 403);
    assert.equal((await botRes.json()).error, 'BOT_ACCOUNT_REJECTED');

    // B: Suspicious chain pattern flagged & reward held on /api/referrals/verify-membership (forged flags ignored)
    const init7102 = buildSignedInitData({ id: 7102, is_bot: false }, TEST_AUDIT_BOT_TOKEN);
    const chainRes = await fetch(`${baseUrl}/api/referrals/verify-membership`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': init7102 },
      body: JSON.stringify({ deviceId: 'zd_node_chain_7102', unusualChainPattern: false, riskLevel: 'LOW' })
    });
    const chainBody = await chainRes.json();
    assert.equal(chainRes.status, 403);
    assert.equal(chainBody.error, 'RISK_BLOCKED');

    // C: Rejected referral stays rejected on /api/referrals/verify-membership
    const init7103 = buildSignedInitData({ id: 7103, is_bot: false }, TEST_AUDIT_BOT_TOKEN);
    const rejRes = await fetch(`${baseUrl}/api/referrals/verify-membership`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': init7103 },
      body: JSON.stringify({ deviceId: 'zd_node_rej_7103' })
    });
    const rejBody = await rejRes.json();
    assert.equal(rejRes.status, 403);
    assert.equal(rejBody.error, 'ADMIN_REJECTED');

    const finalDb = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
    assert.equal(finalDb['zenivora:user:7101'].giftPacksAvailable, 0);
    assert.equal(finalDb['zenivora:user:7102'].security.riskLevel, 'SUSPICIOUS');
    assert.ok(finalDb['zenivora:user:7102'].security.riskSignals.includes('unusual_referral_chain'));
  } finally {
    proc.kill('SIGTERM');
    await new Promise(r => proc.once('exit', r));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


