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
  buildAdminAntiFraudSummary
} from './security.js';
import {
  getReferralVerificationStatusPayload,
  isReferralVerified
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
    channel: { ok: true, configured: true, verified: true, joined: true, status: 'joined' },
    group: { ok: true, configured: true, verified: false, joined: false, status: 'not_joined' }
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
    channel: { ok: true, configured: true, verified: true, joined: true, status: 'joined' },
    group: { ok: true, configured: true, verified: true, joined: true, status: 'joined' }
  }, { now: now + 100 });
  assert.equal(finalOutcome.verified, true);
  assert.equal(finalOutcome.packsAwarded, 1);
  assert.equal(referrer.giftPacksAvailable, 1);
  assert.equal(isReferralVerified('5001', referred), true);

  // Repeat call must NOT duplicate pack or referral credit
  const repeatOutcome = verifyMandatoryReferralMembership(referrer, referred, {
    channel: { ok: true, configured: true, verified: true, joined: true, status: 'joined' },
    group: { ok: true, configured: true, verified: true, joined: true, status: 'joined' }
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
        channel: { joined: true, status: 'joined' },
        group: { joined: true, status: 'joined' }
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
});
