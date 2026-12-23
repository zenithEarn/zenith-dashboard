import crypto from 'crypto';
import { cleanReferralUserId, isValidNumericUserId, sanitizePublicDisplayName, sanitizePublicUsername } from './referrals.js';

export const SECURITY_STATE_KEY = 'zenivora:security:state';

export const CAPTCHA_SESSION_HEADER = 'X-Zenivora-Captcha-Session';

// Official Cloudflare Turnstile dummy/test keys for local development and automated testing ONLY.
// Docs: https://developers.cloudflare.com/turnstile/troubleshooting/testing/
export const CLOUDFLARE_TURNSTILE_TEST_KEYS = Object.freeze({
  ALWAYS_PASS_SITE_KEY: '1x00000000000000000000AA',
  ALWAYS_FAIL_SITE_KEY: '2x00000000000000000000AB',
  INVISIBLE_PASS_SITE_KEY: '1x00000000000000000000BB',
  INVISIBLE_FAIL_SITE_KEY: '2x00000000000000000000BB',
  INTERACTIVE_SITE_KEY: '3x00000000000000000000FF',
  ALWAYS_PASS_SECRET: '1x0000000000000000000000000000000AA',
  ALWAYS_FAIL_SECRET: '2x0000000000000000000000000000000AA',
  ALREADY_SPENT_SECRET: '3x0000000000000000000000000000000AA'
});

const KNOWN_TEST_SITE_KEYS = new Set([
  CLOUDFLARE_TURNSTILE_TEST_KEYS.ALWAYS_PASS_SITE_KEY,
  CLOUDFLARE_TURNSTILE_TEST_KEYS.ALWAYS_FAIL_SITE_KEY,
  CLOUDFLARE_TURNSTILE_TEST_KEYS.INVISIBLE_PASS_SITE_KEY,
  CLOUDFLARE_TURNSTILE_TEST_KEYS.INVISIBLE_FAIL_SITE_KEY,
  CLOUDFLARE_TURNSTILE_TEST_KEYS.INTERACTIVE_SITE_KEY
]);

const KNOWN_TEST_SECRET_KEYS = new Set([
  CLOUDFLARE_TURNSTILE_TEST_KEYS.ALWAYS_PASS_SECRET,
  CLOUDFLARE_TURNSTILE_TEST_KEYS.ALWAYS_FAIL_SECRET,
  CLOUDFLARE_TURNSTILE_TEST_KEYS.ALREADY_SPENT_SECRET
]);

export function isPreviewHostname(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/:\d+$/, '');
  if (!host) return false;
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '[::1]' ||
    host.endsWith('.run.app')
  );
}

export function isKnownTurnstileTestSiteKey(siteKey) {
  return KNOWN_TEST_SITE_KEYS.has(String(siteKey || '').trim());
}

export function isKnownTurnstileTestSecretKey(secretKey) {
  return KNOWN_TEST_SECRET_KEYS.has(String(secretKey || '').trim());
}

export const DEFAULT_ANTI_FRAUD_CONFIG = Object.freeze({
  turnstileVerifyUrl: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
  maxInitDataAgeSec: 86400,
  maxInitDataFutureSkewSec: 300,
  turnstileReplayTtlMs: 24 * 60 * 60 * 1000,
  captchaSessionTtlMs: 24 * 60 * 60 * 1000,
  maxCaptchaSessions: 2000,
  securityEventTtlMs: 30 * 24 * 60 * 60 * 1000,
  ipRateLimitWindowMs: 15 * 60 * 1000,
  ipRateLimitMaxActions: 12,
  ipVelocityWindowMs: 60 * 60 * 1000,
  ipSharedMediumThreshold: 3,
  ipVelocityHighThreshold: 6,
  deviceMediumThreshold: 2,
  deviceHighThreshold: 4,
  failedCaptchaMediumThreshold: 2,
  failedCaptchaHighThreshold: 5,
  rewardClaimFrequencyWindowMs: 10 * 60 * 1000,
  rewardClaimMediumThreshold: 6,
  rewardClaimHighThreshold: 12,
  duplicateAttemptHoldThreshold: 3,
  maxEventsStored: 300,
  maxBucketEntries: 500
});

export function normalizeSecurityConfig(overrides = {}) {
  const src = overrides && typeof overrides === 'object' ? overrides : {};
  return {
    ...DEFAULT_ANTI_FRAUD_CONFIG,
    ...Object.fromEntries(
      Object.entries(src).filter(([, v]) => v !== undefined && v !== null)
    )
  };
}

export function isValidInitDataTimestamp(authDateRaw, nowSec = Math.floor(Date.now() / 1000), config = DEFAULT_ANTI_FRAUD_CONFIG) {
  const authDate = parseInt(String(authDateRaw || '0'), 10);
  if (!Number.isFinite(authDate) || authDate <= 0) {
    return { ok: false, reason: 'EXPIRED_INIT_DATA' };
  }
  const maxAge = Number(config.maxInitDataAgeSec) || 86400;
  const maxFuture = Number(config.maxInitDataFutureSkewSec) || 300;
  if ((nowSec - authDate) > maxAge) {
    return { ok: false, reason: 'EXPIRED_INIT_DATA' };
  }
  if ((authDate - nowSec) > maxFuture) {
    return { ok: false, reason: 'FUTURE_INIT_DATA_TIMESTAMP' };
  }
  return { ok: true, authDate };
}

export function normalizeIpString(rawIp) {
  let ip = String(rawIp || '').trim();
  if (!ip) return '';
  if (ip.includes(',')) {
    ip = ip.split(',')[0].trim();
  }
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  if (ip.length > 64) return '';
  return /^[0-9a-fA-F:.%]+$/.test(ip) ? ip : '';
}

/**
 * Extracts client IP safely without trusting spoofable X-Forwarded-For headers
 * unless running inside Cloudflare Worker or behind verified Cloudflare (`cf-ray`).
 */
export function extractTrustedClientIp(headersLike, socketRemoteAddress = '', options = {}) {
  const readHeader = (name) => {
    if (!headersLike) return '';
    if (typeof headersLike.get === 'function') {
      return headersLike.get(name) || headersLike.get(name.toLowerCase()) || '';
    }
    const lower = name.toLowerCase();
    for (const [k, v] of Object.entries(headersLike)) {
      if (k.toLowerCase() === lower) return Array.isArray(v) ? (v[0] || '') : String(v || '');
    }
    return '';
  };

  const isCf = Boolean(options.isCloudflareWorker || readHeader('cf-ray'));
  if (isCf) {
    const cfIp = normalizeIpString(readHeader('cf-connecting-ip'));
    if (cfIp) return cfIp;
  }

  if (options.trustForwardedHeaders === true) {
    const fwd = normalizeIpString(readHeader('x-forwarded-for'));
    if (fwd) return fwd;
  }

  return normalizeIpString(socketRemoteAddress) || 'unknown';
}

export function normalizeClientDeviceId(rawDeviceId) {
  const id = String(rawDeviceId || '').trim();
  if (!id || id.length < 16 || id.length > 96) return null;
  return /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
}

export function computeHmacHexNode(value, salt = 'zenivora-security-salt') {
  const cleanVal = String(value || '').trim();
  if (!cleanVal) return null;
  return crypto
    .createHmac('sha256', String(salt || 'zenivora-security-salt'))
    .update(cleanVal)
    .digest('hex');
}

export function computeSha256HexNode(value) {
  const cleanVal = String(value || '').trim();
  if (!cleanVal) return null;
  return crypto.createHash('sha256').update(cleanVal).digest('hex');
}

export function formatHashPreview(hashHex, prefix = 'id') {
  const raw = String(hashHex || '').trim();
  if (!raw) return 'none';
  return `${prefix}_${raw.slice(0, 8)}`;
}

export function createEmptySecurityStore() {
  return {
    salt: crypto.randomBytes(32).toString('hex'),
    usedTokens: {},
    captchaSessions: {},
    ipBuckets: {},
    deviceBuckets: {},
    events: []
  };
}

export function normalizeSecurityStore(rawStore = {}, nowMs = Date.now(), config = DEFAULT_ANTI_FRAUD_CONFIG) {
  const src = rawStore && typeof rawStore === 'object' ? rawStore : {};
  const store = {
    salt: typeof src.salt === 'string' && src.salt.length >= 16 ? src.salt : crypto.randomBytes(32).toString('hex'),
    usedTokens: src.usedTokens && typeof src.usedTokens === 'object' ? { ...src.usedTokens } : {},
    captchaSessions: src.captchaSessions && typeof src.captchaSessions === 'object' ? { ...src.captchaSessions } : {},
    ipBuckets: src.ipBuckets && typeof src.ipBuckets === 'object' ? { ...src.ipBuckets } : {},
    deviceBuckets: src.deviceBuckets && typeof src.deviceBuckets === 'object' ? { ...src.deviceBuckets } : {},
    events: Array.isArray(src.events) ? src.events.slice(-config.maxEventsStored) : []
  };
  return pruneExpiredSecurityStore(store, nowMs, config);
}

export function pruneExpiredSecurityStore(store, nowMs = Date.now(), config = DEFAULT_ANTI_FRAUD_CONFIG) {
  const cfg = normalizeSecurityConfig(config);
  const ttlMs = cfg.securityEventTtlMs;
  const replayCutoff = nowMs;

  if (store.usedTokens && typeof store.usedTokens === 'object') {
    for (const [hash, meta] of Object.entries(store.usedTokens)) {
      if (!meta || Number(meta.expiresAt) <= replayCutoff) {
        delete store.usedTokens[hash];
      }
    }
  } else {
    store.usedTokens = {};
  }

  if (store.captchaSessions && typeof store.captchaSessions === 'object') {
    const validSessions = Object.entries(store.captchaSessions)
      .filter(([, s]) => s && typeof s === 'object' && isValidNumericUserId(s.userId) && Number(s.expiresAt) > nowMs)
      .sort((a, b) => (Number(b[1].issuedAt) || 0) - (Number(a[1].issuedAt) || 0))
      .slice(0, cfg.maxCaptchaSessions || 2000);
    store.captchaSessions = Object.fromEntries(validSessions);
  } else {
    store.captchaSessions = {};
  }

  const pruneBuckets = (bucketsObj) => {
    if (!bucketsObj || typeof bucketsObj !== 'object') return {};
    const entries = Object.entries(bucketsObj)
      .filter(([, b]) => b && (nowMs - (Number(b.lastSeenAt) || 0)) <= ttlMs)
      .map(([k, b]) => {
        const accountIds = Array.isArray(b.accountIds)
          ? b.accountIds.filter(a => a && isValidNumericUserId(a.userId) && (nowMs - (Number(a.createdAt) || 0)) <= ttlMs)
          : [];
        const timestamps = Array.isArray(b.timestamps)
          ? b.timestamps.filter(ts => Number.isFinite(Number(ts)) && (nowMs - Number(ts)) <= cfg.ipRateLimitWindowMs)
          : [];
        return [
          k,
          {
            accountIds,
            timestamps,
            failedCaptcha: Math.max(0, Number(b.failedCaptcha) || 0),
            suspiciousCount: Math.max(0, Number(b.suspiciousCount) || 0),
            lastSeenAt: Number(b.lastSeenAt) || nowMs
          }
        ];
      })
      .sort((a, b) => (b[1].lastSeenAt || 0) - (a[1].lastSeenAt || 0))
      .slice(0, cfg.maxBucketEntries);
    return Object.fromEntries(entries);
  };

  store.ipBuckets = pruneBuckets(store.ipBuckets);
  store.deviceBuckets = pruneBuckets(store.deviceBuckets);

  store.events = (Array.isArray(store.events) ? store.events : [])
    .filter(ev => ev && (nowMs - (Number(ev.at) || 0)) <= ttlMs)
    .slice(-cfg.maxEventsStored);

  return store;
}

export function checkAndRecordIpRateLimit(store, ipHash, nowMs = Date.now(), config = DEFAULT_ANTI_FRAUD_CONFIG) {
  if (!ipHash || ipHash === 'unknown') {
    return { allowed: true, count: 0, limit: config.ipRateLimitMaxActions, retryAfterSec: 0 };
  }
  const cfg = normalizeSecurityConfig(config);
  if (!store.ipBuckets[ipHash]) {
    store.ipBuckets[ipHash] = { accountIds: [], timestamps: [], failedCaptcha: 0, suspiciousCount: 0, lastSeenAt: nowMs };
  }
  const bucket = store.ipBuckets[ipHash];
  bucket.timestamps = (Array.isArray(bucket.timestamps) ? bucket.timestamps : [])
    .filter(ts => (nowMs - Number(ts)) <= cfg.ipRateLimitWindowMs);
  bucket.lastSeenAt = nowMs;

  if (bucket.timestamps.length >= cfg.ipRateLimitMaxActions) {
    const oldest = Math.min(...bucket.timestamps);
    const retryAfterSec = Math.max(1, Math.ceil((cfg.ipRateLimitWindowMs - (nowMs - oldest)) / 1000));
    return {
      allowed: false,
      count: bucket.timestamps.length,
      limit: cfg.ipRateLimitMaxActions,
      retryAfterSec
    };
  }

  bucket.timestamps.push(nowMs);
  return {
    allowed: true,
    count: bucket.timestamps.length,
    limit: cfg.ipRateLimitMaxActions,
    retryAfterSec: 0
  };
}

export function linkAccountToSecurityBuckets(store, { userId, ipHash = null, deviceHash = null, nowMs = Date.now() }) {
  const cleanUid = cleanReferralUserId(userId);
  if (!isValidNumericUserId(cleanUid)) return;

  const touchBucket = (bucketsObj, key) => {
    if (!key) return;
    if (!bucketsObj[key]) {
      bucketsObj[key] = { accountIds: [], timestamps: [], failedCaptcha: 0, suspiciousCount: 0, lastSeenAt: nowMs };
    }
    const bucket = bucketsObj[key];
    bucket.lastSeenAt = nowMs;
    const existing = bucket.accountIds.find(a => a && cleanReferralUserId(a.userId) === cleanUid);
    if (!existing) {
      bucket.accountIds.push({ userId: cleanUid, createdAt: nowMs });
    }
  };

  if (ipHash) touchBucket(store.ipBuckets, ipHash);
  if (deviceHash) touchBucket(store.deviceBuckets, deviceHash);
}

export function incrementFailedCaptchaCounters(store, { userState = null, ipHash = null, deviceHash = null, nowMs = Date.now() }) {
  if (userState && typeof userState === 'object') {
    if (!userState.security || typeof userState.security !== 'object') userState.security = {};
    userState.security.failedCaptchaAttempts = (Number(userState.security.failedCaptchaAttempts) || 0) + 1;
    userState.security.lastFailedCaptchaAt = nowMs;
  }
  if (ipHash && store.ipBuckets?.[ipHash]) {
    store.ipBuckets[ipHash].failedCaptcha = (Number(store.ipBuckets[ipHash].failedCaptcha) || 0) + 1;
    store.ipBuckets[ipHash].lastSeenAt = nowMs;
  }
  if (deviceHash && store.deviceBuckets?.[deviceHash]) {
    store.deviceBuckets[deviceHash].failedCaptcha = (Number(store.deviceBuckets[deviceHash].failedCaptcha) || 0) + 1;
    store.deviceBuckets[deviceHash].lastSeenAt = nowMs;
  }
}

export function appendSecurityAuditEvent(store, event = {}, nowMs = Date.now(), config = DEFAULT_ANTI_FRAUD_CONFIG) {
  const cfg = normalizeSecurityConfig(config);
  if (!Array.isArray(store.events)) store.events = [];
  store.events.push({
    at: nowMs,
    type: String(event.type || 'risk_event'),
    userId: event.userId ? cleanReferralUserId(event.userId) : null,
    riskLevel: event.riskLevel || null,
    ipPreview: event.ipHash ? formatHashPreview(event.ipHash, 'ip') : null,
    devicePreview: event.deviceHash ? formatHashPreview(event.deviceHash, 'dev') : null,
    reason: String(event.reason || '')
  });
  if (store.events.length > cfg.maxEventsStored) {
    store.events = store.events.slice(-cfg.maxEventsStored);
  }
}

export async function verifyTurnstileServerSide({
  token,
  secretKey,
  remoteIp = '',
  expectedHostname = '',
  expectedAction = '',
  userId = null,
  replayStore = null,
  rejectTestKeyResult = false,
  nowMs = Date.now(),
  fetchFn = globalThis.fetch,
  tokenHashFn = computeSha256HexNode,
  config = DEFAULT_ANTI_FRAUD_CONFIG
} = {}) {
  const cfg = normalizeSecurityConfig(config);
  const cleanSecret = String(secretKey || '').trim();
  if (!cleanSecret) {
    return {
      ok: false,
      statusCode: 503,
      error: 'CAPTCHA_NOT_CONFIGURED',
      message: 'Cloudflare Turnstile secret key is not configured on the server.'
    };
  }

  const cleanToken = String(token || '').trim();
  if (!cleanToken) {
    return {
      ok: false,
      statusCode: 400,
      error: 'CAPTCHA_REQUIRED',
      message: 'Please complete the security check before continuing.'
    };
  }
  if (cleanToken.length > 2048 || /\s/.test(cleanToken)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'INVALID_CAPTCHA_TOKEN',
      message: 'Invalid security verification token.'
    };
  }

  const tokenHash = await Promise.resolve(tokenHashFn(cleanToken));
  if (replayStore && typeof replayStore === 'object') {
    const existing = replayStore[tokenHash];
    if (existing && Number(existing.expiresAt) > nowMs) {
      return {
        ok: false,
        statusCode: 409,
        error: 'CAPTCHA_TOKEN_REUSED',
        message: 'Security verification token has already been used. Please refresh and verify again.'
      };
    }
  }

  if (typeof fetchFn !== 'function') {
    return {
      ok: false,
      statusCode: 503,
      error: 'CAPTCHA_VERIFIER_UNAVAILABLE',
      message: 'Security verification service is unavailable.'
    };
  }

  let data = null;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const params = new URLSearchParams();
    params.set('secret', cleanSecret);
    params.set('response', cleanToken);
    if (remoteIp && remoteIp !== 'unknown') {
      params.set('remoteip', remoteIp);
    }

    const resp = await fetchFn(cfg.turnstileVerifyUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
      signal: controller.signal
    });
    clearTimeout(timeout);
    if (!resp || resp.ok === false) {
      return {
        ok: false,
        statusCode: 502,
        error: 'CAPTCHA_SERVICE_ERROR',
        message: 'Cloudflare Turnstile verification service returned an error. Please try again.'
      };
    }
    data = await resp.json().catch(() => null);
  } catch (err) {
    return {
      ok: false,
      statusCode: 502,
      error: 'CAPTCHA_SERVICE_ERROR',
      message: 'Could not verify Cloudflare Turnstile challenge. Please try again.'
    };
  }

  if (!data || data.success !== true) {
    const errorCodes = Array.isArray(data?.['error-codes']) ? data['error-codes'] : [];
    const secretMisconfigured =
      errorCodes.includes('invalid-input-secret') || errorCodes.includes('missing-input-secret');
    if (secretMisconfigured) {
      return {
        ok: false,
        statusCode: 503,
        error: 'CAPTCHA_NOT_CONFIGURED',
        errorCodes,
        message: 'Server Turnstile secret key is missing or does not match the configured site key.'
      };
    }
    const expired = errorCodes.includes('timeout-or-duplicate');
    return {
      ok: false,
      statusCode: 403,
      error: expired ? 'CAPTCHA_EXPIRED' : 'CAPTCHA_FAILED',
      errorCodes,
      message: expired
        ? 'Security challenge expired or was already used. Please try again.'
        : 'Security verification failed. Please complete the challenge again.'
    };
  }

  const isTestKeyResult = Boolean(data?.metadata?.result_with_testing_key);
  if (rejectTestKeyResult && isTestKeyResult) {
    return {
      ok: false,
      statusCode: 403,
      error: 'CAPTCHA_TEST_KEY_REJECTED',
      message: 'Turnstile test keys are not permitted in production.'
    };
  }

  if (expectedHostname) {
    const expectedList = (Array.isArray(expectedHostname) ? expectedHostname : [expectedHostname])
      .map(h => String(h || '').trim().toLowerCase())
      .filter(Boolean);
    if (expectedList.length > 0) {
      const actualHost = String(data.hostname || '').trim().toLowerCase();
      if (!actualHost || !expectedList.includes(actualHost)) {
        return {
          ok: false,
          statusCode: 403,
          error: 'CAPTCHA_HOSTNAME_MISMATCH',
          message: 'Security verification hostname mismatch.'
        };
      }
    }
  }

  if (expectedAction) {
    const expectedActions = (Array.isArray(expectedAction) ? expectedAction : [expectedAction])
      .map(a => String(a || '').trim())
      .filter(Boolean);
    if (expectedActions.length > 0) {
      const actualAction = String(data.action || '').trim();
      if (!actualAction || !expectedActions.includes(actualAction)) {
        return {
          ok: false,
          statusCode: 403,
          error: 'CAPTCHA_ACTION_MISMATCH',
          message: 'Security verification action mismatch.'
        };
      }
    }
  }

  // Record hashed token immediately so the same Turnstile token cannot be replayed
  if (replayStore && typeof replayStore === 'object') {
    replayStore[tokenHash] = {
      usedAt: nowMs,
      expiresAt: nowMs + cfg.turnstileReplayTtlMs,
      userId: userId ? cleanReferralUserId(userId) : null
    };
  }

  return {
    ok: true,
    verified: true,
    tokenHash,
    challengeTs: data.challenge_ts || null,
    hostname: data.hostname || null,
    action: data.action || null,
    isTestKeyResult
  };
}

export function createCaptchaSession({
  userId,
  tokenHash = null,
  secStore = null,
  nowMs = Date.now(),
  ttlMs = DEFAULT_ANTI_FRAUD_CONFIG.captchaSessionTtlMs,
  interactive = false
} = {}) {
  const cleanUid = cleanReferralUserId(userId);
  if (!isValidNumericUserId(cleanUid)) {
    throw new Error('Valid numeric userId is required to create a CAPTCHA session.');
  }
  const safeTtl = Math.max(60 * 1000, Math.min(24 * 60 * 60 * 1000, Number(ttlMs) || DEFAULT_ANTI_FRAUD_CONFIG.captchaSessionTtlMs));
  const sessionToken = `zvcs_${crypto.randomBytes(32).toString('hex')}`;
  const sessionHash = computeSha256HexNode(sessionToken);
  const expiresAt = nowMs + safeTtl;

  if (secStore && typeof secStore === 'object') {
    if (!secStore.captchaSessions || typeof secStore.captchaSessions !== 'object') {
      secStore.captchaSessions = {};
    }
    secStore.captchaSessions[sessionHash] = {
      userId: cleanUid,
      tokenHash: tokenHash || null,
      issuedAt: nowMs,
      expiresAt,
      interactive: Boolean(interactive)
    };
  }

  return {
    sessionToken,
    sessionHash,
    userId: cleanUid,
    issuedAt: nowMs,
    expiresAt,
    ttlSec: Math.floor(safeTtl / 1000)
  };
}

export function verifyCaptchaSession({
  sessionToken,
  userId,
  secStore = null,
  nowMs = Date.now()
} = {}) {
  const cleanToken = String(sessionToken || '').trim();
  if (!cleanToken) {
    return {
      ok: false,
      statusCode: 403,
      error: 'CAPTCHA_REQUIRED',
      message: 'Please complete the security check before continuing.'
    };
  }
  if (!/^zvcs_[a-f0-9]{64}$/i.test(cleanToken)) {
    return {
      ok: false,
      statusCode: 403,
      error: 'CAPTCHA_SESSION_INVALID',
      message: 'Invalid security verification session. Please verify again.'
    };
  }
  const cleanUid = cleanReferralUserId(userId);
  if (!isValidNumericUserId(cleanUid)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'INVALID_USER_ID',
      message: 'Valid Telegram user ID is required.'
    };
  }
  const sessions = secStore && typeof secStore === 'object' && secStore.captchaSessions && typeof secStore.captchaSessions === 'object'
    ? secStore.captchaSessions
    : null;
  const sessionHash = computeSha256HexNode(cleanToken);
  const record = sessions ? sessions[sessionHash] : null;
  if (!record || typeof record !== 'object') {
    return {
      ok: false,
      statusCode: 403,
      error: 'CAPTCHA_SESSION_INVALID',
      message: 'Security verification session not found. Please verify again.'
    };
  }
  if (Number(record.expiresAt) <= nowMs) {
    if (sessions) delete sessions[sessionHash];
    return {
      ok: false,
      statusCode: 403,
      error: 'CAPTCHA_SESSION_EXPIRED',
      message: 'Your security verification expired. Please complete the check again.'
    };
  }
  if (cleanReferralUserId(record.userId) !== cleanUid) {
    return {
      ok: false,
      statusCode: 403,
      error: 'CAPTCHA_SESSION_USER_MISMATCH',
      message: 'Security verification session does not match this account. Please verify again.'
    };
  }
  return {
    ok: true,
    verified: true,
    userId: cleanUid,
    issuedAt: Number(record.issuedAt) || nowMs,
    expiresAt: Number(record.expiresAt),
    interactive: Boolean(record.interactive)
  };
}

export function recordUserDailyVerification(userState, {
  nowMs = Date.now(),
  ttlMs = DEFAULT_ANTI_FRAUD_CONFIG.captchaSessionTtlMs,
  sessionHash = null,
  challengeType = 'managed'
} = {}) {
  if (!userState || typeof userState !== 'object') return null;
  if (!userState.security || typeof userState.security !== 'object') userState.security = {};
  const safeTtl = Math.max(60 * 1000, Math.min(24 * 60 * 60 * 1000, Number(ttlMs) || DEFAULT_ANTI_FRAUD_CONFIG.captchaSessionTtlMs));
  const expiresAt = nowMs + safeTtl;
  userState.security.captchaVerified = true;
  userState.security.captchaVerifiedAt = nowMs;
  userState.security.dailyVerificationExpiresAt = expiresAt;
  userState.security.dailyVerificationSessionHash = sessionHash || null;
  userState.security.dailyVerificationRevokedAt = 0;
  userState.security.dailyVerificationRevokeReason = null;
  userState.security.lastChallengeType = challengeType;
  userState.security.requiresAdditionalCaptcha = false;
  return { verifiedAt: nowMs, expiresAt, ttlSec: Math.floor(safeTtl / 1000) };
}

export function revokeUserDailyVerification(userState, {
  secStore = null,
  userId = '',
  reason = 'SECURITY_REVOKED',
  nowMs = Date.now()
} = {}) {
  const cleanUid = cleanReferralUserId(userId || userState?.userId || '');
  if (userState && typeof userState === 'object') {
    if (!userState.security || typeof userState.security !== 'object') userState.security = {};
    userState.security.captchaVerified = false;
    userState.security.dailyVerificationExpiresAt = 0;
    userState.security.dailyVerificationSessionHash = null;
    userState.security.dailyVerificationRevokedAt = nowMs;
    userState.security.dailyVerificationRevokeReason = String(reason || 'SECURITY_REVOKED');
    userState.security.requiresAdditionalCaptcha = true;
  }
  let removedSessions = 0;
  if (cleanUid && secStore && typeof secStore === 'object' && secStore.captchaSessions && typeof secStore.captchaSessions === 'object') {
    for (const [hash, rec] of Object.entries(secStore.captchaSessions)) {
      if (rec && cleanReferralUserId(rec.userId) === cleanUid) {
        delete secStore.captchaSessions[hash];
        removedSessions += 1;
      }
    }
  }
  return { revoked: true, removedSessions, revokedAt: nowMs, reason: String(reason || 'SECURITY_REVOKED') };
}

export function evaluateUserDailyVerification({
  userState = null,
  secStore = null,
  userId = '',
  sessionToken = '',
  verifiedTelegram = false,
  nowMs = Date.now(),
  suspiciousSignal = false
} = {}) {
  const cleanUid = cleanReferralUserId(userId);
  if (!isValidNumericUserId(cleanUid)) {
    return { ok: false, statusCode: 400, error: 'INVALID_USER_ID', message: 'Valid Telegram user ID is required.' };
  }
  if (userState && userState.status === 'suspended') {
    return { ok: false, statusCode: 403, error: 'USER_SUSPENDED', message: 'Your account is suspended.' };
  }

  const sec = (userState && userState.security && typeof userState.security === 'object')
    ? userState.security
    : {};
  const revokedAt = Number(sec.dailyVerificationRevokedAt) || 0;
  const requiresFreshRiskChallenge = Boolean(suspiciousSignal || sec.requiresAdditionalCaptcha || sec.blockedByRisk);
  const cleanToken = String(sessionToken || '').trim();

  // If caller explicitly supplies a session token, validate it strictly first
  // (preserves cross-user mismatch, invalid format, and expired token rejections).
  if (cleanToken) {
    const check = verifyCaptchaSession({ sessionToken: cleanToken, userId: cleanUid, secStore, nowMs });
    if (!check.ok) return check;
    if (revokedAt > 0 && check.issuedAt <= revokedAt) {
      return {
        ok: false,
        statusCode: 403,
        error: 'CAPTCHA_SESSION_REVOKED',
        message: 'Your security verification was revoked due to a security event. Please verify again.'
      };
    }
    const tokenAllowsSoftChallenge = Boolean(
      check.interactive === true &&
      !suspiciousSignal &&
      !sec.blockedByRisk
    );
    if (requiresFreshRiskChallenge && !tokenAllowsSoftChallenge) {
      return {
        ok: false,
        statusCode: 403,
        error: 'CAPTCHA_RISK_CHALLENGE_REQUIRED',
        message: 'Additional security verification is required. Please complete the check.'
      };
    }
    return {
      ...check,
      verificationMode: 'session_token'
    };
  }

  // Without a session header, only accept the server-side 24h user-bound daily record
  // when Telegram identity was cryptographically verified (never from bare userId).
  if (!verifiedTelegram) {
    return {
      ok: false,
      statusCode: 403,
      error: 'CAPTCHA_REQUIRED',
      message: 'Please complete the security check before continuing.'
    };
  }
  if (requiresFreshRiskChallenge) {
    return {
      ok: false,
      statusCode: 403,
      error: 'CAPTCHA_RISK_CHALLENGE_REQUIRED',
      message: 'Additional security verification is required. Please complete the check.'
    };
  }

  const verifiedAt = Number(sec.captchaVerifiedAt) || 0;
  const expiresAt = Number(sec.dailyVerificationExpiresAt) || 0;
  if (revokedAt > 0 && revokedAt >= verifiedAt) {
    return {
      ok: false,
      statusCode: 403,
      error: 'CAPTCHA_SESSION_REVOKED',
      message: 'Your security verification was revoked. Please complete the check again.'
    };
  }
  if (sec.captchaVerified !== true || expiresAt <= 0) {
    return {
      ok: false,
      statusCode: 403,
      error: 'CAPTCHA_REQUIRED',
      message: 'Please complete the security check before continuing.'
    };
  }
  if (expiresAt <= nowMs) {
    return {
      ok: false,
      statusCode: 403,
      error: 'CAPTCHA_SESSION_EXPIRED',
      message: 'Your 24-hour security verification expired. Please complete the check again.'
    };
  }

  const linkedHash = sec.dailyVerificationSessionHash ? String(sec.dailyVerificationSessionHash) : '';
  if (linkedHash && secStore && typeof secStore === 'object' && secStore.captchaSessions && typeof secStore.captchaSessions === 'object') {
    const linkedRec = secStore.captchaSessions[linkedHash];
    if (linkedRec) {
      if (cleanReferralUserId(linkedRec.userId) !== cleanUid) {
        return {
          ok: false,
          statusCode: 403,
          error: 'CAPTCHA_SESSION_USER_MISMATCH',
          message: 'Security verification session does not match this account. Please verify again.'
        };
      }
      if (Number(linkedRec.expiresAt) <= nowMs) {
        return {
          ok: false,
          statusCode: 403,
          error: 'CAPTCHA_SESSION_EXPIRED',
          message: 'Your 24-hour security verification expired. Please complete the check again.'
        };
      }
    }
  }

  return {
    ok: true,
    verified: true,
    userId: cleanUid,
    issuedAt: verifiedAt || nowMs,
    expiresAt,
    verificationMode: 'server_daily_record'
  };
}

/**
 * Central Anti-Fraud Risk Engine: evaluates Turnstile status, Telegram auth validity,
 * device reuse, IP reuse & velocity, failed CAPTCHAs, and graph integrity.
 * Returns LOW (auto-approve eligible), MEDIUM (require interactive CAPTCHA), or HIGH (block & queue for Admin).
 */
export const HARD_ABUSE_RISK_SIGNALS = [
  'bot_account_detected',
  'self_referral',
  'circular_referral',
  'invalid_telegram_auth',
  'identity_conflict',
  'unusual_referral_chain',
  'abnormal_reward_claim_frequency_high',
  'repeated_failed_captcha_high',
  'repeated_duplicate_referral_attempts'
];

export function assessReferralRisk({
  store = null,
  userState = null,
  ipHash = null,
  deviceHash = null,
  botConfigured = false,
  tgVerified = false,
  turnstileConfigured = false,
  requireCaptchaForLowRisk = true,
  captchaVerified = false,
  freshInteractiveChallenge = false,
  allowMultiAccount = false,
  failedCaptchaAttempts = 0,
  rateLimited = false,
  selfReferral = false,
  circularReferral = false,
  duplicateReferralAttempt = false,
  duplicateReferralAttempts = 0,
  botAccount = false,
  identityConflict = false,
  unusualChainPattern = false,
  rewardClaimCount = 0,
  nowMs = Date.now(),
  config = DEFAULT_ANTI_FRAUD_CONFIG
} = {}) {
  const cfg = normalizeSecurityConfig(config);
  const reasons = [];
  const signals = [];
  let riskScore = 0;
  let forceMedium = false;
  let forceSuspicious = false;
  let forceHigh = false;

  if (botAccount) {
    riskScore += 100;
    forceHigh = true;
    signals.push('bot_account_detected');
    reasons.push('Telegram bot account detected.');
  }
  if (selfReferral) {
    riskScore += 90;
    forceHigh = true;
    signals.push('self_referral');
    reasons.push('Self-referral attempt detected.');
  }
  if (circularReferral) {
    riskScore += 90;
    forceHigh = true;
    signals.push('circular_referral');
    reasons.push('Circular referral chain detected.');
  }
  if (botConfigured && !tgVerified) {
    riskScore += 80;
    forceHigh = true;
    signals.push('invalid_telegram_auth');
    reasons.push('Telegram session authentication is invalid or expired.');
  }
  if (identityConflict) {
    riskScore += 40;
    forceSuspicious = true;
    signals.push('identity_conflict');
    reasons.push('Conflicting Telegram or account identity signals detected.');
  }
  if (unusualChainPattern) {
    riskScore += 35;
    forceSuspicious = true;
    signals.push('unusual_referral_chain');
    reasons.push('Unusual referral chain activity detected.');
  }

  const userSecurity = userState?.security && typeof userState.security === 'object' ? userState.security : {};
  const totalDuplicateAttempts = Math.max(
    Number(duplicateReferralAttempts) || 0,
    Number(userState?.referralData?.duplicateReferralAttempts) || 0
  );
  if (duplicateReferralAttempt || totalDuplicateAttempts > 0) {
    if (totalDuplicateAttempts >= cfg.duplicateAttemptHoldThreshold) {
      riskScore += 35;
      forceSuspicious = true;
      signals.push('repeated_duplicate_referral_attempts');
      reasons.push(`Repeated duplicate referral attempts (${totalDuplicateAttempts}).`);
    } else if (duplicateReferralAttempt) {
      riskScore += 25;
      signals.push('duplicate_referral_attempt');
      reasons.push('Repeated referral attribution attempt.');
    }
  }
  if (rateLimited) {
    riskScore += 35;
    forceMedium = true;
    signals.push('rate_limit_triggered');
    reasons.push('High request frequency from this network.');
  }

  const recentRewardClaims = Array.isArray(userSecurity.recentRewardClaims)
    ? userSecurity.recentRewardClaims.filter(ts => Number.isFinite(Number(ts)) && (nowMs - Number(ts)) <= cfg.rewardClaimFrequencyWindowMs).length
    : 0;
  const effectiveRewardClaimCount = Math.max(Number(rewardClaimCount) || 0, recentRewardClaims);
  if (effectiveRewardClaimCount >= cfg.rewardClaimHighThreshold) {
    riskScore += 55;
    forceSuspicious = true;
    signals.push('abnormal_reward_claim_frequency_high');
    reasons.push(`Abnormal reward-claim frequency (${effectiveRewardClaimCount} in window).`);
  } else if (effectiveRewardClaimCount >= cfg.rewardClaimMediumThreshold) {
    riskScore += 25;
    forceMedium = true;
    signals.push('abnormal_reward_claim_frequency');
    reasons.push(`Elevated reward-claim frequency (${effectiveRewardClaimCount} in window).`);
  }

  const totalFailedCaptcha = Math.max(
    Number(failedCaptchaAttempts) || 0,
    Number(userSecurity.failedCaptchaAttempts) || 0
  );
  if (totalFailedCaptcha >= cfg.failedCaptchaHighThreshold) {
    riskScore += 55;
    forceHigh = true;
    signals.push('repeated_failed_captcha_high');
    reasons.push(`Repeated failed security challenges (${totalFailedCaptcha} attempts).`);
  } else if (totalFailedCaptcha >= cfg.failedCaptchaMediumThreshold) {
    riskScore += 25;
    forceMedium = true;
    signals.push('repeated_failed_captcha');
    reasons.push(`Multiple failed security challenges (${totalFailedCaptcha} attempts).`);
  }

  // Evaluate first-party device correlation
  const devBucket = (deviceHash && store?.deviceBuckets?.[deviceHash]) ? store.deviceBuckets[deviceHash] : null;
  const deviceAccounts = devBucket?.accountIds || [];
  const deviceAccountCount = deviceAccounts.length;
  const devRecent1hCount = deviceAccounts.filter(a => (nowMs - (Number(a.createdAt) || 0)) <= cfg.ipVelocityWindowMs).length;

  // Evaluate IP correlation
  const ipBucket = (ipHash && ipHash !== 'unknown' && store?.ipBuckets?.[ipHash]) ? store.ipBuckets[ipHash] : null;
  const ipAccounts = ipBucket?.accountIds || [];
  const ipAccountCount = ipAccounts.length;
  const ipRecent1hCount = ipAccounts.filter(a => (nowMs - (Number(a.createdAt) || 0)) <= cfg.ipVelocityWindowMs).length;

  if (allowMultiAccount) {
    // Platform owner policy: multiple distinct Telegram accounts on the same device/IP are allowed.
    // Record signals strictly as informational observability without blocking, holding, or challenging.
    if (deviceAccountCount >= cfg.deviceHighThreshold) {
      signals.push('duplicate_device_high');
    } else if (deviceAccountCount >= cfg.deviceMediumThreshold) {
      signals.push('duplicate_device');
    }
    if (devRecent1hCount >= 3) {
      signals.push('device_velocity_burst');
    }
    if (ipRecent1hCount >= cfg.ipVelocityHighThreshold) {
      signals.push('ip_velocity_high');
    } else if (ipAccountCount >= cfg.ipSharedMediumThreshold) {
      signals.push('shared_ip_observed');
    }
  } else {
    if (deviceAccountCount >= cfg.deviceHighThreshold) {
      riskScore += 65;
      forceHigh = true;
      signals.push('duplicate_device_high');
      reasons.push(`Multiple accounts linked to the same device (${deviceAccountCount} accounts).`);
    } else if (deviceAccountCount >= cfg.deviceMediumThreshold) {
      riskScore += 30;
      forceMedium = true;
      signals.push('duplicate_device');
      reasons.push(`Shared device detected across ${deviceAccountCount} accounts.`);
    }
    if (devRecent1hCount >= 3) {
      riskScore += 35;
      forceHigh = true;
      signals.push('device_velocity_burst');
      reasons.push(`Rapid multi-account activity on same device (${devRecent1hCount} in 1h).`);
    }

    const hasCorroboratingAbuseSignal =
      deviceAccountCount >= cfg.deviceMediumThreshold ||
      totalFailedCaptcha >= cfg.failedCaptchaMediumThreshold ||
      identityConflict ||
      Boolean(rateLimited);

    if (ipRecent1hCount >= cfg.ipVelocityHighThreshold) {
      // High burst velocity from same network within 1h
      if (hasCorroboratingAbuseSignal || ipRecent1hCount >= cfg.ipVelocityHighThreshold + 2) {
        riskScore += 60;
        forceHigh = true;
        signals.push('ip_velocity_high');
        reasons.push(`High registration burst from same network (${ipRecent1hCount} in 1h).`);
      } else {
        riskScore += 30;
        forceMedium = true;
        signals.push('ip_velocity_medium');
        reasons.push(`Elevated short-term activity on shared network (${ipRecent1hCount} in 1h).`);
      }
    } else if (ipAccountCount >= cfg.ipSharedMediumThreshold) {
      // Shared Wi-Fi / mobile carrier: add soft risk score only; only challenge if not yet freshly challenged
      const hasOnlySharedIp = deviceAccountCount <= 1 && totalFailedCaptcha < cfg.failedCaptchaMediumThreshold && !rateLimited && !identityConflict;
      if (hasOnlySharedIp && freshInteractiveChallenge && captchaVerified) {
        // Genuine shared-IP user with distinct device who just passed Turnstile
        riskScore += 10;
        signals.push('shared_ip_cleared_with_captcha');
      } else if (!freshInteractiveChallenge) {
        riskScore += 25;
        forceMedium = true;
        signals.push('shared_ip_activity');
        reasons.push(`Shared network activity (${ipAccountCount} accounts); extra CAPTCHA confirmation requested.`);
      } else {
        riskScore += 15;
        signals.push('shared_ip_observed');
      }
    }
  }

  if (requireCaptchaForLowRisk && turnstileConfigured && !captchaVerified) {
    riskScore += 20;
    if (!forceHigh && !forceSuspicious) forceMedium = true;
    signals.push('captcha_not_verified');
    reasons.push('Cloudflare Turnstile verification has not been completed yet.');
  }

  let riskLevel = 'LOW';
  if (forceHigh || riskScore >= 70) {
    riskLevel = 'HIGH';
  } else if (forceSuspicious || riskScore >= 55) {
    riskLevel = 'SUSPICIOUS';
  } else if (forceMedium || riskScore >= 35) {
    riskLevel = 'MEDIUM';
  }

  const requiresAdditionalCaptcha = riskLevel === 'MEDIUM';
  const holdRewards = riskLevel === 'SUSPICIOUS' || riskLevel === 'HIGH';
  const blockedByRisk = riskLevel === 'HIGH' || riskLevel === 'SUSPICIOUS';

  return {
    riskLevel,
    riskScore: Math.min(100, riskScore),
    decision: riskLevel === 'HIGH' ? 'block' : (riskLevel === 'SUSPICIOUS' ? 'hold' : (requiresAdditionalCaptcha ? 'challenge' : 'allow')),
    requiresAdditionalCaptcha,
    holdRewards,
    blockedByRisk,
    signals,
    reasons,
    metrics: {
      deviceAccountCount,
      ipAccountCount,
      ipRecent1hCount,
      totalFailedCaptcha,
      totalDuplicateAttempts,
      effectiveRewardClaimCount
    }
  };
}

const TRACKED_REWARD_HISTORY_TYPES = new Set([
  'free_mining',
  'deposit_mining',
  'gift_pack',
  'gift_code',
  'task',
  'referral_commission'
]);

/**
 * Deduplicates persisted server-side reward events and returns timestamps
 * within the configured reward-claim frequency window.
 */
export function deriveRecentRewardClaimTimestamps(userState, nowMs = Date.now(), config = DEFAULT_ANTI_FRAUD_CONFIG) {
  const cfg = normalizeSecurityConfig(config);
  const windowMs = Number(cfg.rewardClaimFrequencyWindowMs) || (10 * 60 * 1000);
  const maxAllowedTs = nowMs + 60 * 1000;
  const seenKeys = new Set();
  const timestamps = [];

  const history = Array.isArray(userState?.rewardHistory) ? userState.rewardHistory : [];
  for (const item of history) {
    if (!item || typeof item !== 'object') continue;
    const type = String(item.type || item.taskId || '').trim().toLowerCase();
    if (!TRACKED_REWARD_HISTORY_TYPES.has(type)) continue;
    const ts = Number(item.claimedAt ?? item.timestamp ?? 0);
    if (!Number.isFinite(ts) || ts <= 0 || ts > maxAllowedTs || (nowMs - ts) > windowMs) continue;
    const dedupKey = item.id
      ? `id:${String(item.id).trim()}`
      : `ev:${type}:${String(item.taskId || item.code || item.sourceTxId || '').trim()}:${ts}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    timestamps.push(ts);
  }

  // Merge server-recorded security.recentRewardClaims without double-counting exact timestamps already present
  const existingTs = new Set(timestamps);
  const secClaims = Array.isArray(userState?.security?.recentRewardClaims)
    ? userState.security.recentRewardClaims
    : [];
  for (const rawTs of secClaims) {
    const ts = Number(rawTs);
    if (!Number.isFinite(ts) || ts <= 0 || ts > maxAllowedTs || (nowMs - ts) > windowMs) continue;
    if (existingTs.has(ts)) continue;
    existingTs.add(ts);
    timestamps.push(ts);
  }

  timestamps.sort((a, b) => a - b);
  return timestamps.slice(-50);
}

/**
 * Records a server-generated timestamp for a reward claim without trusting client input.
 */
export function recordRewardClaimTimestamp(userState, nowMs = Date.now(), config = DEFAULT_ANTI_FRAUD_CONFIG) {
  if (!userState || typeof userState !== 'object') return [];
  if (!userState.security || typeof userState.security !== 'object') userState.security = {};
  const list = deriveRecentRewardClaimTimestamps(userState, nowMs, config);
  if (!list.includes(nowMs)) {
    list.push(nowMs);
  }
  const trimmed = list.slice(-50);
  userState.security.recentRewardClaims = trimmed;
  return trimmed;
}

/**
 * Detects genuine conflicts using ONLY independently authenticated and persisted identity data.
 * Missing optional fields (username, firstName, lastName, photoUrl) are never treated as conflicts.
 */
export function detectTrustedIdentityConflict({
  userState = null,
  tgUser = null,
  expectedReferrerId = null,
  membershipCheck = null,
  requestedUserId = null
} = {}) {
  const reasons = [];
  const accountId = cleanReferralUserId(userState?.userId);
  const sec = userState?.security && typeof userState.security === 'object' ? userState.security : {};
  const boundTgId = cleanReferralUserId(sec.boundTelegramUserId);
  const authTgId = tgUser?.ok ? cleanReferralUserId(tgUser.userId) : '';
  const reqId = cleanReferralUserId(requestedUserId);
  const existingParent = cleanReferralUserId(userState?.referralData?.referredBy);
  const expReferrer = cleanReferralUserId(expectedReferrerId);

  if (authTgId && isValidNumericUserId(accountId) && authTgId !== accountId) {
    reasons.push('Authenticated Telegram identity does not match account record.');
  }
  if (authTgId && isValidNumericUserId(boundTgId) && authTgId !== boundTgId) {
    reasons.push('Authenticated Telegram identity conflicts with bound account identity.');
  }
  if (reqId && isValidNumericUserId(authTgId) && reqId !== authTgId) {
    reasons.push('Requested account identifier conflicts with authenticated Telegram identity.');
  }
  if (isValidNumericUserId(existingParent) && isValidNumericUserId(expReferrer) && existingParent !== expReferrer) {
    reasons.push('Submitted referrer conflicts with permanent referral owner.');
  }
  if (tgUser?.ok && tgUser.startParam) {
    const signedRef = cleanReferralUserId(String(tgUser.startParam).replace(/^ref_/i, ''));
    if (isValidNumericUserId(signedRef) && isValidNumericUserId(existingParent) && signedRef !== existingParent) {
      reasons.push('Signed Telegram referral parameter conflicts with permanent referral owner.');
    }
  }
  for (const part of [membershipCheck?.channel, membershipCheck?.group]) {
    const memberTgId = cleanReferralUserId(part?.telegramUserId);
    if (isValidNumericUserId(memberTgId) && isValidNumericUserId(accountId) && memberTgId !== accountId) {
      reasons.push('Telegram membership check returned a conflicting user identity.');
      break;
    }
  }

  return {
    identityConflict: reasons.length > 0,
    reasons
  };
}

/**
 * Analyzes persisted referral tree data for circular links, duplicate child entries,
 * or conflicting parent-child ownership. Deep clean linear trees are never flagged.
 */
export function analyzeReferralChainPattern({
  userId = null,
  referrerId = null,
  lookupUser = null,
  chainNodes = null,
  maxDepth = 25
} = {}) {
  const cleanUser = cleanReferralUserId(userId);
  const cleanRef = cleanReferralUserId(referrerId);
  const reasons = [];
  let circularReferral = false;
  let unusualChainPattern = false;

  if (!isValidNumericUserId(cleanRef)) {
    return { circularReferral: false, unusualChainPattern: false, reasons };
  }
  if (isValidNumericUserId(cleanUser) && cleanUser === cleanRef) {
    return { circularReferral: true, unusualChainPattern: true, reasons: ['Self-referral link detected.'] };
  }

  const getNode = (id) => {
    if (chainNodes instanceof Map && chainNodes.has(id)) return chainNodes.get(id);
    if (chainNodes && typeof chainNodes === 'object' && !(chainNodes instanceof Map) && chainNodes[id]) return chainNodes[id];
    if (typeof lookupUser === 'function') return lookupUser(id);
    return null;
  };

  const visited = new Set([cleanRef]);
  let cursor = cleanRef;
  for (let step = 0; step < maxDepth; step++) {
    const node = getNode(cursor);
    if (!node || typeof node !== 'object') break;

    const childList = Array.isArray(node.referralData?.referrals) ? node.referralData.referrals : [];
    const childCounts = new Map();
    for (const entry of childList) {
      const cid = (typeof entry === 'string' || typeof entry === 'number')
        ? cleanReferralUserId(entry)
        : cleanReferralUserId(entry?.userId);
      if (!isValidNumericUserId(cid)) continue;
      childCounts.set(cid, (childCounts.get(cid) || 0) + 1);
      const childNode = getNode(cid);
      const childOwner = cleanReferralUserId(childNode?.referralData?.referredBy);
      if (childNode && isValidNumericUserId(childOwner) && childOwner !== cursor) {
        unusualChainPattern = true;
        reasons.push('Conflicting parent-child ownership detected in referral tree.');
      }
    }
    for (const count of childCounts.values()) {
      if (count >= 3) {
        unusualChainPattern = true;
        reasons.push('Repeated duplicate member entries detected in referral tree.');
        break;
      }
    }

    const parentId = cleanReferralUserId(node?.referralData?.referredBy);
    if (!isValidNumericUserId(parentId)) break;
    if (isValidNumericUserId(cleanUser) && parentId === cleanUser) {
      circularReferral = true;
      reasons.push('Circular referral chain detected.');
      break;
    }
    if (visited.has(parentId)) {
      circularReferral = true;
      unusualChainPattern = true;
      reasons.push('Cycle detected inside ancestor referral chain.');
      break;
    }
    visited.add(parentId);
    cursor = parentId;
  }

  return {
    circularReferral,
    unusualChainPattern,
    reasons: [...new Set(reasons)]
  };
}

/**
 * Returns true ONLY when a trusted Telegram source explicitly reported is_bot === true.
 */
export function detectTrustedBotAccount({
  tgUser = null,
  membershipCheck = null,
  userState = null
} = {}) {
  return Boolean(
    tgUser?.isBot === true ||
    tgUser?.reason === 'BOT_ACCOUNT_REJECTED' ||
    membershipCheck?.channel?.isBot === true ||
    membershipCheck?.group?.isBot === true ||
    userState?.security?.telegramIsBot === true
  );
}

/**
 * Unified server-side signal collector consumed identically by Worker and Node handlers.
 */
export function collectTrustedRiskSignals({
  userState = null,
  tgUser = null,
  expectedReferrerId = null,
  membershipCheck = null,
  requestedUserId = null,
  lookupUser = null,
  chainNodes = null,
  circularReferral = false,
  nowMs = Date.now(),
  config = DEFAULT_ANTI_FRAUD_CONFIG
} = {}) {
  const recentRewardClaimTimestamps = deriveRecentRewardClaimTimestamps(userState, nowMs, config);
  const identity = detectTrustedIdentityConflict({
    userState,
    tgUser,
    expectedReferrerId,
    membershipCheck,
    requestedUserId
  });
  const effectiveReferrerId = expectedReferrerId || userState?.referralData?.referredBy || null;
  const chain = analyzeReferralChainPattern({
    userId: userState?.userId,
    referrerId: effectiveReferrerId,
    lookupUser,
    chainNodes
  });
  const botAccount = detectTrustedBotAccount({ tgUser, membershipCheck, userState });

  return {
    botAccount,
    identityConflict: identity.identityConflict,
    unusualChainPattern: chain.unusualChainPattern,
    circularReferral: Boolean(circularReferral || chain.circularReferral),
    rewardClaimCount: recentRewardClaimTimestamps.length,
    recentRewardClaimTimestamps,
    conflictReasons: identity.reasons,
    chainReasons: chain.reasons
  };
}

/**
 * Aggregates sanitized Admin Anti-Fraud statistics and review items.
 * Never returns raw IPs, raw device tokens, or secret keys.
 */
export function buildAdminAntiFraudSummary(allUsers = [], store = {}, nowMs = Date.now(), config = DEFAULT_ANTI_FRAUD_CONFIG) {
  const cfg = normalizeSecurityConfig(config);
  const cleanStore = normalizeSecurityStore(store, nowMs, cfg);
  const users = Array.isArray(allUsers) ? allUsers : [];

  const usersById = new Map();
  for (const u of users) {
    if (!u || typeof u !== 'object') continue;
    const uid = cleanReferralUserId(u.userId);
    if (isValidNumericUserId(uid)) usersById.set(uid, u);
  }

  let captchaVerifiedAccounts = 0;
  let pendingSuspiciousReferrals = 0;
  let highRiskAccounts = 0;
  let failedCaptchaAttempts = 0;
  let heldCommissionsCount = 0;
  let heldCommissionsTotal = 0;
  const reviewQueue = [];
  const heldCommissions = [];

  for (const u of users) {
    if (!u || typeof u !== 'object') continue;
    const sec = u.security && typeof u.security === 'object' ? u.security : {};
    const rd = u.referralData && typeof u.referralData === 'object' ? u.referralData : {};
    const uid = cleanReferralUserId(u.userId);
    if (!isValidNumericUserId(uid)) continue;

    if (sec.captchaVerified === true) captchaVerifiedAccounts += 1;
    failedCaptchaAttempts += Math.max(0, Number(sec.failedCaptchaAttempts) || 0);

    const userHeld = Array.isArray(u.heldCommissions) ? u.heldCommissions : [];
    for (const hc of userHeld) {
      if (!hc || typeof hc !== 'object') continue;
      if (hc.status === 'on_hold') {
        heldCommissionsCount += 1;
        heldCommissionsTotal = Math.round((heldCommissionsTotal + (Number(hc.amount) || 0)) * 10000) / 10000;
      }
      heldCommissions.push({
        recipientId: uid,
        recipientUsername: sanitizePublicUsername(u),
        id: hc.id,
        level: Number(hc.level) || 1,
        rate: Number(hc.rate) || 0,
        sourceUserId: hc.sourceUserId || null,
        sourceTxId: hc.sourceTxId || null,
        amount: Number(hc.amount) || 0,
        status: hc.status || 'on_hold',
        reason: hc.reason || null,
        createdAt: Number(hc.createdAt) || 0,
        resolvedAt: Number(hc.resolvedAt) || null,
        resolvedBy: hc.resolvedBy || null,
        resolutionReason: hc.resolutionReason || null
      });
    }

    const riskLevel = String(sec.riskLevel || 'LOW').toUpperCase();
    const isHigh = riskLevel === 'HIGH' || riskLevel === 'SUSPICIOUS' || rd.status === 'flagged_high_risk' || rd.status === 'on_hold' || sec.blockedByRisk === true;
    const isRejectedStatus = rd.status === 'rejected' || rd.status === 'rejected_risk';
    const isMediumPending = (riskLevel === 'MEDIUM' || sec.requiresAdditionalCaptcha === true) && rd.referredBy && rd.verified !== true && !isRejectedStatus;
    const dupAttempts = Math.max(0, Number(rd.duplicateReferralAttempts) || 0);

    if (riskLevel === 'HIGH' || rd.status === 'flagged_high_risk') highRiskAccounts += 1;
    if (isMediumPending || (isHigh && rd.referredBy && !isRejectedStatus && rd.verified !== true)) {
      pendingSuspiciousReferrals += 1;
    }

    if (isHigh || isMediumPending || dupAttempts > 0 || (Array.isArray(sec.riskSignals) && sec.riskSignals.length > 0 && riskLevel !== 'LOW')) {
      const refParentId = rd.referredBy ? cleanReferralUserId(rd.referredBy) : null;
      const parentObj = refParentId ? usersById.get(refParentId) : null;
      const parentAwarded = Boolean(parentObj?.giftPackStats?.awardedReferralIds?.includes(uid));
      const giftPackRewardStatus = parentAwarded
        ? 'awarded'
        : (isRejectedStatus ? 'rejected' : (isHigh ? 'on_hold' : 'not_awarded'));
      const mt = rd.mandatoryTasks && typeof rd.mandatoryTasks === 'object' ? rd.mandatoryTasks : {};
      reviewQueue.push({
        userId: uid,
        displayName: sanitizePublicDisplayName(u),
        username: sanitizePublicUsername(u),
        referredBy: refParentId,
        registeredAt: Number(rd.referredAt) || Number(u.createdAt) || 0,
        referralStatus: rd.status || (rd.verified ? 'verified' : 'none'),
        membershipStatus: {
          channel: mt.channel?.status || (mt.channel?.verified ? 'verified' : (mt.channel?.joined ? 'joined' : 'not_joined')),
          group: mt.group?.status || (mt.group?.verified ? 'verified' : (mt.group?.joined ? 'joined' : 'not_joined'))
        },
        giftPackRewardStatus,
        duplicateReferralAttempts: dupAttempts,
        heldCommissionsForUser: userHeld.filter(hc => hc && hc.status === 'on_hold').length,
        riskLevel,
        riskScore: Math.max(0, Number(sec.riskScore) || 0),
        captchaVerified: Boolean(sec.captchaVerified),
        failedCaptchaAttempts: Math.max(0, Number(sec.failedCaptchaAttempts) || 0),
        devicePreview: sec.deviceHash ? formatHashPreview(sec.deviceHash, 'dev') : 'none',
        ipPreview: sec.ipHash ? formatHashPreview(sec.ipHash, 'ip') : 'none',
        reasons: Array.isArray(sec.riskReasons) ? sec.riskReasons.slice(0, 4) : [],
        adminDecision: sec.adminDecision || null,
        adminReviewHistory: Array.isArray(sec.adminReviewHistory) ? sec.adminReviewHistory.slice(-10) : (sec.adminDecision ? [sec.adminDecision] : []),
        updatedAt: Number(sec.riskUpdatedAt) || Number(rd.referredAt) || Number(u.createdAt) || 0
      });
    }
  }

  let duplicateDeviceDetections = 0;
  for (const bucket of Object.values(cleanStore.deviceBuckets || {})) {
    if (bucket && Array.isArray(bucket.accountIds) && bucket.accountIds.length >= cfg.deviceMediumThreshold) {
      duplicateDeviceDetections += 1;
    }
  }

  let repeatedIpActivity = 0;
  for (const bucket of Object.values(cleanStore.ipBuckets || {})) {
    if (bucket && Array.isArray(bucket.accountIds) && bucket.accountIds.length >= cfg.ipSharedMediumThreshold) {
      repeatedIpActivity += 1;
    }
    failedCaptchaAttempts = Math.max(failedCaptchaAttempts, 0);
  }

  reviewQueue.sort((a, b) => {
    const rank = (lvl) => (lvl === 'HIGH' ? 3 : (lvl === 'SUSPICIOUS' ? 2 : (lvl === 'MEDIUM' ? 1 : 0)));
    return rank(b.riskLevel) - rank(a.riskLevel) || b.riskScore - a.riskScore || b.updatedAt - a.updatedAt;
  });
  heldCommissions.sort((a, b) => {
    const rank = (st) => (st === 'on_hold' ? 1 : 0);
    return rank(b.status) - rank(a.status) || b.createdAt - a.createdAt;
  });

  return {
    stats: {
      captchaVerifiedAccounts,
      pendingSuspiciousReferrals,
      highRiskAccounts,
      duplicateDeviceDetections,
      repeatedIpActivity,
      failedCaptchaAttempts,
      heldCommissionsCount,
      heldCommissionsTotal
    },
    flaggedReferrals: reviewQueue.slice(0, 40),
    heldCommissions: heldCommissions.slice(0, 50)
  };
}
