export const DEPOSIT_LOCK_MS = 120 * 60 * 60 * 1000;

export function roundUsd(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + (num < 0 ? -Number.EPSILON : Number.EPSILON)) * 100) / 100;
}

export function roundBalanceUsd(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + (num < 0 ? -1e-12 : 1e-12)) * 10000) / 10000;
}

export function toMicroUsd(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0n;
  return BigInt(Math.round((num + (num < 0 ? -1e-12 : 1e-12)) * 1000000));
}

export function fromMicroUsd(micro) {
  const big = typeof micro === 'bigint' ? micro : BigInt(Math.trunc(Number(micro) || 0));
  return Number(big) / 1000000;
}

export function addBalanceUsd(a, b) {
  const sumMicro = toMicroUsd(a) + toMicroUsd(b);
  const roundedTenThousandths = sumMicro >= 0n
    ? (sumMicro + 50n) / 100n
    : -((-sumMicro + 50n) / 100n);
  return Number(roundedTenThousandths) / 10000;
}

export function getDepositUnlockAt(dep) {
  if (!dep || typeof dep !== 'object') return 0;
  const explicit = Number(dep.unlockAt);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  const approved = Number(dep.approvedAt);
  if (Number.isFinite(approved) && approved > 0) return approved + DEPOSIT_LOCK_MS;
  return 0;
}

export function getActiveLockedDepositsList(deposits) {
  if (!Array.isArray(deposits)) return [];
  return deposits
    .filter(item =>
      item &&
      typeof item === 'object' &&
      item.status === 'Locked (120h)' &&
      item.credited === true &&
      item.unlocked !== true &&
      getDepositUnlockAt(item) > 0
    )
    .map(item => {
      const original = roundUsd(item.verifiedAmount ?? item.amount);
      const withdrawn = roundUsd(Math.max(0, Math.min(original, Number(item.withdrawnPrincipal) || 0)));
      const remaining = roundUsd(Math.max(0, original - withdrawn));
      return {
        id: String(item.id),
        amount: remaining,
        approvedAt: item.approvedAt ? Number(item.approvedAt) : null,
        unlockAt: getDepositUnlockAt(item),
        status: 'Locked (120h)'
      };
    })
    .filter(item => item.amount > 0)
    .sort((a, b) => a.unlockAt - b.unlockAt);
}

export function unlockMatureDepositsSync(state, now = Date.now(), options = {}) {
  if (!state || !Array.isArray(state.deposits) || state.deposits.length === 0) {
    return false;
  }
  const lockSet = options.lockSet instanceof Set ? options.lockSet : null;
  const isAlreadyUnlocked = typeof options.isAlreadyUnlocked === 'function' ? options.isAlreadyUnlocked : null;
  const recordUnlock = typeof options.recordUnlock === 'function' ? options.recordUnlock : null;
  let changed = false;

  for (let i = 0; i < state.deposits.length; i++) {
    const dep = state.deposits[i];
    if (!dep || dep.status !== 'Locked (120h)' || dep.credited !== true || dep.unlocked === true) {
      continue;
    }
    const effectiveUnlockAt = getDepositUnlockAt(dep);
    if (!(effectiveUnlockAt > 0) || now < effectiveUnlockAt) {
      continue;
    }
    if (lockSet && lockSet.has(dep.id)) continue;
    if (lockSet) lockSet.add(dep.id);
    try {
      const originalAmount = roundUsd(dep.verifiedAmount ?? dep.amount);
      const withdrawnPrincipal = roundUsd(Math.max(0, Math.min(originalAmount, Number(dep.withdrawnPrincipal) || 0)));
      const unlockAmount = roundUsd(Math.max(0, originalAmount - withdrawnPrincipal));

      const existingGuard = isAlreadyUnlocked ? isAlreadyUnlocked(dep.id) : null;
      if (existingGuard) {
        // Reconcile deposit record as Completed without ever crediting balance twice
        const guardTs = Number(existingGuard.unlockedAt) || now;
        state.deposits[i] = {
          ...dep,
          status: 'Completed',
          unlocked: true,
          unlockAt: effectiveUnlockAt,
          unlockedAt: dep.unlockedAt || guardTs,
          updatedAt: now
        };
        const remainingLocked = getActiveLockedDepositsList(state.deposits)
          .reduce((sum, item) => sum + item.amount, 0);
        state.lockedBalance = roundBalanceUsd(Math.max(0, remainingLocked));
        changed = true;
        continue;
      }

      const updatedDep = {
        ...dep,
        status: 'Completed',
        unlocked: true,
        unlockAt: effectiveUnlockAt,
        unlockedAt: now,
        updatedAt: now
      };
      if (recordUnlock) {
        recordUnlock(updatedDep, unlockAmount);
      }
      state.deposits[i] = updatedDep;
      if (unlockAmount > 0) {
        state.lockedBalance = roundBalanceUsd(Math.max(0, (Number(state.lockedBalance) || 0) - unlockAmount));
        state.balance = roundBalanceUsd((Number(state.balance) || 0) + unlockAmount);
      }
      changed = true;
    } finally {
      if (lockSet) lockSet.delete(dep.id);
    }
  }

  return changed;
}

export function validateWithdrawalRequestAmount(state, rawAmount, { minWithdrawal = 0.10, withdrawalFee = 0.00 } = {}) {
  const balances = calculateUserBalances(state);
  const parsedAmount = Number(rawAmount);
  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    return {
      ok: false,
      statusCode: 400,
      error: 'INVALID_AMOUNT',
      message: 'Please enter a valid withdrawal amount.',
      balances
    };
  }
  const amount = roundUsd(parsedAmount);
  if (Math.abs(parsedAmount - amount) > 0.0001) {
    return {
      ok: false,
      statusCode: 400,
      error: 'INVALID_AMOUNT_PRECISION',
      message: 'Withdrawal amount can have at most 2 decimal places.',
      balances
    };
  }
  if (amount < minWithdrawal) {
    return {
      ok: false,
      statusCode: 400,
      error: 'BELOW_MINIMUM',
      message: `Minimum withdrawal amount is $${minWithdrawal.toFixed(2)} USDT.`,
      balances
    };
  }
  if (amount <= withdrawalFee) {
    return {
      ok: false,
      statusCode: 400,
      error: 'AMOUNT_TOO_LOW',
      message: `Withdrawal amount must exceed the $${withdrawalFee.toFixed(2)} USDT fee.`,
      balances
    };
  }
  if (amount > balances.withdrawableBalance) {
    return {
      ok: false,
      statusCode: 400,
      error: 'INSUFFICIENT_BALANCE',
      message: `Insufficient available balance. Available: $${balances.withdrawableBalance.toFixed(2)} USDT.`,
      balances
    };
  }
  return {
    ok: true,
    amount,
    netAmount: roundUsd(amount - withdrawalFee),
    balances
  };
}

export function getMiningReservedBalances(state) {
  const rawMain = state && typeof state.balance === 'number'
    ? state.balance
    : (parseFloat(state && state.balance) || 0);
  const rawLocked = state && typeof state.lockedBalance === 'number'
    ? state.lockedBalance
    : (parseFloat(state && state.lockedBalance) || 0);
  const safeMain = Math.max(0, rawMain);
  const safeLocked = Math.max(0, rawLocked);
  const reservedMain = roundBalanceUsd(Math.max(0, Math.min(safeMain, Number(state && state.miningReservedMain) || 0)));
  const reservedLocked = roundBalanceUsd(Math.max(0, Math.min(safeLocked, Number(state && state.miningReservedLocked) || 0)));
  return {
    reservedMain,
    reservedLocked,
    totalReserved: roundBalanceUsd(reservedMain + reservedLocked)
  };
}

export function calculateUserBalances(state) {
  const rawMain = state && typeof state.balance === 'number'
    ? state.balance
    : (parseFloat(state && state.balance) || 0);
  const rawLocked = state && typeof state.lockedBalance === 'number'
    ? state.lockedBalance
    : (parseFloat(state && state.lockedBalance) || 0);

  const safeMain = roundBalanceUsd(rawMain);
  const reservedMain = roundBalanceUsd(Math.max(0, Math.min(Math.max(0, safeMain), Number(state && state.miningReservedMain) || 0)));
  const withdrawableBalance = roundBalanceUsd(reservedMain > 0 ? Math.max(0, safeMain - reservedMain) : safeMain);
  const lockedBalance = roundBalanceUsd(Math.max(0, rawLocked));
  const totalBalance = roundBalanceUsd(Math.max(0, safeMain) + lockedBalance);

  // Strictly separated non-withdrawable New Year campaign bonus principal:
  // NEVER added to withdrawableBalance or personal cash totalBalance.
  let bonusMicro = 0n;
  if (state && Array.isArray(state.campaignBonuses)) {
    const seenBonusIds = new Set();
    for (const b of state.campaignBonuses) {
      if (!b || typeof b !== 'object') continue;
      if (b.reversed === true || b.refunded === true || b.status === 'Reversed' || b.status === 'Refunded') continue;
      const bId = b.id ? String(b.id).trim() : '';
      if (bId) {
        if (seenBonusIds.has(bId)) continue;
        seenBonusIds.add(bId);
      }
      const amtMicro = (typeof b.amountMicro === 'string' && /^\d+$/.test(b.amountMicro.trim()))
        ? BigInt(b.amountMicro.trim())
        : toMicroUsd(Math.max(0, Number(b.amount) || 0));
      if (amtMicro > 0n) bonusMicro += amtMicro;
    }
  }
  const bonusPrincipal = roundBalanceUsd(fromMicroUsd(bonusMicro));
  const combinedTotalBalance = roundBalanceUsd(totalBalance + bonusPrincipal);

  return {
    withdrawableBalance,
    lockedBalance,
    totalBalance,
    bonusPrincipal,
    combinedTotalBalance
  };
}
