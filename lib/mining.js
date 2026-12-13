import { roundUsd, roundBalanceUsd, calculateUserBalances } from './balances.js';

export const DEFAULT_MINING_TIERS = [
  { id: 'starter', name: 'Starter', minAmount: 3, maxAmount: 14.99, dailyRate: 2.5, enabled: true },
  { id: 'bronze', name: 'Bronze', minAmount: 15, maxAmount: 24.99, dailyRate: 3.0, enabled: true },
  { id: 'silver', name: 'Silver', minAmount: 25, maxAmount: 49.99, dailyRate: 3.5, enabled: true },
  { id: 'gold', name: 'Gold', minAmount: 50, maxAmount: 99.99, dailyRate: 4.0, enabled: true },
  { id: 'vip', name: 'VIP', minAmount: 100, maxAmount: null, dailyRate: 4.5, enabled: true }
];

export const FREE_MINING_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const MS_PER_DAY = FREE_MINING_COOLDOWN_MS;
const ACCRUAL_PERSIST_INTERVAL_MS = 15 * 1000;

export function roundMiningRate(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + 1e-12) * 1000000) / 1000000;
}

export function roundMiningSettlement(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return roundBalanceUsd(Math.floor((num + 1e-12) * 1000) / 1000);
}

function formatHms(seconds) {
  const s = Math.max(0, Math.floor(Number(seconds) || 0));
  const h = String(Math.floor(s / 3600)).padStart(2, '0');
  const m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const sec = String(s % 60).padStart(2, '0');
  return `${h}:${m}:${sec}`;
}

export function isDepositEligibleForMining(dep) {
  if (!dep || typeof dep !== 'object') return false;
  if (dep.credited !== true) return false;
  if (dep.status !== 'Locked (120h)' && dep.status !== 'Completed') return false;
  const amt = roundUsd(dep.verifiedAmount ?? dep.amount);
  return amt > 0;
}

export function getUniqueCreditedDeposits(deposits) {
  if (!Array.isArray(deposits) || deposits.length === 0) {
    return { uniqueDeposits: [], activePrincipal: 0 };
  }
  const seenIds = new Set();
  const seenTxids = new Set();
  const uniqueDeposits = [];
  let sum = 0;

  for (const dep of deposits) {
    if (!isDepositEligibleForMining(dep)) continue;
    const idKey = dep.id ? String(dep.id).trim() : '';
    const txKey = dep.txid ? String(dep.txid).trim().toLowerCase() : '';
    if (idKey && seenIds.has(idKey)) continue;
    if (txKey && seenTxids.has(txKey)) continue;
    if (idKey) seenIds.add(idKey);
    if (txKey) seenTxids.add(txKey);
    const principal = roundUsd(dep.verifiedAmount ?? dep.amount);
    uniqueDeposits.push({ ...dep, _principal: principal });
    sum += principal;
  }

  return {
    uniqueDeposits,
    activePrincipal: roundUsd(sum)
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

  let accrued = 0;
  if (!miningPaused && freeDailyReward > 0) {
    if (!lastClaimAt && !nextClaimAt) {
      // First-time daily mining reward is ready immediately on Day 1
      accrued = freeDailyReward;
    } else if (lastClaimAt) {
      const elapsedMs = Math.max(0, now - lastClaimAt);
      accrued = Math.min(freeDailyReward, roundMiningRate((elapsedMs / MS_PER_DAY) * freeDailyReward));
    } else {
      const elapsedMs = remainingMs === 0 ? MS_PER_DAY : Math.max(0, MS_PER_DAY - remainingMs);
      accrued = Math.min(freeDailyReward, roundMiningRate((elapsedMs / MS_PER_DAY) * freeDailyReward));
    }
  }

  const claimable = eligible ? roundBalanceUsd(roundMiningSettlement(accrued)) : 0;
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

export function calculateDepositMiningSnapshot(state, config = {}, now = Date.now()) {
  const { uniqueDeposits, activePrincipal } = getUniqueCreditedDeposits(state?.deposits);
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

  const depositDailyReward = active ? roundMiningRate(activePrincipal * (tier.dailyRate / 100)) : 0;
  const depositHourlyReward = roundMiningRate(depositDailyReward / 24);
  const depositMonthlyReward = roundMiningRate(depositDailyReward * 30);

  const combinedDailyReward = roundMiningRate(freeDailyReward + depositDailyReward);
  const combinedHourlyReward = roundMiningRate(combinedDailyReward / 24);
  const combinedMonthlyReward = roundMiningRate(combinedDailyReward * 30);

  const existingDm = state?.depositMining && typeof state.depositMining === 'object' ? state.depositMining : {};
  const basePending = roundMiningRate(existingDm.pendingAccrued || 0);
  const baseCredited = roundBalanceUsd(existingDm.totalEarned || 0);

  let livePending = basePending;
  if (active && !miningPaused && typeof existingDm.lastAccruedAt === 'number' && now > existingDm.lastAccruedAt) {
    const elapsedMs = now - existingDm.lastAccruedAt;
    livePending = roundMiningRate(basePending + (elapsedMs / MS_PER_DAY) * depositDailyReward);
  }

  const activatedDepositIds = Array.isArray(existingDm.activatedDepositIds)
    ? [...new Set(existingDm.activatedDepositIds.map(String))]
    : uniqueDeposits.map(d => String(d.id || '')).filter(Boolean);

  const depositClaimable = active && !miningPaused ? roundMiningSettlement(livePending) : 0;
  const totalAccruedReward = roundMiningRate(freeAccrual.accrued + (active && !miningPaused ? livePending : 0));
  const totalClaimableReward = freeAccrual.eligible
    ? roundBalanceUsd(freeAccrual.claimable + depositClaimable)
    : 0;

  return {
    depositMining: {
      active,
      paused: miningPaused,
      tierId: tier ? tier.id : null,
      tierName: tier ? tier.name : null,
      dailyRate: tier ? tier.dailyRate : 0,
      activePrincipal,
      activeDepositsCount: uniqueDeposits.length,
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
      depositDailyReward,
      depositHourlyReward,
      depositMonthlyReward,
      depositPendingAccrued: active && !miningPaused ? livePending : 0,
      depositClaimableReward: depositClaimable,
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

  const { uniqueDeposits, activePrincipal } = getUniqueCreditedDeposits(state.deposits);
  const activatedSet = new Set(dm.activatedDepositIds.map(String));
  let newlyActivated = false;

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
  const dailyReward = active ? roundMiningRate(activePrincipal * (tier.dailyRate / 100)) : 0;
  const hourlyReward = roundMiningRate(dailyReward / 24);
  const monthlyReward = roundMiningRate(dailyReward * 30);

  let settledAmount = 0;
  let accruedUpdated = false;

  if (active) {
    if (typeof dm.activatedAt !== 'number' || dm.activatedAt <= 0) {
      dm.activatedAt = options.activationTime || now;
      accruedUpdated = true;
    }
    if (typeof dm.lastAccruedAt !== 'number' || dm.lastAccruedAt <= 0) {
      // For newly approved deposits with explicit activationTime, start from that time;
      // for pre-existing deposits migrated without depositMining state, start cleanly from `now` so existing balances are preserved.
      dm.lastAccruedAt = typeof options.initialAccrualAnchor === 'number' ? options.initialAccrualAnchor : now;
      accruedUpdated = true;
    } else if (now > dm.lastAccruedAt || (!options.accrueOnly && (dm.pendingAccrued || 0) >= 0.001)) {
      const elapsedMs = Math.max(0, now - dm.lastAccruedAt);
      if (!miningPaused && dailyReward > 0) {
        const newlyAccrued = roundMiningRate((elapsedMs / MS_PER_DAY) * dailyReward);
        const totalPending = roundMiningRate((dm.pendingAccrued || 0) + newlyAccrued);
        const cleanSettled = roundMiningSettlement(totalPending);

        if (options.accrueOnly) {
          if (elapsedMs >= ACCRUAL_PERSIST_INTERVAL_MS || options.forceCommitAccrual) {
            dm.pendingAccrued = totalPending;
            dm.lastAccruedAt = now;
            accruedUpdated = true;
          }
        } else if (cleanSettled >= 0.001) {
          settledAmount = cleanSettled;
          state.balance = roundBalanceUsd((state.balance || 0) + cleanSettled);
          state.totalEarned = roundBalanceUsd((state.totalEarned || 0) + cleanSettled);
          state.miningEarnings = roundBalanceUsd((state.miningEarnings || 0) + cleanSettled);
          dm.totalEarned = roundBalanceUsd((dm.totalEarned || 0) + cleanSettled);
          dm.pendingAccrued = roundRateSafe(totalPending - cleanSettled);
          if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
          state.rewardHistory.push({
            type: 'deposit_mining',
            taskId: 'deposit_mining',
            tierId: tier.id,
            tierName: tier.name,
            principal: activePrincipal,
            dailyRate: tier.dailyRate,
            amount: cleanSettled,
            claimedAt: now,
            periodStart: dm.lastAccruedAt,
            periodEnd: now
          });
          dm.lastAccruedAt = now;
          accruedUpdated = true;
        } else if (elapsedMs >= ACCRUAL_PERSIST_INTERVAL_MS || options.forceCommitAccrual) {
          dm.pendingAccrued = totalPending;
          dm.lastAccruedAt = now;
          accruedUpdated = true;
        }
      } else if (miningPaused && elapsedMs >= ACCRUAL_PERSIST_INTERVAL_MS) {
        // Advance clock while paused so paused intervals do not accumulate back-pay
        dm.lastAccruedAt = now;
        accruedUpdated = true;
      }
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
    changed: newlyActivated || metadataChanged || accruedUpdated,
    shouldPersist: newlyActivated || metadataChanged || accruedUpdated,
    settledAmount,
    ...snapshot
  };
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
    rewardHistoryLen: Array.isArray(state.rewardHistory) ? state.rewardHistory.length : 0,
    depositMining: state.depositMining ? JSON.parse(JSON.stringify(state.depositMining)) : null,
    deposits: Array.isArray(state.deposits) ? state.deposits.map(d => ({ ...d })) : state.deposits
  };

  const restoreSnapshot = () => {
    state.balance = rollbackSnapshot.balance;
    state.totalEarned = rollbackSnapshot.totalEarned;
    state.miningEarnings = rollbackSnapshot.miningEarnings;
    state.miningPower = rollbackSnapshot.miningPower;
    state.lastFreeMiningClaimAt = rollbackSnapshot.lastFreeMiningClaimAt;
    state.nextFreeMiningClaimAt = rollbackSnapshot.nextFreeMiningClaimAt;
    if (Array.isArray(state.rewardHistory)) {
      state.rewardHistory.length = rollbackSnapshot.rewardHistoryLen;
    }
    state.depositMining = rollbackSnapshot.depositMining;
    if (Array.isArray(rollbackSnapshot.deposits)) {
      state.deposits = rollbackSnapshot.deposits;
    }
  };

  try {
    // 1. Settle genuinely accrued Deposit Mining rewards (rate * elapsed + preserved pending)
    const miningSync = syncDepositMiningState(state, config, now, { forceCommitAccrual: true, skipSave: true });
    const depositClaimed = roundBalanceUsd(miningSync.settledAmount || 0);

    // 2. Credit genuinely accrued Free Mining reward (calculated from rate & elapsed time)
    const freeClaimed = roundBalanceUsd(preCheck.claimable || 0);
    if (freeClaimed > 0) {
      state.balance = roundBalanceUsd((Number(state.balance) || 0) + freeClaimed);
      state.totalEarned = roundBalanceUsd((Number(state.totalEarned) || 0) + freeClaimed);
      state.miningEarnings = roundBalanceUsd((Number(state.miningEarnings) || 0) + freeClaimed);
      if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
      state.rewardHistory.push({
        type: 'free_mining',
        taskId: 'free_mining',
        amount: freeClaimed,
        claimedAt: now,
        nextClaimAt: now + FREE_MINING_COOLDOWN_MS
      });
    }

    const totalClaimed = roundBalanceUsd(freeClaimed + depositClaimed);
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

    // 3. Only update last successful mining claim timestamp after credit calculations succeed
    state.lastFreeMiningClaimAt = now;
    state.nextFreeMiningClaimAt = now + FREE_MINING_COOLDOWN_MS;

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
      reward: totalClaimed,
      freeClaimed,
      depositClaimed,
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
