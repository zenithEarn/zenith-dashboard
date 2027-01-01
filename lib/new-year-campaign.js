import { roundUsd, roundBalanceUsd, toMicroUsd, fromMicroUsd, addBalanceUsd } from './balances.js';
import { DEFAULT_MINING_TIERS } from './mining.js';

export const NY_CAMPAIGN_DEFAULT_ID = 'ny_2027_deposit_bonus';
export const NY_CAMPAIGN_NAME = 'ZENIVORA 2027 HAPPY NEW YEAR SPECIAL BONUS';
export const NY_CAMPAIGN_ORIGINAL_DURATION_MS = 72 * 60 * 60 * 1000;
export const NY_CAMPAIGN_EXTENSION_MS = 48 * 60 * 60 * 1000;
export const NY_CAMPAIGN_DURATION_HOURS = 120;
export const NY_CAMPAIGN_DURATION_MS = NY_CAMPAIGN_ORIGINAL_DURATION_MS + NY_CAMPAIGN_EXTENSION_MS;
export const NY_CAMPAIGN_MIN_DEPOSIT_USDT = 15;
export const NY_CAMPAIGN_BONUS_PERCENT = 100;
export const NY_CAMPAIGN_BONUS_LOCK_MS = 0;
export const NY_CAMPAIGN_LEGACY_BONUS_LOCK_MS = 120 * 60 * 60 * 1000;
export const NY_CAMPAIGN_DAILY_RATE_SOURCE = 'existing_tier_config';
export const NY_CAMPAIGN_FALLBACK_DAILY_RATE = 33.33;

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MS_PER_DAY_BIGINT = BigInt(MS_PER_DAY);
const ACCRUAL_PERSIST_INTERVAL_MS = 15 * 1000;

export const DEFAULT_NEW_YEAR_CAMPAIGN_CONFIG = Object.freeze({
  enabled: false,
  campaignId: NY_CAMPAIGN_DEFAULT_ID,
  campaignName: NY_CAMPAIGN_NAME,
  activatedAt: null,
  endsAt: null,
  durationMs: NY_CAMPAIGN_DURATION_MS,
  minDeposit: NY_CAMPAIGN_MIN_DEPOSIT_USDT,
  bonusPercent: NY_CAMPAIGN_BONUS_PERCENT,
  bonusLockMs: NY_CAMPAIGN_BONUS_LOCK_MS,
  dailyRateSource: NY_CAMPAIGN_DAILY_RATE_SOURCE,
  updatedAt: 0,
  updatedBy: null
});

function safeCampaignSlug(value) {
  const cleaned = String(value || NY_CAMPAIGN_DEFAULT_ID)
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 64);
  return cleaned || NY_CAMPAIGN_DEFAULT_ID;
}

function calcDailyRewardMicro(principalMicro, dailyRatePct) {
  const pMicro = typeof principalMicro === 'bigint' ? principalMicro : toMicroUsd(principalMicro);
  const rateNum = Number(dailyRatePct);
  if (pMicro <= 0n || !Number.isFinite(rateNum) || rateNum <= 0) return 0n;
  const rateMicroPct = BigInt(Math.round((rateNum + 1e-12) * 1000000));
  return (pMicro * rateMicroPct + 50000000n) / 100000000n;
}

function calcElapsedAccrualMicro(elapsedMs, dailyRewardMicro, prevRemainder = 0) {
  const safeMs = BigInt(Math.max(0, Math.floor(Number(elapsedMs) || 0)));
  const safeDaily = typeof dailyRewardMicro === 'bigint'
    ? (dailyRewardMicro > 0n ? dailyRewardMicro : 0n)
    : BigInt(Math.max(0, Math.trunc(Number(dailyRewardMicro) || 0)));
  const safePrevRem = BigInt(Math.max(0, Math.min(MS_PER_DAY - 1, Math.trunc(Number(prevRemainder) || 0))));
  const totalNum = safePrevRem + safeMs * safeDaily;
  return {
    accruedMicro: totalNum / MS_PER_DAY_BIGINT,
    remainder: Number(totalNum % MS_PER_DAY_BIGINT)
  };
}

function roundSettlementMicro(pendingMicro) {
  if (pendingMicro <= 0n) return 0n;
  return (pendingMicro / 1000n) * 1000n;
}

function parseMicroBigInt(microStr, fallbackUsd = 0) {
  if (typeof microStr === 'bigint') return microStr >= 0n ? microStr : 0n;
  if (typeof microStr === 'string' && /^\d+$/.test(microStr.trim())) {
    try {
      return BigInt(microStr.trim());
    } catch (_) {
      return 0n;
    }
  }
  const f = toMicroUsd(fallbackUsd);
  return f >= 0n ? f : 0n;
}

export function normalizeNewYearCampaignConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabled = src.enabled === true;
  const campaignId = safeCampaignSlug(src.campaignId);
  const rawActivated = Number(src.activatedAt);
  const activatedAt = Number.isFinite(rawActivated) && rawActivated > 0 ? Math.floor(rawActivated) : null;
  const durationMs = NY_CAMPAIGN_DURATION_MS;
  const endsAt = activatedAt ? activatedAt + durationMs : null;
  const minDeposit = NY_CAMPAIGN_MIN_DEPOSIT_USDT;
  const bonusPercent = NY_CAMPAIGN_BONUS_PERCENT;
  const bonusLockMs = NY_CAMPAIGN_BONUS_LOCK_MS;
  const updatedAt = Number.isFinite(Number(src.updatedAt)) && Number(src.updatedAt) > 0
    ? Math.floor(Number(src.updatedAt))
    : 0;

  return {
    enabled,
    campaignId,
    campaignName: NY_CAMPAIGN_NAME,
    activatedAt,
    endsAt,
    durationMs,
    minDeposit,
    bonusPercent,
    bonusLockMs,
    dailyRateSource: NY_CAMPAIGN_DAILY_RATE_SOURCE,
    updatedAt,
    updatedBy: src.updatedBy ? String(src.updatedBy).slice(0, 64) : null
  };
}

export function hasCampaignStarted(rawCfg, now = Date.now()) {
  const cfg = normalizeNewYearCampaignConfig(rawCfg);
  return Boolean(cfg.enabled && cfg.activatedAt && now >= cfg.activatedAt);
}

export function isCampaignWindowActive(rawCfg, now = Date.now()) {
  const cfg = normalizeNewYearCampaignConfig(rawCfg);
  if (!cfg.enabled || !cfg.activatedAt || !cfg.endsAt) return false;
  return now >= cfg.activatedAt && now < cfg.endsAt;
}

export function isCampaignExpired(rawCfg, now = Date.now()) {
  const cfg = normalizeNewYearCampaignConfig(rawCfg);
  if (!cfg.activatedAt || !cfg.endsAt) return false;
  return now >= cfg.endsAt;
}

export function resolveAtomicCampaignActivation(currentRaw, now = Date.now(), adminActor = 'admin', options = {}) {
  const current = normalizeNewYearCampaignConfig(currentRaw);
  const safeNow = Math.floor(Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now());
  const actor = String(adminActor || 'admin').slice(0, 64);

  // Immutable guard: once activatedAt/endsAt exist for this campaignId, NEVER reset or extend!
  if (current.activatedAt && current.endsAt) {
    const active = isCampaignWindowActive(current, safeNow);
    const expired = isCampaignExpired(current, safeNow);
    return {
      ok: true,
      alreadyActivated: true,
      created: false,
      active,
      expired,
      config: current,
      action: expired ? 'already_expired' : (current.enabled ? 'already_active' : 'already_initialized_disabled')
    };
  }

  const campaignId = options.campaignId ? safeCampaignSlug(options.campaignId) : current.campaignId;
  const nextConfig = normalizeNewYearCampaignConfig({
    enabled: true,
    campaignId,
    campaignName: NY_CAMPAIGN_NAME,
    activatedAt: safeNow,
    endsAt: safeNow + NY_CAMPAIGN_DURATION_MS,
    durationMs: NY_CAMPAIGN_DURATION_MS,
    minDeposit: NY_CAMPAIGN_MIN_DEPOSIT_USDT,
    bonusPercent: NY_CAMPAIGN_BONUS_PERCENT,
    bonusLockMs: NY_CAMPAIGN_BONUS_LOCK_MS,
    dailyRateSource: NY_CAMPAIGN_DAILY_RATE_SOURCE,
    updatedAt: safeNow,
    updatedBy: actor
  });

  return {
    ok: true,
    alreadyActivated: false,
    created: true,
    active: true,
    expired: false,
    config: nextConfig,
    action: 'activated'
  };
}

export function validateAdminCampaignUpdate(currentRaw, patchRaw, now = Date.now(), adminActor = 'admin') {
  const current = normalizeNewYearCampaignConfig(currentRaw);
  const patch = patchRaw && typeof patchRaw === 'object' ? patchRaw : {};
  const started = hasCampaignStarted(current, now);

  if (started) {
    const lockedViolation = (
      (patch.campaignId !== undefined && safeCampaignSlug(patch.campaignId) !== current.campaignId) ||
      (patch.activatedAt !== undefined && Number(patch.activatedAt) !== current.activatedAt) ||
      (patch.endsAt !== undefined && Number(patch.endsAt) !== current.endsAt) ||
      (patch.durationMs !== undefined && Number(patch.durationMs) !== current.durationMs) ||
      (patch.minDeposit !== undefined && Number(patch.minDeposit) !== current.minDeposit) ||
      (patch.bonusPercent !== undefined && Number(patch.bonusPercent) !== current.bonusPercent) ||
      (patch.bonusLockMs !== undefined && Number(patch.bonusLockMs) !== current.bonusLockMs) ||
      (patch.dailyRateSource !== undefined && String(patch.dailyRateSource) !== current.dailyRateSource)
    );
    if (lockedViolation) {
      return {
        ok: false,
        statusCode: 409,
        error: 'CAMPAIGN_LOCKED_AFTER_START',
        message: 'Campaign timing, ID, and bonus rules cannot be modified after activation has started. You may only emergency-disable the campaign.'
      };
    }
    if (patch.enabled === true && current.enabled === true) {
      return { ok: true, config: current, action: 'noop' };
    }
    if (patch.enabled === false) {
      return {
        ok: true,
        config: {
          ...current,
          enabled: false,
          updatedAt: Math.floor(now),
          updatedBy: String(adminActor || 'admin').slice(0, 64)
        },
        action: 'emergency_disable'
      };
    }
    return {
      ok: false,
      statusCode: 409,
      error: 'CAMPAIGN_LOCKED_AFTER_START',
      message: 'Active campaign is locked. Only emergency disable (enabled: false) is permitted.'
    };
  }

  // Not yet started (or previously disabled before start / expired re-enable guard)
  if (current.activatedAt && current.endsAt && now >= current.endsAt && patch.enabled === true) {
    const newAct = patch.activatedAt !== undefined ? Number(patch.activatedAt) : current.activatedAt;
    if (newAct === current.activatedAt) {
      return {
        ok: false,
        statusCode: 400,
        error: 'CAMPAIGN_ALREADY_EXPIRED',
        message: 'This campaign window has already ended. Set a new campaignId and future activatedAt to schedule a new campaign.'
      };
    }
  }

  if (patch.durationMs !== undefined && Number(patch.durationMs) !== NY_CAMPAIGN_DURATION_MS) {
    return {
      ok: false,
      statusCode: 400,
      error: 'INVALID_DURATION',
      message: 'Campaign duration is fixed at exactly 120 hours (432000000 ms).'
    };
  }
  if (patch.minDeposit !== undefined && Number(patch.minDeposit) !== NY_CAMPAIGN_MIN_DEPOSIT_USDT) {
    return {
      ok: false,
      statusCode: 400,
      error: 'INVALID_MIN_DEPOSIT',
      message: 'Campaign minimum qualifying deposit is fixed at $15 USDT.'
    };
  }
  if (patch.bonusPercent !== undefined && Number(patch.bonusPercent) !== NY_CAMPAIGN_BONUS_PERCENT) {
    return {
      ok: false,
      statusCode: 400,
      error: 'INVALID_BONUS_PERCENT',
      message: 'Campaign bonus rate is fixed at 100% one-time deposit bonus.'
    };
  }
  if (
    patch.bonusLockMs !== undefined &&
    Number(patch.bonusLockMs) !== NY_CAMPAIGN_BONUS_LOCK_MS &&
    Number(patch.bonusLockMs) !== NY_CAMPAIGN_LEGACY_BONUS_LOCK_MS
  ) {
    return {
      ok: false,
      statusCode: 400,
      error: 'INVALID_BONUS_LOCK',
      message: 'Campaign bonus lock duration must be 0 (immediate mining activation).'
    };
  }

  const nextEnabled = patch.enabled !== undefined ? patch.enabled === true : current.enabled;
  const nextCampaignId = patch.campaignId !== undefined ? safeCampaignSlug(patch.campaignId) : current.campaignId;

  let nextActivatedAt = current.activatedAt;
  if (patch.activatedAt !== undefined) {
    if (patch.activatedAt === null || patch.activatedAt === '') {
      nextActivatedAt = null;
    } else {
      const parsed = typeof patch.activatedAt === 'number'
        ? patch.activatedAt
        : (typeof patch.activatedAt === 'string' && /^\d+$/.test(patch.activatedAt.trim())
          ? Number(patch.activatedAt.trim())
          : Date.parse(String(patch.activatedAt)));
      if (!Number.isFinite(parsed) || parsed <= 0) {
        return {
          ok: false,
          statusCode: 400,
          error: 'INVALID_ACTIVATION_TIME',
          message: 'activatedAt must be a valid timestamp.'
        };
      }
      nextActivatedAt = Math.floor(parsed);
    }
  } else if (nextEnabled && !nextActivatedAt) {
    // Server-authoritative activation timestamp when enabling without explicit start time
    nextActivatedAt = Math.floor(now);
  }

  if (nextEnabled && !nextActivatedAt) {
    return {
      ok: false,
      statusCode: 400,
      error: 'MISSING_ACTIVATION_TIME',
      message: 'A server-authoritative activatedAt timestamp is required to enable the campaign.'
    };
  }

  if (patch.endsAt !== undefined && nextActivatedAt !== null) {
    const requestedEnd = typeof patch.endsAt === 'number'
      ? patch.endsAt
      : (typeof patch.endsAt === 'string' && /^\d+$/.test(patch.endsAt.trim())
        ? Number(patch.endsAt.trim())
        : Date.parse(String(patch.endsAt)));
    if (!Number.isFinite(requestedEnd) || Math.floor(requestedEnd) !== nextActivatedAt + NY_CAMPAIGN_DURATION_MS) {
      return {
        ok: false,
        statusCode: 400,
        error: 'INVALID_ENDS_AT',
        message: 'endsAt must equal exactly activatedAt + 120 hours.'
      };
    }
  }

  const nextEndsAt = nextActivatedAt ? nextActivatedAt + NY_CAMPAIGN_DURATION_MS : null;

  if (nextEnabled && nextEndsAt && nextEndsAt <= now) {
    return {
      ok: false,
      statusCode: 400,
      error: 'CAMPAIGN_ALREADY_EXPIRED',
      message: 'Cannot enable a campaign whose 120-hour window has already ended.'
    };
  }

  return {
    ok: true,
    config: normalizeNewYearCampaignConfig({
      enabled: nextEnabled,
      campaignId: nextCampaignId,
      activatedAt: nextActivatedAt,
      endsAt: nextEndsAt,
      durationMs: NY_CAMPAIGN_DURATION_MS,
      minDeposit: NY_CAMPAIGN_MIN_DEPOSIT_USDT,
      bonusPercent: NY_CAMPAIGN_BONUS_PERCENT,
      bonusLockMs: NY_CAMPAIGN_BONUS_LOCK_MS,
      dailyRateSource: NY_CAMPAIGN_DAILY_RATE_SOURCE,
      updatedAt: Math.floor(now),
      updatedBy: String(adminActor || 'admin').slice(0, 64)
    }),
    action: nextEnabled ? 'enable_or_schedule' : 'update_disabled'
  };
}

export function calculateOneTimeBonusMicro(amountUsd, bonusPercent = NY_CAMPAIGN_BONUS_PERCENT) {
  const principalMicro = typeof amountUsd === 'bigint' ? amountUsd : toMicroUsd(amountUsd);
  if (principalMicro <= 0n) return 0n;
  const pct = Number(bonusPercent);
  if (!Number.isFinite(pct) || pct <= 0) return 0n;
  const bps = BigInt(Math.round((pct + 1e-12) * 100));
  return (principalMicro * bps + 5000n) / 10000n;
}

export function normalizeCampaignBonuses(raw) {
  if (!Array.isArray(raw)) return [];
  const seenIds = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim();
    if (!id || seenIds.has(id)) continue;
    seenIds.add(id);
    const amountMicro = parseMicroBigInt(item.amountMicro, item.amount);
    const sourceDepositMicro = parseMicroBigInt(item.sourceDepositMicro, item.sourceDepositAmount);
    const pendingMicro = parseMicroBigInt(item.pendingAccruedMicro, item.pendingAccrued);
    const totalEarnedMicro = parseMicroBigInt(item.totalEarnedMicro, item.totalEarned);
    const totalClaimedMicro = parseMicroBigInt(item.totalClaimedMicro, item.totalClaimed);
    const reversed = item.reversed === true || item.status === 'Reversed';
    const refunded = item.refunded === true || item.status === 'Refunded';
    const unlocked = !reversed && !refunded && item.unlocked === true;
    const status = reversed
      ? 'Reversed'
      : refunded
        ? 'Refunded'
        : unlocked
          ? 'Active Mining Power'
          : 'Locked (120h)';

    out.push({
      id,
      campaignId: safeCampaignSlug(item.campaignId),
      campaignName: String(item.campaignName || NY_CAMPAIGN_NAME),
      userId: String(item.userId || '').trim(),
      sourceDepositId: String(item.sourceDepositId || '').trim(),
      sourceTxid: item.sourceTxid ? String(item.sourceTxid).trim().toLowerCase() : '',
      sourceDepositAmount: fromMicroUsd(sourceDepositMicro),
      sourceDepositMicro: sourceDepositMicro.toString(),
      bonusPercent: Number.isFinite(Number(item.bonusPercent)) ? Number(item.bonusPercent) : NY_CAMPAIGN_BONUS_PERCENT,
      amount: fromMicroUsd(amountMicro),
      amountMicro: amountMicro.toString(),
      nonWithdrawable: true,
      grantedAt: Number(item.grantedAt) > 0 ? Math.floor(Number(item.grantedAt)) : 0,
      lockDurationMs: Number.isFinite(Number(item.lockDurationMs)) && Number(item.lockDurationMs) >= 0 ? Math.floor(Number(item.lockDurationMs)) : NY_CAMPAIGN_BONUS_LOCK_MS,
      unlockAt: Number.isFinite(Number(item.unlockAt)) && Number(item.unlockAt) >= 0 ? Math.floor(Number(item.unlockAt)) : 0,
      unlocked,
      unlockedAt: Number(item.unlockedAt) > 0 ? Math.floor(Number(item.unlockedAt)) : null,
      status,
      miningEligible: !reversed && !refunded && unlocked && item.miningEligible !== false,
      miningStartedAt: Number(item.miningStartedAt) > 0 ? Math.floor(Number(item.miningStartedAt)) : null,
      lastAccruedAt: Number(item.lastAccruedAt) > 0 ? Math.floor(Number(item.lastAccruedAt)) : null,
      accrualRemainder: Math.max(0, Math.min(MS_PER_DAY - 1, Math.trunc(Number(item.accrualRemainder) || 0))),
      pendingAccruedMicro: pendingMicro.toString(),
      pendingAccrued: fromMicroUsd(pendingMicro),
      totalEarnedMicro: totalEarnedMicro.toString(),
      totalEarned: fromMicroUsd(totalEarnedMicro),
      totalClaimedMicro: totalClaimedMicro.toString(),
      totalClaimed: fromMicroUsd(totalClaimedMicro),
      dailyRate: Number.isFinite(Number(item.dailyRate)) && Number(item.dailyRate) >= 0 ? Number(item.dailyRate) : 0,
      dailyRateSource: NY_CAMPAIGN_DAILY_RATE_SOURCE,
      tierId: item.tierId ? String(item.tierId) : null,
      tierName: item.tierName ? String(item.tierName) : null,
      reversed,
      refunded,
      reversedAt: Number(item.reversedAt) > 0 ? Math.floor(Number(item.reversedAt)) : null,
      reversalReason: item.reversalReason ? String(item.reversalReason).slice(0, 200) : null,
      migratedImmediateV1: item.migratedImmediateV1 === true,
      updatedAt: Number(item.updatedAt) > 0 ? Math.floor(Number(item.updatedAt)) : 0
    });
  }
  return out;
}

export function isQualifyingCreditedDepositRecord(dep) {
  if (!dep || typeof dep !== 'object') return false;
  if (dep.credited !== true) return false;
  if (dep.reversed === true || dep.refunded === true) return false;
  if (dep.status !== 'Locked (120h)' && dep.status !== 'Completed') return false;
  const micro = toMicroUsd(dep.verifiedAmount ?? dep.amount);
  return micro > 0n;
}

export function getDepositCreditTimestamp(dep) {
  if (!dep || typeof dep !== 'object') return 0;
  const candidates = [dep.approvedAt, dep.creditedAt, dep.timestamp, dep.createdAt];
  for (const val of candidates) {
    const n = Number(val);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return 0;
}

function getNormalizedMiningTiers(miningTiers) {
  const src = Array.isArray(miningTiers) && miningTiers.length > 0 ? miningTiers : DEFAULT_MINING_TIERS;
  return src
    .filter(t => t && typeof t === 'object' && t.enabled !== false)
    .map((t, idx) => ({
      id: String(t.id || `tier_${idx + 1}`).trim(),
      name: String(t.name || `Tier ${idx + 1}`).trim(),
      minAmount: roundUsd(t.minAmount),
      maxAmount: t.maxAmount !== null && t.maxAmount !== undefined && t.maxAmount !== '' ? roundUsd(t.maxAmount) : null,
      dailyRate: Math.round((Number(t.dailyRate) || 0) * 100) / 100
    }))
    .sort((a, b) => a.minAmount - b.minAmount);
}

function getExistingActiveDepositPrincipalMicro(state) {
  if (!state || !Array.isArray(state.deposits)) return 0n;
  const seenIds = new Set();
  const seenTxids = new Set();
  let total = 0n;
  for (const dep of state.deposits) {
    if (!isQualifyingCreditedDepositRecord(dep)) continue;
    const idKey = dep.id ? String(dep.id).trim() : '';
    const txKey = dep.txid ? String(dep.txid).trim().toLowerCase() : '';
    if (idKey && seenIds.has(idKey)) continue;
    if (txKey && seenTxids.has(txKey)) continue;
    if (idKey) seenIds.add(idKey);
    if (txKey) seenTxids.add(txKey);
    const originalMicro = toMicroUsd(dep.verifiedAmount ?? dep.amount);
    const withdrawnMicro = toMicroUsd(Math.max(0, Number(dep.withdrawnPrincipal) || 0));
    const remainingMicro = originalMicro > withdrawnMicro ? originalMicro - withdrawnMicro : 0n;
    total += remainingMicro;
  }
  return total;
}

export function resolveBonusDailyRate(state, bonus, miningTiers) {
  const activeDepMicro = getExistingActiveDepositPrincipalMicro(state);
  const fallbackMicro = bonus
    ? parseMicroBigInt(bonus.sourceDepositMicro, bonus.sourceDepositAmount || bonus.amount)
    : 0n;
  const basisMicro = activeDepMicro > 0n ? activeDepMicro : fallbackMicro;
  const basisUsd = fromMicroUsd(basisMicro);

  // Follow live configured miningTiers when present; fall back to the configured 33.33% rate
  // (never 100% daily) when miningTiers is omitted or empty in the runtime config.
  if (!Array.isArray(miningTiers) || miningTiers.length === 0) {
    return {
      dailyRate: NY_CAMPAIGN_FALLBACK_DAILY_RATE,
      tierId: 'configured_default',
      tierName: 'Configured Rate',
      sourcePrincipal: basisUsd
    };
  }

  const tiers = getNormalizedMiningTiers(miningTiers);
  if (tiers.length === 0) {
    return { dailyRate: 0, tierId: null, tierName: null, sourcePrincipal: basisUsd };
  }

  let matched = null;
  for (const tier of tiers) {
    const minOk = basisUsd >= tier.minAmount;
    const maxOk = tier.maxAmount === null || basisUsd <= tier.maxAmount;
    if (minOk && maxOk) {
      matched = tier;
      break;
    }
  }
  if (!matched) {
    const highest = tiers[tiers.length - 1];
    if (highest && basisUsd >= highest.minAmount) {
      matched = highest;
    }
  }
  if (!matched) {
    return { dailyRate: 0, tierId: null, tierName: null, sourcePrincipal: basisUsd };
  }
  return {
    dailyRate: matched.dailyRate,
    tierId: matched.id,
    tierName: matched.name,
    sourcePrincipal: basisUsd
  };
}

export function evaluateNewYearCampaignEligibility(state, rawCfg, now = Date.now(), options = {}) {
  const cfg = normalizeNewYearCampaignConfig(rawCfg);
  const currentDepositId = options.currentDepositId ? String(options.currentDepositId).trim() : '';
  const currentTxid = options.currentTxid ? String(options.currentTxid).trim().toLowerCase() : '';
  const evalTime = Number.isFinite(Number(options.evalTime)) && Number(options.evalTime) > 0
    ? Math.floor(Number(options.evalTime))
    : Math.floor(now);

  if (!cfg.enabled) {
    return { eligible: false, reason: 'CAMPAIGN_DISABLED', alreadyRewarded: false, config: cfg };
  }
  if (!cfg.activatedAt || !cfg.endsAt) {
    return { eligible: false, reason: 'CAMPAIGN_NOT_CONFIGURED', alreadyRewarded: false, config: cfg };
  }
  if (evalTime < cfg.activatedAt) {
    return { eligible: false, reason: 'CAMPAIGN_NOT_STARTED', alreadyRewarded: false, config: cfg };
  }
  if (evalTime >= cfg.endsAt) {
    return { eligible: false, reason: 'CAMPAIGN_EXPIRED', alreadyRewarded: false, config: cfg };
  }
  if (!state || typeof state !== 'object' || !Array.isArray(state.deposits)) {
    return { eligible: false, reason: 'DEPOSIT_HISTORY_UNAVAILABLE', alreadyRewarded: false, config: cfg };
  }

  const bonuses = normalizeCampaignBonuses(state.campaignBonuses);
  const priorCampaignBonus = bonuses.find(b => b.campaignId === cfg.campaignId);
  if (priorCampaignBonus) {
    return {
      eligible: false,
      reason: priorCampaignBonus.reversed || priorCampaignBonus.refunded
        ? 'BONUS_ALREADY_ISSUED_REVERSED'
        : 'ALREADY_REWARDED',
      alreadyRewarded: true,
      existingBonusId: priorCampaignBonus.id,
      config: cfg
    };
  }

  // Campaign is open to ALL users (both existing and new depositors) — strictly ONE bonus per user per campaign.
  // Eligibility of the specific deposit (credited status, campaign window, >= $15 min) is enforced by evaluateBonusForCreditedDeposit.
  return { eligible: true, reason: 'ELIGIBLE', alreadyRewarded: false, config: cfg };
}

export function evaluateBonusForCreditedDeposit(state, deposit, rawCfg, now = Date.now(), options = {}) {
  const cfg = normalizeNewYearCampaignConfig(rawCfg);
  if (!deposit || typeof deposit !== 'object') {
    return { eligible: false, reason: 'MISSING_DEPOSIT', config: cfg };
  }
  if (!isQualifyingCreditedDepositRecord(deposit)) {
    return { eligible: false, reason: 'DEPOSIT_NOT_CREDITED', config: cfg };
  }

  const creditTs = getDepositCreditTimestamp(deposit) || Math.floor(now);
  const elig = evaluateNewYearCampaignEligibility(state, cfg, now, {
    currentDepositId: deposit.id,
    currentTxid: deposit.txid,
    evalTime: creditTs
  });
  if (!elig.eligible) {
    return { ...elig, eligible: false };
  }

  const depositMicro = toMicroUsd(deposit.verifiedAmount ?? deposit.amount);
  const minMicro = toMicroUsd(cfg.minDeposit);
  if (depositMicro < minMicro) {
    return {
      eligible: false,
      reason: 'BELOW_MIN_DEPOSIT',
      alreadyRewarded: false,
      minDeposit: cfg.minDeposit,
      config: cfg
    };
  }

  const userId = String(options.userId || state?.userId || '').trim();
  if (!userId) {
    return { eligible: false, reason: 'MISSING_USER_ID', alreadyRewarded: false, config: cfg };
  }

  const bonusMicro = calculateOneTimeBonusMicro(depositMicro, cfg.bonusPercent);
  if (bonusMicro <= 0n) {
    return { eligible: false, reason: 'ZERO_BONUS_AMOUNT', alreadyRewarded: false, config: cfg };
  }

  const bonusId = `NY2027-BONUS-${cfg.campaignId}-${userId}`;
  const unlockAt = creditTs;
  const rateInfo = resolveBonusDailyRate(state, {
    sourceDepositMicro: depositMicro.toString(),
    sourceDepositAmount: fromMicroUsd(depositMicro),
    amount: fromMicroUsd(bonusMicro)
  }, options.miningTiers);

  const bonusRecord = {
    id: bonusId,
    campaignId: cfg.campaignId,
    campaignName: cfg.campaignName,
    userId,
    sourceDepositId: String(deposit.id || '').trim(),
    sourceTxid: deposit.txid ? String(deposit.txid).trim().toLowerCase() : '',
    sourceDepositAmount: fromMicroUsd(depositMicro),
    sourceDepositMicro: depositMicro.toString(),
    bonusPercent: cfg.bonusPercent,
    amount: fromMicroUsd(bonusMicro),
    amountMicro: bonusMicro.toString(),
    nonWithdrawable: true,
    grantedAt: creditTs,
    lockDurationMs: 0,
    unlockAt,
    unlocked: true,
    unlockedAt: creditTs,
    status: 'Active Mining Power',
    miningEligible: true,
    miningStartedAt: creditTs,
    lastAccruedAt: creditTs,
    accrualRemainder: 0,
    pendingAccruedMicro: '0',
    pendingAccrued: 0,
    totalEarnedMicro: '0',
    totalEarned: 0,
    totalClaimedMicro: '0',
    totalClaimed: 0,
    dailyRate: rateInfo.dailyRate,
    dailyRateSource: NY_CAMPAIGN_DAILY_RATE_SOURCE,
    tierId: rateInfo.tierId,
    tierName: rateInfo.tierName,
    reversed: false,
    refunded: false,
    reversedAt: null,
    reversalReason: null,
    migratedImmediateV1: false,
    updatedAt: Math.floor(now)
  };

  const historyEntry = {
    id: bonusId,
    type: 'campaign_deposit_bonus',
    taskId: 'campaign_deposit_bonus',
    campaignId: cfg.campaignId,
    bonusId,
    depositId: bonusRecord.sourceDepositId,
    txid: bonusRecord.sourceTxid,
    amount: 0,
    bonusPrincipal: bonusRecord.amount,
    nonWithdrawable: true,
    status: 'Active Mining Power',
    unlockAt,
    description: `2027 New Year 100% One-Time Bonus ($${bonusRecord.amount.toFixed(2)} non-withdrawable mining power, active immediately at ${rateInfo.dailyRate}% daily)`,
    timestamp: creditTs
  };

  return {
    eligible: true,
    reason: 'ELIGIBLE',
    alreadyRewarded: false,
    bonus: bonusRecord,
    historyEntry,
    config: cfg
  };
}

export function unlockMatureCampaignBonusesSync(state, now = Date.now()) {
  if (!state || !Array.isArray(state.campaignBonuses) || state.campaignBonuses.length === 0) {
    return false;
  }
  let changed = false;
  const safeNow = Math.floor(now);
  const normalized = normalizeCampaignBonuses(state.campaignBonuses);
  for (let i = 0; i < normalized.length; i++) {
    const b = normalized[i];
    if (b.reversed || b.refunded) continue;
    // Idempotent policy migration: activate existing valid locked NY2027 bonus records immediately
    // while keeping nonWithdrawable strictly true and never crediting bonus principal twice.
    if (!b.unlocked || b.lockDurationMs !== 0 || b.status !== 'Active Mining Power' || !b.miningEligible) {
      const wasLocked = !b.unlocked;
      b.unlocked = true;
      b.unlockedAt = b.unlockedAt || safeNow;
      b.lockDurationMs = 0;
      b.unlockAt = b.grantedAt > 0 ? b.grantedAt : safeNow;
      b.status = 'Active Mining Power';
      b.miningEligible = true;
      b.nonWithdrawable = true;
      b.miningStartedAt = b.miningStartedAt || safeNow;
      b.lastAccruedAt = wasLocked ? safeNow : (b.lastAccruedAt || safeNow);
      b.migratedImmediateV1 = wasLocked ? true : b.migratedImmediateV1;
      b.updatedAt = safeNow;
      changed = true;
    }
  }
  if (changed) {
    state.campaignBonuses = normalized;
  }
  return changed;
}

export function syncCampaignBonusMiningState(state, appConfig = {}, now = Date.now(), options = {}) {
  const accrueOnly = options.accrueOnly === true;
  const forceCommitAccrual = options.forceCommitAccrual === true;
  const miningEnabled = appConfig?.miningEnabled !== false && state?.miningDisabled !== true;
  const miningTiers = appConfig?.miningTiers;

  if (!state || typeof state !== 'object') {
    return {
      changed: false,
      claimedAmount: 0,
      claimedMicro: 0n,
      pendingAccrued: 0,
      totalEarned: 0,
      lockedBonusBalance: 0,
      activeBonusPrincipal: 0,
      dailyReward: 0,
      dailyRate: 0,
      historyEntries: []
    };
  }

  let changed = unlockMatureCampaignBonusesSync(state, now);
  const bonuses = normalizeCampaignBonuses(state.campaignBonuses);
  if (bonuses.length === 0) {
    return {
      changed,
      claimedAmount: 0,
      claimedMicro: 0n,
      pendingAccrued: 0,
      totalEarned: 0,
      lockedBonusBalance: 0,
      activeBonusPrincipal: 0,
      dailyReward: 0,
      dailyRate: 0,
      historyEntries: []
    };
  }

  let lockedMicro = 0n;
  let activePrincipalMicro = 0n;
  let totalPendingMicro = 0n;
  let totalEarnedMicro = 0n;
  let totalDailyRewardMicro = 0n;
  let totalClaimedMicro = 0n;
  let effectiveRate = 0;
  const historyEntries = [];

  for (let i = 0; i < bonuses.length; i++) {
    const b = bonuses[i];
    if (b.reversed || b.refunded) continue;
    const principalMicro = parseMicroBigInt(b.amountMicro, b.amount);
    if (principalMicro <= 0n) continue;

    const rateInfo = resolveBonusDailyRate(state, b, miningTiers);
    if (b.dailyRate !== rateInfo.dailyRate || b.tierId !== rateInfo.tierId || b.tierName !== rateInfo.tierName) {
      b.dailyRate = rateInfo.dailyRate;
      b.tierId = rateInfo.tierId;
      b.tierName = rateInfo.tierName;
      changed = true;
    }

    const dailyRewardMicro = calcDailyRewardMicro(principalMicro, rateInfo.dailyRate);

    if (!b.unlocked) {
      lockedMicro += principalMicro;
      totalEarnedMicro += parseMicroBigInt(b.totalEarnedMicro, b.totalEarned);
      continue;
    }

    activePrincipalMicro += principalMicro;
    totalDailyRewardMicro += dailyRewardMicro;
    if (rateInfo.dailyRate > effectiveRate) effectiveRate = rateInfo.dailyRate;

    let pendingMicro = parseMicroBigInt(b.pendingAccruedMicro, b.pendingAccrued);
    let earnedMicro = parseMicroBigInt(b.totalEarnedMicro, b.totalEarned);
    let claimedMicro = parseMicroBigInt(b.totalClaimedMicro, b.totalClaimed);
    let remainder = b.accrualRemainder || 0;
    const anchorTs = Math.max(b.unlockAt || 0, b.lastAccruedAt || b.unlockAt || now);

    if (miningEnabled && dailyRewardMicro > 0n && now > anchorTs) {
      const elapsedMs = now - anchorTs;
      const shouldCommit = !accrueOnly || forceCommitAccrual || elapsedMs >= ACCRUAL_PERSIST_INTERVAL_MS;
      const acc = calcElapsedAccrualMicro(elapsedMs, dailyRewardMicro, remainder);
      pendingMicro += acc.accruedMicro;
      earnedMicro += acc.accruedMicro;
      if (shouldCommit) {
        b.lastAccruedAt = Math.floor(now);
        b.accrualRemainder = acc.remainder;
        b.pendingAccruedMicro = pendingMicro.toString();
        b.pendingAccrued = fromMicroUsd(pendingMicro);
        b.totalEarnedMicro = earnedMicro.toString();
        b.totalEarned = fromMicroUsd(earnedMicro);
        b.updatedAt = Math.floor(now);
        changed = true;
      }
    } else if (!miningEnabled && b.lastAccruedAt !== Math.floor(now)) {
      b.lastAccruedAt = Math.floor(now);
      changed = true;
    }

    if (!accrueOnly && miningEnabled) {
      const settleMicro = roundSettlementMicro(pendingMicro);
      if (settleMicro >= 1000n) {
        pendingMicro -= settleMicro;
        claimedMicro += settleMicro;
        totalClaimedMicro += settleMicro;
        b.pendingAccruedMicro = pendingMicro.toString();
        b.pendingAccrued = fromMicroUsd(pendingMicro);
        b.totalClaimedMicro = claimedMicro.toString();
        b.totalClaimed = fromMicroUsd(claimedMicro);
        b.totalEarnedMicro = earnedMicro.toString();
        b.totalEarned = fromMicroUsd(earnedMicro);
        b.lastAccruedAt = Math.floor(now);
        b.updatedAt = Math.floor(now);
        changed = true;

        const settleAmount = fromMicroUsd(settleMicro);
        const hId = options.historyId
          ? `${options.historyId}-${b.campaignId}`
          : `NY2027-MINING-${b.id}-${Math.floor(now)}`;
        historyEntries.push({
          id: hId,
          type: 'campaign_bonus_mining',
          taskId: 'campaign_bonus_mining',
          campaignId: b.campaignId,
          bonusId: b.id,
          amount: settleAmount,
          bonusPrincipal: b.amount,
          dailyRate: rateInfo.dailyRate,
          tierName: rateInfo.tierName,
          description: `2027 Bonus Mining Claim (${rateInfo.dailyRate}% daily on $${b.amount.toFixed(2)} bonus)`,
          timestamp: Math.floor(now)
        });
      }
    }

    totalPendingMicro += pendingMicro;
    totalEarnedMicro += earnedMicro;
  }

  if (changed) {
    state.campaignBonuses = bonuses;
  }

  const totalClaimedUsd = fromMicroUsd(totalClaimedMicro);
  if (totalClaimedMicro > 0n) {
    state.balance = addBalanceUsd(state.balance || 0, totalClaimedUsd);
    state.totalEarned = addBalanceUsd(state.totalEarned || 0, totalClaimedUsd);
    state.miningEarnings = addBalanceUsd(state.miningEarnings || 0, totalClaimedUsd);
    if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
    for (const entry of historyEntries) {
      if (!state.rewardHistory.some(r => r && r.id === entry.id)) {
        state.rewardHistory.push(entry);
      }
    }
    if (state.rewardHistory.length > 500) {
      state.rewardHistory = state.rewardHistory.slice(-500);
    }
  }

  return {
    changed: changed || totalClaimedMicro > 0n,
    claimedAmount: totalClaimedUsd,
    claimedMicro: totalClaimedMicro,
    pendingAccrued: fromMicroUsd(totalPendingMicro),
    totalEarned: fromMicroUsd(totalEarnedMicro),
    lockedBonusBalance: fromMicroUsd(lockedMicro),
    activeBonusPrincipal: fromMicroUsd(activePrincipalMicro),
    dailyReward: fromMicroUsd(totalDailyRewardMicro),
    dailyRate: effectiveRate,
    historyEntries
  };
}

export function reverseCampaignBonusForDeposit(state, depositRef, now = Date.now(), reason = 'Qualifying deposit reversed') {
  if (!state || !Array.isArray(state.campaignBonuses) || state.campaignBonuses.length === 0) {
    return { reversed: false, bonus: null, historyEntry: null };
  }
  const refId = String(depositRef?.depositId || depositRef?.id || depositRef || '').trim();
  const refTx = String(depositRef?.txid || '').trim().toLowerCase();
  if (!refId && !refTx) {
    return { reversed: false, bonus: null, historyEntry: null };
  }

  const bonuses = normalizeCampaignBonuses(state.campaignBonuses);
  const target = bonuses.find(b => (
    !b.reversed &&
    ((refId && b.sourceDepositId === refId) || (refTx && b.sourceTxid && b.sourceTxid === refTx))
  ));
  if (!target) {
    return { reversed: false, bonus: null, historyEntry: null };
  }

  target.reversed = true;
  target.refunded = reason.toLowerCase().includes('refund');
  target.status = 'Reversed';
  target.unlocked = false;
  target.miningEligible = false;
  target.pendingAccrued = 0;
  target.pendingAccruedMicro = '0';
  target.reversedAt = Math.floor(now);
  target.reversalReason = String(reason || 'Qualifying deposit reversed').slice(0, 200);
  target.updatedAt = Math.floor(now);
  state.campaignBonuses = bonuses;

  const historyEntry = {
    id: `NY2027-REV-${target.id}`,
    type: 'campaign_bonus_reversal',
    taskId: 'campaign_bonus_reversal',
    campaignId: target.campaignId,
    bonusId: target.id,
    depositId: target.sourceDepositId,
    txid: target.sourceTxid,
    amount: 0,
    bonusPrincipalReversed: target.amount,
    status: 'Reversed',
    description: `2027 New Year Bonus Reversed ($${target.amount.toFixed(2)} USDT — ${target.reversalReason})`,
    timestamp: Math.floor(now)
  };

  if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
  if (!state.rewardHistory.some(r => r && r.id === historyEntry.id)) {
    state.rewardHistory.push(historyEntry);
  }
  return { reversed: true, bonus: target, historyEntry };
}

export function buildPublicNewYearCampaignPayload(state, rawCfg, now = Date.now(), appConfig = {}) {
  const cfg = normalizeNewYearCampaignConfig(rawCfg);
  const active = isCampaignWindowActive(cfg, now);
  const expired = isCampaignExpired(cfg, now);
  const elig = evaluateNewYearCampaignEligibility(state, cfg, now);
  const bonuses = state && Array.isArray(state.campaignBonuses)
    ? normalizeCampaignBonuses(state.campaignBonuses)
    : [];

  let lockedMicro = 0n;
  let activePrincipalMicro = 0n;
  let pendingMicro = 0n;
  let earnedMicro = 0n;
  let claimedMicro = 0n;
  let dailyRewardMicro = 0n;
  let projectedDailyRewardMicro = 0n;
  let effectiveRate = 0;
  let configuredRate = 0;

  for (const b of bonuses) {
    if (b.reversed || b.refunded) continue;
    const principalMicro = parseMicroBigInt(b.amountMicro, b.amount);
    const rateInfo = resolveBonusDailyRate(state, b, appConfig?.miningTiers);
    const projectedForBonus = calcDailyRewardMicro(principalMicro, rateInfo.dailyRate);
    projectedDailyRewardMicro += projectedForBonus;
    if (rateInfo.dailyRate > configuredRate) configuredRate = rateInfo.dailyRate;
    if (!b.unlocked) {
      lockedMicro += principalMicro;
    } else {
      activePrincipalMicro += principalMicro;
      dailyRewardMicro += projectedForBonus;
      if (rateInfo.dailyRate > effectiveRate) effectiveRate = rateInfo.dailyRate;
    }
    pendingMicro += parseMicroBigInt(b.pendingAccruedMicro, b.pendingAccrued);
    earnedMicro += parseMicroBigInt(b.totalEarnedMicro, b.totalEarned);
    claimedMicro += parseMicroBigInt(b.totalClaimedMicro, b.totalClaimed);
  }

  return {
    enabled: cfg.enabled,
    active,
    expired,
    campaignId: cfg.campaignId,
    campaignName: cfg.campaignName,
    activatedAt: cfg.activatedAt,
    endsAt: cfg.endsAt,
    durationMs: cfg.durationMs,
    originalDurationMs: NY_CAMPAIGN_ORIGINAL_DURATION_MS,
    extensionMs: NY_CAMPAIGN_EXTENSION_MS,
    durationHours: NY_CAMPAIGN_DURATION_HOURS,
    extended: true,
    extendedHours: 48,
    minDeposit: cfg.minDeposit,
    bonusPercent: cfg.bonusPercent,
    bonusLockMs: cfg.bonusLockMs,
    dailyRateSource: cfg.dailyRateSource,
    nonWithdrawable: true,
    eligible: elig.eligible,
    eligibleForBanner: Boolean(active && elig.eligible && !elig.alreadyRewarded),
    alreadyRewarded: Boolean(elig.alreadyRewarded),
    ineligibilityReason: elig.eligible ? null : elig.reason,
    lockedAfterStart: hasCampaignStarted(cfg, now),
    serverTime: Math.floor(now),
    remainingMs: active && cfg.endsAt ? Math.max(0, cfg.endsAt - Math.floor(now)) : 0,
    bonuses,
    bonusMiningPower: roundBalanceUsd(fromMicroUsd(lockedMicro + activePrincipalMicro)),
    lockedBonusBalance: roundBalanceUsd(fromMicroUsd(lockedMicro)),
    activeBonusPrincipal: roundBalanceUsd(fromMicroUsd(activePrincipalMicro)),
    bonusPendingAccrued: fromMicroUsd(pendingMicro),
    bonusTotalEarned: fromMicroUsd(earnedMicro),
    bonusTotalClaimed: fromMicroUsd(claimedMicro),
    bonusDailyReward: fromMicroUsd(dailyRewardMicro),
    bonusProjectedDailyReward: fromMicroUsd(projectedDailyRewardMicro),
    bonusDailyRate: effectiveRate,
    bonusConfiguredRate: configuredRate || resolveBonusDailyRate(state, null, appConfig?.miningTiers).dailyRate
  };
}

export function maskUserIdForCampaignAdmin(userId) {
  const s = String(userId || '').trim();
  if (!s) return 'unknown';
  if (s.length <= 4) return `${s[0]}***`;
  return `${s.slice(0, 3)}***${s.slice(-3)}`;
}
