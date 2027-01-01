import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEPOSIT_LOCK_MS,
  roundUsd,
  getDepositUnlockAt,
  getActiveLockedDepositsList,
  unlockMatureDepositsSync,
  validateWithdrawalRequestAmount,
  calculateUserBalances
} from './balances.js';

test('before deposit: totalBalance equals withdrawableBalance when lockedBalance is zero', () => {
  const balances = calculateUserBalances({ balance: 0.36, lockedBalance: 0 });
  assert.deepEqual(balances, {
    withdrawableBalance: 0.36,
    lockedBalance: 0.00,
    totalBalance: 0.36,
    bonusPrincipal: 0,
    combinedTotalBalance: 0.36
  });
});

test('immediately after $3.00 locked deposit approval: totalBalance includes locked deposit while withdrawableBalance stays $0.36', () => {
  const state = { balance: 0.36, lockedBalance: 0 };
  // Deposit approval credits lockedBalance only
  state.lockedBalance = roundUsd(state.lockedBalance + 3.00);

  const balances = calculateUserBalances(state);
  assert.deepEqual(balances, {
    withdrawableBalance: 0.36,
    lockedBalance: 3.00,
    totalBalance: 3.36,
    bonusPrincipal: 0,
    combinedTotalBalance: 3.36
  });
});

test('after 120h unlock: lockedBalance moves to withdrawableBalance without double-counting totalBalance', () => {
  const state = { balance: 0.36, lockedBalance: 3.00 };
  const unlockAmount = 3.00;

  state.lockedBalance = roundUsd(Math.max(0, state.lockedBalance - unlockAmount));
  state.balance = roundUsd(state.balance + unlockAmount);

  const balances = calculateUserBalances(state);
  assert.deepEqual(balances, {
    withdrawableBalance: 3.36,
    lockedBalance: 0.00,
    totalBalance: 3.36,
    bonusPrincipal: 0,
    combinedTotalBalance: 3.36
  });
});

test('handles floating point precision cleanly without cent drift', () => {
  const balances = calculateUserBalances({ balance: 0.1 + 0.2, lockedBalance: 3.05 });
  assert.deepEqual(balances, {
    withdrawableBalance: 0.30,
    lockedBalance: 3.05,
    totalBalance: 3.35,
    bonusPrincipal: 0,
    combinedTotalBalance: 3.35
  });
});

test('handles missing or negative lockedBalance safely', () => {
  assert.deepEqual(calculateUserBalances({}), {
    withdrawableBalance: 0,
    lockedBalance: 0,
    totalBalance: 0,
    bonusPrincipal: 0,
    combinedTotalBalance: 0
  });
  assert.deepEqual(calculateUserBalances({ balance: '1.25', lockedBalance: -5 }), {
    withdrawableBalance: 1.25,
    lockedBalance: 0,
    totalBalance: 1.25,
    bonusPrincipal: 0,
    combinedTotalBalance: 1.25
  });
});

test('strict 120h deposit lock keeps funds locked 1ms before expiration and unlocks automatically at exact 120h without changing totalBalance', () => {
  const approvedAt = 1790000000000;
  const unlockAt = approvedAt + DEPOSIT_LOCK_MS;
  const guardMap = new Map();
  const state = {
    userId: '1001',
    balance: 0.36,
    lockedBalance: 3.00,
    deposits: [
      {
        id: 'DEP-120H',
        amount: 3.00,
        verifiedAmount: 3.00,
        status: 'Locked (120h)',
        credited: true,
        unlocked: false,
        approvedAt,
        unlockAt
      }
    ]
  };

  // 1ms before 120h: stays locked and unwithdrawable
  const changedEarly = unlockMatureDepositsSync(state, unlockAt - 1, {
    isAlreadyUnlocked: (id) => guardMap.get(id) || null,
    recordUnlock: (dep, amt) => guardMap.set(dep.id, { amount: amt, unlockedAt: unlockAt - 1 })
  });
  assert.equal(changedEarly, false);
  assert.equal(state.lockedBalance, 3.00);
  assert.equal(state.balance, 0.36);
  assert.equal(getActiveLockedDepositsList(state.deposits).length, 1);

  const rejectLockedWithdraw = validateWithdrawalRequestAmount(state, 0.50, { minWithdrawal: 0.10, withdrawalFee: 0 });
  assert.equal(rejectLockedWithdraw.ok, false);
  assert.equal(rejectLockedWithdraw.error, 'INSUFFICIENT_BALANCE');

  // At exact 120h: unlocks automatically into available balance without increasing totalBalance twice
  const changedExact = unlockMatureDepositsSync(state, unlockAt, {
    isAlreadyUnlocked: (id) => guardMap.get(id) || null,
    recordUnlock: (dep, amt) => guardMap.set(dep.id, { amount: amt, unlockedAt: unlockAt })
  });
  assert.equal(changedExact, true);
  assert.equal(state.deposits[0].status, 'Completed');
  assert.equal(state.deposits[0].unlocked, true);
  assert.equal(state.lockedBalance, 0);
  assert.equal(state.balance, 3.36);
  assert.deepEqual(calculateUserBalances(state), {
    withdrawableBalance: 3.36,
    lockedBalance: 0,
    totalBalance: 3.36,
    bonusPrincipal: 0,
    combinedTotalBalance: 3.36
  });
  assert.equal(getActiveLockedDepositsList(state.deposits).length, 0);

  // Subsequent call is strictly idempotent (never double-credits)
  const repeat = unlockMatureDepositsSync(state, unlockAt + 5000, {
    isAlreadyUnlocked: (id) => guardMap.get(id) || null,
    recordUnlock: () => { throw new Error('Must not record duplicate unlock'); }
  });
  assert.equal(repeat, false);
  assert.equal(state.balance, 3.36);
});

test('multiple deposits with different unlock times unlock independently and never double-credit even if guard key already exists', () => {
  const t0 = 1790000000000;
  const unlockA = t0 + DEPOSIT_LOCK_MS;
  const unlockB = t0 + 10 * 3600 * 1000 + DEPOSIT_LOCK_MS;
  const guardMap = new Map();

  const state = {
    userId: '1002',
    balance: 0.50,
    lockedBalance: 18.00,
    deposits: [
      { id: 'DEP-A', amount: 3.00, verifiedAmount: 3.00, status: 'Locked (120h)', credited: true, unlocked: false, approvedAt: t0, unlockAt: unlockA },
      { id: 'DEP-B', amount: 15.00, verifiedAmount: 15.00, status: 'Locked (120h)', credited: true, unlocked: false, approvedAt: t0 + 10 * 3600 * 1000 }
    ]
  };

  assert.equal(getDepositUnlockAt(state.deposits[1]), unlockB);
  assert.equal(getActiveLockedDepositsList(state.deposits).length, 2);

  // At unlockA: only DEP-A unlocks ($3.00), DEP-B ($15.00) remains locked
  unlockMatureDepositsSync(state, unlockA, {
    isAlreadyUnlocked: (id) => guardMap.get(id) || null,
    recordUnlock: (dep, amt) => guardMap.set(dep.id, { amount: amt, unlockedAt: unlockA })
  });
  assert.equal(state.balance, 3.50);
  assert.equal(state.lockedBalance, 15.00);
  assert.equal(calculateUserBalances(state).totalBalance, 18.50);
  const remaining = getActiveLockedDepositsList(state.deposits);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, 'DEP-B');
  assert.equal(remaining[0].unlockAt, unlockB);

  // Withdrawal of $3.50 succeeds; $3.51 is rejected because $15.00 is still locked
  assert.equal(validateWithdrawalRequestAmount(state, 3.50, { minWithdrawal: 0.10 }).ok, true);
  assert.equal(validateWithdrawalRequestAmount(state, 3.51, { minWithdrawal: 0.10 }).error, 'INSUFFICIENT_BALANCE');

  // Simulate already-unlocked guard reconciliation for DEP-B without double-crediting
  guardMap.set('DEP-B', { amount: 15.00, unlockedAt: unlockB });
  const reconciled = unlockMatureDepositsSync(state, unlockB, {
    isAlreadyUnlocked: (id) => guardMap.get(id) || null,
    recordUnlock: () => { throw new Error('Should not re-credit guarded unlock'); }
  });
  assert.equal(reconciled, true);
  assert.equal(state.deposits[1].status, 'Completed');
  assert.equal(state.deposits[1].unlocked, true);
  assert.equal(state.balance, 3.50);
  assert.equal(state.lockedBalance, 0);
});

