export function roundUsd(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

export function roundBalanceUsd(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + 1e-12) * 10000) / 10000;
}

export function calculateUserBalances(state) {
  const rawMain = state && typeof state.balance === 'number'
    ? state.balance
    : (parseFloat(state && state.balance) || 0);
  const rawLocked = state && typeof state.lockedBalance === 'number'
    ? state.lockedBalance
    : (parseFloat(state && state.lockedBalance) || 0);

  const withdrawableBalance = roundBalanceUsd(rawMain);
  const lockedBalance = roundBalanceUsd(Math.max(0, rawLocked));
  const totalBalance = roundBalanceUsd(withdrawableBalance + lockedBalance);

  return {
    withdrawableBalance,
    lockedBalance,
    totalBalance
  };
}
