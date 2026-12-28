import { roundUsd, roundBalanceUsd, calculateUserBalances } from './balances.js';
import {
  hasConfirmedTelegramJoin,
  hasCircularReferralAncestor,
  hasQualifyingDeposit,
  MIN_QUALIFYING_DEPOSIT_USDT,
  selectBestReferralEntry,
  upsertReferralMirrorEntry,
  syncAllReferralMirrorEntries
} from './referrals.js';

export const DAILY_GIFT_PACK_LIMIT = 5;
export const DAILY_DEPOSIT_BONUS_PACKS = 1;
export const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
export const MYSTERY_PACK_COLORS = Object.freeze(['blue', 'purple', 'green', 'gold', 'red']);

export function getPackColorForSequence(index = 0) {
  const idx = Math.floor(Number(index) || 0);
  const len = MYSTERY_PACK_COLORS.length;
  return MYSTERY_PACK_COLORS[((idx % len) + len) % len];
}

// Strictly backend-only default hidden probability table (0..99). Never expose to frontend.
export const DEFAULT_GIFT_PACK_PROBABILITIES = Object.freeze({
  betterLuckPct: 60,
  reward001Pct: 30,
  reward002Pct: 10
});

export const DEFAULT_GIFT_PACK_CONFIG = Object.freeze({
  dailyLimit: DAILY_GIFT_PACK_LIMIT,
  probabilities: DEFAULT_GIFT_PACK_PROBABILITIES
});

function roundPct(val) {
  return Math.round((Number(val) + Number.EPSILON) * 100) / 100;
}

export function validateGiftPackConfig(input = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const rawProbs = src.probabilities && typeof src.probabilities === 'object' ? src.probabilities : src;
  const betterLuckPct = Number(rawProbs.betterLuckPct ?? rawProbs.betterLuck ?? DEFAULT_GIFT_PACK_PROBABILITIES.betterLuckPct);
  const reward001Pct = Number(rawProbs.reward001Pct ?? rawProbs.reward001 ?? DEFAULT_GIFT_PACK_PROBABILITIES.reward001Pct);
  const reward002Pct = Number(rawProbs.reward002Pct ?? rawProbs.reward002 ?? DEFAULT_GIFT_PACK_PROBABILITIES.reward002Pct);
  const dailyLimit = src.dailyLimit !== undefined ? parseInt(src.dailyLimit, 10) : DAILY_GIFT_PACK_LIMIT;

  if (!Number.isFinite(dailyLimit) || dailyLimit < 1 || dailyLimit > 50) {
    return { ok: false, error: 'INVALID_DAILY_LIMIT', message: 'Daily gift pack limit must be an integer between 1 and 50.' };
  }

  for (const val of [betterLuckPct, reward001Pct, reward002Pct]) {
    if (!Number.isFinite(val) || val < 0 || val > 100) {
      return { ok: false, error: 'INVALID_PROBABILITY', message: 'Each gift reward probability must be between 0% and 100%.' };
    }
  }

  const rLuck = roundPct(betterLuckPct);
  const r001 = roundPct(reward001Pct);
  const r002 = roundPct(reward002Pct);
  const totalBps = Math.round(rLuck * 100) + Math.round(r001 * 100) + Math.round(r002 * 100);
  if (totalBps !== 10000) {
    const sumDisplay = (totalBps / 100).toFixed(2).replace(/\.00$/, '');
    return {
      ok: false,
      error: 'INVALID_PROBABILITY_SUM',
      message: `Gift reward probabilities must total exactly 100% (currently ${sumDisplay}%).`
    };
  }

  return {
    ok: true,
    config: {
      dailyLimit,
      probabilities: {
        betterLuckPct: rLuck,
        reward001Pct: r001,
        reward002Pct: r002
      }
    }
  };
}

export function normalizeGiftPackConfig(raw = null) {
  const checked = validateGiftPackConfig(raw || {});
  if (checked.ok) return checked.config;
  return {
    dailyLimit: DAILY_GIFT_PACK_LIMIT,
    probabilities: { ...DEFAULT_GIFT_PACK_PROBABILITIES }
  };
}

export function cleanGiftUserId(userId) {
  return String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
}

export function getUtcDateKey(nowMs = Date.now()) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const utcDate = new Date(ts);
  const y = utcDate.getUTCFullYear();
  const m = String(utcDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(utcDate.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getNextUtcMidnightMs(nowMs = Date.now()) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const utcDate = new Date(ts);
  return Date.UTC(
    utcDate.getUTCFullYear(),
    utcDate.getUTCMonth(),
    utcDate.getUTCDate() + 1,
    0,
    0,
    0,
    0
  );
}

export function getDhakaDateKey(nowMs = Date.now()) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const dhakaDate = new Date(ts + DHAKA_OFFSET_MS);
  const y = dhakaDate.getUTCFullYear();
  const m = String(dhakaDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dhakaDate.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getNextDhakaMidnightMs(nowMs = Date.now()) {
  const ts = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const dhakaDate = new Date(ts + DHAKA_OFFSET_MS);
  return Date.UTC(
    dhakaDate.getUTCFullYear(),
    dhakaDate.getUTCMonth(),
    dhakaDate.getUTCDate() + 1,
    0,
    0,
    0,
    0
  ) - DHAKA_OFFSET_MS;
}

export function secureRandomInt(maxExclusive) {
  const max = Math.floor(Number(maxExclusive));
  if (!Number.isFinite(max) || max <= 0 || max > 0xffffffff) {
    throw new Error('INVALID_RNG_BOUND');
  }
  const cryptoApi = globalThis.crypto;
  if (!cryptoApi || typeof cryptoApi.getRandomValues !== 'function') {
    throw new Error('SECURE_CRYPTO_UNAVAILABLE');
  }
  const limit = Math.floor(0x100000000 / max) * max;
  const buf = new Uint32Array(1);
  let val = 0;
  do {
    cryptoApi.getRandomValues(buf);
    val = buf[0];
  } while (val >= limit);
  return val % max;
}

export function rollHiddenGiftOutcome(rngFn = secureRandomInt, giftPackConfig = null) {
  const activeCfg = normalizeGiftPackConfig(giftPackConfig);
  const probs = activeCfg.probabilities;
  const intOnly =
    Number.isInteger(probs.reward001Pct) &&
    Number.isInteger(probs.reward002Pct) &&
    Number.isInteger(probs.betterLuckPct);

  if (intOnly) {
    const roll = rngFn(100);
    if (!Number.isInteger(roll) || roll < 0 || roll >= 100) {
      throw new Error('INVALID_RNG_ROLL');
    }
    const cut1 = probs.reward001Pct;
    const cut2 = cut1 + probs.reward002Pct;
    if (roll < cut1) {
      return { outcome: 'reward', amount: 0.01, label: '+$0.01 USDT' };
    }
    if (roll < cut2) {
      return { outcome: 'reward', amount: 0.02, label: '+$0.02 USDT' };
    }
    return { outcome: 'better_luck', amount: 0, label: 'Better Luck Next Time' };
  }

  const rollBps = rngFn(10000);
  if (!Number.isInteger(rollBps) || rollBps < 0 || rollBps >= 10000) {
    throw new Error('INVALID_RNG_ROLL');
  }
  const cut1Bps = Math.round(probs.reward001Pct * 100);
  const cut2Bps = cut1Bps + Math.round(probs.reward002Pct * 100);
  if (rollBps < cut1Bps) {
    return { outcome: 'reward', amount: 0.01, label: '+$0.01 USDT' };
  }
  if (rollBps < cut2Bps) {
    return { outcome: 'reward', amount: 0.02, label: '+$0.02 USDT' };
  }
  return { outcome: 'better_luck', amount: 0, label: 'Better Luck Next Time' };
}

export function normalizeGiftPackState(rawData = {}) {
  const rawStats = rawData?.giftPackStats && typeof rawData.giftPackStats === 'object'
    ? rawData.giftPackStats
    : {};
  const availablePacks = Math.max(
    0,
    typeof rawData?.giftPacksAvailable === 'number'
      ? Math.floor(rawData.giftPacksAvailable)
      : (parseInt(rawData?.giftPacksAvailable, 10) || 0)
  );
  const awardedReferralIds = Array.isArray(rawStats.awardedReferralIds)
    ? [...new Set(rawStats.awardedReferralIds.map(id => cleanGiftUserId(id)).filter(id => /^\d+$/.test(id)))]
    : [];
  const welcomeGrantId = typeof rawStats.welcomePackGrantId === 'string' && rawStats.welcomePackGrantId.trim()
    ? rawStats.welcomePackGrantId.trim()
    : (typeof rawData?.welcomePackGrantId === 'string' && rawData.welcomePackGrantId.trim()
        ? rawData.welcomePackGrantId.trim()
        : null);
  const welcomePackGranted = Boolean(
    rawStats.welcomePackGranted === true ||
    rawData?.welcomePackGranted === true ||
    welcomeGrantId
  );
  const welcomePackGrantedAt = typeof rawStats.welcomePackGrantedAt === 'number' && rawStats.welcomePackGrantedAt > 0
    ? rawStats.welcomePackGrantedAt
    : (typeof rawData?.welcomePackGrantedAt === 'number' && rawData.welcomePackGrantedAt > 0
        ? rawData.welcomePackGrantedAt
        : null);
  const claimedOpeningIds = Array.isArray(rawStats.claimedOpeningIds)
    ? [...new Set(rawStats.claimedOpeningIds.map(id => String(id || '').trim()).filter(Boolean))].slice(-200)
    : [];
  const rewardHistoryIds = new Set(
    Array.isArray(rawData?.rewardHistory)
      ? rawData.rewardHistory
          .filter(item => item && item.type === 'gift_pack' && item.id && item.claimed !== false && Number(item.amount) > 0)
          .map(item => String(item.id))
      : []
  );

  let pendingReward = null;
  if (
    rawStats.pendingReward &&
    typeof rawStats.pendingReward === 'object' &&
    rawStats.pendingReward.claimed !== true
  ) {
    const pId = String(rawStats.pendingReward.openingId || '').trim();
    const pAmount = roundUsd(rawStats.pendingReward.reward ?? rawStats.pendingReward.amount ?? 0);
    if (pId && pAmount > 0 && !claimedOpeningIds.includes(pId) && !rewardHistoryIds.has(pId)) {
      pendingReward = {
        openingId: pId,
        outcome: 'reward',
        reward: pAmount,
        label: String(rawStats.pendingReward.label || `+$${pAmount.toFixed(2)} USDT`),
        packColor: MYSTERY_PACK_COLORS.includes(rawStats.pendingReward.packColor)
          ? rawStats.pendingReward.packColor
          : getPackColorForSequence(rawStats.pendingReward.packIndex || 0),
        packIndex: Number.isInteger(rawStats.pendingReward.packIndex) && rawStats.pendingReward.packIndex >= 0
          ? rawStats.pendingReward.packIndex
          : 0,
        openedAt: Number(rawStats.pendingReward.openedAt) || 0,
        dhakaDate: typeof rawStats.pendingReward.dhakaDate === 'string' ? rawStats.pendingReward.dhakaDate : '',
        utcDate: typeof rawStats.pendingReward.utcDate === 'string' ? rawStats.pendingReward.utcDate : '',
        claimed: false
      };
    }
  }

  const recentHistory = Array.isArray(rawStats.recentHistory)
    ? rawStats.recentHistory
        .filter(item => item && typeof item === 'object')
        .slice(0, 50)
        .map(item => {
          const itemId = String(item.id || '');
          const isReward = item.outcome === 'reward' && roundUsd(item.amount || 0) > 0;
          const isPending = Boolean(pendingReward && pendingReward.openingId === itemId);
          return {
            id: itemId,
            outcome: item.outcome === 'reward' ? 'reward' : 'better_luck',
            amount: roundUsd(item.amount || 0),
            label: String(item.label || (Number(item.amount) > 0 ? `+$${roundUsd(item.amount).toFixed(2)} USDT` : 'Better Luck Next Time')),
            packColor: MYSTERY_PACK_COLORS.includes(item.packColor) ? item.packColor : null,
            packIndex: Number.isInteger(item.packIndex) && item.packIndex >= 0 ? item.packIndex : null,
            claimed: isReward ? (typeof item.claimed === 'boolean' ? item.claimed : !isPending) : false,
            claimedAt: Number(item.claimedAt) || 0,
            openedAt: Number(item.openedAt) || 0,
            dhakaDate: typeof item.dhakaDate === 'string' ? item.dhakaDate : '',
            utcDate: typeof item.utcDate === 'string' ? item.utcDate : ''
          };
        })
    : [];

  return {
    giftPacksAvailable: availablePacks,
    welcomePackGranted,
    giftPackStats: {
      totalAwarded: Math.max(0, parseInt(rawStats.totalAwarded, 10) || 0),
      totalOpened: Math.max(0, parseInt(rawStats.totalOpened, 10) || 0),
      totalWonUsd: roundUsd(typeof rawStats.totalWonUsd === 'number' ? rawStats.totalWonUsd : (parseFloat(rawStats.totalWonUsd) || 0)),
      awardedReferralIds,
      claimedOpeningIds,
      pendingReward,
      welcomePackGranted,
      welcomePackGrantedAt,
      welcomePackGrantId: welcomeGrantId,
      dailyDepositBonusDate: typeof rawStats.dailyDepositBonusDate === 'string' && rawStats.dailyDepositBonusDate ? rawStats.dailyDepositBonusDate : null,
      dailyDepositBonusCount: Math.max(0, parseInt(rawStats.dailyDepositBonusCount, 10) || 0),
      dailyDepositBonusGrantedAt: typeof rawStats.dailyDepositBonusGrantedAt === 'number' && rawStats.dailyDepositBonusGrantedAt > 0 ? rawStats.dailyDepositBonusGrantedAt : null,
      dailyOpenUtcDate: typeof rawStats.dailyOpenUtcDate === 'string' && rawStats.dailyOpenUtcDate ? rawStats.dailyOpenUtcDate : null,
      dailyOpenDate: typeof rawStats.dailyOpenDate === 'string' ? rawStats.dailyOpenDate : null,
      dailyOpenCount: Math.max(0, parseInt(rawStats.dailyOpenCount, 10) || 0),
      lastOpenedAt: typeof rawStats.lastOpenedAt === 'number' && rawStats.lastOpenedAt > 0 ? rawStats.lastOpenedAt : null,
      recentHistory
    }
  };
}

export function ensureGiftPackFields(state) {
  const normalized = normalizeGiftPackState(state);
  state.giftPacksAvailable = normalized.giftPacksAvailable;
  state.welcomePackGranted = normalized.welcomePackGranted;
  state.giftPackStats = normalized.giftPackStats;
  if (!state.referralData || typeof state.referralData !== 'object') {
    state.referralData = { referredBy: null, referrals: [] };
  }
  if (!Array.isArray(state.referralData.referrals)) {
    state.referralData.referrals = [];
  }
  return state;
}

export function ensureWelcomePackGranted(state, options = {}) {
  if (!state || typeof state !== 'object') {
    return { ok: false, granted: false, alreadyGranted: false, error: 'USER_NOT_FOUND' };
  }
  ensureGiftPackFields(state);

  if (
    state.giftPackStats.welcomePackGranted === true ||
    state.welcomePackGranted === true ||
    Boolean(state.giftPackStats.welcomePackGrantId)
  ) {
    state.giftPackStats.welcomePackGranted = true;
    state.welcomePackGranted = true;
    if (!state.giftPackStats.welcomePackGrantId) {
      const cleanId = cleanGiftUserId(state.userId);
      if (cleanId) state.giftPackStats.welcomePackGrantId = `WELCOME_${cleanId}`;
    }
    return {
      ok: true,
      granted: false,
      alreadyGranted: true,
      grantId: state.giftPackStats.welcomePackGrantId,
      availablePacks: state.giftPacksAvailable
    };
  }

  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const cleanId = cleanGiftUserId(state.userId);
  const grantId = cleanId ? `WELCOME_${cleanId}` : `WELCOME_${now}`;

  state.giftPackStats.welcomePackGranted = true;
  state.giftPackStats.welcomePackGrantedAt = now;
  state.giftPackStats.welcomePackGrantId = grantId;
  state.welcomePackGranted = true;
  state.giftPacksAvailable += 1;
  state.giftPackStats.totalAwarded += 1;

  return {
    ok: true,
    granted: true,
    alreadyGranted: false,
    grantId,
    grantedAt: now,
    availablePacks: state.giftPacksAvailable
  };
}

/**
 * Grants exactly 1 additional daily bonus Gift Pack per UTC day to deposit-qualified users
 * (credited `Locked (120h)` or `Completed` deposit >= $3.00 USDT belonging to this user).
 * Idempotent per UTC date key; never removes previously earned Available Packs.
 * Does NOT increase the hard 5-pack daily opening limit.
 */
export function ensureDailyDepositGiftPackBonus(state, options = {}) {
  if (!state || typeof state !== 'object') {
    return { ok: false, granted: false, alreadyGranted: false, qualified: false, error: 'USER_NOT_FOUND' };
  }
  if (state.status === 'suspended') {
    return { ok: false, granted: false, alreadyGranted: false, qualified: false, error: 'USER_SUSPENDED' };
  }

  ensureGiftPackFields(state);
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const minDeposit = Number.isFinite(Number(options.minDeposit)) && Number(options.minDeposit) > 0
    ? Number(options.minDeposit)
    : MIN_QUALIFYING_DEPOSIT_USDT;
  const utcDate = getUtcDateKey(now);
  const qualified = hasQualifyingDeposit(state, minDeposit);

  if (!qualified) {
    return {
      ok: true,
      granted: false,
      alreadyGranted: false,
      qualified: false,
      utcDate,
      packsAwarded: 0,
      availablePacks: state.giftPacksAvailable
    };
  }

  const cleanId = cleanGiftUserId(state.userId);
  const grantId = cleanId ? `DAILY_DEP_BONUS_${cleanId}_${utcDate}` : `DAILY_DEP_BONUS_${utcDate}`;

  if (state.giftPackStats.dailyDepositBonusDate === utcDate) {
    return {
      ok: true,
      granted: false,
      alreadyGranted: true,
      qualified: true,
      utcDate,
      grantId,
      packsAwarded: 0,
      availablePacks: state.giftPacksAvailable
    };
  }

  state.giftPackStats.dailyDepositBonusDate = utcDate;
  state.giftPackStats.dailyDepositBonusCount = (state.giftPackStats.dailyDepositBonusCount || 0) + 1;
  state.giftPackStats.dailyDepositBonusGrantedAt = now;
  state.giftPacksAvailable += DAILY_DEPOSIT_BONUS_PACKS;
  state.giftPackStats.totalAwarded += DAILY_DEPOSIT_BONUS_PACKS;

  return {
    ok: true,
    granted: true,
    alreadyGranted: false,
    qualified: true,
    utcDate,
    grantId,
    grantedAt: now,
    packsAwarded: DAILY_DEPOSIT_BONUS_PACKS,
    availablePacks: state.giftPacksAvailable
  };
}

function resolveEffectiveDailyOpenUtcDate(stats) {
  if (!stats || typeof stats !== 'object') return null;
  if (typeof stats.dailyOpenUtcDate === 'string' && stats.dailyOpenUtcDate) {
    return stats.dailyOpenUtcDate;
  }
  if (typeof stats.lastOpenedAt === 'number' && stats.lastOpenedAt > 0) {
    return getUtcDateKey(stats.lastOpenedAt);
  }
  return typeof stats.dailyOpenDate === 'string' && stats.dailyOpenDate
    ? stats.dailyOpenDate
    : null;
}

export function getGiftPackStatus(state, nowMs = Date.now(), giftPackConfig = null) {
  const safeNowMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const normalized = normalizeGiftPackState(state);
  const activeCfg = normalizeGiftPackConfig(giftPackConfig);
  const dailyLimit = activeCfg.dailyLimit;
  const utcDate = getUtcDateKey(safeNowMs);
  const nextResetAt = getNextUtcMidnightMs(safeNowMs);
  const resetInMs = Math.max(0, nextResetAt - safeNowMs);
  const resetInSeconds = Math.ceil(resetInMs / 1000);
  const dhakaDate = getDhakaDateKey(safeNowMs);
  const effectiveOpenDate = resolveEffectiveDailyOpenUtcDate(normalized.giftPackStats);
  const isSameDay = effectiveOpenDate === utcDate;
  const openedToday = isSameDay
    ? Math.min(dailyLimit, Math.max(0, normalized.giftPackStats.dailyOpenCount))
    : 0;
  const remainingToday = Math.max(0, dailyLimit - openedToday);
  const availablePacks = normalized.giftPacksAvailable;
  const pendingReward = normalized.giftPackStats.pendingReward;
  const canOpen = availablePacks > 0 && remainingToday > 0 && !pendingReward;
  const limitReached = availablePacks > 0 && remainingToday === 0;
  const currentPackIndex = normalized.giftPackStats.totalOpened;
  const currentPackColor = getPackColorForSequence(currentPackIndex);
  const depositQualified = hasQualifyingDeposit(state, MIN_QUALIFYING_DEPOSIT_USDT);
  const dailyBonusGrantedToday = normalized.giftPackStats.dailyDepositBonusDate === utcDate;

  return {
    availablePacks,
    openedToday,
    dailyLimit,
    remainingToday,
    canOpen,
    limitReached,
    hasPendingReward: Boolean(pendingReward),
    pendingReward,
    welcomePackGranted: normalized.giftPackStats.welcomePackGranted,
    depositQualified,
    dailyBonusGrantedToday,
    dailyBonusPackCount: DAILY_DEPOSIT_BONUS_PACKS,
    currentPackIndex,
    currentPackColor,
    packColorSequence: MYSTERY_PACK_COLORS,
    utcDate,
    resetTimezone: 'UTC',
    bangladeshResetTime: '06:00 AM',
    dhakaDate,
    nextResetAt,
    resetInMs,
    resetInSeconds,
    totalAwarded: normalized.giftPackStats.totalAwarded,
    totalOpened: normalized.giftPackStats.totalOpened,
    totalWonUsd: normalized.giftPackStats.totalWonUsd,
    recentHistory: normalized.giftPackStats.recentHistory.slice(0, 10)
  };
}

export function recordPendingReferralAttribution(referrerState, referredState, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  if (!referrerState || !referredState) {
    return { ok: false, pending: false, verified: false, credited: false, error: 'USER_NOT_FOUND', message: 'Valid referrer and referred accounts are required.' };
  }

  ensureGiftPackFields(referrerState);
  ensureGiftPackFields(referredState);

  const referrerId = cleanGiftUserId(referrerState.userId);
  const referredId = cleanGiftUserId(referredState.userId);

  if (!/^\d+$/.test(referrerId) || !/^\d+$/.test(referredId)) {
    return { ok: false, pending: false, verified: false, credited: false, error: 'INVALID_REFERRAL_USER', message: 'Valid numeric Telegram user IDs are required.' };
  }

  if (referrerId === referredId) {
    return { ok: false, pending: false, verified: false, credited: false, error: 'SELF_REFERRAL', message: 'Self-referrals are not eligible.' };
  }

  if (referrerState.status === 'suspended' || referredState.status === 'suspended') {
    return { ok: false, pending: false, verified: false, credited: false, error: 'SUSPENDED_ACCOUNT', message: 'Suspended accounts cannot participate in referrals.' };
  }

  const existingParent = cleanGiftUserId(referredState.referralData.referredBy);
  if (existingParent && existingParent !== referrerId) {
    referredState.referralData.duplicateReferralAttempts = Math.max(0, Number(referredState.referralData.duplicateReferralAttempts) || 0) + 1;
    referredState.referralData.lastDuplicateAttemptAt = now;
    return {
      ok: false,
      pending: false,
      verified: false,
      credited: false,
      duplicateAttempt: true,
      duplicateReferralAttempts: referredState.referralData.duplicateReferralAttempts,
      error: 'ALREADY_REFERRED',
      message: 'This user was already attributed to a referrer.'
    };
  }

  if (existingParent === referrerId) {
    referredState.referralData.duplicateReferralAttempts = Math.max(0, Number(referredState.referralData.duplicateReferralAttempts) || 0) + 1;
    referredState.referralData.lastDuplicateAttemptAt = now;
    const alreadyVerified = Boolean(
      referredState.referralData.verified === true ||
      (Number(referredState.referralData.verifiedAt) > 0 && referredState.referralData.status !== 'pending')
    );
    upsertReferralMirrorEntry(referrerState, {
      userId: referredId,
      username: referredState.username || null,
      firstName: referredState.firstName || null,
      referredAt: referredState.referralData.referredAt || now,
      verified: false,
      status: 'pending',
      verifiedAt: null,
      packAwarded: false
    }, { pendingOnly: true, preserveTerminal: true, now });
    return {
      ok: true,
      pending: !alreadyVerified,
      alreadyPending: !alreadyVerified,
      alreadyVerified,
      duplicateAttempt: true,
      duplicateReferralAttempts: referredState.referralData.duplicateReferralAttempts,
      verified: alreadyVerified,
      credited: false,
      packsAwarded: 0,
      referrerId,
      referredId,
      mandatoryTasks: referredState.referralData.mandatoryTasks || null,
      message: alreadyVerified
        ? 'Your referral is already verified.'
        : 'Pending referral recorded. Join the official Telegram Channel and Group and tap Verify Membership.'
    };
  }

  if (referrerState.referralData.referredBy && cleanGiftUserId(referrerState.referralData.referredBy) === referredId) {
    return { ok: false, pending: false, verified: false, credited: false, error: 'CIRCULAR_REFERRAL', message: 'Circular referrals are not allowed.' };
  }

  const lookupFn = typeof options.lookupUser === 'function'
    ? options.lookupUser
    : (options.usersMap instanceof Map ? (id) => options.usersMap.get(cleanGiftUserId(id)) : null);
  if (lookupFn && hasCircularReferralAncestor(referrerId, referredId, lookupFn)) {
    return { ok: false, pending: false, verified: false, credited: false, error: 'CIRCULAR_REFERRAL', message: 'Circular referral chains are not allowed.' };
  }

  // Prevent attributing pre-existing active accounts retroactively as fake referrals
  const hasPriorActivity =
    (Array.isArray(referredState.deposits) && referredState.deposits.length > 0) ||
    (Array.isArray(referredState.withdrawals) && referredState.withdrawals.length > 0) ||
    (Array.isArray(referredState.claimedTasks) && referredState.claimedTasks.length > 0) ||
    (Array.isArray(referredState.rewardHistory) && referredState.rewardHistory.length > 0);

  if (hasPriorActivity && !options.allowExistingUser) {
    return {
      ok: false,
      pending: false,
      verified: false,
      credited: false,
      error: 'EXISTING_ACCOUNT',
      message: 'Only newly joined unique users qualify as referrals.'
    };
  }

  referredState.referralData = {
    ...(referredState.referralData || {}),
    referredBy: referrerId,
    referredAt: now,
    verified: false,
    verifiedAt: null,
    status: 'pending',
    commissionEligible: false,
    mandatoryTasks: {
      channel: { status: 'not_joined', joined: false, verified: false, checkedAt: null },
      group: { status: 'not_joined', joined: false, verified: false, checkedAt: null }
    },
    referrals: Array.isArray(referredState.referralData?.referrals) ? referredState.referralData.referrals : []
  };

  upsertReferralMirrorEntry(referrerState, {
    userId: referredId,
    username: referredState.username || null,
    firstName: referredState.firstName || null,
    referredAt: now,
    verified: false,
    status: 'pending',
    verifiedAt: null,
    packAwarded: false
  }, { pendingOnly: true, preserveTerminal: true, now });

  return {
    ok: true,
    pending: true,
    verified: false,
    credited: false,
    packsAwarded: 0,
    referrerId,
    referredId,
    referredAt: now,
    mandatoryTasks: referredState.referralData.mandatoryTasks,
    message: 'Pending referral recorded. Join the official Telegram Channel and Group and tap Verify Membership.'
  };
}

export function verifyAndCreditReferral(referrerState, referredState, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  if (!referrerState || !referredState) {
    return { ok: false, credited: false, error: 'USER_NOT_FOUND', message: 'Valid referrer and referred accounts are required.' };
  }

  ensureGiftPackFields(referrerState);
  ensureGiftPackFields(referredState);

  const referrerId = cleanGiftUserId(referrerState.userId);
  const referredId = cleanGiftUserId(referredState.userId);

  if (!/^\d+$/.test(referrerId) || !/^\d+$/.test(referredId)) {
    return { ok: false, credited: false, error: 'INVALID_REFERRAL_USER', message: 'Valid numeric Telegram user IDs are required.' };
  }

  if (referrerId === referredId) {
    return { ok: false, credited: false, error: 'SELF_REFERRAL', message: 'Self-referrals are not eligible for Gift Packs.' };
  }

  if (referrerState.status === 'suspended' || referredState.status === 'suspended') {
    return { ok: false, credited: false, error: 'SUSPENDED_ACCOUNT', message: 'Suspended accounts cannot verify referrals.' };
  }

  const existingParent = cleanGiftUserId(referredState.referralData.referredBy);
  if (existingParent) {
    const canCompleteSamePending =
      options.completingPendingVerification === true &&
      existingParent === referrerId &&
      referredState.referralData.verified !== true &&
      !(Number(referredState.referralData.verifiedAt) > 0);
    if (!canCompleteSamePending) {
      return {
        ok: false,
        credited: false,
        error: 'ALREADY_REFERRED',
        message: 'This user was already attributed to a referrer.'
      };
    }
  }

  if (referrerState.referralData.referredBy && cleanGiftUserId(referrerState.referralData.referredBy) === referredId) {
    return { ok: false, credited: false, error: 'CIRCULAR_REFERRAL', message: 'Circular referrals are not allowed.' };
  }

  const lookupFn = typeof options.lookupUser === 'function'
    ? options.lookupUser
    : (options.usersMap instanceof Map ? (id) => options.usersMap.get(cleanGiftUserId(id)) : null);
  if (lookupFn && hasCircularReferralAncestor(referrerId, referredId, lookupFn)) {
    return { ok: false, credited: false, error: 'CIRCULAR_REFERRAL', message: 'Circular referral chains are not allowed.' };
  }

  // Prevent attributing pre-existing active accounts retroactively as fake referrals
  // (skipped when completing an already-recorded pending attribution for the same referrer)
  if (options.completingPendingVerification !== true && !options.allowExistingUser) {
    const hasPriorActivity =
      (Array.isArray(referredState.deposits) && referredState.deposits.length > 0) ||
      (Array.isArray(referredState.withdrawals) && referredState.withdrawals.length > 0) ||
      (Array.isArray(referredState.claimedTasks) && referredState.claimedTasks.length > 0) ||
      (Array.isArray(referredState.rewardHistory) && referredState.rewardHistory.length > 0);

    if (hasPriorActivity) {
      return {
        ok: false,
        credited: false,
        error: 'EXISTING_ACCOUNT',
        message: 'Only newly joined unique users qualify as verified referrals.'
      };
    }
  }

  const existingEntryObj = selectBestReferralEntry(referrerState.referralData.referrals, referredId);
  const hasExistingEntry = Boolean(existingEntryObj);
  const isUpgradablePendingEntry = Boolean(
    existingEntryObj &&
    existingEntryObj.verified !== true &&
    existingEntryObj.rejected !== true &&
    existingEntryObj.fake !== true &&
    existingEntryObj.packAwarded !== true &&
    !(Number(existingEntryObj.verifiedAt) > 0) &&
    !/^(rejected|rejected_risk|fake|suspended)$/i.test(String(existingEntryObj.status || '').trim()) &&
    !referrerState.giftPackStats.awardedReferralIds.includes(referredId)
  );

  if ((hasExistingEntry && !isUpgradablePendingEntry) || referrerState.giftPackStats.awardedReferralIds.includes(referredId)) {
    return {
      ok: false,
      credited: false,
      error: 'DUPLICATE_REFERRAL',
      message: 'Referral already verified and credited.'
    };
  }

  // Verified unique referral -> attribute and award exactly 1 Gift Pack
  referredState.referralData.referredBy = referrerId;
  if (!referredState.referralData.referredAt) {
    referredState.referralData.referredAt = now;
  }
  referredState.referralData.verified = true;
  referredState.referralData.status = 'verified';
  referredState.referralData.verifiedAt = now;
  referredState.referralData.commissionEligible = true;
  referredState.referralData.membershipRevokedAt = null;

  upsertReferralMirrorEntry(referrerState, {
    userId: referredId,
    username: referredState.username || existingEntryObj?.username || null,
    firstName: referredState.firstName || existingEntryObj?.firstName || null,
    referredAt: referredState.referralData.referredAt || existingEntryObj?.referredAt || now,
    verified: true,
    status: 'verified',
    verifiedAt: now,
    packAwarded: true,
    commissionEligible: true,
    membershipRevokedAt: null,
    updatedAt: now
  }, { preserveTerminal: false, now });

  const uniqueVerifiedIds = new Set();
  for (const entry of referrerState.referralData.referrals) {
    if (!entry || typeof entry !== 'object') continue;
    const eid = cleanGiftUserId(entry.userId);
    if (!/^\d+$/.test(eid) || eid === referrerId) continue;
    if (entry.verified !== true || entry.rejected === true || entry.fake === true) continue;
    const st = typeof entry.status === 'string' ? entry.status.trim().toLowerCase() : '';
    if (/^(unverified|pending|legacy_unconfirmed|rejected|rejected_risk|flagged_high_risk|on_hold|suspicious|fake|suspended|reverification_required)$/i.test(st)) continue;
    uniqueVerifiedIds.add(eid);
  }
  referrerState.totalReferrals = uniqueVerifiedIds.size;

  referrerState.giftPacksAvailable += 1;
  referrerState.giftPackStats.awardedReferralIds.push(referredId);
  referrerState.giftPackStats.totalAwarded += 1;

  return {
    ok: true,
    credited: true,
    referrerId,
    referredId,
    packsAwarded: 1,
    availablePacks: referrerState.giftPacksAvailable
  };
}

/**
 * Transitions a referred user through mandatory Telegram Channel + Group membership verification.
 * Accepts ONLY server-verified Telegram Bot API results for BOTH destinations.
 */
export function verifyMandatoryReferralMembership(referrerState, referredState, membershipResult = {}, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  if (!referredState || typeof referredState !== 'object') {
    return { ok: false, statusCode: 404, verified: false, error: 'USER_NOT_FOUND', message: 'User account not found.' };
  }

  ensureGiftPackFields(referredState);
  if (referrerState) ensureGiftPackFields(referrerState);

  const referredId = cleanGiftUserId(referredState.userId);
  const existingParent = cleanGiftUserId(referredState.referralData?.referredBy);
  const channelRes = membershipResult?.channel || {};
  const groupRes = membershipResult?.group || {};

  if (channelRes.ok === false || groupRes.ok === false) {
    const failedRes = channelRes.ok === false ? channelRes : groupRes;
    const isConfigOrPerm = failedRes.error === 'CONFIG_ERROR' || failedRes.error === 'BOT_PERMISSION_ERROR';
    return {
      ok: false,
      statusCode: isConfigOrPerm ? 503 : 502,
      verified: false,
      error: failedRes.error || 'TELEGRAM_ERROR',
      message: failedRes.message || 'Unable to verify Telegram membership at this time.',
      details: failedRes.details || null
    };
  }

  const channelJoined = hasConfirmedTelegramJoin({
    joined: channelRes.joined === true,
    status: channelRes.status || (channelRes.joined === true ? 'joined' : 'not_joined'),
    telegramStatus: channelRes.telegramStatus,
    is_member: channelRes.is_member,
    isMember: channelRes.isMember
  });
  const groupJoined = hasConfirmedTelegramJoin({
    joined: groupRes.joined === true,
    status: groupRes.status || (groupRes.joined === true ? 'joined' : 'not_joined'),
    telegramStatus: groupRes.telegramStatus,
    is_member: groupRes.is_member,
    isMember: groupRes.isMember
  });
  if ((channelRes.joined === true && !channelJoined) || (groupRes.joined === true && !groupJoined)) {
    return {
      ok: false,
      statusCode: 502,
      verified: false,
      error: 'TELEGRAM_STATUS_UNCONFIRMED',
      message: 'Authoritative Telegram membership status could not be confirmed. Existing referral state was left unchanged.'
    };
  }
  const bothJoined = channelJoined && groupJoined;

  const prevMt = referredState.referralData?.mandatoryTasks && typeof referredState.referralData.mandatoryTasks === 'object'
    ? referredState.referralData.mandatoryTasks
    : {};
  const prevChTs = Number(prevMt.channel?.checkedAt || prevMt.channel?.lastCheckedAt) || 0;
  const prevGrTs = Number(prevMt.group?.checkedAt || prevMt.group?.lastCheckedAt) || 0;
  const chCheckTs = Number(channelRes.checkedAt || membershipResult?.checkedAt) > 0 ? Number(channelRes.checkedAt || membershipResult?.checkedAt) : now;
  const grCheckTs = Number(groupRes.checkedAt || membershipResult?.checkedAt) > 0 ? Number(groupRes.checkedAt || membershipResult?.checkedAt) : now;
  if (prevChTs > 0 && prevGrTs > 0 && chCheckTs < prevChTs && grCheckTs < prevGrTs) {
    const curVerified = Boolean(
      existingParent &&
      referredState.referralData?.verified === true &&
      referredState.referralData?.status !== 'reverification_required'
    );
    return {
      ok: curVerified,
      skippedStale: true,
      statusCode: 200,
      hasReferrer: Boolean(existingParent),
      verified: curVerified,
      newlyVerified: false,
      alreadyVerified: curVerified,
      reverificationRequired: Boolean(existingParent && referredState.referralData?.status === 'reverification_required'),
      credited: false,
      packsAwarded: 0,
      referrerId: existingParent || null,
      referredId,
      incompleteTasks: [],
      mandatoryTasks: prevMt,
      message: 'A newer authoritative Telegram membership check is already saved.'
    };
  }

  const wasPreviouslyVerified = Boolean(
    existingParent && (
      referredState.referralData.verified === true ||
      Number(referredState.referralData.verifiedAt) > 0
    )
  );

  if (!existingParent) {
    referredState.referralData.mandatoryTasks = {
      channel: {
        status: channelJoined ? 'joined' : 'not_joined',
        joined: channelJoined,
        verified: channelJoined,
        telegramStatus: channelRes.telegramStatus || null,
        ...(channelRes.is_member !== undefined ? { is_member: Boolean(channelRes.is_member) } : (channelRes.isMember !== undefined ? { is_member: Boolean(channelRes.isMember) } : {})),
        checkedAt: now
      },
      group: {
        status: groupJoined ? 'joined' : 'not_joined',
        joined: groupJoined,
        verified: groupJoined,
        telegramStatus: groupRes.telegramStatus || null,
        ...(groupRes.is_member !== undefined ? { is_member: Boolean(groupRes.is_member) } : (groupRes.isMember !== undefined ? { is_member: Boolean(groupRes.isMember) } : {})),
        checkedAt: now
      }
    };
    if (referredState.tasks && typeof referredState.tasks === 'object') {
      if (channelJoined) referredState.tasks.task_channel = { ...(referredState.tasks.task_channel || {}), verified: true };
      if (groupJoined) referredState.tasks.task_group = { ...(referredState.tasks.task_group || {}), verified: true };
    }
    return {
      ok: bothJoined,
      statusCode: bothJoined ? 200 : 403,
      hasReferrer: false,
      verified: false,
      credited: false,
      packsAwarded: 0,
      incompleteTasks: [...(channelJoined ? [] : ['channel']), ...(groupJoined ? [] : ['group'])],
      ...(bothJoined ? {} : { error: 'MEMBERSHIP_INCOMPLETE' }),
      mandatoryTasks: referredState.referralData.mandatoryTasks,
      message: bothJoined
        ? 'Telegram Channel and Group membership verified.'
        : (!channelJoined && !groupJoined
            ? 'Please join both the official Zenivora Telegram Channel and Telegram Group.'
            : (!channelJoined
                ? 'Telegram Group joined, but you have not joined the official Zenivora Telegram Channel yet.'
                : 'Telegram Channel joined, but you have not joined the official Zenivora Telegram Group yet.'))
    };
  }

  if (!bothJoined) {
    const incompleteTasks = [];
    if (!channelJoined) incompleteTasks.push('channel');
    if (!groupJoined) incompleteTasks.push('group');

    referredState.referralData.mandatoryTasks = {
      channel: {
        status: channelJoined ? 'joined' : 'not_joined',
        joined: channelJoined,
        verified: false,
        telegramStatus: channelRes.telegramStatus || null,
        ...(channelRes.is_member !== undefined ? { is_member: Boolean(channelRes.is_member) } : (channelRes.isMember !== undefined ? { is_member: Boolean(channelRes.isMember) } : {})),
        checkedAt: now
      },
      group: {
        status: groupJoined ? 'joined' : 'not_joined',
        joined: groupJoined,
        verified: false,
        telegramStatus: groupRes.telegramStatus || null,
        ...(groupRes.is_member !== undefined ? { is_member: Boolean(groupRes.is_member) } : (groupRes.isMember !== undefined ? { is_member: Boolean(groupRes.isMember) } : {})),
        checkedAt: now
      }
    };

    if (wasPreviouslyVerified) {
      // Non-destructive Leave Policy: preserve historical verifiedAt & referral records,
      // never reverse past rewards, and pause future commission eligibility until re-verified.
      referredState.referralData.status = 'reverification_required';
      referredState.referralData.commissionEligible = false;
      referredState.referralData.membershipRevokedAt = referredState.referralData.membershipRevokedAt || now;
      if (referrerState && cleanGiftUserId(referrerState.userId) === existingParent) {
        syncAllReferralMirrorEntries(referrerState, referredId, {
          verified: Boolean(referredState.referralData.verified),
          status: 'reverification_required',
          commissionEligible: false,
          membershipRevokedAt: referredState.referralData.membershipRevokedAt,
          updatedAt: now
        });
      }
    } else {
      referredState.referralData.verified = false;
      referredState.referralData.verifiedAt = null;
      referredState.referralData.status = 'pending';
      referredState.referralData.commissionEligible = false;
    }

    let message;
    if (!channelJoined && !groupJoined) {
      message = 'Please join both the official Zenivora Telegram Channel and Telegram Group, then tap Verify Membership.';
    } else if (!channelJoined) {
      message = 'Telegram Group joined, but Telegram Channel is not joined yet. Please join the official channel and verify again.';
    } else {
      message = 'Telegram Channel joined, but Telegram Group is not joined yet. Please join the official group and verify again.';
    }

    return {
      ok: false,
      statusCode: 403,
      hasReferrer: true,
      verified: false,
      reverificationRequired: wasPreviouslyVerified,
      credited: false,
      packsAwarded: 0,
      referrerId: existingParent,
      referredId,
      incompleteTasks,
      mandatoryTasks: referredState.referralData.mandatoryTasks,
      message,
      error: 'MEMBERSHIP_INCOMPLETE'
    };
  }

  // BOTH Telegram Channel and Group verified via official Bot API!
  referredState.referralData.mandatoryTasks = {
    channel: {
      status: 'verified',
      joined: true,
      verified: true,
      telegramStatus: channelRes.telegramStatus || 'member',
      source: 'telegram_bot_api',
      ...(channelRes.is_member !== undefined ? { is_member: Boolean(channelRes.is_member) } : (channelRes.isMember !== undefined ? { is_member: Boolean(channelRes.isMember) } : {})),
      checkedAt: now
    },
    group: {
      status: 'verified',
      joined: true,
      verified: true,
      telegramStatus: groupRes.telegramStatus || 'member',
      source: 'telegram_bot_api',
      ...(groupRes.is_member !== undefined ? { is_member: Boolean(groupRes.is_member) } : (groupRes.isMember !== undefined ? { is_member: Boolean(groupRes.isMember) } : {})),
      checkedAt: now
    }
  };
  if (!referredState.tasks || typeof referredState.tasks !== 'object') {
    referredState.tasks = {};
  }
  referredState.tasks.task_channel = { ...(referredState.tasks.task_channel || {}), verified: true, claimed: Boolean(referredState.tasks.task_channel?.claimed) };
  referredState.tasks.task_group = { ...(referredState.tasks.task_group || {}), verified: true, claimed: Boolean(referredState.tasks.task_group?.claimed) };

  if (wasPreviouslyVerified) {
    // Already verified previously -> idempotent return (restore commission eligibility if rejoining; NEVER duplicate Gift Packs/counts)
    referredState.referralData.verified = true;
    referredState.referralData.status = 'verified';
    referredState.referralData.commissionEligible = true;
    referredState.referralData.membershipRevokedAt = null;
    if (!referredState.referralData.verifiedAt) {
      referredState.referralData.verifiedAt = now;
    }
    if (referrerState && cleanGiftUserId(referrerState.userId) === existingParent) {
      const syncRes = syncAllReferralMirrorEntries(referrerState, referredId, {
        verified: true,
        status: 'verified',
        verifiedAt: referredState.referralData.verifiedAt,
        commissionEligible: true,
        membershipRevokedAt: null,
        updatedAt: now
      });
      if (!syncRes.found) {
        upsertReferralMirrorEntry(referrerState, {
          userId: referredId,
          username: referredState.username || null,
          firstName: referredState.firstName || null,
          referredAt: referredState.referralData.referredAt || referredState.referralData.verifiedAt || now,
          verified: true,
          status: 'verified',
          verifiedAt: referredState.referralData.verifiedAt,
          commissionEligible: true,
          membershipRevokedAt: null,
          updatedAt: now
        }, { preserveTerminal: false, now });
      }
    }

    return {
      ok: true,
      statusCode: 200,
      hasReferrer: true,
      verified: true,
      newlyVerified: false,
      alreadyVerified: true,
      credited: false,
      packsAwarded: 0,
      referrerId: existingParent,
      referredId,
      incompleteTasks: [],
      mandatoryTasks: referredState.referralData.mandatoryTasks,
      message: 'Congratulations! Your referral is now verified.'
    };
  }

  if (!referrerState || cleanGiftUserId(referrerState.userId) !== existingParent) {
    return {
      ok: false,
      statusCode: 404,
      verified: false,
      error: 'REFERRER_NOT_FOUND',
      message: 'Referrer account not found.'
    };
  }

  const creditOutcome = verifyAndCreditReferral(referrerState, referredState, {
    now,
    completingPendingVerification: true,
    lookupUser: options.lookupUser
  });

  if (!creditOutcome.ok && creditOutcome.error !== 'DUPLICATE_REFERRAL') {
    return {
      ok: false,
      statusCode: 400,
      verified: false,
      credited: false,
      error: creditOutcome.error,
      message: creditOutcome.message
    };
  }

  if (creditOutcome.error === 'DUPLICATE_REFERRAL') {
    referredState.referralData.verified = true;
    referredState.referralData.status = 'verified';
    referredState.referralData.verifiedAt = referredState.referralData.verifiedAt || now;
    referredState.referralData.commissionEligible = true;
    referredState.referralData.membershipRevokedAt = null;
    if (referrerState && cleanGiftUserId(referrerState.userId) === existingParent) {
      syncAllReferralMirrorEntries(referrerState, referredId, {
        verified: true,
        status: 'verified',
        verifiedAt: referredState.referralData.verifiedAt,
        commissionEligible: true,
        membershipRevokedAt: null,
        updatedAt: now
      });
    }
  }

  return {
    ok: true,
    statusCode: 200,
    hasReferrer: true,
    verified: true,
    newlyVerified: Boolean(creditOutcome.ok && creditOutcome.credited),
    alreadyVerified: creditOutcome.error === 'DUPLICATE_REFERRAL',
    credited: Boolean(creditOutcome.ok && creditOutcome.credited),
    packsAwarded: creditOutcome.ok ? (creditOutcome.packsAwarded || 0) : 0,
    referrerId: existingParent,
    referredId,
    incompleteTasks: [],
    mandatoryTasks: referredState.referralData.mandatoryTasks,
    message: 'Congratulations! Your referral is now verified.'
  };
}

export function openUserGiftPack(state, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const rngFn = typeof options.rngFn === 'function' ? options.rngFn : secureRandomInt;
  const giftPackConfig = normalizeGiftPackConfig(options.giftPackConfig || options.appConfig?.giftPackConfig || null);
  const dailyLimit = giftPackConfig.dailyLimit;

  if (!state || typeof state !== 'object') {
    return { ok: false, statusCode: 404, error: 'USER_NOT_FOUND', message: 'User account not found.' };
  }
  if (state.status === 'suspended') {
    return { ok: false, statusCode: 403, error: 'USER_SUSPENDED', message: 'Your account is suspended.' };
  }

  ensureGiftPackFields(state);

  const utcDate = getUtcDateKey(now);
  const dhakaDate = getDhakaDateKey(now);
  const prevOpenDate = resolveEffectiveDailyOpenUtcDate(state.giftPackStats);
  if (prevOpenDate !== utcDate) {
    state.giftPackStats.dailyOpenUtcDate = utcDate;
    state.giftPackStats.dailyOpenDate = utcDate;
    state.giftPackStats.dailyOpenCount = 0;
  } else if (!state.giftPackStats.dailyOpenUtcDate) {
    state.giftPackStats.dailyOpenUtcDate = utcDate;
  }

  if (state.giftPackStats.pendingReward && !state.giftPackStats.pendingReward.claimed) {
    return {
      ok: false,
      statusCode: 409,
      error: 'PENDING_REWARD_UNCLAIMED',
      message: 'Please claim your unlocked Mystery Pack reward first!',
      pendingReward: state.giftPackStats.pendingReward,
      giftPacks: getGiftPackStatus(state, now, giftPackConfig)
    };
  }

  if (state.giftPacksAvailable <= 0) {
    return {
      ok: false,
      statusCode: 400,
      error: 'NO_GIFT_PACKS',
      message: 'You have no available Mystery Packs. Invite a verified friend to earn 1 Mystery Pack!',
      giftPacks: getGiftPackStatus(state, now, giftPackConfig)
    };
  }

  if (state.giftPackStats.dailyOpenCount >= dailyLimit) {
    return {
      ok: false,
      statusCode: 429,
      error: 'DAILY_LIMIT_REACHED',
      message: 'Daily limit reached. Come back tomorrow!',
      giftPacks: getGiftPackStatus(state, now, giftPackConfig)
    };
  }

  const packIndex = state.giftPackStats.totalOpened;
  const packColor = getPackColorForSequence(packIndex);

  // Consume exactly 1 pack and count toward today's UTC quota
  state.giftPacksAvailable -= 1;
  state.giftPackStats.dailyOpenCount += 1;
  state.giftPackStats.totalOpened += 1;
  state.giftPackStats.lastOpenedAt = now;

  const rollResult = rollHiddenGiftOutcome(rngFn, giftPackConfig);
  const reward = roundUsd(rollResult.amount);
  const openingId = `GP-${now}-${secureRandomInt(100000).toString().padStart(5, '0')}`;
  const isWinningReward = rollResult.outcome === 'reward' && reward > 0;

  if (isWinningReward) {
    // Store winning reward strictly as pending on the backend; do NOT credit balance until valid claim.
    state.giftPackStats.pendingReward = {
      openingId,
      outcome: 'reward',
      reward,
      label: rollResult.label,
      packColor,
      packIndex,
      openedAt: now,
      dhakaDate,
      utcDate,
      claimed: false
    };
  } else {
    state.giftPackStats.pendingReward = null;
    if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
    state.rewardHistory.push({
      id: openingId,
      type: 'gift_pack',
      taskId: 'gift_pack',
      outcome: 'better_luck',
      amount: 0,
      label: rollResult.label,
      packColor,
      packIndex,
      dhakaDate,
      utcDate,
      openedAt: now,
      claimedAt: now,
      claimed: false
    });
  }

  state.giftPackStats.recentHistory.unshift({
    id: openingId,
    outcome: rollResult.outcome,
    amount: reward,
    label: rollResult.label,
    packColor,
    packIndex,
    claimed: false,
    claimedAt: isWinningReward ? 0 : now,
    openedAt: now,
    dhakaDate,
    utcDate
  });
  if (state.giftPackStats.recentHistory.length > 50) {
    state.giftPackStats.recentHistory = state.giftPackStats.recentHistory.slice(0, 50);
  }

  const balances = calculateUserBalances(state);
  state.withdrawableBalance = balances.withdrawableBalance;
  state.lockedBalance = balances.lockedBalance;
  state.totalBalance = balances.totalBalance;

  return {
    ok: true,
    statusCode: 200,
    opened: true,
    openingId,
    packIndex,
    packColor,
    outcome: rollResult.outcome,
    reward,
    label: rollResult.label,
    pendingClaim: isWinningReward,
    claimed: false,
    newBalance: balances.withdrawableBalance,
    balance: balances.withdrawableBalance,
    withdrawableBalance: balances.withdrawableBalance,
    lockedBalance: balances.lockedBalance,
    totalBalance: balances.totalBalance,
    totalEarned: state.totalEarned,
    giftPacks: getGiftPackStatus(state, now, giftPackConfig)
  };
}

export function claimUserGiftPackReward(state, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const requestedOpeningId = String(options.openingId || '').trim();
  const giftPackConfig = normalizeGiftPackConfig(options.giftPackConfig || options.appConfig?.giftPackConfig || null);

  if (!state || typeof state !== 'object') {
    return { ok: false, statusCode: 404, error: 'USER_NOT_FOUND', message: 'User account not found.' };
  }
  if (state.status === 'suspended') {
    return { ok: false, statusCode: 403, error: 'USER_SUSPENDED', message: 'Your account is suspended.' };
  }

  ensureGiftPackFields(state);
  if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
  if (!Array.isArray(state.giftPackStats.claimedOpeningIds)) {
    state.giftPackStats.claimedOpeningIds = [];
  }

  if (
    requestedOpeningId &&
    (
      state.giftPackStats.claimedOpeningIds.includes(requestedOpeningId) ||
      state.rewardHistory.some(item => item && item.id === requestedOpeningId && item.type === 'gift_pack' && item.claimed === true)
    )
  ) {
    return {
      ok: false,
      statusCode: 409,
      error: 'ALREADY_CLAIMED',
      message: 'This Mystery Pack reward has already been claimed.',
      giftPacks: getGiftPackStatus(state, now, giftPackConfig)
    };
  }

  const pending = state.giftPackStats.pendingReward;
  if (!pending || pending.claimed === true || roundUsd(pending.reward) <= 0) {
    return {
      ok: false,
      statusCode: 404,
      error: 'NO_PENDING_REWARD',
      message: 'No pending Mystery Pack reward found to claim.',
      giftPacks: getGiftPackStatus(state, now, giftPackConfig)
    };
  }

  if (requestedOpeningId && pending.openingId !== requestedOpeningId) {
    return {
      ok: false,
      statusCode: 409,
      error: 'REWARD_ID_MISMATCH',
      message: 'Pending reward does not match this Mystery Pack opening.',
      giftPacks: getGiftPackStatus(state, now, giftPackConfig)
    };
  }

  const openingId = pending.openingId;
  if (
    state.giftPackStats.claimedOpeningIds.includes(openingId) ||
    state.rewardHistory.some(item => item && item.id === openingId && item.type === 'gift_pack' && item.claimed === true)
  ) {
    state.giftPackStats.pendingReward = null;
    return {
      ok: false,
      statusCode: 409,
      error: 'ALREADY_CLAIMED',
      message: 'This Mystery Pack reward has already been claimed.',
      giftPacks: getGiftPackStatus(state, now, giftPackConfig)
    };
  }

  const reward = roundUsd(pending.reward);
  state.balance = roundBalanceUsd((Number(state.balance) || 0) + reward);
  state.totalEarned = roundBalanceUsd((Number(state.totalEarned) || 0) + reward);
  state.giftPackStats.totalWonUsd = roundUsd((state.giftPackStats.totalWonUsd || 0) + reward);

  state.giftPackStats.claimedOpeningIds.push(openingId);
  if (state.giftPackStats.claimedOpeningIds.length > 200) {
    state.giftPackStats.claimedOpeningIds = state.giftPackStats.claimedOpeningIds.slice(-200);
  }
  state.giftPackStats.pendingReward = null;

  const recentIdx = state.giftPackStats.recentHistory.findIndex(item => item && item.id === openingId);
  if (recentIdx >= 0) {
    state.giftPackStats.recentHistory[recentIdx] = {
      ...state.giftPackStats.recentHistory[recentIdx],
      claimed: true,
      claimedAt: now
    };
  }

  state.rewardHistory.push({
    id: openingId,
    type: 'gift_pack',
    taskId: 'gift_pack',
    outcome: 'reward',
    amount: reward,
    label: pending.label || `+$${reward.toFixed(2)} USDT`,
    packColor: pending.packColor || getPackColorForSequence(pending.packIndex || 0),
    packIndex: Number.isInteger(pending.packIndex) ? pending.packIndex : 0,
    dhakaDate: pending.dhakaDate || getDhakaDateKey(now),
    utcDate: pending.utcDate || getUtcDateKey(now),
    openedAt: pending.openedAt || now,
    claimedAt: now,
    claimed: true
  });

  const balances = calculateUserBalances(state);
  state.withdrawableBalance = balances.withdrawableBalance;
  state.lockedBalance = balances.lockedBalance;
  state.totalBalance = balances.totalBalance;

  return {
    ok: true,
    statusCode: 200,
    claimed: true,
    openingId,
    packIndex: Number.isInteger(pending.packIndex) ? pending.packIndex : 0,
    packColor: pending.packColor || 'blue',
    outcome: 'reward',
    reward,
    label: pending.label || `+$${reward.toFixed(2)} USDT`,
    message: 'Reward Successfully Added!',
    newBalance: balances.withdrawableBalance,
    balance: balances.withdrawableBalance,
    withdrawableBalance: balances.withdrawableBalance,
    lockedBalance: balances.lockedBalance,
    totalBalance: balances.totalBalance,
    totalEarned: state.totalEarned,
    giftPacks: getGiftPackStatus(state, now, giftPackConfig)
  };
}

/**
 * Allows Admin to approve or reject a suspicious/flagged referral idempotently.
 * Never deducts user balances or reverses past rewards on rejection.
 */
export function adminResolveFlaggedReferral(referrerState, referredState, decision, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const rawAction = String(decision || '').trim().toLowerCase();
  const action = rawAction === 'approved' ? 'approve' : (rawAction === 'rejected' ? 'reject' : rawAction);
  if (!referredState || typeof referredState !== 'object') {
    return { ok: false, statusCode: 404, error: 'USER_NOT_FOUND', message: 'Referred account not found.' };
  }
  if (action !== 'approve' && action !== 'reject') {
    return { ok: false, statusCode: 400, error: 'INVALID_DECISION', message: 'Decision must be approve or reject.' };
  }

  ensureGiftPackFields(referredState);
  if (referrerState) ensureGiftPackFields(referrerState);
  if (!referredState.security || typeof referredState.security !== 'object') {
    referredState.security = {};
  }

  const referredId = cleanGiftUserId(referredState.userId);
  const referrerId = cleanGiftUserId(referredState.referralData?.referredBy);
  const adminId = String(options.adminId || 'admin');
  const reason = String(options.reason || '').trim().slice(0, 240) || null;

  if (!Array.isArray(referredState.security.adminReviewHistory)) {
    referredState.security.adminReviewHistory = [];
  }

  if (action === 'reject') {
    const decisionEntry = {
      decision: 'rejected',
      adminId,
      reason: reason || 'Rejected by admin anti-fraud review',
      decidedAt: now
    };
    referredState.referralData.verified = false;
    referredState.referralData.status = 'rejected_risk';
    referredState.referralData.commissionEligible = false;
    referredState.referralData.blockedByRisk = true;
    referredState.referralData.riskOverriddenByAdmin = false;
    referredState.security.blockedByRisk = true;
    referredState.security.commissionHold = true;
    referredState.security.requiresAdditionalCaptcha = false;
    referredState.security.riskLevel = 'HIGH';
    referredState.security.adminDecision = decisionEntry;
    referredState.security.adminReviewHistory.push(decisionEntry);
    if (referrerState && referrerId && cleanGiftUserId(referrerState.userId) === referrerId) {
      syncAllReferralMirrorEntries(referrerState, referredId, {
        verified: false,
        status: 'rejected_risk',
        commissionEligible: false,
        rejected: true,
        updatedAt: now
      });
    }

    return {
      ok: true,
      statusCode: 200,
      decision: 'rejected',
      verified: false,
      packsAwarded: 0,
      referrerId: referrerId || null,
      referredId,
      adminReviewHistory: referredState.security.adminReviewHistory,
      message: 'Flagged referral rejected. User balances were not modified.'
    };
  }

  // Approve: clear risk block & award referral credit/Gift Pack only if not already credited
  const decisionEntry = {
    decision: 'approved',
    adminId,
    reason: reason || 'Approved by admin anti-fraud review',
    decidedAt: now
  };
  referredState.referralData.blockedByRisk = false;
  referredState.referralData.commissionHold = false;
  referredState.referralData.riskOverriddenByAdmin = true;
  referredState.security.blockedByRisk = false;
  referredState.security.commissionHold = false;
  referredState.security.requiresAdditionalCaptcha = false;
  referredState.security.riskLevel = 'LOW';
  referredState.security.captchaVerified = true;
  referredState.security.captchaVerifiedAt = referredState.security.captchaVerifiedAt || now;
  referredState.security.adminDecision = decisionEntry;
  referredState.security.adminReviewHistory.push(decisionEntry);

  if (!referrerId || !referrerState || cleanGiftUserId(referrerState.userId) !== referrerId) {
    referredState.referralData.status = 'none';
    return {
      ok: true,
      statusCode: 200,
      decision: 'approved',
      verified: false,
      packsAwarded: 0,
      referrerId: null,
      referredId,
      message: 'Account risk flag cleared by admin.'
    };
  }

  // Use authoritative live membershipResult when supplied; never synthesize joined:true for unjoined users.
  let membershipToUse = null;
  if (options.membershipResult && typeof options.membershipResult === 'object') {
    membershipToUse = options.membershipResult;
  } else if (options.requireLiveMembership === true) {
    return {
      ok: false,
      statusCode: 503,
      decision: 'approved',
      verified: false,
      newlyVerified: false,
      packsAwarded: 0,
      referrerId,
      referredId,
      error: 'MEMBERSHIP_CHECK_REQUIRED',
      message: 'Authoritative Telegram membership check is required before approving and verifying this referral.'
    };
  } else {
    const mt = referredState.referralData?.mandatoryTasks && typeof referredState.referralData.mandatoryTasks === 'object'
      ? referredState.referralData.mandatoryTasks
      : {};
    const chSaved = mt.channel && typeof mt.channel === 'object' ? mt.channel : {};
    const grSaved = mt.group && typeof mt.group === 'object' ? mt.group : {};
    const chJoined = hasConfirmedTelegramJoin(chSaved);
    const grJoined = hasConfirmedTelegramJoin(grSaved);
    membershipToUse = {
      channel: {
        ok: true,
        joined: chJoined,
        telegramStatus: typeof chSaved.telegramStatus === 'string' && chSaved.telegramStatus ? chSaved.telegramStatus : null,
        ...(chSaved.is_member !== undefined ? { is_member: Boolean(chSaved.is_member) } : (chSaved.isMember !== undefined ? { is_member: Boolean(chSaved.isMember) } : {}))
      },
      group: {
        ok: true,
        joined: grJoined,
        telegramStatus: typeof grSaved.telegramStatus === 'string' && grSaved.telegramStatus ? grSaved.telegramStatus : null,
        ...(grSaved.is_member !== undefined ? { is_member: Boolean(grSaved.is_member) } : (grSaved.isMember !== undefined ? { is_member: Boolean(grSaved.isMember) } : {}))
      }
    };
  }

  const outcome = verifyMandatoryReferralMembership(
    referrerState,
    referredState,
    membershipToUse,
    { now, lookupUser: options.lookupUser }
  );

  // If membership check failed (API error) or is incomplete (not joined both), preserve risk-flag clearance
  // without marking the referral Verified or awarding a Gift Pack.
  if (!outcome.ok && outcome.error === 'MEMBERSHIP_INCOMPLETE') {
    return {
      ok: true,
      statusCode: 200,
      decision: 'approved',
      verified: false,
      newlyVerified: false,
      packsAwarded: 0,
      referrerId,
      referredId,
      incompleteTasks: outcome.incompleteTasks || [],
      message: 'Risk flag cleared, but referral remains Pending until both @ZenivoraUpdate and @ZenivoraCommunity memberships are confirmed.'
    };
  }

  return {
    ok: outcome.ok,
    statusCode: outcome.statusCode || 200,
    decision: 'approved',
    verified: Boolean(outcome.verified),
    newlyVerified: Boolean(outcome.newlyVerified),
    packsAwarded: outcome.packsAwarded || 0,
    referrerId,
    referredId,
    incompleteTasks: outcome.incompleteTasks || [],
    message: outcome.verified
      ? 'Flagged referral approved and verified.'
      : (outcome.message || 'Account risk flag cleared.')
  };
}

export const LIVE_GIFT_ACTIVITY_LIMIT = 20;

function isGenericOrPrivateActorName(value) {
  const s = String(value || '').trim();
  if (!s) return true;
  if (/^\d+$/.test(s)) return true;
  if (/^(anonymous|undefined|null|unknown|user|member|zenivora[\s_-]*(user|member))$/i.test(s)) return true;
  return false;
}

export function resolvePublicGiftActorName(user = {}) {
  const rawUser = typeof (user?.username ?? user?.telegramUsername) === 'string'
    ? (user?.username ?? user?.telegramUsername).trim().replace(/^@+/, '')
    : '';
  if (!isGenericOrPrivateActorName(rawUser)) {
    return `@${rawUser}`.slice(0, 48);
  }

  const rawFirst = typeof (user?.firstName ?? user?.first_name) === 'string'
    ? (user?.firstName ?? user?.first_name).trim()
    : '';
  const rawLast = typeof (user?.lastName ?? user?.last_name) === 'string'
    ? (user?.lastName ?? user?.last_name).trim()
    : '';
  const rawDisplay = typeof (user?.displayName ?? user?.fullName ?? user?.name) === 'string'
    ? (user?.displayName ?? user?.fullName ?? user?.name).trim()
    : '';

  const cleanFirst = !isGenericOrPrivateActorName(rawFirst) ? rawFirst : '';
  const cleanLast = !isGenericOrPrivateActorName(rawLast) ? rawLast : '';
  const cleanDisplay = !isGenericOrPrivateActorName(rawDisplay) ? rawDisplay : '';

  if (cleanFirst) {
    const combined = cleanLast ? `${cleanFirst} ${cleanLast}` : cleanFirst;
    return combined.slice(0, 48);
  }
  if (cleanDisplay) {
    return cleanDisplay.slice(0, 48);
  }
  return null;
}

export function formatGiftActivityRewardText(outcome, amount = 0) {
  const cleanAmount = roundUsd(amount);
  if (outcome === 'reward' && cleanAmount > 0) {
    return `$${cleanAmount.toFixed(2)} USDT`;
  }
  return '';
}

export function extractUserCompletedGiftActivities(user = {}) {
  if (!user || typeof user !== 'object') return [];
  if (user.status === 'suspended') return [];

  const displayName = resolvePublicGiftActorName(user);
  if (!displayName) return [];

  const pendingIds = new Set();
  const pending = user?.giftPackStats?.pendingReward;
  if (pending && typeof pending === 'object' && pending.claimed !== true && pending.openingId) {
    pendingIds.add(String(pending.openingId).trim());
  }

  const deduped = new Map();
  const considerEntry = (rawItem, source) => {
    if (!rawItem || typeof rawItem !== 'object') return;
    const id = String(rawItem.id || rawItem.openingId || '').trim();
    if (id && pendingIds.has(id)) return;

    const amount = roundUsd(rawItem.amount ?? rawItem.reward ?? 0);
    if (rawItem.outcome !== 'reward' || amount <= 0) return;

    // Only genuine, successfully claimed gift rewards appear in Live Gift Activity.
    const isClaimed = source === 'rewardHistory'
      ? (rawItem.claimed !== false)
      : (rawItem.claimed === true);
    if (!isClaimed) return;

    const openedAt = Number(rawItem.openedAt) || 0;
    const claimedAt = Number(rawItem.claimedAt) || 0;
    const timestamp = claimedAt || openedAt;
    if (!Number.isFinite(timestamp) || timestamp <= 0) return;

    const dedupKey = id || `legacy:${cleanGiftUserId(user.userId)}:${timestamp}:reward:${amount}`;
    const candidate = {
      _dedupKey: dedupKey,
      displayName,
      outcome: 'reward',
      amount,
      rewardText: formatGiftActivityRewardText('reward', amount),
      timestamp
    };

    const existing = deduped.get(dedupKey);
    if (!existing || candidate.timestamp > existing.timestamp) {
      deduped.set(dedupKey, candidate);
    }
  };

  const rewardHistory = Array.isArray(user.rewardHistory) ? user.rewardHistory : [];
  for (const item of rewardHistory) {
    if (item && item.type === 'gift_pack') {
      considerEntry(item, 'rewardHistory');
    }
  }

  const recentHistory = Array.isArray(user?.giftPackStats?.recentHistory) ? user.giftPackStats.recentHistory : [];
  for (const item of recentHistory) {
    considerEntry(item, 'recentHistory');
  }

  return Array.from(deduped.values());
}

export function sanitizePublicGiftActivityItem(item) {
  if (!item || typeof item !== 'object') return null;
  const amount = roundUsd(item.amount ?? (typeof item.rewardText === 'string' ? parseFloat(item.rewardText.replace(/[^0-9.]/g, '')) : 0));
  if (item.outcome !== 'reward' || amount <= 0) return null;
  const timestamp = Number(item.timestamp) || 0;
  if (timestamp <= 0) return null;

  const displayName = typeof item.displayName === 'string' ? item.displayName.trim() : '';
  if (isGenericOrPrivateActorName(displayName.replace(/^@+/, ''))) {
    return null;
  }

  return {
    displayName: displayName.slice(0, 48),
    outcome: 'reward',
    rewardText: formatGiftActivityRewardText('reward', amount),
    timestamp
  };
}

export function buildLiveGiftActivity(users = [], options = {}) {
  const limit = Math.max(1, Math.min(50, Math.floor(Number(options.limit) || LIVE_GIFT_ACTIVITY_LIMIT)));
  const list = Array.isArray(users) ? users : [];
  const merged = new Map();

  for (const user of list) {
    const entries = extractUserCompletedGiftActivities(user);
    for (const entry of entries) {
      const prev = merged.get(entry._dedupKey);
      if (!prev || entry.timestamp > prev.timestamp) {
        merged.set(entry._dedupKey, entry);
      }
    }
  }

  return Array.from(merged.values())
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, limit)
    .map(sanitizePublicGiftActivityItem)
    .filter(Boolean);
}

export function mergeStoredGiftActivityFeed(existingEntries = [], incomingEntries = [], limit = LIVE_GIFT_ACTIVITY_LIMIT) {
  const maxItems = Math.max(1, Math.min(50, Math.floor(Number(limit) || LIVE_GIFT_ACTIVITY_LIMIT)));
  const merged = new Map();
  const ingest = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    const amount = roundUsd(entry.amount || 0);
    if (entry.outcome !== 'reward' || amount <= 0) return;
    const timestamp = Number(entry.timestamp) || 0;
    if (timestamp <= 0) return;
    const rawName = typeof entry.displayName === 'string' ? entry.displayName.trim() : '';
    if (isGenericOrPrivateActorName(rawName.replace(/^@+/, ''))) return;
    const dedupKey = String(entry._dedupKey || entry.id || entry.openingId || '').trim()
      || `${rawName}:${timestamp}:reward:${amount}`;
    const normalized = {
      _dedupKey: dedupKey,
      displayName: rawName.slice(0, 48),
      outcome: 'reward',
      amount,
      rewardText: formatGiftActivityRewardText('reward', amount),
      timestamp
    };
    const prev = merged.get(dedupKey);
    if (!prev || normalized.timestamp >= prev.timestamp) {
      merged.set(dedupKey, normalized);
    }
  };

  if (Array.isArray(existingEntries)) existingEntries.forEach(ingest);
  if (Array.isArray(incomingEntries)) incomingEntries.forEach(ingest);

  return Array.from(merged.values())
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, maxItems);
}



