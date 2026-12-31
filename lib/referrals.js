import { roundUsd, roundBalanceUsd, calculateUserBalances } from './balances.js';

export const DEFAULT_REFERRAL_RATES = Object.freeze({
  level1: 10,
  level2: 5,
  level3: 3,
  level4: 2,
  level5: 1
});

export const MAX_REFERRAL_LEVELS = 5;
export const MIN_QUALIFYING_DEPOSIT_USDT = 3.00;
export const NY_WITHDRAWAL_MIN_DEPOSIT_USDT = 15.00;
export const POLICY_REFUND_REASON = 'Withdrawal policy update — New Year campaign deposit requirement.';
export const POLICY_REFUND_MIGRATION_ID = 'ny2027_withdrawal_policy_refund_v1';
export const POLICY_REFUND_MIGRATION_STATUS_KEY = `zenivora:migration:${POLICY_REFUND_MIGRATION_ID}:state`;
export const NY_WITHDRAWAL_LOCK_MESSAGE = 'To unlock withdrawals, deposit at least $15 USDT and join the New Year 2027 Campaign. Receive a 100% one-time deposit bonus and increase your mining power!';
export const NY_WITHDRAWAL_LOCK_CTA = 'Deposit $15 & Join Campaign';
export const POLICY_PENDING_WD_STATUSES = Object.freeze(['Pending', 'Processing']);
export const POLICY_UNTOUCHABLE_WD_STATUSES = Object.freeze(['Paid', 'Rejected', 'Failed', 'Refunded']);
export const QUALIFIED_DEPOSIT_STATUSES = Object.freeze(['Locked (120h)', 'Completed']);
export const FREE_LIFETIME_WITHDRAWAL_LIMIT = 0;
export const LIFETIME_WITHDRAWAL_COUNTED_STATUSES = Object.freeze(['Pending', 'Processing', 'Approved', 'Paid']);

const EXCLUDED_PERSONAL_DEPOSIT_SOURCES = new Set([
  'admin',
  'admin_credit',
  'admin_adjustment',
  'referral',
  'referral_reward',
  'referral_deposit',
  'campaign_bonus',
  'bonus'
]);

const ELIGIBLE_MILESTONE_LEDGER_STATUSES = new Set(['completed', 'credited', 'claimed']);
const EXCLUDED_MILESTONE_LEDGER_STATUSES = new Set([
  'pending',
  'unclaimed',
  'reversed',
  'revoked',
  'failed',
  'rejected',
  'cancelled',
  'expired'
]);

const FREE_COMMISSION_SOURCE_TYPES = new Set([
  'free',
  'free_mining',
  'free_package',
  'free_daily',
  'free_reward',
  'daily_free',
  'gift',
  'welcome_gift',
  'mystery_gift',
  'task',
  'tasks'
]);

/**
 * Returns true if a deposit record is a non-personal credit (admin credit,
 * referral deposit/reward, campaign bonus, reversed/refunded, etc.).
 */
export function isExcludedPersonalDepositRecord(dep) {
  if (!dep || typeof dep !== 'object') return true;
  if (dep.reversed === true || dep.refunded === true) return true;
  if (dep.isBonus === true || dep.isAdminCredit === true || dep.isReferralReward === true || dep.isReferralDeposit === true) {
    return true;
  }
  const src = String(dep.source || dep.type || dep.origin || '').trim().toLowerCase();
  if (EXCLUDED_PERSONAL_DEPOSIT_SOURCES.has(src)) return true;
  const depId = String(dep.id || '').trim().toUpperCase();
  if (depId.startsWith('NY2027-BONUS') || depId.startsWith('ADJ-') || depId.startsWith('REF-')) {
    return true;
  }
  return false;
}

/**
 * Returns true ONLY if the user has at least one successfully credited deposit
 * (`Locked (120h)` or `Completed`, `credited === true`, verified/amount >= minAmount).
 * Pending, rejected, failed, uncredited, or below-minimum deposits never qualify.
 */
export function hasQualifyingDeposit(userState, minAmount = MIN_QUALIFYING_DEPOSIT_USDT) {
  const threshold = Number.isFinite(Number(minAmount)) && Number(minAmount) > 0
    ? roundUsd(Number(minAmount))
    : MIN_QUALIFYING_DEPOSIT_USDT;
  const ownerId = cleanReferralUserId(userState?.userId);
  const deposits = Array.isArray(userState?.deposits) ? userState.deposits : [];
  return deposits.some((dep) => {
    if (!dep || typeof dep !== 'object') return false;
    if (ownerId) {
      const depUid = cleanReferralUserId(dep.userId);
      if (depUid && depUid !== ownerId) return false;
    }
    if (dep.credited !== true) return false;
    const status = typeof dep.status === 'string' ? dep.status.trim() : '';
    if (!QUALIFIED_DEPOSIT_STATUSES.includes(status)) return false;
    const verifiedAmt = roundUsd(dep.verifiedAmount ?? dep.amount);
    return verifiedAmt >= threshold;
  });
}

/**
 * Strict eligibility check for the one-time policy refund migration:
 * requires at least one successfully credited PERSONAL deposit >= $3 USDT,
 * excluding referral deposits, admin credits, referral rewards, campaign bonuses,
 * and failed, pending, rejected, reversed, or refunded deposits.
 */
export function hasQualifyingPersonalLegacyDeposit(userState, minAmount = MIN_QUALIFYING_DEPOSIT_USDT) {
  const threshold = Number.isFinite(Number(minAmount)) && Number(minAmount) > 0
    ? roundUsd(Number(minAmount))
    : MIN_QUALIFYING_DEPOSIT_USDT;
  const ownerId = cleanReferralUserId(userState?.userId);
  const deposits = Array.isArray(userState?.deposits) ? userState.deposits : [];
  return deposits.some((dep) => {
    if (!dep || typeof dep !== 'object') return false;
    if (ownerId) {
      const depUid = cleanReferralUserId(dep.userId);
      if (depUid && depUid !== ownerId) return false;
    }
    if (dep.credited !== true) return false;
    if (isExcludedPersonalDepositRecord(dep)) return false;
    const status = typeof dep.status === 'string' ? dep.status.trim() : '';
    if (!QUALIFIED_DEPOSIT_STATUSES.includes(status)) return false;
    const verifiedAmt = roundUsd(dep.verifiedAmount ?? dep.amount);
    return verifiedAmt >= threshold;
  });
}

/**
 * Returns true ONLY if the user personally completed a successfully credited
 * deposit of at least $15 USDT (Locked (120h) or Completed) during the active
 * New Year 2027 campaign window. Old $3 deposits, pre-campaign deposits,
 * referral deposits, admin-added balances, referral rewards, campaign bonuses,
 * failed/refunded/reversed/pending deposits never qualify.
 */
export function hasQualifyingCampaignDeposit(userState, campaignConfig = null, options = {}) {
  const minAmount = Number.isFinite(Number(options.minAmount)) && Number(options.minAmount) > 0
    ? roundUsd(Number(options.minAmount))
    : NY_WITHDRAWAL_MIN_DEPOSIT_USDT;
  const cfg = campaignConfig && typeof campaignConfig === 'object' ? campaignConfig : null;
  const activatedAt = cfg && Number.isFinite(Number(cfg.activatedAt)) && Number(cfg.activatedAt) > 0
    ? Math.floor(Number(cfg.activatedAt))
    : 0;
  const endsAt = cfg && Number.isFinite(Number(cfg.endsAt)) && Number(cfg.endsAt) > 0
    ? Math.floor(Number(cfg.endsAt))
    : 0;
  if (!cfg || cfg.enabled !== true || !activatedAt || !endsAt || endsAt <= activatedAt) {
    return false;
  }

  const ownerId = cleanReferralUserId(userState?.userId);
  const deposits = Array.isArray(userState?.deposits) ? userState.deposits : [];
  return deposits.some((dep) => {
    if (!dep || typeof dep !== 'object') return false;
    if (ownerId) {
      const depUid = cleanReferralUserId(dep.userId);
      if (depUid && depUid !== ownerId) return false;
    }
    if (dep.credited !== true) return false;
    if (isExcludedPersonalDepositRecord(dep)) return false;
    const status = typeof dep.status === 'string' ? dep.status.trim() : '';
    if (!QUALIFIED_DEPOSIT_STATUSES.includes(status)) return false;

    const verifiedAmt = roundUsd(dep.verifiedAmount ?? dep.amount);
    if (!(verifiedAmt >= minAmount)) return false;

    const creditTsCandidates = [dep.approvedAt, dep.creditedAt, dep.timestamp, dep.createdAt];
    let creditTs = 0;
    for (const val of creditTsCandidates) {
      const n = Number(val);
      if (Number.isFinite(n) && n > 0) {
        creditTs = Math.floor(n);
        break;
      }
    }
    if (!creditTs) return false;
    return creditTs >= activatedAt && creditTs < endsAt;
  });
}

/**
 * Computes a deterministic synchronous hash of a refund plan's eligible items
 * so dry-run review and authorized execution can verify plan integrity.
 */
export function computeRefundPlanHash(items = []) {
  const canonical = (Array.isArray(items) ? items : [])
    .map(i => `${String(i.userId || '')}|${String(i.withdrawalId || '')}|${roundUsd(Number(i.amount) || 0).toFixed(2)}|${String(i.status || '')}`)
    .sort()
    .join('\n');
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < canonical.length; i++) {
    const c = canonical.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= (c + i) & 0xff;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `plan_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}_${canonical.length}`;
}

/**
 * Pure read-only audit & dry-run planner for refunding Pending/Processing withdrawals
 * held by users who previously made a credited personal deposit >= $3 USDT.
 * Never mutates input objects or touches Paid/Rejected/Failed/Refunded withdrawals.
 */
export function buildPendingWithdrawalRefundPlan(usersList = [], globalWithdrawals = []) {
  const safeUsers = Array.isArray(usersList) ? usersList : [];
  const safeGlobal = Array.isArray(globalWithdrawals) ? globalWithdrawals : [];

  const globalById = new Map();
  for (const gw of safeGlobal) {
    if (!gw || typeof gw !== 'object') continue;
    const key = String(gw.id || gw.referenceId || '').trim();
    if (!key) continue;
    globalById.set(key, gw);
  }

  const usersSummary = [];
  const items = [];
  const haltedReasons = [];
  let affectedUserCount = 0;
  let totalPendingCount = 0;
  let totalRefundAmount = 0;
  let totalCurrentHeldAmount = 0;
  let duplicateRequestCount = 0;
  let inconsistencyCount = 0;
  let paidUntouchedCount = 0;
  let alreadyRefundedCount = 0;
  let otherUntouchedCount = 0;

  for (const u of safeUsers) {
    if (!u || typeof u !== 'object') continue;
    const uid = cleanReferralUserId(u.userId);
    if (!uid) continue;
    const hasLegacy3 = hasQualifyingPersonalLegacyDeposit(u, MIN_QUALIFYING_DEPOSIT_USDT);
    const mergedWds = mergeUserWithdrawals(u, safeGlobal);

    for (const w of mergedWds) {
      const st = String(w.status || '').trim();
      if (st === 'Paid') paidUntouchedCount += 1;
      else if (st === 'Refunded' || w.refunded === true) alreadyRefundedCount += 1;
      else if (st === 'Rejected' || st === 'Failed') otherUntouchedCount += 1;
    }

    if (!hasLegacy3) continue;

    const pendingWds = mergedWds.filter((w) => {
      const st = String(w.status || '').trim();
      return POLICY_PENDING_WD_STATUSES.includes(st) && w.refunded !== true;
    });

    if (pendingWds.length === 0) continue;

    affectedUserCount += 1;
    const currentMainBalance = roundBalanceUsd(Math.max(0, Number(u.balance) || 0));
    const currentReserved = roundBalanceUsd(Math.max(0, Number(u.reservedBalance) || 0));
    const seenReqIds = new Set();
    const seenFingerprints = new Map();
    let userRefundTotal = 0;
    let userRunningBalance = currentMainBalance;
    let userRunningReserved = currentReserved;
    const userItemIds = [];

    for (const w of pendingWds) {
      const wid = String(w.id || w.referenceId || '').trim();
      const amt = roundUsd(Math.max(0, Number(w.amount) || 0));
      const reqId = w.requestId ? String(w.requestId).trim() : '';
      const walletLower = String(w.wallet || '').trim().toLowerCase();
      const createdAt = Number(w.createdAt) || 0;
      const flags = [];

      if (reqId) {
        if (seenReqIds.has(reqId)) {
          flags.push('DUPLICATE_REQUEST_ID');
          duplicateRequestCount += 1;
          haltedReasons.push(`DUPLICATE_REQUEST_ID:${uid}:${wid}:${reqId}`);
        }
        seenReqIds.add(reqId);
      }
      const fp = `${amt.toFixed(2)}|${walletLower}`;
      if (seenFingerprints.has(fp)) {
        const prevTs = seenFingerprints.get(fp);
        if (Math.abs(createdAt - prevTs) <= 60000) {
          flags.push('POSSIBLE_DUPLICATE_SUBMISSION');
          duplicateRequestCount += 1;
          haltedReasons.push(`POSSIBLE_DUPLICATE_SUBMISSION:${uid}:${wid}`);
        }
      }
      seenFingerprints.set(fp, createdAt);

      if (!(amt > 0)) {
        flags.push('INVALID_NON_POSITIVE_AMOUNT');
        inconsistencyCount += 1;
        haltedReasons.push(`INVALID_NON_POSITIVE_AMOUNT:${uid}:${wid}`);
      }

      const gw = globalById.get(wid);
      if (gw && String(gw.status || '').trim() !== String(w.status || '').trim()) {
        flags.push(`STATUS_MISMATCH_GLOBAL:${gw.status}`);
        inconsistencyCount += 1;
        haltedReasons.push(`STATUS_MISMATCH_GLOBAL:${uid}:${wid}:${w.status}!=${gw.status}`);
      }
      if (!gw) {
        flags.push('MISSING_FROM_GLOBAL_INDEX');
      }

      const expectedBalanceBefore = userRunningBalance;
      const expectedBalanceAfter = roundBalanceUsd(userRunningBalance + amt);
      userRunningBalance = expectedBalanceAfter;
      userRunningReserved = roundBalanceUsd(Math.max(0, userRunningReserved - amt));
      userRefundTotal = roundBalanceUsd(userRefundTotal + amt);
      totalPendingCount += 1;
      totalRefundAmount = roundBalanceUsd(totalRefundAmount + amt);
      userItemIds.push(wid);

      items.push({
        withdrawalId: wid,
        referenceId: String(w.referenceId || wid),
        requestId: reqId || null,
        userId: uid,
        status: String(w.status || '').trim(),
        amount: amt,
        heldAmount: amt,
        wallet: String(w.wallet || ''),
        createdAt,
        balanceBefore: expectedBalanceBefore,
        expectedAvailableBalanceAfter: expectedBalanceAfter,
        flags
      });
    }

    if (currentReserved < userRefundTotal - 0.0001) {
      inconsistencyCount += 1;
      haltedReasons.push(`RESERVED_BELOW_PENDING:${uid}:${currentReserved.toFixed(2)}<${userRefundTotal.toFixed(2)}`);
    }
    totalCurrentHeldAmount = roundBalanceUsd(totalCurrentHeldAmount + currentReserved);

    usersSummary.push({
      userId: uid,
      pendingCount: pendingWds.length,
      withdrawalIds: userItemIds,
      currentAvailableBalance: currentMainBalance,
      currentReservedBalance: currentReserved,
      totalRefundAmount: userRefundTotal,
      expectedAvailableBalanceAfter: userRunningBalance,
      expectedReservedBalanceAfter: userRunningReserved,
      reservedMatchesPending: Math.abs(currentReserved - userRefundTotal) <= 0.0001
    });
  }

  const planHash = computeRefundPlanHash(items);
  const canAutoExecute = inconsistencyCount === 0 && duplicateRequestCount === 0;

  return {
    affectedUserCount,
    totalPendingCount,
    totalRefundAmount,
    totalCurrentHeldAmount,
    duplicateRequestCount,
    inconsistencyCount,
    paidUntouchedCount,
    alreadyRefundedCount,
    otherUntouchedCount,
    planHash,
    canAutoExecute,
    haltedReasons: haltedReasons.slice(0, 100),
    reason: POLICY_REFUND_REASON,
    items,
    usersSummary
  };
}

/**
 * Atomically (caller holds DO/process lock) refunds a single Pending or Processing
 * withdrawal back to the user's available balance, releases its hold, marks it Refunded,
 * and records an idempotent refund ledger entry. Never touches Paid/Rejected/Failed/Refunded.
 */
export function applyAtomicPolicyRefundToUserState(state, withdrawal, now = Date.now(), options = {}) {
  if (!state || typeof state !== 'object' || !withdrawal || typeof withdrawal !== 'object') {
    return { ok: false, skipped: true, reason: 'INVALID_INPUT' };
  }
  const wid = String(withdrawal.id || withdrawal.referenceId || '').trim();
  if (!wid) {
    return { ok: false, skipped: true, reason: 'MISSING_WITHDRAWAL_ID' };
  }
  const status = String(withdrawal.status || '').trim();
  if (POLICY_UNTOUCHABLE_WD_STATUSES.includes(status) || withdrawal.refunded === true) {
    return { ok: false, skipped: true, reason: `UNTOUCHABLE_STATUS_${status || 'REFUNDED'}`, status };
  }
  if (!POLICY_PENDING_WD_STATUSES.includes(status)) {
    return { ok: false, skipped: true, reason: `NOT_ELIGIBLE_STATUS_${status}`, status };
  }

  const refundLedgerId = `WD_POLICY_REFUND:${wid}`;
  const existingRefunds = Array.isArray(state.withdrawalRefunds) ? state.withdrawalRefunds : [];
  const existingHistory = Array.isArray(state.rewardHistory) ? state.rewardHistory : [];
  if (
    existingRefunds.some(r => r && (r.id === refundLedgerId || r.originalWithdrawalId === wid)) ||
    existingHistory.some(h => h && h.id === refundLedgerId)
  ) {
    return { ok: false, skipped: true, alreadyRefunded: true, reason: 'ALREADY_REFUNDED_LEDGER', withdrawalId: wid };
  }

  const refundAmount = roundUsd(Math.max(0, Number(withdrawal.amount) || 0));
  if (!(refundAmount > 0)) {
    return { ok: false, skipped: true, reason: 'INVALID_REFUND_AMOUNT', withdrawalId: wid };
  }

  const reason = String(options.reason || POLICY_REFUND_REASON);
  const safeNow = Math.floor(Number.isFinite(Number(now)) && Number(now) > 0 ? Number(now) : Date.now());
  const prevBalance = roundBalanceUsd(Number(state.balance) || 0);
  const prevReserved = roundBalanceUsd(Number(state.reservedBalance) || 0);

  state.balance = roundBalanceUsd(prevBalance + refundAmount);
  state.reservedBalance = roundBalanceUsd(Math.max(0, prevReserved - refundAmount));

  const updatedWithdrawal = {
    ...withdrawal,
    status: 'Refunded',
    refunded: true,
    refundedAt: safeNow,
    refundAmount,
    refundReason: reason,
    cancelledByPolicy: true,
    adminNote: reason,
    updatedAt: safeNow
  };

  if (!Array.isArray(state.withdrawals)) state.withdrawals = [];
  const idx = state.withdrawals.findIndex(w =>
    w && (String(w.id || '') === wid || (withdrawal.referenceId && String(w.referenceId || '') === String(withdrawal.referenceId)))
  );
  if (idx >= 0) state.withdrawals[idx] = updatedWithdrawal;
  else state.withdrawals.unshift(updatedWithdrawal);

  const ledgerEntry = {
    id: refundLedgerId,
    type: 'withdrawal_refund',
    taskId: 'withdrawal_refund',
    originalWithdrawalId: wid,
    userId: String(state.userId || withdrawal.userId || ''),
    amount: refundAmount,
    previousStatus: status,
    balanceBefore: prevBalance,
    balanceAfter: state.balance,
    reservedBefore: prevReserved,
    reservedAfter: state.reservedBalance,
    reason,
    description: `${reason} (Refunded $${refundAmount.toFixed(2)} USDT for ${wid})`,
    adminActor: String(options.adminId || 'system_policy').slice(0, 64),
    timestamp: safeNow
  };

  if (!Array.isArray(state.withdrawalRefunds)) state.withdrawalRefunds = [];
  state.withdrawalRefunds.unshift(ledgerEntry);
  if (state.withdrawalRefunds.length > 500) {
    state.withdrawalRefunds = state.withdrawalRefunds.slice(0, 500);
  }

  if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
  state.rewardHistory.push(ledgerEntry);
  if (state.rewardHistory.length > 500) {
    state.rewardHistory = state.rewardHistory.slice(-500);
  }

  return {
    ok: true,
    skipped: false,
    refunded: true,
    withdrawalId: wid,
    amount: refundAmount,
    balanceBefore: prevBalance,
    balanceAfter: state.balance,
    reservedBefore: prevReserved,
    reservedAfter: state.reservedBalance,
    withdrawal: updatedWithdrawal,
    ledgerEntry
  };
}

/**
 * Deduplicates `userState.withdrawals` with optional global records so canonical
 * statuses in `userState` always win over stale global index entries, and
 * orphaned/foreign global records without matching `userId` can never leak across users.
 */
export function mergeUserWithdrawals(userState, globalWithdrawals = null) {
  const userId = cleanReferralUserId(userState?.userId);
  const byId = new Map();

  const registerRecord = (rec, overwrite, requireUserIdMatch) => {
    if (!rec || typeof rec !== 'object') return;
    if (userId) {
      const recUid = cleanReferralUserId(rec.userId);
      if (requireUserIdMatch) {
        if (!recUid || recUid !== userId) return;
      } else if (recUid && recUid !== userId) {
        return;
      }
    } else if (requireUserIdMatch) {
      return;
    }
    const key = String(rec.id || rec.referenceId || rec.requestId || '').trim();
    if (!key) return;
    if (!overwrite && byId.has(key)) return;
    byId.set(key, rec);
  };

  if (Array.isArray(userState?.withdrawals)) {
    for (const w of userState.withdrawals) {
      registerRecord(w, true, false);
    }
  }
  if (Array.isArray(globalWithdrawals)) {
    for (const w of globalWithdrawals) {
      registerRecord(w, false, true);
    }
  }

  return Array.from(byId.values());
}

/**
 * Counts unique non-rejected lifetime withdrawals (`Pending`, `Approved`, `Paid`)
 * for a user.
 */
export function countActiveLifetimeWithdrawals(userState, globalWithdrawals = null) {
  const merged = mergeUserWithdrawals(userState, globalWithdrawals);
  let count = 0;
  for (const w of merged) {
    const status = typeof w.status === 'string' ? w.status.trim() : '';
    if (LIFETIME_WITHDRAWAL_COUNTED_STATUSES.includes(status)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Counts unique active withdrawals (`Pending`, `Approved`, `Paid`) that consume
 * the free-only lifetime allowance. Verified referral milestone withdrawals
 * (`withdrawalSource === 'referral_milestone'` or `consumesFreeWithdrawal === false`)
 * do NOT consume the 3 free-only opportunities. Legacy unlabelled records continue
 * to count toward the allowance.
 */
export function countActiveFreeWithdrawals(userState, globalWithdrawals = null) {
  const merged = mergeUserWithdrawals(userState, globalWithdrawals);
  let count = 0;
  for (const w of merged) {
    const status = typeof w.status === 'string' ? w.status.trim() : '';
    if (!LIFETIME_WITHDRAWAL_COUNTED_STATUSES.includes(status)) continue;
    if (w.withdrawalSource === 'referral_milestone') continue;
    if (w.consumesFreeWithdrawal === false) continue;
    count += 1;
  }
  return count;
}

/**
 * Computes strictly confirmed, lifetime-withdrawable referral milestone reward
 * balances directly from authoritative ledger entries (`rewardHistory`).
 * - Only canonical `TASK_MILE:<taskId>:<userId>` entries with `type: 'task_milestone'`
 *   and matching `taskId` qualify.
 * - Each milestone (`task_ref_50`: $1.00, `task_ref_100`: $2.00, `task_ref_200`: $4.00) can be counted at most once
 *   and is capped at its immutable canonical reward value.
 * - Pending, unclaimed, reversed, revoked, failed, or rejected records NEVER qualify.
 * - Ordinary free mining, Gift Packs, referral commissions, and non-milestone tasks NEVER qualify.
 * - Consumed amounts are subtracted using unique `Pending`, `Approved`, and `Paid` withdrawals.
 *   Rejected/failed withdrawals automatically release their allocated milestone balance.
 */
export function getMilestoneRewardWithdrawalAccounting(userState, globalWithdrawals = null) {
  const earnedByTask = {};
  const consumedByTask = {};
  const remainingByTask = {};
  for (const m of REFERRAL_MILESTONE_TASKS) {
    earnedByTask[m.id] = 0;
    consumedByTask[m.id] = 0;
    remainingByTask[m.id] = 0;
  }

  const userId = cleanReferralUserId(userState?.userId);
  if (!isValidNumericUserId(userId)) {
    return {
      earnedByTask,
      consumedByTask,
      remainingByTask,
      earnedMilestoneTotal: 0,
      consumedMilestoneTotal: 0,
      remainingMilestoneTotal: 0,
      withdrawableMilestoneBalance: 0
    };
  }

  const history = Array.isArray(userState?.rewardHistory) ? userState.rewardHistory : [];
  const tasksMap = userState?.tasks && typeof userState.tasks === 'object' ? userState.tasks : {};

  for (const m of REFERRAL_MILESTONE_TASKS) {
    const taskState = tasksMap[m.id] && typeof tasksMap[m.id] === 'object' ? tasksMap[m.id] : null;
    if (taskState) {
      const taskStatus = typeof taskState.status === 'string' ? taskState.status.trim().toLowerCase() : '';
      if (
        taskState.reversed === true ||
        taskState.revoked === true ||
        taskState.claimed === false ||
        (taskStatus && EXCLUDED_MILESTONE_LEDGER_STATUSES.has(taskStatus))
      ) {
        continue;
      }
    }

    const expectedTxId = `TASK_MILE:${m.id}:${userId}`;
    let revoked = false;
    let creditedAmount = 0;

    for (const entry of history) {
      if (!entry || typeof entry !== 'object') continue;
      if (String(entry.id || '').trim() !== expectedTxId) continue;
      if (String(entry.type || '').trim() !== 'task_milestone') continue;
      if (String(entry.taskId || '').trim() !== m.id) continue;

      const entryStatus = entry.status !== undefined && entry.status !== null
        ? String(entry.status).trim().toLowerCase()
        : '';

      if (
        entry.reversed === true ||
        entry.revoked === true ||
        entry.failed === true ||
        entry.refunded === true ||
        (entryStatus && EXCLUDED_MILESTONE_LEDGER_STATUSES.has(entryStatus))
      ) {
        if (entry.reversed === true || entry.revoked === true || entryStatus === 'reversed' || entryStatus === 'revoked') {
          revoked = true;
        }
        continue;
      }
      if (entry.claimed === false) continue;
      if (entryStatus && !ELIGIBLE_MILESTONE_LEDGER_STATUSES.has(entryStatus)) continue;

      const amt = roundUsd(entry.amount);
      if (amt > 0 && creditedAmount === 0) {
        // Cap at immutable canonical milestone reward and count each milestone at most once.
        creditedAmount = roundUsd(Math.min(amt, roundUsd(m.reward)));
      }
    }

    earnedByTask[m.id] = revoked ? 0 : creditedAmount;
  }

  const mergedWithdrawals = mergeUserWithdrawals(userState, globalWithdrawals);
  for (const w of mergedWithdrawals) {
    const status = typeof w.status === 'string' ? w.status.trim() : '';
    if (!LIFETIME_WITHDRAWAL_COUNTED_STATUSES.includes(status)) continue;

    if (Array.isArray(w.milestoneRewardAllocations) && w.milestoneRewardAllocations.length > 0) {
      for (const alloc of w.milestoneRewardAllocations) {
        if (!alloc || typeof alloc !== 'object') continue;
        const tid = String(alloc.taskId || '').trim();
        const amt = roundUsd(alloc.amount);
        if (Object.prototype.hasOwnProperty.call(consumedByTask, tid) && amt > 0) {
          consumedByTask[tid] = roundUsd(consumedByTask[tid] + amt);
        }
      }
    } else if (roundUsd(w.milestoneRewardUsed) > 0) {
      let rem = roundUsd(w.milestoneRewardUsed);
      for (const m of REFERRAL_MILESTONE_TASKS) {
        if (rem <= 0) break;
        const avail = roundUsd(Math.max(0, earnedByTask[m.id] - consumedByTask[m.id]));
        if (avail <= 0) continue;
        const take = roundUsd(Math.min(rem, avail));
        consumedByTask[m.id] = roundUsd(consumedByTask[m.id] + take);
        rem = roundUsd(Math.max(0, rem - take));
      }
    }
  }

  let earnedMilestoneTotal = 0;
  let consumedMilestoneTotal = 0;
  let remainingMilestoneTotal = 0;
  for (const m of REFERRAL_MILESTONE_TASKS) {
    const earned = roundUsd(earnedByTask[m.id]);
    const consumedClamped = roundUsd(Math.min(earned, consumedByTask[m.id]));
    const remaining = roundUsd(Math.max(0, earned - consumedClamped));
    consumedByTask[m.id] = consumedClamped;
    remainingByTask[m.id] = remaining;
    earnedMilestoneTotal = roundUsd(earnedMilestoneTotal + earned);
    consumedMilestoneTotal = roundUsd(consumedMilestoneTotal + consumedClamped);
    remainingMilestoneTotal = roundUsd(remainingMilestoneTotal + remaining);
  }

  const withdrawableBalance = calculateUserBalances(userState).withdrawableBalance;
  const withdrawableMilestoneBalance = roundUsd(Math.max(0, Math.min(remainingMilestoneTotal, withdrawableBalance)));

  return {
    earnedByTask,
    consumedByTask,
    remainingByTask,
    earnedMilestoneTotal,
    consumedMilestoneTotal,
    remainingMilestoneTotal,
    withdrawableMilestoneBalance
  };
}

/**
 * Allocates a requested withdrawal amount strictly from remaining confirmed
 * referral milestone rewards in canonical task order (`task_ref_50`, `task_ref_100`, `task_ref_200`).
 */
export function allocateMilestoneWithdrawal(accounting, amount) {
  const reqAmount = roundUsd(amount);
  const availTotal = roundUsd(Math.max(0, Number(accounting?.withdrawableMilestoneBalance) || 0));
  if (!(reqAmount > 0) || reqAmount > availTotal) {
    return { ok: false, milestoneRewardUsed: 0, allocations: [] };
  }
  const allocations = [];
  let rem = reqAmount;
  for (const m of REFERRAL_MILESTONE_TASKS) {
    if (rem <= 0) break;
    const taskAvail = roundUsd(Math.max(0, Number(accounting?.remainingByTask?.[m.id]) || 0));
    if (taskAvail <= 0) continue;
    const take = roundUsd(Math.min(rem, taskAvail));
    if (take > 0) {
      allocations.push({ taskId: m.id, amount: take });
      rem = roundUsd(Math.max(0, rem - take));
    }
  }
  if (rem > 0) {
    return { ok: false, milestoneRewardUsed: 0, allocations: [] };
  }
  return { ok: true, milestoneRewardUsed: reqAmount, allocations };
}

/**
 * Returns true ONLY if at least one verified, active, canonically-linked direct
 * Level-1 referral of `userState` has a successful credited deposit >= minAmount.
 * Never recurses into Level-2..Level-5 referrals and never trusts unverified,
 * suspended, spoofed, cross-parent, or self-referral entries.
 */
export function hasDirectReferralQualifyingDeposit(userState, lookupUserFn, minAmount = MIN_QUALIFYING_DEPOSIT_USDT) {
  const cleanParentId = cleanReferralUserId(userState?.userId);
  if (!isValidNumericUserId(cleanParentId) || typeof lookupUserFn !== 'function') return false;
  const entries = Array.isArray(userState?.referralData?.referrals) ? userState.referralData.referrals : [];
  if (entries.length === 0) return false;

  const seen = new Set([cleanParentId]);
  for (const rawEntry of entries) {
    if (!rawEntry) continue;
    const rawChildId = typeof rawEntry === 'object'
      ? cleanReferralUserId(rawEntry.userId)
      : cleanReferralUserId(rawEntry);
    if (!isValidNumericUserId(rawChildId) || seen.has(rawChildId)) continue;
    seen.add(rawChildId);

    const bestEntry = selectBestReferralEntry(entries, rawChildId);
    const entryMeta = bestEntry && typeof bestEntry === 'object' ? bestEntry : null;
    if (entryMeta) {
      const entryStatus = typeof entryMeta.status === 'string' ? entryMeta.status.trim() : '';
      if (entryStatus && STRICT_EXCLUDED_REFERRAL_STATUS_RE.test(entryStatus)) continue;
      if (entryMeta.commissionHold === true || entryMeta.blockedByRisk === true || entryMeta.suspended === true) continue;
    }

    const childUser = lookupUserFn(rawChildId);
    if (!childUser || typeof childUser !== 'object') continue;
    if (isReferralAdminOrRiskHeld(childUser, entryMeta)) continue;
    const childStatus = typeof childUser?.referralData?.status === 'string' ? childUser.referralData.status.trim() : '';
    if (childStatus && STRICT_EXCLUDED_REFERRAL_STATUS_RE.test(childStatus)) continue;
    if (!hasAuthoritativeMandatoryMemberships(childUser)) continue;
    if (!isReferralVerified(cleanParentId, childUser, entryMeta)) continue;
    if (hasQualifyingDeposit(childUser, minAmount)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates whether a user is allowed to submit a withdrawal:
 * - Free withdrawals are completely disabled (`FREE_LIFETIME_WITHDRAWAL_LIMIT = 0`).
 * - Unlocked (unlimited withdrawals) ONLY when the user personally completed
 *   at least 1 successful credited deposit >= $3.00 USDT (`Locked (120h)` or `Completed`).
 * - Referral deposits (L1..L5) NEVER unlock withdrawal eligibility.
 * - Referral milestone rewards (`task_ref_50`: $1.00, `task_ref_100`: $2.00, `task_ref_200`: $4.00)
 *   are NOT withdrawable until the user personally completes a qualifying deposit.
 */
export function getWithdrawalEligibility(userState, globalWithdrawals = null, minDeposit = MIN_QUALIFYING_DEPOSIT_USDT, options = {}) {
  const hasCampaignRule = Boolean(options && Object.prototype.hasOwnProperty.call(options, 'newYearCampaign'));
  const hasLegacyDeposit3 = hasQualifyingDeposit(userState, MIN_QUALIFYING_DEPOSIT_USDT);
  const qualified = hasCampaignRule
    ? hasQualifyingCampaignDeposit(userState, options.newYearCampaign, { minAmount: NY_WITHDRAWAL_MIN_DEPOSIT_USDT })
    : hasQualifyingDeposit(userState, minDeposit);
  const requiredDepositAmount = hasCampaignRule ? NY_WITHDRAWAL_MIN_DEPOSIT_USDT : minDeposit;
  const usedLifetimeWithdrawals = countActiveLifetimeWithdrawals(userState, globalWithdrawals);
  const usedFreeWithdrawals = countActiveFreeWithdrawals(userState, globalWithdrawals);
  const milestoneAccounting = getMilestoneRewardWithdrawalAccounting(userState, globalWithdrawals);
  const directRefQualified = typeof options?.hasQualifiedDirectReferralDeposit === 'boolean'
    ? options.hasQualifiedDirectReferralDeposit
    : (typeof options?.lookupUser === 'function'
        ? hasDirectReferralQualifyingDeposit(userState, options.lookupUser, minDeposit)
        : false);
  const milestoneFields = {
    milestoneRewardEarned: milestoneAccounting.earnedMilestoneTotal,
    milestoneRewardUsedTotal: milestoneAccounting.consumedMilestoneTotal,
    milestoneRewardRemaining: milestoneAccounting.remainingMilestoneTotal,
    milestoneRewardWithdrawable: qualified ? milestoneAccounting.withdrawableMilestoneBalance : 0,
    milestoneRewardBreakdown: milestoneAccounting.remainingByTask
  };

  if (qualified) {
    return {
      hasQualifiedDeposit: true,
      hasLegacyDeposit3,
      hasQualifiedCampaignDeposit: hasCampaignRule ? true : false,
      requiredDepositAmount,
      hasQualifiedDirectReferralDeposit: directRefQualified,
      withdrawalUnlocked: true,
      withdrawalUnlockSource: hasCampaignRule ? 'ny2027_campaign_deposit' : 'personal_deposit',
      withdrawalLimit: null,
      usedLifetimeWithdrawals,
      usedFreeWithdrawals,
      remainingFreeWithdrawals: 0,
      canWithdraw: true,
      reason: hasCampaignRule ? 'NY2027_CAMPAIGN_DEPOSITED_USER' : 'UNLIMITED_DEPOSITED_USER',
      message: null,
      ctaLabel: null,
      suggestedDepositAmount: null,
      ...milestoneFields
    };
  }

  return {
    hasQualifiedDeposit: false,
    hasLegacyDeposit3,
    hasQualifiedCampaignDeposit: false,
    requiredDepositAmount,
    hasQualifiedDirectReferralDeposit: directRefQualified,
    withdrawalUnlocked: false,
    withdrawalUnlockSource: null,
    withdrawalLimit: 0,
    usedLifetimeWithdrawals,
    usedFreeWithdrawals,
    remainingFreeWithdrawals: 0,
    canWithdraw: false,
    reason: hasCampaignRule ? 'CAMPAIGN_DEPOSIT_REQUIRED' : 'PERSONAL_DEPOSIT_REQUIRED',
    message: hasCampaignRule ? NY_WITHDRAWAL_LOCK_MESSAGE : null,
    ctaLabel: hasCampaignRule ? NY_WITHDRAWAL_LOCK_CTA : null,
    suggestedDepositAmount: hasCampaignRule ? NY_WITHDRAWAL_MIN_DEPOSIT_USDT : minDeposit,
    ...milestoneFields
  };
}

/**
 * Returns true if the commission source represents free-package or free-daily-mining
 * earnings (including legacy unprefixed mixed `MINING-...` transactions).
 */
export function isFreeCommissionSource(sourceTxId, sourceType = '') {
  const normType = String(sourceType || '').trim().toLowerCase();
  if (normType && FREE_COMMISSION_SOURCE_TYPES.has(normType)) {
    return true;
  }
  const tx = String(sourceTxId || '').trim();
  if (/^(FREE|GIFT|TASK)[-_]/i.test(tx)) {
    return true;
  }
  // Legacy mixed mining claim IDs (`MINING-<uid>-<ts>`) included free daily rewards.
  // Only explicit `MINING-DEP-...` with `sourceType: 'deposit_mining'` is permitted.
  if (/^MINING-/i.test(tx) && !(/^MINING-DEP-/i.test(tx) && normType === 'deposit_mining')) {
    return true;
  }
  return false;
}

export function cleanReferralUserId(userId) {
  return String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
}

export function isValidNumericUserId(userId) {
  return /^\d+$/.test(cleanReferralUserId(userId));
}

export function normalizeReferralRates(rawRates = {}) {
  const rates = rawRates && typeof rawRates === 'object' ? rawRates : {};
  const out = {};
  for (let lvl = 1; lvl <= MAX_REFERRAL_LEVELS; lvl++) {
    const key = `level${lvl}`;
    const num = Number(rates[key]);
    out[key] = Number.isFinite(num) && num >= 0 && num <= 100
      ? Math.round(num * 100) / 100
      : DEFAULT_REFERRAL_RATES[key];
  }
  return out;
}

export function sanitizePublicDisplayName(user = {}) {
  const first = typeof user.firstName === 'string' ? user.firstName.trim() : '';
  const username = typeof user.username === 'string' ? user.username.trim().replace(/^@/, '') : '';
  if (first) return first.slice(0, 64);
  if (username) return username.slice(0, 64);
  return 'Zenivora User';
}

export function sanitizePublicUsername(user = {}) {
  const username = typeof user.username === 'string' ? user.username.trim().replace(/^@/, '') : '';
  if (!username) return null;
  // Never leak numeric user IDs disguised as usernames
  if (/^\d+$/.test(username)) return null;
  return username.slice(0, 48);
}

export function sanitizePublicPhotoUrl(user = {}) {
  const raw = typeof user.photoUrl === 'string'
    ? user.photoUrl.trim()
    : (typeof user.photo_url === 'string' ? user.photo_url.trim() : '');
  if (!raw || raw.length > 512) return null;
  if (!/^https:\/\/[a-zA-Z0-9.-]+(?:\/[^\s"'<>]*)?$/.test(raw)) return null;
  return raw;
}

/**
 * Checks whether adding `referrerId -> referredId` would create a circular chain
 * of any depth (direct or multi-hop ancestor cycle).
 */
export function hasCircularReferralAncestor(referrerId, referredId, lookupUserFn, maxDepth = 25) {
  const cleanReferrer = cleanReferralUserId(referrerId);
  const cleanReferred = cleanReferralUserId(referredId);
  if (!cleanReferrer || !cleanReferred) return false;
  if (cleanReferrer === cleanReferred) return true;
  if (typeof lookupUserFn !== 'function') return false;

  const visited = new Set([cleanReferrer]);
  let cursor = cleanReferrer;
  for (let step = 0; step < maxDepth; step++) {
    const node = lookupUserFn(cursor);
    const parentId = cleanReferralUserId(node?.referralData?.referredBy);
    if (!parentId || !isValidNumericUserId(parentId)) break;
    if (parentId === cleanReferred) return true;
    if (visited.has(parentId)) break;
    visited.add(parentId);
    cursor = parentId;
  }
  return false;
}

export function extractTelegramChatTargetFromUrl(url) {
  const raw = String(url || '').trim();
  const match = raw.match(/(?:https?:\/\/)?(?:www\.)?t\.me\/([A-Za-z0-9_]+)\/?$/i);
  if (match && match[1]) {
    const handle = match[1];
    if (['joinchat', 's', 'share'].includes(handle.toLowerCase())) return '';
    return `@${handle}`;
  }
  return '';
}

function isValidTelegramChatTarget(target) {
  const raw = String(target || '').trim();
  if (!raw) return false;
  if (/^-?\d+$/.test(raw)) return true;
  if (/^@[A-Za-z][A-Za-z0-9_]{3,63}$/.test(raw)) return true;
  return false;
}

/**
 * Resolves the two mandatory official Telegram referral verification destinations
 * (Channel + Group) from existing configured tasks without inventing IDs.
 */
export function resolveMandatoryReferralDestinations(tasksConfig = []) {
  const list = Array.isArray(tasksConfig) ? tasksConfig : [];
  const enabledTasks = list.filter(t => t && typeof t === 'object' && t.enabled !== false);

  const channelTask =
    enabledTasks.find(t => t.id === 'task_channel') ||
    enabledTasks.find(t => t.verificationType === 'telegram_channel') ||
    null;

  const groupTask =
    enabledTasks.find(t => t.id === 'task_group') ||
    enabledTasks.find(t => t.verificationType === 'telegram_group') ||
    null;

  const formatDest = (task, kind) => {
    if (!task) return null;
    const rawTarget = String(task.chatTarget || extractTelegramChatTargetFromUrl(task.url) || '').trim();
    const target = rawTarget && !rawTarget.startsWith('@') && !/^-?\d+$/.test(rawTarget)
      ? `@${rawTarget.replace(/^@+/, '')}`
      : rawTarget;
    if (!isValidTelegramChatTarget(target)) return null;
    const url = String(task.url || '').trim() || (target.startsWith('@') ? `https://t.me/${target.slice(1)}` : '');
    return {
      kind,
      configured: true,
      taskId: String(task.id || (kind === 'channel' ? 'task_channel' : 'task_group')),
      title: String(task.title || (kind === 'channel' ? 'Official Telegram Channel' : 'Official Telegram Group')),
      url,
      chatTarget: target
    };
  };

  const channel = formatDest(channelTask, 'channel');
  const group = formatDest(groupTask, 'group');
  const missing = [];
  if (!channel) missing.push('channel');
  if (!group) missing.push('group');

  if (missing.length > 0) {
    const labelList = missing.map(m => (m === 'channel' ? 'Telegram Channel' : 'Telegram Group')).join(' and ');
    return {
      ok: false,
      error: 'MISSING_MANDATORY_DESTINATION',
      missing,
      channel,
      group,
      message: `Mandatory referral destination configuration is missing or disabled: ${labelList}.`
    };
  }

  return {
    ok: true,
    error: null,
    missing: [],
    channel,
    group,
    message: 'Mandatory Telegram destinations configured.'
  };
}

/**
 * Evaluates a raw Telegram Bot API getChatMember JSON payload strictly.
 * Valid joined statuses: creator, administrator, member, or restricted with is_member === true.
 * left, kicked, or restricted with is_member !== true are treated as NOT_JOINED.
 */
export function evaluateTelegramChatMemberResponse(apiJson, httpOk = true, httpStatus = 200) {
  const redact = (txt) => String(txt || 'Unknown Telegram API error').replace(/bot\d+:[a-zA-Z0-9_-]+/gi, 'bot[REDACTED]');
  const statusNum = Number(httpStatus) || 0;

  // Retryable HTTP-level failures (429 rate limit / 5xx server errors) must NEVER classify as NOT_JOINED.
  if (statusNum === 429 || statusNum >= 500) {
    const isRateLimit = statusNum === 429;
    return {
      ok: false,
      joined: false,
      retryable: true,
      statusCode: isRateLimit ? 429 : 502,
      status: isRateLimit ? 'RATE_LIMITED' : 'TELEGRAM_ERROR',
      error: isRateLimit ? 'RATE_LIMITED' : 'TELEGRAM_ERROR',
      message: isRateLimit
        ? 'Telegram API rate limit reached. Please try again shortly.'
        : 'Telegram membership verification is temporarily unavailable.',
      details: redact(apiJson?.description || `HTTP ${statusNum}`)
    };
  }

  if (apiJson && typeof apiJson === 'object' && apiJson.ok === true && apiJson.result && typeof apiJson.result === 'object') {
    const returnedTgUserId = apiJson.result.user && apiJson.result.user.id !== undefined && apiJson.result.user.id !== null
      ? cleanReferralUserId(apiJson.result.user.id)
      : null;
    const safeTgUserId = isValidNumericUserId(returnedTgUserId) ? returnedTgUserId : null;

    if (apiJson.result.user && apiJson.result.user.is_bot === true) {
      return {
        ok: false,
        joined: false,
        isBot: true,
        ...(safeTgUserId ? { telegramUserId: safeTgUserId } : {}),
        status: 'BOT_ACCOUNT_REJECTED',
        error: 'BOT_ACCOUNT_REJECTED',
        message: 'Telegram bot accounts cannot participate in referrals or verification.'
      };
    }

    const rawStatus = typeof apiJson.result.status === 'string'
      ? apiJson.result.status.trim().toLowerCase()
      : '';
    const joined =
      rawStatus === 'creator' ||
      rawStatus === 'administrator' ||
      rawStatus === 'member' ||
      (rawStatus === 'restricted' && apiJson.result.is_member === true);

    if (joined) {
      return {
        ok: true,
        joined: true,
        isBot: false,
        ...(safeTgUserId ? { telegramUserId: safeTgUserId } : {}),
        status: 'SUCCESS',
        telegramStatus: rawStatus,
        ...(typeof apiJson.result.is_member === 'boolean' ? { is_member: apiJson.result.is_member } : {})
      };
    }

    // ONLY explicit authoritative membership-loss statuses produce NOT_JOINED.
    const authoritativeLeft =
      rawStatus === 'left' ||
      rawStatus === 'kicked' ||
      (rawStatus === 'restricted' && apiJson.result.is_member === false);

    if (authoritativeLeft) {
      return {
        ok: true,
        joined: false,
        isBot: false,
        ...(safeTgUserId ? { telegramUserId: safeTgUserId } : {}),
        status: 'NOT_JOINED',
        telegramStatus: rawStatus === 'restricted' ? 'restricted_left' : rawStatus,
        ...(typeof apiJson.result.is_member === 'boolean' ? { is_member: apiJson.result.is_member } : {}),
        error: 'NOT_JOINED'
      };
    }

    // Empty, unknown, malformed, or ambiguous status values are retryable API errors — never NOT_JOINED.
    return {
      ok: false,
      joined: false,
      retryable: true,
      ...(safeTgUserId ? { telegramUserId: safeTgUserId } : {}),
      status: 'TELEGRAM_ERROR',
      error: 'UNKNOWN_MEMBERSHIP_STATUS',
      message: 'Telegram returned an unrecognized membership status. Please try again.',
      details: rawStatus ? `Unexpected member status: ${redact(rawStatus)}` : 'Missing member status'
    };
  }

  if (apiJson && typeof apiJson === 'object' && apiJson.ok === false) {
    const errCode = Number(apiJson.error_code) || 0;
    const safeDesc = redact(apiJson.description || 'Unknown Telegram API error');
    const lower = safeDesc.toLowerCase();

    if (errCode === 429 || errCode >= 500) {
      const isRateLimit = errCode === 429;
      return {
        ok: false,
        joined: false,
        retryable: true,
        statusCode: isRateLimit ? 429 : 502,
        status: isRateLimit ? 'RATE_LIMITED' : 'TELEGRAM_ERROR',
        error: isRateLimit ? 'RATE_LIMITED' : 'TELEGRAM_ERROR',
        message: isRateLimit
          ? 'Telegram API rate limit reached. Please try again shortly.'
          : 'Telegram membership verification is temporarily unavailable.',
        details: safeDesc
      };
    }

    if (
      lower.includes('chat not found') ||
      lower.includes('member list is inaccessible') ||
      lower.includes('need administrator rights') ||
      lower.includes('administrator') ||
      lower.includes('bot was kicked') ||
      lower.includes('not enough rights') ||
      lower.includes('forbidden')
    ) {
      return {
        ok: false,
        joined: false,
        status: 'BOT_PERMISSION_ERROR',
        error: 'BOT_PERMISSION_ERROR',
        message: 'Bot lacks permission to verify membership in the Telegram destination. Add the bot as Administrator.',
        details: safeDesc
      };
    }

    const authoritativeNotMemberDesc =
      lower.includes('user not found') ||
      lower.includes('user_not_participant') ||
      lower.includes('not a member') ||
      lower.includes('user is not a participant') ||
      lower.includes('participant not found') ||
      lower.includes('participant_id_invalid');

    if (authoritativeNotMemberDesc) {
      return {
        ok: true,
        joined: false,
        status: 'NOT_JOINED',
        telegramStatus: 'not_found',
        error: 'NOT_JOINED'
      };
    }

    return {
      ok: false,
      joined: false,
      retryable: true,
      status: 'TELEGRAM_ERROR',
      error: 'TELEGRAM_ERROR',
      message: 'Telegram membership verification failed.',
      details: safeDesc
    };
  }

  return {
    ok: false,
    joined: false,
    retryable: true,
    status: 'TELEGRAM_ERROR',
    error: 'TELEGRAM_ERROR',
    message: 'Telegram verification failed: Invalid response from Telegram.',
    details: httpOk ? 'Invalid JSON payload' : `HTTP ${httpStatus}`
  };
}

const LIVE_TELEGRAM_JOIN_STATUS_RE = /^(creator|administrator|member|restricted)$/i;

export function hasConfirmedTelegramJoin(record) {
  if (!record || typeof record !== 'object') return false;
  if (record.joined !== true || record.status === 'not_joined') return false;
  if (record.is_member === false || record.isMember === false) return false;
  const tgStatus = typeof record.telegramStatus === 'string' ? record.telegramStatus.trim() : '';
  if (!tgStatus || tgStatus.toLowerCase() === 'admin_approved') return false;
  if (tgStatus.toLowerCase() === 'restricted' && record.is_member !== true && record.isMember !== true) return false;
  return LIVE_TELEGRAM_JOIN_STATUS_RE.test(tgStatus);
}

/**
 * Returns true ONLY when the child user record carries authoritative Telegram
 * Bot API membership proof for BOTH @ZenivoraUpdate (channel) and
 * @ZenivoraCommunity (group). Never trusts verified:true alone, missing
 * mandatoryTasks, missing telegramStatus, or synthetic admin_approved tags.
 */
export function hasAuthoritativeMandatoryMemberships(childUser) {
  if (!childUser || typeof childUser !== 'object') return false;
  const mt = childUser?.referralData?.mandatoryTasks;
  if (!mt || typeof mt !== 'object') return false;
  return hasConfirmedTelegramJoin(mt.channel) && hasConfirmedTelegramJoin(mt.group);
}

/**
 * Classifies whether a historically-marked verified referral lacks
 * authoritative proof of both mandatory Telegram memberships.
 */
export function classifyLegacyReferralEvidence(childUser, entryMeta = null) {
  const metaMarkedVerified = Boolean(
    entryMeta && typeof entryMeta === 'object' && (
      entryMeta.verified === true ||
      Number(entryMeta.verifiedAt) > 0 ||
      entryMeta.packAwarded === true
    )
  );
  if (!childUser || typeof childUser !== 'object') {
    return {
      historicallyMarkedVerified: metaMarkedVerified,
      authoritative: false,
      legacyUnconfirmed: metaMarkedVerified,
      reason: metaMarkedVerified ? 'missing_child_record' : 'not_verified'
    };
  }
  const rd = childUser.referralData && typeof childUser.referralData === 'object' ? childUser.referralData : {};
  const historicallyMarkedVerified = Boolean(
    rd.verified === true ||
    Number(rd.verifiedAt) > 0 ||
    metaMarkedVerified
  );
  const mt = rd.mandatoryTasks && typeof rd.mandatoryTasks === 'object' ? rd.mandatoryTasks : null;
  const ch = mt && mt.channel && typeof mt.channel === 'object' ? mt.channel : null;
  const gr = mt && mt.group && typeof mt.group === 'object' ? mt.group : null;
  const hasAdminApprovedTag = Boolean(
    (ch && typeof ch.telegramStatus === 'string' && ch.telegramStatus.trim().toLowerCase() === 'admin_approved') ||
    (gr && typeof gr.telegramStatus === 'string' && gr.telegramStatus.trim().toLowerCase() === 'admin_approved')
  );
  const chConfirmed = hasConfirmedTelegramJoin(ch);
  const grConfirmed = hasConfirmedTelegramJoin(gr);
  const authoritative = chConfirmed && grConfirmed && !hasAdminApprovedTag;

  if (authoritative) {
    return {
      historicallyMarkedVerified,
      authoritative: true,
      legacyUnconfirmed: false,
      reason: 'confirmed'
    };
  }
  if (!historicallyMarkedVerified) {
    return {
      historicallyMarkedVerified: false,
      authoritative: false,
      legacyUnconfirmed: false,
      reason: 'not_verified'
    };
  }
  if (hasAdminApprovedTag) {
    return {
      historicallyMarkedVerified: true,
      authoritative: false,
      legacyUnconfirmed: true,
      reason: 'admin_approved_tag'
    };
  }
  if (!mt || !ch || !gr) {
    return {
      historicallyMarkedVerified: true,
      authoritative: false,
      legacyUnconfirmed: true,
      reason: 'missing_mandatory_tasks'
    };
  }
  const chTg = typeof ch.telegramStatus === 'string' ? ch.telegramStatus.trim() : '';
  const grTg = typeof gr.telegramStatus === 'string' ? gr.telegramStatus.trim() : '';
  if (!chTg || !grTg) {
    return {
      historicallyMarkedVerified: true,
      authoritative: false,
      legacyUnconfirmed: true,
      reason: 'missing_telegram_status'
    };
  }
  return {
    historicallyMarkedVerified: true,
    authoritative: false,
    legacyUnconfirmed: true,
    reason: 'membership_not_confirmed'
  };
}

/**
 * Determines whether a referral edge (parentId -> childNode/entry) represents
 * a genuine authoritatively verified referral (active non-suspended account,
 * canonical attribution, NOT pending/unverified/fake/duplicate/self, and
 * authoritative confirmed Telegram membership for BOTH @ZenivoraUpdate and
 * @ZenivoraCommunity). Never trusts verified:true or parent-entry metadata alone.
 */
export function isReferralVerified(parentId, childUser, entryMeta = null) {
  const cleanParent = cleanReferralUserId(parentId);
  const cleanChild = cleanReferralUserId(childUser?.userId || entryMeta?.userId);
  if (!isValidNumericUserId(cleanParent) || !isValidNumericUserId(cleanChild)) return false;
  if (cleanParent === cleanChild) return false;

  if (!childUser || typeof childUser !== 'object') return false;
  if (childUser.status === 'suspended') return false;
  if (entryMeta && typeof entryMeta === 'object') {
    if (entryMeta.verified === false || entryMeta.rejected === true || entryMeta.fake === true) {
      return false;
    }
    if (typeof entryMeta.status === 'string' && /^(unverified|pending|rejected|rejected_risk|flagged_high_risk|on_hold|suspicious|fake|suspended|reverification_required|legacy_unconfirmed)$/i.test(entryMeta.status.trim())) {
      return false;
    }
  }

  const rd = childUser.referralData && typeof childUser.referralData === 'object' ? childUser.referralData : {};
  if (rd.verified === false || rd.fake === true) return false;
  if (rd.blockedByRisk === true && rd.riskOverriddenByAdmin !== true) return false;
  if (typeof rd.status === 'string' && /^(unverified|pending|rejected|rejected_risk|flagged_high_risk|on_hold|suspicious|fake|suspended|reverification_required|legacy_unconfirmed)$/i.test(rd.status.trim())) {
    return false;
  }
  const sec = childUser.security && typeof childUser.security === 'object' ? childUser.security : {};
  if (sec.blockedByRisk === true && rd.riskOverriddenByAdmin !== true) return false;
  const childParent = cleanReferralUserId(rd.referredBy);
  if (!childParent || childParent !== cleanParent) return false;

  // Authoritative proof of BOTH mandatory Telegram memberships is mandatory.
  if (!hasAuthoritativeMandatoryMemberships(childUser)) {
    return false;
  }

  return Boolean(
    rd.verified === true ||
    Number(rd.verifiedAt) > 0
  );
}

/**
 * Checks live 5-level commission eligibility.
 * Preserves historical verified referral records if a member leaves later or
 * lacks legacy Telegram membership evidence, while blocking future commissions
 * until both mandatory memberships are authoritatively confirmed.
 */
export function isReferralCommissionEligible(parentId, childUser, entryMeta = null) {
  if (!childUser || typeof childUser !== 'object') return false;
  if (!hasAuthoritativeMandatoryMemberships(childUser)) return false;
  if (!isReferralVerified(parentId, childUser, entryMeta)) return false;

  const rd = childUser.referralData && typeof childUser.referralData === 'object' ? childUser.referralData : {};
  if (rd.commissionEligible === false) return false;
  if (Number(rd.membershipRevokedAt) > 0) return false;
  if (typeof rd.status === 'string' && rd.status.trim().toLowerCase() === 'reverification_required') {
    return false;
  }
  return true;
}

/**
 * Historical task records (task_channel/task_group verified or claimed) are NOT
 * proof of current Telegram membership. Kept as a safe no-op so existing callers
 * never synthesize joined:true or verified:true or overwrite explicit NOT_JOINED
 * / revocation states.
 */
export function syncMandatoryTasksFromVerifiedTasks() {
  return false;
}

const HARD_REVOCABLE_FRAUD_SIGNALS = new Set([
  'bot_account_detected',
  'self_referral',
  'circular_referral',
  'identity_conflict'
]);

/**
 * Returns true if the user's referral is held/rejected/revoked by admin or risk
 * controls unrelated to ordinary Telegram membership loss.
 */
export function isReferralAdminOrRiskHeld(state, entryMeta = null) {
  if (!state || typeof state !== 'object') return false;
  if (state.status === 'suspended') return true;
  const rd = state.referralData && typeof state.referralData === 'object' ? state.referralData : {};
  const sec = state.security && typeof state.security === 'object' ? state.security : {};
  const rdStatus = typeof rd.status === 'string' ? rd.status.trim().toLowerCase() : '';
  if (
    rdStatus === 'rejected_risk' ||
    rdStatus === 'rejected' ||
    rdStatus === 'flagged_high_risk' ||
    rdStatus === 'on_hold'
  ) {
    return true;
  }
  if (rd.commissionRevokedByAdmin === true) return true;
  if (rd.commissionHold === true || sec.commissionHold === true) return true;
  if (rd.riskOverriddenByAdmin !== true && (rd.blockedByRisk === true || sec.blockedByRisk === true)) {
    return true;
  }
  if (entryMeta && typeof entryMeta === 'object') {
    const entryStatus = typeof entryMeta.status === 'string' ? entryMeta.status.trim().toLowerCase() : '';
    if (
      entryMeta.rejected === true ||
      entryMeta.fake === true ||
      entryMeta.commissionRevokedByAdmin === true ||
      entryMeta.commissionHold === true ||
      entryStatus === 'rejected_risk' ||
      entryStatus === 'rejected' ||
      entryStatus === 'flagged_high_risk' ||
      entryStatus === 'on_hold'
    ) {
      return true;
    }
    if (rd.riskOverriddenByAdmin !== true && entryMeta.blockedByRisk === true) {
      return true;
    }
  }
  return false;
}

/**
 * Temporary/medium/soft risk signals (rate limits, failed CAPTCHAs, reward frequency,
 * expired sessions) must NEVER downgrade an already verified referral.
 * Only hard authoritative fraud signals qualify for automatic risk revocation.
 */
export function canRiskDowngradeVerifiedReferral(risk) {
  if (!risk || !risk.blockedByRisk) return false;
  const signals = Array.isArray(risk.signals) ? risk.signals : [];
  return signals.some((s) => HARD_REVOCABLE_FRAUD_SIGNALS.has(String(s || '').trim()));
}

/**
 * Applies an authoritative live Telegram Channel + Group membership check result
 * to `state.referralData` in place.
 * - Never mutates state on retryable/ambiguous/failed API results.
 * - Downgrades previously verified referrals to `reverification_required` ONLY on
 *   authoritative `NOT_JOINED` for either destination.
 * - Restores `reverification_required` referrals to `verified` (and restores
 *   commission eligibility & clears stale `membershipRevokedAt`) when BOTH
 *   mandatory destinations are authoritatively confirmed joined and no
 *   admin/risk hold blocks eligibility.
 */
export function applyReferralMembershipCheckToState(state, membershipResult, now = Date.now()) {
  if (!state || typeof state !== 'object') return { changed: false, skipped: true };
  const ch = membershipResult?.channel;
  const gr = membershipResult?.group;
  if (!ch || !gr || ch.ok === false || gr.ok === false) {
    return { changed: false, skipped: true };
  }
  // Never mutate or punish records on ambiguous/unknown Telegram statuses
  const chJoined = ch.joined === true;
  const grJoined = gr.joined === true;
  const chTgRaw = typeof ch.telegramStatus === 'string' ? ch.telegramStatus.trim() : '';
  const grTgRaw = typeof gr.telegramStatus === 'string' ? gr.telegramStatus.trim() : '';
  if (
    (chJoined && (!chTgRaw || chTgRaw.toLowerCase() === 'admin_approved' || !LIVE_TELEGRAM_JOIN_STATUS_RE.test(chTgRaw))) ||
    (grJoined && (!grTgRaw || grTgRaw.toLowerCase() === 'admin_approved' || !LIVE_TELEGRAM_JOIN_STATUS_RE.test(grTgRaw)))
  ) {
    return { changed: false, skipped: true };
  }

  const chCheckedAt = Number(ch.checkedAt || membershipResult?.checkedAt) > 0
    ? Number(ch.checkedAt || membershipResult?.checkedAt)
    : now;
  const grCheckedAt = Number(gr.checkedAt || membershipResult?.checkedAt) > 0
    ? Number(gr.checkedAt || membershipResult?.checkedAt)
    : now;
  const effectiveNow = Math.max(chCheckedAt, grCheckedAt, now);

  if (!state.referralData || typeof state.referralData !== 'object') {
    state.referralData = { referredBy: null, referrals: [] };
  }
  if (!state.referralData.mandatoryTasks || typeof state.referralData.mandatoryTasks !== 'object') {
    state.referralData.mandatoryTasks = {};
  }

  const rd = state.referralData;
  const hasRef = isValidNumericUserId(rd.referredBy);
  const prevRefVerified = Boolean(hasRef && (rd.verified === true || Number(rd.verifiedAt) > 0));
  const hadAuthoritativeProof = hasAuthoritativeMandatoryMemberships(state);
  const adminOrRiskHeld = isReferralAdminOrRiskHeld(state);

  const prevCh = rd.mandatoryTasks.channel || {};
  const prevGr = rd.mandatoryTasks.group || {};
  const prevChTs = Number(prevCh.checkedAt || prevCh.lastCheckedAt) || 0;
  const prevGrTs = Number(prevGr.checkedAt || prevGr.lastCheckedAt) || 0;
  const chIsStale = prevChTs > 0 && chCheckedAt < prevChTs;
  const grIsStale = prevGrTs > 0 && grCheckedAt < prevGrTs;
  if (chIsStale && grIsStale) {
    return { changed: false, restored: false, revoked: false, eligibleForAutoVerify: false, skipped: true, reason: 'STALE_CHECK' };
  }

  const prevRdStatus = rd.status;
  const prevRdVerified = rd.verified;
  const prevRdCommEligible = rd.commissionEligible;
  const prevRevokedAt = rd.membershipRevokedAt || null;

  const effChJoined = chIsStale ? hasConfirmedTelegramJoin(prevCh) : chJoined;
  const effGrJoined = grIsStale ? hasConfirmedTelegramJoin(prevGr) : grJoined;
  const effChTgRaw = chIsStale ? (typeof prevCh.telegramStatus === 'string' ? prevCh.telegramStatus.trim() : '') : chTgRaw;
  const effGrTgRaw = grIsStale ? (typeof prevGr.telegramStatus === 'string' ? prevGr.telegramStatus.trim() : '') : grTgRaw;
  const effChIsMember = chIsStale
    ? prevCh.is_member
    : (ch.is_member !== undefined ? Boolean(ch.is_member) : (ch.isMember !== undefined ? Boolean(ch.isMember) : undefined));
  const effGrIsMember = grIsStale
    ? prevGr.is_member
    : (gr.is_member !== undefined ? Boolean(gr.is_member) : (gr.isMember !== undefined ? Boolean(gr.isMember) : undefined));

  let restored = false;
  let revoked = false;
  let eligibleForAutoVerify = false;

  // Recover previously verified referrals (including legacy unconfirmed records
  // missing mandatoryTasks/telegramStatus or tagged admin_approved) once BOTH
  // mandatory Telegram memberships are authoritatively confirmed active again.
  if (hasRef && effChJoined && effGrJoined && prevRefVerified && !adminOrRiskHeld) {
    const canRestore =
      rd.status === 'reverification_required' ||
      rd.status === 'legacy_unconfirmed' ||
      !hadAuthoritativeProof ||
      (rd.verified !== true && Number(rd.verifiedAt) > 0 && rd.status !== 'pending') ||
      (rd.commissionEligible === false && Number(rd.membershipRevokedAt) > 0);
    if (canRestore) {
      rd.verified = true;
      rd.status = 'verified';
      rd.commissionEligible = true;
      rd.membershipRevokedAt = null;
      if (!Number(rd.verifiedAt)) rd.verifiedAt = effectiveNow;
      restored = true;
    }
  } else if (hasRef && effChJoined && effGrJoined && !prevRefVerified && !adminOrRiskHeld) {
    eligibleForAutoVerify = true;
  }

  const effectiveRefVerified = Boolean(
    hasRef &&
    !adminOrRiskHeld &&
    rd.status !== 'reverification_required' &&
    rd.verified === true
  );
  const nextChStatus = effChJoined ? ((hasRef && !effectiveRefVerified) ? 'joined' : 'verified') : 'not_joined';
  const nextChVerified = effChJoined ? (hasRef ? effectiveRefVerified : true) : false;
  const nextChTgStatus = effChTgRaw || (effChJoined ? 'member' : 'left');
  const nextGrStatus = effGrJoined ? ((hasRef && !effectiveRefVerified) ? 'joined' : 'verified') : 'not_joined';
  const nextGrVerified = effGrJoined ? (hasRef ? effectiveRefVerified : true) : false;
  const nextGrTgStatus = effGrTgRaw || (effGrJoined ? 'member' : 'left');

  if (!chIsStale) {
    rd.mandatoryTasks.channel = {
      ...prevCh,
      status: nextChStatus,
      joined: effChJoined,
      verified: nextChVerified,
      telegramStatus: nextChTgStatus,
      source: 'telegram_bot_api',
      ...(effChIsMember !== undefined ? { is_member: effChIsMember } : {}),
      checkedAt: chCheckedAt
    };
  }
  if (!grIsStale) {
    rd.mandatoryTasks.group = {
      ...prevGr,
      status: nextGrStatus,
      joined: effGrJoined,
      verified: nextGrVerified,
      telegramStatus: nextGrTgStatus,
      source: 'telegram_bot_api',
      ...(effGrIsMember !== undefined ? { is_member: effGrIsMember } : {}),
      checkedAt: grCheckedAt
    };
  }

  if (hasRef && (!effChJoined || !effGrJoined)) {
    if (prevRefVerified) {
      if (!adminOrRiskHeld) {
        rd.status = 'reverification_required';
      }
      rd.commissionEligible = false;
      rd.membershipRevokedAt = rd.membershipRevokedAt || effectiveNow;
      revoked = true;
    } else if (rd.status !== 'rejected_risk' && rd.status !== 'flagged_high_risk' && rd.status !== 'on_hold') {
      rd.verified = false;
      rd.commissionEligible = false;
    }
  }

  const changed =
    (!chIsStale && (prevCh.status !== nextChStatus || prevCh.joined !== effChJoined || prevCh.verified !== nextChVerified || prevCh.telegramStatus !== nextChTgStatus || (effChIsMember !== undefined && prevCh.is_member !== effChIsMember))) ||
    (!grIsStale && (prevGr.status !== nextGrStatus || prevGr.joined !== effGrJoined || prevGr.verified !== nextGrVerified || prevGr.telegramStatus !== nextGrTgStatus || (effGrIsMember !== undefined && prevGr.is_member !== effGrIsMember))) ||
    prevRdStatus !== rd.status || prevRdVerified !== rd.verified || prevRdCommEligible !== rd.commissionEligible ||
    (prevRevokedAt || null) !== (rd.membershipRevokedAt || null);

  if (changed || !chIsStale || !grIsStale) {
    const maxTs = Math.max(Number(rd.membershipUpdatedAt) || 0, chIsStale ? prevChTs : chCheckedAt, grIsStale ? prevGrTs : grCheckedAt);
    if (maxTs > 0) rd.membershipUpdatedAt = maxTs;
  }

  return { changed, restored, revoked, eligibleForAutoVerify, skipped: false };
}

export function getReferralVerificationStatusPayload(state, tasksConfig = [], options = {}) {
  const rd = state?.referralData && typeof state.referralData === 'object' ? state.referralData : {};
  const hasReferrer = isValidNumericUserId(rd.referredBy);
  const destinations = resolveMandatoryReferralDestinations(tasksConfig);
  const botConfigured = Boolean(options.botConfigured);
  const mt = rd.mandatoryTasks && typeof rd.mandatoryTasks === 'object' ? rd.mandatoryTasks : {};
  const liveChecked = options.liveChecked === true;
  const liveCheckOk = options.liveCheckOk === true;
  const liveCheckError = typeof options.liveCheckError === 'string' && options.liveCheckError
    ? options.liveCheckError
    : null;

  const revRequired = Boolean(
    hasReferrer &&
    (rd.status === 'reverification_required' || rd.commissionEligible === false && Number(rd.membershipRevokedAt) > 0)
  );
  const isVerified = Boolean(
    hasReferrer &&
    !revRequired &&
    isReferralVerified(rd.referredBy, state)
  );
  const isPending = Boolean(hasReferrer && !isVerified && !revRequired);

  const normalizeTask = (kind, dest) => {
    const saved = mt[kind] && typeof mt[kind] === 'object' ? mt[kind] : {};
    const taskId = dest?.taskId || (kind === 'channel' ? 'task_channel' : 'task_group');
    const explicitNotJoined = Boolean(saved.joined === false || saved.status === 'not_joined');
    const confirmedJoin = !explicitNotJoined && hasConfirmedTelegramJoin(saved);
    const verified = !explicitNotJoined && (
      (isVerified && confirmedJoin) ||
      (confirmedJoin && saved.verified === true)
    );
    const joined = verified || confirmedJoin;
    const status = verified ? 'verified' : (joined ? 'joined' : 'not_joined');
    return {
      configured: Boolean(dest?.configured),
      taskId,
      title: dest?.title || (kind === 'channel' ? 'Join Official Telegram Channel' : 'Join Official Telegram Group'),
      url: dest?.url || null,
      chatTarget: dest?.chatTarget || null,
      status,
      statusLabel: verified ? 'Verified' : (joined ? 'Joined' : 'Not Joined'),
      joined,
      verified,
      telegramStatus: typeof saved.telegramStatus === 'string' ? saved.telegramStatus : null,
      checkedAt: Number(saved.checkedAt) || null
    };
  };

  const sec = state?.security && typeof state.security === 'object' ? state.security : {};
  const turnstileEnabled = Boolean(options.turnstileEnabled);
  const captchaVerified = Boolean(sec.captchaVerified === true);
  const blockedByRisk = Boolean(
    hasReferrer &&
    rd.riskOverriddenByAdmin !== true &&
    (rd.blockedByRisk === true || sec.blockedByRisk === true || rd.status === 'flagged_high_risk' || rd.status === 'rejected_risk')
  );
  const requiresAdditionalCaptcha = Boolean(
    hasReferrer &&
    !isVerified &&
    !blockedByRisk &&
    (sec.requiresAdditionalCaptcha === true || String(sec.riskLevel || '').toUpperCase() === 'MEDIUM')
  );
  const captchaRequired = Boolean(
    hasReferrer &&
    !isVerified &&
    !blockedByRisk &&
    ((turnstileEnabled && !captchaVerified) || requiresAdditionalCaptcha)
  );
  const legacyEvidence = hasReferrer ? classifyLegacyReferralEvidence(state) : null;
  const legacyUnconfirmed = Boolean(
    hasReferrer &&
    !isVerified &&
    !revRequired &&
    !blockedByRisk &&
    legacyEvidence &&
    legacyEvidence.legacyUnconfirmed
  );
  const effectiveStatus = !hasReferrer
    ? 'none'
    : (isVerified
        ? 'verified'
        : (blockedByRisk
            ? (rd.status === 'rejected_risk' ? 'rejected_risk' : 'flagged_high_risk')
            : (revRequired
                ? 'reverification_required'
                : (legacyUnconfirmed ? 'legacy_unconfirmed' : 'pending'))));
  const statusLabel = effectiveStatus === 'verified'
    ? 'Verified'
    : (effectiveStatus === 'rejected_risk'
        ? 'Rejected'
        : (effectiveStatus === 'flagged_high_risk' || effectiveStatus === 'on_hold'
            ? 'On Hold'
            : (effectiveStatus === 'reverification_required'
                ? 'Re-verify'
                : (effectiveStatus === 'legacy_unconfirmed'
                    ? 'Needs Verify'
                    : (effectiveStatus === 'none' ? 'None' : 'Pending')))));

  return {
    hasReferrer,
    pending: isPending,
    verified: isVerified,
    membershipConfirmed: isVerified,
    legacyUnconfirmed,
    legacyReason: legacyUnconfirmed ? legacyEvidence.reason : null,
    reverificationRequired: revRequired,
    commissionEligible: hasReferrer ? isReferralCommissionEligible(rd.referredBy, state) : false,
    status: effectiveStatus,
    statusLabel,
    referredAt: Number(rd.referredAt) || null,
    verifiedAt: Number(rd.verifiedAt) || null,
    membershipRevokedAt: Number(rd.membershipRevokedAt) || null,
    destinationsConfigured: destinations.ok,
    missingDestinations: destinations.missing,
    botConfigured,
    turnstileEnabled,
    captchaRequired,
    captchaVerified,
    requiresAdditionalCaptcha,
    blockedByRisk,
    riskLevel: String(sec.riskLevel || 'LOW').toUpperCase(),
    liveChecked,
    liveCheckOk,
    liveCheckError,
    channel: normalizeTask('channel', destinations.channel),
    group: normalizeTask('group', destinations.group)
  };
}

export function selectBestReferralEntry(entries, targetChildId) {
  const cleanTarget = cleanReferralUserId(targetChildId);
  if (!Array.isArray(entries) || !cleanTarget) return null;
  let best = null;
  let negativeFlag = null;
  const entryTs = (e) => Math.max(
    Number(e?.verifiedAt) || 0,
    Number(e?.reverificationRequiredAt) || 0,
    Number(e?.updatedAt) || 0,
    Number(e?.checkedAt) || 0,
    Number(e?.referredAt) || 0
  );
  const entryRank = (e) => {
    const s = String(e?.status || '').trim().toLowerCase();
    if (s === 'reverification_required' || s === 'on_hold' || s === 'review' || s === 'flagged_high_risk' || s === 'suspicious') return 2;
    if (e?.verified === true || s === 'verified') return 1;
    return 0;
  };
  for (const entry of entries) {
    const eid = typeof entry === 'string' || typeof entry === 'number'
      ? cleanReferralUserId(entry)
      : cleanReferralUserId(entry?.userId);
    if (eid !== cleanTarget) continue;
    if (!entry || typeof entry !== 'object') {
      if (!best) best = { userId: eid };
      continue;
    }
    const st = String(entry.status || '').trim().toLowerCase();
    if (entry.rejected === true || entry.fake === true || /^(rejected|rejected_risk|fake|suspended)$/.test(st)) {
      // Keep the latest explicit negative/revoked entry so duplicate stale verified entries cannot override it
      if (!negativeFlag || entryTs(entry) >= entryTs(negativeFlag)) {
        negativeFlag = entry;
      }
      continue;
    }
    if (!best) {
      best = entry;
      continue;
    }
    const bestTs = entryTs(best);
    const curTs = entryTs(entry);
    const bestRank = entryRank(best);
    const curRank = entryRank(entry);
    if (curTs > bestTs || (curTs === bestTs && curRank > bestRank)) {
      best = entry;
    }
  }
  return negativeFlag || best;
}

/**
 * Idempotently inserts or updates a parent mirror entry keyed by canonical numeric child userId.
 * Deduplicates any pre-existing duplicate mirror entries for that childId without deleting
 * unrelated children. Never fabricates membership proof (`verified: true`) on pending inserts.
 */
export function upsertReferralMirrorEntry(referrerState, entryData = {}, options = {}) {
  if (!referrerState || typeof referrerState !== 'object') {
    return { changed: false, created: false, deduplicated: false, entry: null };
  }
  const childId = cleanReferralUserId(entryData.userId);
  if (!isValidNumericUserId(childId) || childId === cleanReferralUserId(referrerState.userId)) {
    return { changed: false, created: false, deduplicated: false, entry: null };
  }
  if (!referrerState.referralData || typeof referrerState.referralData !== 'object') {
    referrerState.referralData = { referredBy: null, referrals: [] };
  }
  const rawEntries = Array.isArray(referrerState.referralData.referrals)
    ? referrerState.referralData.referrals
    : [];
  const matchingIndexes = [];
  for (let i = 0; i < rawEntries.length; i++) {
    const raw = rawEntries[i];
    if (!raw) continue;
    const eid = typeof raw === 'string' || typeof raw === 'number'
      ? cleanReferralUserId(raw)
      : cleanReferralUserId(raw.userId);
    if (eid === childId) matchingIndexes.push(i);
  }

  const preserveTerminal = options.preserveTerminal !== false;
  const bestExisting = matchingIndexes.length > 0 ? selectBestReferralEntry(rawEntries, childId) : null;
  const existingObj = bestExisting && typeof bestExisting === 'object' ? bestExisting : null;
  const existingStatus = String(existingObj?.status || '').trim().toLowerCase();
  const isExistingNegative = Boolean(
    existingObj && (
      existingObj.rejected === true ||
      existingObj.fake === true ||
      /^(rejected|rejected_risk|fake|suspended)$/.test(existingStatus)
    )
  );
  const isExistingVerified = Boolean(
    existingObj && (existingObj.verified === true || Number(existingObj.verifiedAt) > 0)
  );
  const incomingIsPending = options.pendingOnly === true || (
    entryData.verified === false && String(entryData.status || 'pending').trim().toLowerCase() === 'pending'
  );

  // Never downgrade an existing verified or rejected mirror entry on a pending registration retry.
  if (preserveTerminal && incomingIsPending && (isExistingVerified || isExistingNegative)) {
    if (matchingIndexes.length > 1) {
      const collapsed = rawEntries.filter((raw, idx) => !matchingIndexes.includes(idx) || idx === matchingIndexes[0]);
      collapsed[matchingIndexes[0]] = existingObj;
      referrerState.referralData.referrals = collapsed;
      return { changed: true, created: false, deduplicated: true, preserved: true, entry: existingObj };
    }
    return { changed: false, created: false, deduplicated: false, preserved: true, entry: existingObj };
  }

  const mergedEntry = {
    ...(existingObj || {}),
    userId: childId,
    username: entryData.username || existingObj?.username || null,
    firstName: entryData.firstName || existingObj?.firstName || null,
    referredAt: Number(existingObj?.referredAt) || Number(entryData.referredAt) || Number(options.now) || Date.now(),
    verified: incomingIsPending && !existingObj ? false : (entryData.verified !== undefined ? Boolean(entryData.verified) : Boolean(existingObj?.verified)),
    status: entryData.status || existingObj?.status || 'pending',
    verifiedAt: entryData.verifiedAt !== undefined ? entryData.verifiedAt : (existingObj?.verifiedAt ?? null),
    packAwarded: entryData.packAwarded !== undefined ? Boolean(entryData.packAwarded || existingObj?.packAwarded) : Boolean(existingObj?.packAwarded),
    ...(entryData.commissionEligible !== undefined ? { commissionEligible: Boolean(entryData.commissionEligible) } : {}),
    ...(entryData.membershipRevokedAt !== undefined ? { membershipRevokedAt: entryData.membershipRevokedAt || null } : {}),
    ...(entryData.updatedAt !== undefined ? { updatedAt: Number(entryData.updatedAt) || Date.now() } : {})
  };

  if (matchingIndexes.length === 0) {
    referrerState.referralData.referrals = [mergedEntry, ...rawEntries];
    return { changed: true, created: true, deduplicated: false, entry: mergedEntry };
  }

  const deduplicated = matchingIndexes.length > 1;
  const changed = deduplicated ||
    existingObj?.verified !== mergedEntry.verified ||
    String(existingObj?.status || '') !== String(mergedEntry.status || '') ||
    (existingObj?.commissionEligible ?? null) !== (mergedEntry.commissionEligible ?? null) ||
    (existingObj?.membershipRevokedAt || null) !== (mergedEntry.membershipRevokedAt || null) ||
    Boolean(existingObj?.packAwarded) !== Boolean(mergedEntry.packAwarded) ||
    (existingObj?.verifiedAt || null) !== (mergedEntry.verifiedAt || null) ||
    (existingObj?.username || null) !== (mergedEntry.username || null) ||
    (existingObj?.firstName || null) !== (mergedEntry.firstName || null);

  if (changed) {
    const keepIdx = matchingIndexes[0];
    const nextList = [];
    for (let i = 0; i < rawEntries.length; i++) {
      if (i === keepIdx) {
        nextList.push(mergedEntry);
      } else if (!matchingIndexes.includes(i)) {
        nextList.push(rawEntries[i]);
      }
    }
    referrerState.referralData.referrals = nextList;
  }
  return { changed, created: false, deduplicated, entry: mergedEntry };
}

/**
 * Updates ALL mirror entries for `childId` in `referrerState.referralData.referrals`
 * and deterministically collapses duplicates into one canonical entry.
 */
export function syncAllReferralMirrorEntries(referrerState, childId, statusPatch = {}) {
  const cleanChild = cleanReferralUserId(childId);
  if (!referrerState || typeof referrerState !== 'object' || !isValidNumericUserId(cleanChild)) {
    return { changed: false, found: false, deduplicated: false, entry: null };
  }
  const entries = Array.isArray(referrerState.referralData?.referrals) ? referrerState.referralData.referrals : [];
  const hasMatch = entries.some((e) => e && cleanReferralUserId(typeof e === 'object' ? e.userId : e) === cleanChild);
  if (!hasMatch) {
    return { changed: false, found: false, deduplicated: false, entry: null };
  }
  const best = selectBestReferralEntry(entries, cleanChild);
  const cur = best && typeof best === 'object' ? best : { userId: cleanChild };
  const incomingUpdatedAt = statusPatch.updatedAt !== undefined ? Number(statusPatch.updatedAt) : 0;
  const currentUpdatedAt = Number(cur.updatedAt) || 0;
  if (incomingUpdatedAt > 0 && currentUpdatedAt > 0 && incomingUpdatedAt < currentUpdatedAt) {
    return { changed: false, found: true, deduplicated: false, skippedStale: true, entry: cur };
  }
  const nextEntry = {
    ...cur,
    userId: cleanChild,
    verified: statusPatch.verified !== undefined ? Boolean(statusPatch.verified) : Boolean(cur.verified),
    status: String(statusPatch.status || cur.status || (statusPatch.verified ? 'verified' : 'reverification_required')),
    commissionEligible: statusPatch.commissionEligible !== undefined ? Boolean(statusPatch.commissionEligible) : (cur.commissionEligible !== false),
    membershipRevokedAt: statusPatch.membershipRevokedAt !== undefined ? (statusPatch.membershipRevokedAt || null) : (cur.membershipRevokedAt || null),
    ...(statusPatch.verifiedAt !== undefined ? { verifiedAt: statusPatch.verifiedAt } : {}),
    ...(statusPatch.rejected !== undefined ? { rejected: Boolean(statusPatch.rejected) } : {}),
    ...(statusPatch.updatedAt !== undefined ? { updatedAt: Number(statusPatch.updatedAt) } : {})
  };
  let matchCount = 0;
  let anyFieldDiff = false;
  const nextList = [];
  for (const raw of entries) {
    const eid = raw ? cleanReferralUserId(typeof raw === 'object' ? raw.userId : raw) : '';
    if (eid === cleanChild) {
      matchCount += 1;
      const obj = raw && typeof raw === 'object' ? raw : {};
      if (
        obj.verified !== nextEntry.verified ||
        String(obj.status || '') !== nextEntry.status ||
        (obj.commissionEligible !== false) !== nextEntry.commissionEligible ||
        (obj.membershipRevokedAt || null) !== (nextEntry.membershipRevokedAt || null) ||
        (statusPatch.rejected !== undefined && Boolean(obj.rejected) !== Boolean(nextEntry.rejected))
      ) {
        anyFieldDiff = true;
      }
      if (matchCount === 1) nextList.push(nextEntry);
    } else {
      nextList.push(raw);
    }
  }
  const deduplicated = matchCount > 1;
  const changed = anyFieldDiff || deduplicated;
  if (changed) {
    referrerState.referralData.referrals = nextList;
  }
  return { changed, found: true, deduplicated, entry: nextEntry };
}

/**
 * Builds an index of all users keyed by canonical numeric userId,
 * plus sanitized adjacency edges (parentId -> Map<childId, { childUser, entryMeta, joinedAt, verified }>).
 * Prevents cross-parent stealing, duplicate edges, and self-edges.
 */
export function buildReferralGraph(allUsers = []) {
  const usersById = new Map();
  const childrenByParent = new Map();

  const rawList = Array.isArray(allUsers) ? allUsers : [];
  for (const user of rawList) {
    if (!user || typeof user !== 'object') continue;
    const uid = cleanReferralUserId(user.userId);
    if (!isValidNumericUserId(uid)) continue;
    usersById.set(uid, user);
  }

  const ensureParentBucket = (pid) => {
    if (!childrenByParent.has(pid)) {
      childrenByParent.set(pid, new Map());
    }
    return childrenByParent.get(pid);
  };

  // Pass 1: Authoritative `child.referralData.referredBy` links
  for (const [uid, user] of usersById.entries()) {
    const parentId = cleanReferralUserId(user?.referralData?.referredBy);
    if (!isValidNumericUserId(parentId) || parentId === uid) continue;
    const parentUser = usersById.get(parentId);
    const parentEntries = Array.isArray(parentUser?.referralData?.referrals)
      ? parentUser.referralData.referrals
      : [];
    const matchingEntry = selectBestReferralEntry(parentEntries, uid);
    const entryObj = matchingEntry && typeof matchingEntry === 'object' ? matchingEntry : null;
    const referredAt = Number(user?.referralData?.referredAt) || Number(entryObj?.referredAt) || Number(user?.createdAt) || Number(entryObj?.verifiedAt) || 0;
    const verifiedAt = Number(entryObj?.verifiedAt) || Number(user?.referralData?.verifiedAt) || 0;
    const joinedAt = verifiedAt || referredAt || Number(user?.createdAt) || 0;
    const verified = isReferralVerified(parentId, user, entryObj);
    const evidence = classifyLegacyReferralEvidence(user, entryObj);
    ensureParentBucket(parentId).set(uid, {
      childId: uid,
      childUser: user,
      entryMeta: entryObj,
      referredAt,
      verifiedAt,
      joinedAt,
      verified,
      membershipConfirmed: verified,
      legacyUnconfirmed: !verified && evidence.legacyUnconfirmed,
      legacyReason: !verified && evidence.legacyUnconfirmed ? evidence.reason : null
    });
  }

  // Pass 2: Supplement from `parent.referralData.referrals` only when child is not claimed by another referrer
  for (const [parentId, parentUser] of usersById.entries()) {
    const entries = Array.isArray(parentUser?.referralData?.referrals)
      ? parentUser.referralData.referrals
      : [];
    if (entries.length === 0) continue;
    const bucket = ensureParentBucket(parentId);
    for (const rawEntry of entries) {
      if (!rawEntry) continue;
      const entryObj = typeof rawEntry === 'object' ? rawEntry : { userId: String(rawEntry) };
      const childId = cleanReferralUserId(entryObj.userId);
      if (!isValidNumericUserId(childId) || childId === parentId) continue;
      if (bucket.has(childId)) continue;

      const childUser = usersById.get(childId) || null;
      if (childUser) {
        const canonicalParent = cleanReferralUserId(childUser?.referralData?.referredBy);
        if (canonicalParent && canonicalParent !== parentId) {
          // Child canonically belongs to another referrer — never double-count
          continue;
        }
      }

      const referredAt = Number(childUser?.referralData?.referredAt) || Number(entryObj.referredAt) || Number(childUser?.createdAt) || Number(entryObj.verifiedAt) || 0;
      const verifiedAt = Number(entryObj.verifiedAt) || Number(childUser?.referralData?.verifiedAt) || 0;
      const joinedAt = verifiedAt || referredAt || Number(childUser?.createdAt) || 0;
      const verified = isReferralVerified(parentId, childUser, entryObj);
      const evidence = classifyLegacyReferralEvidence(childUser, entryObj);
      bucket.set(childId, {
        childId,
        childUser,
        entryMeta: entryObj,
        referredAt,
        verifiedAt,
        joinedAt,
        verified,
        membershipConfirmed: verified,
        legacyUnconfirmed: !verified && evidence.legacyUnconfirmed,
        legacyReason: !verified && evidence.legacyUnconfirmed ? evidence.reason : null
      });
    }
  }

  return { usersById, childrenByParent };
}

export function resolveReferralHistoryStatus(edge) {
  if (edge && edge.verified) {
    return { status: 'verified', statusLabel: 'Verified' };
  }
  const childRdStatus = String(edge?.childUser?.referralData?.status || '').trim().toLowerCase();
  const metaStatus = String(edge?.entryMeta?.status || '').trim().toLowerCase();
  if (childRdStatus === 'reverification_required' || metaStatus === 'reverification_required') {
    return { status: 'reverification_required', statusLabel: 'Re-verify' };
  }
  if (childRdStatus === 'rejected_risk' || childRdStatus === 'rejected' || metaStatus === 'rejected') {
    return { status: 'rejected_risk', statusLabel: 'Rejected' };
  }
  if (childRdStatus === 'flagged_high_risk' || childRdStatus === 'on_hold' || childRdStatus === 'suspicious' || metaStatus === 'on_hold') {
    return { status: childRdStatus || metaStatus || 'on_hold', statusLabel: 'On Hold' };
  }
  if (edge && edge.legacyUnconfirmed) {
    return { status: 'legacy_unconfirmed', statusLabel: 'Needs Verify' };
  }
  return { status: 'pending', statusLabel: 'Pending' };
}

/**
 * Traverses up to 5 levels from `currentUserId` using BFS so circular chains
 * never loop infinitely and ONLY fully verified referrals appear and count
 * at their shallowest valid referral level (L1..L5) for commission integrity.
 * Simultaneously builds `directHistory` containing ALL permanent direct L1
 * referrals (verified, pending, and re-verification required) so nothing disappears.
 */
export function buildReferralTreeForUser(currentUserId, graphOrUsers, maxLevels = MAX_REFERRAL_LEVELS) {
  const cleanRoot = cleanReferralUserId(currentUserId);
  const graph = graphOrUsers && graphOrUsers.usersById && graphOrUsers.childrenByParent
    ? graphOrUsers
    : buildReferralGraph(graphOrUsers);

  const levels = {};
  const allLevels = {};
  for (let lvl = 1; lvl <= maxLevels; lvl++) {
    levels[lvl] = [];
    allLevels[lvl] = [];
  }

  if (!isValidNumericUserId(cleanRoot)) {
    return {
      userId: cleanRoot,
      levels,
      allLevels,
      directHistory: [],
      totalReferrals: 0,
      totalVerifiedReferrals: 0,
      directReferrals: 0,
      verifiedDirectReferrals: 0,
      totalPendingDirectReferrals: 0,
      totalPendingReferrals: 0,
      totalDirectHistoryReferrals: 0,
      totalHistoryReferrals: 0,
      lifetimeTotalReferrals: 0
    };
  }

  // BFS across ALL valid non-circular edges through Levels 1..maxLevels.
  // Separating traversal from verification ensures an unverified intermediate
  // referral (e.g. L1 or L2) never hides descendants at L2..L5, while strictly
  // verified totals (`levels[lvl]`, `totalVerifiedReferrals`) remain verified-only.
  const visited = new Set([cleanRoot]);
  let frontier = [cleanRoot];

  for (let lvl = 1; lvl <= maxLevels; lvl++) {
    const nextFrontier = [];
    for (const parentId of frontier) {
      const bucket = graph.childrenByParent.get(parentId);
      if (!bucket) continue;
      for (const edge of bucket.values()) {
        if (!edge || !edge.childId || visited.has(edge.childId)) continue;
        visited.add(edge.childId);

        const displayName = sanitizePublicDisplayName({
          firstName: edge.childUser?.firstName || edge.entryMeta?.firstName,
          username: edge.childUser?.username || edge.entryMeta?.username
        });
        const username = sanitizePublicUsername({
          username: edge.childUser?.username || edge.entryMeta?.username
        });
        const photoUrl = sanitizePublicPhotoUrl({
          photoUrl: edge.childUser?.photoUrl || edge.childUser?.photo_url || edge.entryMeta?.photoUrl
        });
        const statusMeta = resolveReferralHistoryStatus(edge);
        const record = {
          _internalId: edge.childId,
          level: lvl,
          displayName,
          username,
          photoUrl,
          referredAt: edge.referredAt || edge.joinedAt || null,
          verifiedAt: edge.verifiedAt || null,
          joinedAt: edge.joinedAt || edge.referredAt || null,
          verified: Boolean(edge.verified),
          membershipConfirmed: Boolean(edge.verified),
          legacyUnconfirmed: Boolean(!edge.verified && edge.legacyUnconfirmed),
          status: statusMeta.status,
          statusLabel: statusMeta.statusLabel
        };

        allLevels[lvl].push(record);
        if (edge.verified) {
          levels[lvl].push({
            ...record,
            joinedAt: edge.joinedAt || null,
            verified: true,
            membershipConfirmed: true,
            legacyUnconfirmed: false,
            status: 'verified',
            statusLabel: 'Verified'
          });
        }

        // Continue traversing through unverified/missing intermediate records
        // unless the child account is explicitly suspended.
        if (!edge.childUser || edge.childUser.status !== 'suspended') {
          nextFrontier.push(edge.childId);
        }
      }
    }
    allLevels[lvl].sort((a, b) => (b.joinedAt || b.referredAt || 0) - (a.joinedAt || a.referredAt || 0) || a.displayName.localeCompare(b.displayName) || String(a._internalId || '').localeCompare(String(b._internalId || '')));
    levels[lvl].sort((a, b) => (b.joinedAt || 0) - (a.joinedAt || 0) || a.displayName.localeCompare(b.displayName) || String(a._internalId || '').localeCompare(String(b._internalId || '')));
    frontier = nextFrontier;
    if (frontier.length === 0) break;
  }

  // Compute per-level status breakdowns accurately from deduplicated allLevels records
  const summarizeLevelStatuses = (list) => {
    let verified = 0;
    let strictlyPending = 0;
    let needsVerify = 0;
    let reverify = 0;
    let onHold = 0;
    let rejected = 0;
    for (const m of list) {
      if (m.verified) {
        verified += 1;
        continue;
      }
      const st = String(m.status || '').toLowerCase();
      if (st === 'legacy_unconfirmed' || m.legacyUnconfirmed) {
        needsVerify += 1;
      } else if (st === 'reverification_required') {
        reverify += 1;
      } else if (st === 'rejected_risk' || st === 'rejected') {
        rejected += 1;
      } else if (st === 'flagged_high_risk' || st === 'on_hold' || st === 'suspicious') {
        onHold += 1;
      } else {
        strictlyPending += 1;
      }
    }
    const total = list.length;
    const nonVerified = Math.max(0, total - verified);
    return {
      total,
      verified,
      pending: nonVerified,
      strictlyPending,
      needsVerify,
      reverify,
      onHold,
      rejected,
      nonVerified
    };
  };

  // Permanent direct L1 referral history (ALL statuses, deduplicated by childId)
  const directHistory = allLevels[1];

  const levelCounts = {};
  let totalVerifiedReferrals = 0;
  let totalHistoryReferrals = 0;
  let totalStrictlyPendingReferrals = 0;
  let totalNeedsVerifyReferrals = 0;
  let totalReverifyReferrals = 0;
  let totalOnHoldReferrals = 0;
  let totalRejectedReferrals = 0;

  for (let lvl = 1; lvl <= maxLevels; lvl++) {
    const counts = summarizeLevelStatuses(allLevels[lvl]);
    levelCounts[lvl] = counts;
    totalVerifiedReferrals += levels[lvl].length;
    totalHistoryReferrals += allLevels[lvl].length;
    totalStrictlyPendingReferrals += counts.strictlyPending;
    totalNeedsVerifyReferrals += counts.needsVerify;
    totalReverifyReferrals += counts.reverify;
    totalOnHoldReferrals += counts.onHold;
    totalRejectedReferrals += counts.rejected;
  }

  const l1Counts = levelCounts[1] || {
    total: 0, verified: 0, pending: 0, strictlyPending: 0, needsVerify: 0, reverify: 0, onHold: 0, rejected: 0, nonVerified: 0
  };
  const verifiedDirectReferrals = levels[1].length;
  const totalDirectHistoryReferrals = directHistory.length;
  const totalPendingDirectReferrals = directHistory.filter(m => !m.verified).length;
  const totalPendingReferrals = Math.max(0, totalHistoryReferrals - totalVerifiedReferrals);
  const lifetimeTotalReferrals = totalHistoryReferrals;

  return {
    userId: cleanRoot,
    levels,
    allLevels,
    levelCounts,
    directHistory,
    totalReferrals: totalVerifiedReferrals,
    totalVerifiedReferrals,
    directReferrals: verifiedDirectReferrals,
    verifiedDirectReferrals,
    verifiedDirectReferralCount: verifiedDirectReferrals,
    pendingDirectReferralCount: totalPendingDirectReferrals,
    totalPendingDirectReferrals,
    totalPendingReferrals,
    totalStrictlyPendingDirectReferrals: l1Counts.strictlyPending,
    totalStrictlyPendingReferrals,
    totalNeedsVerifyDirectReferrals: l1Counts.needsVerify,
    totalNeedsVerifyReferrals,
    totalReverifyDirectReferrals: l1Counts.reverify,
    totalReverifyReferrals,
    totalOnHoldDirectReferrals: l1Counts.onHold,
    totalOnHoldReferrals,
    totalRejectedDirectReferrals: l1Counts.rejected,
    totalRejectedReferrals,
    totalDirectHistoryReferrals,
    totalHistoryReferrals,
    lifetimeTotalReferrals
  };
}

/**
 * Strips all internal or sensitive fields from a member row so ONLY:
 * - Telegram display name
 * - Telegram username (if available)
 * - Referral / join date
 * - Verification status
 * are exposed to the client.
 */
export function sanitizeMemberRecord(member) {
  const verified = Boolean(member.verified);
  const status = typeof member.status === 'string' && member.status
    ? member.status
    : (verified ? 'verified' : 'pending');
  return {
    displayName: member.displayName || 'Zenivora User',
    username: member.username || null,
    photoUrl: sanitizePublicPhotoUrl(member),
    referredAt: member.referredAt || member.joinedAt || null,
    verifiedAt: member.verifiedAt || null,
    joinedAt: member.joinedAt || member.referredAt || null,
    verified,
    membershipConfirmed: verified,
    legacyUnconfirmed: Boolean(!verified && (member.legacyUnconfirmed || status === 'legacy_unconfirmed')),
    status,
    statusLabel: verified ? 'Verified' : (member.statusLabel || 'Pending')
  };
}

/**
 * Extracts real referral commission entries from `state.rewardHistory`
 * with deduplication and aggregates per-level totals (Levels 1..5).
 * Never invents fake transactions.
 */
export function extractReferralCommissionLedger(state, config = {}) {
  const rates = normalizeReferralRates(config?.referralRates);
  const rawHistory = Array.isArray(state?.rewardHistory) ? state.rewardHistory : [];

  const levelTotals = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  const seenKeys = new Set();
  const transactions = [];

  for (let i = 0; i < rawHistory.length; i++) {
    const item = rawHistory[i];
    if (!item || typeof item !== 'object') continue;
    const isRefType = item.type === 'referral_commission' || item.type === 'referral';
    if (!isRefType) continue;

    const amount = roundBalanceUsd(item.amount ?? item.commission ?? 0);
    if (!(amount > 0)) continue;

    const rawLevel = parseInt(item.level ?? item.referralLevel ?? 1, 10);
    const level = Number.isInteger(rawLevel) && rawLevel >= 1 && rawLevel <= MAX_REFERRAL_LEVELS
      ? rawLevel
      : 1;

    const dedupKey = item.id
      ? `id:${String(item.id)}`
      : (item.sourceTxId ? `src:${String(item.sourceTxId)}:L${level}` : `idx:${i}`);
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    const createdAt = Number(item.claimedAt || item.createdAt || item.timestamp) || null;
    levelTotals[level] = roundBalanceUsd(levelTotals[level] + amount);

    transactions.push({
      id: item.id ? String(item.id) : `REF-COM-${i + 1}`,
      level,
      rate: Number.isFinite(Number(item.rate)) ? Number(item.rate) : rates[`level${level}`],
      amount,
      createdAt,
      label: `Level ${level} Referral Commission`
    });
  }

  transactions.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  const historyTotal = roundBalanceUsd(
    Object.values(levelTotals).reduce((sum, v) => sum + v, 0)
  );
  const storedEarnings = roundBalanceUsd(Number(state?.referralEarnings) || 0);
  const totalCommissionEarned = roundBalanceUsd(Math.max(historyTotal, storedEarnings));

  return {
    rates,
    levelTotals,
    historyTotal,
    totalCommissionEarned,
    transactions
  };
}

/**
 * Builds the complete Friends & 5-Level Referral Dashboard payload for a verified user.
 */
export function buildReferralDashboardPayload(state, allUsers, config = {}, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const cleanUid = cleanReferralUserId(state?.userId);
  const graph = options.graph || buildReferralGraph(allUsers);
  const tree = buildReferralTreeForUser(cleanUid, graph, MAX_REFERRAL_LEVELS);
  const ledger = extractReferralCommissionLedger(state, config);
  const balances = calculateUserBalances(state);

  const levels = [];
  for (let lvl = 1; lvl <= MAX_REFERRAL_LEVELS; lvl++) {
    const members = tree.levels[lvl] || [];
    const allMembers = tree.allLevels?.[lvl] || members;
    const verifiedMembers = members.filter(m => m.verified).length;
    const pendingMembers = Math.max(0, allMembers.length - verifiedMembers);
    const lc = tree.levelCounts?.[lvl] || {};
    const needsVerifyMembers = Number(lc.needsVerify ?? allMembers.filter(m => !m.verified && (m.status === 'legacy_unconfirmed' || m.legacyUnconfirmed)).length);
    const reverifyMembers = Number(lc.reverify ?? allMembers.filter(m => !m.verified && m.status === 'reverification_required').length);
    const onHoldMembers = Number(lc.onHold ?? allMembers.filter(m => !m.verified && ['flagged_high_risk', 'on_hold', 'suspicious'].includes(String(m.status || '').toLowerCase())).length);
    const rejectedMembers = Number(lc.rejected ?? allMembers.filter(m => !m.verified && ['rejected_risk', 'rejected'].includes(String(m.status || '').toLowerCase())).length);
    const strictlyPendingMembers = Number(lc.strictlyPending ?? Math.max(0, pendingMembers - needsVerifyMembers - reverifyMembers - onHoldMembers - rejectedMembers));
    const item = {
      level: lvl,
      name: `Level ${lvl}`,
      rate: ledger.rates[`level${lvl}`],
      totalMembers: members.length,
      verifiedMembers,
      totalHistoryMembers: allMembers.length,
      pendingMembers,
      strictlyPendingMembers,
      needsVerifyMembers,
      reverifyMembers,
      onHoldMembers,
      rejectedMembers,
      totalCommission: ledger.levelTotals[lvl] || 0
    };
    levels.push(item);
  }

  const referralHistory = tree.directHistory.map(sanitizeMemberRecord);

  const historyPage = Math.max(1, parseInt(options.historyPage, 10) || 1);
  const historyLimit = Math.min(50, Math.max(1, parseInt(options.historyLimit, 10) || 10));
  const totalTx = ledger.transactions.length;
  const totalHistoryPages = Math.max(1, Math.ceil(totalTx / historyLimit));
  const safePage = Math.min(historyPage, totalHistoryPages);
  const pagedHistory = ledger.transactions.slice((safePage - 1) * historyLimit, safePage * historyLimit);

  return {
    ok: true,
    success: true,
    referralCode: cleanUid,
    referralLink: `https://t.me/ZenivoraBot?start=${cleanUid}`,
    referralRates: ledger.rates,
    summary: {
      totalReferrals: tree.totalReferrals,
      totalVerifiedReferrals: tree.totalVerifiedReferrals,
      directReferrals: tree.directReferrals,
      verifiedDirectReferrals: tree.verifiedDirectReferrals,
      verifiedDirectReferralCount: tree.verifiedDirectReferralCount ?? tree.verifiedDirectReferrals,
      pendingDirectReferralCount: tree.pendingDirectReferralCount ?? tree.totalPendingDirectReferrals,
      lifetimeTotalReferrals: tree.lifetimeTotalReferrals,
      lifetimeDirectReferrals: tree.totalDirectHistoryReferrals,
      totalDirectHistoryReferrals: tree.totalDirectHistoryReferrals,
      totalPendingDirectReferrals: tree.totalPendingDirectReferrals,
      totalPendingReferrals: tree.totalPendingReferrals ?? tree.totalPendingDirectReferrals,
      totalStrictlyPendingDirectReferrals: tree.totalStrictlyPendingDirectReferrals ?? 0,
      totalStrictlyPendingReferrals: tree.totalStrictlyPendingReferrals ?? 0,
      totalNeedsVerifyDirectReferrals: tree.totalNeedsVerifyDirectReferrals ?? 0,
      totalNeedsVerifyReferrals: tree.totalNeedsVerifyReferrals ?? 0,
      totalReverifyDirectReferrals: tree.totalReverifyDirectReferrals ?? 0,
      totalReverifyReferrals: tree.totalReverifyReferrals ?? 0,
      totalOnHoldDirectReferrals: tree.totalOnHoldDirectReferrals ?? 0,
      totalOnHoldReferrals: tree.totalOnHoldReferrals ?? 0,
      totalRejectedDirectReferrals: tree.totalRejectedDirectReferrals ?? 0,
      totalRejectedReferrals: tree.totalRejectedReferrals ?? 0,
      totalHistoryReferrals: tree.totalHistoryReferrals ?? tree.lifetimeTotalReferrals,
      levelCounts: tree.levelCounts,
      totalCommissionEarned: ledger.totalCommissionEarned,
      // Zenivora credits earnings directly into unified withdrawableBalance (no separate claimable pot)
      availableReferralCommissionSupported: false,
      availableReferralCommission: null,
      withdrawableBalance: balances.withdrawableBalance
    },
    referralHistory,
    levels,
    commissionHistory: {
      items: pagedHistory,
      page: safePage,
      limit: historyLimit,
      total: totalTx,
      totalPages: totalHistoryPages,
      hasMore: safePage < totalHistoryPages
    },
    serverTime: now
  };
}

/**
 * Returns a paginated, privacy-sanitized member list for one referral level (1..5).
 * When `includePending` is true, returns permanent level history
 * (verified, pending, needs verify, re-verification required, on hold, rejected)
 * without dropping unverified members. Supports optional `status` and `search` filters.
 */
export function buildReferralMembersPagePayload(currentUserId, allUsers, options = {}) {
  const cleanUid = cleanReferralUserId(currentUserId);
  const levelNum = parseInt(options.level, 10);
  if (!Number.isInteger(levelNum) || levelNum < 1 || levelNum > MAX_REFERRAL_LEVELS) {
    return {
      ok: false,
      statusCode: 400,
      error: 'INVALID_REFERRAL_LEVEL',
      message: 'Level must be an integer between 1 and 5.'
    };
  }

  const page = Math.max(1, parseInt(options.page, 10) || 1);
  const limit = Math.min(50, Math.max(1, parseInt(options.limit, 10) || 10));
  const includePending = options.includePending === true || options.includePending === '1' || options.includePending === 'true';
  const rawStatusFilter = String(options.status || 'all').trim().toLowerCase();
  const statusFilter = rawStatusFilter === 'needs_verify' ? 'legacy_unconfirmed' : rawStatusFilter;
  const search = String(options.search || '').trim().toLowerCase();
  const graph = options.graph || buildReferralGraph(allUsers);
  const tree = buildReferralTreeForUser(cleanUid, graph, MAX_REFERRAL_LEVELS);
  const rates = normalizeReferralRates(options.config?.referralRates);

  const baseMembers = includePending
    ? (tree.allLevels?.[levelNum] || (levelNum === 1 ? (tree.directHistory || []) : (tree.levels[levelNum] || [])))
    : (tree.levels[levelNum] || []);

  const lc = tree.levelCounts?.[levelNum] || {};
  const verifiedCountAll = baseMembers.filter(m => m.verified).length;
  const pendingCountAll = includePending ? baseMembers.filter(m => !m.verified).length : 0;
  const needsVerifyCountAll = includePending
    ? Number(lc.needsVerify ?? baseMembers.filter(m => !m.verified && (m.status === 'legacy_unconfirmed' || m.legacyUnconfirmed)).length)
    : 0;
  const reverifyCountAll = includePending
    ? Number(lc.reverify ?? baseMembers.filter(m => !m.verified && m.status === 'reverification_required').length)
    : 0;
  const onHoldCountAll = includePending
    ? Number(lc.onHold ?? baseMembers.filter(m => !m.verified && ['flagged_high_risk', 'on_hold', 'suspicious'].includes(String(m.status || '').toLowerCase())).length)
    : 0;
  const rejectedCountAll = includePending
    ? Number(lc.rejected ?? baseMembers.filter(m => !m.verified && ['rejected_risk', 'rejected'].includes(String(m.status || '').toLowerCase())).length)
    : 0;
  const strictlyPendingCountAll = includePending
    ? Math.max(0, pendingCountAll - needsVerifyCountAll - reverifyCountAll - onHoldCountAll - rejectedCountAll)
    : 0;

  let filteredMembers = baseMembers;
  if (statusFilter && statusFilter !== 'all') {
    if (statusFilter === 'verified') {
      filteredMembers = filteredMembers.filter(m => m.verified);
    } else if (statusFilter === 'pending') {
      filteredMembers = filteredMembers.filter(m => {
        if (m.verified || m.legacyUnconfirmed) return false;
        const st = String(m.status || '').toLowerCase();
        return !['legacy_unconfirmed', 'reverification_required', 'rejected_risk', 'rejected', 'flagged_high_risk', 'on_hold', 'suspicious'].includes(st);
      });
    } else if (statusFilter === 'unverified') {
      filteredMembers = filteredMembers.filter(m => !m.verified);
    } else if (statusFilter === 'legacy_unconfirmed') {
      filteredMembers = filteredMembers.filter(m => !m.verified && (m.status === 'legacy_unconfirmed' || m.legacyUnconfirmed));
    } else if (statusFilter === 'reverification_required') {
      filteredMembers = filteredMembers.filter(m => !m.verified && m.status === 'reverification_required');
    } else if (statusFilter === 'on_hold') {
      filteredMembers = filteredMembers.filter(m => !m.verified && ['flagged_high_risk', 'on_hold', 'suspicious'].includes(String(m.status || '').toLowerCase()));
    } else if (statusFilter === 'rejected') {
      filteredMembers = filteredMembers.filter(m => !m.verified && ['rejected_risk', 'rejected'].includes(String(m.status || '').toLowerCase()));
    }
  }
  if (search) {
    filteredMembers = filteredMembers.filter(m =>
      String(m.displayName || '').toLowerCase().includes(search) ||
      String(m.username || '').toLowerCase().includes(search)
    );
  }

  const total = filteredMembers.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const safePage = Math.min(page, totalPages);
  const slice = filteredMembers.slice((safePage - 1) * limit, safePage * limit).map(sanitizeMemberRecord);

  return {
    ok: true,
    success: true,
    level: levelNum,
    name: `Level ${levelNum}`,
    rate: rates[`level${levelNum}`],
    includePending,
    statusFilter: statusFilter || 'all',
    search,
    totalMembers: total,
    totalHistoryMembers: baseMembers.length,
    verifiedMembers: verifiedCountAll,
    pendingMembers: pendingCountAll,
    strictlyPendingMembers: strictlyPendingCountAll,
    needsVerifyMembers: needsVerifyCountAll,
    reverifyMembers: reverifyCountAll,
    onHoldMembers: onHoldCountAll,
    rejectedMembers: rejectedCountAll,
    lifetimeTotalReferrals: tree.lifetimeTotalReferrals,
    totalVerifiedReferrals: tree.totalVerifiedReferrals,
    verifiedDirectReferralCount: tree.verifiedDirectReferralCount ?? tree.verifiedDirectReferrals,
    pendingDirectReferralCount: tree.pendingDirectReferralCount ?? tree.totalPendingDirectReferrals,
    levelCounts: tree.levelCounts,
    page: safePage,
    limit,
    total,
    totalPages,
    hasMore: safePage < totalPages,
    members: slice
  };
}

/**
 * Pure, idempotent 5-level referral commission distributor helper.
 * Each qualifying `sourceTxId` can generate commission AT MOST ONCE per eligible level (1..5),
 * walking ancestors safely without self-commissions, circular loops, or suspended recipients.
 */
export function creditReferralCommissionsForTransaction(sourceUserId, baseAmount, sourceTxId, usersByIdOrFn, config = {}, options = {}) {
  const cleanSourceId = cleanReferralUserId(sourceUserId);
  const cleanTxId = String(sourceTxId || '').trim();
  const base = Number(baseAmount);
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();

  if (!isValidNumericUserId(cleanSourceId) || !cleanTxId || !Number.isFinite(base) || base <= 0) {
    return { ok: false, credits: [], totalCredited: 0, error: 'INVALID_COMMISSION_INPUT' };
  }

  const getUser = typeof usersByIdOrFn === 'function'
    ? usersByIdOrFn
    : (id) => (usersByIdOrFn instanceof Map ? usersByIdOrFn.get(cleanReferralUserId(id)) : null);

  const sourceUser = getUser(cleanSourceId);
  if (!sourceUser) {
    return { ok: false, credits: [], totalCredited: 0, error: 'SOURCE_USER_NOT_FOUND' };
  }
  if (sourceUser.status === 'suspended') {
    return { ok: false, credits: [], totalCredited: 0, error: 'SOURCE_USER_SUSPENDED' };
  }

  const sourceType = String(options.sourceType || '').trim().toLowerCase();
  if (isFreeCommissionSource(cleanTxId, sourceType)) {
    return {
      ok: true,
      sourceTxId: cleanTxId,
      credits: [],
      totalCredited: 0,
      skipped: true,
      reason: 'FREE_SOURCE_NOT_COMMISSIONABLE'
    };
  }

  const minQualifyingDeposit = Number.isFinite(Number(options.minDeposit)) && Number(options.minDeposit) >= MIN_QUALIFYING_DEPOSIT_USDT
    ? roundUsd(Number(options.minDeposit))
    : MIN_QUALIFYING_DEPOSIT_USDT;
  if (!hasQualifyingDeposit(sourceUser, minQualifyingDeposit)) {
    return {
      ok: true,
      sourceTxId: cleanTxId,
      credits: [],
      totalCredited: 0,
      skipped: true,
      reason: 'SOURCE_USER_NO_QUALIFIED_DEPOSIT'
    };
  }

  if ((sourceType === 'deposit' || /^DEP-/i.test(cleanTxId)) && roundUsd(base) < minQualifyingDeposit) {
    return {
      ok: true,
      sourceTxId: cleanTxId,
      credits: [],
      totalCredited: 0,
      skipped: true,
      reason: 'DEPOSIT_BELOW_MINIMUM'
    };
  }

  const isAccountCommissionHeld = (userObj) => {
    if (!userObj || typeof userObj !== 'object') return { held: false, reason: null };
    const sec = userObj.security && typeof userObj.security === 'object' ? userObj.security : {};
    const rd = userObj.referralData && typeof userObj.referralData === 'object' ? userObj.referralData : {};
    const riskLvl = String(sec.riskLevel || '').toUpperCase();
    if (rd.riskOverriddenByAdmin === true && sec.commissionHold !== true && rd.commissionHold !== true) {
      return { held: false, reason: null };
    }
    if (sec.commissionHold === true || rd.commissionHold === true) {
      return { held: true, reason: 'Account commission hold active pending admin review.' };
    }
    if (riskLvl === 'SUSPICIOUS' || riskLvl === 'HIGH' || sec.blockedByRisk === true || rd.blockedByRisk === true) {
      return { held: true, reason: `Flagged risk level (${riskLvl || 'SUSPICIOUS'}) pending admin review.` };
    }
    if (rd.status === 'flagged_high_risk' || rd.status === 'on_hold' || rd.status === 'rejected_risk') {
      return { held: true, reason: `Referral status (${rd.status}) pending admin review.` };
    }
    if (
      rd.riskOverriddenByAdmin !== true &&
      (sec.requiresAdditionalCaptcha === true || rd.requiresAdditionalCaptcha === true) &&
      sec.captchaVerified !== true
    ) {
      return { held: true, reason: 'Additional security verification required before releasing commission.' };
    }
    return { held: false, reason: null };
  };

  const rates = normalizeReferralRates(config?.referralRates);
  const visited = new Set([cleanSourceId]);
  const credits = [];
  const heldCredits = [];
  let currentChild = sourceUser;
  let totalCredited = 0;
  let totalHeld = 0;
  const externalProcessedIds = options.processedCommissionIds instanceof Set ? options.processedCommissionIds : null;

  for (let lvl = 1; lvl <= MAX_REFERRAL_LEVELS; lvl++) {
    const parentId = cleanReferralUserId(currentChild?.referralData?.referredBy);
    if (!isValidNumericUserId(parentId) || visited.has(parentId)) break;
    visited.add(parentId);

    const recipient = getUser(parentId);
    if (!recipient) break;

    const childId = cleanReferralUserId(currentChild.userId);
    const parentEntries = Array.isArray(recipient?.referralData?.referrals) ? recipient.referralData.referrals : [];
    const matchingEntry = selectBestReferralEntry(parentEntries, childId);
    const entryMeta = matchingEntry && typeof matchingEntry === 'object' ? matchingEntry : null;
    if (!isReferralCommissionEligible(parentId, currentChild, entryMeta)) {
      break;
    }

    if (recipient.status !== 'suspended') {
      const ratePct = Number(rates[`level${lvl}`]) || 0;
      const commission = roundBalanceUsd((base * ratePct) / 100);
      const commissionId = `REFCOM:${cleanTxId}:L${lvl}:${parentId}`;

      if (commission > 0) {
        if (!Array.isArray(recipient.rewardHistory)) recipient.rewardHistory = [];
        if (!Array.isArray(recipient.heldCommissions)) recipient.heldCommissions = [];
        const alreadyCredited = Boolean(
          (externalProcessedIds && externalProcessedIds.has(commissionId)) ||
          recipient.rewardHistory.some(
            item => item && (item.id === commissionId || (item.type === 'referral_commission' && item.sourceTxId === cleanTxId && Number(item.level) === lvl))
          ) ||
          recipient.heldCommissions.some(
            item => item && (item.id === commissionId || (item.sourceTxId === cleanTxId && Number(item.level) === lvl))
          )
        );

        if (!alreadyCredited) {
          const sourceHold = isAccountCommissionHeld(sourceUser);
          const childHold = isAccountCommissionHeld(currentChild);
          const recipHold = isAccountCommissionHeld(recipient);
          const explicitHold = Boolean(options.holdSuspicious === true);
          const shouldHold = explicitHold || sourceHold.held || childHold.held || recipHold.held;

          if (shouldHold) {
            const holdReason = options.holdReason || recipHold.reason || sourceHold.reason || childHold.reason || 'Held for admin anti-fraud review.';
            const holdRecord = {
              id: commissionId,
              type: 'referral_commission',
              level: lvl,
              rate: ratePct,
              sourceUserId: cleanSourceId,
              sourceTxId: cleanTxId,
              amount: commission,
              status: 'on_hold',
              reason: String(holdReason).slice(0, 240),
              createdAt: now,
              resolvedAt: null,
              resolvedBy: null,
              resolutionReason: null
            };
            recipient.heldCommissions.push(holdRecord);
            totalHeld = roundBalanceUsd(totalHeld + commission);
            heldCredits.push({
              recipientId: parentId,
              level: lvl,
              rate: ratePct,
              amount: commission,
              commissionId,
              status: 'on_hold',
              reason: holdRecord.reason,
              duplicated: false
            });
            credits.push({
              recipientId: parentId,
              level: lvl,
              rate: ratePct,
              amount: 0,
              heldAmount: commission,
              commissionId,
              status: 'on_hold',
              held: true,
              duplicated: false
            });
          } else {
            recipient.balance = roundBalanceUsd((Number(recipient.balance) || 0) + commission);
            recipient.totalEarned = roundBalanceUsd((Number(recipient.totalEarned) || 0) + commission);
            recipient.referralEarnings = roundBalanceUsd((Number(recipient.referralEarnings) || 0) + commission);
            recipient.rewardHistory.push({
              id: commissionId,
              type: 'referral_commission',
              level: lvl,
              rate: ratePct,
              sourceUserId: cleanSourceId,
              sourceTxId: cleanTxId,
              amount: commission,
              claimedAt: now
            });
            totalCredited = roundBalanceUsd(totalCredited + commission);
            credits.push({
              recipientId: parentId,
              level: lvl,
              rate: ratePct,
              amount: commission,
              commissionId,
              status: 'credited',
              held: false,
              duplicated: false
            });
          }
        } else {
          credits.push({
            recipientId: parentId,
            level: lvl,
            rate: ratePct,
            amount: 0,
            commissionId,
            status: 'duplicate',
            held: false,
            duplicated: true
          });
        }
      }
    }

    currentChild = recipient;
  }

  return {
    ok: true,
    sourceTxId: cleanTxId,
    credits,
    heldCredits,
    totalCredited,
    totalHeld
  };
}

/**
 * Resolves a held referral commission idempotently (admin release or reject).
 */
export function resolveHeldCommission(recipientState, commissionId, decision, options = {}) {
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const cleanCommId = String(commissionId || '').trim();
  const rawAction = String(decision || '').trim().toLowerCase();
  const action = rawAction === 'released' || rawAction === 'approve' || rawAction === 'approved'
    ? 'release'
    : (rawAction === 'rejected' ? 'reject' : rawAction);
  const adminId = String(options.adminId || 'admin');
  const reason = String(options.reason || '').trim().slice(0, 240) || null;

  if (!recipientState || typeof recipientState !== 'object') {
    return { ok: false, statusCode: 404, error: 'USER_NOT_FOUND', message: 'Recipient user not found.' };
  }
  if (!cleanCommId) {
    return { ok: false, statusCode: 400, error: 'INVALID_COMMISSION_ID', message: 'Valid commissionId is required.' };
  }
  if (action !== 'release' && action !== 'reject') {
    return { ok: false, statusCode: 400, error: 'INVALID_DECISION', message: 'Decision must be release or reject.' };
  }

  if (!Array.isArray(recipientState.heldCommissions)) recipientState.heldCommissions = [];
  if (!Array.isArray(recipientState.rewardHistory)) recipientState.rewardHistory = [];

  const rec = recipientState.heldCommissions.find(item => item && item.id === cleanCommId);
  if (!rec) {
    return { ok: false, statusCode: 404, error: 'HELD_COMMISSION_NOT_FOUND', message: 'Held commission record not found.' };
  }
  if (rec.status !== 'on_hold') {
    return {
      ok: true,
      statusCode: 200,
      alreadyResolved: true,
      decision: rec.status,
      commissionId: cleanCommId,
      amount: 0,
      message: `Commission already ${rec.status}.`
    };
  }

  const amount = roundBalanceUsd(Number(rec.amount) || 0);
  if (action === 'reject') {
    rec.status = 'rejected';
    rec.resolvedAt = now;
    rec.resolvedBy = adminId;
    rec.resolutionReason = reason || 'Rejected by admin anti-fraud review';
    return {
      ok: true,
      statusCode: 200,
      alreadyResolved: false,
      decision: 'rejected',
      commissionId: cleanCommId,
      amount: 0,
      heldAmount: amount,
      recipientId: cleanReferralUserId(recipientState.userId),
      message: 'Held commission rejected. User balances were not modified.'
    };
  }

  const alreadyInHistory = recipientState.rewardHistory.some(
    item => item && (item.id === cleanCommId || (item.type === 'referral_commission' && item.sourceTxId === rec.sourceTxId && Number(item.level) === Number(rec.level)))
  );
  rec.status = 'released';
  rec.resolvedAt = now;
  rec.resolvedBy = adminId;
  rec.resolutionReason = reason || 'Released by admin anti-fraud review';

  if (alreadyInHistory || !(amount > 0)) {
    return {
      ok: true,
      statusCode: 200,
      alreadyResolved: true,
      decision: 'released',
      commissionId: cleanCommId,
      amount: 0,
      recipientId: cleanReferralUserId(recipientState.userId),
      message: 'Commission was already credited to recipient history.'
    };
  }

  recipientState.balance = roundBalanceUsd((Number(recipientState.balance) || 0) + amount);
  recipientState.totalEarned = roundBalanceUsd((Number(recipientState.totalEarned) || 0) + amount);
  recipientState.referralEarnings = roundBalanceUsd((Number(recipientState.referralEarnings) || 0) + amount);
  recipientState.rewardHistory.push({
    id: cleanCommId,
    type: 'referral_commission',
    level: Number(rec.level) || 1,
    rate: Number(rec.rate) || 0,
    sourceUserId: rec.sourceUserId || null,
    sourceTxId: rec.sourceTxId,
    amount,
    claimedAt: now,
    releasedByAdmin: adminId
  });

  return {
    ok: true,
    statusCode: 200,
    alreadyResolved: false,
    decision: 'released',
    commissionId: cleanCommId,
    amount,
    recipientId: cleanReferralUserId(recipientState.userId),
    message: `Held commission of $${amount.toFixed(4)} USDT released to recipient balance.`
  };
}

/**
 * Pure read-only reconciliation audit across a list of user records.
 * Reports referral count discrepancies, self/circular/cross-parent conflicts,
 * and referralEarnings vs. rewardHistory commission ledger mismatches without mutating data.
 */
export function auditReferralRecords(allUsers = [], config = {}) {
  const users = Array.isArray(allUsers) ? allUsers : [];
  const graph = buildReferralGraph(users);
  const selfReferrals = [];
  const circularUsers = [];
  const parentConflicts = [];
  const countMismatches = [];
  const commissionMismatches = [];

  for (const [uid, user] of graph.usersById.entries()) {
    const rawReferredBy = cleanReferralUserId(user?.referralData?.referredBy);
    if (rawReferredBy && rawReferredBy === uid) {
      selfReferrals.push(uid);
    } else if (rawReferredBy && hasCircularReferralAncestor(rawReferredBy, uid, (id) => graph.usersById.get(cleanReferralUserId(id)))) {
      circularUsers.push(uid);
    }

    const entries = Array.isArray(user?.referralData?.referrals) ? user.referralData.referrals : [];
    for (const rawEntry of entries) {
      const childId = typeof rawEntry === 'string' || typeof rawEntry === 'number'
        ? cleanReferralUserId(rawEntry)
        : cleanReferralUserId(rawEntry?.userId);
      if (!isValidNumericUserId(childId)) continue;
      if (childId === uid) {
        selfReferrals.push(uid);
        continue;
      }
      const childUser = graph.usersById.get(childId);
      const canonicalParent = cleanReferralUserId(childUser?.referralData?.referredBy);
      if (canonicalParent && canonicalParent !== uid) {
        parentConflicts.push({ claimedBy: uid, childId, canonicalParent });
      }
    }

    const tree = buildReferralTreeForUser(uid, graph, MAX_REFERRAL_LEVELS);
    const storedTotal = Number(user.totalReferrals) || 0;
    if (
      storedTotal !== tree.verifiedDirectReferrals &&
      storedTotal !== tree.directReferrals &&
      storedTotal !== tree.totalVerifiedReferrals
    ) {
      countMismatches.push({
        userId: uid,
        storedTotalReferrals: storedTotal,
        directReferrals: tree.directReferrals,
        verifiedDirectReferrals: tree.verifiedDirectReferrals,
        verifiedDirectReferralCount: tree.verifiedDirectReferralCount ?? tree.verifiedDirectReferrals,
        totalVerifiedReferrals: tree.totalVerifiedReferrals,
        totalFiveLevelReferrals: tree.totalReferrals
      });
    }

    const ledger = extractReferralCommissionLedger(user, config);
    const storedEarnings = roundBalanceUsd(Number(user.referralEarnings) || 0);
    if (Math.abs(ledger.historyTotal - storedEarnings) > 0.0001) {
      commissionMismatches.push({
        userId: uid,
        storedReferralEarnings: storedEarnings,
        ledgerHistoryTotal: ledger.historyTotal,
        levelTotals: ledger.levelTotals
      });
    }
  }

  return {
    totalUsersChecked: graph.usersById.size,
    selfReferrals: Array.from(new Set(selfReferrals)),
    circularUsers: Array.from(new Set(circularUsers)),
    parentConflicts,
    countMismatches,
    commissionMismatches,
    healthy: (
      selfReferrals.length === 0 &&
      circularUsers.length === 0 &&
      parentConflicts.length === 0 &&
      countMismatches.length === 0 &&
      commissionMismatches.length === 0
    )
  };
}

export function parseInitDataUserIdUnsafe(initDataRaw) {
  const raw = String(initDataRaw || '').trim();
  if (!raw) return null;
  try {
    const params = new URLSearchParams(raw);
    const userRaw = params.get('user');
    if (!userRaw) return null;
    const parsed = JSON.parse(userRaw);
    const uid = cleanReferralUserId(parsed?.id);
    return isValidNumericUserId(uid) ? uid : null;
  } catch (e) {
    return null;
  }
}

export function authorizeReferralCaller({
  queryUserId = null,
  bodyUserId = null,
  targetUserId = null,
  headerUserId = null,
  initDataRaw = '',
  tgCheck = null,
  botConfigured = false
} = {}) {
  const cleanQuery = cleanReferralUserId(queryUserId);
  const cleanBody = cleanReferralUserId(bodyUserId);
  const cleanTarget = cleanReferralUserId(targetUserId);
  const cleanHeader = cleanReferralUserId(headerUserId);

  if (botConfigured) {
    if (tgCheck && tgCheck.reason === 'BOT_ACCOUNT_REJECTED') {
      return {
        ok: false,
        statusCode: 403,
        error: 'BOT_ACCOUNT_REJECTED',
        message: 'Telegram bot accounts cannot access referral features.'
      };
    }
    if (!tgCheck || !tgCheck.ok || !isValidNumericUserId(tgCheck.userId)) {
      return {
        ok: false,
        statusCode: 401,
        error: 'TELEGRAM_VERIFICATION_REQUIRED',
        message: 'Valid Telegram session verification is required.'
      };
    }
    const authUid = cleanReferralUserId(tgCheck.userId);
    if (cleanTarget && cleanTarget !== authUid) {
      return {
        ok: false,
        statusCode: 403,
        error: 'FORBIDDEN_CROSS_USER_ACCESS',
        message: 'You can only access your own account data.'
      };
    }
    if (cleanQuery && cleanQuery !== authUid) {
      return {
        ok: false,
        statusCode: 403,
        error: 'FORBIDDEN_CROSS_USER_ACCESS',
        message: 'You can only access your own account data.'
      };
    }
    if (cleanBody && cleanBody !== authUid) {
      return {
        ok: false,
        statusCode: 403,
        error: 'FORBIDDEN_CROSS_USER_ACCESS',
        message: 'You can only access your own account data.'
      };
    }
    if (cleanHeader && cleanHeader !== authUid) {
      return {
        ok: false,
        statusCode: 403,
        error: 'FORBIDDEN_CROSS_USER_ACCESS',
        message: 'You can only access your own account data.'
      };
    }
    return {
      ok: true,
      userId: authUid,
      verifiedTelegram: true
    };
  }

  const initUser = parseInitDataUserIdUnsafe(initDataRaw);
  if (initUser && cleanHeader && initUser !== cleanHeader) {
    return {
      ok: false,
      statusCode: 403,
      error: 'FORBIDDEN_CROSS_USER_ACCESS',
      message: 'You can only access your own account data.'
    };
  }
  if (cleanQuery && cleanBody && cleanQuery !== cleanBody) {
    return {
      ok: false,
      statusCode: 403,
      error: 'FORBIDDEN_CROSS_USER_ACCESS',
      message: 'You can only access your own account data.'
    };
  }

  const callerIdentity = initUser || (isValidNumericUserId(cleanHeader) ? cleanHeader : null);
  const requestedId = cleanQuery || cleanBody || callerIdentity || '';

  if (callerIdentity && cleanQuery && callerIdentity !== cleanQuery) {
    return {
      ok: false,
      statusCode: 403,
      error: 'FORBIDDEN_CROSS_USER_ACCESS',
      message: 'You can only access your own account data.'
    };
  }
  if (callerIdentity && cleanBody && callerIdentity !== cleanBody) {
    return {
      ok: false,
      statusCode: 403,
      error: 'FORBIDDEN_CROSS_USER_ACCESS',
      message: 'You can only access your own account data.'
    };
  }

  const effectiveOwner = callerIdentity || requestedId;
  if (cleanTarget && effectiveOwner && cleanTarget !== effectiveOwner) {
    return {
      ok: false,
      statusCode: 403,
      error: 'FORBIDDEN_CROSS_USER_ACCESS',
      message: 'You can only access your own account data.'
    };
  }

  if (!isValidNumericUserId(requestedId)) {
    return {
      ok: false,
      statusCode: 400,
      error: 'INVALID_USER_ID',
      message: 'Valid Telegram user ID is required.'
    };
  }

  return {
    ok: true,
    userId: requestedId,
    verifiedTelegram: false
  };
}

export const REFERRAL_GIFT_LEASE_MS = 60 * 1000;

export function buildReferralGiftIdempKey(referredId) {
  const cleanId = cleanReferralUserId(referredId);
  if (!isValidNumericUserId(cleanId)) return null;
  return `zenivora:idemp:ref_gift:${cleanId}`;
}

export function createReferralGiftReservationRecord({
  referrerId,
  referredId,
  claimToken,
  epoch = 1,
  now = Date.now(),
  source = 'unknown'
} = {}) {
  const cleanReferred = cleanReferralUserId(referredId);
  const cleanReferrer = cleanReferralUserId(referrerId);
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  return {
    version: 2,
    status: 'reserved',
    referrerId: cleanReferrer || null,
    referredId: cleanReferred || null,
    claimToken: String(claimToken || ''),
    epoch: Math.max(1, Number(epoch) || 1),
    source: String(source || 'unknown'),
    reservedAt: ts,
    updatedAt: ts,
    completedAt: null,
    packsAwarded: 0
  };
}

export function createReferralGiftCompletedRecord(reservation, {
  now = Date.now(),
  packsAwarded = 0,
  source = null,
  recovered = false
} = {}) {
  const ts = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const base = reservation && typeof reservation === 'object' ? reservation : {};
  const count = Math.max(0, Number(packsAwarded) || 0);
  return {
    version: 2,
    status: 'completed',
    referrerId: cleanReferralUserId(base.referrerId) || null,
    referredId: cleanReferralUserId(base.referredId) || null,
    claimToken: String(base.claimToken || ''),
    epoch: Math.max(0, Number(base.epoch) || 0),
    source: String(source || base.source || 'unknown'),
    reservedAt: Number.isFinite(Number(base.reservedAt)) ? Number(base.reservedAt) : ts,
    updatedAt: ts,
    completedAt: ts,
    awardedAt: ts,
    packsAwarded: count,
    recovered: Boolean(recovered)
  };
}

export function hasReferrerRecordedGiftAward(referrerState, referredId) {
  const cleanReferred = cleanReferralUserId(referredId);
  if (!isValidNumericUserId(cleanReferred)) return false;
  const list = referrerState?.giftPackStats?.awardedReferralIds;
  if (!Array.isArray(list)) return false;
  return list.some(id => cleanReferralUserId(id) === cleanReferred);
}

export const REFERRAL_MILESTONE_TASKS = Object.freeze([
  Object.freeze({
    id: 'task_ref_50',
    title: '50 Verified Direct Referrals',
    description: 'Invite 50 verified Level-1 direct referrals who joined both official Zenivora chats.',
    reward: 1.00,
    requiredCount: 50,
    level: 1,
    verificationType: 'referral_milestone',
    enabled: true,
    url: '',
    chatTarget: ''
  }),
  Object.freeze({
    id: 'task_ref_100',
    title: '100 Verified Direct Referrals',
    description: 'Invite 100 verified Level-1 direct referrals who joined both official Zenivora chats.',
    reward: 2.00,
    requiredCount: 100,
    level: 1,
    verificationType: 'referral_milestone',
    enabled: true,
    url: '',
    chatTarget: ''
  }),
  Object.freeze({
    id: 'task_ref_200',
    title: 'Refer 200 Friends',
    description: 'Invite 200 verified Level-1 direct referrals who joined both official Zenivora chats.',
    reward: 4.00,
    requiredCount: 200,
    level: 1,
    verificationType: 'referral_milestone',
    enabled: true,
    url: '',
    chatTarget: ''
  })
]);

export function getReferralMilestoneTask(taskId) {
  const clean = String(taskId || '').trim();
  const found = REFERRAL_MILESTONE_TASKS.find(t => t.id === clean);
  return found ? { ...found } : null;
}

export function isReferralMilestoneTaskId(taskId) {
  return Boolean(getReferralMilestoneTask(taskId));
}

export function mergeReferralMilestoneTasks(tasksList) {
  const base = Array.isArray(tasksList) ? tasksList.filter(t => t && typeof t === 'object' && t.id) : [];
  const merged = [];
  const seen = new Set();
  for (const t of base) {
    const milestone = getReferralMilestoneTask(t.id);
    if (milestone) {
      merged.push({ ...t, ...milestone });
    } else {
      merged.push({ ...t });
    }
    seen.add(String(t.id));
  }
  for (const m of REFERRAL_MILESTONE_TASKS) {
    if (!seen.has(m.id)) {
      merged.push({ ...m });
    }
  }
  return merged;
}

export function buildReferralMilestoneIdempKey(userId, taskId) {
  const cleanId = cleanReferralUserId(userId);
  const milestone = getReferralMilestoneTask(taskId);
  if (!isValidNumericUserId(cleanId) || !milestone) return null;
  return `zenivora:idemp:task_milestone:${cleanId}:${milestone.id}`;
}

const STRICT_EXCLUDED_REFERRAL_STATUS_RE = /^(unverified|pending|legacy_unconfirmed|rejected|rejected_risk|flagged_high_risk|on_hold|suspicious|fake|suspended|reverification_required)$/i;

/**
 * Counts strictly verified Level-1 direct referrals for milestone task rewards.
 * Uses the exact same canonical deduplication, `selectBestReferralEntry()`,
 * risk/hold checks, and authoritative Telegram membership verification as `buildReferralGraph()`.
 */
export function countStrictVerifiedDirectReferrals(parentUserId, allUsers = []) {
  const cleanParent = cleanReferralUserId(parentUserId);
  if (!isValidNumericUserId(cleanParent)) return 0;

  const usersById = new Map();
  const list = Array.isArray(allUsers) ? allUsers : [];
  for (const u of list) {
    if (!u || typeof u !== 'object') continue;
    const uid = cleanReferralUserId(u.userId);
    if (!isValidNumericUserId(uid)) continue;
    if (!usersById.has(uid)) {
      usersById.set(uid, u);
    }
  }

  const parentUser = usersById.get(cleanParent) || null;
  const parentEntries = Array.isArray(parentUser?.referralData?.referrals)
    ? parentUser.referralData.referrals
    : [];

  const verifiedDirectIds = new Set();
  for (const [childId, childUser] of usersById.entries()) {
    if (childId === cleanParent) continue;
    if (childUser.status === 'suspended') continue;

    const sec = childUser.security && typeof childUser.security === 'object' ? childUser.security : {};
    if (sec.telegramIsBot === true) continue;

    const rd = childUser.referralData && typeof childUser.referralData === 'object' ? childUser.referralData : {};
    if (cleanReferralUserId(rd.referredBy) !== cleanParent) continue;

    const bestEntry = selectBestReferralEntry(parentEntries, childId);
    const entryMeta = bestEntry && typeof bestEntry === 'object' ? bestEntry : null;
    if (entryMeta) {
      if (entryMeta.verified === false || entryMeta.rejected === true || entryMeta.fake === true) continue;
      if (typeof entryMeta.status === 'string' && STRICT_EXCLUDED_REFERRAL_STATUS_RE.test(entryMeta.status.trim())) continue;
    }

    if (rd.verified !== true) continue;
    if (rd.fake === true) continue;
    if (isReferralAdminOrRiskHeld(childUser, entryMeta)) continue;
    if (
      rd.riskOverriddenByAdmin !== true &&
      (sec.requiresAdditionalCaptcha === true || rd.requiresAdditionalCaptcha === true) &&
      sec.captchaVerified !== true
    ) {
      continue;
    }
    if (typeof rd.status === 'string' && STRICT_EXCLUDED_REFERRAL_STATUS_RE.test(rd.status.trim())) continue;

    if (!hasAuthoritativeMandatoryMemberships(childUser)) continue;

    verifiedDirectIds.add(childId);
  }

  return verifiedDirectIds.size;
}

export function buildReferralMilestoneStatus(userState, allUsers = []) {
  const userId = cleanReferralUserId(userState?.userId);
  const currentCount = isValidNumericUserId(userId)
    ? countStrictVerifiedDirectReferrals(userId, allUsers)
    : 0;
  const claimedList = Array.isArray(userState?.claimedTasks) ? userState.claimedTasks : [];
  const existingTasks = userState?.tasks && typeof userState.tasks === 'object' ? userState.tasks : {};
  const milestones = {};
  const tasksPatch = {};

  for (const m of REFERRAL_MILESTONE_TASKS) {
    const taskState = existingTasks[m.id] && typeof existingTasks[m.id] === 'object' ? existingTasks[m.id] : {};
    const claimed = Boolean(taskState.claimed === true || claimedList.includes(m.id));
    const eligible = currentCount >= m.requiredCount;
    const progressPct = Math.min(100, Math.floor((Math.min(currentCount, m.requiredCount) / m.requiredCount) * 100));
    milestones[m.id] = {
      id: m.id,
      title: m.title,
      description: m.description,
      level: m.level,
      requiredCount: m.requiredCount,
      reward: m.reward,
      currentCount,
      eligible,
      claimed,
      claimedAt: taskState.claimedAt || null,
      progressPct
    };
    tasksPatch[m.id] = {
      ...taskState,
      verified: eligible || claimed,
      claimed,
      currentCount,
      requiredCount: m.requiredCount,
      reward: m.reward
    };
  }

  return {
    verifiedDirectReferralCount: currentCount,
    milestones,
    tasksPatch
  };
}

/**
 * Privacy-safe, strictly read-only verification audit across all user records.
 * Classifies every referral relationship into the 9 required categories without
 * exposing raw user IDs, usernames, tokens, IPs, or private account data.
 * Never mutates user records or revokes uncertain historical records.
 */
export function buildReferralVerificationAuditReport(allUsers = [], config = {}) {
  const users = Array.isArray(allUsers) ? allUsers : [];
  const graph = buildReferralGraph(users);
  const minDeposit = Number.isFinite(Number(config?.minDepositAmount)) && Number(config.minDepositAmount) > 0
    ? Number(config.minDepositAmount)
    : MIN_QUALIFYING_DEPOSIT_USDT;

  const categories = {
    verifiedBothConfirmed: {
      count: 0,
      verificationEvidence: 'Both @ZenivoraUpdate and @ZenivoraCommunity confirmed via Telegram getChatMember status (creator/administrator/member/restricted).',
      safeToCountAsVerified: true,
      manualInvestigationNeeded: false
    },
    verifiedMembershipUnavailable: {
      count: 0,
      verificationEvidence: 'Marked verified historically, but authoritative Telegram join status is missing or unconfirmed (e.g. legacy record or prior admin_approved status).',
      safeToCountAsVerified: false,
      manualInvestigationNeeded: true
    },
    pendingChannelOnly: {
      count: 0,
      verificationEvidence: 'Only @ZenivoraUpdate confirmed joined; @ZenivoraCommunity missing or not joined.',
      safeToCountAsVerified: false,
      manualInvestigationNeeded: false
    },
    pendingGroupOnly: {
      count: 0,
      verificationEvidence: 'Only @ZenivoraCommunity confirmed joined; @ZenivoraUpdate missing or not joined.',
      safeToCountAsVerified: false,
      manualInvestigationNeeded: false
    },
    pendingNeitherJoined: {
      count: 0,
      verificationEvidence: 'Neither @ZenivoraUpdate nor @ZenivoraCommunity confirmed joined.',
      safeToCountAsVerified: false,
      manualInvestigationNeeded: false
    },
    reverificationRequired: {
      count: 0,
      verificationEvidence: 'Previously verified referral awaiting renewed membership confirmation in both chats.',
      safeToCountAsVerified: false,
      manualInvestigationNeeded: false
    },
    suspendedOrFlagged: {
      count: 0,
      verificationEvidence: 'Account suspended or referral held/rejected by anti-fraud or admin review.',
      safeToCountAsVerified: false,
      manualInvestigationNeeded: true
    },
    invalidCircularSelfOrOrphan: {
      count: 0,
      verificationEvidence: 'Self-referral, circular chain, invalid referrer ID, or missing parent/child record.',
      safeToCountAsVerified: false,
      manualInvestigationNeeded: true
    },
    inconsistentParentChild: {
      count: 0,
      verificationEvidence: 'Parent referral mirror entry disagrees with child canonical referral record (owner or verification status mismatch).',
      safeToCountAsVerified: false,
      manualInvestigationNeeded: true
    }
  };

  const financialRiskSummary = {
    missingMandatoryTasksCount: 0,
    missingTelegramStatusCount: 0,
    uncertainAdminApprovedCount: 0,
    uncertainNotConfirmedStatusCount: 0,
    parentEntryOnlyCount: 0,
    uncertainWithCommissionEligible: 0,
    uncertainActiveCommissionEligible: 0,
    uncertainWithPackAwarded: 0,
    uncertainWithQualifyingDeposit: 0,
    pendingWithPackAwarded: 0,
    pendingWithCommissionEligible: 0,
    countMismatchUsers: 0,
    commissionMismatchUsers: 0
  };

  const seenOrphanPairs = new Set();
  for (const [uid, user] of graph.usersById.entries()) {
    const rd = user?.referralData && typeof user.referralData === 'object' ? user.referralData : {};
    const sec = user?.security && typeof user.security === 'object' ? user.security : {};
    const refId = cleanReferralUserId(rd.referredBy);
    const parentEntries = Array.isArray(rd.referrals) ? rd.referrals : [];

    // Check parent-owned mirror entries for orphans & cross-parent/status inconsistencies
    for (const rawEntry of parentEntries) {
      const entryObj = rawEntry && typeof rawEntry === 'object' ? rawEntry : null;
      const cid = cleanReferralUserId(entryObj ? entryObj.userId : rawEntry);
      if (!isValidNumericUserId(cid)) continue;
      if (cid === uid) {
        const pk = `self:${uid}`;
        if (!seenOrphanPairs.has(pk)) {
          seenOrphanPairs.add(pk);
          categories.invalidCircularSelfOrOrphan.count += 1;
        }
        continue;
      }
      const childUser = graph.usersById.get(cid);
      if (!childUser) {
        const pk = `orphan_child:${uid}:${cid}`;
        if (!seenOrphanPairs.has(pk)) {
          seenOrphanPairs.add(pk);
          categories.invalidCircularSelfOrOrphan.count += 1;
          if (entryObj && (entryObj.verified === true || Number(entryObj.verifiedAt) > 0 || entryObj.packAwarded === true)) {
            financialRiskSummary.parentEntryOnlyCount += 1;
          }
        }
        continue;
      }
      const childRefBy = cleanReferralUserId(childUser?.referralData?.referredBy);
      if (childRefBy !== uid) {
        categories.inconsistentParentChild.count += 1;
        continue;
      }
      if (entryObj && typeof entryObj.verified === 'boolean' && Boolean(childUser?.referralData?.verified) !== entryObj.verified) {
        categories.inconsistentParentChild.count += 1;
      }
    }

    if (!rd.referredBy) continue;

    if (!isValidNumericUserId(refId) || refId === uid || !graph.usersById.has(refId)) {
      categories.invalidCircularSelfOrOrphan.count += 1;
      continue;
    }
    if (hasCircularReferralAncestor(refId, uid, (id) => graph.usersById.get(cleanReferralUserId(id)))) {
      categories.invalidCircularSelfOrOrphan.count += 1;
      continue;
    }

    const rdStatus = typeof rd.status === 'string' ? rd.status.trim().toLowerCase() : '';
    const isFlaggedOrSuspended = Boolean(
      user.status === 'suspended' ||
      rd.fake === true ||
      sec.telegramIsBot === true ||
      rdStatus === 'rejected_risk' ||
      rdStatus === 'rejected' ||
      rdStatus === 'flagged_high_risk' ||
      rdStatus === 'on_hold' ||
      rdStatus === 'suspicious' ||
      ((rd.blockedByRisk === true || sec.blockedByRisk === true) && rd.riskOverriddenByAdmin !== true)
    );
    if (isFlaggedOrSuspended) {
      categories.suspendedOrFlagged.count += 1;
      continue;
    }

    const mt = rd.mandatoryTasks && typeof rd.mandatoryTasks === 'object' ? rd.mandatoryTasks : {};
    const chSaved = mt.channel && typeof mt.channel === 'object' ? mt.channel : {};
    const grSaved = mt.group && typeof mt.group === 'object' ? mt.group : {};
    const chConfirmed = hasConfirmedTelegramJoin(chSaved);
    const grConfirmed = hasConfirmedTelegramJoin(grSaved);
    const hasAdminApprovedTag =
      (typeof chSaved.telegramStatus === 'string' && chSaved.telegramStatus.trim().toLowerCase() === 'admin_approved') ||
      (typeof grSaved.telegramStatus === 'string' && grSaved.telegramStatus.trim().toLowerCase() === 'admin_approved');

    const revRequired = Boolean(
      rdStatus === 'reverification_required' ||
      (rd.commissionEligible === false && Number(rd.membershipRevokedAt) > 0)
    );
    if (revRequired) {
      categories.reverificationRequired.count += 1;
      continue;
    }

    const markedVerified = Boolean(rd.verified === true || Number(rd.verifiedAt) > 0);
    if (markedVerified) {
      if (chConfirmed && grConfirmed && !hasAdminApprovedTag) {
        categories.verifiedBothConfirmed.count += 1;
      } else {
        categories.verifiedMembershipUnavailable.count += 1;
        const legacyInfo = classifyLegacyReferralEvidence(user);
        if (legacyInfo.reason === 'missing_mandatory_tasks') {
          financialRiskSummary.missingMandatoryTasksCount += 1;
        } else if (legacyInfo.reason === 'missing_telegram_status') {
          financialRiskSummary.missingTelegramStatusCount += 1;
        } else if (legacyInfo.reason === 'admin_approved_tag') {
          financialRiskSummary.uncertainAdminApprovedCount += 1;
        } else {
          financialRiskSummary.uncertainNotConfirmedStatusCount += 1;
        }
        if (rd.commissionEligible !== false) financialRiskSummary.uncertainWithCommissionEligible += 1;
        if (isReferralCommissionEligible(refId, user)) financialRiskSummary.uncertainActiveCommissionEligible += 1;
        if (rd.packAwarded === true || rd.giftPackAwarded === true) financialRiskSummary.uncertainWithPackAwarded += 1;
        if (hasQualifyingDeposit(user, minDeposit)) financialRiskSummary.uncertainWithQualifyingDeposit += 1;
      }
      continue;
    }

    if (rd.packAwarded === true || rd.giftPackAwarded === true) {
      financialRiskSummary.pendingWithPackAwarded += 1;
    }
    if (rd.commissionEligible === true) {
      financialRiskSummary.pendingWithCommissionEligible += 1;
    }
    if (chConfirmed && !grConfirmed) {
      categories.pendingChannelOnly.count += 1;
    } else if (!chConfirmed && grConfirmed) {
      categories.pendingGroupOnly.count += 1;
    } else {
      categories.pendingNeitherJoined.count += 1;
    }
  }

  const integrityAudit = auditReferralRecords(users, config);
  financialRiskSummary.countMismatchUsers = integrityAudit.countMismatches.length;
  financialRiskSummary.commissionMismatchUsers = integrityAudit.commissionMismatches.length;

  return {
    ok: true,
    readOnly: true,
    totalUsersInspected: graph.usersById.size,
    categories,
    financialRiskSummary,
    integrityCounts: {
      selfReferrals: integrityAudit.selfReferrals.length,
      circularUsers: integrityAudit.circularUsers.length,
      parentConflicts: integrityAudit.parentConflicts.length,
      countMismatches: integrityAudit.countMismatches.length,
      commissionMismatches: integrityAudit.commissionMismatches.length
    }
  };
}

