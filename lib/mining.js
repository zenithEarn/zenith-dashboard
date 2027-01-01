import { roundUsd, roundBalanceUsd, toMicroUsd, fromMicroUsd, addBalanceUsd, calculateUserBalances } from './balances.js';

export const DEFAULT_MINING_TIERS = [
  { id: 'starter', name: 'Starter', minAmount: 3, maxAmount: 14.99, dailyRate: 33.33, enabled: true },
  { id: 'bronze', name: 'Bronze', minAmount: 15, maxAmount: 24.99, dailyRate: 33.33, enabled: true },
  { id: 'silver', name: 'Silver', minAmount: 25, maxAmount: 49.99, dailyRate: 33.33, enabled: true },
  { id: 'gold', name: 'Gold', minAmount: 50, maxAmount: 99.99, dailyRate: 33.33, enabled: true },
  { id: 'vip', name: 'VIP', minAmount: 100, maxAmount: null, dailyRate: 33.33, enabled: true }
];

export const FREE_MINING_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const MS_PER_DAY = FREE_MINING_COOLDOWN_MS;
const MS_PER_DAY_BIGINT = BigInt(MS_PER_DAY);
const ACCRUAL_PERSIST_INTERVAL_MS = 15 * 1000;

function calcDailyDepositRewardMicro(principalUsd, dailyRatePct) {
  const principalMicro = toMicroUsd(principalUsd);
  const rateNum = Number(dailyRatePct);
  if (principalMicro <= 0n || !Number.isFinite(rateNum) || rateNum <= 0) return 0n;
  const rateMicroPct = BigInt(Math.round((rateNum + 1e-12) * 1000000));
  return (principalMicro * rateMicroPct + 50000000n) / 100000000n;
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

function roundMiningSettlementMicro(pendingMicro) {
  if (pendingMicro <= 0n) return 0n;
  return (pendingMicro / 1000n) * 1000n;
}

export function roundMiningRate(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return fromMicroUsd(toMicroUsd(num));
}

export function roundMiningSettlement(value) {
  const micro = toMicroUsd(value);
  if (micro <= 0n) return 0;
  return fromMicroUsd(roundMiningSettlementMicro(micro));
}

function formatHms(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = String(Math.floor(s / 3600)).padStart(2, '0');
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const sec = String(s % 60).padStart(2, '0');
  return `${h}:${m}:${sec}`;
}

const NON_ELIGIBLE_DEPOSIT_STATUSES = new Set([
  'pending',
  'pending review',
  'pending_review',
  'rejected',
  'failed',
  'refunded',
  'reversed',
  'cancelled',
  'canceled',
  'expired'
]);

export function isDepositEligibleForMining(dep) {
  if (!dep || typeof dep !== 'object') return false;
  if (dep.credited !== true) return false;
  if (dep.reversed === true || dep.refunded === true) return false;
  const st = String(dep.status || '').trim().toLowerCase();
  if (st && NON_ELIGIBLE_DEPOSIT_STATUSES.has(st)) return false;
  const amt = roundUsd(dep.verifiedAmount ?? dep.amount);
  return amt > 0;
}

export function getDepositRemainingPrincipal(dep) {
  if (!isDepositEligibleForMining(dep)) return 0;
  const original = roundUsd(dep.verifiedAmount ?? dep.amount);
  const withdrawn = roundUsd(Math.max(0, Math.min(original, Number(dep.withdrawnPrincipal) || 0)));
  return roundUsd(Math.max(0, original - withdrawn));
}

export function getUniqueCreditedDeposits(deposits) {
  if (!Array.isArray(deposits) || deposits.length === 0) {
    return {
      uniqueDeposits: [],
      activePrincipal: 0,
      lockedPrincipal: 0,
      unlockedPrincipal: 0,
      originalPrincipalTotal: 0,
      withdrawnPrincipalTotal: 0,
      activeDepositsCount: 0
    };
  }
  const seenIds = new Set();
  const seenTxids = new Set();
  const uniqueDeposits = [];
  let sumRemaining = 0;
  let sumLocked = 0;
  let sumUnlocked = 0;
  let sumOriginal = 0;
  let sumWithdrawn = 0;
  let activeCount = 0;

  for (const dep of deposits) {
    if (!isDepositEligibleForMining(dep)) continue;
    const idKey = dep.id ? String(dep.id).trim() : '';
    const txKey = dep.txid ? String(dep.txid).trim().toLowerCase() : '';
    if (idKey && seenIds.has(idKey)) continue;
    if (txKey && seenTxids.has(txKey)) continue;
    if (idKey) seenIds.add(idKey);
    if (txKey) seenTxids.add(txKey);

    const originalPrincipal = roundUsd(dep.verifiedAmount ?? dep.amount);
    const withdrawnPrincipal = roundUsd(Math.max(0, Math.min(originalPrincipal, Number(dep.withdrawnPrincipal) || 0)));
    const remainingPrincipal = roundUsd(Math.max(0, originalPrincipal - withdrawnPrincipal));
    const isLocked = dep.status === 'Locked (120h)' && dep.unlocked !== true;

    uniqueDeposits.push({
      ...dep,
      _principal: remainingPrincipal,
      _originalPrincipal: originalPrincipal,
      _withdrawnPrincipal: withdrawnPrincipal,
      _isLocked: isLocked
    });

    sumOriginal += originalPrincipal;
    sumWithdrawn += withdrawnPrincipal;
    sumRemaining += remainingPrincipal;
    if (isLocked) {
      sumLocked += remainingPrincipal;
    } else {
      sumUnlocked += remainingPrincipal;
    }
    if (remainingPrincipal > 0) {
      activeCount += 1;
    }
  }

  return {
    uniqueDeposits,
    activePrincipal: roundUsd(sumRemaining),
    lockedPrincipal: roundUsd(sumLocked),
    unlockedPrincipal: roundUsd(sumUnlocked),
    originalPrincipalTotal: roundUsd(sumOriginal),
    withdrawnPrincipalTotal: roundUsd(sumWithdrawn),
    activeDepositsCount: activeCount
  };
}

const NON_MINING_ADJUSTMENT_SOURCES = new Set([
  'referral_reward',
  'referral_commission',
  'referral_deposit',
  'campaign_bonus',
  'gift_pack',
  'mining_earnings'
]);

function isLegitimateAdminPrincipalCredit(adj) {
  if (!adj || typeof adj !== 'object') return false;
  if (adj.operation !== 'credit') return false;
  if (adj.balanceType !== 'main' && adj.balanceType !== 'locked') return false;
  if (
    adj.excludeFromMining === true ||
    adj.isCampaignBonus === true ||
    adj.isBonus === true ||
    adj.isEarnings === true ||
    adj.isReferralReward === true ||
    adj.isGift === true
  ) {
    return false;
  }
  const sourceLower = String(adj.source || '').trim().toLowerCase();
  if (sourceLower && NON_MINING_ADJUSTMENT_SOURCES.has(sourceLower)) return false;
  const reasonLower = String(adj.reason || '').toLowerCase();
  if (reasonLower.includes('campaign bonus') || reasonLower.includes('new year bonus') || reasonLower.includes('bonus principal')) return false;
  return toMicroUsd(adj.amount || 0) > 0n;
}

export function getEligibleBalanceMiningBreakdown(state) {
  const depInfo = getUniqueCreditedDeposits(state?.deposits);
  const lockedDepositMicro = toMicroUsd(depInfo.lockedPrincipal);
  const unlockedDepositMicro = toMicroUsd(depInfo.unlockedPrincipal);
  const depositPrincipalMicro = lockedDepositMicro + unlockedDepositMicro;

  const mainBalanceRawMicro = toMicroUsd(state?.balance || 0);
  const mainBalanceMicro = mainBalanceRawMicro > 0n ? mainBalanceRawMicro : 0n;
  const lockedBalanceRawMicro = toMicroUsd(state?.lockedBalance || 0);
  const lockedBalanceMicro = lockedBalanceRawMicro > 0n ? lockedBalanceRawMicro : 0n;

  const prevReservedMainMicro = toMicroUsd(Math.max(0, Number(state?.miningReservedMain) || 0));
  const prevReservedLockedMicro = toMicroUsd(Math.max(0, Number(state?.miningReservedLocked) || 0));
  const prevIds = Array.isArray(state?.miningAllocatedAdjustmentIds)
    ? state.miningAllocatedAdjustmentIds.map(String).filter(Boolean)
    : [];
  const processedSet = new Set(prevIds);

  let nextReservedMainMicro = prevReservedMainMicro;
  let nextReservedLockedMicro = prevReservedLockedMicro;
  let idsAdded = false;

  const adjustments = Array.isArray(state?.balanceAdjustments) ? state.balanceAdjustments : [];
  // Process chronologically (oldest -> newest) so credits/debits apply in exact order
  const orderedAdj = adjustments
    .filter(a => a && typeof a === 'object' && a.id)
    .slice()
    .sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));

  for (const adj of orderedAdj) {
    const adjId = String(adj.id).trim();
    const idemKey = adj.idempotencyKey ? `idem:${String(adj.idempotencyKey).trim()}` : '';
    if (!adjId || processedSet.has(adjId) || (idemKey && processedSet.has(idemKey))) continue;
    const adjMicro = toMicroUsd(Math.max(0, Number(adj.amount) || 0));
    if (isLegitimateAdminPrincipalCredit(adj)) {
      if (adj.balanceType === 'main') {
        nextReservedMainMicro += adjMicro;
      } else if (adj.balanceType === 'locked') {
        nextReservedLockedMicro += adjMicro;
      }
    }
    processedSet.add(adjId);
    if (idemKey) processedSet.add(idemKey);
    idsAdded = true;
  }

  // Legitimate locked balance beyond deposit-backed locked principal also qualifies automatically
  const maxReservedLockedMicro = lockedBalanceMicro > lockedDepositMicro ? lockedBalanceMicro - lockedDepositMicro : 0n;
  if (maxReservedLockedMicro > nextReservedLockedMicro) {
    nextReservedLockedMicro = maxReservedLockedMicro;
  }

  // Strict non-overlap caps: never reserve more than available non-deposit cash balance
  const maxReservedMainMicro = mainBalanceMicro > unlockedDepositMicro ? mainBalanceMicro - unlockedDepositMicro : 0n;
  if (nextReservedMainMicro > maxReservedMainMicro) {
    nextReservedMainMicro = maxReservedMainMicro;
  }
  if (nextReservedLockedMicro > maxReservedLockedMicro) {
    nextReservedLockedMicro = maxReservedLockedMicro;
  }

  const nextReservedMain = roundBalanceUsd(fromMicroUsd(nextReservedMainMicro));
  const nextReservedLocked = roundBalanceUsd(fromMicroUsd(nextReservedLockedMicro));
  const balanceAllocatedMicro = nextReservedMainMicro + nextReservedLockedMicro;
  const totalActiveMicro = depositPrincipalMicro + balanceAllocatedMicro;

  const changed = Boolean(
    nextReservedMainMicro !== prevReservedMainMicro ||
    nextReservedLockedMicro !== prevReservedLockedMicro ||
    idsAdded
  );

  return {
    ...depInfo,
    depositPrincipal: roundBalanceUsd(fromMicroUsd(depositPrincipalMicro)),
    reservedMain: nextReservedMain,
    reservedLocked: nextReservedLocked,
    balanceAllocatedPrincipal: roundBalanceUsd(fromMicroUsd(balanceAllocatedMicro)),
    totalReservedMiningPrincipal: roundBalanceUsd(fromMicroUsd(balanceAllocatedMicro)),
    activePrincipal: roundBalanceUsd(fromMicroUsd(totalActiveMicro)),
    lockedPrincipal: roundBalanceUsd(fromMicroUsd(lockedDepositMicro + nextReservedLockedMicro)),
    unlockedPrincipal: roundBalanceUsd(fromMicroUsd(unlockedDepositMicro + nextReservedMainMicro)),
    changed,
    nextProcessedIds: [...processedSet].slice(-1000)
  };
}

export function reconcileBalanceMiningAllocations(state) {
  if (!state || typeof state !== 'object') {
    return { changed: false, reservedMain: 0, reservedLocked: 0, balanceAllocatedPrincipal: 0, depositPrincipal: 0, activePrincipal: 0 };
  }
  const b = getEligibleBalanceMiningBreakdown(state);
  if (b.changed) {
    state.miningReservedMain = b.reservedMain;
    state.miningReservedLocked = b.reservedLocked;
    state.miningAllocatedAdjustmentIds = b.nextProcessedIds;
  }
  return b;
}

function applyPrincipalReductionToDeposits(state, reductionAmount, options = {}) {
  const bucket = options.bucket === 'locked' ? 'locked' : 'unlocked';
  let toReduce = roundUsd(Math.max(0, Number(reductionAmount) || 0));
  if (!state || !Array.isArray(state.deposits) || !(toReduce > 0)) {
    return { reducedTotal: 0, reductions: [] };
  }

  const { uniqueDeposits } = getUniqueCreditedDeposits(state.deposits);
  const candidates = uniqueDeposits
    .filter(d => (bucket === 'locked' ? d._isLocked : !d._isLocked) && d._principal > 0)
    .sort((a, b) => ((Number(a.approvedAt) || Number(a.createdAt) || 0) - (Number(b.approvedAt) || Number(b.createdAt) || 0)));

  const reductions = [];
  let reducedTotal = 0;

  for (const cand of candidates) {
    if (!(toReduce > 0)) break;
    const take = roundUsd(Math.min(cand._principal, toReduce));
    if (!(take > 0)) continue;

    const newWithdrawn = roundUsd(Math.min(cand._originalPrincipal, cand._withdrawnPrincipal + take));
    const candId = cand.id ? String(cand.id) : '';
    const candTx = cand.txid ? String(cand.txid).toLowerCase() : '';

    for (let i = 0; i < state.deposits.length; i++) {
      const row = state.deposits[i];
      if (!row || typeof row !== 'object') continue;
      const matchesId = candId && String(row.id || '') === candId;
      const matchesTx = candTx && String(row.txid || '').toLowerCase() === candTx;
      if (matchesId || matchesTx) {
        state.deposits[i] = {
          ...row,
          withdrawnPrincipal: newWithdrawn
        };
      }
    }

    reductions.push({ depositId: candId || candTx, amount: take });
    reducedTotal = roundUsd(reducedTotal + take);
    toReduce = roundUsd(Math.max(0, toReduce - take));
  }

  return { reducedTotal, reductions };
}

export function applyWithdrawalPrincipalReduction(state, newBalanceOverride) {
  if (!state || !Array.isArray(state.deposits) || state.deposits.length === 0) {
    return { reducedTotal: 0, reductions: [] };
  }
  const { unlockedPrincipal } = getUniqueCreditedDeposits(state.deposits);
  const effectiveBalance = roundUsd(Math.max(0, Number(newBalanceOverride !== undefined ? newBalanceOverride : state.balance) || 0));
  const excess = roundUsd(Math.max(0, unlockedPrincipal - effectiveBalance));
  if (!(excess > 0)) {
    return { reducedTotal: 0, reductions: [] };
  }
  return applyPrincipalReductionToDeposits(state, excess, { bucket: 'unlocked' });
}

export function restoreWithdrawalPrincipalReductions(state, withdrawal) {
  if (!state || !Array.isArray(state.deposits) || !withdrawal || typeof withdrawal !== 'object') {
    return { restoredTotal: 0 };
  }
  const reductions = Array.isArray(withdrawal.principalReductions) ? withdrawal.principalReductions : [];
  if (reductions.length === 0) {
    return { restoredTotal: 0 };
  }

  let restoredTotal = 0;
  for (const item of reductions) {
    const depId = item && item.depositId ? String(item.depositId) : '';
    const restoreAmt = roundUsd(Math.max(0, Number(item && item.amount) || 0));
    if (!depId || !(restoreAmt > 0)) continue;

    let appliedRestore = 0;
    for (let i = 0; i < state.deposits.length; i++) {
      const row = state.deposits[i];
      if (!row || typeof row !== 'object') continue;
      if (String(row.id || '') === depId || String(row.txid || '').toLowerCase() === depId.toLowerCase()) {
        const currentWithdrawn = roundUsd(Math.max(0, Number(row.withdrawnPrincipal) || 0));
        const actualRestore = roundUsd(Math.min(currentWithdrawn, restoreAmt));
        if (actualRestore > 0) {
          state.deposits[i] = {
            ...row,
            withdrawnPrincipal: roundUsd(Math.max(0, currentWithdrawn - actualRestore))
          };
          appliedRestore = Math.max(appliedRestore, actualRestore);
        }
      }
    }
    restoredTotal = roundUsd(restoredTotal + appliedRestore);
  }

  // Never allow unlocked principal to exceed current available balance after restoration
  applyWithdrawalPrincipalReduction(state, state.balance);
  return { restoredTotal };
}

export function reconcileDepositPrincipalsWithBalances(state, { scope = 'both' } = {}) {
  if (!state || !Array.isArray(state.deposits) || state.deposits.length === 0) {
    return { changed: false, unlockedReduced: 0, lockedReduced: 0 };
  }
  let unlockedReduced = 0;
  let lockedReduced = 0;

  if (scope === 'both' || scope === 'unlocked') {
    const { unlockedPrincipal } = getUniqueCreditedDeposits(state.deposits);
    const balCap = roundUsd(Math.max(0, Number(state.balance) || 0));
    const excessUnlocked = roundUsd(Math.max(0, unlockedPrincipal - balCap));
    if (excessUnlocked > 0) {
      unlockedReduced = applyPrincipalReductionToDeposits(state, excessUnlocked, { bucket: 'unlocked' }).reducedTotal;
    }
  }

  if (scope === 'both' || scope === 'locked') {
    const { lockedPrincipal } = getUniqueCreditedDeposits(state.deposits);
    const lockedCap = roundUsd(Math.max(0, Number(state.lockedBalance) || 0));
    const excessLocked = roundUsd(Math.max(0, lockedPrincipal - lockedCap));
    if (excessLocked > 0) {
      lockedReduced = applyPrincipalReductionToDeposits(state, excessLocked, { bucket: 'locked' }).reducedTotal;
    }
  }

  return {
    changed: unlockedReduced > 0 || lockedReduced > 0,
    unlockedReduced,
    lockedReduced
  };
}

export function matchMiningTier(amount, tiers = DEFAULT_MINING_TIERS) {
  const numericAmount = roundUsd(amount);
  if (!(numericAmount > 0)) return null;

  const source = Array.isArray(tiers) && tiers.length > 0 ? tiers : DEFAULT_MINING_TIERS;
  const enabledSorted = source
    .filter(t => t && t.enabled !== false && Number(t.minAmount) > 0 && Number(t.dailyRate) > 0)
    .map(t => ({
      id: String(t.id || t.name || 'tier').toLowerCase(),
      name: String(t.name || 'Tier'),
      minAmount: Number(t.minAmount),
      maxAmount: (t.maxAmount === null || t.maxAmount === undefined || t.maxAmount === '') ? null : Number(t.maxAmount),
      dailyRate: Number(t.dailyRate)
    }))
    .sort((a, b) => a.minAmount - b.minAmount);

  if (enabledSorted.length === 0) return null;
  if (numericAmount < enabledSorted[0].minAmount) return null;

  for (let i = enabledSorted.length - 1; i >= 0; i--) {
    const t = enabledSorted[i];
    const max = t.maxAmount === null ? Infinity : t.maxAmount;
    if (numericAmount >= t.minAmount && numericAmount <= max) {
      return t;
    }
  }

  // Fallback: highest enabled tier whose minAmount <= numericAmount (handles gaps or disabled middle tiers)
  for (let i = enabledSorted.length - 1; i >= 0; i--) {
    if (numericAmount >= enabledSorted[i].minAmount) {
      return enabledSorted[i];
    }
  }

  return null;
}

export function calculateFreeMiningAccrual(state, config = {}, now = Date.now()) {
  const freeDailyReward = roundMiningRate(
    Number.isFinite(Number(config?.freeMiningReward)) && Number(config.freeMiningReward) >= 0
      ? Number(config.freeMiningReward)
      : 0.01
  );
  const miningPaused = Boolean(config?.miningEnabled === false || state?.miningDisabled);
  const lastClaimAt = (typeof state?.lastFreeMiningClaimAt === 'number' && state.lastFreeMiningClaimAt > 0)
    ? state.lastFreeMiningClaimAt
    : null;
  const nextClaimAt = lastClaimAt
    ? (lastClaimAt + FREE_MINING_COOLDOWN_MS)
    : ((typeof state?.nextFreeMiningClaimAt === 'number' && state.nextFreeMiningClaimAt > 0)
      ? state.nextFreeMiningClaimAt
      : null);

  const remainingMs = nextClaimAt ? Math.max(0, nextClaimAt - now) : 0;
  const remainingSeconds = remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
  const eligible = !miningPaused && remainingMs === 0;

  const freeDailyMicro = toMicroUsd(freeDailyReward);
  let accruedMicro = 0n;
  if (!miningPaused && freeDailyMicro > 0n) {
    if (!lastClaimAt && !nextClaimAt) {
      // First-time daily mining reward is ready immediately on Day 1
      accruedMicro = freeDailyMicro;
    } else if (remainingMs === 0) {
      // Full 24h cooldown completed -> guarantee exact full freeDailyReward with zero float loss
      accruedMicro = freeDailyMicro;
    } else if (lastClaimAt) {
      const elapsedMs = Math.max(0, now - lastClaimAt);
      const calc = calcElapsedAccrualMicro(elapsedMs, freeDailyMicro, 0);
      accruedMicro = calc.accruedMicro < freeDailyMicro ? calc.accruedMicro : freeDailyMicro;
    } else {
      const elapsedMs = Math.max(0, MS_PER_DAY - remainingMs);
      const calc = calcElapsedAccrualMicro(elapsedMs, freeDailyMicro, 0);
      accruedMicro = calc.accruedMicro < freeDailyMicro ? calc.accruedMicro : freeDailyMicro;
    }
  }
  const accrued = fromMicroUsd(accruedMicro);
  const claimable = eligible ? roundBalanceUsd(accrued) : 0;
  return {
    freeDailyReward,
    lastFreeMiningClaimAt: lastClaimAt,
    nextFreeMiningClaimAt: nextClaimAt,
    remainingMs,
    remainingSeconds,
    canClaim: eligible && claimable > 0,
    eligible,
    accrued,
    claimable
  };
}

const NY_BONUS_FALLBACK_DAILY_RATE = 33.33;

function parseBonusMicroBigInt(microStr, usdFallback) {
  if (typeof microStr === 'bigint') return microStr > 0n ? microStr : 0n;
  if (typeof microStr === 'string' && /^\d+$/.test(microStr.trim())) {
    try {
      const val = BigInt(microStr.trim());
      return val > 0n ? val : 0n;
    } catch (_) {}
  }
  const num = Number(usdFallback);
  if (!Number.isFinite(num) || num <= 0) return 0n;
  const val = toMicroUsd(num);
  return val > 0n ? val : 0n;
}

function resolveBonusMiningRatePct(state, bonus, miningTiers, activePersonalPrincipal = 0) {
  let depMicro = 0n;
  if (state && Array.isArray(state.deposits)) {
    const seenIds = new Set();
    const seenTxids = new Set();
    for (const dep of state.deposits) {
      if (!isDepositEligibleForMining(dep)) continue;
      if (dep.isReferralDeposit === true || dep.referralDeposit === true || dep.isAdminCredit === true) continue;
      const src = String(dep.source || '').trim().toLowerCase();
      if (src === 'referral' || src === 'referral_deposit' || src === 'admin_credit' || src === 'campaign_bonus' || src === 'bonus') continue;
      const idKey = dep.id ? String(dep.id).trim() : '';
      const txKey = dep.txid ? String(dep.txid).trim().toLowerCase() : '';
      if (idKey && seenIds.has(idKey)) continue;
      if (txKey && seenTxids.has(txKey)) continue;
      if (idKey) seenIds.add(idKey);
      if (txKey) seenTxids.add(txKey);
      const originalMicro = toMicroUsd(dep.verifiedAmount ?? dep.amount);
      const withdrawnMicro = toMicroUsd(Math.max(0, Number(dep.withdrawnPrincipal) || 0));
      depMicro += originalMicro > withdrawnMicro ? originalMicro - withdrawnMicro : 0n;
    }
  }
  const personalMicro = toMicroUsd(Math.max(0, Number(activePersonalPrincipal) || 0));
  const fallbackMicro = bonus
    ? parseBonusMicroBigInt(bonus.sourceDepositMicro, bonus.sourceDepositAmount || bonus.amount)
    : 0n;
  const basisUsd = fromMicroUsd(depMicro > 0n ? depMicro : (personalMicro > 0n ? personalMicro : fallbackMicro));

  if (!Array.isArray(miningTiers) || miningTiers.length === 0) {
    const storedRate = Number(bonus?.dailyRate);
    return (Number.isFinite(storedRate) && storedRate > 0)
      ? Math.round(storedRate * 100) / 100
      : NY_BONUS_FALLBACK_DAILY_RATE;
  }

  const matched = matchMiningTier(basisUsd, miningTiers);
  if (matched && Number(matched.dailyRate) > 0) {
    return Math.round(Number(matched.dailyRate) * 100) / 100;
  }
  return 0;
}

export function getActiveBonusMiningBreakdown(state, config = {}, now = Date.now(), activePersonalPrincipal = 0) {
  const empty = {
    activeBonusPrincipal: 0,
    activeBonusPrincipalMicro: 0n,
    bonusDailyRate: 0,
    bonusDailyMicro: 0n,
    bonusDailyReward: 0,
    bonusHourlyReward: 0,
    bonusMonthlyReward: 0,
    bonusPendingMicro: 0n,
    bonusPendingAccrued: 0,
    bonusClaimableMicro: 0n,
    bonusClaimableReward: 0,
    bonusTotalEarned: 0,
    bonusCount: 0
  };
  if (!state || !Array.isArray(state.campaignBonuses) || state.campaignBonuses.length === 0) {
    return empty;
  }

  const miningPaused = Boolean(config?.miningEnabled === false || state?.miningDisabled);
  const seenKeys = new Set();
  let activeBonusPrincipalMicro = 0n;
  let bonusDailyMicro = 0n;
  let bonusPendingMicro = 0n;
  let bonusEarnedMicro = 0n;
  let effectiveRate = 0;
  let bonusCount = 0;

  for (let i = 0; i < state.campaignBonuses.length; i++) {
    const b = state.campaignBonuses[i];
    if (!b || typeof b !== 'object') continue;
    if (b.reversed === true || b.refunded === true) continue;
    const dedupKey = b.id
      ? `id:${String(b.id).trim()}`
      : (b.campaignId ? `cmp:${String(b.campaignId).trim()}:${String(b.sourceDepositId || b.sourceTxid || '').trim()}` : `idx:${i}`);
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    const principalMicro = parseBonusMicroBigInt(b.amountMicro, b.amount);
    if (principalMicro <= 0n) continue;

    const ratePct = resolveBonusMiningRatePct(state, b, config?.miningTiers, activePersonalPrincipal);
    const dailyMicro = calcDailyDepositRewardMicro(fromMicroUsd(principalMicro), ratePct);
    activeBonusPrincipalMicro += principalMicro;
    bonusDailyMicro += dailyMicro;
    if (ratePct > effectiveRate) effectiveRate = ratePct;
    bonusCount += 1;

    let pendingMicro = parseBonusMicroBigInt(b.pendingAccruedMicro, b.pendingAccrued);
    const earnedMicro = parseBonusMicroBigInt(b.totalEarnedMicro, b.totalEarned);
    bonusEarnedMicro += earnedMicro;

    // Match syncCampaignBonusMiningState accrual strictly: only accrue elapsed time for
    // already-activated bonus records so un-migrated legacy locked records never gain phantom accrual.
    if (b.unlocked === true && !miningPaused && dailyMicro > 0n) {
      const unlockAt = Number.isFinite(Number(b.unlockAt)) && Number(b.unlockAt) > 0 ? Math.floor(Number(b.unlockAt)) : 0;
      const lastAccruedAt = Number.isFinite(Number(b.lastAccruedAt)) && Number(b.lastAccruedAt) > 0 ? Math.floor(Number(b.lastAccruedAt)) : 0;
      const anchorTs = Math.max(unlockAt, lastAccruedAt || unlockAt || Math.floor(now));
      if (now > anchorTs) {
        const acc = calcElapsedAccrualMicro(now - anchorTs, dailyMicro, b.accrualRemainder || 0);
        pendingMicro += acc.accruedMicro;
      }
    }
    bonusPendingMicro += pendingMicro;
  }

  const bonusDailyReward = fromMicroUsd(bonusDailyMicro);
  const bonusClaimableMicro = !miningPaused ? roundMiningSettlementMicro(bonusPendingMicro) : 0n;
  return {
    activeBonusPrincipal: roundBalanceUsd(fromMicroUsd(activeBonusPrincipalMicro)),
    activeBonusPrincipalMicro,
    bonusDailyRate: effectiveRate,
    bonusDailyMicro,
    bonusDailyReward,
    bonusHourlyReward: roundMiningRate(bonusDailyReward / 24),
    bonusMonthlyReward: fromMicroUsd(bonusDailyMicro * 30n),
    bonusPendingMicro,
    bonusPendingAccrued: fromMicroUsd(bonusPendingMicro),
    bonusClaimableMicro,
    bonusClaimableReward: fromMicroUsd(bonusClaimableMicro),
    bonusTotalEarned: fromMicroUsd(bonusEarnedMicro),
    bonusCount
  };
}

function settleActiveCampaignBonusMining(state, config = {}, now = Date.now(), options = {}) {
  if (!state || !Array.isArray(state.campaignBonuses) || state.campaignBonuses.length === 0) {
    return { claimedAmount: 0, dailyReward: 0, historyEntries: [] };
  }
  const miningEnabled = config?.miningEnabled !== false && state?.miningDisabled !== true;
  const safeNow = Math.floor(now);
  const seenKeys = new Set();
  let totalClaimedMicro = 0n;
  let totalDailyMicro = 0n;
  const historyEntries = [];
  const personalPrincipal = getEligibleBalanceMiningBreakdown(state).activePrincipal;

  for (let i = 0; i < state.campaignBonuses.length; i++) {
    const b = state.campaignBonuses[i];
    if (!b || typeof b !== 'object' || b.reversed === true || b.refunded === true) continue;
    const dedupKey = b.id
      ? `id:${String(b.id).trim()}`
      : (b.campaignId ? `cmp:${String(b.campaignId).trim()}:${String(b.sourceDepositId || b.sourceTxid || '').trim()}` : `idx:${i}`);
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    const principalMicro = parseBonusMicroBigInt(b.amountMicro, b.amount);
    if (principalMicro <= 0n) continue;

    if (!b.unlocked || b.lockDurationMs !== 0 || b.status !== 'Active Mining Power' || !b.miningEligible) {
      const wasLocked = !b.unlocked;
      b.unlocked = true;
      b.unlockedAt = b.unlockedAt || safeNow;
      b.lockDurationMs = 0;
      b.unlockAt = (Number(b.grantedAt) > 0) ? Math.floor(Number(b.grantedAt)) : safeNow;
      b.status = 'Active Mining Power';
      b.miningEligible = true;
      b.nonWithdrawable = true;
      b.miningStartedAt = b.miningStartedAt || safeNow;
      b.lastAccruedAt = wasLocked ? safeNow : (b.lastAccruedAt || safeNow);
      b.updatedAt = safeNow;
    }

    const ratePct = resolveBonusMiningRatePct(state, b, config?.miningTiers, personalPrincipal);
    const dailyMicro = calcDailyDepositRewardMicro(fromMicroUsd(principalMicro), ratePct);
    totalDailyMicro += dailyMicro;
    b.dailyRate = ratePct;

    let pendingMicro = parseBonusMicroBigInt(b.pendingAccruedMicro, b.pendingAccrued);
    let earnedMicro = parseBonusMicroBigInt(b.totalEarnedMicro, b.totalEarned);
    let claimedMicro = parseBonusMicroBigInt(b.totalClaimedMicro, b.totalClaimed);
    const anchorTs = Math.max(Number(b.unlockAt) || 0, Number(b.lastAccruedAt) || Number(b.unlockAt) || safeNow);

    if (miningEnabled && dailyMicro > 0n && safeNow > anchorTs) {
      const acc = calcElapsedAccrualMicro(safeNow - anchorTs, dailyMicro, b.accrualRemainder || 0);
      pendingMicro += acc.accruedMicro;
      earnedMicro += acc.accruedMicro;
      b.accrualRemainder = acc.remainder;
      b.lastAccruedAt = safeNow;
    } else if (!miningEnabled) {
      b.lastAccruedAt = safeNow;
    }

    if (miningEnabled) {
      const settleMicro = roundMiningSettlementMicro(pendingMicro);
      if (settleMicro >= 1000n) {
        pendingMicro -= settleMicro;
        claimedMicro += settleMicro;
        totalClaimedMicro += settleMicro;
        const settleAmount = fromMicroUsd(settleMicro);
        const hId = options.historyId
          ? `${options.historyId}-${b.campaignId || b.id || i}`
          : `NY2027-MINING-${b.id || i}-${safeNow}`;
        historyEntries.push({
          id: hId,
          type: 'campaign_bonus_mining',
          taskId: 'campaign_bonus_mining',
          campaignId: b.campaignId || null,
          bonusId: b.id || null,
          amount: settleAmount,
          bonusPrincipal: fromMicroUsd(principalMicro),
          dailyRate: ratePct,
          tierName: b.tierName || null,
          description: `2027 Bonus Mining Claim (${ratePct}% daily on $${fromMicroUsd(principalMicro).toFixed(2)} bonus)`,
          timestamp: safeNow
        });
      }
    }

    b.pendingAccruedMicro = pendingMicro.toString();
    b.pendingAccrued = fromMicroUsd(pendingMicro);
    b.totalEarnedMicro = earnedMicro.toString();
    b.totalEarned = fromMicroUsd(earnedMicro);
    b.totalClaimedMicro = claimedMicro.toString();
    b.totalClaimed = fromMicroUsd(claimedMicro);
    b.updatedAt = safeNow;
  }

  const claimedUsd = fromMicroUsd(totalClaimedMicro);
  if (totalClaimedMicro > 0n) {
    state.balance = addBalanceUsd(state.balance || 0, claimedUsd);
    state.totalEarned = addBalanceUsd(state.totalEarned || 0, claimedUsd);
    state.miningEarnings = addBalanceUsd(state.miningEarnings || 0, claimedUsd);
    if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
    for (const entry of historyEntries) {
      if (!state.rewardHistory.some(r => r && r.id === entry.id)) {
        state.rewardHistory.push(entry);
      }
    }
    if (state.rewardHistory.length > 500) state.rewardHistory = state.rewardHistory.slice(-500);
  }
  return { claimedAmount: claimedUsd, dailyReward: fromMicroUsd(totalDailyMicro), historyEntries };
}

export function calculateDepositMiningSnapshot(state, config = {}, now = Date.now()) {
  const {
    uniqueDeposits,
    activePrincipal,
    depositPrincipal,
    reservedMain,
    reservedLocked,
    balanceAllocatedPrincipal,
    lockedPrincipal,
    unlockedPrincipal,
    activeDepositsCount
  } = getEligibleBalanceMiningBreakdown(state);
  const tiers = Array.isArray(config?.miningTiers) && config.miningTiers.length > 0
    ? config.miningTiers
    : DEFAULT_MINING_TIERS;

  const freeAccrual = calculateFreeMiningAccrual(state, config, now);
  const freeDailyReward = freeAccrual.freeDailyReward;
  const freeHourlyReward = roundMiningRate(freeDailyReward / 24);
  const freeMonthlyReward = roundMiningRate(freeDailyReward * 30);

  const tier = matchMiningTier(activePrincipal, tiers);
  const active = Boolean(tier && activePrincipal > 0);
  const miningPaused = Boolean(config?.miningEnabled === false || state?.miningDisabled);

  const depositDailyMicro = active ? calcDailyDepositRewardMicro(activePrincipal, tier.dailyRate) : 0n;
  const depositDailyReward = fromMicroUsd(depositDailyMicro);
  const depositHourlyReward = roundMiningRate(depositDailyReward / 24);
  const depositMonthlyReward = fromMicroUsd(depositDailyMicro * 30n);

  const bonusInfo = getActiveBonusMiningBreakdown(state, config, now, activePrincipal);
  const bonusPrincipal = bonusInfo.activeBonusPrincipal;
  const combinedPrincipalMicro = toMicroUsd(activePrincipal) + bonusInfo.activeBonusPrincipalMicro;
  const combinedPrincipal = roundBalanceUsd(fromMicroUsd(combinedPrincipalMicro));
  const combinedPrincipalDailyMicro = depositDailyMicro + bonusInfo.bonusDailyMicro;
  const combinedPrincipalDailyReward = fromMicroUsd(combinedPrincipalDailyMicro);
  const combinedPrincipalHourlyReward = roundMiningRate(combinedPrincipalDailyReward / 24);
  const combinedPrincipalMonthlyReward = fromMicroUsd(combinedPrincipalDailyMicro * 30n);

  const freeDailyMicro = toMicroUsd(freeDailyReward);
  const combinedDailyMicro = freeDailyMicro + depositDailyMicro + bonusInfo.bonusDailyMicro;
  const combinedDailyReward = fromMicroUsd(combinedDailyMicro);
  const combinedHourlyReward = roundMiningRate(combinedDailyReward / 24);
  const combinedMonthlyReward = fromMicroUsd(combinedDailyMicro * 30n);

  const existingDm = state?.depositMining && typeof state.depositMining === 'object' ? state.depositMining : {};
  const basePendingMicro = toMicroUsd(existingDm.pendingAccrued || 0);
  const basePendingRem = Math.max(0, Math.min(MS_PER_DAY - 1, Math.trunc(Number(existingDm.pendingAccruedRem) || 0)));
  const baseCredited = roundBalanceUsd(existingDm.totalEarned || 0);

  let livePendingMicro = basePendingMicro;
  let elapsedDepositMs = 0;
  if (active && !miningPaused && typeof existingDm.lastAccruedAt === 'number' && now > existingDm.lastAccruedAt) {
    elapsedDepositMs = now - existingDm.lastAccruedAt;
    const calc = calcElapsedAccrualMicro(elapsedDepositMs, depositDailyMicro, basePendingRem);
    livePendingMicro = basePendingMicro + calc.accruedMicro;
  }
  const livePending = fromMicroUsd(livePendingMicro);
  const basePending = fromMicroUsd(basePendingMicro);

  const activatedDepositIds = Array.isArray(existingDm.activatedDepositIds)
    ? [...new Set(existingDm.activatedDepositIds.map(String))]
    : uniqueDeposits.map(d => String(d.id || '')).filter(Boolean);

  // Preserve any rewards accrued BEFORE deactivation below $3 so user can still claim them
  const depositClaimable = !miningPaused ? fromMicroUsd(roundMiningSettlementMicro(livePendingMicro)) : 0;
  const effectiveDepositPending = !miningPaused ? livePending : basePending;
  const effectiveBonusPending = !miningPaused ? bonusInfo.bonusPendingAccrued : 0;
  const totalAccruedReward = fromMicroUsd(
    toMicroUsd(freeAccrual.accrued) + (!miningPaused ? (livePendingMicro + bonusInfo.bonusPendingMicro) : 0n)
  );
  const totalClaimableReward = freeAccrual.eligible
    ? addBalanceUsd(addBalanceUsd(freeAccrual.claimable, depositClaimable), bonusInfo.bonusClaimableReward)
    : 0;
  const claimedMiningRewards = roundBalanceUsd(state?.miningEarnings || 0);

  return {
    depositMining: {
      active,
      combinedActive: Boolean(active || bonusPrincipal > 0),
      paused: miningPaused,
      tierId: tier ? tier.id : null,
      tierName: tier ? tier.name : null,
      dailyRate: tier ? tier.dailyRate : 0,
      activePrincipal,
      bonusPrincipal,
      bonusDailyRate: bonusInfo.bonusDailyRate,
      bonusDailyReward: bonusInfo.bonusDailyReward,
      bonusHourlyReward: bonusInfo.bonusHourlyReward,
      bonusMonthlyReward: bonusInfo.bonusMonthlyReward,
      bonusPendingAccrued: effectiveBonusPending,
      bonusClaimableReward: bonusInfo.bonusClaimableReward,
      bonusTotalEarned: bonusInfo.bonusTotalEarned,
      combinedPrincipal,
      combinedDailyReward: combinedPrincipalDailyReward,
      combinedHourlyReward: combinedPrincipalHourlyReward,
      combinedMonthlyReward: combinedPrincipalMonthlyReward,
      depositAllocatedPrincipal: depositPrincipal,
      balanceAllocatedPrincipal,
      miningReservedMain: reservedMain,
      miningReservedLocked: reservedLocked,
      miningReservedBalance: balanceAllocatedPrincipal,
      totalAllocatedPrincipal: activePrincipal,
      lockedPrincipal,
      unlockedPrincipal,
      activeDepositsCount,
      dailyReward: depositDailyReward,
      hourlyReward: depositHourlyReward,
      monthlyReward: depositMonthlyReward,
      activatedAt: typeof existingDm.activatedAt === 'number'
        ? existingDm.activatedAt
        : (active ? (uniqueDeposits[0]?.approvedAt || uniqueDeposits[0]?.createdAt || now) : null),
      lastAccruedAt: typeof existingDm.lastAccruedAt === 'number' ? existingDm.lastAccruedAt : null,
      pendingAccrued: livePending,
      claimableReward: depositClaimable,
      totalEarned: baseCredited,
      earnedUsd: roundMiningRate(baseCredited + livePending),
      activatedDepositIds
    },
    miningSummary: {
      miningEnabled: !miningPaused,
      freeDailyReward,
      freeHourlyReward,
      freeMonthlyReward,
      freeAccrued: freeAccrual.accrued,
      freeClaimableReward: freeAccrual.claimable,
      depositActive: active,
      depositTierId: tier ? tier.id : null,
      depositTierName: tier ? tier.name : null,
      depositDailyRate: tier ? tier.dailyRate : 0,
      activeDepositPrincipal: activePrincipal,
      eligibleDepositPrincipal: activePrincipal,
      bonusPrincipal,
      activeBonusPrincipal: bonusPrincipal,
      bonusDailyRate: bonusInfo.bonusDailyRate,
      bonusDailyReward: bonusInfo.bonusDailyReward,
      bonusHourlyReward: bonusInfo.bonusHourlyReward,
      bonusMonthlyReward: bonusInfo.bonusMonthlyReward,
      bonusPendingAccrued: effectiveBonusPending,
      bonusClaimableReward: bonusInfo.bonusClaimableReward,
      bonusTotalEarned: bonusInfo.bonusTotalEarned,
      combinedMiningPrincipal: combinedPrincipal,
      combinedPrincipalDailyReward: combinedPrincipalDailyReward,
      depositAllocatedPrincipal: depositPrincipal,
      balanceAllocatedPrincipal,
      miningReservedMain: reservedMain,
      miningReservedLocked: reservedLocked,
      miningReservedBalance: balanceAllocatedPrincipal,
      totalAllocatedPrincipal: activePrincipal,
      lockedDepositPrincipal: lockedPrincipal,
      unlockedDepositPrincipal: unlockedPrincipal,
      depositDailyReward,
      depositHourlyReward,
      depositMonthlyReward,
      depositPendingAccrued: effectiveDepositPending,
      depositClaimableReward: depositClaimable,
      depositElapsedMs: elapsedDepositMs,
      depositIsPartialCycle: Boolean(active && elapsedDepositMs > 0 && elapsedDepositMs < MS_PER_DAY && basePendingMicro === 0n),
      claimedMiningRewards,
      totalAccruedReward,
      totalClaimableReward,
      combinedDailyReward,
      combinedHourlyReward,
      combinedMonthlyReward,
      cooldownActive: !miningPaused && freeAccrual.remainingSeconds > 0,
      canClaim: freeAccrual.eligible && totalClaimableReward > 0,
      remainingSeconds: freeAccrual.remainingSeconds,
      nextClaimAt: freeAccrual.nextFreeMiningClaimAt,
      lastClaimAt: freeAccrual.lastFreeMiningClaimAt,
      miningPower: active ? roundUsd(activePrincipal * 10) : 0
    },
    uniqueDeposits
  };
}

export function syncDepositMiningState(state, config = {}, now = Date.now(), options = {}) {
  if (!state || typeof state !== 'object') {
    return { changed: false, shouldPersist: false, settledAmount: 0, ...calculateDepositMiningSnapshot({}, config, now) };
  }

  const tiers = Array.isArray(config?.miningTiers) && config.miningTiers.length > 0
    ? config.miningTiers
    : DEFAULT_MINING_TIERS;
  const miningPaused = Boolean(config?.miningEnabled === false || state.miningDisabled);

  if (!state.depositMining || typeof state.depositMining !== 'object') {
    state.depositMining = {
      active: false,
      tierId: null,
      tierName: null,
      dailyRate: 0,
      activePrincipal: 0,
      dailyReward: 0,
      hourlyReward: 0,
      monthlyReward: 0,
      activatedAt: null,
      lastAccruedAt: null,
      pendingAccrued: 0,
      totalEarned: 0,
      activatedDepositIds: []
    };
  }

  const dm = state.depositMining;
  if (!Array.isArray(dm.activatedDepositIds)) dm.activatedDepositIds = [];
  // Remove any legacy multi-tier arrays if ever present
  let legacyMultiTierCleaned = false;
  if (Array.isArray(dm.activeTiers) || Array.isArray(dm.tiers) || Array.isArray(dm.packages)) {
    delete dm.activeTiers;
    delete dm.tiers;
    delete dm.packages;
    legacyMultiTierCleaned = true;
  }

  const allocRes = reconcileBalanceMiningAllocations(state);
  const { uniqueDeposits, activePrincipal } = allocRes;
  const activatedSet = new Set(dm.activatedDepositIds.map(String));
  let newlyActivated = Boolean(allocRes.changed);

  for (const dep of uniqueDeposits) {
    const depKey = dep.id ? String(dep.id) : (dep.txid ? String(dep.txid).toLowerCase() : '');
    if (depKey && !activatedSet.has(depKey)) {
      activatedSet.add(depKey);
      dm.activatedDepositIds.push(depKey);
      newlyActivated = true;
    }
    if (Array.isArray(state.deposits)) {
      const targetIdx = state.deposits.findIndex(d => d && ((dep.id && d.id === dep.id) || (dep.txid && d.txid === dep.txid)));
      if (targetIdx >= 0 && !state.deposits[targetIdx].miningActivated) {
        state.deposits[targetIdx] = {
          ...state.deposits[targetIdx],
          miningActivated: true,
          miningActivatedAt: state.deposits[targetIdx].miningActivatedAt || now
        };
        newlyActivated = true;
      }
    }
  }

  const tier = matchMiningTier(activePrincipal, tiers);
  const active = Boolean(tier && activePrincipal > 0);
  const dailyRewardMicro = active ? calcDailyDepositRewardMicro(activePrincipal, tier.dailyRate) : 0n;
  const dailyReward = fromMicroUsd(dailyRewardMicro);
  const hourlyReward = roundMiningRate(dailyReward / 24);
  const monthlyReward = fromMicroUsd(dailyRewardMicro * 30n);

  let settledAmount = 0;
  let accruedUpdated = false;
  const prevRem = Math.max(0, Math.min(MS_PER_DAY - 1, Math.trunc(Number(dm.pendingAccruedRem) || 0)));

  if (active) {
    if (typeof dm.activatedAt !== 'number' || dm.activatedAt <= 0) {
      dm.activatedAt = options.activationTime || now;
      accruedUpdated = true;
    }
    if (typeof dm.lastAccruedAt !== 'number' || dm.lastAccruedAt <= 0) {
      dm.lastAccruedAt = typeof options.initialAccrualAnchor === 'number' ? options.initialAccrualAnchor : now;
      accruedUpdated = true;
    } else if (now > dm.lastAccruedAt || (!options.accrueOnly && toMicroUsd(dm.pendingAccrued || 0) >= 1000n)) {
      const elapsedMs = Math.max(0, now - dm.lastAccruedAt);
      if (!miningPaused && dailyRewardMicro > 0n) {
        const calc = calcElapsedAccrualMicro(elapsedMs, dailyRewardMicro, prevRem);
        const totalPendingMicro = toMicroUsd(dm.pendingAccrued || 0) + calc.accruedMicro;
        const cleanSettledMicro = roundMiningSettlementMicro(totalPendingMicro);
        const cleanSettled = fromMicroUsd(cleanSettledMicro);

        if (options.accrueOnly) {
          if (elapsedMs >= ACCRUAL_PERSIST_INTERVAL_MS || options.forceCommitAccrual) {
            dm.pendingAccrued = fromMicroUsd(totalPendingMicro);
            dm.pendingAccruedRem = calc.remainder;
            dm.lastAccruedAt = now;
            accruedUpdated = true;
          }
        } else if (cleanSettledMicro >= 1000n) {
          settledAmount = roundBalanceUsd(cleanSettled);
          state.balance = addBalanceUsd(state.balance || 0, settledAmount);
          state.totalEarned = addBalanceUsd(state.totalEarned || 0, settledAmount);
          state.miningEarnings = addBalanceUsd(state.miningEarnings || 0, settledAmount);
          dm.totalEarned = addBalanceUsd(dm.totalEarned || 0, settledAmount);
          dm.pendingAccrued = fromMicroUsd(totalPendingMicro - cleanSettledMicro);
          dm.pendingAccruedRem = calc.remainder;
          if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
          state.rewardHistory.push({
            ...(options.depositHistoryId ? { id: String(options.depositHistoryId) } : {}),
            type: 'deposit_mining',
            taskId: 'deposit_mining',
            tierId: tier.id,
            tierName: tier.name,
            principal: activePrincipal,
            dailyRate: tier.dailyRate,
            amount: settledAmount,
            claimedAt: now,
            periodStart: dm.lastAccruedAt,
            periodEnd: now
          });
          dm.lastAccruedAt = now;
          accruedUpdated = true;
        } else if (elapsedMs >= ACCRUAL_PERSIST_INTERVAL_MS || options.forceCommitAccrual) {
          dm.pendingAccrued = fromMicroUsd(totalPendingMicro);
          dm.pendingAccruedRem = calc.remainder;
          dm.lastAccruedAt = now;
          accruedUpdated = true;
        }
      } else if (miningPaused && elapsedMs >= ACCRUAL_PERSIST_INTERVAL_MS) {
        dm.lastAccruedAt = now;
        accruedUpdated = true;
      }
    }
  } else {
    // Inactive (< $3): never accrue new deposit rewards, but settle any previously accrued rewards on claim
    const existingPendingMicro = toMicroUsd(dm.pendingAccrued || 0);
    const cleanSettledMicro = roundMiningSettlementMicro(existingPendingMicro);
    const cleanSettled = fromMicroUsd(cleanSettledMicro);
    if (!options.accrueOnly && !miningPaused && cleanSettledMicro >= 1000n) {
      settledAmount = roundBalanceUsd(cleanSettled);
      state.balance = addBalanceUsd(state.balance || 0, settledAmount);
      state.totalEarned = addBalanceUsd(state.totalEarned || 0, settledAmount);
      state.miningEarnings = addBalanceUsd(state.miningEarnings || 0, settledAmount);
      dm.totalEarned = addBalanceUsd(dm.totalEarned || 0, settledAmount);
      dm.pendingAccrued = fromMicroUsd(existingPendingMicro - cleanSettledMicro);
      if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
      state.rewardHistory.push({
        ...(options.depositHistoryId ? { id: String(options.depositHistoryId) } : {}),
        type: 'deposit_mining',
        taskId: 'deposit_mining',
        tierId: dm.tierId || null,
        tierName: dm.tierName || 'Previous Tier',
        principal: dm.activePrincipal || activePrincipal,
        dailyRate: dm.dailyRate || 0,
        amount: settledAmount,
        claimedAt: now,
        periodStart: dm.lastAccruedAt || now,
        periodEnd: now
      });
      accruedUpdated = true;
    }
    if (dm.lastAccruedAt !== null) {
      dm.lastAccruedAt = null;
      accruedUpdated = true;
    }
  }

  const prevSnapshotSig = `${dm.active}:${dm.tierId}:${dm.dailyRate}:${dm.activePrincipal}:${dm.dailyReward}:${state.miningPower}`;

  dm.active = active;
  dm.tierId = tier ? tier.id : null;
  dm.tierName = tier ? tier.name : null;
  dm.dailyRate = tier ? tier.dailyRate : 0;
  dm.activePrincipal = activePrincipal;
  dm.dailyReward = dailyReward;
  dm.hourlyReward = hourlyReward;
  dm.monthlyReward = monthlyReward;
  dm.totalEarned = roundBalanceUsd(dm.totalEarned || 0);
  dm.pendingAccrued = roundMiningRate(dm.pendingAccrued || 0);

  const computedPower = active ? roundUsd(activePrincipal * 10) : 0;
  state.miningPower = computedPower;

  const nextSnapshotSig = `${dm.active}:${dm.tierId}:${dm.dailyRate}:${dm.activePrincipal}:${dm.dailyReward}:${state.miningPower}`;
  const metadataChanged = prevSnapshotSig !== nextSnapshotSig;

  const snapshot = calculateDepositMiningSnapshot(state, config, now);
  return {
    changed: newlyActivated || metadataChanged || accruedUpdated || legacyMultiTierCleaned,
    shouldPersist: newlyActivated || metadataChanged || accruedUpdated || legacyMultiTierCleaned,
    settledAmount,
    ...snapshot
  };
}

export function migrateSingleMiningPackageForUser(state, config = {}, now = Date.now()) {
  if (!state || typeof state !== 'object') {
    return { migrated: false, changed: false };
  }

  const prevDm = state.depositMining && typeof state.depositMining === 'object' ? state.depositMining : null;
  const hadLegacyMulti = Boolean(
    Array.isArray(state.activeTiers) ||
    Array.isArray(state.miningPackages) ||
    (prevDm && (Array.isArray(prevDm.activeTiers) || Array.isArray(prevDm.tiers) || Array.isArray(prevDm.packages)))
  );

  let legacyCleaned = false;
  if (Array.isArray(state.activeTiers)) {
    delete state.activeTiers;
    legacyCleaned = true;
  }
  if (Array.isArray(state.miningPackages)) {
    delete state.miningPackages;
    legacyCleaned = true;
  }

  const recon = reconcileDepositPrincipalsWithBalances(state, { scope: 'both' });

  // Sync single qualifying tier without prematurely forcing accrual timestamp advances if no change
  const syncRes = syncDepositMiningState(state, config, now, { accrueOnly: true });
  const prevTierId = prevDm ? (prevDm.tierId || null) : null;
  const nextTierId = syncRes.depositMining?.tierId || null;

  const hadStamp = Boolean(state.miningPackageMigrationV1);
  const needsStamp = !hadStamp || recon.changed || legacyCleaned || syncRes.changed || prevTierId !== nextTierId;
  let stampedNow = false;
  if (needsStamp && !hadStamp) {
    state.miningPackageMigrationV1 = {
      migratedAt: now,
      previousTierId: prevTierId,
      nextTierId,
      activePrincipal: syncRes.depositMining?.activePrincipal || 0,
      hadLegacyMultiTier: hadLegacyMulti
    };
    stampedNow = true;
  }

  return {
    migrated: needsStamp,
    changed: recon.changed || legacyCleaned || syncRes.changed || stampedNow,
    previousTierId: prevTierId,
    nextTierId,
    activePrincipal: syncRes.depositMining?.activePrincipal || 0,
    hadLegacyMultiTier: hadLegacyMulti
  };
}

export function migrateBalanceBasedMiningForUser(state, config = {}, now = Date.now()) {
  if (!state || typeof state !== 'object') {
    return { migrated: false, changed: false, skipped: true, reason: 'invalid_state' };
  }
  const prevDm = state.depositMining && typeof state.depositMining === 'object' ? { ...state.depositMining } : null;
  const prevReservedMain = roundBalanceUsd(Math.max(0, Number(state.miningReservedMain) || 0));
  const prevReservedLocked = roundBalanceUsd(Math.max(0, Number(state.miningReservedLocked) || 0));
  const prevTierId = prevDm ? (prevDm.tierId || null) : null;

  // Idempotent: reconcile legitimate unallocated cash balance (admin credits / unallocated locked balance)
  // while skipping already-allocated deposit mining principal, campaign bonuses, and earnings.
  const allocRes = reconcileBalanceMiningAllocations(state);
  const syncRes = syncDepositMiningState(state, config, now, { accrueOnly: true });

  const nextReservedMain = roundBalanceUsd(Math.max(0, Number(state.miningReservedMain) || 0));
  const nextReservedLocked = roundBalanceUsd(Math.max(0, Number(state.miningReservedLocked) || 0));
  const nextTierId = syncRes.depositMining?.tierId || null;

  const hadStamp = Boolean(state.balanceMiningMigrationV1);
  const allocationChanged = Boolean(allocRes.changed || prevReservedMain !== nextReservedMain || prevReservedLocked !== nextReservedLocked);
  const changed = Boolean(allocationChanged || syncRes.changed || !hadStamp);

  if (!hadStamp || allocationChanged || prevTierId !== nextTierId) {
    state.balanceMiningMigrationV1 = {
      migratedAt: hadStamp ? (state.balanceMiningMigrationV1.migratedAt || now) : now,
      lastCheckedAt: now,
      previousTierId: prevTierId,
      nextTierId,
      depositAllocatedPrincipal: allocRes.depositPrincipal,
      balanceAllocatedPrincipal: allocRes.balanceAllocatedPrincipal,
      miningReservedMain: nextReservedMain,
      miningReservedLocked: nextReservedLocked,
      activePrincipal: syncRes.depositMining?.activePrincipal || 0
    };
  }

  return {
    migrated: Boolean(!hadStamp || allocationChanged || prevTierId !== nextTierId),
    changed,
    skipped: false,
    previousTierId: prevTierId,
    nextTierId,
    depositAllocatedPrincipal: allocRes.depositPrincipal,
    balanceAllocatedPrincipal: allocRes.balanceAllocatedPrincipal,
    miningReservedMain: nextReservedMain,
    miningReservedLocked: nextReservedLocked,
    activePrincipal: syncRes.depositMining?.activePrincipal || 0
  };
}

export function reconcileMiningCommitIntoState(state, commitRecord) {
  if (!state || typeof state !== 'object' || !commitRecord || typeof commitRecord !== 'object') {
    return { reconciled: false, reason: 'no_commit' };
  }
  const commitClaimedAt = Number(commitRecord.claimedAt || commitRecord.lastFreeMiningClaimAt) || 0;
  if (!(commitClaimedAt > 0)) {
    return { reconciled: false, reason: 'invalid_commit_ts' };
  }
  const commitNextAt = Number(commitRecord.nextFreeMiningClaimAt) || (commitClaimedAt + FREE_MINING_COOLDOWN_MS);
  const stateLastClaimAt = Number(state.lastFreeMiningClaimAt) || 0;
  const compactCommit = {
    claimTxId: commitRecord.claimTxId ? String(commitRecord.claimTxId) : null,
    commissionTxId: commitRecord.commissionTxId ? String(commitRecord.commissionTxId) : null,
    idempotencyKey: commitRecord.idempotencyKey ? String(commitRecord.idempotencyKey) : null,
    claimedAt: commitClaimedAt,
    lastFreeMiningClaimAt: commitClaimedAt,
    nextFreeMiningClaimAt: commitNextAt,
    freeClaimed: roundBalanceUsd(commitRecord.freeClaimed || 0),
    depositClaimed: roundBalanceUsd(commitRecord.depositClaimed || 0),
    reward: roundBalanceUsd(commitRecord.reward || 0),
    balanceBefore: roundBalanceUsd(commitRecord.balanceBefore || 0),
    balanceAfter: roundBalanceUsd(commitRecord.balanceAfter || 0)
  };

  // State already has this claim or a newer claim: NEVER reverse balance, timestamps, or accrual.
  if (stateLastClaimAt >= commitClaimedAt) {
    let touched = false;
    const minNext = stateLastClaimAt + FREE_MINING_COOLDOWN_MS;
    if ((Number(state.nextFreeMiningClaimAt) || 0) < minNext) {
      state.nextFreeMiningClaimAt = minNext;
      touched = true;
    }
    if (stateLastClaimAt === commitClaimedAt && (!state.lastMiningClaim || state.lastMiningClaim.claimTxId !== compactCommit.claimTxId)) {
      state.lastMiningClaim = compactCommit;
      touched = true;
    }
    return { reconciled: touched, reason: touched ? 'metadata_aligned' : 'already_current' };
  }

  // Stale KV snapshot detected (stateLastClaimAt < commitClaimedAt): reconcile strictly forward.
  if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
  const existingIds = new Set(
    state.rewardHistory
      .map((entry) => (entry && entry.id ? String(entry.id) : ''))
      .filter(Boolean)
  );
  const committedEntries = Array.isArray(commitRecord.ledgerEntries) ? commitRecord.ledgerEntries : [];
  let missingAmountMicro = 0n;
  for (const entry of committedEntries) {
    if (!entry || typeof entry !== 'object') continue;
    const entryId = entry.id ? String(entry.id) : '';
    if (entryId && existingIds.has(entryId)) continue;
    state.rewardHistory.push({ ...entry });
    if (entryId) existingIds.add(entryId);
    missingAmountMicro += toMicroUsd(entry.amount || 0);
  }

  if (missingAmountMicro > 0n) {
    const missingAmount = fromMicroUsd(missingAmountMicro);
    state.balance = addBalanceUsd(state.balance || 0, missingAmount);
    state.totalEarned = addBalanceUsd(state.totalEarned || 0, missingAmount);
    state.miningEarnings = addBalanceUsd(state.miningEarnings || 0, missingAmount);
  } else if (committedEntries.length === 0) {
    // Legacy commit summary without embedded ledger entries: advance only if clearly below committed reward delta.
    const expectedReward = roundBalanceUsd(commitRecord.reward || 0);
    if (expectedReward > 0 && toMicroUsd(state.balance || 0) < toMicroUsd(commitRecord.balanceAfter || 0)) {
      state.balance = addBalanceUsd(state.balance || 0, expectedReward);
      state.totalEarned = addBalanceUsd(state.totalEarned || 0, expectedReward);
      state.miningEarnings = addBalanceUsd(state.miningEarnings || 0, expectedReward);
    }
  }

  if (commitRecord.depositMiningSnapshot && typeof commitRecord.depositMiningSnapshot === 'object') {
    const snap = commitRecord.depositMiningSnapshot;
    const currentDm = state.depositMining && typeof state.depositMining === 'object' ? state.depositMining : {};
    if ((Number(currentDm.lastAccruedAt) || 0) < (Number(snap.lastAccruedAt) || 0)) {
      state.depositMining = { ...currentDm, ...JSON.parse(JSON.stringify(snap)) };
    }
  }

  state.lastFreeMiningClaimAt = commitClaimedAt;
  state.nextFreeMiningClaimAt = Math.max(Number(state.nextFreeMiningClaimAt) || 0, commitNextAt);
  state.lastMiningClaim = compactCommit;

  if (!Array.isArray(state.miningClaimHistory)) state.miningClaimHistory = [];
  if (compactCommit.claimTxId && !state.miningClaimHistory.some((h) => h && h.claimTxId === compactCommit.claimTxId)) {
    state.miningClaimHistory.push(compactCommit);
    if (state.miningClaimHistory.length > 5) {
      state.miningClaimHistory = state.miningClaimHistory.slice(-5);
    }
  }

  if (!state.security || typeof state.security !== 'object') state.security = {};
  const existingTs = Array.isArray(state.security.rewardClaimTimestamps) ? state.security.rewardClaimTimestamps : [];
  if (!existingTs.includes(commitClaimedAt)) {
    state.security.rewardClaimTimestamps = [...existingTs, commitClaimedAt].slice(-20);
  }

  return { reconciled: true, reason: 'stale_kv_healed', claimTxId: compactCommit.claimTxId };
}

export function claimUnifiedDailyMining(state, config = {}, now = Date.now(), options = {}) {
  if (!state || typeof state !== 'object') {
    return {
      ok: false,
      statusCode: 404,
      claimed: false,
      error: 'USER_NOT_FOUND',
      message: 'User account not found.'
    };
  }
  if (state.status === 'suspended') {
    return {
      ok: false,
      statusCode: 403,
      claimed: false,
      error: 'USER_SUSPENDED',
      message: 'Your account is suspended. Please contact support.'
    };
  }
  if (config?.miningEnabled === false || state.miningDisabled) {
    return {
      ok: false,
      statusCode: 403,
      claimed: false,
      error: 'MINING_DISABLED',
      message: 'Mining is currently paused.'
    };
  }

  const reqIdempotencyKey = typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim()
    ? options.idempotencyKey.trim().slice(0, 96)
    : null;

  // Idempotent replay check: repeated submission with the same idempotencyKey returns the original committed result.
  if (reqIdempotencyKey) {
    const history = Array.isArray(state.miningClaimHistory) ? state.miningClaimHistory : [];
    const matched = (state.lastMiningClaim && state.lastMiningClaim.idempotencyKey === reqIdempotencyKey)
      ? state.lastMiningClaim
      : history.find((item) => item && item.idempotencyKey === reqIdempotencyKey) || null;
    if (matched) {
      const balances = calculateUserBalances(state);
      const snap = calculateDepositMiningSnapshot(state, config, now);
      const timing = calculateFreeMiningAccrual(state, config, now);
      return {
        ok: true,
        statusCode: 200,
        claimed: true,
        idempotentReplay: true,
        claimTxId: matched.claimTxId || null,
        commissionTxId: matched.commissionTxId || null,
        idempotencyKey: reqIdempotencyKey,
        reward: roundBalanceUsd(matched.reward || 0),
        freeClaimed: roundBalanceUsd(matched.freeClaimed || 0),
        depositClaimed: roundBalanceUsd(matched.depositClaimed || 0),
        balanceBefore: roundBalanceUsd(matched.balanceBefore || 0),
        balanceAfter: roundBalanceUsd(matched.balanceAfter ?? balances.withdrawableBalance),
        newBalance: balances.withdrawableBalance,
        balance: balances.withdrawableBalance,
        withdrawableBalance: balances.withdrawableBalance,
        lockedBalance: balances.lockedBalance,
        totalBalance: balances.totalBalance,
        serverTime: now,
        totalEarned: roundBalanceUsd(state.totalEarned || 0),
        miningEarnings: roundBalanceUsd(state.miningEarnings || 0),
        miningPower: state.miningPower || 0,
        depositMining: snap.depositMining,
        miningSummary: snap.miningSummary,
        lastMiningClaim: matched,
        nextFreeMiningClaimAt: timing.nextFreeMiningClaimAt,
        lastFreeMiningClaimAt: timing.lastFreeMiningClaimAt,
        remainingSeconds: timing.remainingSeconds,
        canClaim: false
      };
    }
  }

  // Strict 24-hour claim rule: block ALL mining claims (Free + Deposit) until full 24h cooldown completes.
  const preCheck = calculateFreeMiningAccrual(state, config, now);
  if (!preCheck.eligible || preCheck.remainingSeconds > 0) {
    // Keep Deposit Mining background accrual progressing safely without crediting or discarding it.
    const passiveSync = syncDepositMiningState(state, config, now, { accrueOnly: true });
    const balances = calculateUserBalances(state);
    const cooldownStr = formatHms(preCheck.remainingSeconds);
    const pendingAccrued = Number(passiveSync.depositMining?.pendingAccrued || 0);
    const cooldownMsg = passiveSync.depositMining?.active
      ? `Daily mining is on cooldown (${cooldownStr} left). Accrued deposit earnings ($${pendingAccrued.toFixed(4)}) stay saved for your next claim.`
      : `Daily mining is on cooldown. Next claim available in ${cooldownStr}.`;
    return {
      ok: false,
      statusCode: 429,
      claimed: false,
      error: 'COOLDOWN_ACTIVE',
      message: cooldownMsg,
      shouldPersistAccrual: Boolean(passiveSync.shouldPersist),
      freeClaimed: 0,
      depositClaimed: 0,
      freeAccrued: preCheck.accrued,
      depositPendingAccrued: pendingAccrued,
      balance: balances.withdrawableBalance,
      withdrawableBalance: balances.withdrawableBalance,
      lockedBalance: balances.lockedBalance,
      totalBalance: balances.totalBalance,
      totalEarned: roundBalanceUsd(state.totalEarned || 0),
      miningEarnings: roundBalanceUsd(state.miningEarnings || 0),
      miningPower: state.miningPower || 0,
      depositMining: passiveSync.depositMining,
      miningSummary: passiveSync.miningSummary,
      lastMiningClaim: state.lastMiningClaim || null,
      nextFreeMiningClaimAt: preCheck.nextFreeMiningClaimAt,
      lastFreeMiningClaimAt: preCheck.lastFreeMiningClaimAt,
      remainingSeconds: preCheck.remainingSeconds,
      canClaim: false,
      serverTime: now
    };
  }

  // Snapshot state before mutation so any persistence error restores accumulated rewards cleanly
  const rollbackSnapshot = {
    balance: state.balance,
    totalEarned: state.totalEarned,
    miningEarnings: state.miningEarnings,
    miningPower: state.miningPower,
    lastFreeMiningClaimAt: state.lastFreeMiningClaimAt,
    nextFreeMiningClaimAt: state.nextFreeMiningClaimAt,
    lastMiningClaim: state.lastMiningClaim ? JSON.parse(JSON.stringify(state.lastMiningClaim)) : null,
    miningClaimHistory: Array.isArray(state.miningClaimHistory) ? JSON.parse(JSON.stringify(state.miningClaimHistory)) : null,
    rewardHistoryLen: Array.isArray(state.rewardHistory) ? state.rewardHistory.length : 0,
    depositMining: state.depositMining ? JSON.parse(JSON.stringify(state.depositMining)) : null,
    deposits: Array.isArray(state.deposits) ? state.deposits.map(d => ({ ...d })) : state.deposits,
    campaignBonuses: Array.isArray(state.campaignBonuses) ? JSON.parse(JSON.stringify(state.campaignBonuses)) : state.campaignBonuses
  };

  const restoreSnapshot = () => {
    state.balance = rollbackSnapshot.balance;
    state.totalEarned = rollbackSnapshot.totalEarned;
    state.miningEarnings = rollbackSnapshot.miningEarnings;
    state.miningPower = rollbackSnapshot.miningPower;
    state.lastFreeMiningClaimAt = rollbackSnapshot.lastFreeMiningClaimAt;
    state.nextFreeMiningClaimAt = rollbackSnapshot.nextFreeMiningClaimAt;
    state.lastMiningClaim = rollbackSnapshot.lastMiningClaim;
    if (rollbackSnapshot.miningClaimHistory === null) {
      delete state.miningClaimHistory;
    } else {
      state.miningClaimHistory = rollbackSnapshot.miningClaimHistory;
    }
    if (Array.isArray(state.rewardHistory)) {
      state.rewardHistory.length = rollbackSnapshot.rewardHistoryLen;
    }
    state.depositMining = rollbackSnapshot.depositMining;
    if (Array.isArray(rollbackSnapshot.deposits)) {
      state.deposits = rollbackSnapshot.deposits;
    }
    if (rollbackSnapshot.campaignBonuses === undefined) {
      delete state.campaignBonuses;
    } else {
      state.campaignBonuses = rollbackSnapshot.campaignBonuses;
    }
  };

  try {
    const balanceBefore = roundBalanceUsd(state.balance || 0);
    const prevClaimAnchor = Number(state.lastFreeMiningClaimAt) > 0 ? String(Number(state.lastFreeMiningClaimAt)) : 'initial';
    const claimUid = state.userId ? String(state.userId) : 'user';
    const claimTxId = options.claimTxId ? String(options.claimTxId) : `MINING-CLAIM-${claimUid}-${prevClaimAnchor}`;
    const commissionTxId = options.commissionTxId ? String(options.commissionTxId) : `MINING-DEP-${claimUid}-${prevClaimAnchor}`;
    const freeTxId = `MINING-FREE-${claimUid}-${prevClaimAnchor}`;

    const preSnap = calculateDepositMiningSnapshot(state, config, now);
    const depositPendingBefore = roundMiningRate(preSnap.depositMining?.pendingAccrued || 0);
    const depositElapsedMs = Number(preSnap.miningSummary?.depositElapsedMs || 0);

    // 1. Settle genuinely accrued Deposit Mining rewards (exact BigInt rate * elapsed + preserved pending & remainder)
    const miningSync = syncDepositMiningState(state, config, now, {
      forceCommitAccrual: true,
      skipSave: true,
      depositHistoryId: commissionTxId
    });
    const depositClaimed = roundBalanceUsd(miningSync.settledAmount || 0);

    // 1b. Settle genuinely accrued non-withdrawable New Year campaign bonus mining rewards (no double-count with personal principal)
    const bonusSync = settleActiveCampaignBonusMining(state, config, now, {
      historyId: `NY2027-MINING-${claimUid}-${prevClaimAnchor}`
    });
    const campaignBonusClaimed = roundBalanceUsd(bonusSync.claimedAmount || 0);

    // 2. Credit genuinely accrued Free Mining reward (exact micro-USD)
    const freeClaimed = roundBalanceUsd(preCheck.claimable || 0);
    if (freeClaimed > 0) {
      state.balance = addBalanceUsd(state.balance || 0, freeClaimed);
      state.totalEarned = addBalanceUsd(state.totalEarned || 0, freeClaimed);
      state.miningEarnings = addBalanceUsd(state.miningEarnings || 0, freeClaimed);
      if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
      state.rewardHistory.push({
        id: freeTxId,
        type: 'free_mining',
        taskId: 'free_mining',
        amount: freeClaimed,
        claimedAt: now,
        nextClaimAt: now + FREE_MINING_COOLDOWN_MS
      });
    }

    const totalClaimed = addBalanceUsd(addBalanceUsd(freeClaimed, depositClaimed), campaignBonusClaimed);
    if (!(totalClaimed > 0)) {
      restoreSnapshot();
      const balances = calculateUserBalances(state);
      const snap = calculateDepositMiningSnapshot(state, config, now);
      return {
        ok: false,
        statusCode: 429,
        claimed: false,
        error: 'NO_CLAIMABLE_REWARDS',
        message: 'No accrued mining rewards are ready to claim yet.',
        freeClaimed: 0,
        depositClaimed: 0,
        campaignBonusClaimed: 0,
        balance: balances.withdrawableBalance,
        withdrawableBalance: balances.withdrawableBalance,
        lockedBalance: balances.lockedBalance,
        totalBalance: balances.totalBalance,
        totalEarned: roundBalanceUsd(state.totalEarned || 0),
        miningEarnings: roundBalanceUsd(state.miningEarnings || 0),
        miningPower: state.miningPower || 0,
        depositMining: snap.depositMining,
        miningSummary: snap.miningSummary,
        nextFreeMiningClaimAt: preCheck.nextFreeMiningClaimAt,
        lastFreeMiningClaimAt: preCheck.lastFreeMiningClaimAt,
        remainingSeconds: preCheck.remainingSeconds,
        canClaim: false,
        serverTime: now
      };
    }

    // 3. Only update last successful mining claim timestamp and commit identity after credit calculations succeed
    const balanceAfter = roundBalanceUsd(state.balance || 0);
    state.lastFreeMiningClaimAt = now;
    state.nextFreeMiningClaimAt = now + FREE_MINING_COOLDOWN_MS;
    const commitSummary = {
      claimTxId,
      commissionTxId: depositClaimed > 0 ? commissionTxId : null,
      idempotencyKey: reqIdempotencyKey,
      claimedAt: now,
      lastFreeMiningClaimAt: now,
      nextFreeMiningClaimAt: now + FREE_MINING_COOLDOWN_MS,
      freeClaimed,
      depositClaimed,
      campaignBonusClaimed,
      reward: totalClaimed,
      balanceBefore,
      balanceAfter
    };
    state.lastMiningClaim = commitSummary;
    if (!Array.isArray(state.miningClaimHistory)) state.miningClaimHistory = [];
    state.miningClaimHistory.push(commitSummary);
    if (state.miningClaimHistory.length > 5) {
      state.miningClaimHistory = state.miningClaimHistory.slice(-5);
    }

    // 4. Persist atomically if persistFn provided; rollback completely on failure
    if (typeof options.persistFn === 'function') {
      options.persistFn(state);
    }

    const balances = calculateUserBalances(state);
    const snap = calculateDepositMiningSnapshot(state, config, now);
    const postTiming = calculateFreeMiningAccrual(state, config, now);
    return {
      ok: true,
      statusCode: 200,
      claimed: true,
      claimTxId,
      commissionTxId: depositClaimed > 0 ? commissionTxId : null,
      idempotencyKey: reqIdempotencyKey,
      reward: totalClaimed,
      freeClaimed,
      depositClaimed,
      campaignBonusClaimed,
      balanceBefore,
      balanceAfter: balances.withdrawableBalance,
      rewardBreakdown: {
        freeDailyReward: preCheck.freeDailyReward,
        freeClaimed,
        depositDailyReward: preSnap.depositMining?.dailyReward || 0,
        depositClaimed,
        campaignBonusDailyReward: bonusSync.dailyReward || 0,
        campaignBonusClaimed,
        depositPendingBefore,
        depositPendingCarryover: roundMiningRate(snap.depositMining?.pendingAccrued || 0),
        depositElapsedMs,
        isPartialCycle: Boolean(preSnap.miningSummary?.depositIsPartialCycle)
      },
      lastMiningClaim: commitSummary,
      newBalance: balances.withdrawableBalance,
      balance: balances.withdrawableBalance,
      withdrawableBalance: balances.withdrawableBalance,
      lockedBalance: balances.lockedBalance,
      totalBalance: balances.totalBalance,
      serverTime: now,
      totalEarned: roundBalanceUsd(state.totalEarned || 0),
      miningEarnings: roundBalanceUsd(state.miningEarnings || 0),
      miningPower: state.miningPower || 0,
      depositMining: snap.depositMining,
      miningSummary: snap.miningSummary,
      nextFreeMiningClaimAt: postTiming.nextFreeMiningClaimAt,
      lastFreeMiningClaimAt: postTiming.lastFreeMiningClaimAt,
      remainingSeconds: postTiming.remainingSeconds,
      canClaim: false
    };
  } catch (err) {
    restoreSnapshot();
    throw err;
  }
}

function roundRateSafe(val) {
  return Math.max(0, roundMiningRate(val));
}
