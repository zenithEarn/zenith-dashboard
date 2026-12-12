import { roundUsd, calculateUserBalances } from './balances.js';

export const DAILY_GIFT_PACK_LIMIT = 5;
export const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
export const MYSTERY_PACK_COLORS = Object.freeze(['blue', 'purple', 'green', 'gold', 'red']);

export function getPackColorForSequence(index = 0) {
  const idx = Math.floor(Number(index) || 0);
  const len = MYSTERY_PACK_COLORS.length;
  return MYSTERY_PACK_COLORS[((idx % len) + len) % len];
}

// Strictly backend-only hidden probability table (0..99). Never expose to frontend.
const HIDDEN_REWARD_TABLE = Object.freeze([
  { min: 0, max: 29, outcome: 'reward', amount: 0.01, label: '+$0.01 USDT' },
  { min: 30, max: 39, outcome: 'reward', amount: 0.02, label: '+$0.02 USDT' },
  { min: 40, max: 99, outcome: 'better_luck', amount: 0, label: 'Better Luck Next Time' }
]);

export function cleanGiftUserId(userId) {
  return String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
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

export function rollHiddenGiftOutcome(rngFn = secureRandomInt) {
  const roll = rngFn(100);
  if (!Number.isInteger(roll) || roll < 0 || roll >= 100) {
    throw new Error('INVALID_RNG_ROLL');
  }
  for (const entry of HIDDEN_REWARD_TABLE) {
    if (roll >= entry.min && roll <= entry.max) {
      return {
        outcome: entry.outcome,
        amount: entry.amount,
        label: entry.label
      };
    }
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
  const recentHistory = Array.isArray(rawStats.recentHistory)
    ? rawStats.recentHistory
        .filter(item => item && typeof item === 'object')
        .slice(0, 50)
        .map(item => ({
          id: String(item.id || ''),
          outcome: item.outcome === 'reward' ? 'reward' : 'better_luck',
          amount: roundUsd(item.amount || 0),
          label: String(item.label || (Number(item.amount) > 0 ? `+$${roundUsd(item.amount).toFixed(2)} USDT` : 'Better Luck Next Time')),
          packColor: MYSTERY_PACK_COLORS.includes(item.packColor) ? item.packColor : null,
          packIndex: Number.isInteger(item.packIndex) && item.packIndex >= 0 ? item.packIndex : null,
          openedAt: Number(item.openedAt) || 0,
          dhakaDate: typeof item.dhakaDate === 'string' ? item.dhakaDate : ''
        }))
    : [];

  return {
    giftPacksAvailable: availablePacks,
    welcomePackGranted,
    giftPackStats: {
      totalAwarded: Math.max(0, parseInt(rawStats.totalAwarded, 10) || 0),
      totalOpened: Math.max(0, parseInt(rawStats.totalOpened, 10) || 0),
      totalWonUsd: roundUsd(typeof rawStats.totalWonUsd === 'number' ? rawStats.totalWonUsd : (parseFloat(rawStats.totalWonUsd) || 0)),
      awardedReferralIds,
      welcomePackGranted,
      welcomePackGrantedAt,
      welcomePackGrantId: welcomeGrantId,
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

export function getGiftPackStatus(state, nowMs = Date.now()) {
  const normalized = normalizeGiftPackState(state);
  const dhakaDate = getDhakaDateKey(nowMs);
  const nextResetAt = getNextDhakaMidnightMs(nowMs);
  const isSameDay = normalized.giftPackStats.dailyOpenDate === dhakaDate;
  const openedToday = isSameDay
    ? Math.min(DAILY_GIFT_PACK_LIMIT, Math.max(0, normalized.giftPackStats.dailyOpenCount))
    : 0;
  const remainingToday = Math.max(0, DAILY_GIFT_PACK_LIMIT - openedToday);
  const availablePacks = normalized.giftPacksAvailable;
  const canOpen = availablePacks > 0 && remainingToday > 0;
  const limitReached = availablePacks > 0 && remainingToday === 0;
  const currentPackIndex = normalized.giftPackStats.totalOpened;
  const currentPackColor = getPackColorForSequence(currentPackIndex);

  return {
    availablePacks,
    openedToday,
    dailyLimit: DAILY_GIFT_PACK_LIMIT,
    remainingToday,
    canOpen,
    limitReached,
    welcomePackGranted: normalized.giftPackStats.welcomePackGranted,
    currentPackIndex,
    currentPackColor,
    packColorSequence: MYSTERY_PACK_COLORS,
    dhakaDate,
    nextResetAt,
    totalAwarded: normalized.giftPackStats.totalAwarded,
    totalOpened: normalized.giftPackStats.totalOpened,
    totalWonUsd: normalized.giftPackStats.totalWonUsd,
    recentHistory: normalized.giftPackStats.recentHistory.slice(0, 10)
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

  if (referredState.referralData.referredBy) {
    return {
      ok: false,
      credited: false,
      error: 'ALREADY_REFERRED',
      message: 'This user was already attributed to a referrer.'
    };
  }

  if (referrerState.referralData.referredBy && cleanGiftUserId(referrerState.referralData.referredBy) === referredId) {
    return { ok: false, credited: false, error: 'CIRCULAR_REFERRAL', message: 'Circular referrals are not allowed.' };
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
      credited: false,
      error: 'EXISTING_ACCOUNT',
      message: 'Only newly joined unique users qualify as verified referrals.'
    };
  }

  const existingInReferrals = referrerState.referralData.referrals.some(entry => {
    if (!entry) return false;
    const entryId = typeof entry === 'string' || typeof entry === 'number'
      ? cleanGiftUserId(entry)
      : cleanGiftUserId(entry.userId);
    return entryId === referredId;
  });

  if (existingInReferrals || referrerState.giftPackStats.awardedReferralIds.includes(referredId)) {
    return {
      ok: false,
      credited: false,
      error: 'DUPLICATE_REFERRAL',
      message: 'Referral already verified and credited.'
    };
  }

  // Verified unique referral -> attribute and award exactly 1 Gift Pack
  referredState.referralData.referredBy = referrerId;
  referredState.referralData.verifiedAt = now;

  referrerState.referralData.referrals.unshift({
    userId: referredId,
    username: referredState.username || null,
    firstName: referredState.firstName || null,
    verifiedAt: now,
    packAwarded: true
  });
  referrerState.totalReferrals = Math.max(
    Number(referrerState.totalReferrals) || 0,
    referrerState.referralData.referrals.length
  );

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

export function openUserGiftPack(state, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const rngFn = typeof options.rngFn === 'function' ? options.rngFn : secureRandomInt;

  if (!state || typeof state !== 'object') {
    return { ok: false, statusCode: 404, error: 'USER_NOT_FOUND', message: 'User account not found.' };
  }
  if (state.status === 'suspended') {
    return { ok: false, statusCode: 403, error: 'USER_SUSPENDED', message: 'Your account is suspended.' };
  }

  ensureGiftPackFields(state);

  const dhakaDate = getDhakaDateKey(now);
  if (state.giftPackStats.dailyOpenDate !== dhakaDate) {
    state.giftPackStats.dailyOpenDate = dhakaDate;
    state.giftPackStats.dailyOpenCount = 0;
  }

  if (state.giftPacksAvailable <= 0) {
    return {
      ok: false,
      statusCode: 400,
      error: 'NO_GIFT_PACKS',
      message: 'You have no available Mystery Packs. Invite a verified friend to earn 1 Mystery Pack!',
      giftPacks: getGiftPackStatus(state, now)
    };
  }

  if (state.giftPackStats.dailyOpenCount >= DAILY_GIFT_PACK_LIMIT) {
    return {
      ok: false,
      statusCode: 429,
      error: 'DAILY_LIMIT_REACHED',
      message: 'Daily limit reached. Come back tomorrow!',
      giftPacks: getGiftPackStatus(state, now)
    };
  }

  const packIndex = state.giftPackStats.totalOpened;
  const packColor = getPackColorForSequence(packIndex);

  // Consume exactly 1 pack and count toward today's Asia/Dhaka quota
  state.giftPacksAvailable -= 1;
  state.giftPackStats.dailyOpenCount += 1;
  state.giftPackStats.totalOpened += 1;
  state.giftPackStats.lastOpenedAt = now;

  const rollResult = rollHiddenGiftOutcome(rngFn);
  const reward = roundUsd(rollResult.amount);
  const openingId = `GP-${now}-${secureRandomInt(100000).toString().padStart(5, '0')}`;

  if (rollResult.outcome === 'reward' && reward > 0) {
    state.balance = roundUsd((Number(state.balance) || 0) + reward);
    state.totalEarned = roundUsd((Number(state.totalEarned) || 0) + reward);
    state.giftPackStats.totalWonUsd = roundUsd((state.giftPackStats.totalWonUsd || 0) + reward);
  }

  if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
  state.rewardHistory.push({
    id: openingId,
    type: 'gift_pack',
    taskId: 'gift_pack',
    outcome: rollResult.outcome,
    amount: reward,
    label: rollResult.label,
    packColor,
    packIndex,
    dhakaDate,
    claimedAt: now
  });

  state.giftPackStats.recentHistory.unshift({
    id: openingId,
    outcome: rollResult.outcome,
    amount: reward,
    label: rollResult.label,
    packColor,
    packIndex,
    openedAt: now,
    dhakaDate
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
    newBalance: balances.withdrawableBalance,
    balance: balances.withdrawableBalance,
    withdrawableBalance: balances.withdrawableBalance,
    lockedBalance: balances.lockedBalance,
    totalBalance: balances.totalBalance,
    totalEarned: state.totalEarned,
    giftPacks: getGiftPackStatus(state, now)
  };
}
