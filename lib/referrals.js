import { roundUsd, roundBalanceUsd, calculateUserBalances } from './balances.js';

export const DEFAULT_REFERRAL_RATES = Object.freeze({
  level1: 10,
  level2: 3,
  level3: 2,
  level4: 1,
  level5: 1
});

export const MAX_REFERRAL_LEVELS = 5;
export const MIN_QUALIFYING_DEPOSIT_USDT = 3.00;
export const QUALIFIED_DEPOSIT_STATUSES = Object.freeze(['Locked (120h)', 'Completed']);
export const FREE_LIFETIME_WITHDRAWAL_LIMIT = 3;
export const LIFETIME_WITHDRAWAL_COUNTED_STATUSES = Object.freeze(['Pending', 'Approved', 'Paid']);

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
 * - Each milestone (`task_ref_50`: $0.50, `task_ref_100`: $1.00) can be counted at most once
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
 * referral milestone rewards in canonical task order (`task_ref_50`, `task_ref_100`).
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
    const entryMeta = typeof rawEntry === 'object' ? rawEntry : null;
    const childId = entryMeta
      ? cleanReferralUserId(entryMeta.userId)
      : cleanReferralUserId(rawEntry);
    if (!isValidNumericUserId(childId) || seen.has(childId)) continue;
    seen.add(childId);

    const childUser = lookupUserFn(childId);
    if (!childUser || typeof childUser !== 'object') continue;
    if (!isReferralVerified(cleanParentId, childUser, entryMeta)) continue;
    if (hasQualifyingDeposit(childUser, minAmount)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates whether a user is allowed to submit a withdrawal:
 * - Unlocked (unlimited withdrawals) if EITHER:
 *   1. The user personally completed >= 1 successful credited deposit >= $3.00 USDT; OR
 *   2. At least 1 verified direct Level-1 referral completed >= 1 successful credited deposit >= $3.00 USDT.
 * - Otherwise (free-only with no qualifying direct L1 deposit):
 *   - Up to 3 lifetime free withdrawal opportunities (never reset daily/monthly).
 *   - Confirmed referral milestone rewards (`task_ref_50`: $0.50, `task_ref_100`: $1.00)
 *     remain independently withdrawable for the lifetime of the account and do NOT
 *     consume the 3 free-only withdrawal opportunities.
 * Level-2 to Level-5 referrals NEVER unlock withdrawal eligibility.
 */
export function getWithdrawalEligibility(userState, globalWithdrawals = null, minDeposit = MIN_QUALIFYING_DEPOSIT_USDT, options = {}) {
  const qualified = hasQualifyingDeposit(userState, minDeposit);
  const usedLifetimeWithdrawals = countActiveLifetimeWithdrawals(userState, globalWithdrawals);
  const usedFreeWithdrawals = countActiveFreeWithdrawals(userState, globalWithdrawals);
  const milestoneAccounting = getMilestoneRewardWithdrawalAccounting(userState, globalWithdrawals);
  const milestoneFields = {
    milestoneRewardEarned: milestoneAccounting.earnedMilestoneTotal,
    milestoneRewardUsedTotal: milestoneAccounting.consumedMilestoneTotal,
    milestoneRewardRemaining: milestoneAccounting.remainingMilestoneTotal,
    milestoneRewardWithdrawable: milestoneAccounting.withdrawableMilestoneBalance,
    milestoneRewardBreakdown: milestoneAccounting.remainingByTask
  };

  if (qualified) {
    return {
      hasQualifiedDeposit: true,
      hasQualifiedDirectReferralDeposit: Boolean(options?.hasQualifiedDirectReferralDeposit),
      withdrawalUnlocked: true,
      withdrawalUnlockSource: 'personal_deposit',
      withdrawalLimit: null,
      usedLifetimeWithdrawals,
      usedFreeWithdrawals,
      remainingFreeWithdrawals: null,
      canWithdraw: true,
      reason: 'UNLIMITED_DEPOSITED_USER',
      ...milestoneFields
    };
  }

  const directRefQualified = typeof options?.hasQualifiedDirectReferralDeposit === 'boolean'
    ? options.hasQualifiedDirectReferralDeposit
    : (typeof options?.lookupUser === 'function'
        ? hasDirectReferralQualifyingDeposit(userState, options.lookupUser, minDeposit)
        : false);

  if (directRefQualified) {
    return {
      hasQualifiedDeposit: false,
      hasQualifiedDirectReferralDeposit: true,
      withdrawalUnlocked: true,
      withdrawalUnlockSource: 'direct_referral_deposit',
      withdrawalLimit: null,
      usedLifetimeWithdrawals,
      usedFreeWithdrawals,
      remainingFreeWithdrawals: null,
      canWithdraw: true,
      reason: 'UNLIMITED_DIRECT_REFERRAL_DEPOSIT',
      ...milestoneFields
    };
  }

  const remainingFreeWithdrawals = Math.max(0, FREE_LIFETIME_WITHDRAWAL_LIMIT - usedFreeWithdrawals);
  const hasFreeAllowance = usedFreeWithdrawals < FREE_LIFETIME_WITHDRAWAL_LIMIT;
  const hasMilestoneWithdrawable = milestoneAccounting.withdrawableMilestoneBalance > 0;
  const canWithdraw = hasFreeAllowance || hasMilestoneWithdrawable;
  return {
    hasQualifiedDeposit: false,
    hasQualifiedDirectReferralDeposit: false,
    withdrawalUnlocked: false,
    withdrawalUnlockSource: null,
    withdrawalLimit: FREE_LIFETIME_WITHDRAWAL_LIMIT,
    usedLifetimeWithdrawals,
    usedFreeWithdrawals,
    remainingFreeWithdrawals,
    canWithdraw,
    reason: hasFreeAllowance
      ? 'FREE_LIFETIME_WITHDRAWAL_AVAILABLE'
      : (hasMilestoneWithdrawable ? 'MILESTONE_REWARD_WITHDRAWAL_AVAILABLE' : 'FREE_WITHDRAWAL_LIMIT_REACHED'),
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
        telegramStatus: rawStatus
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

/**
 * Determines whether a referral edge (parentId -> childNode/entry) represents
 * a genuine verified referral (active non-suspended account, valid attribution,
 * mandatory tasks verified where present, not pending/unverified/fake/duplicate/self).
 */
export function isReferralVerified(parentId, childUser, entryMeta = null) {
  const cleanParent = cleanReferralUserId(parentId);
  const cleanChild = cleanReferralUserId(childUser?.userId || entryMeta?.userId);
  if (!isValidNumericUserId(cleanParent) || !isValidNumericUserId(cleanChild)) return false;
  if (cleanParent === cleanChild) return false;

  if (childUser && childUser.status === 'suspended') return false;
  if (entryMeta && typeof entryMeta === 'object') {
    if (entryMeta.verified === false || entryMeta.rejected === true || entryMeta.fake === true) {
      return false;
    }
    if (typeof entryMeta.status === 'string' && /^(unverified|pending|rejected|rejected_risk|flagged_high_risk|on_hold|suspicious|fake|suspended|reverification_required)$/i.test(entryMeta.status.trim())) {
      return false;
    }
  }

  if (childUser) {
    const rd = childUser.referralData && typeof childUser.referralData === 'object' ? childUser.referralData : {};
    if (rd.verified === false || rd.fake === true) return false;
    if (rd.blockedByRisk === true && rd.riskOverriddenByAdmin !== true) return false;
    if (typeof rd.status === 'string' && /^(unverified|pending|rejected|rejected_risk|flagged_high_risk|on_hold|suspicious|fake|suspended|reverification_required)$/i.test(rd.status.trim())) {
      return false;
    }
    const sec = childUser.security && typeof childUser.security === 'object' ? childUser.security : {};
    if (sec.blockedByRisk === true && rd.riskOverriddenByAdmin !== true) return false;
    const childParent = cleanReferralUserId(rd.referredBy);
    if (!childParent || childParent !== cleanParent) return false;

    if (rd.mandatoryTasks && typeof rd.mandatoryTasks === 'object') {
      const chVerified = rd.mandatoryTasks.channel?.verified === true;
      const grVerified = rd.mandatoryTasks.group?.verified === true;
      if (!chVerified || !grVerified) {
        return false;
      }
    }

    return Boolean(
      rd.verified === true ||
      Number(rd.verifiedAt) > 0 ||
      (entryMeta && typeof entryMeta === 'object' && (
        Number(entryMeta.verifiedAt) > 0 ||
        entryMeta.packAwarded === true ||
        entryMeta.verified === true
      ))
    );
  }

  // Fallback when child exists only as a referral entry inside parent's referralData.referrals
  if (entryMeta && typeof entryMeta === 'object') {
    return Boolean(
      Number(entryMeta.verifiedAt) > 0 ||
      entryMeta.packAwarded === true ||
      entryMeta.verified === true
    );
  }

  return false;
}

/**
 * Checks live 5-level commission eligibility.
 * Preserves historical verified referral records if a member leaves later,
 * while pausing future commissions until re-verified.
 */
export function isReferralCommissionEligible(parentId, childUser, entryMeta = null) {
  if (!isReferralVerified(parentId, childUser, entryMeta)) return false;
  if (!childUser) return true;

  const rd = childUser.referralData && typeof childUser.referralData === 'object' ? childUser.referralData : {};
  if (rd.commissionEligible === false) return false;
  if (Number(rd.membershipRevokedAt) > 0) return false;
  if (typeof rd.status === 'string' && rd.status.trim().toLowerCase() === 'reverification_required') {
    return false;
  }
  if (rd.mandatoryTasks && typeof rd.mandatoryTasks === 'object') {
    if (rd.mandatoryTasks.channel?.joined === false || rd.mandatoryTasks.group?.joined === false) {
      return false;
    }
  }
  return true;
}

const LIVE_TELEGRAM_JOIN_STATUS_RE = /^(creator|administrator|member|restricted)$/i;

export function hasConfirmedTelegramJoin(record) {
  if (!record || typeof record !== 'object') return false;
  if (record.joined !== true || record.status === 'not_joined') return false;
  const tgStatus = typeof record.telegramStatus === 'string' ? record.telegramStatus.trim() : '';
  return LIVE_TELEGRAM_JOIN_STATUS_RE.test(tgStatus);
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
export function isReferralAdminOrRiskHeld(state) {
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

  if (!state.referralData || typeof state.referralData !== 'object') {
    state.referralData = { referredBy: null, referrals: [] };
  }
  if (!state.referralData.mandatoryTasks || typeof state.referralData.mandatoryTasks !== 'object') {
    state.referralData.mandatoryTasks = {};
  }

  const rd = state.referralData;
  const chJoined = ch.joined === true;
  const grJoined = gr.joined === true;
  const hasRef = isValidNumericUserId(rd.referredBy);
  const prevRefVerified = Boolean(hasRef && (rd.verified === true || Number(rd.verifiedAt) > 0));
  const adminOrRiskHeld = isReferralAdminOrRiskHeld(state);

  const prevCh = rd.mandatoryTasks.channel || {};
  const prevGr = rd.mandatoryTasks.group || {};
  const prevRdStatus = rd.status;
  const prevRdVerified = rd.verified;
  const prevRdCommEligible = rd.commissionEligible;
  const prevRevokedAt = rd.membershipRevokedAt || null;

  let restored = false;
  let revoked = false;

  // Recover previously verified referrals that were placed in reverification_required
  // once BOTH mandatory Telegram memberships are authoritatively confirmed active again.
  if (hasRef && chJoined && grJoined && prevRefVerified && !adminOrRiskHeld) {
    const canRestore =
      rd.status === 'reverification_required' ||
      (rd.verified !== true && Number(rd.verifiedAt) > 0 && rd.status !== 'pending') ||
      (rd.commissionEligible === false && Number(rd.membershipRevokedAt) > 0);
    if (canRestore) {
      rd.verified = true;
      rd.status = 'verified';
      rd.commissionEligible = true;
      rd.membershipRevokedAt = null;
      if (!Number(rd.verifiedAt)) rd.verifiedAt = now;
      restored = true;
    }
  }

  const effectiveRefVerified = Boolean(
    hasRef &&
    !adminOrRiskHeld &&
    rd.status !== 'reverification_required' &&
    rd.verified === true
  );
  const nextChStatus = chJoined ? ((hasRef && !effectiveRefVerified) ? 'joined' : 'verified') : 'not_joined';
  const nextChVerified = chJoined ? (hasRef ? effectiveRefVerified : true) : false;
  const nextChTgStatus = ch.telegramStatus || (chJoined ? 'member' : 'left');
  const nextGrStatus = grJoined ? ((hasRef && !effectiveRefVerified) ? 'joined' : 'verified') : 'not_joined';
  const nextGrVerified = grJoined ? (hasRef ? effectiveRefVerified : true) : false;
  const nextGrTgStatus = gr.telegramStatus || (grJoined ? 'member' : 'left');

  rd.mandatoryTasks.channel = {
    ...prevCh,
    status: nextChStatus,
    joined: chJoined,
    verified: nextChVerified,
    telegramStatus: nextChTgStatus,
    checkedAt: now
  };
  rd.mandatoryTasks.group = {
    ...prevGr,
    status: nextGrStatus,
    joined: grJoined,
    verified: nextGrVerified,
    telegramStatus: nextGrTgStatus,
    checkedAt: now
  };

  if (hasRef && (!chJoined || !grJoined)) {
    if (prevRefVerified) {
      if (!adminOrRiskHeld) {
        rd.status = 'reverification_required';
      }
      rd.commissionEligible = false;
      rd.membershipRevokedAt = rd.membershipRevokedAt || now;
      revoked = true;
    } else if (rd.status !== 'rejected_risk' && rd.status !== 'flagged_high_risk' && rd.status !== 'on_hold') {
      rd.verified = false;
      rd.commissionEligible = false;
    }
  }

  const changed =
    prevCh.status !== nextChStatus || prevCh.joined !== chJoined || prevCh.verified !== nextChVerified || prevCh.telegramStatus !== nextChTgStatus ||
    prevGr.status !== nextGrStatus || prevGr.joined !== grJoined || prevGr.verified !== nextGrVerified || prevGr.telegramStatus !== nextGrTgStatus ||
    prevRdStatus !== rd.status || prevRdVerified !== rd.verified || prevRdCommEligible !== rd.commissionEligible ||
    (prevRevokedAt || null) !== (rd.membershipRevokedAt || null);

  return { changed, restored, revoked, skipped: false };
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
  const effectiveStatus = !hasReferrer
    ? 'none'
    : (isVerified
        ? 'verified'
        : (blockedByRisk
            ? (rd.status === 'rejected_risk' ? 'rejected_risk' : 'flagged_high_risk')
            : (revRequired ? 'reverification_required' : 'pending')));
  const statusLabel = effectiveStatus === 'verified'
    ? 'Verified'
    : (effectiveStatus === 'rejected_risk'
        ? 'Rejected'
        : (effectiveStatus === 'flagged_high_risk' || effectiveStatus === 'on_hold'
            ? 'On Hold'
            : (effectiveStatus === 'reverification_required'
                ? 'Re-verify'
                : (effectiveStatus === 'none' ? 'None' : 'Pending'))));

  return {
    hasReferrer,
    pending: isPending,
    verified: isVerified,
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
    const matchingEntry = parentEntries.find((entry) => {
      const eid = typeof entry === 'string' || typeof entry === 'number'
        ? cleanReferralUserId(entry)
        : cleanReferralUserId(entry?.userId);
      return eid === uid;
    });
    const entryObj = matchingEntry && typeof matchingEntry === 'object' ? matchingEntry : null;
    const referredAt = Number(user?.referralData?.referredAt) || Number(entryObj?.referredAt) || Number(user?.createdAt) || Number(entryObj?.verifiedAt) || 0;
    const verifiedAt = Number(entryObj?.verifiedAt) || Number(user?.referralData?.verifiedAt) || 0;
    const joinedAt = verifiedAt || referredAt || Number(user?.createdAt) || 0;
    const verified = isReferralVerified(parentId, user, entryObj);
    ensureParentBucket(parentId).set(uid, {
      childId: uid,
      childUser: user,
      entryMeta: entryObj,
      referredAt,
      verifiedAt,
      joinedAt,
      verified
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
      bucket.set(childId, {
        childId,
        childUser,
        entryMeta: entryObj,
        referredAt,
        verifiedAt,
        joinedAt,
        verified
      });
    }
  }

  return { usersById, childrenByParent };
}

function resolveReferralHistoryStatus(edge) {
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
          status: statusMeta.status,
          statusLabel: statusMeta.statusLabel
        };

        allLevels[lvl].push(record);
        if (edge.verified) {
          levels[lvl].push({
            ...record,
            joinedAt: edge.joinedAt || null,
            verified: true,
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

  // Permanent direct L1 referral history (ALL statuses, deduplicated by childId)
  const directHistory = allLevels[1];

  let totalVerifiedReferrals = 0;
  let totalHistoryReferrals = 0;
  for (let lvl = 1; lvl <= maxLevels; lvl++) {
    totalVerifiedReferrals += levels[lvl].length;
    totalHistoryReferrals += allLevels[lvl].length;
  }

  const verifiedDirectReferrals = levels[1].length;
  const totalDirectHistoryReferrals = directHistory.length;
  const totalPendingDirectReferrals = directHistory.filter(m => !m.verified).length;
  const totalPendingReferrals = Math.max(0, totalHistoryReferrals - totalVerifiedReferrals);
  const lifetimeTotalReferrals = totalHistoryReferrals;

  return {
    userId: cleanRoot,
    levels,
    allLevels,
    directHistory,
    totalReferrals: totalVerifiedReferrals,
    totalVerifiedReferrals,
    directReferrals: verifiedDirectReferrals,
    verifiedDirectReferrals,
    totalPendingDirectReferrals,
    totalPendingReferrals,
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
    const item = {
      level: lvl,
      name: `Level ${lvl}`,
      rate: ledger.rates[`level${lvl}`],
      totalMembers: members.length,
      verifiedMembers,
      totalHistoryMembers: allMembers.length,
      pendingMembers,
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
      lifetimeTotalReferrals: tree.lifetimeTotalReferrals,
      lifetimeDirectReferrals: tree.totalDirectHistoryReferrals,
      totalDirectHistoryReferrals: tree.totalDirectHistoryReferrals,
      totalPendingDirectReferrals: tree.totalPendingDirectReferrals,
      totalPendingReferrals: tree.totalPendingReferrals ?? tree.totalPendingDirectReferrals,
      totalHistoryReferrals: tree.totalHistoryReferrals ?? tree.lifetimeTotalReferrals,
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
 * When `includePending` is true on Level 1, returns permanent direct history
 * (verified, pending, and re-verification required) without dropping unverified members.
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
  const graph = options.graph || buildReferralGraph(allUsers);
  const tree = buildReferralTreeForUser(cleanUid, graph, MAX_REFERRAL_LEVELS);
  const rates = normalizeReferralRates(options.config?.referralRates);

  const levelMembers = includePending
    ? (tree.allLevels?.[levelNum] || (levelNum === 1 ? (tree.directHistory || []) : (tree.levels[levelNum] || [])))
    : (tree.levels[levelNum] || []);
  const total = levelMembers.length;
  const verifiedMembers = levelMembers.filter(m => m.verified).length;
  const pendingMembers = includePending ? levelMembers.filter(m => !m.verified).length : 0;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const safePage = Math.min(page, totalPages);
  const slice = levelMembers.slice((safePage - 1) * limit, safePage * limit).map(sanitizeMemberRecord);

  return {
    ok: true,
    success: true,
    level: levelNum,
    name: `Level ${levelNum}`,
    rate: rates[`level${levelNum}`],
    includePending,
    totalMembers: total,
    verifiedMembers,
    pendingMembers,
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
    const matchingEntry = parentEntries.find((entry) => {
      const eid = typeof entry === 'string' || typeof entry === 'number'
        ? cleanReferralUserId(entry)
        : cleanReferralUserId(entry?.userId);
      return eid === childId;
    });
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
    if (storedTotal !== tree.verifiedDirectReferrals && storedTotal !== tree.directReferrals) {
      countMismatches.push({
        userId: uid,
        storedTotalReferrals: storedTotal,
        directReferrals: tree.directReferrals,
        verifiedDirectReferrals: tree.verifiedDirectReferrals,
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
    reward: 0.50,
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
    reward: 1.00,
    requiredCount: 100,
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

const STRICT_EXCLUDED_REFERRAL_STATUS_RE = /^(unverified|pending|rejected|rejected_risk|flagged_high_risk|on_hold|suspicious|fake|suspended|reverification_required)$/i;

/**
 * Counts strictly verified Level-1 direct referrals for milestone task rewards.
 * Rules:
 * - Only direct Level-1 children (never L2-L5).
 * - Child user record must exist (no deleted/orphan entries).
 * - Deduplicated by numeric child user ID; self-referrals excluded.
 * - Canonical ownership: child.referralData.referredBy === parentUserId.
 * - Not suspended, bot, fake, rejected, pending, on_hold, or blocked by risk (unless admin overridden).
 * - Both mandatory Telegram destinations (@ZenivoraUpdate and @ZenivoraCommunity) must be confirmed joined.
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
  const entryMetaByChild = new Map();
  const parentEntries = parentUser?.referralData?.referrals;
  if (Array.isArray(parentEntries)) {
    for (const entry of parentEntries) {
      if (!entry || typeof entry !== 'object') continue;
      const cid = cleanReferralUserId(entry.userId);
      if (!isValidNumericUserId(cid) || cid === cleanParent) continue;
      if (!entryMetaByChild.has(cid)) {
        entryMetaByChild.set(cid, entry);
      }
    }
  }

  const verifiedDirectIds = new Set();
  for (const [childId, childUser] of usersById.entries()) {
    if (childId === cleanParent) continue;
    if (childUser.status === 'suspended') continue;

    const sec = childUser.security && typeof childUser.security === 'object' ? childUser.security : {};
    if (sec.telegramIsBot === true) continue;

    const rd = childUser.referralData && typeof childUser.referralData === 'object' ? childUser.referralData : {};
    if (cleanReferralUserId(rd.referredBy) !== cleanParent) continue;

    const entryMeta = entryMetaByChild.get(childId) || null;
    if (entryMeta) {
      if (entryMeta.verified === false || entryMeta.rejected === true || entryMeta.fake === true) continue;
      if (typeof entryMeta.status === 'string' && STRICT_EXCLUDED_REFERRAL_STATUS_RE.test(entryMeta.status.trim())) continue;
    }

    if (rd.verified !== true) continue;
    if (rd.fake === true) continue;
    if (rd.blockedByRisk === true && rd.riskOverriddenByAdmin !== true) continue;
    if (sec.blockedByRisk === true && rd.riskOverriddenByAdmin !== true) continue;
    if (typeof rd.status === 'string' && STRICT_EXCLUDED_REFERRAL_STATUS_RE.test(rd.status.trim())) continue;

    const mt = rd.mandatoryTasks && typeof rd.mandatoryTasks === 'object' ? rd.mandatoryTasks : {};
    if (hasConfirmedTelegramJoin(mt.channel) !== true) continue;
    if (hasConfirmedTelegramJoin(mt.group) !== true) continue;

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
