import test from 'node:test';
import assert from 'node:assert/strict';
import { roundUsd, calculateUserBalances } from './balances.js';

test('before deposit: totalBalance equals withdrawableBalance when lockedBalance is zero', () => {
  const balances = calculateUserBalances({ balance: 0.36, lockedBalance: 0 });
  assert.deepEqual(balances, {
    withdrawableBalance: 0.36,
    lockedBalance: 0.00,
    totalBalance: 0.36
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
    totalBalance: 3.36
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
    totalBalance: 3.36
  });
});

test('handles floating point precision cleanly without cent drift', () => {
  const balances = calculateUserBalances({ balance: 0.1 + 0.2, lockedBalance: 3.05 });
  assert.deepEqual(balances, {
    withdrawableBalance: 0.30,
    lockedBalance: 3.05,
    totalBalance: 3.35
  });
});

test('handles missing or negative lockedBalance safely', () => {
  assert.deepEqual(calculateUserBalances({}), {
    withdrawableBalance: 0,
    lockedBalance: 0,
    totalBalance: 0
  });
  assert.deepEqual(calculateUserBalances({ balance: '1.25', lockedBalance: -5 }), {
    withdrawableBalance: 1.25,
    lockedBalance: 0,
    totalBalance: 1.25
  });
});
