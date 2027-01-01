import express from 'express';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import zlib from 'zlib';
import { fileURLToPath } from 'url';
import {
  roundUsd,
  roundBalanceUsd,
  toMicroUsd,
  fromMicroUsd,
  addBalanceUsd,
  getActiveLockedDepositsList,
  unlockMatureDepositsSync,
  validateWithdrawalRequestAmount,
  calculateUserBalances
} from './lib/balances.js';
import {
  DEFAULT_NEW_YEAR_CAMPAIGN_CONFIG,
  normalizeNewYearCampaignConfig,
  hasCampaignStarted,
  isCampaignWindowActive,
  isCampaignExpired,
  validateAdminCampaignUpdate,
  resolveAtomicCampaignActivation,
  normalizeCampaignBonuses,
  evaluateBonusForCreditedDeposit,
  syncCampaignBonusMiningState,
  reverseCampaignBonusForDeposit,
  buildPublicNewYearCampaignPayload,
  maskUserIdForCampaignAdmin
} from './lib/new-year-campaign.js';
import {
  DEFAULT_MINING_TIERS,
  calculateFreeMiningAccrual,
  calculateDepositMiningSnapshot,
  syncDepositMiningState,
  claimUnifiedDailyMining,
  applyWithdrawalPrincipalReduction,
  restoreWithdrawalPrincipalReductions,
  reconcileDepositPrincipalsWithBalances,
  migrateSingleMiningPackageForUser,
  migrateBalanceBasedMiningForUser
} from './lib/mining.js';
import {
  DAILY_GIFT_PACK_LIMIT,
  DAILY_DEPOSIT_BONUS_PACKS,
  MYSTERY_PACK_COLORS,
  DEFAULT_GIFT_PACK_CONFIG,
  validateGiftPackConfig,
  normalizeGiftPackConfig,
  getPackColorForSequence,
  normalizeGiftPackState,
  ensureWelcomePackGranted,
  ensureDailyDepositGiftPackBonus,
  getGiftPackStatus,
  recordPendingReferralAttribution,
  verifyAndCreditReferral,
  verifyMandatoryReferralMembership,
  openUserGiftPack,
  claimUserGiftPackReward,
  adminResolveFlaggedReferral,
  LIVE_GIFT_ACTIVITY_LIMIT,
  buildLiveGiftActivity
} from './lib/gifts.js';
import {
  cleanReferralUserId,
  resolveMandatoryReferralDestinations,
  evaluateTelegramChatMemberResponse,
  hasConfirmedTelegramJoin,
  hasAuthoritativeMandatoryMemberships,
  syncMandatoryTasksFromVerifiedTasks,
  getReferralVerificationStatusPayload,
  buildReferralGraph,
  buildReferralTreeForUser,
  buildReferralDashboardPayload,
  buildReferralMembersPagePayload,
  creditReferralCommissionsForTransaction,
  resolveHeldCommission,
  authorizeReferralCaller,
  hasCircularReferralAncestor,
  hasQualifyingDeposit,
  hasQualifyingPersonalLegacyDeposit,
  hasQualifyingCampaignDeposit,
  NY_WITHDRAWAL_MIN_DEPOSIT_USDT,
  POLICY_REFUND_REASON,
  POLICY_REFUND_MIGRATION_ID,
  NY_WITHDRAWAL_LOCK_MESSAGE,
  NY_WITHDRAWAL_LOCK_CTA,
  buildPendingWithdrawalRefundPlan,
  applyAtomicPolicyRefundToUserState,
  FREE_LIFETIME_WITHDRAWAL_LIMIT,
  getMilestoneRewardWithdrawalAccounting,
  allocateMilestoneWithdrawal,
  getWithdrawalEligibility,
  isFreeCommissionSource,
  REFERRAL_GIFT_LEASE_MS,
  createReferralGiftReservationRecord,
  createReferralGiftCompletedRecord,
  hasReferrerRecordedGiftAward,
  getReferralMilestoneTask,
  isReferralMilestoneTaskId,
  mergeReferralMilestoneTasks,
  countStrictVerifiedDirectReferrals,
  buildReferralMilestoneStatus,
  isReferralAdminOrRiskHeld,
  canRiskDowngradeVerifiedReferral,
  applyReferralMembershipCheckToState,
  syncAllReferralMirrorEntries,
  isValidNumericUserId,
  resolveReferralHistoryStatus,
  buildReferralVerificationAuditReport
} from './lib/referrals.js';
import {
  NY2027_BROADCAST_ID,
  NY2027_BROADCAST_STATUS_KEY,
  NY2027_BROADCAST_CAPTION,
  NY2027_BROADCAST_BANNER_PATH,
  NY2027_BROADCAST_BANNER_AISTUDIO_PATH,
  NY2027_BROADCAST_PREPARE_STEP_SIZE,
  collectEligibleBroadcastRecipients,
  createInitialBroadcastState,
  sanitizeBroadcastState,
  resolveBroadcastBannerUrls,
  buildBroadcastReplyMarkup,
  classifyTelegramBroadcastError,
  sanitizeTelegramBroadcastError
} from './lib/ny2027-broadcast.js';
import {
  SECURITY_STATE_KEY,
  CAPTCHA_SESSION_HEADER,
  DEFAULT_ANTI_FRAUD_CONFIG,
  isValidInitDataTimestamp,
  extractTrustedClientIp,
  normalizeClientDeviceId,
  computeHmacHexNode,
  computeSha256HexNode,
  normalizeSecurityStore,
  checkAndRecordIpRateLimit,
  linkAccountToSecurityBuckets,
  incrementFailedCaptchaCounters,
  appendSecurityAuditEvent,
  verifyTurnstileServerSide,
  createCaptchaSession,
  verifyCaptchaSession,
  recordUserDailyVerification,
  revokeUserDailyVerification,
  evaluateUserDailyVerification,
  assessReferralRisk,
  HARD_ABUSE_RISK_SIGNALS,
  collectTrustedRiskSignals,
  recordRewardClaimTimestamp,
  buildAdminAntiFraudSummary,
  isPreviewHostname,
  isKnownTurnstileTestSiteKey,
  isKnownTurnstileTestSecretKey
} from './lib/security.js';
import {
  escapeTelegramHtml,
  generateTransactionReferenceId,
  buildWithdrawChannelCaption,
  buildDepositChannelCaption,
  buildPrivateWithdrawDmMessage,
  buildPrivateDepositDmMessage,
  normalizeSpecialEventsList,
  validateSpecialEventPayload,
  getActiveSpecialEvents,
  WELCOME_START_CAPTION,
  buildStartWelcomeReplyMarkup,
  NOTIFY_RETRY_QUEUE_KEY,
  NOTIFY_KEY_PREFIX,
  MAX_NOTIFY_RETRY_ATTEMPTS,
  NOTIFY_SENDING_LEASE_MS,
  NOTIFY_BATCH_LIMIT_PER_RUN,
  resolveOfficialMiniAppUrl,
  normalizePrivateTelegramChatId,
  buildDailyProfitNotificationPayload,
  buildMysteryPackNotificationPayload,
  classifyTelegramDeliveryError,
  computeNotifyRetryDelayMs,
  evaluateDailyProfitNotificationEligibility
} from './lib/notifications.js';

// Load .env file automatically in Node.js 22 if present
try {
  if (typeof process.loadEnvFile === 'function') {
    process.loadEnvFile();
  }
} catch (e) {
  // Optional .env file
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 3000;

// CORS & Preflight middleware for Telegram Mini App / cross-origin webviews
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.header(
    'Access-Control-Allow-Headers',
    'Content-Type, Authorization, X-Requested-With, X-Admin-Secret, X-Telegram-Init-Data, X-Zenivora-User-Id, X-Zenivora-Device-Id, X-Zenivora-Captcha-Session, Cache-Control, Pragma'
  );
  if (req.method === 'OPTIONS') {
    return res.sendStatus(204);
  }
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use(express.static(__dirname));
app.get('/assets/withdraw-success-banner.png', async (req, res) => {
  try {
    const rawAmount = req.query?.amount;
    if (rawAmount !== undefined && rawAmount !== null && String(rawAmount).trim() !== '') {
      const parsedAmount = Number(rawAmount);
      if (Number.isFinite(parsedAmount) && parsedAmount >= 0) {
        const pngBuffer = await renderWithdrawSuccessBannerPng(parsedAmount);
        if (pngBuffer) {
          res.setHeader('Content-Type', 'image/png');
          res.setHeader('Cache-Control', 'no-store');
          return res.send(pngBuffer);
        }
      }
    }
    const publicBannerPath = path.join(__dirname, 'public', 'assets', 'withdraw-success-banner.png');
    if (fs.existsSync(publicBannerPath)) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(publicBannerPath);
    }
    const fallbackPng = await renderWithdrawSuccessBannerPng(null);
    if (!fallbackPng) {
      return res.status(404).json({ ok: false, error: 'ASSET_NOT_FOUND' });
    }
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(fallbackPng);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'BANNER_RENDER_ERROR' });
  }
});
app.get('/assets/withdraw-success-banner.jpg', (req, res) => {
  const publicBannerPath = path.join(__dirname, 'public', 'assets', 'withdraw-success-banner.jpg');
  if (!fs.existsSync(publicBannerPath)) {
    return res.status(404).json({ ok: false, error: 'ASSET_NOT_FOUND' });
  }
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(publicBannerPath);
});
app.get('/assets/deposit-success-banner.png', async (req, res) => {
  try {
    const rawAmount = req.query?.amount;
    if (rawAmount !== undefined && rawAmount !== null && String(rawAmount).trim() !== '') {
      const parsedAmount = Number(rawAmount);
      if (Number.isFinite(parsedAmount) && parsedAmount >= 0) {
        const pngBuffer = await renderDepositSuccessBannerPng(parsedAmount);
        if (pngBuffer) {
          res.setHeader('Content-Type', 'image/png');
          res.setHeader('Cache-Control', 'no-store');
          return res.send(pngBuffer);
        }
      }
    }
    const publicBannerPath = path.join(__dirname, 'public', 'assets', 'deposit-success-banner.png');
    if (fs.existsSync(publicBannerPath)) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(publicBannerPath);
    }
    const fallbackPng = await renderDepositSuccessBannerPng(null);
    if (!fallbackPng) {
      return res.status(404).json({ ok: false, error: 'ASSET_NOT_FOUND' });
    }
    res.setHeader('Content-Type', 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.send(fallbackPng);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'BANNER_RENDER_ERROR' });
  }
});
app.get('/assets/deposit-success-banner.jpg', (req, res) => {
  const publicBannerPath = path.join(__dirname, 'public', 'assets', 'deposit-success-banner.jpg');
  if (!fs.existsSync(publicBannerPath)) {
    return res.status(404).json({ ok: false, error: 'ASSET_NOT_FOUND' });
  }
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(publicBannerPath);
});

app.get('/assets/welcome-banner.jpg', (req, res) => {
  const publicBannerPath = path.join(__dirname, 'public', 'assets', 'welcome-banner.jpg');
  if (!fs.existsSync(publicBannerPath)) {
    return res.status(404).json({ ok: false, error: 'ASSET_NOT_FOUND' });
  }
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(publicBannerPath);
});

app.get('/assets/deposit-promo-banner.jpg', (req, res) => {
  const publicBannerPath = path.join(__dirname, 'public', 'assets', 'deposit-promo-banner.jpg');
  if (!fs.existsSync(publicBannerPath)) {
    return res.status(404).json({ ok: false, error: 'ASSET_NOT_FOUND' });
  }
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(publicBannerPath);
});

app.get('/assets/new-year-2027-banner.jpg', (req, res) => {
  const publicBannerPath = path.join(__dirname, 'public', 'assets', 'new-year-2027-banner.jpg');
  if (!fs.existsSync(publicBannerPath)) {
    return res.status(404).json({ ok: false, error: 'ASSET_NOT_FOUND' });
  }
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(publicBannerPath);
});

const NY_CAMPAIGN_LEDGER_KEY = 'zenivora:campaign:ny2027:ledger';
function getNewYearCampaignLedgerDisk() {
  const disk = loadDiskStore();
  const parsed = disk[NY_CAMPAIGN_LEDGER_KEY];
  if (!parsed || typeof parsed !== 'object') return { issuances: [], rejectedCount: 0, rejectedReasons: {} };
  return {
    issuances: Array.isArray(parsed.issuances) ? parsed.issuances : [],
    rejectedCount: Number(parsed.rejectedCount) || 0,
    rejectedReasons: parsed.rejectedReasons && typeof parsed.rejectedReasons === 'object' ? parsed.rejectedReasons : {}
  };
}
function recordNewYearCampaignLedgerDisk(event) {
  if (!event || typeof event !== 'object') return;
  const disk = loadDiskStore();
  const ledger = getNewYearCampaignLedgerDisk();
  if (event.kind === 'issued' && event.bonus) {
    const b = event.bonus;
    if (!ledger.issuances.some(x => x && x.id === b.id)) {
      ledger.issuances.unshift({
        id: b.id,
        campaignId: b.campaignId,
        userIdMasked: maskUserIdForCampaignAdmin(b.userId),
        sourceDepositId: b.sourceDepositId,
        sourceDepositAmount: b.sourceDepositAmount,
        bonusAmount: b.amount,
        grantedAt: b.grantedAt,
        unlockAt: b.unlockAt,
        status: b.status,
        dailyRate: b.dailyRate,
        tierName: b.tierName || null
      });
      if (ledger.issuances.length > 5000) ledger.issuances = ledger.issuances.slice(0, 5000);
    }
  } else if (event.kind === 'reversed' && event.bonus) {
    const idx = ledger.issuances.findIndex(x => x && x.id === event.bonus.id);
    if (idx >= 0) {
      ledger.issuances[idx] = { ...ledger.issuances[idx], status: 'Reversed', reversedAt: event.bonus.reversedAt, reversalReason: event.bonus.reversalReason };
    }
  } else if (event.kind === 'ineligible' && event.reason) {
    ledger.rejectedCount = (Number(ledger.rejectedCount) || 0) + 1;
    ledger.rejectedReasons[event.reason] = (Number(ledger.rejectedReasons[event.reason]) || 0) + 1;
  }
  disk[NY_CAMPAIGN_LEDGER_KEY] = ledger;
  writeDiskStore(disk);
}
function getCampaignRewardHistorySliceDisk(state, limit = 50) {
  const list = Array.isArray(state?.rewardHistory) ? state.rewardHistory : [];
  return list
    .filter(r => r && (r.type === 'campaign_deposit_bonus' || r.type === 'campaign_bonus_mining' || r.type === 'campaign_bonus_reversal'))
    .slice(-limit)
    .reverse();
}

// Default official Telegram tasks (used only for initial seed; never recreates removed tasks)
const INITIAL_TASKS = [
  {
    id: 'task_channel',
    title: 'Join Our Telegram Channel',
    description: 'Join the official update channel for news',
    reward: 0.01,
    url: 'https://t.me/ZenivoraUpdate',
    verificationType: 'telegram_channel',
    chatTarget: '@ZenivoraUpdate',
    enabled: true,
    createdAt: 1700000000000
  },
  {
    id: 'task_group',
    title: 'Join Our Telegram Group',
    description: 'Join our official community group chat',
    reward: 0.01,
    url: 'https://t.me/ZenivoraCommunity',
    verificationType: 'telegram_group',
    chatTarget: '@ZenivoraCommunity',
    enabled: true,
    createdAt: 1700000000001
  }
];

// DEFAULT_MINING_TIERS imported from ./lib/mining.js

const DEFAULT_REFERRAL_RATES = {
  level1: 10,
  level2: 5,
  level3: 3,
  level4: 2,
  level5: 1
};

const APP_CONFIG_KEY = 'zenivora:config:app';
const TASKS_CONFIG_KEY = 'zenivora:tasks:config';
const GIFTS_CONFIG_KEY = 'zenivora:gifts:config';
const AUDIT_LOG_KEY = 'zenivora:audit:logs';
const USER_INDEX_KEY = 'zenivora:users:index';

const DB_FILE = process.env.ZENIVORA_DB_FILE
  ? path.resolve(process.env.ZENIVORA_DB_FILE)
  : path.join(__dirname, 'user_store_db.json');

// Persistent user state store with disk backup
const userStore = new Map();
try {
  if (fs.existsSync(DB_FILE)) {
    const raw = fs.readFileSync(DB_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      Object.keys(parsed).forEach(uid => {
        userStore.set(uid, parsed[uid]);
      });
    }
  }
} catch (e) {
  console.warn('Could not load user_store_db.json:', e.message);
}

function getCanonicalUserKey(userId) {
  const cleanId = String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
  return `zenivora:user:${cleanId}`;
}

function cleanUserIdStr(userId) {
  return String(userId || '').trim().replace(/^tg_/, '').replace(/_tg$/, '');
}

function loadDiskStore() {
  if (fs.existsSync(DB_FILE)) {
    try {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      return JSON.parse(raw) || {};
    } catch (e) {
      console.warn('Could not read user_store_db.json:', e.message);
    }
  }
  return {};
}

const REF_GIFT_IDEMP_DIR = path.join(path.dirname(DB_FILE), '.zenivora_ref_gift_idemp');

function writeFileAtomicSync(targetPath, content) {
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'w', 0o600);
    const buf = Buffer.from(String(content), 'utf8');
    let offset = 0;
    while (offset < buf.length) {
      offset += fs.writeSync(fd, buf, offset, buf.length - offset);
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (_) {}
    throw err;
  }
}

function getReferralGiftMarkerPath(referredId) {
  const cleanId = cleanUserIdStr(referredId);
  if (!/^\d+$/.test(cleanId)) return null;
  return path.join(REF_GIFT_IDEMP_DIR, `ref_gift_${cleanId}.json`);
}

function readJsonMarkerSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return { exists: false, data: null };
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw || !raw.trim()) return { exists: true, data: null, partial: true };
    return { exists: true, data: JSON.parse(raw), partial: false };
  } catch (err) {
    return { exists: true, data: null, partial: true };
  }
}

function rollbackAwardedGiftPackOnReferrerDisk(referrerState, referredId, packsToRollback, removeAwardId = false) {
  const count = Math.max(0, Number(packsToRollback) || 0);
  if (!referrerState || count <= 0) return;
  referrerState.giftPacksAvailable = Math.max(0, (Number(referrerState.giftPacksAvailable) || 0) - count);
  if (referrerState.giftPackStats && typeof referrerState.giftPackStats === 'object') {
    referrerState.giftPackStats.totalAwarded = Math.max(0, (Number(referrerState.giftPackStats.totalAwarded) || 0) - count);
    if (removeAwardId && Array.isArray(referrerState.giftPackStats.awardedReferralIds)) {
      const target = cleanReferralUserId(referredId);
      referrerState.giftPackStats.awardedReferralIds = referrerState.giftPackStats.awardedReferralIds
        .filter(id => cleanReferralUserId(id) !== target);
    }
  }
}

function refreshReferrerTotalCountBestEffortDisk(referrerId) {
  try {
    const cleanRef = cleanUserIdStr(referrerId);
    if (!cleanRef || !/^\d+$/.test(cleanRef) || !userExistsInDisk(cleanRef)) return;
    const updatedUsers = listAllUsersFromDisk();
    const updatedTree = buildReferralTreeForUser(cleanRef, updatedUsers);
    const rState = getUserState(cleanRef);
    if (Number(rState.totalReferrals) !== updatedTree.totalVerifiedReferrals) {
      rState.totalReferrals = updatedTree.totalVerifiedReferrals;
      saveUserState(cleanRef, rState);
    }
  } catch (err) {
    console.warn('[Express referral totalReferrals refresh skipped]:', err?.message || err);
  }
}

/**
 * Single-host / shared-POSIX durable atomic coordinator for referral Gift Pack awards.
 * Uses OS-level O_CREAT | O_EXCL (`fs.openSync(..., 'wx')`) marker reservation plus
 * fsync + atomic temp-file rename for `reserved -> completed` transitions.
 * NOTE: POSIX exclusive file creation guarantees atomicity across processes sharing the
 * same POSIX filesystem; multi-host horizontal scaling requires PostgreSQL/D1/Redis.
 */
function awardReferralGiftAtomicallyDisk({
  referredId,
  referrerId,
  source = 'unknown',
  now = Date.now(),
  fallbackReferredState = null,
  mutate = null,
  afterPersist = null
}) {
  const cleanId = cleanUserIdStr(referredId);
  const cleanRefId = cleanUserIdStr(referrerId);
  const markerPath = getReferralGiftMarkerPath(cleanId);
  if (!markerPath) {
    return {
      ok: false,
      statusCode: 400,
      error: 'INVALID_USER_ID',
      message: 'Valid numeric Telegram user ID is required for atomic referral Gift Pack award.'
    };
  }

  if (!fs.existsSync(REF_GIFT_IDEMP_DIR)) {
    fs.mkdirSync(REF_GIFT_IDEMP_DIR, { recursive: true });
  }

  const inspectRewardAlreadyRecorded = () => {
    const freshReferred = userExistsInDisk(cleanId) ? getUserState(cleanId) : hydrateUserState(fallbackReferredState || {}, cleanId);
    const freshReferrer = (cleanRefId && /^\d+$/.test(cleanRefId) && userExistsInDisk(cleanRefId))
      ? getUserState(cleanRefId)
      : null;
    const rewardRecorded = Boolean(
      freshReferred?.referralData?.packAwarded === true ||
      freshReferred?.referralData?.giftPackAwarded === true ||
      hasReferrerRecordedGiftAward(freshReferrer, cleanId)
    );
    return { freshReferred, freshReferrer, rewardRecorded };
  };

  const tryCreateExclusiveMarker = (reservation) => {
    let fd = null;
    try {
      fd = fs.openSync(markerPath, 'wx', 0o600);
      const buf = Buffer.from(JSON.stringify(reservation, null, 2), 'utf8');
      let offset = 0;
      while (offset < buf.length) {
        offset += fs.writeSync(fd, buf, offset, buf.length - offset);
      }
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      return { created: true };
    } catch (err) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch (_) {}
      }
      if (err && err.code === 'EEXIST') {
        return { created: false, exists: true };
      }
      throw err;
    }
  };

  // Single-host / shared-POSIX-FS exclusive lock helper.
  // NOTE: POSIX O_CREAT|O_EXCL file locks are NOT multi-host atomic without PostgreSQL/D1/Redis.
  const opLockPath = `${markerPath}.op.lock`;
  const epochPath = `${markerPath}.epoch`;
  const withOpLock = (fn) => {
    let lockFd = null;
    try {
      lockFd = fs.openSync(opLockPath, 'wx', 0o600);
      return { locked: true, value: fn() };
    } catch (lockErr) {
      if (lockErr && lockErr.code === 'EEXIST') {
        return { locked: false, value: null };
      }
      throw lockErr;
    } finally {
      if (lockFd !== null) {
        try { fs.closeSync(lockFd); } catch (_) {}
        try { fs.unlinkSync(opLockPath); } catch (_) {}
      }
    }
  };
  const nextMarkerEpoch = (hintEpoch = 0) => {
    let prev = Math.max(0, Number(hintEpoch) || 0);
    try {
      if (fs.existsSync(epochPath)) {
        const parsed = parseInt(fs.readFileSync(epochPath, 'utf8').trim(), 10);
        if (Number.isFinite(parsed) && parsed > prev) prev = parsed;
      }
    } catch (_) {}
    const next = prev + 1;
    writeFileAtomicSync(epochPath, String(next));
    return next;
  };

  let claimToken = crypto.randomUUID();
  let claimEpoch = 1;
  let currentReservation = createReferralGiftReservationRecord({
    referrerId: cleanRefId,
    referredId: cleanId,
    claimToken,
    epoch: claimEpoch,
    now,
    source
  });
  let acquired = false;
  let alreadyAwarded = false;

  const initLock = withOpLock(() => {
    const existingPre = readJsonMarkerSafe(markerPath);
    if (!existingPre.exists) {
      claimEpoch = nextMarkerEpoch(0);
      currentReservation = createReferralGiftReservationRecord({
        referrerId: cleanRefId,
        referredId: cleanId,
        claimToken,
        epoch: claimEpoch,
        now,
        source
      });
      return tryCreateExclusiveMarker(currentReservation);
    }
    return { created: false };
  });
  const createAttempt = initLock.locked ? initLock.value : { created: false };
  if (createAttempt.created) {
    acquired = true;
  } else {
    const existing = readJsonMarkerSafe(markerPath);
    if (!existing.exists) {
      const retry = tryCreateExclusiveMarker(currentReservation);
      if (retry.created) {
        acquired = true;
      } else {
        return {
          ok: false,
          statusCode: 409,
          inProgress: true,
          error: 'AWARD_IN_PROGRESS',
          packsAwarded: 0,
          message: 'Referral Gift Pack award is already in progress. Please retry shortly.'
        };
      }
    } else if (existing.partial || !existing.data) {
      return {
        ok: false,
        statusCode: 409,
        inProgress: true,
        error: 'AWARD_IN_PROGRESS',
        packsAwarded: 0,
        message: 'Referral Gift Pack award marker is being initialized. Please retry shortly.'
      };
    } else if (existing.data.status === 'completed') {
      alreadyAwarded = true;
    } else if (existing.data.status === 'reserved') {
      const inspection = inspectRewardAlreadyRecorded();
      const markerAge = now - (Number(existing.data.reservedAt) || 0);
      if (inspection.rewardRecorded) {
        const recovered = createReferralGiftCompletedRecord(existing.data, {
          now,
          packsAwarded: 0,
          source,
          recovered: true
        });
        writeFileAtomicSync(markerPath, JSON.stringify(recovered, null, 2));
        alreadyAwarded = true;
      } else if (markerAge >= REFERRAL_GIFT_LEASE_MS) {
        const recoverAttempt = withOpLock(() => {
          const recheck = readJsonMarkerSafe(markerPath);
          if (recheck.data?.status === 'completed') {
            return { action: 'already_completed' };
          }
          if (recheck.data?.status === 'reserved') {
            const reInspect = inspectRewardAlreadyRecorded();
            if (reInspect.rewardRecorded) {
              const recovered = createReferralGiftCompletedRecord(recheck.data, {
                now,
                packsAwarded: 0,
                source,
                recovered: true
              });
              writeFileAtomicSync(markerPath, JSON.stringify(recovered, null, 2));
              return { action: 'already_completed' };
            }
            if ((now - (Number(recheck.data.reservedAt) || 0)) >= REFERRAL_GIFT_LEASE_MS) {
              claimToken = crypto.randomUUID();
              claimEpoch = nextMarkerEpoch(recheck.data.epoch);
              currentReservation = createReferralGiftReservationRecord({
                referrerId: cleanRefId || recheck.data.referrerId,
                referredId: cleanId,
                claimToken,
                epoch: claimEpoch,
                now,
                source
              });
              writeFileAtomicSync(markerPath, JSON.stringify(currentReservation, null, 2));
              return { action: 'acquired' };
            }
            return { action: 'in_progress' };
          }
          claimEpoch = nextMarkerEpoch(0);
          currentReservation = createReferralGiftReservationRecord({
            referrerId: cleanRefId,
            referredId: cleanId,
            claimToken,
            epoch: claimEpoch,
            now,
            source
          });
          writeFileAtomicSync(markerPath, JSON.stringify(currentReservation, null, 2));
          return { action: 'acquired' };
        });

        if (!recoverAttempt.locked || recoverAttempt.value?.action === 'in_progress') {
          return {
            ok: false,
            statusCode: 409,
            inProgress: true,
            error: 'AWARD_IN_PROGRESS',
            packsAwarded: 0,
            message: 'Stale referral Gift Pack recovery is already in progress. Please retry shortly.'
          };
        }
        if (recoverAttempt.value?.action === 'already_completed') {
          alreadyAwarded = true;
        } else if (recoverAttempt.value?.action === 'acquired') {
          acquired = true;
        }
      } else {
        return {
          ok: false,
          statusCode: 409,
          inProgress: true,
          error: 'AWARD_IN_PROGRESS',
          packsAwarded: 0,
          message: 'Referral Gift Pack award is already in progress. Please retry shortly.'
        };
      }
    }
  }

  if (alreadyAwarded) {
    const { freshReferred, freshReferrer } = inspectRewardAlreadyRecorded();
    const mutated = typeof mutate === 'function'
      ? mutate({ freshReferredState: freshReferred, freshReferrerState: freshReferrer, suppressPackAward: true })
      : { outcome: { ok: true, verified: Boolean(freshReferred?.referralData?.verified), alreadyVerified: true, packsAwarded: 0, credited: false }, shouldPersistReferred: false, shouldPersistReferrer: false, packsAwarded: 0 };
    if (mutated.outcome && Number(mutated.outcome.packsAwarded) > 0 && freshReferrer) {
      rollbackAwardedGiftPackOnReferrerDisk(freshReferrer, cleanId, mutated.outcome.packsAwarded);
      mutated.outcome.packsAwarded = 0;
      mutated.outcome.credited = false;
      mutated.outcome.newlyVerified = false;
      mutated.outcome.alreadyVerified = true;
    }
    if (mutated.shouldPersistReferred) {
      saveUserState(cleanId, freshReferred);
    }
    return {
      ok: true,
      alreadyAwarded: true,
      packsAwarded: 0,
      outcome: mutated.outcome,
      referredState: freshReferred,
      referrerState: freshReferrer
    };
  }

  let rewardPersisted = false;
  try {
    const { freshReferred, freshReferrer, rewardRecorded } = inspectRewardAlreadyRecorded();
    if (fallbackReferredState?.referralData?.mandatoryTasks && (!freshReferred.referralData?.mandatoryTasks || !freshReferred.referralData.mandatoryTasks.channel?.lastCheckedAt)) {
      freshReferred.referralData.mandatoryTasks = fallbackReferredState.referralData.mandatoryTasks;
    }
    const mutated = typeof mutate === 'function'
      ? mutate({ freshReferredState: freshReferred, freshReferrerState: freshReferrer, suppressPackAward: rewardRecorded })
      : { outcome: { ok: true, verified: false, packsAwarded: 0 }, shouldPersistReferred: false, shouldPersistReferrer: false, packsAwarded: 0 };
    const resOutcome = mutated.outcome || { ok: false, packsAwarded: 0 };
    let packsAwarded = rewardRecorded ? 0 : Math.max(0, Number(mutated.packsAwarded ?? resOutcome.packsAwarded) || 0);
    if (rewardRecorded && Number(resOutcome.packsAwarded) > 0 && freshReferrer) {
      rollbackAwardedGiftPackOnReferrerDisk(freshReferrer, cleanId, resOutcome.packsAwarded);
      resOutcome.packsAwarded = 0;
      resOutcome.credited = false;
      resOutcome.newlyVerified = false;
      resOutcome.alreadyVerified = true;
      packsAwarded = 0;
    }

    // Persist referrer reward FIRST so a crash after reward write keeps marker reserved for safe recovery.
    if (mutated.shouldPersistReferrer && freshReferrer) {
      saveUserState(cleanRefId, freshReferrer);
      if (packsAwarded > 0) {
        rewardPersisted = true;
      }
    }

    if (mutated.shouldPersistReferred) {
      saveUserState(cleanId, freshReferred);
    }

    const shouldFinalizeAward = packsAwarded > 0 || rewardRecorded;
    if (shouldFinalizeAward) {
      const commitRes = withOpLock(() => {
        const cur = readJsonMarkerSafe(markerPath);
        if (cur.data?.status === 'completed') {
          return { ok: true, alreadyCompleted: true };
        }
        if (
          cur.data?.status === 'reserved' &&
          cur.data?.claimToken === claimToken &&
          Number(cur.data?.epoch || 0) === Number(claimEpoch)
        ) {
          const completed = createReferralGiftCompletedRecord(currentReservation, {
            now,
            packsAwarded,
            source
          });
          writeFileAtomicSync(markerPath, JSON.stringify(completed, null, 2));
          return { ok: true, committed: true };
        }
        return { ok: false, error: 'STALE_CLAIM_TOKEN' };
      });
      if (!commitRes.locked || !commitRes.value?.ok) {
        throw new Error(commitRes.value?.error || 'MARKER_COMMIT_CONTENDED');
      }
    } else if (acquired && !rewardPersisted) {
      try {
        withOpLock(() => {
          const cur = readJsonMarkerSafe(markerPath);
          if (
            cur.data?.status === 'reserved' &&
            cur.data?.claimToken === claimToken &&
            Number(cur.data?.epoch || 0) === Number(claimEpoch)
          ) {
            try { fs.unlinkSync(markerPath); } catch (_) {}
          }
          return true;
        });
      } catch (_) {}
    }

    if (typeof afterPersist === 'function') {
      try {
        afterPersist({ freshReferredState: freshReferred, freshReferrerState: freshReferrer, outcome: resOutcome, packsAwarded });
      } catch (postErr) {
        console.warn('[Express referral post-commit hook skipped]:', postErr?.message || postErr);
      }
    }

    return {
      ok: true,
      alreadyAwarded: rewardRecorded,
      packsAwarded,
      outcome: resOutcome,
      referredState: freshReferred,
      referrerState: freshReferrer
    };
  } catch (err) {
    // Wrap catch-block unlink inside the SAME exclusive .op.lock and verify BOTH claimToken & epoch
    // so a stale process can never unlink a newer reservation.
    if (acquired && !rewardPersisted) {
      try {
        withOpLock(() => {
          const cur = readJsonMarkerSafe(markerPath);
          if (
            cur.data?.status === 'reserved' &&
            cur.data?.claimToken === claimToken &&
            Number(cur.data?.epoch || 0) === Number(claimEpoch)
          ) {
            fs.unlinkSync(markerPath);
          }
        });
      } catch (_) {}
    }
    throw err;
  }
}

/**
 * Atomic, durable, single-host POSIX-locked claim helper for Level-1 referral milestone tasks.
 * NOTE: POSIX O_CREAT|O_EXCL file locks are single-host / shared-POSIX-FS only.
 * Multi-host Express deployments MUST use an external transactional store (PostgreSQL/D1/Redis).
 */
function awardReferralMilestoneAtomicallyDisk({ userId, taskId, now = Date.now() }) {
  const cleanId = cleanReferralUserId(userId);
  const taskDef = getReferralMilestoneTask(taskId);
  if (!cleanId || !/^\d+$/.test(cleanId)) {
    return { ok: false, statusCode: 400, claimed: false, error: 'INVALID_USER_ID', message: 'Valid Telegram user ID is required.' };
  }
  if (!taskDef) {
    return { ok: false, statusCode: 400, claimed: false, error: 'INVALID_TASK', message: 'Invalid referral milestone task.' };
  }

  if (!fs.existsSync(REF_GIFT_IDEMP_DIR)) {
    fs.mkdirSync(REF_GIFT_IDEMP_DIR, { recursive: true });
  }
  const markerPath = path.join(REF_GIFT_IDEMP_DIR, `task_milestone_${cleanId}_${taskDef.id}.json`);
  const opLockPath = `${markerPath}.op.lock`;
  const epochPath = `${markerPath}.epoch`;
  const rewardTxId = `TASK_MILE:${taskDef.id}:${cleanId}`;

  const withLock = (fn) => {
    let lockFd = null;
    try {
      lockFd = fs.openSync(opLockPath, 'wx', 0o600);
      return { locked: true, value: fn() };
    } catch (lockErr) {
      if (lockErr && lockErr.code === 'EEXIST') {
        return { locked: false, value: null };
      }
      throw lockErr;
    } finally {
      if (lockFd !== null) {
        try { fs.closeSync(lockFd); } catch (_) {}
        try { fs.unlinkSync(opLockPath); } catch (_) {}
      }
    }
  };

  const nextEpoch = (hint = 0) => {
    let prev = Math.max(0, Number(hint) || 0);
    try {
      if (fs.existsSync(epochPath)) {
        const parsed = parseInt(fs.readFileSync(epochPath, 'utf8').trim(), 10);
        if (Number.isFinite(parsed) && parsed > prev) prev = parsed;
      }
    } catch (_) {}
    const next = prev + 1;
    writeFileAtomicSync(epochPath, String(next));
    return next;
  };

  const lockResult = withLock(() => {
    const state = getUserState(cleanId);
    if (!state || state.userId !== cleanId) {
      return { ok: false, statusCode: 404, claimed: false, error: 'USER_NOT_FOUND', message: 'User account not found.' };
    }
    if (state.status === 'suspended') {
      return { ok: false, statusCode: 403, claimed: false, error: 'USER_SUSPENDED', message: 'Your account is suspended.' };
    }
    if (!Array.isArray(state.claimedTasks)) state.claimedTasks = [];
    if (!state.tasks || typeof state.tasks !== 'object') state.tasks = {};
    if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];

    const existingMarker = readJsonMarkerSafe(markerPath);
    const rewardAlreadyOnUser = Boolean(
      state.tasks[taskDef.id]?.claimed === true ||
      state.claimedTasks.includes(taskDef.id) ||
      state.rewardHistory.some(r => r && r.id === rewardTxId)
    );

    if (existingMarker.data?.status === 'completed' || rewardAlreadyOnUser) {
      if (existingMarker.data?.status !== 'completed') {
        writeFileAtomicSync(markerPath, JSON.stringify({
          status: 'completed',
          userId: cleanId,
          taskId: taskDef.id,
          reward: taskDef.reward,
          recovered: true,
          completedAt: now
        }, null, 2));
      }
      if (!state.tasks[taskDef.id]?.claimed) {
        state.tasks[taskDef.id] = { ...(state.tasks[taskDef.id] || {}), verified: true, claimed: true, claimedAt: state.tasks[taskDef.id]?.claimedAt || now };
      }
      if (!state.claimedTasks.includes(taskDef.id)) {
        state.claimedTasks.push(taskDef.id);
      }
      return {
        ok: true,
        statusCode: 200,
        claimed: true,
        alreadyClaimed: true,
        recovered: existingMarker.data?.status !== 'completed',
        reward: 0,
        userState: state,
        message: 'Task reward has already been claimed.'
      };
    }

    const allUsers = listAllUsersFromDisk();
    const verifiedDirectCount = countStrictVerifiedDirectReferrals(cleanId, allUsers);
    if (verifiedDirectCount < taskDef.requiredCount) {
      return {
        ok: false,
        statusCode: 400,
        claimed: false,
        error: 'MILESTONE_NOT_REACHED',
        currentCount: verifiedDirectCount,
        requiredCount: taskDef.requiredCount,
        message: `You need ${taskDef.requiredCount} verified direct Level-1 referrals to claim this reward (currently ${verifiedDirectCount}/${taskDef.requiredCount}).`
      };
    }

    const claimToken = crypto.randomUUID();
    const claimEpoch = nextEpoch(existingMarker.data?.epoch);
    const reservation = {
      status: 'reserved',
      userId: cleanId,
      taskId: taskDef.id,
      reward: taskDef.reward,
      claimToken,
      epoch: claimEpoch,
      reservedAt: now
    };
    writeFileAtomicSync(markerPath, JSON.stringify(reservation, null, 2));

    let persistedUser = false;
    try {
      const reward = roundUsd(taskDef.reward);
      state.tasks[taskDef.id] = {
        ...(state.tasks[taskDef.id] || {}),
        verified: true,
        claimed: true,
        claimedAt: now,
        verifiedDirectCount,
        requiredCount: taskDef.requiredCount,
        reward
      };
      if (!state.claimedTasks.includes(taskDef.id)) {
        state.claimedTasks.push(taskDef.id);
      }
      state.balance = roundBalanceUsd((Number(state.balance) || 0) + reward);
      state.totalEarned = roundBalanceUsd((Number(state.totalEarned) || 0) + reward);
      state.rewardHistory.push({
        id: rewardTxId,
        type: 'task_milestone',
        taskId: taskDef.id,
        level: 1,
        requiredCount: taskDef.requiredCount,
        verifiedDirectCount,
        amount: reward,
        claimedAt: now
      });

      // Persist user state FIRST so crash recovery never double-credits!
      saveUserState(cleanId, state);
      persistedUser = true;

      writeFileAtomicSync(markerPath, JSON.stringify({
        status: 'completed',
        userId: cleanId,
        taskId: taskDef.id,
        reward,
        verifiedDirectCount,
        claimToken,
        epoch: claimEpoch,
        reservedAt: now,
        completedAt: now
      }, null, 2));

      return {
        ok: true,
        statusCode: 200,
        claimed: true,
        alreadyClaimed: false,
        reward,
        verifiedDirectCount,
        userState: state
      };
    } catch (err) {
      if (!persistedUser) {
        try {
          const cur = readJsonMarkerSafe(markerPath);
          if (cur.data?.status === 'reserved' && cur.data?.claimToken === claimToken && Number(cur.data?.epoch || 0) === claimEpoch) {
            fs.unlinkSync(markerPath);
          }
        } catch (_) {}
      }
      throw err;
    }
  });

  if (!lockResult.locked) {
    return {
      ok: false,
      statusCode: 409,
      claimed: false,
      inProgress: true,
      error: 'MILESTONE_CLAIM_IN_PROGRESS',
      message: 'Milestone claim is already in progress. Please retry shortly.'
    };
  }
  return lockResult.value;
}

function writeDiskStore(data) {
  try {
    writeFileAtomicSync(DB_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.error('Failed to write user_store_db.json:', e.message);
    throw new Error('Failed to persist user state to disk');
  }
}

const FREE_MINING_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const FREE_MINING_REWARD = 0.01;
const freeMiningClaimLocks = new Set();
const activeGiftPackOpens = new Set();
const activeGiftPackClaims = new Set();
const referralRegisterLocks = new Set();

const DEFAULT_MIN_WITHDRAWAL = 0.10;
const DEFAULT_WITHDRAWAL_FEE = 0.00;
const WITHDRAWAL_INDEX_KEY = 'zenivora:withdrawals:index';
const ALLOWED_WITHDRAWAL_STATUSES = ['Pending', 'Processing', 'Approved', 'Rejected', 'Paid', 'Failed', 'Refunded'];
const WITHDRAWAL_TRANSITIONS = {
  Pending: ['Processing', 'Approved', 'Rejected', 'Paid', 'Refunded'],
  Processing: ['Approved', 'Rejected', 'Paid', 'Refunded'],
  Approved: ['Rejected', 'Paid'],
  Rejected: [],
  Paid: [],
  Failed: [],
  Refunded: []
};
const withdrawalRequestLocks = new Set();
const telegramNotifyInFlight = new Set();
const sentTelegramNotifyKeys = new Set();

const SHARED_DEPOSIT_ADDRESS = '0x3cCe1f7643f8FbB427c2439e712FA95550178Cf1';
const BSC_USDT_CONTRACT = '0x55d398326f99059ff775485246999027b3197955';
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const MIN_DEPOSIT_AMOUNT = 3.00;
const DEPOSIT_LOCK_MS = 120 * 60 * 60 * 1000;
const DEFAULT_BSC_RPC_URL = 'https://bsc-dataseed.binance.org';
const DEFAULT_BSC_RPC_URLS = [
  'https://bsc-dataseed.binance.org',
  'https://bsc-dataseed1.defibit.io',
  'https://bsc-dataseed1.ninicoin.io',
  'https://bsc-rpc.publicnode.com',
  'https://bsc-dataseed2.binance.org'
];
const BSC_CHAIN_ID_HEX = '0x38';
const DEFAULT_BSC_MIN_CONFIRMATIONS = 3;
const DEPOSIT_INDEX_KEY = 'zenivora:deposits:index';
const ALLOWED_DEPOSIT_STATUSES = ['Pending Review', 'Locked (120h)', 'Completed', 'Rejected'];
const depositTxLocks = new Set();
const depositUnlockLocks = new Set();
const adminDepositLocks = new Set();
const adminWithdrawalLocks = new Set();
let cachedBscUsdtDecimals = null;

function formatUsdtFromWei(weiBigInt, decimals = 18) {
  const safeDecimals = Math.max(2, Math.min(36, parseInt(decimals, 10) || 18));
  const divisor = 10n ** BigInt(safeDecimals);
  const whole = weiBigInt / divisor;
  const frac = (weiBigInt % divisor).toString().padStart(safeDecimals, '0').slice(0, 4).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : `${whole}.00`;
}

function getBscRpcEndpoints(customRpcUrl) {
  const endpoints = [];
  const raw = String(customRpcUrl || '').trim();
  if (raw) {
    for (const part of raw.split(',')) {
      const candidate = part.trim();
      if (/^https:\/\/[a-zA-Z0-9.-]+(?::\d+)?(?:\/[^\s]*)?$/.test(candidate) && !endpoints.includes(candidate)) {
        endpoints.push(candidate);
      }
    }
  }
  for (const url of DEFAULT_BSC_RPC_URLS) {
    if (!endpoints.includes(url)) {
      endpoints.push(url);
    }
  }
  return endpoints;
}

function getDefaultAppConfig() {
  const envMinW = parseFloat(process.env.MIN_WITHDRAW_AMOUNT);
  const envFeeW = parseFloat(process.env.WITHDRAW_FEE);
  return {
    maintenanceMode: false,
    maintenanceMessage: 'Zenivora is undergoing scheduled maintenance. Please check back shortly.',
    minDeposit: MIN_DEPOSIT_AMOUNT,
    minWithdrawal: Number.isFinite(envMinW) && envMinW > 0 ? roundUsd(envMinW) : DEFAULT_MIN_WITHDRAWAL,
    withdrawalFee: Number.isFinite(envFeeW) && envFeeW >= 0 ? roundUsd(envFeeW) : DEFAULT_WITHDRAWAL_FEE,
    depositAddress: SHARED_DEPOSIT_ADDRESS,
    payoutChannelUrl: 'https://t.me/zenivorapay',
    supportUrl: 'https://t.me/ZenivoraCommunity',
    telegramNotifications: {
      deposits: true,
      withdrawals: true,
      adminActions: true
    },
    miningEnabled: true,
    freeMiningReward: FREE_MINING_REWARD,
    miningTiers: DEFAULT_MINING_TIERS.map(t => ({ ...t })),
    referralRates: { ...DEFAULT_REFERRAL_RATES },
    giftPackConfig: normalizeGiftPackConfig(DEFAULT_GIFT_PACK_CONFIG),
    newYearCampaign: { ...DEFAULT_NEW_YEAR_CAMPAIGN_CONFIG },
    specialEvents: [],
    announcement: {
      title: '',
      text: '',
      published: false,
      expiresAt: null,
      updatedAt: null
    },
    updatedAt: 0
  };
}

function normalizeMiningTiers(tiers) {
  if (!Array.isArray(tiers) || tiers.length === 0) {
    return DEFAULT_MINING_TIERS.map(t => ({ ...t }));
  }
  return tiers
    .filter(t => t && typeof t === 'object')
    .map((t, idx) => ({
      id: String(t.id || `tier_${idx + 1}`).trim(),
      name: String(t.name || `Tier ${idx + 1}`).trim(),
      minAmount: roundUsd(t.minAmount),
      maxAmount: t.maxAmount !== null && t.maxAmount !== undefined && t.maxAmount !== '' ? roundUsd(t.maxAmount) : null,
      dailyRate: Math.round((Number(t.dailyRate) || 0) * 100) / 100,
      enabled: t.enabled !== false
    }))
    .sort((a, b) => a.minAmount - b.minAmount);
}

function getAppConfig() {
  const disk = loadDiskStore();
  const saved = disk[APP_CONFIG_KEY];
  const base = getDefaultAppConfig();
  if (!saved || typeof saved !== 'object') return base;
  return {
    ...base,
    ...saved,
    minDeposit: Number.isFinite(Number(saved.minDeposit)) && Number(saved.minDeposit) > 0 ? roundUsd(saved.minDeposit) : base.minDeposit,
    minWithdrawal: Number.isFinite(Number(saved.minWithdrawal)) && Number(saved.minWithdrawal) > 0 ? roundUsd(saved.minWithdrawal) : base.minWithdrawal,
    withdrawalFee: Number.isFinite(Number(saved.withdrawalFee)) && Number(saved.withdrawalFee) >= 0 ? roundUsd(saved.withdrawalFee) : base.withdrawalFee,
    depositAddress: /^0x[a-fA-F0-9]{40}$/.test(String(saved.depositAddress || '').trim()) ? String(saved.depositAddress).trim() : base.depositAddress,
    miningEnabled: saved.miningEnabled !== false,
    freeMiningReward: Number.isFinite(Number(saved.freeMiningReward)) && Number(saved.freeMiningReward) >= 0 ? roundUsd(saved.freeMiningReward) : base.freeMiningReward,
    miningTiers: normalizeMiningTiers(saved.miningTiers),
    referralRates: {
      level1: Number.isFinite(Number(saved.referralRates?.level1)) ? Number(saved.referralRates.level1) : base.referralRates.level1,
      level2: Number.isFinite(Number(saved.referralRates?.level2)) ? Number(saved.referralRates.level2) : base.referralRates.level2,
      level3: Number.isFinite(Number(saved.referralRates?.level3)) ? Number(saved.referralRates.level3) : base.referralRates.level3,
      level4: Number.isFinite(Number(saved.referralRates?.level4)) ? Number(saved.referralRates.level4) : base.referralRates.level4,
      level5: Number.isFinite(Number(saved.referralRates?.level5)) ? Number(saved.referralRates.level5) : base.referralRates.level5
    },
    telegramNotifications: {
      deposits: saved.telegramNotifications?.deposits !== false,
      withdrawals: saved.telegramNotifications?.withdrawals !== false,
      adminActions: saved.telegramNotifications?.adminActions !== false
    },
    giftPackConfig: normalizeGiftPackConfig(saved.giftPackConfig),
    newYearCampaign: normalizeNewYearCampaignConfig(saved.newYearCampaign),
    specialEvents: normalizeSpecialEventsList(saved.specialEvents),
    announcement: {
      title: String(saved.announcement?.title || ''),
      text: String(saved.announcement?.text || ''),
      published: Boolean(saved.announcement?.published),
      expiresAt: saved.announcement?.expiresAt ? Number(saved.announcement.expiresAt) : null,
      updatedAt: saved.announcement?.updatedAt ? Number(saved.announcement.updatedAt) : null
    }
  };
}

function saveAppConfig(nextConfig) {
  const disk = loadDiskStore();
  disk[APP_CONFIG_KEY] = {
    ...nextConfig,
    updatedAt: Date.now()
  };
  writeDiskStore(disk);
  return disk[APP_CONFIG_KEY];
}

function extractChatTargetFromUrl(urlStr) {
  const raw = String(urlStr || '').trim();
  const m = raw.match(/t\.me\/([A-Za-z0-9_]+)/i);
  if (m && m[1]) return `@${m[1]}`;
  if (raw.startsWith('@')) return raw;
  return '';
}

function normalizeTaskList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(t => t && typeof t === 'object' && t.id)
    .map(t => ({
      id: String(t.id).trim(),
      title: String(t.title || '').trim(),
      description: String(t.description || '').trim(),
      reward: roundUsd(Number(t.reward) >= 0 ? Number(t.reward) : 0.01),
      url: String(t.url || '').trim(),
      verificationType: ['telegram_channel', 'telegram_group', 'link_visit', 'manual', 'referral_milestone'].includes(t.verificationType)
        ? t.verificationType
        : 'telegram_channel',
      chatTarget: String(t.chatTarget || extractChatTargetFromUrl(t.url) || '').trim(),
      enabled: t.enabled !== false,
      createdAt: Number(t.createdAt) || Date.now(),
      updatedAt: Number(t.updatedAt) || Number(t.createdAt) || Date.now()
    }));
}

function getTasksConfig() {
  const disk = loadDiskStore();
  if (!Array.isArray(disk[TASKS_CONFIG_KEY])) {
    const seeded = mergeReferralMilestoneTasks(INITIAL_TASKS.map(t => ({ ...t })));
    disk[TASKS_CONFIG_KEY] = seeded;
    writeDiskStore(disk);
    return seeded;
  }
  return mergeReferralMilestoneTasks(normalizeTaskList(disk[TASKS_CONFIG_KEY]));
}

function saveTasksConfig(list) {
  const disk = loadDiskStore();
  const normalized = normalizeTaskList(list);
  disk[TASKS_CONFIG_KEY] = normalized;
  writeDiskStore(disk);
  return normalized;
}

function normalizeGiftList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(g => g && typeof g === 'object' && g.code)
    .map(g => ({
      id: String(g.id || g.code),
      code: String(g.code).trim().toUpperCase(),
      reward: roundUsd(g.reward),
      maxUses: Math.max(1, parseInt(g.maxUses, 10) || 1),
      usedCount: Math.max(0, parseInt(g.usedCount, 10) || (Array.isArray(g.redeemedBy) ? g.redeemedBy.length : 0)),
      expiresAt: g.expiresAt ? Number(g.expiresAt) : null,
      enabled: g.enabled !== false,
      redeemedBy: Array.isArray(g.redeemedBy) ? g.redeemedBy : [],
      createdAt: Number(g.createdAt) || Date.now(),
      updatedAt: Number(g.updatedAt) || Number(g.createdAt) || Date.now()
    }))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function getGiftsConfig() {
  const disk = loadDiskStore();
  return normalizeGiftList(disk[GIFTS_CONFIG_KEY]);
}

function saveGiftsConfig(list) {
  const disk = loadDiskStore();
  const normalized = normalizeGiftList(list);
  disk[GIFTS_CONFIG_KEY] = normalized;
  writeDiskStore(disk);
  return normalized;
}

function getAuditLogs() {
  const disk = loadDiskStore();
  if (!Array.isArray(disk[AUDIT_LOG_KEY])) return [];
  return disk[AUDIT_LOG_KEY]
    .filter(item => item && typeof item === 'object')
    .sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
}

function appendAuditLog({ adminId, authMethod, action, target, previousValue, newValue, reason }) {
  const disk = loadDiskStore();
  const current = Array.isArray(disk[AUDIT_LOG_KEY]) ? disk[AUDIT_LOG_KEY] : [];
  const entry = {
    id: `AUD-${Date.now()}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
    adminId: String(adminId || 'admin'),
    authMethod: String(authMethod || 'admin_secret'),
    action: String(action || 'ADMIN_ACTION'),
    target: String(target || ''),
    previousValue: previousValue !== undefined ? previousValue : null,
    newValue: newValue !== undefined ? newValue : null,
    reason: reason ? String(reason).trim() : null,
    timestamp: Date.now()
  };
  current.unshift(entry);
  if (current.length > 1000) current.length = 1000;
  disk[AUDIT_LOG_KEY] = current;
  writeDiskStore(disk);
  return entry;
}

function getActiveAnnouncement(appConfig) {
  const ann = appConfig?.announcement;
  if (!ann || !ann.published || !ann.text) return null;
  if (ann.expiresAt && Date.now() > Number(ann.expiresAt)) return null;
  return {
    title: ann.title || 'Announcement',
    text: ann.text,
    published: true,
    expiresAt: ann.expiresAt || null,
    updatedAt: ann.updatedAt || null
  };
}

function getWithdrawalConfig(appConfig) {
  const cfg = appConfig || getAppConfig();
  return {
    minWithdrawal: cfg.minWithdrawal,
    withdrawalFee: cfg.withdrawalFee
  };
}

function normalizeDeposits(list, depositAddressFallback = SHARED_DEPOSIT_ADDRESS) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(item => item && typeof item === 'object' && item.id)
    .map(item => ({
      id: String(item.id),
      referenceId: item.referenceId ? String(item.referenceId) : String(item.id),
      userId: String(item.userId || ''),
      amount: roundUsd(item.amount),
      txid: String(item.txid || '').toLowerCase(),
      depositAddress: item.depositAddress ? String(item.depositAddress) : depositAddressFallback,
      network: 'BNB Smart Chain (BEP20)',
      token: 'USDT',
      status: ALLOWED_DEPOSIT_STATUSES.includes(item.status) ? item.status : 'Pending Review',
      createdAt: Number(item.createdAt) || Date.now(),
      updatedAt: Number(item.updatedAt) || Number(item.createdAt) || Date.now(),
      approvedAt: item.approvedAt ? Number(item.approvedAt) : null,
      unlockAt: item.unlockAt ? Number(item.unlockAt) : null,
      unlockedAt: item.unlockedAt ? Number(item.unlockedAt) : null,
      credited: Boolean(item.credited),
      unlocked: Boolean(item.unlocked),
      confirmations: item.confirmations !== undefined && item.confirmations !== null ? Number(item.confirmations) : null,
      blockNumber: item.blockNumber !== undefined && item.blockNumber !== null ? Number(item.blockNumber) : null,
      verifiedAmount: item.verifiedAmount !== undefined && item.verifiedAmount !== null ? roundUsd(item.verifiedAmount) : null,
      fromAddress: item.fromAddress ? String(item.fromAddress) : null,
      tokenContract: item.tokenContract ? String(item.tokenContract) : BSC_USDT_CONTRACT,
      tokenDecimals: item.tokenDecimals !== undefined && item.tokenDecimals !== null ? Number(item.tokenDecimals) : null,
      verificationMethod: item.verificationMethod ? String(item.verificationMethod) : null,
      autoVerifyAttempted: Boolean(item.autoVerifyAttempted),
      autoVerifyError: item.autoVerifyError ? String(item.autoVerifyError) : null,
      autoVerifyReason: item.autoVerifyReason ? String(item.autoVerifyReason) : null,
      adminNote: item.adminNote ? String(item.adminNote) : null,
      miningActivated: Boolean(item.miningActivated),
      miningActivatedAt: item.miningActivatedAt ? Number(item.miningActivatedAt) : null,
      withdrawnPrincipal: item.withdrawnPrincipal !== undefined && item.withdrawnPrincipal !== null ? roundUsd(Math.max(0, Number(item.withdrawnPrincipal) || 0)) : 0
    }))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function getActiveLockedDeposits(deposits) {
  return getActiveLockedDepositsList(deposits);
}

function normalizeWithdrawals(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter(item => item && typeof item === 'object' && item.id)
    .map(item => ({
      id: String(item.id),
      referenceId: item.referenceId ? String(item.referenceId) : String(item.id),
      requestId: item.requestId ? String(item.requestId) : null,
      userId: String(item.userId || ''),
      amount: roundUsd(item.amount),
      fee: roundUsd(item.fee || 0),
      netAmount: roundUsd(item.netAmount !== undefined ? item.netAmount : (roundUsd(item.amount) - roundUsd(item.fee || 0))),
      wallet: String(item.wallet || ''),
      status: ALLOWED_WITHDRAWAL_STATUSES.includes(item.status) ? item.status : 'Pending',
      txHash: item.txHash ? String(item.txHash) : null,
      adminNote: item.adminNote ? String(item.adminNote) : null,
      createdAt: Number(item.createdAt) || Date.now(),
      updatedAt: Number(item.updatedAt) || Number(item.createdAt) || Date.now(),
      paidAt: item.paidAt ? Number(item.paidAt) : null,
      refunded: Boolean(item.refunded),
      refundedAt: item.refundedAt ? Number(item.refundedAt) : null,
      refundAmount: item.refundAmount !== undefined && item.refundAmount !== null ? roundUsd(item.refundAmount) : null,
      refundReason: item.refundReason ? String(item.refundReason) : null,
      cancelledByPolicy: Boolean(item.cancelledByPolicy),
      withdrawnPrincipalDelta: item.withdrawnPrincipalDelta !== undefined && item.withdrawnPrincipalDelta !== null ? roundUsd(Math.max(0, Number(item.withdrawnPrincipalDelta) || 0)) : 0,
      principalReductions: Array.isArray(item.principalReductions)
        ? item.principalReductions
            .filter(p => p && p.depositId && Number(p.amount) > 0)
            .map(p => ({ depositId: String(p.depositId), amount: roundUsd(p.amount) }))
        : [],
      withdrawalSource: item.withdrawalSource ? String(item.withdrawalSource) : null,
      consumesFreeWithdrawal: typeof item.consumesFreeWithdrawal === 'boolean' ? item.consumesFreeWithdrawal : null,
      milestoneRewardUsed: roundUsd(Math.max(0, Number(item.milestoneRewardUsed) || 0)),
      milestoneRewardAllocations: Array.isArray(item.milestoneRewardAllocations)
        ? item.milestoneRewardAllocations
            .filter(a => a && a.taskId && Number(a.amount) > 0)
            .map(a => ({ taskId: String(a.taskId), amount: roundUsd(a.amount) }))
        : []
    }))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function safeTimingEqual(a, b) {
  const strA = String(a || '');
  const strB = String(b || '');
  if (strA.length !== strB.length || strA.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < strA.length; i++) {
    diff |= strA.charCodeAt(i) ^ strB.charCodeAt(i);
  }
  return diff === 0;
}

function getConfiguredAdminIds() {
  const rawIds = process.env.ADMIN_TELEGRAM_IDS ?? process.env.ADMIN_TELEGRAM_ID ?? '';
  return String(rawIds)
    .split(/[\s,;'"\[\]{}]+/)
    .map(s => cleanUserIdStr(s))
    .filter(s => /^\d+$/.test(s));
}

function verifyTelegramInitData(initDataRaw, botToken) {
  const raw = String(initDataRaw || '').trim();
  const token = String(botToken || '').trim();
  if (!raw || !token) return { ok: false, reason: 'MISSING_INIT_DATA_OR_TOKEN' };

  try {
    const params = new URLSearchParams(raw);
    const hash = params.get('hash');
    if (!hash || !/^[a-fA-F0-9]{64}$/.test(hash)) {
      return { ok: false, reason: 'INVALID_HASH_FORMAT' };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const tsCheck = isValidInitDataTimestamp(params.get('auth_date'), nowSec);
    if (!tsCheck.ok) {
      return { ok: false, reason: tsCheck.reason };
    }

    const pairs = [];
    params.forEach((value, key) => {
      if (key !== 'hash') pairs.push(`${key}=${value}`);
    });
    pairs.sort();
    const dataCheckString = pairs.join('\n');

    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(token).digest();
    const computedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

    if (!safeTimingEqual(computedHash.toLowerCase(), hash.toLowerCase())) {
      return { ok: false, reason: 'HASH_MISMATCH' };
    }

    const userRaw = params.get('user');
    let user = null;
    if (userRaw) {
      user = JSON.parse(userRaw);
    }
    const uid = user && user.id ? cleanUserIdStr(user.id) : '';
    if (!uid || !/^\d+$/.test(uid)) {
      return { ok: false, reason: 'MISSING_TELEGRAM_USER' };
    }
    if (user && user.is_bot === true) {
      return { ok: false, reason: 'BOT_ACCOUNT_REJECTED' };
    }

    const startParamRaw = params.get('start_param');
    const rawPhoto = typeof user.photo_url === 'string' ? user.photo_url.trim() : '';
    const photoUrl = /^https:\/\/[^\s"'<>]+$/.test(rawPhoto) && rawPhoto.length <= 512 ? rawPhoto : null;
    return {
      ok: true,
      userId: uid,
      isBot: false,
      username: user.username ? String(user.username).replace(/^@/, '') : null,
      firstName: user.first_name ? String(user.first_name) : null,
      lastName: user.last_name ? String(user.last_name) : null,
      photoUrl,
      startParam: startParamRaw ? String(startParamRaw).trim() : null
    };
  } catch (err) {
    return { ok: false, reason: 'INIT_DATA_PARSE_ERROR' };
  }
}

function verifyAdminRequest(req) {
  const configuredSecret = (process.env.ADMIN_SECRET || '').trim();
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim().replace(/^["']+|["']+$/g, '');
  const adminIds = getConfiguredAdminIds();

  if (!configuredSecret && !(botToken && adminIds.length > 0)) {
    return {
      ok: false,
      status: 503,
      error: 'ADMIN_NOT_CONFIGURED',
      message: 'Neither ADMIN_SECRET nor ADMIN_TELEGRAM_IDS is configured on the server.',
      telegramCheckReason: !botToken ? 'MISSING_BOT_TOKEN' : 'MISSING_ADMIN_IDS'
    };
  }

  const initDataHeader = req.headers['x-telegram-init-data'];
  let verifiedTgUser = null;
  let telegramCheckReason = initDataHeader ? 'OK' : 'NO_INIT_DATA';
  if (initDataHeader) {
    if (!botToken) {
      telegramCheckReason = 'MISSING_BOT_TOKEN';
    } else {
      const tgCheck = verifyTelegramInitData(initDataHeader, botToken);
      if (tgCheck.ok) {
        verifiedTgUser = tgCheck;
        if (adminIds.length === 0) {
          telegramCheckReason = 'MISSING_ADMIN_IDS';
        } else if (adminIds.includes(tgCheck.userId)) {
          return {
            ok: true,
            adminId: tgCheck.userId,
            username: tgCheck.username || null,
            authMethod: 'telegram_init_data'
          };
        } else {
          telegramCheckReason = 'NOT_IN_ADMIN_IDS';
        }
      } else {
        telegramCheckReason = tgCheck.reason || 'INVALID_INIT_DATA';
      }
    }
  }

  const headerSecret = req.headers['x-admin-secret'];
  const authHeader = req.headers.authorization || '';
  const bearerSecret = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';
  const providedSecret = String(headerSecret || bearerSecret || '').trim();

  if (configuredSecret && providedSecret && safeTimingEqual(providedSecret, configuredSecret)) {
    return {
      ok: true,
      adminId: verifiedTgUser ? verifiedTgUser.userId : 'admin_secret',
      username: verifiedTgUser?.username || null,
      authMethod: 'admin_secret'
    };
  }

  if (verifiedTgUser && adminIds.length > 0 && !adminIds.includes(verifiedTgUser.userId)) {
    return {
      ok: false,
      status: 403,
      error: 'FORBIDDEN_ADMIN',
      message: 'Your Telegram account is not listed in ADMIN_TELEGRAM_IDS.',
      telegramCheckReason: 'NOT_IN_ADMIN_IDS'
    };
  }

  return {
    ok: false,
    status: 401,
    error: 'UNAUTHORIZED',
    message: 'Invalid or missing admin credentials.',
    telegramCheckReason
  };
}

async function verifyTelegramMembership(channelUsername, userId, options = {}) {
  const botToken = resolveTelegramBotToken();
  if (!botToken) {
    console.warn('[Telegram Task] TELEGRAM_BOT_TOKEN not configured on server.');
    return {
      ok: false,
      joined: false,
      status: 'CONFIG_ERROR',
      error: 'CONFIG_ERROR',
      message: 'Server secret TELEGRAM_BOT_TOKEN is not configured.'
    };
  }

  const cleanUserId = cleanUserIdStr(userId);
  if (!cleanUserId || !/^\d+$/.test(cleanUserId)) {
    return {
      ok: false,
      joined: false,
      status: 'INVALID_USER',
      error: 'INVALID_USER',
      message: 'Valid Telegram numeric user ID is required for verification.'
    };
  }

  const rawChat = String(channelUsername || '').trim();
  if (!rawChat) {
    return {
      ok: false,
      joined: false,
      status: 'CONFIG_ERROR',
      error: 'MISSING_MANDATORY_DESTINATION',
      message: 'Telegram destination chat target is not configured.'
    };
  }

  const targetChat = rawChat.startsWith('@') || /^-?\d+$/.test(rawChat)
    ? rawChat
    : `@${rawChat.replace(/^@+/, '')}`;

  const maxRetries = Number.isInteger(options.maxRetries) ? Math.max(0, Math.min(3, options.maxRetries)) : 2;
  const baseDelayMs = Number.isFinite(Number(options.retryDelayMs)) ? Math.max(0, Number(options.retryDelayMs)) : 250;
  const sleep = (ms) => ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve();
  const url = `https://api.telegram.org/bot${botToken}/getChatMember?chat_id=${encodeURIComponent(targetChat)}&user_id=${encodeURIComponent(cleanUserId)}`;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 8000);
      let response;
      try {
        response = await fetch(url, { signal: controller.signal });
      } finally {
        clearTimeout(timeout);
      }

      let data = null;
      try {
        data = await response.json();
      } catch (parseError) {
        if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
          await sleep(baseDelayMs * Math.pow(2, attempt));
          continue;
        }
        const isRateLimited = response.status === 429;
        return {
          ok: false,
          joined: false,
          retryable: true,
          statusCode: isRateLimited ? 429 : 502,
          status: isRateLimited ? 'RATE_LIMITED' : 'TELEGRAM_ERROR',
          error: isRateLimited ? 'RATE_LIMITED' : 'TELEGRAM_ERROR',
          message: 'Telegram verification failed: Invalid response from Telegram',
          details: `HTTP ${response.status}`
        };
      }

      if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
        const retryAfterSec = Number(data?.parameters?.retry_after);
        const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(2500, Math.round(retryAfterSec * 1000))
          : Math.min(2000, baseDelayMs * Math.pow(2, attempt));
        await sleep(waitMs);
        continue;
      }

      const evalRes = evaluateTelegramChatMemberResponse(data, response.ok, response.status);
      if (evalRes.status === 'NOT_JOINED' && !evalRes.message) {
        return {
          ...evalRes,
          message: 'Please join the Telegram destination first.'
        };
      }
      return evalRes;
    } catch (err) {
      if (attempt < maxRetries) {
        await sleep(Math.min(2000, baseDelayMs * Math.pow(2, attempt)));
        continue;
      }
      if (err.name === 'AbortError') {
        return {
          ok: false,
          joined: false,
          retryable: true,
          statusCode: 504,
          status: 'TELEGRAM_ERROR',
          error: 'TIMEOUT',
          message: 'Telegram API request timed out. Please try again.',
          details: 'Connection to Telegram API timed out after 8s'
        };
      }
      return {
        ok: false,
        joined: false,
        retryable: true,
        statusCode: 502,
        status: 'TELEGRAM_ERROR',
        error: 'NETWORK_ERROR',
        message: 'Failed to connect to Telegram API. Please try again.',
        details: redactTelegramSecrets(err.message || 'Network error')
      };
    }
  }
}

async function verifyBothMandatoryTelegramMemberships(tasksConfig, userId) {
  const destinations = resolveMandatoryReferralDestinations(tasksConfig);
  if (!destinations.ok) {
    return {
      ok: false,
      statusCode: 503,
      error: destinations.error || 'MISSING_MANDATORY_DESTINATION',
      message: destinations.message,
      destinations
    };
  }

  const botToken = resolveTelegramBotToken();
  if (!botToken) {
    return {
      ok: false,
      statusCode: 503,
      error: 'CONFIG_ERROR',
      message: 'Server secret TELEGRAM_BOT_TOKEN is not configured.',
      destinations
    };
  }

  const [channelRes, groupRes] = await Promise.all([
    verifyTelegramMembership(destinations.channel.chatTarget, userId),
    verifyTelegramMembership(destinations.group.chatTarget, userId)
  ]);

  return {
    ok: true,
    destinations,
    channel: channelRes,
    group: groupRes
  };
}

function resolveTelegramBotToken() {
  return String(process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '')
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
}

function resolveNotificationChatId() {
  const raw = String(
    process.env.TELEGRAM_NOTIFICATION_CHAT_ID ||
    process.env.TELEGRAM_ADMIN_CHAT_ID ||
    process.env.NOTIFICATION_CHANNEL_ID ||
    ''
  )
    .trim()
    .replace(/^["']+|["']+$/g, '')
    .trim();
  if (!raw) return '';
  const tmeMatch = raw.match(/^(?:https?:\/\/)?t\.me\/([A-Za-z0-9_]+)\/?$/i);
  if (tmeMatch && tmeMatch[1]) {
    return `@${tmeMatch[1]}`;
  }
  return raw;
}

function redactTelegramSecrets(text) {
  return String(text || 'Unknown error').replace(/bot\d+:[a-zA-Z0-9_-]+/gi, 'bot[REDACTED]');
}

async function verifyTelegramNotificationChannel() {
  const botToken = resolveTelegramBotToken();
  const chatId = resolveNotificationChatId();
  if (!botToken) {
    return {
      ok: false,
      botConfigured: false,
      chatConfigured: Boolean(chatId),
      canPostMessages: false,
      reason: 'MISSING_BOT_TOKEN',
      message: 'TELEGRAM_BOT_TOKEN is not configured.'
    };
  }
  if (!chatId) {
    return {
      ok: false,
      botConfigured: true,
      chatConfigured: false,
      canPostMessages: false,
      reason: 'MISSING_NOTIFICATION_CHAT_ID',
      message: 'TELEGRAM_NOTIFICATION_CHAT_ID is not configured.'
    };
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const meRes = await fetch(`https://api.telegram.org/bot${botToken}/getMe`, { signal: controller.signal });
    const meData = await meRes.json().catch(() => null);
    clearTimeout(timer);
    if (!meRes.ok || !meData || !meData.ok || !meData.result?.id) {
      return {
        ok: false,
        botConfigured: true,
        chatConfigured: true,
        botValid: false,
        canPostMessages: false,
        reason: 'INVALID_BOT_TOKEN',
        message: redactTelegramSecrets(meData?.description || `Telegram getMe failed (HTTP ${meRes.status})`)
      };
    }

    const chatCtrl = new AbortController();
    const chatTimer = setTimeout(() => chatCtrl.abort(), 5000);
    const chatRes = await fetch(`https://api.telegram.org/bot${botToken}/getChat?chat_id=${encodeURIComponent(chatId)}`, { signal: chatCtrl.signal });
    const chatData = await chatRes.json().catch(() => null);
    clearTimeout(chatTimer);
    if (!chatRes.ok || !chatData || !chatData.ok || !chatData.result) {
      return {
        ok: false,
        botConfigured: true,
        chatConfigured: true,
        botValid: true,
        botUsername: meData.result.username || null,
        chatFound: false,
        canPostMessages: false,
        reason: 'CHAT_NOT_FOUND',
        message: redactTelegramSecrets(chatData?.description || 'Notification channel or chat not found. Ensure TELEGRAM_NOTIFICATION_CHAT_ID is valid and the bot is added to it.')
      };
    }

    const chatType = chatData.result.type || 'unknown';
    if (chatType === 'private') {
      return {
        ok: true,
        botConfigured: true,
        chatConfigured: true,
        botValid: true,
        botUsername: meData.result.username || null,
        chatFound: true,
        chatType,
        botStatus: 'private_chat',
        canPostMessages: true,
        message: 'Bot token and private notification chat verified.'
      };
    }

    const memCtrl = new AbortController();
    const memTimer = setTimeout(() => memCtrl.abort(), 5000);
    const memRes = await fetch(
      `https://api.telegram.org/bot${botToken}/getChatMember?chat_id=${encodeURIComponent(chatId)}&user_id=${encodeURIComponent(String(meData.result.id))}`,
      { signal: memCtrl.signal }
    );
    const memData = await memRes.json().catch(() => null);
    clearTimeout(memTimer);

    if (!memRes.ok || !memData || !memData.ok || !memData.result) {
      return {
        ok: false,
        botConfigured: true,
        chatConfigured: true,
        botValid: true,
        botUsername: meData.result.username || null,
        chatFound: true,
        chatType,
        canPostMessages: false,
        reason: 'BOT_MEMBER_CHECK_FAILED',
        message: redactTelegramSecrets(memData?.description || 'Unable to verify bot permissions in the notification channel. Add the bot as an Administrator.')
      };
    }

    const status = memData.result.status || 'unknown';
    let canPost = false;
    if (chatType === 'channel') {
      canPost = status === 'creator' || (status === 'administrator' && memData.result.can_post_messages !== false);
    } else {
      canPost = status === 'creator' || status === 'administrator' || status === 'member' || (status === 'restricted' && memData.result.can_send_messages === true);
    }

    return {
      ok: canPost,
      botConfigured: true,
      chatConfigured: true,
      botValid: true,
      botUsername: meData.result.username || null,
      chatFound: true,
      chatType,
      chatTitle: chatData.result.title || null,
      botStatus: status,
      canPostMessages: canPost,
      reason: canPost ? null : 'MISSING_CHANNEL_POST_PERMISSION',
      message: canPost
        ? `Bot @${meData.result.username || 'bot'} is authorized to post in ${chatData.result.title || chatType}.`
        : `Bot @${meData.result.username || 'bot'} is "${status}" in ${chatData.result.title || chatType} and lacks permission to post messages. Promote it to Administrator with Post Messages enabled.`
    };
  } catch (err) {
    return {
      ok: false,
      botConfigured: true,
      chatConfigured: true,
      canPostMessages: false,
      reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      message: 'Failed to connect to Telegram API to verify notification channel.'
    };
  }
}

async function sendTelegramNotification({
  eventTitle,
  requestId,
  userId,
  username,
  firstName,
  amount,
  fee,
  netAmount,
  wallet,
  txid,
  status,
  note,
  category = 'deposits',
  dedupKey = null
}) {
  // Channel policy: Telegram channel notifications are restricted strictly to successful deposits and paid withdrawals.
  return { sent: false, reason: 'SUCCESS_ONLY_CHANNEL_POLICY' };
}


function normalizeChannelLookupTarget(rawInput) {
  let raw = String(rawInput || '@zenivorapay').trim().replace(/^["']+|["']+$/g, '').trim();
  if (!raw) raw = '@zenivorapay';
  const tmeMatch = raw.match(/^(?:https?:\/\/)?(?:www\.)?t\.me\/([A-Za-z0-9_]+)\/?$/i);
  if (tmeMatch && tmeMatch[1]) {
    return `@${tmeMatch[1]}`;
  }
  if (/^-?\d+$/.test(raw)) {
    return raw;
  }
  const cleanHandle = raw.replace(/^@+/, '');
  if (/^[A-Za-z][A-Za-z0-9_]{3,63}$/.test(cleanHandle)) {
    return `@${cleanHandle}`;
  }
  return '';
}

async function resolveTelegramChannelChatInfo(rawChannel) {
  const botToken = resolveTelegramBotToken();
  if (!botToken) {
    return {
      ok: false,
      status: 503,
      reason: 'MISSING_BOT_TOKEN',
      message: 'TELEGRAM_BOT_TOKEN is not configured.'
    };
  }

  const target = normalizeChannelLookupTarget(rawChannel);
  if (!target) {
    return {
      ok: false,
      status: 400,
      reason: 'INVALID_CHANNEL',
      message: 'Enter a valid public Telegram channel username (e.g. @zenivorapay) or link.'
    };
  }

  try {
    const chatCtrl = new AbortController();
    const chatTimer = setTimeout(() => chatCtrl.abort(), 5000);
    const chatRes = await fetch(
      `https://api.telegram.org/bot${botToken}/getChat?chat_id=${encodeURIComponent(target)}`,
      { signal: chatCtrl.signal }
    );
    const chatData = await chatRes.json().catch(() => null);
    clearTimeout(chatTimer);

    if (!chatRes.ok || !chatData || !chatData.ok || !chatData.result || chatData.result.id === undefined) {
      return {
        ok: false,
        status: 400,
        reason: 'CHAT_RESOLUTION_FAILED',
        message: redactTelegramSecrets(chatData?.description || `Could not resolve chat "${target}". Confirm the channel username is correct.`)
      };
    }

    const numericChatId = String(chatData.result.id);
    const chatType = chatData.result.type || 'unknown';
    const chatTitle = chatData.result.title || null;
    const chatUsername = chatData.result.username ? String(chatData.result.username).replace(/^@/, '') : null;

    let botUsername = null;
    let botStatus = null;
    let canPostMessages = chatType === 'private';

    try {
      const meCtrl = new AbortController();
      const meTimer = setTimeout(() => meCtrl.abort(), 4500);
      const meRes = await fetch(`https://api.telegram.org/bot${botToken}/getMe`, { signal: meCtrl.signal });
      const meData = await meRes.json().catch(() => null);
      clearTimeout(meTimer);

      if (meRes.ok && meData?.ok && meData?.result?.id) {
        botUsername = meData.result.username || null;
        if (chatType !== 'private') {
          const memCtrl = new AbortController();
          const memTimer = setTimeout(() => memCtrl.abort(), 4500);
          const memRes = await fetch(
            `https://api.telegram.org/bot${botToken}/getChatMember?chat_id=${encodeURIComponent(numericChatId)}&user_id=${encodeURIComponent(String(meData.result.id))}`,
            { signal: memCtrl.signal }
          );
          const memData = await memRes.json().catch(() => null);
          clearTimeout(memTimer);
          if (memRes.ok && memData?.ok && memData?.result) {
            botStatus = memData.result.status || 'unknown';
            if (chatType === 'channel') {
              canPostMessages = botStatus === 'creator' || (botStatus === 'administrator' && memData.result.can_post_messages !== false);
            } else {
              canPostMessages = botStatus === 'creator' || botStatus === 'administrator' || botStatus === 'member' || (botStatus === 'restricted' && memData.result.can_send_messages === true);
            }
          }
        }
      }
    } catch (e) {}

    return {
      ok: true,
      status: 200,
      chatId: numericChatId,
      username: chatUsername,
      title: chatTitle,
      type: chatType,
      botUsername,
      botStatus,
      canPostMessages,
      message: `Resolved numeric chat ID ${numericChatId} for ${chatUsername ? '@' + chatUsername : target}.`
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
      message: 'Failed to contact Telegram API to resolve channel chat ID.'
    };
  }
}

const BANNER_CRC_TABLE_0 = new Uint32Array(256);
const BANNER_CRC_TABLE_1 = new Uint32Array(256);
const BANNER_CRC_TABLE_2 = new Uint32Array(256);
const BANNER_CRC_TABLE_3 = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  BANNER_CRC_TABLE_0[i] = c >>> 0;
}
for (let i = 0; i < 256; i++) {
  BANNER_CRC_TABLE_1[i] = (BANNER_CRC_TABLE_0[i] >>> 8) ^ BANNER_CRC_TABLE_0[BANNER_CRC_TABLE_0[i] & 0xff];
  BANNER_CRC_TABLE_2[i] = (BANNER_CRC_TABLE_1[i] >>> 8) ^ BANNER_CRC_TABLE_0[BANNER_CRC_TABLE_1[i] & 0xff];
  BANNER_CRC_TABLE_3[i] = (BANNER_CRC_TABLE_2[i] >>> 8) ^ BANNER_CRC_TABLE_0[BANNER_CRC_TABLE_2[i] & 0xff];
}

function bannerCrc32(buf) {
  let c = 0xffffffff;
  let i = 0;
  const n4 = buf.length - 3;
  while (i < n4) {
    c ^= buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24);
    c = BANNER_CRC_TABLE_3[c & 0xff] ^ BANNER_CRC_TABLE_2[(c >>> 8) & 0xff] ^ BANNER_CRC_TABLE_1[(c >>> 16) & 0xff] ^ BANNER_CRC_TABLE_0[(c >>> 24) & 0xff];
    i += 4;
  }
  while (i < buf.length) {
    c = BANNER_CRC_TABLE_0[(c ^ buf[i++]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function bannerAdler32(buf, init = 1) {
  let s1 = init & 0xffff;
  let s2 = (init >>> 16) & 0xffff;
  let i = 0;
  let len = buf.length;
  while (len > 0) {
    let k = len < 5552 ? len : 5552;
    len -= k;
    while (k >= 16) {
      s1 += buf[i]; s2 += s1; s1 += buf[i + 1]; s2 += s1; s1 += buf[i + 2]; s2 += s1; s1 += buf[i + 3]; s2 += s1;
      s1 += buf[i + 4]; s2 += s1; s1 += buf[i + 5]; s2 += s1; s1 += buf[i + 6]; s2 += s1; s1 += buf[i + 7]; s2 += s1;
      s1 += buf[i + 8]; s2 += s1; s1 += buf[i + 9]; s2 += s1; s1 += buf[i + 10]; s2 += s1; s1 += buf[i + 11]; s2 += s1;
      s1 += buf[i + 12]; s2 += s1; s1 += buf[i + 13]; s2 += s1; s1 += buf[i + 14]; s2 += s1; s1 += buf[i + 15]; s2 += s1;
      i += 16;
      k -= 16;
    }
    while (k-- > 0) {
      s1 += buf[i++];
      s2 += s1;
    }
    s1 %= 65521;
    s2 %= 65521;
  }
  return ((s2 << 16) | s1) >>> 0;
}

function bannerAdler32Combine(a1, a2, len2) {
  const BASE = 65521;
  const rem = len2 % BASE;
  let s1 = a1 & 0xffff;
  let s2 = (rem * s1) % BASE;
  s1 = (s1 + (a2 & 0xffff) + BASE - 1) % BASE;
  s2 = (s2 + ((a1 >>> 16) & 0xffff) + ((a2 >>> 16) & 0xffff) + BASE - rem) % BASE;
  return ((s2 << 16) | s1) >>> 0;
}

function writeBannerUint32BE(v, out, off) {
  out[off] = (v >>> 24) & 0xff;
  out[off + 1] = (v >>> 16) & 0xff;
  out[off + 2] = (v >>> 8) & 0xff;
  out[off + 3] = v & 0xff;
}

let cachedWithdrawBannerAssets = null;
let cachedDepositBannerAssets = null;

function parseBannerTemplateFile(filePath, fallbackGlyphs = null) {
  if (!fs.existsSync(filePath)) return null;
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const prefix = Uint8Array.from(Buffer.from(raw.prefixB64, 'base64'));
  const strip2Base = Uint8Array.from(zlib.inflateRawSync(Buffer.from(raw.strip2DeflateB64, 'base64')));
  const strip3Chunk = Uint8Array.from(Buffer.from(raw.strip3ChunkB64, 'base64'));
  let glyphs = fallbackGlyphs;
  if (raw.glyphs && typeof raw.glyphs === 'object') {
    glyphs = {};
    for (const [ch, g] of Object.entries(raw.glyphs)) {
      glyphs[ch] = {
        w: g.w,
        h: g.h,
        data: Uint8Array.from(Buffer.from(g.b64, 'base64'))
      };
    }
  }
  return {
    w: raw.w,
    h: raw.h,
    y0: raw.y0,
    y1: raw.y1,
    tightH: raw.tightH,
    startStripY: raw.startStripY !== undefined ? raw.startStripY : 6,
    centerX: raw.centerX !== undefined ? raw.centerX : 706,
    maxWidth: raw.maxWidth !== undefined ? raw.maxWidth : 368,
    a1: raw.a1,
    a3: raw.a3,
    len3: raw.len3,
    prefix,
    strip2Base,
    strip3Chunk,
    glyphs
  };
}

function getWithdrawBannerTemplateAssets() {
  if (cachedWithdrawBannerAssets) return cachedWithdrawBannerAssets;
  cachedWithdrawBannerAssets = parseBannerTemplateFile(
    path.join(__dirname, 'public', 'assets', 'withdraw-banner-template.json')
  );
  return cachedWithdrawBannerAssets;
}

function getDepositBannerTemplateAssets() {
  if (cachedDepositBannerAssets) return cachedDepositBannerAssets;
  const wdAssets = getWithdrawBannerTemplateAssets();
  cachedDepositBannerAssets = parseBannerTemplateFile(
    path.join(__dirname, 'public', 'assets', 'deposit-banner-template.json'),
    wdAssets ? wdAssets.glyphs : null
  );
  return cachedDepositBannerAssets;
}

function resolveWithdrawalPaidAmount(record) {
  if (!record || typeof record !== 'object') return 0;
  if (record.paidAmount !== undefined && record.paidAmount !== null && Number.isFinite(Number(record.paidAmount))) {
    return roundUsd(Math.max(0, Number(record.paidAmount)));
  }
  if (record.netAmount !== undefined && record.netAmount !== null && Number.isFinite(Number(record.netAmount))) {
    return roundUsd(Math.max(0, Number(record.netAmount)));
  }
  const gross = roundUsd(record.amount || 0);
  const fee = roundUsd(record.fee || 0);
  return roundUsd(Math.max(0, gross - fee));
}

function resolveDepositCreditedAmount(record) {
  if (!record || typeof record !== 'object') return 0;
  if (record.verifiedAmount !== undefined && record.verifiedAmount !== null && Number.isFinite(Number(record.verifiedAmount))) {
    return roundUsd(Math.max(0, Number(record.verifiedAmount)));
  }
  return roundUsd(Math.max(0, Number(record.amount || 0)));
}

function renderDynamicBannerFromAssets(assets, amountValue) {
  if (!assets || !assets.glyphs) return null;

  const strip2 = new Uint8Array(assets.strip2Base);
  const stripRows = assets.y1 - assets.y0;
  const stride = 1 + assets.w * 3;

  if (amountValue !== null && amountValue !== undefined && Number.isFinite(Number(amountValue)) && Number(amountValue) >= 0) {
    const safeAmt = roundUsd(Number(amountValue));
    const label = `$${safeAmt.toFixed(2)} USDT`;
    const gap = 3;
    const maxWidth = assets.maxWidth;
    const centerX = assets.centerX;
    const startStripY = assets.startStripY;

    let rawWidth = 0;
    const items = [];
    for (let i = 0; i < label.length; i++) {
      const g = assets.glyphs[label[i]] || assets.glyphs[' '];
      if (!g) continue;
      items.push(g);
      rawWidth += g.w + (i < label.length - 1 ? gap : 0);
    }

    const scale = rawWidth > maxWidth ? (maxWidth / rawWidth) : 1;
    const drawWidth = Math.round(rawWidth * scale);
    let curX = Math.round(centerX - drawWidth / 2);

    for (let idx = 0; idx < items.length; idx++) {
      const g = items[idx];
      const gw = Math.max(1, Math.round(g.w * scale));
      const gh = Math.max(1, Math.round(g.h * scale));
      const yOff = startStripY + Math.round((assets.tightH - gh) / 2);
      for (let dy = 0; dy < gh; dy++) {
        const sy = yOff + dy;
        if (sy < 0 || sy >= stripRows) continue;
        const srcY = Math.min(g.h - 1, Math.floor(dy / scale));
        const t = gh > 1 ? dy / (gh - 1) : 0;
        const fgR = 0;
        const fgG = Math.round(62 - t * 22);
        const fgB = Math.round(252 - t * 10);
        const rowBase = sy * stride + 1;
        for (let dx = 0; dx < gw; dx++) {
          const sx = curX + dx;
          if (sx < 0 || sx >= assets.w) continue;
          const srcX = Math.min(g.w - 1, Math.floor(dx / scale));
          const a = g.data[srcY * g.w + srcX];
          if (!a) continue;
          const p = rowBase + sx * 3;
          if (a === 255) {
            strip2[p] = fgR;
            strip2[p + 1] = fgG;
            strip2[p + 2] = fgB;
          } else {
            const inv = 255 - a;
            strip2[p] = (strip2[p] * inv + fgR * a + 127) >> 8;
            strip2[p + 1] = (strip2[p + 1] * inv + fgG * a + 127) >> 8;
            strip2[p + 2] = (strip2[p + 2] * inv + fgB * a + 127) >> 8;
          }
        }
      }
      curX += gw + (idx < items.length - 1 ? Math.max(1, Math.round(gap * scale)) : 0);
    }
  }

  const IDAT_TAG = [0x49, 0x44, 0x41, 0x54];
  const IEND_CHUNK = [0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
  const blockCount = Math.ceil(strip2.length / 65535);
  const idat2Len = strip2.length + blockCount * 5;
  const totalLen = assets.prefix.length + 12 + idat2Len + assets.strip3Chunk.length + 16 + IEND_CHUNK.length;
  const out = Buffer.allocUnsafe(totalLen);
  let off = 0;

  out.set(assets.prefix, off);
  off += assets.prefix.length;

  writeBannerUint32BE(idat2Len, out, off);
  off += 4;
  const crc2Start = off;
  out.set(IDAT_TAG, off);
  off += 4;
  let pos = 0;
  while (pos < strip2.length) {
    const n = Math.min(65535, strip2.length - pos);
    out[off++] = 0x00;
    out[off++] = n & 0xff;
    out[off++] = (n >>> 8) & 0xff;
    const nlen = (~n) & 0xffff;
    out[off++] = nlen & 0xff;
    out[off++] = (nlen >>> 8) & 0xff;
    out.set(strip2.subarray(pos, pos + n), off);
    off += n;
    pos += n;
  }
  writeBannerUint32BE(bannerCrc32(out.subarray(crc2Start, off)), out, off);
  off += 4;

  out.set(assets.strip3Chunk, off);
  off += assets.strip3Chunk.length;

  const a12 = bannerAdler32(strip2, assets.a1);
  const aAll = bannerAdler32Combine(a12, assets.a3, assets.len3);
  writeBannerUint32BE(4, out, off);
  off += 4;
  const crc4Start = off;
  out.set(IDAT_TAG, off);
  off += 4;
  writeBannerUint32BE(aAll, out, off);
  off += 4;
  writeBannerUint32BE(bannerCrc32(out.subarray(crc4Start, off)), out, off);
  off += 4;

  out.set(IEND_CHUNK, off);
  return out;
}

async function renderWithdrawSuccessBannerPng(paidAmount) {
  return renderDynamicBannerFromAssets(getWithdrawBannerTemplateAssets(), paidAmount);
}

async function renderDepositSuccessBannerPng(creditedAmount) {
  return renderDynamicBannerFromAssets(getDepositBannerTemplateAssets(), creditedAmount);
}

function getWithdrawSuccessBannerBytes() {
  const publicPngPath = path.join(__dirname, 'public', 'assets', 'withdraw-success-banner.png');
  if (fs.existsSync(publicPngPath)) {
    return fs.readFileSync(publicPngPath);
  }
  const publicBannerPath = path.join(__dirname, 'public', 'assets', 'withdraw-success-banner.jpg');
  if (fs.existsSync(publicBannerPath)) {
    return fs.readFileSync(publicBannerPath);
  }
  return null;
}

function getDepositSuccessBannerBytes() {
  const publicPngPath = path.join(__dirname, 'public', 'assets', 'deposit-success-banner.png');
  if (fs.existsSync(publicPngPath)) {
    return fs.readFileSync(publicPngPath);
  }
  const publicBannerPath = path.join(__dirname, 'public', 'assets', 'deposit-success-banner.jpg');
  if (fs.existsSync(publicBannerPath)) {
    return fs.readFileSync(publicBannerPath);
  }
  return null;
}

let cachedWelcomeBannerBytes = null;
function getWelcomeBannerBytes() {
  if (cachedWelcomeBannerBytes) return cachedWelcomeBannerBytes;
  const welcomePath = path.join(__dirname, 'public', 'assets', 'welcome-banner.jpg');
  if (fs.existsSync(welcomePath)) {
    cachedWelcomeBannerBytes = fs.readFileSync(welcomePath);
    return cachedWelcomeBannerBytes;
  }
  return null;
}

async function sendTelegramStartWelcomePhoto({ botToken, chatId, miniAppUrl, updateId, messageId }) {
  if (!botToken || !chatId) {
    const reason = !botToken ? 'MISSING_BOT_TOKEN' : 'MISSING_CHAT_ID';
    console.warn('[Telegram Welcome Photo Skipped]:', JSON.stringify({ reason }));
    return { sent: false, reason };
  }
  const sanitizeTelegramError = (raw) => {
    let text = String(raw || 'Unknown error');
    if (botToken) text = text.split(botToken).join('[REDACTED]');
    return redactTelegramSecrets(text);
  };
  const dedupKeys = [];
  if (updateId !== undefined && updateId !== null && String(updateId).trim() !== '') {
    dedupKeys.push(`tg_start:u:${String(updateId).trim()}`);
  }
  if (messageId !== undefined && messageId !== null && String(messageId).trim() !== '') {
    dedupKeys.push(`tg_start:m:${String(chatId).trim()}:${String(messageId).trim()}`);
  }
  const disk = loadDiskStore();
  for (const key of dedupKeys) {
    if (telegramNotifyInFlight.has(key) || sentTelegramNotifyKeys.has(key) || disk[`zenivora:notify:${key}`]) {
      sentTelegramNotifyKeys.add(key);
      return { sent: false, duplicate: true, reason: 'ALREADY_SENT' };
    }
  }
  const imageBuffer = getWelcomeBannerBytes();
  if (!imageBuffer || imageBuffer.length === 0) {
    console.warn('[Telegram Welcome Photo Skipped]:', JSON.stringify({ reason: 'MISSING_BANNER_ASSET' }));
    return { sent: false, reason: 'MISSING_BANNER_ASSET' };
  }

  dedupKeys.forEach(k => telegramNotifyInFlight.add(k));
  try {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('photo', new Blob([imageBuffer], { type: 'image/jpeg' }), 'zenivora-welcome-banner.jpg');
    form.append('caption', WELCOME_START_CAPTION);
    const replyMarkup = buildStartWelcomeReplyMarkup(miniAppUrl);
    if (replyMarkup) {
      form.append('reply_markup', JSON.stringify(replyMarkup));
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    let res;
    try {
      res = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
        method: 'POST',
        body: form,
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }

    const tgData = await res.json().catch(() => null);
    if (!res.ok || !tgData || tgData.ok !== true) {
      const safeDesc = sanitizeTelegramError(tgData?.description || `HTTP ${res.status}`);
      const errorCode = tgData?.error_code || null;
      console.warn('[Telegram Welcome Photo Failed]:', JSON.stringify({
        method: 'sendPhoto',
        statusCode: res.status,
        errorCode,
        error: safeDesc
      }));
      return { sent: false, reason: 'TELEGRAM_API_ERROR', statusCode: res.status, errorCode, error: safeDesc };
    }

    dedupKeys.forEach(k => sentTelegramNotifyKeys.add(k));
    try {
      const freshDisk = loadDiskStore();
      const now = Date.now();
      const msgId = tgData.result?.message_id || null;
      dedupKeys.forEach(k => {
        freshDisk[`zenivora:notify:${k}`] = { sentAt: now, messageId: msgId };
      });
      writeDiskStore(freshDisk);
    } catch (e) {}

    return { sent: true, messageId: tgData.result?.message_id || null };
  } catch (err) {
    const reason = err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR';
    const safeMsg = sanitizeTelegramError(err?.message || 'Network error');
    console.warn('[Telegram Welcome Photo Error]:', JSON.stringify({
      method: 'sendPhoto',
      reason,
      error: safeMsg
    }));
    return { sent: false, reason, error: safeMsg };
  } finally {
    dedupKeys.forEach(k => telegramNotifyInFlight.delete(k));
  }
}

async function sendPrivateUserTransactionNotification({ type, record, state, amount, botToken }) {
  const token = botToken || resolveTelegramBotToken();
  if (!token) {
    return { sent: false, reason: 'MISSING_BOT_TOKEN' };
  }
  const targetUserId = cleanUserIdStr(state?.userId || record?.userId || '');
  if (!targetUserId || !/^\d+$/.test(targetUserId)) {
    return { sent: false, reason: 'INVALID_USER_ID' };
  }

  const dmDedupKey = `dm:${type}:${String(record?.id || '').trim()}`;
  const disk = loadDiskStore();
  if (telegramNotifyInFlight.has(dmDedupKey) || sentTelegramNotifyKeys.has(dmDedupKey) || disk[`zenivora:notify:${dmDedupKey}`]) {
    sentTelegramNotifyKeys.add(dmDedupKey);
    return { sent: false, duplicate: true, reason: 'ALREADY_SENT' };
  }

  const text = type === 'deposit_approved'
    ? buildPrivateDepositDmMessage({ record, amount })
    : buildPrivateWithdrawDmMessage({ record, amount });
  if (!text) {
    return { sent: false, reason: 'INVALID_DM_PAYLOAD' };
  }

  telegramNotifyInFlight.add(dmDedupKey);
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: targetUserId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      }),
      signal: controller.signal
    });
    clearTimeout(timer);

    const tgData = await res.json().catch(() => null);
    if (!res.ok || !tgData || tgData.ok !== true) {
      const safeDesc = redactTelegramSecrets(tgData?.description || `HTTP ${res.status}`);
      console.warn('[Telegram Private DM Failed]:', JSON.stringify({
        type,
        recordId: record?.id || null,
        statusCode: res.status,
        error: safeDesc
      }));
      return { sent: false, reason: 'TELEGRAM_DM_ERROR', statusCode: res.status };
    }

    sentTelegramNotifyKeys.add(dmDedupKey);
    try {
      const freshDisk = loadDiskStore();
      freshDisk[`zenivora:notify:${dmDedupKey}`] = {
        sentAt: Date.now(),
        messageId: tgData.result?.message_id || null
      };
      writeDiskStore(freshDisk);
    } catch (e) {}

    return { sent: true, messageId: tgData.result?.message_id || null };
  } catch (err) {
    return { sent: false, reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR' };
  } finally {
    telegramNotifyInFlight.delete(dmDedupKey);
  }
}

let lastScheduledUserNotifyRunAt = 0;

function resolveServerReferralTurnstileExpectations(tsCfg) {
  const expectedHostEnv = tsCfg.keySource === 'dev_override'
    ? process.env.TURNSTILE_DEV_EXPECTED_HOSTNAME
    : process.env.TURNSTILE_EXPECTED_HOSTNAME;
  let expectedHostname = expectedHostEnv
    ? expectedHostEnv.split(',').map(s => s.trim()).filter(Boolean)
    : undefined;
  if (tsCfg.keySource === 'dev_override' && tsCfg.isTestKey && expectedHostname && expectedHostname.length > 0) {
    if (!expectedHostname.some(h => h.toLowerCase() === 'example.com')) {
      expectedHostname = [...expectedHostname, 'example.com'];
    }
  }
  const envActions = process.env.TURNSTILE_EXPECTED_ACTION
    ? String(process.env.TURNSTILE_EXPECTED_ACTION).split(',').map(s => s.trim()).filter(Boolean)
    : [];
  const expectedAction = envActions.length > 0
    ? [...new Set([...envActions, 'referral_verify'])]
    : undefined;
  return { expectedHostname, expectedAction };
}

function getNotifyRecordDisk(disk, eventId) {
  if (!disk || !eventId) return null;
  const rec = disk[`${NOTIFY_KEY_PREFIX}${eventId}`];
  return rec && typeof rec === 'object' ? rec : null;
}

function addNotifyQueueIdDisk(disk, eventId) {
  if (!disk || !eventId) return;
  const list = Array.isArray(disk[NOTIFY_RETRY_QUEUE_KEY]) ? disk[NOTIFY_RETRY_QUEUE_KEY] : [];
  if (!list.includes(eventId)) {
    list.push(eventId);
    disk[NOTIFY_RETRY_QUEUE_KEY] = list.slice(-500);
  }
}

function removeNotifyQueueIdDisk(disk, eventId) {
  if (!disk || !eventId) return;
  const list = Array.isArray(disk[NOTIFY_RETRY_QUEUE_KEY]) ? disk[NOTIFY_RETRY_QUEUE_KEY] : [];
  const next = list.filter(id => id !== eventId);
  disk[NOTIFY_RETRY_QUEUE_KEY] = next;
}

function enqueueUserEventNotificationDisk(payload, now = Date.now()) {
  if (!payload || !payload.eventId) return { queued: false, reason: 'INVALID_PAYLOAD' };
  const chatId = normalizePrivateTelegramChatId(payload.chat_id || payload.userId);
  if (!chatId) return { queued: false, reason: 'INVALID_CHAT_ID' };
  try {
    const disk = loadDiskStore();
    const existing = getNotifyRecordDisk(disk, payload.eventId);
    if (existing && (existing.status === 'sent' || existing.status === 'permanent_failure')) {
      return { queued: false, duplicate: true, status: existing.status, eventId: payload.eventId };
    }
    if (!existing) {
      disk[`${NOTIFY_KEY_PREFIX}${payload.eventId}`] = {
        eventId: payload.eventId,
        eventType: payload.eventType || 'event',
        source: payload.source || null,
        userId: chatId,
        text: payload.text,
        replyMarkup: payload.reply_markup,
        status: 'pending',
        attempts: 0,
        createdAt: now,
        updatedAt: now,
        nextRetryAt: now
      };
    }
    addNotifyQueueIdDisk(disk, payload.eventId);
    writeDiskStore(disk);
    return { queued: true, eventId: payload.eventId };
  } catch {
    return { queued: false, reason: 'DISK_WRITE_ERROR' };
  }
}

async function dispatchUserEventNotificationDisk(payload, { now = Date.now(), fromQueue = false } = {}) {
  if (!payload || !payload.eventId) {
    return { sent: false, permanent: true, reason: 'INVALID_PAYLOAD' };
  }
  const eventId = String(payload.eventId);
  const chatId = normalizePrivateTelegramChatId(payload.chat_id || payload.userId);
  if (!chatId || !payload.text || !payload.reply_markup) {
    return { sent: false, permanent: true, reason: !chatId ? 'INVALID_CHAT_ID' : 'INVALID_PAYLOAD' };
  }
  if (telegramNotifyInFlight.has(eventId) || sentTelegramNotifyKeys.has(eventId)) {
    return { sent: false, duplicate: true, reason: 'ALREADY_SENT_OR_IN_FLIGHT' };
  }

  let disk;
  try {
    disk = loadDiskStore();
  } catch {
    return { sent: false, deferred: true, reason: 'DISK_READ_ERROR' };
  }
  const existing = getNotifyRecordDisk(disk, eventId);
  if (existing) {
    if (existing.status === 'sent' || existing.status === 'permanent_failure') {
      if (existing.status === 'sent') sentTelegramNotifyKeys.add(eventId);
      removeNotifyQueueIdDisk(disk, eventId);
      writeDiskStore(disk);
      return { sent: false, duplicate: true, status: existing.status, reason: existing.status === 'sent' ? 'ALREADY_SENT' : 'PERMANENT_FAILURE' };
    }
    if (existing.status === 'ambiguous_timeout') {
      removeNotifyQueueIdDisk(disk, eventId);
      writeDiskStore(disk);
      return { sent: false, ambiguous: true, duplicate: true, reason: existing.failureReason || 'AMBIGUOUS_DELIVERY_TIMEOUT' };
    }
    if (existing.status === 'sending') {
      if ((now - (Number(existing.startedAt) || 0)) < NOTIFY_SENDING_LEASE_MS) {
        return { sent: false, duplicate: true, reason: 'SENDING_LEASE_ACTIVE' };
      }
      disk[`${NOTIFY_KEY_PREFIX}${eventId}`] = {
        ...existing,
        status: 'ambiguous_timeout',
        failureReason: 'EXPIRED_SENDING_LEASE',
        lastError: 'Sending lease expired before delivery confirmation; suppressed blind retry to prevent duplicates.',
        updatedAt: now
      };
      removeNotifyQueueIdDisk(disk, eventId);
      writeDiskStore(disk);
      return { sent: false, ambiguous: true, reason: 'EXPIRED_SENDING_LEASE' };
    }
    if (!fromQueue && existing.status === 'retry_pending' && Number(existing.nextRetryAt) > now) {
      return { sent: false, deferred: true, nextRetryAt: Number(existing.nextRetryAt) };
    }
  }

  const botToken = resolveTelegramBotToken();
  if (!botToken) {
    const rec = existing || {
      eventId,
      eventType: payload.eventType || 'event',
      source: payload.source || null,
      userId: chatId,
      text: payload.text,
      replyMarkup: payload.reply_markup,
      attempts: 0,
      createdAt: now
    };
    rec.status = 'retry_pending';
    rec.lastError = 'MISSING_BOT_TOKEN';
    rec.updatedAt = now;
    rec.nextRetryAt = now + computeNotifyRetryDelayMs(1, 0);
    disk[`${NOTIFY_KEY_PREFIX}${eventId}`] = rec;
    addNotifyQueueIdDisk(disk, eventId);
    writeDiskStore(disk);
    return { sent: false, deferred: true, reason: 'MISSING_BOT_TOKEN' };
  }

  const attempts = (Number(existing?.attempts) || 0) + 1;
  disk[`${NOTIFY_KEY_PREFIX}${eventId}`] = {
    eventId,
    eventType: payload.eventType || existing?.eventType || 'event',
    source: payload.source || existing?.source || null,
    userId: chatId,
    text: payload.text,
    replyMarkup: payload.reply_markup,
    status: 'sending',
    attempts,
    createdAt: Number(existing?.createdAt) || now,
    startedAt: now,
    updatedAt: now
  };
  writeDiskStore(disk);

  telegramNotifyInFlight.add(eventId);
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: payload.text,
        reply_markup: payload.reply_markup,
        disable_web_page_preview: true
      }),
      signal: controller.signal
    });
    clearTimeout(timer);

    const tgData = await res.json().catch(() => null);
    const freshDisk = loadDiskStore();
    if (res.ok && tgData && tgData.ok === true) {
      sentTelegramNotifyKeys.add(eventId);
      freshDisk[`${NOTIFY_KEY_PREFIX}${eventId}`] = {
        ...getNotifyRecordDisk(freshDisk, eventId),
        eventId,
        eventType: payload.eventType || existing?.eventType || 'event',
        source: payload.source || existing?.source || null,
        userId: chatId,
        status: 'sent',
        attempts,
        sentAt: now,
        updatedAt: now,
        messageId: tgData.result?.message_id || null
      };
      removeNotifyQueueIdDisk(freshDisk, eventId);
      writeDiskStore(freshDisk);
      return { sent: true, eventId, messageId: tgData.result?.message_id || null };
    }

    const description = redactTelegramSecrets(tgData?.description || `HTTP ${res.status}`);
    const retryAfterSec = Number(tgData?.parameters?.retry_after) || 0;
    const classified = classifyTelegramDeliveryError({
      statusCode: res.status,
      errorCode: tgData?.error_code || res.status,
      description
    });
    const exhausted = attempts >= MAX_NOTIFY_RETRY_ATTEMPTS;
    if (classified.permanent || exhausted) {
      freshDisk[`${NOTIFY_KEY_PREFIX}${eventId}`] = {
        ...getNotifyRecordDisk(freshDisk, eventId),
        status: 'permanent_failure',
        attempts,
        lastError: description,
        failureReason: classified.permanent ? classified.reason : 'MAX_RETRIES_EXCEEDED',
        updatedAt: now
      };
      removeNotifyQueueIdDisk(freshDisk, eventId);
      writeDiskStore(freshDisk);
      return { sent: false, permanent: true, reason: classified.permanent ? classified.reason : 'MAX_RETRIES_EXCEEDED' };
    }

    const nextRetryAt = now + computeNotifyRetryDelayMs(attempts, retryAfterSec);
    freshDisk[`${NOTIFY_KEY_PREFIX}${eventId}`] = {
      ...getNotifyRecordDisk(freshDisk, eventId),
      status: 'retry_pending',
      attempts,
      lastError: description,
      failureReason: classified.reason,
      nextRetryAt,
      updatedAt: now
    };
    addNotifyQueueIdDisk(freshDisk, eventId);
    writeDiskStore(freshDisk);
    return { sent: false, retryScheduled: true, nextRetryAt, reason: classified.reason };
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    const ambReason = isTimeout ? 'AMBIGUOUS_DELIVERY_TIMEOUT' : 'AMBIGUOUS_NETWORK_ERROR';
    const freshDisk = loadDiskStore();
    freshDisk[`${NOTIFY_KEY_PREFIX}${eventId}`] = {
      ...getNotifyRecordDisk(freshDisk, eventId),
      status: 'ambiguous_timeout',
      attempts,
      lastError: redactTelegramSecrets(err?.message || ambReason),
      failureReason: ambReason,
      updatedAt: now
    };
    removeNotifyQueueIdDisk(freshDisk, eventId);
    writeDiskStore(freshDisk);
    return { sent: false, ambiguous: true, reason: ambReason };
  } finally {
    telegramNotifyInFlight.delete(eventId);
  }
}

function triggerMysteryPackNotificationDisk({ userId, source, grantId, now = Date.now(), queueOnly = false }) {
  try {
    const miniAppUrl = resolveOfficialMiniAppUrl(process.env);
    const payload = buildMysteryPackNotificationPayload({ userId, source, grantId, miniAppUrl });
    if (!payload) return { sent: false, skipped: true, reason: 'INVALID_PAYLOAD' };
    enqueueUserEventNotificationDisk(payload, now);
    if (queueOnly) return { sent: false, queued: true, eventId: payload.eventId };
    setImmediate(() => {
      dispatchUserEventNotificationDisk(payload, { now }).catch(() => {});
    });
    return { sent: false, scheduled: true, eventId: payload.eventId };
  } catch {
    return { sent: false, skipped: true, reason: 'NOTIFY_DISPATCH_ERROR' };
  }
}

async function processScheduledUserNotificationsDisk({ now = Date.now(), batchLimit = NOTIFY_BATCH_LIMIT_PER_RUN } = {}) {
  const summary = {
    retriesChecked: 0,
    retriesSent: 0,
    dailyProfitSent: 0,
    depositBonusGranted: 0,
    mysteryPacksSent: 0,
    skippedDuplicates: 0,
    failures: 0,
    deferred: 0
  };
  let remainingBudget = Math.max(1, Math.min(200, Math.floor(Number(batchLimit) || NOTIFY_BATCH_LIMIT_PER_RUN)));
  const miniAppUrl = resolveOfficialMiniAppUrl(process.env);

  let disk;
  try {
    disk = loadDiskStore();
  } catch {
    return summary;
  }

  const queueIds = Array.isArray(disk[NOTIFY_RETRY_QUEUE_KEY]) ? [...disk[NOTIFY_RETRY_QUEUE_KEY]] : [];
  for (const eventId of queueIds) {
    if (remainingBudget <= 0) {
      summary.deferred += 1;
      continue;
    }
    const freshDisk = loadDiskStore();
    const rec = getNotifyRecordDisk(freshDisk, eventId);
    if (!rec || rec.status === 'sent' || rec.status === 'permanent_failure' || rec.status === 'ambiguous_timeout') {
      removeNotifyQueueIdDisk(freshDisk, eventId);
      writeDiskStore(freshDisk);
      continue;
    }
    if (rec.status === 'retry_pending' && Number(rec.nextRetryAt) > now) {
      summary.deferred += 1;
      continue;
    }
    if (rec.status === 'sending' && (now - (Number(rec.startedAt) || 0)) < NOTIFY_SENDING_LEASE_MS) {
      continue;
    }
    summary.retriesChecked += 1;
    remainingBudget -= 1;
    const res = await dispatchUserEventNotificationDisk({
      eventId: rec.eventId || eventId,
      eventType: rec.eventType,
      source: rec.source || null,
      userId: rec.userId,
      chat_id: rec.userId,
      text: rec.text,
      reply_markup: rec.replyMarkup
    }, { now, fromQueue: true });
    if (res.sent) {
      summary.retriesSent += 1;
      if (rec.eventType === 'daily_profit_ready') summary.dailyProfitSent += 1;
      if (rec.eventType === 'mystery_pack_available') summary.mysteryPacksSent += 1;
    } else if (res.duplicate) {
      summary.skippedDuplicates += 1;
    } else if (res.deferred) {
      summary.deferred += 1;
    } else {
      summary.failures += 1;
    }
  }

  const cfg = getAppConfig();
  const allUsers = listAllUsersFromDisk();
  for (const user of allUsers) {
    if (!user || typeof user !== 'object' || user.status === 'suspended') continue;
    const cleanUid = normalizePrivateTelegramChatId(user.userId);
    if (!cleanUid) continue;

    try {
      const freshUser = getUserState(cleanUid);
      if (!freshUser || freshUser.status === 'suspended') continue;
      const bonusRes = ensureDailyDepositGiftPackBonus(freshUser, { now });
      if (bonusRes && bonusRes.granted) {
        saveUserState(cleanUid, freshUser);
        summary.depositBonusGranted += 1;
        const packPayload = buildMysteryPackNotificationPayload({
          userId: cleanUid,
          source: 'deposit_bonus',
          grantId: bonusRes.grantId || `${cleanUid}_${bonusRes.utcDate}`,
          miniAppUrl
        });
        if (packPayload) {
          if (remainingBudget > 0) {
            const curDisk = loadDiskStore();
            const existingRec = getNotifyRecordDisk(curDisk, packPayload.eventId);
            if (!existingRec || !['sent', 'permanent_failure', 'retry_pending', 'ambiguous_timeout'].includes(existingRec.status)) {
              remainingBudget -= 1;
              const sendRes = await dispatchUserEventNotificationDisk(packPayload, { now });
              if (sendRes.sent) summary.mysteryPacksSent += 1;
              else if (sendRes.duplicate) summary.skippedDuplicates += 1;
              else summary.failures += 1;
            }
          } else {
            enqueueUserEventNotificationDisk(packPayload, now);
            summary.deferred += 1;
          }
        }
      }
    } catch {}

    try {
      const accrual = calculateFreeMiningAccrual(user, cfg, now);
      const elig = evaluateDailyProfitNotificationEligibility(user, accrual, cfg, now);
      if (elig.eligible) {
        const profitPayload = buildDailyProfitNotificationPayload({
          userId: elig.userId,
          nextClaimAt: elig.nextClaimAt,
          miniAppUrl
        });
        if (profitPayload) {
          const curDisk = loadDiskStore();
          const existingRec = getNotifyRecordDisk(curDisk, profitPayload.eventId);
          if (existingRec && ['sent', 'permanent_failure', 'retry_pending', 'ambiguous_timeout'].includes(existingRec.status)) {
            summary.skippedDuplicates += 1;
          } else if (existingRec && existingRec.status === 'sending' && (now - (Number(existingRec.startedAt) || 0)) < NOTIFY_SENDING_LEASE_MS) {
            summary.skippedDuplicates += 1;
          } else if (remainingBudget > 0) {
            remainingBudget -= 1;
            const sendRes = await dispatchUserEventNotificationDisk(profitPayload, { now });
            if (sendRes.sent) summary.dailyProfitSent += 1;
            else if (sendRes.duplicate) summary.skippedDuplicates += 1;
            else summary.failures += 1;
          } else {
            enqueueUserEventNotificationDisk(profitPayload, now);
            summary.deferred += 1;
          }
        }
      }
    } catch {}
  }

  return summary;
}

async function sendWithdrawalSuccessPhotoNotification(updatedRecord, state) {
  if (!updatedRecord || updatedRecord.status !== 'Paid') {
    return { sent: false, reason: 'NOT_PAID_STATUS', dmSent: false };
  }

  const cleanTxid = updatedRecord.txHash ? String(updatedRecord.txHash).trim() : '';
  if (!/^0x[a-fA-F0-9]{64}$/.test(cleanTxid)) {
    return { sent: false, reason: 'MISSING_TXHASH', dmSent: false };
  }

  const paidAmount = resolveWithdrawalPaidAmount(updatedRecord);
  if (!Number.isFinite(paidAmount) || paidAmount <= 0) {
    return { sent: false, reason: 'INVALID_PAID_AMOUNT', dmSent: false };
  }

  const botToken = resolveTelegramBotToken();
  const cfg = getAppConfig();

  const dmPromise = sendPrivateUserTransactionNotification({
    type: 'withdrawal_paid',
    record: updatedRecord,
    state,
    amount: paidAmount,
    botToken
  }).catch(() => ({ sent: false, reason: 'DM_EXCEPTION' }));

  let channelResult = { sent: false, reason: 'NOT_ATTEMPTED' };
  if (cfg.telegramNotifications?.withdrawals === false) {
    channelResult = { sent: false, reason: 'DISABLED_BY_SETTINGS' };
  } else {
    const chatId = resolveNotificationChatId();
    if (!botToken || !chatId) {
      const missingReason = !botToken ? 'MISSING_BOT_TOKEN' : 'MISSING_NOTIFICATION_CHAT_ID';
      console.warn('[Telegram Withdraw Photo Skipped]:', missingReason);
      channelResult = { sent: false, reason: missingReason };
    } else {
      const cleanDedupKey = `withdrawal_paid:${String(updatedRecord.id).trim()}`;
      const disk = loadDiskStore();
      if (telegramNotifyInFlight.has(cleanDedupKey) || sentTelegramNotifyKeys.has(cleanDedupKey) || disk[`zenivora:notify:${cleanDedupKey}`]) {
        sentTelegramNotifyKeys.add(cleanDedupKey);
        channelResult = { sent: false, duplicate: true, reason: 'ALREADY_SENT' };
      } else {
        const caption = buildWithdrawChannelCaption({
          state,
          record: updatedRecord,
          amount: paidAmount,
          wallet: updatedRecord.wallet,
          txHash: cleanTxid
        });
        if (!caption) {
          channelResult = { sent: false, reason: 'INVALID_CAPTION_PARAMS' };
        } else {
          telegramNotifyInFlight.add(cleanDedupKey);
          try {
            const imageBuffer = await renderWithdrawSuccessBannerPng(paidAmount);
            if (!imageBuffer || imageBuffer.length === 0) {
              channelResult = { sent: false, reason: 'MISSING_BANNER_ASSET' };
            } else {
              const form = new FormData();
              form.append('chat_id', chatId);
              form.append('photo', new Blob([imageBuffer], { type: 'image/png' }), 'withdraw-success-banner.png');
              form.append('caption', caption);
              form.append('parse_mode', 'HTML');

              const controller = new AbortController();
              const timer = setTimeout(() => controller.abort(), 6000);
              const res = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
                method: 'POST',
                body: form,
                signal: controller.signal
              });
              clearTimeout(timer);

              const tgData = await res.json().catch(() => null);
              if (!res.ok || !tgData || tgData.ok !== true) {
                const safeDesc = redactTelegramSecrets(tgData?.description || `HTTP ${res.status}`);
                console.warn('[Telegram Withdraw Photo Failed]:', JSON.stringify({
                  withdrawalId: updatedRecord.id,
                  statusCode: res.status,
                  error: safeDesc
                }));
                channelResult = {
                  sent: false,
                  reason: 'TELEGRAM_API_ERROR',
                  statusCode: res.status,
                  error: safeDesc
                };
              } else {
                sentTelegramNotifyKeys.add(cleanDedupKey);
                try {
                  const freshDisk = loadDiskStore();
                  freshDisk[`zenivora:notify:${cleanDedupKey}`] = {
                    sentAt: Date.now(),
                    messageId: tgData.result?.message_id || null
                  };
                  writeDiskStore(freshDisk);
                } catch (e) {}

                channelResult = {
                  sent: true,
                  messageId: tgData.result?.message_id || null
                };
              }
            }
          } catch (err) {
            const safeMsg = redactTelegramSecrets(err?.message || 'Network error');
            console.warn('[Telegram Withdraw Photo Error]:', JSON.stringify({
              withdrawalId: updatedRecord.id,
              reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
              error: safeMsg
            }));
            channelResult = {
              sent: false,
              reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR'
            };
          } finally {
            telegramNotifyInFlight.delete(cleanDedupKey);
          }
        }
      }
    }
  }

  const dmResult = await dmPromise;
  return {
    ...channelResult,
    dmSent: Boolean(dmResult?.sent),
    dmDuplicate: Boolean(dmResult?.duplicate),
    dmReason: dmResult?.sent ? null : (dmResult?.reason || null)
  };
}

async function sendDepositSuccessNotification(updatedRecord, state) {
  if (!updatedRecord || updatedRecord.credited !== true) {
    return { sent: false, reason: 'NOT_CREDITED', dmSent: false };
  }
  if (updatedRecord.status !== 'Locked (120h)' && updatedRecord.status !== 'Completed') {
    return { sent: false, reason: 'INVALID_DEPOSIT_STATUS', dmSent: false };
  }

  const cleanTxid = updatedRecord.txid ? String(updatedRecord.txid).trim() : '';
  if (!/^0x[a-fA-F0-9]{64}$/.test(cleanTxid)) {
    return { sent: false, reason: 'MISSING_TXID', dmSent: false };
  }

  const creditedAmount = resolveDepositCreditedAmount(updatedRecord);
  if (!Number.isFinite(creditedAmount) || creditedAmount <= 0) {
    return { sent: false, reason: 'INVALID_CREDITED_AMOUNT', dmSent: false };
  }

  const botToken = resolveTelegramBotToken();
  const cfg = getAppConfig();

  const dmPromise = sendPrivateUserTransactionNotification({
    type: 'deposit_approved',
    record: updatedRecord,
    state,
    amount: creditedAmount,
    botToken
  }).catch(() => ({ sent: false, reason: 'DM_EXCEPTION' }));

  let channelResult = { sent: false, reason: 'NOT_ATTEMPTED' };
  if (cfg.telegramNotifications?.deposits === false) {
    channelResult = { sent: false, reason: 'DISABLED_BY_SETTINGS' };
  } else {
    const chatId = resolveNotificationChatId();
    if (!botToken || !chatId) {
      const missingReason = !botToken ? 'MISSING_BOT_TOKEN' : 'MISSING_NOTIFICATION_CHAT_ID';
      console.warn('[Telegram Deposit Success Skipped]:', missingReason);
      channelResult = { sent: false, reason: missingReason };
    } else {
      const cleanIdKey = `deposit_approved:${String(updatedRecord.id).trim()}`;
      const cleanTxKey = `deposit_approved_tx:${cleanTxid.toLowerCase()}`;
      const dedupKeys = [cleanIdKey, cleanTxKey];
      const disk = loadDiskStore();

      let isDup = false;
      for (const key of dedupKeys) {
        if (telegramNotifyInFlight.has(key) || sentTelegramNotifyKeys.has(key) || disk[`zenivora:notify:${key}`]) {
          sentTelegramNotifyKeys.add(key);
          isDup = true;
          break;
        }
      }

      if (isDup) {
        channelResult = { sent: false, duplicate: true, reason: 'ALREADY_SENT' };
      } else {
        const caption = buildDepositChannelCaption({
          state,
          record: updatedRecord,
          amount: creditedAmount,
          fromAddress: updatedRecord.fromAddress,
          txHash: cleanTxid
        });
        if (!caption) {
          channelResult = { sent: false, reason: 'INVALID_CAPTION_PARAMS' };
        } else {
          dedupKeys.forEach(k => telegramNotifyInFlight.add(k));
          try {
            const imageBuffer = await renderDepositSuccessBannerPng(creditedAmount);
            if (!imageBuffer || imageBuffer.length === 0) {
              channelResult = { sent: false, reason: 'MISSING_BANNER_ASSET' };
            } else {
              const form = new FormData();
              form.append('chat_id', chatId);
              form.append('photo', new Blob([imageBuffer], { type: 'image/png' }), 'deposit-success-banner.png');
              form.append('caption', caption);
              form.append('parse_mode', 'HTML');

              const controller = new AbortController();
              const timer = setTimeout(() => controller.abort(), 6000);
              const res = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
                method: 'POST',
                body: form,
                signal: controller.signal
              });
              clearTimeout(timer);

              const tgData = await res.json().catch(() => null);
              if (!res.ok || !tgData || tgData.ok !== true) {
                const safeDesc = redactTelegramSecrets(tgData?.description || `HTTP ${res.status}`);
                console.warn('[Telegram Deposit Photo Failed]:', JSON.stringify({
                  depositId: updatedRecord.id,
                  statusCode: res.status,
                  error: safeDesc
                }));
                channelResult = {
                  sent: false,
                  reason: 'TELEGRAM_API_ERROR',
                  statusCode: res.status,
                  error: safeDesc
                };
              } else {
                const receiptPayload = {
                  sentAt: Date.now(),
                  messageId: tgData.result?.message_id || null
                };
                try {
                  const freshDisk = loadDiskStore();
                  for (const key of dedupKeys) {
                    sentTelegramNotifyKeys.add(key);
                    freshDisk[`zenivora:notify:${key}`] = receiptPayload;
                  }
                  writeDiskStore(freshDisk);
                } catch (e) {
                  dedupKeys.forEach(key => sentTelegramNotifyKeys.add(key));
                }

                channelResult = {
                  sent: true,
                  messageId: tgData.result?.message_id || null
                };
              }
            }
          } catch (err) {
            const safeMsg = redactTelegramSecrets(err?.message || 'Network error');
            console.warn('[Telegram Deposit Photo Error]:', JSON.stringify({
              depositId: updatedRecord.id,
              reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR',
              error: safeMsg
            }));
            channelResult = {
              sent: false,
              reason: err?.name === 'AbortError' ? 'TIMEOUT' : 'NETWORK_ERROR'
            };
          } finally {
            dedupKeys.forEach(k => telegramNotifyInFlight.delete(k));
          }
        }
      }
    }
  }

  const dmResult = await dmPromise;
  return {
    ...channelResult,
    dmSent: Boolean(dmResult?.sent),
    dmDuplicate: Boolean(dmResult?.duplicate),
    dmReason: dmResult?.sent ? null : (dmResult?.reason || null)
  };
}

async function verifyBscUsdtDepositOnChain(txid, expectedAmount, expectedDepositAddress = SHARED_DEPOSIT_ADDRESS) {
  const cleanTxid = String(txid || '').trim().toLowerCase();
  const targetAddrLower = String(expectedDepositAddress || SHARED_DEPOSIT_ADDRESS).trim().toLowerCase();
  if (!/^0x[a-f0-9]{64}$/.test(cleanTxid) || !/^0x[a-f0-9]{40}$/.test(targetAddrLower)) {
    return {
      ok: false,
      transient: false,
      status: 400,
      error: 'INVALID_PARAMS',
      message: 'Invalid TXID or deposit wallet address.'
    };
  }

  const endpoints = getBscRpcEndpoints(process.env.BSC_RPC_URL);
  const parsedMinConf = parseInt(process.env.BSC_MIN_CONFIRMATIONS, 10);
  const minConfirmations = Math.max(1, Number.isFinite(parsedMinConf) ? parsedMinConf : DEFAULT_BSC_MIN_CONFIRMATIONS);

  async function rpcCallAt(endpoint, method, params) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: controller.signal
      });
      if (!res.ok) {
        throw new Error(`RPC HTTP ${res.status}`);
      }
      const data = await res.json();
      if (!data || typeof data !== 'object' || data.error || data.result === undefined) {
        throw new Error(data?.error?.message || 'Invalid BSC RPC response');
      }
      return data.result;
    } finally {
      clearTimeout(timer);
    }
  }

  let tx = null;
  let receipt = null;
  let latestBlockHex = null;
  let tokenDecimals = cachedBscUsdtDecimals;
  let usedEndpoint = null;
  let allNodesUnavailable = true;
  let lastRpcError = null;
  let nullFoundCount = 0;

  for (const endpoint of endpoints) {
    try {
      const requests = [
        rpcCallAt(endpoint, 'eth_getTransactionByHash', [cleanTxid]),
        rpcCallAt(endpoint, 'eth_getTransactionReceipt', [cleanTxid]),
        rpcCallAt(endpoint, 'eth_blockNumber', [])
      ];
      if (!tokenDecimals) {
        requests.push(rpcCallAt(endpoint, 'eth_chainId', []));
        requests.push(rpcCallAt(endpoint, 'eth_call', [{ to: BSC_USDT_CONTRACT, data: '0x313ce567' }, 'latest']));
      }

      const results = await Promise.all(requests);
      const candTx = results[0];
      const candReceipt = results[1];
      const candLatest = results[2];

      if (!tokenDecimals) {
        const chainIdHex = String(results[3] || '').toLowerCase();
        if (chainIdHex !== BSC_CHAIN_ID_HEX) {
          throw new Error(`Unexpected chainId ${chainIdHex || 'unknown'}`);
        }
        const parsedDecimals = parseInt(String(results[4] || ''), 16);
        if (!Number.isFinite(parsedDecimals) || parsedDecimals < 2 || parsedDecimals > 36) {
          throw new Error('Unable to verify USDT contract decimals');
        }
        cachedBscUsdtDecimals = parsedDecimals;
        tokenDecimals = parsedDecimals;
      }

      allNodesUnavailable = false;
      tx = candTx;
      receipt = candReceipt;
      latestBlockHex = candLatest;
      usedEndpoint = endpoint;

      if (tx && receipt && receipt.blockNumber) {
        break;
      }
      if (!tx && !receipt) {
        nullFoundCount += 1;
        if (nullFoundCount >= 2) break;
      }
    } catch (err) {
      lastRpcError = err?.message || 'RPC error';
    }
  }

  if (allNodesUnavailable || !tokenDecimals) {
    return {
      ok: false,
      transient: true,
      status: 502,
      error: 'BSC_RPC_ERROR',
      message: `Unable to verify transaction on BNB Smart Chain: ${lastRpcError || 'Public RPC nodes unavailable'}`
    };
  }

  if (!tx) {
    return {
      ok: false,
      transient: true,
      status: 400,
      error: 'TX_NOT_FOUND',
      message: 'Transaction not found on BNB Smart Chain yet. Please wait for confirmation or manual review.'
    };
  }

  if (!receipt || !receipt.blockNumber) {
    return {
      ok: false,
      transient: true,
      status: 400,
      error: 'TX_PENDING',
      message: 'Transaction is still pending confirmation on BNB Smart Chain.'
    };
  }

  if (String(tx.hash || '').toLowerCase() !== cleanTxid || String(receipt.transactionHash || '').toLowerCase() !== cleanTxid) {
    return {
      ok: false,
      transient: true,
      status: 502,
      error: 'TX_HASH_MISMATCH',
      message: 'Blockchain RPC returned mismatched transaction hash.'
    };
  }

  if (String(receipt.status || '').toLowerCase() !== '0x1') {
    return {
      ok: false,
      transient: false,
      status: 400,
      error: 'TX_FAILED',
      message: 'Transaction failed on BNB Smart Chain.'
    };
  }

  const txBlock = parseInt(receipt.blockNumber, 16);
  const latestBlock = parseInt(latestBlockHex, 16);
  const confirmations = Number.isFinite(txBlock) && Number.isFinite(latestBlock) && latestBlock >= txBlock
    ? (latestBlock - txBlock + 1)
    : 0;

  if (confirmations < minConfirmations) {
    return {
      ok: false,
      transient: true,
      status: 400,
      error: 'INSUFFICIENT_CONFIRMATIONS',
      message: `Transaction only has ${confirmations} confirmation(s); ${minConfirmations} required.`
    };
  }

  const logs = Array.isArray(receipt.logs) ? receipt.logs : [];
  let transferredWei = 0n;
  let fromAddress = null;
  let matchedLogs = 0;

  for (const log of logs) {
    if (!log || typeof log !== 'object' || log.removed === true) continue;
    const contractAddr = String(log.address || '').toLowerCase();
    const topics = Array.isArray(log.topics) ? log.topics : [];
    const topic0 = String(topics[0] || '').toLowerCase();
    if (contractAddr !== BSC_USDT_CONTRACT || topic0 !== ERC20_TRANSFER_TOPIC || topics.length < 3) {
      continue;
    }
    const toTopic = String(topics[2] || '').toLowerCase();
    if (toTopic.length < 42) continue;
    const recipient = '0x' + toTopic.slice(-40);
    if (recipient !== targetAddrLower) {
      continue;
    }
    try {
      const valueWei = BigInt(log.data || '0x0');
      if (valueWei <= 0n) continue;
      transferredWei += valueWei;
      matchedLogs += 1;
      if (!fromAddress && topics[1] && String(topics[1]).length >= 42) {
        fromAddress = '0x' + String(topics[1]).slice(-40).toLowerCase();
      }
    } catch (e) {}
  }

  if (matchedLogs === 0 || transferredWei <= 0n) {
    return {
      ok: false,
      transient: false,
      status: 400,
      error: 'INVALID_TRANSFER',
      message: `No USDT (BEP20) transfer to ${expectedDepositAddress} found in this transaction.`
    };
  }

  const centUnit = 10n ** BigInt(tokenDecimals - 2);
  const dustToleranceWei = centUnit / 100n;
  const expectedCents = BigInt(Math.round(roundUsd(expectedAmount) * 100));
  const expectedWei = expectedCents * centUnit;
  const actualUsdtStr = formatUsdtFromWei(transferredWei, tokenDecimals);

  if (transferredWei < expectedWei || (transferredWei - expectedWei) > dustToleranceWei) {
    return {
      ok: false,
      transient: false,
      status: 400,
      error: 'AMOUNT_MISMATCH',
      message: `On-chain USDT amount ($${actualUsdtStr}) does not match submitted amount ($${roundUsd(expectedAmount).toFixed(2)}).`
    };
  }

  const verifiedCents = Number(expectedWei / centUnit);
  const verifiedAmount = roundUsd(verifiedCents / 100);

  return {
    ok: true,
    confirmations,
    blockNumber: txBlock,
    fromAddress,
    verifiedAmount,
    tokenDecimals,
    tokenContract: BSC_USDT_CONTRACT,
    rpcEndpoint: usedEndpoint
  };
}

function getFreeMiningTiming(state, now = Date.now(), cfg = null) {
  const activeCfg = cfg || getAppConfig();
  const accrual = calculateFreeMiningAccrual(state, activeCfg, now);
  return {
    nextFreeMiningClaimAt: accrual.nextFreeMiningClaimAt,
    lastFreeMiningClaimAt: accrual.lastFreeMiningClaimAt,
    remainingSeconds: accrual.remainingSeconds,
    canClaim: accrual.eligible,
    freeAccrued: accrual.accrued,
    freeClaimable: accrual.claimable,
    serverTime: now
  };
}

function hydrateUserState(rawState, cleanId) {
  const state = rawState && typeof rawState === 'object' ? rawState : {};
  const claimedTasks = Array.isArray(state.claimedTasks) ? [...state.claimedTasks] : [];
  const tasks = state.tasks && typeof state.tasks === 'object' ? { ...state.tasks } : {};
  if (!tasks.task_channel) tasks.task_channel = { verified: false, claimed: false };
  if (!tasks.task_group) tasks.task_group = { verified: false, claimed: false };
  Object.keys(tasks).forEach(tId => {
    if (tasks[tId]?.claimed && !claimedTasks.includes(tId)) {
      claimedTasks.push(tId);
    }
  });

  const rewardHistory = Array.isArray(state.rewardHistory) ? state.rewardHistory : [];
  const computedMining = rewardHistory
    .filter(r => r && (r.type === 'free_mining' || r.taskId === 'free_mining' || r.type === 'deposit_mining' || r.taskId === 'deposit_mining' || r.type === 'campaign_bonus_mining' || r.taskId === 'campaign_bonus_mining'))
    .reduce((acc, r) => acc + (Number(r.amount) || 0), 0);

  const rawMain = roundBalanceUsd(typeof state.balance === 'number' ? state.balance : (parseFloat(state.balance) || 0.00));
  const rawLocked = roundBalanceUsd(Math.max(0, typeof state.lockedBalance === 'number' ? state.lockedBalance : (parseFloat(state.lockedBalance) || 0.00)));
  const miningReservedMain = roundBalanceUsd(Math.max(0, Math.min(Math.max(0, rawMain), Number(state.miningReservedMain) || 0)));
  const miningReservedLocked = roundBalanceUsd(Math.max(0, Math.min(rawLocked, Number(state.miningReservedLocked) || 0)));
  const miningAllocatedAdjustmentIds = Array.isArray(state.miningAllocatedAdjustmentIds)
    ? [...new Set(state.miningAllocatedAdjustmentIds.map(String).filter(Boolean))].slice(-1000)
    : [];

  const balances = calculateUserBalances({
    balance: rawMain,
    lockedBalance: rawLocked,
    miningReservedMain,
    miningReservedLocked
  });

  const giftPackNormalized = normalizeGiftPackState(state);

  return {
    userId: cleanId,
    username: state.username ? String(state.username).replace(/^@/, '') : null,
    firstName: state.firstName ? String(state.firstName) : null,
    lastName: state.lastName ? String(state.lastName) : null,
    photoUrl: (typeof state.photoUrl === 'string' && /^https:\/\/[^\s"'<>]+$/.test(state.photoUrl.trim())) ? state.photoUrl.trim().slice(0, 512) : null,
    status: state.status === 'suspended' ? 'suspended' : 'active',
    miningDisabled: Boolean(state.miningDisabled),
    balance: rawMain,
    withdrawableBalance: balances.withdrawableBalance,
    lockedBalance: balances.lockedBalance,
    totalBalance: balances.totalBalance,
    miningReservedMain,
    miningReservedLocked,
    miningAllocatedAdjustmentIds,
    reservedBalance: roundUsd(typeof state.reservedBalance === 'number' ? state.reservedBalance : (parseFloat(state.reservedBalance) || 0.00)),
    totalEarned: roundBalanceUsd(typeof state.totalEarned === 'number' ? state.totalEarned : (parseFloat(state.totalEarned) || 0.00)),
    miningEarnings: roundBalanceUsd(typeof state.miningEarnings === 'number' ? state.miningEarnings : computedMining),
    referralEarnings: roundUsd(typeof state.referralEarnings === 'number' ? state.referralEarnings : 0.00),
    totalReferrals: typeof state.totalReferrals === 'number' ? state.totalReferrals : (parseInt(state.totalReferrals, 10) || 0),
    miningPower: typeof state.miningPower === 'number' ? state.miningPower : (parseFloat(state.miningPower) || 0.00),
    depositMining: (state.depositMining && typeof state.depositMining === 'object') ? { ...state.depositMining } : null,
    wallet: state.wallet || null,
    createdAt: Number(state.createdAt || state.created_at) || Date.now(),
    nextFreeMiningClaimAt: typeof state.nextFreeMiningClaimAt === 'number' ? state.nextFreeMiningClaimAt : null,
    lastFreeMiningClaimAt: typeof state.lastFreeMiningClaimAt === 'number' ? state.lastFreeMiningClaimAt : null,
    lastMiningClaim: (state.lastMiningClaim && typeof state.lastMiningClaim === 'object') ? { ...state.lastMiningClaim } : null,
    miningClaimHistory: Array.isArray(state.miningClaimHistory) ? [...state.miningClaimHistory] : [],
    claimedTasks,
    rewardHistory,
    heldCommissions: Array.isArray(state.heldCommissions) ? state.heldCommissions : [],
    balanceAdjustments: Array.isArray(state.balanceAdjustments) ? state.balanceAdjustments : [],
    redeemedGiftCodes: Array.isArray(state.redeemedGiftCodes) ? state.redeemedGiftCodes : [],
    withdrawals: normalizeWithdrawals(state.withdrawals),
    deposits: normalizeDeposits(state.deposits),
    campaignBonuses: normalizeCampaignBonuses(state.campaignBonuses),
    referralData: state.referralData || { referredBy: null, referrals: [] },
    giftPacksAvailable: giftPackNormalized.giftPacksAvailable,
    welcomePackGranted: giftPackNormalized.welcomePackGranted,
    giftPackStats: giftPackNormalized.giftPackStats,
    miningPackageMigrationV1: (state.miningPackageMigrationV1 && typeof state.miningPackageMigrationV1 === 'object') ? { ...state.miningPackageMigrationV1 } : null,
    balanceMiningMigrationV1: (state.balanceMiningMigrationV1 && typeof state.balanceMiningMigrationV1 === 'object') ? { ...state.balanceMiningMigrationV1 } : null,
    security: (state.security && typeof state.security === 'object') ? { ...state.security } : {},
    tasks
  };
}

function userExistsInDisk(userId) {
  const cleanId = cleanUserIdStr(userId);
  if (!cleanId || !/^\d+$/.test(cleanId)) return false;
  const kvKey = getCanonicalUserKey(cleanId);
  const disk = loadDiskStore();
  return Boolean(disk[kvKey] || disk[cleanId]);
}

function getUserState(userId, options = {}) {
  const cleanId = cleanUserIdStr(userId);
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    throw new Error('INVALID_USER_ID: Valid Telegram user ID is required.');
  }

  const kvKey = getCanonicalUserKey(cleanId);
  const disk = loadDiskStore();
  let existing = disk[kvKey] || disk[cleanId];
  let created = false;

  if (!existing) {
    created = true;
    existing = {
      userId: cleanId,
      username: options.username ? String(options.username).replace(/^@/, '') : null,
      firstName: options.firstName ? String(options.firstName) : null,
      status: 'active',
      miningDisabled: false,
      balance: 0.00,
      lockedBalance: 0.00,
      reservedBalance: 0.00,
      totalEarned: 0.00,
      miningEarnings: 0.00,
      referralEarnings: 0.00,
      totalReferrals: 0,
      miningPower: 0.00,
      wallet: null,
      createdAt: Date.now(),
      nextFreeMiningClaimAt: null,
      lastFreeMiningClaimAt: null,
      claimedTasks: [],
      rewardHistory: [],
      balanceAdjustments: [],
      redeemedGiftCodes: [],
      withdrawals: [],
      deposits: [],
      referralData: { referredBy: null, referrals: [] },
      giftPacksAvailable: 0,
      welcomePackGranted: false,
      giftPackStats: normalizeGiftPackState({}).giftPackStats,
      tasks: {
        task_channel: { verified: false, claimed: false },
        task_group: { verified: false, claimed: false }
      }
    };
  }

  const hydrated = hydrateUserState(existing, cleanId);
  const welcomeGrant = ensureWelcomePackGranted(hydrated, { now: Date.now() });
  if (created || !disk[kvKey] || welcomeGrant.granted) {
    disk[kvKey] = hydrated;
    disk[cleanId] = hydrated;
    const idx = Array.isArray(disk[USER_INDEX_KEY]) ? disk[USER_INDEX_KEY] : [];
    if (!idx.includes(cleanId)) {
      idx.push(cleanId);
      disk[USER_INDEX_KEY] = idx;
    }
    writeDiskStore(disk);
  }
  if (welcomeGrant.granted) {
    triggerMysteryPackNotificationDisk({
      userId: cleanId,
      source: 'welcome',
      grantId: welcomeGrant.grantId || `WELCOME_${cleanId}`,
      now: Date.now(),
      queueOnly: true
    });
  }
  return hydrated;
}

function migrateExistingAccountsWelcomePack() {
  try {
    const disk = loadDiskStore();
    const now = Date.now();
    const users = listAllUsersFromDisk();
    const idx = Array.isArray(disk[USER_INDEX_KEY]) ? [...disk[USER_INDEX_KEY]] : [];
    let migratedCount = 0;

    for (const user of users) {
      const uid = cleanUserIdStr(user && user.userId);
      if (!uid || !/^\d+$/.test(uid)) continue;
      const kvKey = getCanonicalUserKey(uid);
      const rawCan = disk[kvKey];
      const rawBare = disk[uid];
      const alreadyGranted = Boolean(
        rawCan?.welcomePackGranted === true ||
        rawCan?.giftPackStats?.welcomePackGranted === true ||
        rawCan?.giftPackStats?.welcomePackGrantId ||
        rawBare?.welcomePackGranted === true ||
        rawBare?.giftPackStats?.welcomePackGranted === true ||
        rawBare?.giftPackStats?.welcomePackGrantId
      );
      if (alreadyGranted) {
        if (user.giftPacksAvailable !== rawCan?.giftPacksAvailable || !rawCan?.welcomePackGranted) {
          ensureWelcomePackGranted(user, { now });
          disk[kvKey] = user;
          disk[uid] = user;
          migratedCount += 1;
        }
        continue;
      }

      const res = ensureWelcomePackGranted(user, { now });
      if (res.granted) {
        disk[kvKey] = user;
        disk[uid] = user;
        if (!idx.includes(uid)) idx.push(uid);
        migratedCount += 1;
        triggerMysteryPackNotificationDisk({
          userId: uid,
          source: 'welcome',
          grantId: res.grantId || `WELCOME_${uid}`,
          now,
          queueOnly: true
        });
      }
    }

    if (migratedCount > 0) {
      disk[USER_INDEX_KEY] = idx;
      writeDiskStore(disk);
      console.log(`[Migration] Granted one-time Welcome Mystery Pack to ${migratedCount} existing account(s).`);
    }
  } catch (err) {
    console.warn('[Migration] Welcome Pack migration warning:', err && err.message ? err.message : err);
  }
}

function migrateExistingAccountsSingleMiningPackage() {
  try {
    const disk = loadDiskStore();
    const cfg = getAppConfig();
    const now = Date.now();
    const users = listAllUsersFromDisk();
    let updatedCount = 0;

    for (const user of users) {
      const uid = cleanUserIdStr(user && user.userId);
      if (!uid || !/^\d+$/.test(uid)) continue;
      const mig = migrateSingleMiningPackageForUser(user, cfg, now);
      if (mig.changed) {
        const kvKey = getCanonicalUserKey(uid);
        disk[kvKey] = user;
        disk[uid] = user;
        updatedCount += 1;
      }
    }

    if (updatedCount > 0) {
      writeDiskStore(disk);
      console.log(`[Migration] Reconciled single active mining package for ${updatedCount} existing account(s).`);
    }
  } catch (err) {
    console.warn('[Migration] Single mining package migration warning:', err && err.message ? err.message : err);
  }
}

function saveUserState(userId, state) {
  const cleanId = cleanUserIdStr(userId);
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    throw new Error('INVALID_USER_ID: Valid Telegram user ID is required.');
  }

  const kvKey = getCanonicalUserKey(cleanId);
  const disk = loadDiskStore();
  const normalized = hydrateUserState(state, cleanId);

  disk[kvKey] = normalized;
  disk[cleanId] = normalized;
  const idx = Array.isArray(disk[USER_INDEX_KEY]) ? disk[USER_INDEX_KEY] : [];
  if (!idx.includes(cleanId)) {
    idx.push(cleanId);
    disk[USER_INDEX_KEY] = idx;
  }
  writeDiskStore(disk);
  return normalized;
}

function listAllUsersFromDisk() {
  const disk = loadDiskStore();
  const byId = new Map();
  const keys = Object.keys(disk);

  // Prefer canonical zenivora:user:<id> keys first
  keys.forEach(k => {
    if (k.startsWith('zenivora:user:')) {
      const uid = cleanUserIdStr(k.slice('zenivora:user:'.length));
      if (!uid || uid === 'anonymous' || uid === 'undefined' || uid === 'null') return;
      const val = disk[k];
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        byId.set(uid, hydrateUserState(val, uid));
      }
    }
  });

  // Include legacy bare ID entries if not already loaded
  keys.forEach(k => {
    if (k.startsWith('zenivora:')) return;
    const val = disk[k];
    if (val && typeof val === 'object' && !Array.isArray(val) && ('balance' in val || 'userId' in val || 'tasks' in val)) {
      const uid = cleanUserIdStr(val.userId || k);
      if (!uid || uid === 'anonymous' || uid === 'undefined' || uid === 'null') return;
      if (!byId.has(uid)) {
        byId.set(uid, hydrateUserState(val, uid));
      }
    }
  });

  return Array.from(byId.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

function syncUserProfileFromHeaders(req, state) {
  const initDataHeader = req.headers['x-telegram-init-data'] || req.body?.initData;
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim();
  if (!initDataHeader || !botToken) return false;
  const tg = verifyTelegramInitData(initDataHeader, botToken);
  if (!tg.ok || tg.userId !== state.userId) return false;
  let changed = false;
  if (!state.security || typeof state.security !== 'object') state.security = {};
  if (!state.security.boundTelegramUserId) {
    state.security.boundTelegramUserId = tg.userId;
    changed = true;
  }
  if (tg.username && tg.username !== state.username) {
    state.username = tg.username;
    changed = true;
  }
  if (tg.firstName && tg.firstName !== state.firstName) {
    state.firstName = tg.firstName;
    changed = true;
  }
  if (tg.lastName && tg.lastName !== state.lastName) {
    state.lastName = tg.lastName;
    changed = true;
  }
  if (tg.photoUrl && tg.photoUrl !== state.photoUrl) {
    state.photoUrl = tg.photoUrl;
    changed = true;
  }
  if (changed) saveUserState(state.userId, state);
  return changed;
}

function getGlobalWithdrawals() {
  const disk = loadDiskStore();
  return normalizeWithdrawals(disk[WITHDRAWAL_INDEX_KEY]);
}

function upsertGlobalWithdrawal(record) {
  const disk = loadDiskStore();
  const list = normalizeWithdrawals(disk[WITHDRAWAL_INDEX_KEY]);
  const idx = list.findIndex(item => item.id === record.id);
  if (idx >= 0) {
    list[idx] = record;
  } else {
    list.unshift(record);
  }
  disk[WITHDRAWAL_INDEX_KEY] = list;
  writeDiskStore(disk);
}

function getGlobalDeposits() {
  const disk = loadDiskStore();
  return normalizeDeposits(disk[DEPOSIT_INDEX_KEY]);
}

function upsertGlobalDeposit(record) {
  const disk = loadDiskStore();
  const list = normalizeDeposits(disk[DEPOSIT_INDEX_KEY]);
  const idx = list.findIndex(item => item.id === record.id);
  if (idx >= 0) {
    list[idx] = record;
  } else {
    list.unshift(record);
  }
  disk[DEPOSIT_INDEX_KEY] = list;
  disk[`zenivora:deposit:${record.id}`] = record;
  if (record.txid) {
    disk[`zenivora:deposit:tx:${record.txid.toLowerCase()}`] = record.id;
  }
  writeDiskStore(disk);
}

function unlockMatureDepositsForUser(state, now = Date.now()) {
  if (!state || !Array.isArray(state.deposits) || state.deposits.length === 0) {
    return false;
  }
  const changed = unlockMatureDepositsSync(state, now, {
    lockSet: depositUnlockLocks,
    isAlreadyUnlocked: (depId) => {
      const freshDisk = loadDiskStore();
      return freshDisk[`zenivora:deposit:unlocked:${depId}`] || null;
    },
    recordUnlock: (updatedDep, unlockAmount) => {
      const freshDisk = loadDiskStore();
      freshDisk[`zenivora:deposit:unlocked:${updatedDep.id}`] = {
        depositId: updatedDep.id,
        userId: state.userId,
        amount: unlockAmount,
        unlockedAt: now
      };
      writeDiskStore(freshDisk);
      upsertGlobalDeposit(updatedDep);
    }
  });

  if (changed) {
    saveUserState(state.userId, state);
  }
  return changed;
}

function syncDepositMiningForUser(state, cfg = null, now = Date.now(), options = {}) {
  const activeCfg = cfg || getAppConfig();
  const result = syncDepositMiningState(state, activeCfg, now, options);
  if (result.shouldPersist && !options.skipSave && state && state.userId) {
    saveUserState(state.userId, state);
  }
  return result;
}

function processAllMatureDeposits(now = Date.now()) {
  const cfg = getAppConfig();
  const all = getGlobalDeposits();
  const credited = all.filter(d => d.status === 'Locked (120h)' || (d.status === 'Completed' && d.credited));
  const seenUsers = new Set();
  let unlockedCount = 0;
  for (const dep of credited) {
    if (!dep.userId || seenUsers.has(dep.userId)) continue;
    seenUsers.add(dep.userId);
    try {
      const state = getUserState(dep.userId);
      if (unlockMatureDepositsForUser(state, now)) {
        unlockedCount += 1;
      }
      syncDepositMiningForUser(state, cfg, now, { accrueOnly: true });
    } catch (e) {}
  }
  return unlockedCount;
}

const DEFAULT_PUBLIC_TURNSTILE_SITE_KEY = '0x4AAAAAAGxS__8eFD3_1xEE';

function getRequestHostname(req) {
  if (!req || !req.headers) return '';
  const forwarded = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const host = forwarded || String(req.headers.host || '').trim();
  return host.toLowerCase().replace(/:\d+$/, '');
}

function resolveTurnstileConfig(reqHost = '') {
  const cleanHost = String(reqHost || '').trim().toLowerCase().replace(/:\d+$/, '');
  const isPreviewHost = isPreviewHostname(cleanHost);
  const devSiteKey = String(process.env.TURNSTILE_DEV_SITE_KEY || '').trim();
  const devSecretKey = String(process.env.TURNSTILE_DEV_SECRET_KEY || '').trim();

  if (isPreviewHost && devSiteKey && devSecretKey) {
    const isTestKey =
      isKnownTurnstileTestSiteKey(devSiteKey) || isKnownTurnstileTestSecretKey(devSecretKey);
    return {
      siteKey: devSiteKey,
      secretKey: devSecretKey,
      enabled: true,
      configuredSecret: true,
      mode: 'managed',
      environment: 'preview',
      isTestKey,
      keySource: 'dev_override',
      hostname: cleanHost
    };
  }

  const envSiteKey = String(process.env.TURNSTILE_SITE_KEY || '').trim();
  const siteKey = envSiteKey || DEFAULT_PUBLIC_TURNSTILE_SITE_KEY;
  const secretKey = String(process.env.TURNSTILE_SECRET_KEY || '').trim();
  const isTestKey =
    isKnownTurnstileTestSiteKey(siteKey) || isKnownTurnstileTestSecretKey(secretKey);
  return {
    siteKey: siteKey || null,
    secretKey: secretKey || null,
    enabled: Boolean(siteKey && secretKey),
    configuredSecret: Boolean(secretKey),
    mode: 'managed',
    environment: isPreviewHost ? 'preview' : 'production',
    isTestKey,
    keySource: envSiteKey ? 'env' : 'default',
    hostname: cleanHost
  };
}

function loadSecurityState(nowMs = Date.now()) {
  const disk = loadDiskStore();
  return normalizeSecurityStore(disk[SECURITY_STATE_KEY] || {}, nowMs);
}

function saveSecurityState(secStore, nowMs = Date.now()) {
  const disk = loadDiskStore();
  const normalized = normalizeSecurityStore(secStore, nowMs);
  disk[SECURITY_STATE_KEY] = normalized;
  writeDiskStore(disk);
  return normalized;
}

function extractRequestSecurityContext(req, body = {}, secStore = null) {
  const rawIp = extractTrustedClientIp(req.headers, req.socket?.remoteAddress || '');
  const deviceId = normalizeClientDeviceId(req.headers['x-zenivora-device-id'] || body?.deviceId);
  const salt = secStore?.salt || process.env.ADMIN_SECRET || resolveTelegramBotToken() || 'zenivora-local-salt';
  const ipHash = rawIp && rawIp !== 'unknown' ? computeHmacHexNode(rawIp, salt) : 'unknown';
  const deviceHash = deviceId ? computeHmacHexNode(deviceId, salt) : null;
  return { rawIp, ipHash, deviceIdPresent: Boolean(deviceId), deviceHash };
}

function applyRiskAssessmentToUserState(userState, risk, secCtx = {}, nowMs = Date.now()) {
  if (!userState || typeof userState !== 'object') return;
  if (!userState.security || typeof userState.security !== 'object') userState.security = {};
  userState.security.riskLevel = risk.riskLevel;
  userState.security.riskScore = risk.riskScore;
  userState.security.riskSignals = risk.signals;
  userState.security.riskReasons = risk.reasons;
  userState.security.riskUpdatedAt = nowMs;
  userState.security.requiresAdditionalCaptcha = Boolean(risk.requiresAdditionalCaptcha);
  userState.security.blockedByRisk = Boolean(risk.blockedByRisk);
  if (secCtx.ipHash && secCtx.ipHash !== 'unknown') userState.security.ipHash = secCtx.ipHash;
  if (secCtx.deviceHash) userState.security.deviceHash = secCtx.deviceHash;
}

function tryAutoVerifyPendingReferral(referredState, {
  secStore = null,
  secCtx = {},
  botConfigured = false,
  tgVerified = false,
  freshInteractiveChallenge = false,
  now = Date.now()
} = {}) {
  const cleanId = cleanUserIdStr(referredState?.userId);
  const referrerId = cleanUserIdStr(referredState?.referralData?.referredBy);
  if (!referrerId || !/^\d+$/.test(referrerId)) {
    return { autoVerified: false, reason: 'NO_REFERRER' };
  }
  if (referredState.referralData?.verified === true && referredState.referralData?.status !== 'reverification_required') {
    return { autoVerified: false, alreadyVerified: true, reason: 'ALREADY_VERIFIED' };
  }
  if (referredState.referralData?.status === 'rejected_risk') {
    return { autoVerified: false, blockedByRisk: true, reason: 'ADMIN_REJECTED' };
  }
  if (referredState.referralData?.riskOverriddenByAdmin === true) {
    return { autoVerified: false, reason: 'ADMIN_ALREADY_HANDLED' };
  }

  const mt = referredState.referralData?.mandatoryTasks || {};
  const chJoined = hasConfirmedTelegramJoin(mt.channel);
  const grJoined = hasConfirmedTelegramJoin(mt.group);
  if (!chJoined || !grJoined) {
    return { autoVerified: false, reason: 'MANDATORY_TASKS_INCOMPLETE' };
  }

  const tsCfg = resolveTurnstileConfig();
  const store = secStore || loadSecurityState(now);
  const captchaVerified = Boolean(referredState.security?.captchaVerified === true);

  const referrerExists = userExistsInDisk(referrerId);
  const referrerState = referrerExists ? getUserState(referrerId) : null;
  const diskSnapshot = loadDiskStore();
  const lookupFn = (id) => diskSnapshot[getCanonicalUserKey(id)] || diskSnapshot[id] || null;
  const circular = hasCircularReferralAncestor(referrerId, cleanId, lookupFn);
  const trustedSignals = collectTrustedRiskSignals({
    userState: referredState,
    expectedReferrerId: referrerId,
    lookupUser: lookupFn,
    circularReferral: circular,
    nowMs: now
  });

  const risk = assessReferralRisk({
    store,
    userState: referredState,
    ipHash: secCtx.ipHash || referredState.security?.ipHash || null,
    deviceHash: secCtx.deviceHash || referredState.security?.deviceHash || null,
    botConfigured,
    tgVerified,
    turnstileConfigured: tsCfg.enabled,
    requireCaptchaForLowRisk: false,
    captchaVerified,
    freshInteractiveChallenge,
    allowMultiAccount: true,
    botAccount: trustedSignals.botAccount,
    identityConflict: trustedSignals.identityConflict,
    unusualChainPattern: trustedSignals.unusualChainPattern,
    circularReferral: trustedSignals.circularReferral,
    rewardClaimCount: trustedSignals.rewardClaimCount,
    nowMs: now
  });

  const isAlreadyVerified = Boolean(
    referredState.referralData?.verified === true ||
    (Number(referredState.referralData?.verifiedAt) > 0 && referredState.referralData?.status !== 'pending')
  );
  const canDowngradeRisk = !isAlreadyVerified || canRiskDowngradeVerifiedReferral(risk);

  if (canDowngradeRisk) {
    applyRiskAssessmentToUserState(referredState, risk, secCtx, now);
  }

  if (risk.blockedByRisk && canDowngradeRisk) {
    referredState.referralData.verified = false;
    referredState.referralData.status = 'flagged_high_risk';
    referredState.referralData.commissionEligible = false;
    referredState.referralData.blockedByRisk = true;
    appendSecurityAuditEvent(store, {
      type: 'referral_flagged_high_risk',
      userId: cleanId,
      riskLevel: risk.riskLevel,
      ipHash: secCtx.ipHash,
      deviceHash: secCtx.deviceHash,
      reason: risk.reasons.join('; ')
    }, now);
    saveSecurityState(store, now);
    saveUserState(cleanId, referredState);
    return {
      autoVerified: false,
      blockedByRisk: true,
      risk,
      reason: 'RISK_BLOCKED',
      message: 'Your referral is under security review by an administrator.'
    };
  }

  if (risk.requiresAdditionalCaptcha && !isAlreadyVerified) {
    referredState.referralData.verified = false;
    referredState.referralData.status = 'pending';
    referredState.referralData.commissionEligible = false;
    referredState.security.captchaVerified = false; // require fresh interactive Turnstile pass
    appendSecurityAuditEvent(store, {
      type: 'referral_medium_challenge',
      userId: cleanId,
      riskLevel: 'MEDIUM',
      ipHash: secCtx.ipHash,
      deviceHash: secCtx.deviceHash,
      reason: risk.reasons.join('; ')
    }, now);
    saveSecurityState(store, now);
    saveUserState(cleanId, referredState);
    return {
      autoVerified: false,
      requiresAdditionalCaptcha: true,
      risk,
      reason: 'CAPTCHA_ADDITIONAL_REQUIRED',
      message: 'Please complete an additional security check to finalize referral verification.'
    };
  }

  const atomicResult = awardReferralGiftAtomicallyDisk({
    referredId: cleanId,
    referrerId,
    source: 'auto_verify',
    now,
    fallbackReferredState: referredState,
    mutate: ({ freshReferredState, freshReferrerState, suppressPackAward }) => {
      const snap = loadDiskStore();
      const freshLookup = (id) => snap[getCanonicalUserKey(id)] || snap[id] || null;
      const resOutcome = verifyMandatoryReferralMembership(
        freshReferrerState,
        freshReferredState,
        {
          channel: {
            ok: true,
            joined: true,
            telegramStatus: mt.channel.telegramStatus,
            ...(mt.channel.is_member !== undefined ? { is_member: mt.channel.is_member } : {}),
            ...(mt.channel.isMember !== undefined ? { isMember: mt.channel.isMember } : {}),
            checkedAt: Number(mt.channel.checkedAt) || now
          },
          group: {
            ok: true,
            joined: true,
            telegramStatus: mt.group.telegramStatus,
            ...(mt.group.is_member !== undefined ? { is_member: mt.group.is_member } : {}),
            ...(mt.group.isMember !== undefined ? { isMember: mt.group.isMember } : {}),
            checkedAt: Number(mt.group.checkedAt) || now
          }
        },
        { now, lookupUser: freshLookup }
      );
      let packsAwarded = Number(resOutcome.packsAwarded) || 0;
      if (suppressPackAward && packsAwarded > 0 && freshReferrerState) {
        rollbackAwardedGiftPackOnReferrerDisk(freshReferrerState, cleanId, packsAwarded);
        packsAwarded = 0;
        resOutcome.packsAwarded = 0;
        resOutcome.credited = false;
        resOutcome.newlyVerified = false;
        resOutcome.alreadyVerified = true;
      }
      if (resOutcome.ok && resOutcome.verified) {
        if (!freshReferredState.referralData || typeof freshReferredState.referralData !== 'object') {
          freshReferredState.referralData = {};
        }
        freshReferredState.referralData.blockedByRisk = false;
      }
      return {
        outcome: resOutcome,
        shouldPersistReferred: true,
        shouldPersistReferrer: Boolean(freshReferrerState && (resOutcome.newlyVerified || (resOutcome.ok && resOutcome.verified))),
        packsAwarded: (resOutcome.newlyVerified && packsAwarded > 0) ? packsAwarded : 0
      };
    },
    afterPersist: ({ packsAwarded, outcome: resOutcome }) => {
      if (resOutcome.ok && resOutcome.verified && referrerId) {
        refreshReferrerTotalCountBestEffortDisk(referrerId);
      }
      if (packsAwarded > 0) {
        triggerMysteryPackNotificationDisk({
          userId: referrerId,
          source: 'referral',
          grantId: cleanId,
          now,
          queueOnly: true
        });
      }
    }
  });

  if (!atomicResult.ok) {
    if (secStore) saveSecurityState(store, now);
    return {
      autoVerified: false,
      ok: false,
      statusCode: atomicResult.statusCode || 409,
      error: atomicResult.error,
      reason: atomicResult.error,
      inProgress: Boolean(atomicResult.inProgress),
      message: atomicResult.message
    };
  }

  const outcome = atomicResult.outcome;
  if (atomicResult.referredState) {
    referredState.referralData = atomicResult.referredState.referralData;
  }
  if (secStore) saveSecurityState(store, now);

  return {
    autoVerified: Boolean(outcome?.ok && outcome?.verified),
    outcome,
    risk
  };
}

async function reconcilePendingReferralsBatch({
  cursor = 0,
  batchSize = 25,
  dryRun = true,
  includeFlagged = true,
  now = Date.now(),
  membershipVerifier = null
} = {}) {
  const tasksConfig = getTasksConfig();
  const allUsers = listAllUsersFromDisk();
  const safeCursor = Math.max(0, parseInt(cursor, 10) || 0);
  const safeBatchSize = Math.min(50, Math.max(1, parseInt(batchSize, 10) || 25));
  const slice = allUsers.slice(safeCursor, safeCursor + safeBatchSize);
  const verifyFn = typeof membershipVerifier === 'function'
    ? membershipVerifier
    : (uid) => verifyBothMandatoryTelegramMemberships(tasksConfig, uid);

  const hardSignals = new Set(HARD_ABUSE_RISK_SIGNALS);
  const stats = {
    verified: 0,
    wouldVerify: 0,
    unverified: 0,
    skippedAlreadyVerified: 0,
    skippedNoReferrer: 0,
    skippedApiError: 0,
    skippedHardRisk: 0,
    skippedRejected: 0,
    skippedInProgress: 0,
    packsAwarded: 0,
    packsWouldAward: 0
  };
  const items = [];
  const dirtyReferrers = new Set();

  for (const userState of slice) {
    const cleanId = cleanUserIdStr(userState?.userId);
    const referrerId = cleanUserIdStr(userState?.referralData?.referredBy);
    if (!cleanId || !referrerId || !/^\d+$/.test(referrerId)) {
      stats.skippedNoReferrer += 1;
      continue;
    }
    const status = String(userState?.referralData?.status || '').toLowerCase();
    if (status === 'rejected_risk' || status === 'rejected') {
      stats.skippedRejected += 1;
      continue;
    }
    if (userState?.referralData?.verified === true && status !== 'reverification_required' && hasAuthoritativeMandatoryMemberships(userState)) {
      stats.skippedAlreadyVerified += 1;
      continue;
    }
    if (status === 'flagged_high_risk' && !includeFlagged) {
      stats.skippedHardRisk += 1;
      continue;
    }

    const membershipApiCheck = await verifyFn(cleanId);
    if (!membershipApiCheck || !membershipApiCheck.ok || membershipApiCheck.channel?.ok === false || membershipApiCheck.group?.ok === false) {
      stats.skippedApiError += 1;
      items.push({ userId: cleanId, referrerId, action: 'skipped_api_error', error: membershipApiCheck?.error || 'TELEGRAM_ERROR' });
      continue;
    }

    const chJoined = membershipApiCheck.channel?.joined === true;
    const grJoined = membershipApiCheck.group?.joined === true;
    if (!chJoined || !grJoined) {
      stats.unverified += 1;
      items.push({ userId: cleanId, referrerId, action: 'remain_unverified', channelJoined: chJoined, groupJoined: grJoined });
      continue;
    }

    const diskSnapshot = loadDiskStore();
    const lookupFn = (id) => diskSnapshot[getCanonicalUserKey(id)] || diskSnapshot[id] || null;
    const referrerState = userExistsInDisk(referrerId) ? getUserState(referrerId) : null;
    const circular = hasCircularReferralAncestor(referrerId, cleanId, lookupFn);
    const signals = collectTrustedRiskSignals({
      userState,
      membershipCheck: membershipApiCheck,
      expectedReferrerId: referrerId,
      lookupUser: lookupFn,
      circularReferral: circular,
      nowMs: now
    });
    const storedSignals = Array.isArray(userState?.security?.riskSignals) ? userState.security.riskSignals : [];
    const hasHardRisk =
      signals.botAccount ||
      signals.identityConflict ||
      signals.unusualChainPattern ||
      signals.circularReferral ||
      signals.rewardClaimCount >= DEFAULT_ANTI_FRAUD_CONFIG.rewardClaimHighThreshold ||
      cleanId === referrerId ||
      storedSignals.some(s => hardSignals.has(s) && s !== 'invalid_telegram_auth');

    if (hasHardRisk) {
      stats.skippedHardRisk += 1;
      items.push({ userId: cleanId, referrerId, action: 'skipped_hard_risk' });
      continue;
    }

    const alreadyAwarded = Boolean(
      userState?.referralData?.verified === true ||
      Number(userState?.referralData?.verifiedAt) > 0 ||
      userState?.referralData?.packAwarded === true ||
      userState?.referralData?.giftPackAwarded === true ||
      hasReferrerRecordedGiftAward(referrerState, cleanId)
    );
    const canAwardPack = Boolean(referrerState && !alreadyAwarded);

    if (dryRun) {
      stats.wouldVerify += 1;
      if (canAwardPack) stats.packsWouldAward += 1;
      items.push({ userId: cleanId, referrerId, action: 'would_verify', wouldAwardPack: canAwardPack ? 1 : 0 });
      continue;
    }

    const atomicResult = awardReferralGiftAtomicallyDisk({
      referredId: cleanId,
      referrerId,
      source: 'reconcile_backfill',
      now,
      fallbackReferredState: userState,
      mutate: ({ freshReferredState, freshReferrerState, suppressPackAward }) => {
        const snap = loadDiskStore();
        const freshLookup = (id) => snap[getCanonicalUserKey(id)] || snap[id] || null;
        const resOutcome = verifyMandatoryReferralMembership(
          freshReferrerState,
          freshReferredState,
          { channel: membershipApiCheck.channel, group: membershipApiCheck.group },
          { now, lookupUser: freshLookup }
        );
        let packsAwarded = Number(resOutcome.packsAwarded) || 0;
        if (suppressPackAward && packsAwarded > 0 && freshReferrerState) {
          rollbackAwardedGiftPackOnReferrerDisk(freshReferrerState, cleanId, packsAwarded);
          packsAwarded = 0;
          resOutcome.packsAwarded = 0;
          resOutcome.credited = false;
          resOutcome.newlyVerified = false;
        }
        if (resOutcome.ok && resOutcome.verified) {
          if (!freshReferredState.referralData || typeof freshReferredState.referralData !== 'object') {
            freshReferredState.referralData = {};
          }
          freshReferredState.referralData.blockedByRisk = false;
          if (!freshReferredState.security || typeof freshReferredState.security !== 'object') {
            freshReferredState.security = {};
          }
          freshReferredState.security.blockedByRisk = false;
          freshReferredState.security.requiresAdditionalCaptcha = false;
          freshReferredState.security.riskLevel = 'LOW';
        }
        return {
          outcome: resOutcome,
          shouldPersistReferred: Boolean(resOutcome.ok && resOutcome.verified),
          shouldPersistReferrer: Boolean(freshReferrerState && resOutcome.ok && resOutcome.verified),
          packsAwarded: (resOutcome.ok && resOutcome.verified && packsAwarded > 0) ? packsAwarded : 0
        };
      }
    });

    if (!atomicResult.ok) {
      if (atomicResult.inProgress) {
        stats.skippedInProgress += 1;
        items.push({ userId: cleanId, referrerId, action: 'skipped_in_progress', error: atomicResult.error });
        continue;
      }
      stats.skippedApiError += 1;
      items.push({ userId: cleanId, referrerId, action: 'skipped_error', error: atomicResult.error || 'ATOMIC_ERROR' });
      continue;
    }

    const outcome = atomicResult.outcome;
    const packsAwarded = Number(atomicResult.packsAwarded) || 0;
    if (outcome?.ok && outcome?.verified) {
      if (packsAwarded > 0) stats.packsAwarded += packsAwarded;
      if (referrerId) dirtyReferrers.add(referrerId);
      stats.verified += 1;
      items.push({
        userId: cleanId,
        referrerId,
        action: atomicResult.alreadyAwarded ? 'already_verified' : 'verified',
        packsAwarded
      });
    } else {
      stats.unverified += 1;
      items.push({ userId: cleanId, referrerId, action: 'remain_unverified', error: outcome?.error || null });
    }
  }

  if (!dryRun && dirtyReferrers.size > 0) {
    for (const rId of dirtyReferrers) {
      refreshReferrerTotalCountBestEffortDisk(rId);
    }
  }

  const nextCursor = safeCursor + slice.length;
  return {
    ok: true,
    success: true,
    dryRun: Boolean(dryRun),
    cursor: safeCursor,
    nextCursor,
    batchSize: safeBatchSize,
    totalUsers: allUsers.length,
    processed: slice.length,
    hasMore: nextCursor < allUsers.length,
    stats,
    items
  };
}

function buildPublicAppConfigPayload(reqHost = '') {
  const cfg = getAppConfig();
  const tasks = getTasksConfig().filter(t => t.enabled);
  const announcement = getActiveAnnouncement(cfg);
  const specialEvents = getActiveSpecialEvents(cfg, Date.now());
  const ts = resolveTurnstileConfig(reqHost);
  return {
    ok: true,
    success: true,
    maintenanceMode: Boolean(cfg.maintenanceMode),
    maintenanceMessage: cfg.maintenanceMessage,
    minDeposit: cfg.minDeposit,
    minWithdrawal: cfg.minWithdrawal,
    withdrawalFee: cfg.withdrawalFee,
    depositAddress: cfg.depositAddress,
    payoutChannelUrl: cfg.payoutChannelUrl,
    supportUrl: cfg.supportUrl,
    miningEnabled: Boolean(cfg.miningEnabled),
    freeMiningReward: cfg.freeMiningReward,
    miningTiers: cfg.miningTiers.filter(t => t.enabled),
    referralRates: cfg.referralRates,
    announcement,
    specialEvents,
    newYearCampaign: (() => {
      const ny = normalizeNewYearCampaignConfig(cfg.newYearCampaign);
      const nyNow = Date.now();
      const nyActive = isCampaignWindowActive(ny, nyNow);
      return {
        enabled: ny.enabled,
        active: nyActive,
        expired: isCampaignExpired(ny, nyNow),
        campaignId: ny.campaignId,
        campaignName: ny.campaignName,
        activatedAt: ny.activatedAt,
        endsAt: ny.endsAt,
        durationMs: ny.durationMs,
        originalDurationMs: 72 * 60 * 60 * 1000,
        extensionMs: 48 * 60 * 60 * 1000,
        durationHours: 120,
        extended: true,
        extendedHours: 48,
        minDeposit: ny.minDeposit,
        bonusPercent: ny.bonusPercent,
        bonusLockMs: ny.bonusLockMs,
        dailyRateSource: ny.dailyRateSource,
        remainingMs: nyActive && ny.endsAt ? Math.max(0, ny.endsAt - nyNow) : 0
      };
    })(),
    tasks,
    turnstile: {
      enabled: ts.enabled,
      siteKey: ts.siteKey,
      configuredSecret: ts.configuredSecret,
      mode: ts.mode,
      environment: ts.environment,
      isTestKey: ts.isTestKey,
      keySource: ts.keySource,
      activeHostname: ts.hostname || null,
      sessionTtlSec: Math.floor(DEFAULT_ANTI_FRAUD_CONFIG.captchaSessionTtlMs / 1000)
    },
    serverTime: Date.now()
  };
}

function setNoStoreHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

function isCaptchaExemptApiPath(reqPath) {
  const pathname = String(reqPath || '').toLowerCase().replace(/\/$/, '') || '/';
  if (pathname.startsWith('/admin/')) return true;
  return (
    pathname === '/app/config' ||
    pathname === '/captcha/verify' ||
    pathname === '/captcha/status' ||
    pathname === '/referrals/captcha/verify' ||
    pathname === '/gifts/activity' ||
    pathname === '/telegram/webhook'
  );
}

function isDailyMiningClaimApiPath(reqPath) {
  const pathname = String(reqPath || '').toLowerCase().replace(/\/$/, '') || '/';
  return (
    pathname === '/mining/claim' ||
    pathname === '/mining/free/claim' ||
    pathname === '/mining/deposit/claim' ||
    pathname === '/api/mining/claim' ||
    pathname === '/api/mining/free/claim' ||
    pathname === '/api/mining/deposit/claim'
  );
}

// =====================================================
// PUBLIC APP CONFIG & TASK CONFIG ROUTES
// =====================================================
app.get('/api/app/config', (req, res) => {
  try {
    setNoStoreHeaders(res);
    res.json(buildPublicAppConfigPayload(getRequestHostname(req)));
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'CONFIG_ERROR', message: 'Failed to load app config.' });
  }
});

app.get('/api/captcha/status', (req, res) => {
  setNoStoreHeaders(res);
  const tsCfg = resolveTurnstileConfig(getRequestHostname(req));
  if (!tsCfg.enabled) {
    return res.json({
      ok: true,
      success: true,
      turnstileEnabled: false,
      configuredSecret: false,
      verified: true,
      captchaVerified: true,
      expiresAt: null
    });
  }
  const auth = authenticateReferralRequest(req);
  if (!auth.ok) {
    return res.status(auth.statusCode || 401).json({
      ok: false,
      success: false,
      turnstileEnabled: true,
      verified: false,
      captchaVerified: false,
      error: auth.error,
      message: auth.message
    });
  }
  const now = Date.now();
  const secStore = loadSecurityState(now);
  const userState = userExistsInDisk(auth.userId) ? getUserState(auth.userId) : null;
  const sessionToken = req.headers[CAPTCHA_SESSION_HEADER.toLowerCase()] || '';
  const sessionCheck = evaluateUserDailyVerification({
    userState,
    secStore,
    userId: auth.userId,
    sessionToken,
    verifiedTelegram: Boolean(auth.verifiedTelegram),
    nowMs: now
  });
  return res.json({
    ok: true,
    success: true,
    turnstileEnabled: true,
    configuredSecret: true,
    verified: sessionCheck.ok,
    captchaVerified: sessionCheck.ok,
    expiresAt: sessionCheck.ok ? sessionCheck.expiresAt : null,
    verificationMode: sessionCheck.ok ? sessionCheck.verificationMode : null,
    sessionTtlSec: Math.floor(DEFAULT_ANTI_FRAUD_CONFIG.captchaSessionTtlMs / 1000),
    error: sessionCheck.ok ? null : sessionCheck.error
  });
});

// Enforce verified Telegram identity (when TELEGRAM_BOT_TOKEN set) and 24h user-bound CAPTCHA verification (when TURNSTILE_SECRET_KEY set) across protected user API routes
app.use('/api', (req, res, next) => {
  if (req.method === 'OPTIONS' || isCaptchaExemptApiPath(req.path)) {
    return next();
  }
  const tsCfg = resolveTurnstileConfig(getRequestHostname(req));
  const botConfigured = Boolean(resolveTelegramBotToken());
  if (!tsCfg.enabled && !botConfigured) {
    return next();
  }
  const auth = authenticateReferralRequest(req);
  if (!auth.ok) {
    return res.status(auth.statusCode || 401).json({
      ok: false,
      success: false,
      error: auth.error,
      message: auth.message
    });
  }
  req.zenivoraAuth = auth;
  if (tsCfg.enabled && isDailyMiningClaimApiPath(req.path)) {
    const now = Date.now();
    const secStore = loadSecurityState(now);
    const userState = userExistsInDisk(auth.userId) ? getUserState(auth.userId) : null;
    const sessionToken = req.headers[CAPTCHA_SESSION_HEADER.toLowerCase()] || '';
    const sessionCheck = evaluateUserDailyVerification({
      userState,
      secStore,
      userId: auth.userId,
      sessionToken,
      verifiedTelegram: Boolean(auth.verifiedTelegram),
      nowMs: now
    });
    if (!sessionCheck.ok) {
      if (sessionCheck.error === 'CAPTCHA_SESSION_EXPIRED') {
        saveSecurityState(secStore, now);
      } else if (sessionCheck.error === 'CAPTCHA_SESSION_USER_MISMATCH') {
        appendSecurityAuditEvent(secStore, {
          type: 'cross_user_session_attempt',
          userId: auth.userId,
          reason: 'CAPTCHA_SESSION_USER_MISMATCH'
        }, now);
        saveSecurityState(secStore, now);
      }
      return res.status(sessionCheck.statusCode || 403).json({
        ok: false,
        success: false,
        captchaRequired: sessionCheck.error !== 'USER_SUSPENDED' && sessionCheck.error !== 'INVALID_USER_ID',
        error: sessionCheck.error,
        message: sessionCheck.message
      });
    }
  }
  next();
});

// Task Status Route
app.get('/api/tasks/status', (req, res) => {
  try {
    const userId = req.query.userId || 'anonymous';
    const state = getUserState(userId);
    syncUserProfileFromHeaders(req, state);
    const now = Date.now();
    unlockMatureDepositsForUser(state, now);
    const dailyBonusRes = ensureDailyDepositGiftPackBonus(state, { now });
    if (dailyBonusRes.granted) {
      saveUserState(state.userId, state);
      triggerMysteryPackNotificationDisk({
        userId: state.userId,
        source: 'deposit_bonus',
        grantId: dailyBonusRes.grantId || `${state.userId}_${dailyBonusRes.utcDate}`,
        now
      });
    }
    const rawCfg = getAppConfig();
    const appPayload = buildPublicAppConfigPayload(getRequestHostname(req));
    const miningSync = syncDepositMiningForUser(state, appPayload, now, { accrueOnly: true, skipSave: true });
    syncCampaignBonusMiningState(state, rawCfg, now, { accrueOnly: true });
    const newYearCampaign = buildPublicNewYearCampaignPayload(state, rawCfg.newYearCampaign, now, rawCfg);
    const campaignRewardHistory = getCampaignRewardHistorySliceDisk(state, 50);
    const freeMining = getFreeMiningTiming(state, now);
    const balances = calculateUserBalances(state);
    const allUsersForTasks = listAllUsersFromDisk();
    const refTreeForUser = buildReferralTreeForUser(state.userId, allUsersForTasks);
    const milestoneStatus = buildReferralMilestoneStatus(state, allUsersForTasks);
    const tasksConfigList = getTasksConfig();
    const referralVerification = getReferralVerificationStatusPayload(state, tasksConfigList, {
      botConfigured: Boolean(resolveTelegramBotToken()),
      turnstileEnabled: resolveTurnstileConfig(getRequestHostname(req)).enabled
    });
    res.json({
      ok: true,
      success: true,
      userId: state.userId,
      username: state.username,
      firstName: state.firstName,
      photoUrl: (typeof state.photoUrl === 'string' && /^https:\/\/[^\s"'<>]+$/.test(state.photoUrl.trim())) ? state.photoUrl.trim().slice(0, 512) : null,
      status: state.status,
      miningDisabled: state.miningDisabled,
      tasks: { ...(state.tasks || {}), ...milestoneStatus.tasksPatch },
      verifiedDirectReferralCount: milestoneStatus.verifiedDirectReferralCount,
      referralMilestones: milestoneStatus.milestones,
      balance: balances.withdrawableBalance,
      withdrawableBalance: balances.withdrawableBalance,
      lockedBalance: balances.lockedBalance,
      totalBalance: balances.totalBalance,
      lockedDeposits: getActiveLockedDeposits(state.deposits),
      lockedBonusBalance: newYearCampaign.lockedBonusBalance,
      campaignBonuses: newYearCampaign.bonuses,
      campaignRewardHistory,
      newYearCampaign,
      serverTime: now,
      reservedBalance: state.reservedBalance || 0.00,
      totalEarned: state.totalEarned,
      miningEarnings: state.miningEarnings || 0.00,
      referralEarnings: state.referralEarnings || 0.00,
      totalReferrals: refTreeForUser.totalVerifiedReferrals,
      totalVerifiedReferrals: refTreeForUser.totalVerifiedReferrals,
      lifetimeTotalReferrals: refTreeForUser.lifetimeTotalReferrals,
      totalDirectHistoryReferrals: refTreeForUser.totalDirectHistoryReferrals,
      totalPendingDirectReferrals: refTreeForUser.totalPendingDirectReferrals,
      miningPower: state.miningPower || 0.00,
      depositMining: miningSync.depositMining,
      miningSummary: miningSync.miningSummary,
      wallet: state.wallet || null,
      createdAt: state.createdAt || null,
      claimedTasks: state.claimedTasks || [],
      redeemedGiftCodes: state.redeemedGiftCodes || [],
      giftPacks: getGiftPackStatus(state, now, rawCfg.giftPackConfig),
      referralVerification,
      appConfig: appPayload,
      ...freeMining
    });
  } catch (err) {
    if (err.message && err.message.startsWith('INVALID_USER_ID')) {
      return res.status(400).json({ ok: false, error: 'INVALID_USER_ID', message: err.message });
    }
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

// Free Mining Status Route
app.get('/api/mining/free/status', (req, res) => {
  try {
    const userId = req.query.userId || 'anonymous';
    const state = getUserState(userId);
    const now = Date.now();
    unlockMatureDepositsForUser(state, now);
    const cfg = getAppConfig();
    const miningSync = syncDepositMiningForUser(state, cfg, now, { accrueOnly: true });
    const freeMining = getFreeMiningTiming(state, now);
    const balances = calculateUserBalances(state);
    res.json({
      ok: true,
      success: true,
      userId: state.userId,
      balance: balances.withdrawableBalance,
      withdrawableBalance: balances.withdrawableBalance,
      lockedBalance: balances.lockedBalance,
      totalBalance: balances.totalBalance,
      lockedDeposits: getActiveLockedDeposits(state.deposits),
      serverTime: now,
      totalEarned: state.totalEarned,
      miningEarnings: state.miningEarnings || 0.00,
      miningPower: state.miningPower || 0.00,
      miningEnabled: Boolean(cfg.miningEnabled && !state.miningDisabled),
      freeMiningReward: cfg.freeMiningReward,
      depositMining: miningSync.depositMining,
      miningSummary: miningSync.miningSummary,
      lastMiningClaim: state.lastMiningClaim || null,
      authoritativeDO: true,
      ...freeMining
    });
  } catch (err) {
    if (err.message && err.message.startsWith('INVALID_USER_ID')) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_USER_ID', message: err.message });
    }
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load free mining status.' });
  }
});

// Deposit Mining Status & Manual Sync/Claim Route
app.get('/api/mining/deposit/status', (req, res) => {
  try {
    const userId = req.query.userId || 'anonymous';
    const state = getUserState(userId);
    const now = Date.now();
    unlockMatureDepositsForUser(state, now);
    const cfg = getAppConfig();
    const miningSync = syncDepositMiningForUser(state, cfg, now, { accrueOnly: true });
    const balances = calculateUserBalances(state);
    res.json({
      ok: true,
      success: true,
      userId: state.userId,
      balance: balances.withdrawableBalance,
      withdrawableBalance: balances.withdrawableBalance,
      lockedBalance: balances.lockedBalance,
      totalBalance: balances.totalBalance,
      totalEarned: state.totalEarned,
      miningEarnings: state.miningEarnings || 0.00,
      miningPower: state.miningPower || 0.00,
      depositMining: miningSync.depositMining,
      miningSummary: miningSync.miningSummary,
      lastMiningClaim: state.lastMiningClaim || null,
      authoritativeDO: true,
      serverTime: now
    });
  } catch (err) {
    if (err.message && err.message.startsWith('INVALID_USER_ID')) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_USER_ID', message: err.message });
    }
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load deposit mining status.' });
  }
});

app.post('/api/mining/deposit/claim', handleUnifiedMiningClaimRequest);

function handleUnifiedMiningClaimRequest(req, res) {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  const { userId, idempotencyKey } = req.body || {};
  const cleanId = cleanUserIdStr(userId || req.query?.userId || req.zenivoraAuth?.userId);
  const rawIdempKey = typeof idempotencyKey === 'string' && idempotencyKey.trim()
    ? idempotencyKey.trim().slice(0, 96)
    : (typeof req.headers?.['x-idempotency-key'] === 'string' && req.headers['x-idempotency-key'].trim()
      ? req.headers['x-idempotency-key'].trim().slice(0, 96)
      : (typeof req.headers?.['idempotency-key'] === 'string' && req.headers['idempotency-key'].trim()
        ? req.headers['idempotency-key'].trim().slice(0, 96)
        : null));
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    return res.status(400).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'INVALID_USER_ID',
      message: 'Valid Telegram user ID is required to claim mining rewards.'
    });
  }

  if (freeMiningClaimLocks.has(cleanId)) {
    return res.status(429).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'CLAIM_IN_PROGRESS',
      message: 'Claim request already in progress. Please wait.'
    });
  }

  freeMiningClaimLocks.add(cleanId);
  try {
    const state = getUserState(cleanId);
    const now = Date.now();
    unlockMatureDepositsForUser(state, now);

    const claimResult = claimUnifiedDailyMining(state, cfg, now, {
      idempotencyKey: rawIdempKey,
      persistFn: (updatedState) => saveUserState(cleanId, updatedState)
    });

    if (!claimResult.ok) {
      if (claimResult.shouldPersistAccrual) {
        saveUserState(cleanId, state);
      }
      const nyPassive = syncCampaignBonusMiningState(state, cfg, now, { accrueOnly: true });
      const nyPayload = buildPublicNewYearCampaignPayload(state, cfg.newYearCampaign, now, cfg);
      return res.status(claimResult.statusCode || 429).json({
        ...claimResult,
        success: false,
        authoritativeDO: true,
        campaignBonusClaimed: 0,
        campaignBonusPendingAccrued: nyPassive.pendingAccrued,
        lockedBonusBalance: nyPassive.lockedBonusBalance,
        newYearCampaign: nyPayload,
        lockedDeposits: getActiveLockedDeposits(state.deposits)
      });
    }

    const depositClaimed = Number(claimResult.depositClaimed) || 0;
    let campaignBonusClaimed = 0;
    let nyBonusDailyReward = 0;
    if (!claimResult.idempotentReplay) {
      const nyBonusSync = syncCampaignBonusMiningState(state, cfg, now, {
        forceCommitAccrual: true,
        historyId: `NY2027-MINING-${cleanId}-${claimResult.lastFreeMiningClaimAt || now}`
      });
      campaignBonusClaimed = roundBalanceUsd(nyBonusSync.claimedAmount || 0);
      nyBonusDailyReward = nyBonusSync.dailyReward || 0;
      if ((Number(claimResult.freeClaimed) || 0) > 0 || depositClaimed > 0 || campaignBonusClaimed > 0) {
        recordRewardClaimTimestamp(state, now);
        saveUserState(cleanId, state);
      }
      if (depositClaimed > 0 && hasQualifyingDeposit(state, MIN_DEPOSIT_AMOUNT)) {
        const miningTxId = claimResult.commissionTxId || `MINING-DEP-${cleanId}-${claimResult.lastFreeMiningClaimAt || now}`;
        distributeReferralCommissionsForUserEvent(
          cleanId,
          depositClaimed,
          miningTxId,
          cfg,
          now,
          { sourceType: 'deposit_mining', minDeposit: MIN_DEPOSIT_AMOUNT }
        );
      }
    }

    const updatedBalances = calculateUserBalances(state);
    const nyAfterClaim = buildPublicNewYearCampaignPayload(state, cfg.newYearCampaign, now, cfg);
    return res.status(200).json({
      ...claimResult,
      reward: addBalanceUsd(Number(claimResult.reward) || 0, campaignBonusClaimed),
      campaignBonusClaimed,
      balance: updatedBalances.withdrawableBalance,
      withdrawableBalance: updatedBalances.withdrawableBalance,
      newBalance: updatedBalances.withdrawableBalance,
      totalBalance: updatedBalances.totalBalance,
      totalEarned: roundBalanceUsd(state.totalEarned || 0),
      miningEarnings: roundBalanceUsd(state.miningEarnings || 0),
      lockedBonusBalance: nyAfterClaim.lockedBonusBalance,
      newYearCampaign: nyAfterClaim,
      rewardBreakdown: {
        ...(claimResult.rewardBreakdown || {}),
        campaignBonusDailyReward: nyBonusDailyReward,
        campaignBonusClaimed
      },
      success: true,
      authoritativeDO: true,
      lockedDeposits: getActiveLockedDeposits(state.deposits)
    });
  } catch (err) {
    console.error('[Mining Claim Error]:', err);
    return res.status(500).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'SERVER_ERROR',
      message: 'Failed to claim mining reward. Please try again.'
    });
  } finally {
    freeMiningClaimLocks.delete(cleanId);
  }
}

// Unified & Free Mining Claim Routes (shared backend claim logic)
app.post('/api/mining/claim', handleUnifiedMiningClaimRequest);
app.post('/api/mining/free/claim', handleUnifiedMiningClaimRequest);

// Wallet Address Routes
app.get('/api/user/wallet', (req, res) => {
  try {
    const userId = req.query.userId || 'anonymous';
    const state = getUserState(userId);
    const balances = calculateUserBalances(state);
    res.json({
      ok: true,
      wallet: state.wallet || null,
      balance: balances.withdrawableBalance,
      withdrawableBalance: balances.withdrawableBalance,
      lockedBalance: balances.lockedBalance,
      totalBalance: balances.totalBalance,
      totalEarned: state.totalEarned,
      createdAt: state.createdAt || null
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Internal server error' });
  }
});

app.post('/api/user/wallet', (req, res) => {
  try {
    const { userId, wallet } = req.body || {};
    if (!wallet || typeof wallet !== 'string') {
      return res.status(400).json({ ok: false, error: 'Wallet address is required' });
    }
    const trimmed = wallet.trim();
    if (!/^0x[a-fA-F0-9]{40}$/.test(trimmed)) {
      return res.status(400).json({
        ok: false,
        error: 'Invalid BEP20 address. Must start with 0x and contain exactly 40 hexadecimal characters (42 total).'
      });
    }
    const state = getUserState(userId);
    if (state.status === 'suspended') {
      return res.status(403).json({ ok: false, error: 'Account suspended.' });
    }
    state.wallet = trimmed;
    saveUserState(userId, state);
    const balances = calculateUserBalances(state);
    res.json({
      ok: true,
      wallet: state.wallet,
      balance: balances.withdrawableBalance,
      withdrawableBalance: balances.withdrawableBalance,
      lockedBalance: balances.lockedBalance,
      totalBalance: balances.totalBalance,
      totalEarned: state.totalEarned,
      createdAt: state.createdAt || null
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: 'Failed to save wallet address' });
  }
});

// Gift Code Redemption Route
app.post('/api/gifts/redeem', (req, res) => {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  try {
    const { userId, code: rawCode } = req.body || {};
    const cleanId = cleanUserIdStr(userId);
    if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_USER_ID',
        message: 'Valid Telegram user ID is required.'
      });
    }

    const code = String(rawCode || '').trim().toUpperCase();
    if (!code || code.length < 3 || code.length > 40) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_CODE',
        message: 'Please enter a valid gift code.'
      });
    }

    const state = getUserState(cleanId);
    if (state.status === 'suspended') {
      return res.status(403).json({
        ok: false,
        success: false,
        error: 'USER_SUSPENDED',
        message: 'Your account is suspended.'
      });
    }

    const gifts = getGiftsConfig();
    const giftIdx = gifts.findIndex(g => g.code === code);
    if (giftIdx < 0) {
      return res.status(404).json({
        ok: false,
        success: false,
        error: 'GIFT_NOT_FOUND',
        message: 'Gift code not found.'
      });
    }

    const gift = gifts[giftIdx];
    if (!gift.enabled) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'GIFT_DISABLED',
        message: 'This gift code is no longer active.'
      });
    }

    const now = Date.now();
    if (gift.expiresAt && now > gift.expiresAt) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'GIFT_EXPIRED',
        message: 'This gift code has expired.'
      });
    }

    if (gift.usedCount >= gift.maxUses) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'GIFT_LIMIT_REACHED',
        message: 'This gift code has reached its maximum redemptions.'
      });
    }

    const alreadyRedeemed =
      (Array.isArray(state.redeemedGiftCodes) && state.redeemedGiftCodes.includes(code)) ||
      (Array.isArray(gift.redeemedBy) && gift.redeemedBy.some(r => String(r.userId) === cleanId));

    if (alreadyRedeemed) {
      return res.status(409).json({
        ok: false,
        success: false,
        error: 'ALREADY_REDEEMED',
        message: 'You have already redeemed this gift code.'
      });
    }

    const reward = roundUsd(gift.reward);
    state.balance = roundBalanceUsd(state.balance + reward);
    state.totalEarned = roundBalanceUsd((state.totalEarned || 0) + reward);
    if (!Array.isArray(state.redeemedGiftCodes)) state.redeemedGiftCodes = [];
    state.redeemedGiftCodes.push(code);
    if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
    state.rewardHistory.push({
      type: 'gift_code',
      taskId: `gift:${code}`,
      code,
      amount: reward,
      claimedAt: now
    });

    gift.usedCount = gift.usedCount + 1;
    gift.redeemedBy.unshift({
      userId: cleanId,
      username: state.username || null,
      amount: reward,
      redeemedAt: now
    });
    gift.updatedAt = now;
    gifts[giftIdx] = gift;

    saveUserState(cleanId, state);
    saveGiftsConfig(gifts);
    const balances = calculateUserBalances(state);

    res.json({
      ok: true,
      success: true,
      code,
      reward,
      newBalance: balances.withdrawableBalance,
      balance: balances.withdrawableBalance,
      withdrawableBalance: balances.withdrawableBalance,
      lockedBalance: balances.lockedBalance,
      totalBalance: balances.totalBalance,
      totalEarned: state.totalEarned,
      message: `Gift code redeemed! +$${reward.toFixed(2)} USDT added to your Main Balance.`
    });
  } catch (err) {
    console.error('[Gift Redeem Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      error: 'SERVER_ERROR',
      message: 'Failed to redeem gift code.'
    });
  }
});

// Mystery Gift Pack Status & Open Routes
app.get('/api/gifts/packs/status', (req, res) => {
  try {
    const cleanId = cleanUserIdStr(req.query.userId);
    if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_USER_ID',
        message: 'Valid Telegram user ID is required.'
      });
    }
    const cfg = getAppConfig();
    const state = getUserState(cleanId);
    syncUserProfileFromHeaders(req, state);
    const now = Date.now();
    unlockMatureDepositsForUser(state, now);
    const dailyBonusRes = ensureDailyDepositGiftPackBonus(state, { now });
    if (dailyBonusRes.granted) {
      saveUserState(cleanId, state);
      triggerMysteryPackNotificationDisk({
        userId: cleanId,
        source: 'deposit_bonus',
        grantId: dailyBonusRes.grantId || `${cleanId}_${dailyBonusRes.utcDate}`,
        now
      });
    }
    syncDepositMiningForUser(state, cfg, now, { accrueOnly: true });
    const balances = calculateUserBalances(state);
    const giftActivity = buildLiveGiftActivity(listAllUsersFromDisk(), { limit: LIVE_GIFT_ACTIVITY_LIMIT });
    res.json({
      ok: true,
      success: true,
      userId: state.userId,
      balance: balances.withdrawableBalance,
      withdrawableBalance: balances.withdrawableBalance,
      lockedBalance: balances.lockedBalance,
      totalBalance: balances.totalBalance,
      totalEarned: state.totalEarned,
      serverTime: now,
      giftPacks: getGiftPackStatus(state, now, cfg.giftPackConfig),
      giftActivity
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      success: false,
      error: 'SERVER_ERROR',
      message: 'Failed to load Gift Pack status.'
    });
  }
});

app.post('/api/gifts/packs/open', (req, res) => {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      opened: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  const cleanId = cleanUserIdStr((req.body && req.body.userId) || req.query.userId);
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    return res.status(400).json({
      ok: false,
      success: false,
      opened: false,
      error: 'INVALID_USER_ID',
      message: 'Valid Telegram user ID is required.'
    });
  }

  if (activeGiftPackOpens.has(cleanId)) {
    return res.status(429).json({
      ok: false,
      success: false,
      opened: false,
      error: 'OPEN_IN_PROGRESS',
      message: 'Gift Pack opening already in progress. Please wait.'
    });
  }

  activeGiftPackOpens.add(cleanId);
  try {
    const state = getUserState(cleanId);
    syncUserProfileFromHeaders(req, state);
    const now = Date.now();
    unlockMatureDepositsForUser(state, now);
    const dailyBonusRes = ensureDailyDepositGiftPackBonus(state, { now });
    const result = openUserGiftPack(state, { now, giftPackConfig: cfg.giftPackConfig });
    if (!result.ok && dailyBonusRes.granted) {
      saveUserState(cleanId, state);
      triggerMysteryPackNotificationDisk({
        userId: cleanId,
        source: 'deposit_bonus',
        grantId: dailyBonusRes.grantId || `${cleanId}_${dailyBonusRes.utcDate}`,
        now
      });
    }

    if (!result.ok) {
      return res.status(result.statusCode || 400).json({
        ok: false,
        success: false,
        opened: false,
        error: result.error,
        message: result.message,
        serverTime: now,
        giftPacks: result.giftPacks || getGiftPackStatus(state, now, cfg.giftPackConfig)
      });
    }

    saveUserState(cleanId, state);
    if (dailyBonusRes.granted) {
      triggerMysteryPackNotificationDisk({
        userId: cleanId,
        source: 'deposit_bonus',
        grantId: dailyBonusRes.grantId || `${cleanId}_${dailyBonusRes.utcDate}`,
        now
      });
    }
    return res.json({
      ok: true,
      success: true,
      opened: true,
      openingId: result.openingId,
      packIndex: result.packIndex,
      packColor: result.packColor,
      outcome: result.outcome,
      reward: result.reward,
      label: result.label,
      pendingClaim: Boolean(result.pendingClaim),
      claimed: Boolean(result.claimed),
      newBalance: result.newBalance,
      balance: result.balance,
      withdrawableBalance: result.withdrawableBalance,
      lockedBalance: result.lockedBalance,
      totalBalance: result.totalBalance,
      totalEarned: result.totalEarned,
      serverTime: now,
      giftPacks: result.giftPacks
    });
  } catch (err) {
    console.error('[Gift Pack Open Error]:', err);
    return res.status(500).json({
      ok: false,
      success: false,
      opened: false,
      error: 'SERVER_ERROR',
      message: 'Failed to open Gift Pack. Please try again.'
    });
  } finally {
    activeGiftPackOpens.delete(cleanId);
  }
});

app.post('/api/gifts/packs/claim', (req, res) => {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  const cleanId = cleanUserIdStr((req.body && req.body.userId) || req.query.userId);
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    return res.status(400).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'INVALID_USER_ID',
      message: 'Valid Telegram user ID is required.'
    });
  }

  if (activeGiftPackClaims.has(cleanId)) {
    return res.status(429).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'CLAIM_IN_PROGRESS',
      message: 'Reward claim already in progress. Please wait.'
    });
  }

  activeGiftPackClaims.add(cleanId);
  try {
    const state = getUserState(cleanId);
    syncUserProfileFromHeaders(req, state);
    const now = Date.now();
    unlockMatureDepositsForUser(state, now);
    const openingId = req.body && req.body.openingId ? String(req.body.openingId).trim() : '';
    const result = claimUserGiftPackReward(state, { openingId, now, giftPackConfig: cfg.giftPackConfig });

    if (!result.ok) {
      return res.status(result.statusCode || 400).json({
        ok: false,
        success: false,
        claimed: false,
        error: result.error,
        message: result.message,
        serverTime: now,
        giftPacks: result.giftPacks || getGiftPackStatus(state, now, cfg.giftPackConfig)
      });
    }

    recordRewardClaimTimestamp(state, now);
    saveUserState(cleanId, state);
    const giftActivity = buildLiveGiftActivity(listAllUsersFromDisk(), { limit: LIVE_GIFT_ACTIVITY_LIMIT });
    return res.json({
      ok: true,
      success: true,
      claimed: true,
      openingId: result.openingId,
      packIndex: result.packIndex,
      packColor: result.packColor,
      outcome: result.outcome,
      reward: result.reward,
      label: result.label,
      message: result.message || 'Reward Successfully Added!',
      newBalance: result.newBalance,
      balance: result.balance,
      withdrawableBalance: result.withdrawableBalance,
      lockedBalance: result.lockedBalance,
      totalBalance: result.totalBalance,
      totalEarned: result.totalEarned,
      serverTime: now,
      giftPacks: result.giftPacks,
      giftActivity
    });
  } catch (err) {
    console.error('[Gift Pack Claim Error]:', err);
    return res.status(500).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'SERVER_ERROR',
      message: 'Failed to claim Mystery Pack reward. Please try again.'
    });
  } finally {
    activeGiftPackClaims.delete(cleanId);
  }
});

// Live Gift Activity Feed (sanitized public display names + finalized outcomes only)
app.get('/api/gifts/activity', (req, res) => {
  try {
    const limit = Math.max(1, Math.min(30, parseInt(req.query.limit, 10) || LIVE_GIFT_ACTIVITY_LIMIT));
    const users = listAllUsersFromDisk();
    const activity = buildLiveGiftActivity(users, { limit });
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.set('Pragma', 'no-cache');
    return res.json({
      ok: true,
      success: true,
      activity,
      serverTime: Date.now()
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      success: false,
      activity: [],
      error: 'SERVER_ERROR',
      message: 'Failed to load live gift activity.'
    });
  }
});

function distributeReferralCommissionsForUserEvent(sourceUserId, baseAmount, sourceTxId, cfg = null, now = Date.now(), options = {}) {
  const cleanSourceId = cleanUserIdStr(sourceUserId);
  if (!/^\d+$/.test(cleanSourceId) || !(Number(baseAmount) > 0) || !sourceTxId) {
    return { ok: false, credits: [], totalCredited: 0 };
  }
  const sourceType = String(options?.sourceType || '').trim().toLowerCase();
  if (isFreeCommissionSource(sourceTxId, sourceType)) {
    return { ok: true, sourceTxId: String(sourceTxId).trim(), credits: [], totalCredited: 0, skipped: true, reason: 'FREE_SOURCE_NOT_COMMISSIONABLE' };
  }

  const usersMap = new Map();
  let cursorId = cleanSourceId;
  for (let hop = 0; hop < 7; hop++) {
    if (!cursorId || !/^\d+$/.test(cursorId) || usersMap.has(cursorId)) break;
    if (!userExistsInDisk(cursorId)) break;
    const node = getUserState(cursorId);
    usersMap.set(cursorId, node);
    const parentId = cleanUserIdStr(node?.referralData?.referredBy);
    if (!parentId || !/^\d+$/.test(parentId)) break;
    cursorId = parentId;
  }

  const sourceNode = usersMap.get(cleanSourceId) || null;
  let commHoldSuspicious = Boolean(options?.holdSuspicious === true);
  let commHoldReason = options?.holdReason || null;
  if (!commHoldSuspicious && sourceNode) {
    const commSignals = collectTrustedRiskSignals({
      userState: sourceNode,
      chainNodes: usersMap,
      nowMs: now
    });
    if (commSignals.botAccount || commSignals.identityConflict || commSignals.unusualChainPattern || commSignals.circularReferral || commSignals.rewardClaimCount >= DEFAULT_ANTI_FRAUD_CONFIG.rewardClaimHighThreshold) {
      commHoldSuspicious = true;
      commHoldReason = [
        ...(commSignals.botAccount ? ['Telegram bot account detected.'] : []),
        ...commSignals.conflictReasons,
        ...commSignals.chainReasons,
        ...(commSignals.rewardClaimCount >= DEFAULT_ANTI_FRAUD_CONFIG.rewardClaimHighThreshold ? [`Abnormal reward-claim frequency (${commSignals.rewardClaimCount} in window).`] : [])
      ].join('; ') || 'Held by automated anti-fraud runtime signal check.';
    }
  }

  const outcome = creditReferralCommissionsForTransaction(
    cleanSourceId,
    baseAmount,
    sourceTxId,
    usersMap,
    cfg || getAppConfig(),
    {
      now,
      sourceType,
      holdSuspicious: commHoldSuspicious,
      holdReason: commHoldReason,
      minDeposit: Number.isFinite(Number(options?.minDeposit)) ? Number(options.minDeposit) : MIN_DEPOSIT_AMOUNT
    }
  );

  if (outcome.ok && Array.isArray(outcome.credits)) {
    for (const credit of outcome.credits) {
      if (!credit.duplicated && (credit.amount > 0 || credit.held) && usersMap.has(credit.recipientId)) {
        saveUserState(credit.recipientId, usersMap.get(credit.recipientId));
      }
    }
  }
  return outcome;
}

// Pending Referral Attribution (verified & credited ONLY after joining BOTH official Telegram Channel & Group)
function handlePendingReferralAttribution(rawReferredId, rawReferrerId, options = {}) {
  const cleanReferredId = cleanUserIdStr(rawReferredId);
  const cleanReferrerId = cleanUserIdStr(String(rawReferrerId || '').replace(/^ref_/i, ''));

  if (!/^\d+$/.test(cleanReferredId) || !/^\d+$/.test(cleanReferrerId)) {
    return {
      ok: false,
      statusCode: 400,
      pending: false,
      verified: false,
      credited: false,
      error: 'INVALID_REFERRAL_USER',
      message: 'Valid numeric Telegram user IDs are required.'
    };
  }
  if (cleanReferredId === cleanReferrerId) {
    return {
      ok: false,
      statusCode: 400,
      pending: false,
      verified: false,
      credited: false,
      error: 'SELF_REFERRAL',
      message: 'Self-referrals are not eligible for Gift Packs.'
    };
  }
  if (!userExistsInDisk(cleanReferrerId)) {
    return {
      ok: false,
      statusCode: 404,
      pending: false,
      verified: false,
      credited: false,
      error: 'REFERRER_NOT_FOUND',
      message: 'Referrer account not found.'
    };
  }

  const referrerState = getUserState(cleanReferrerId);
  const referredState = getUserState(cleanReferredId, {
    username: options.username || null,
    firstName: options.firstName || null
  });
  if (options.username && !referredState.username) referredState.username = String(options.username).replace(/^@/, '');
  if (options.firstName && !referredState.firstName) referredState.firstName = String(options.firstName);

  const diskSnapshot = loadDiskStore();
  const result = recordPendingReferralAttribution(referrerState, referredState, {
    now: options.now || Date.now(),
    lookupUser: (id) => diskSnapshot[getCanonicalUserKey(id)] || diskSnapshot[id] || null
  });
  if (!result.ok) {
    return {
      ok: false,
      statusCode: result.error === 'ALREADY_REFERRED' ? 409 : 400,
      pending: false,
      verified: false,
      credited: false,
      error: result.error,
      message: result.message
    };
  }

  saveUserState(cleanReferrerId, referrerState);
  saveUserState(cleanReferredId, referredState);
  return {
    ok: true,
    statusCode: 200,
    ...result,
    referralVerification: getReferralVerificationStatusPayload(referredState, getTasksConfig(), {
      botConfigured: Boolean(resolveTelegramBotToken()),
      turnstileEnabled: resolveTurnstileConfig().enabled
    })
  };
}

app.post('/api/referrals/register', async (req, res) => {
  const { userId, referrerId, initData, turnstileToken } = req.body || {};
  const initDataHeader = req.headers['x-telegram-init-data'] || initData || '';
  const botToken = resolveTelegramBotToken();
  const now = Date.now();

  const secStore = loadSecurityState(now);
  const secCtx = extractRequestSecurityContext(req, req.body || {}, secStore);
  const rateLimit = checkAndRecordIpRateLimit(secStore, secCtx.ipHash, now);
  if (!rateLimit.allowed) {
    saveSecurityState(secStore, now);
    return res.status(429).json({
      ok: false,
      pending: false,
      verified: false,
      credited: false,
      error: 'RATE_LIMITED',
      retryAfterSec: rateLimit.retryAfterSec,
      message: 'Too many requests from this network. Please wait a moment and try again.'
    });
  }

  let cleanReferredId = cleanUserIdStr(userId);
  let cleanReferrerId = cleanUserIdStr(String(referrerId || '').replace(/^ref_/i, ''));
  let tgUser = null;

  if (botToken) {
    const tg = verifyTelegramInitData(initDataHeader, botToken);
    if (!tg.ok) {
      saveSecurityState(secStore, now);
      const isBotErr = tg.reason === 'BOT_ACCOUNT_REJECTED';
      return res.status(isBotErr ? 403 : 401).json({
        ok: false,
        pending: false,
        verified: false,
        credited: false,
        error: isBotErr ? 'BOT_ACCOUNT_REJECTED' : 'TELEGRAM_VERIFICATION_REQUIRED',
        message: isBotErr
          ? 'Telegram bot accounts cannot participate in referrals.'
          : 'Valid Telegram session verification is required for referral attribution.'
      });
    }
    tgUser = tg;
    if (cleanReferredId && cleanReferredId !== tg.userId) {
      saveSecurityState(secStore, now);
      return res.status(403).json({
        ok: false,
        pending: false,
        verified: false,
        credited: false,
        error: 'USER_MISMATCH',
        message: 'Telegram identity mismatch.'
      });
    }
    cleanReferredId = tg.userId;
    if (tg.startParam) {
      const signedRef = cleanUserIdStr(String(tg.startParam).replace(/^ref_/i, ''));
      if (/^\d+$/.test(signedRef)) {
        if (cleanReferrerId && cleanReferrerId !== signedRef) {
          saveSecurityState(secStore, now);
          return res.status(403).json({
            ok: false,
            pending: false,
            verified: false,
            credited: false,
            error: 'REFERRAL_PARAM_MISMATCH',
            message: 'Referral parameter mismatch.'
          });
        }
        cleanReferrerId = signedRef;
      }
    }
  }

  if (!/^\d+$/.test(cleanReferredId) || !/^\d+$/.test(cleanReferrerId)) {
    saveSecurityState(secStore, now);
    return res.status(400).json({
      ok: false,
      pending: false,
      verified: false,
      credited: false,
      error: 'INVALID_REFERRAL_USER',
      message: 'Valid numeric Telegram user IDs are required.'
    });
  }

  if (referralRegisterLocks.has(cleanReferredId)) {
    return res.status(429).json({
      ok: false,
      pending: false,
      verified: false,
      credited: false,
      error: 'REFERRAL_IN_PROGRESS',
      message: 'Referral attribution already in progress.'
    });
  }

  referralRegisterLocks.add(cleanReferredId);
  try {
    linkAccountToSecurityBuckets(secStore, {
      userId: cleanReferredId,
      ipHash: secCtx.ipHash,
      deviceHash: secCtx.deviceHash,
      nowMs: now
    });

    const outcome = handlePendingReferralAttribution(cleanReferredId, cleanReferrerId, {
      username: tgUser?.username || null,
      firstName: tgUser?.firstName || null,
      now
    });

    const referredState = userExistsInDisk(cleanReferredId) ? getUserState(cleanReferredId) : null;
    if (referredState) {
      if (!referredState.security || typeof referredState.security !== 'object') referredState.security = {};
      if (secCtx.ipHash && secCtx.ipHash !== 'unknown') referredState.security.ipHash = secCtx.ipHash;
      if (secCtx.deviceHash) referredState.security.deviceHash = secCtx.deviceHash;

      const tsCfg = resolveTurnstileConfig(getRequestHostname(req));
      if (turnstileToken && tsCfg.configuredSecret) {
        const { expectedHostname, expectedAction } = resolveServerReferralTurnstileExpectations(tsCfg);
        const capRes = await verifyTurnstileServerSide({
          token: turnstileToken,
          secretKey: tsCfg.secretKey,
          remoteIp: secCtx.rawIp,
          expectedHostname,
          expectedAction,
          userId: cleanReferredId,
          replayStore: secStore.usedTokens,
          rejectTestKeyResult: !tsCfg.isTestKey && tsCfg.environment === 'production',
          nowMs: now
        });
        if (capRes.ok) {
          referredState.security.captchaVerified = true;
          referredState.security.captchaVerifiedAt = now;
        } else {
          incrementFailedCaptchaCounters(secStore, {
            userState: referredState,
            ipHash: secCtx.ipHash,
            deviceHash: secCtx.deviceHash,
            nowMs: now
          });
        }
      }

      if (tgUser?.ok && !referredState.security.boundTelegramUserId) {
        referredState.security.boundTelegramUserId = tgUser.userId;
      }
      const regDiskSnapshot = loadDiskStore();
      const regLookupFn = (id) => regDiskSnapshot[getCanonicalUserKey(id)] || regDiskSnapshot[id] || null;
      const regSignals = collectTrustedRiskSignals({
        userState: referredState,
        tgUser,
        expectedReferrerId: cleanReferrerId,
        requestedUserId: req.body?.userId || null,
        lookupUser: regLookupFn,
        circularReferral: outcome.error === 'CIRCULAR_REFERRAL',
        nowMs: now
      });

      const risk = assessReferralRisk({
        store: secStore,
        userState: referredState,
        ipHash: secCtx.ipHash,
        deviceHash: secCtx.deviceHash,
        botConfigured: Boolean(botToken),
        tgVerified: Boolean(tgUser?.ok || !botToken),
        turnstileConfigured: tsCfg.enabled,
        captchaVerified: Boolean(referredState.security.captchaVerified),
        allowMultiAccount: true,
        selfReferral: outcome.error === 'SELF_REFERRAL',
        circularReferral: regSignals.circularReferral,
        duplicateReferralAttempt: Boolean(outcome.duplicateAttempt || outcome.error === 'ALREADY_REFERRED'),
        botAccount: regSignals.botAccount,
        identityConflict: regSignals.identityConflict,
        unusualChainPattern: regSignals.unusualChainPattern,
        rewardClaimCount: regSignals.rewardClaimCount,
        nowMs: now
      });
      applyRiskAssessmentToUserState(referredState, risk, secCtx, now);
      if (outcome.duplicateAttempt || outcome.error === 'ALREADY_REFERRED') {
        appendSecurityAuditEvent(secStore, {
          type: 'duplicate_referral_attempt',
          userId: cleanReferredId,
          riskLevel: risk.riskLevel,
          ipHash: secCtx.ipHash,
          deviceHash: secCtx.deviceHash,
          reason: outcome.error === 'ALREADY_REFERRED'
            ? 'Attempted to change existing permanent referrer'
            : 'Repeated referral registration attempt'
        }, now);
      }
      if (risk.blockedByRisk && referredState.referralData?.referredBy && referredState.referralData?.verified !== true) {
        referredState.referralData.status = 'flagged_high_risk';
        referredState.referralData.blockedByRisk = true;
        appendSecurityAuditEvent(secStore, {
          type: 'referral_register_high_risk',
          userId: cleanReferredId,
          riskLevel: risk.riskLevel,
          ipHash: secCtx.ipHash,
          deviceHash: secCtx.deviceHash,
          reason: risk.reasons.join('; ')
        }, now);
      }
      saveUserState(cleanReferredId, referredState);
    }

    saveSecurityState(secStore, now);
    const rv = referredState
      ? getReferralVerificationStatusPayload(referredState, getTasksConfig(), {
          botConfigured: Boolean(botToken),
          turnstileEnabled: resolveTurnstileConfig().enabled
        })
      : (outcome.referralVerification || null);

    return res.status(outcome.statusCode || 200).json({
      ok: outcome.ok,
      success: outcome.ok,
      pending: Boolean(outcome.pending),
      verified: Boolean(outcome.verified),
      credited: false,
      error: outcome.error || undefined,
      message: outcome.message || 'Pending referral recorded.',
      packsAwarded: 0,
      referrerId: outcome.referrerId || cleanReferrerId,
      referredId: outcome.referredId || cleanReferredId,
      referralVerification: rv
    });
  } finally {
    referralRegisterLocks.delete(cleanReferredId);
  }
});

async function handleTurnstileVerifyRequest(req, res) {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  const auth = authenticateReferralRequest(req);
  if (!auth.ok) {
    return res.status(auth.statusCode || 401).json({
      ok: false,
      success: false,
      error: auth.error,
      message: auth.message
    });
  }

  const cleanId = cleanUserIdStr(auth.userId);
  const now = Date.now();
  const secStore = loadSecurityState(now);
  const secCtx = extractRequestSecurityContext(req, req.body || {}, secStore);
  const rateLimit = checkAndRecordIpRateLimit(secStore, secCtx.ipHash, now);
  if (!rateLimit.allowed) {
    saveSecurityState(secStore, now);
    return res.status(429).json({
      ok: false,
      success: false,
      error: 'RATE_LIMITED',
      retryAfterSec: rateLimit.retryAfterSec,
      message: 'Too many security verification attempts. Please wait a moment.'
    });
  }

  const tsCfg = resolveTurnstileConfig(getRequestHostname(req));
  const state = getUserState(cleanId);
  syncUserProfileFromHeaders(req, state);
  if (!state.security || typeof state.security !== 'object') state.security = {};
  linkAccountToSecurityBuckets(secStore, {
    userId: cleanId,
    ipHash: secCtx.ipHash,
    deviceHash: secCtx.deviceHash,
    nowMs: now
  });

  if (state.status === 'suspended') {
    saveSecurityState(secStore, now);
    return res.status(403).json({ ok: false, success: false, error: 'USER_SUSPENDED', message: 'Your account is suspended.' });
  }

  const token = req.body?.turnstileToken || req.body?.token || req.body?.['cf-turnstile-response'] || '';
  const interactive = Boolean(req.body?.interactive);
  const expectedHostEnv = tsCfg.keySource === 'dev_override'
    ? process.env.TURNSTILE_DEV_EXPECTED_HOSTNAME
    : process.env.TURNSTILE_EXPECTED_HOSTNAME;
  let expectedHost = expectedHostEnv
    ? expectedHostEnv.split(',').map(s => s.trim()).filter(Boolean)
    : undefined;
  // Cloudflare's official Turnstile test secret always returns hostname "example.com" in Siteverify.
  if (tsCfg.keySource === 'dev_override' && tsCfg.isTestKey && expectedHost && expectedHost.length > 0) {
    if (!expectedHost.some(h => h.toLowerCase() === 'example.com')) {
      expectedHost = [...expectedHost, 'example.com'];
    }
  }
  const isReferralCaptchaRoute = String(req.path || '').toLowerCase().includes('/referrals/captcha/verify');
  const envActions = process.env.TURNSTILE_EXPECTED_ACTION
    ? process.env.TURNSTILE_EXPECTED_ACTION.split(',').map(s => s.trim()).filter(Boolean)
    : [];
  const expectedAction = envActions.length > 0
    ? (isReferralCaptchaRoute ? [...new Set([...envActions, 'referral_verify'])] : envActions)
    : undefined;

  const verifyRes = await verifyTurnstileServerSide({
    token,
    secretKey: tsCfg.secretKey,
    remoteIp: secCtx.rawIp,
    expectedHostname: expectedHost,
    expectedAction,
    userId: cleanId,
    replayStore: secStore.usedTokens,
    rejectTestKeyResult: !tsCfg.isTestKey && tsCfg.environment === 'production',
    nowMs: now
  });

  if (!verifyRes.ok) {
    if (['CAPTCHA_FAILED', 'CAPTCHA_EXPIRED', 'CAPTCHA_TOKEN_REUSED', 'INVALID_CAPTCHA_TOKEN'].includes(verifyRes.error)) {
      incrementFailedCaptchaCounters(secStore, {
        userState: state,
        ipHash: secCtx.ipHash,
        deviceHash: secCtx.deviceHash,
        nowMs: now
      });
      state.security.captchaVerified = false;
      appendSecurityAuditEvent(secStore, {
        type: 'captcha_failed',
        userId: cleanId,
        ipHash: secCtx.ipHash,
        deviceHash: secCtx.deviceHash,
        reason: verifyRes.error
      }, now);
      const failDiskSnapshot = loadDiskStore();
      const failLookupFn = (id) => failDiskSnapshot[getCanonicalUserKey(id)] || failDiskSnapshot[id] || null;
      const failSignals = collectTrustedRiskSignals({
        userState: state,
        lookupUser: failLookupFn,
        nowMs: now
      });
      const risk = assessReferralRisk({
        store: secStore,
        userState: state,
        ipHash: secCtx.ipHash,
        deviceHash: secCtx.deviceHash,
        botConfigured: Boolean(resolveTelegramBotToken()),
        tgVerified: auth.verifiedTelegram,
        turnstileConfigured: tsCfg.enabled,
        captchaVerified: false,
        allowMultiAccount: true,
        botAccount: failSignals.botAccount,
        identityConflict: failSignals.identityConflict,
        unusualChainPattern: failSignals.unusualChainPattern,
        circularReferral: failSignals.circularReferral,
        rewardClaimCount: failSignals.rewardClaimCount,
        nowMs: now
      });
      applyRiskAssessmentToUserState(state, risk, secCtx, now);
      if (verifyRes.error === 'CAPTCHA_TOKEN_REUSED' || risk.blockedByRisk || risk.requiresAdditionalCaptcha) {
        revokeUserDailyVerification(state, {
          secStore,
          userId: cleanId,
          reason: verifyRes.error === 'CAPTCHA_TOKEN_REUSED' ? 'CAPTCHA_TOKEN_REUSED' : 'RISK_ELEVATED',
          nowMs: now
        });
      }
      saveUserState(cleanId, state);
    }
    saveSecurityState(secStore, now);
    return res.status(verifyRes.statusCode || 403).json({
      ok: false,
      success: false,
      captchaVerified: false,
      error: verifyRes.error,
      message: verifyRes.message,
      referralVerification: getReferralVerificationStatusPayload(state, getTasksConfig(), {
        botConfigured: Boolean(resolveTelegramBotToken()),
        turnstileEnabled: tsCfg.enabled
      })
    });
  }

  state.security.captchaVerified = true;
  state.security.captchaVerifiedAt = now;
  state.security.lastChallengeType = interactive ? 'interactive' : 'managed';
  if (secCtx.ipHash && secCtx.ipHash !== 'unknown') state.security.ipHash = secCtx.ipHash;
  if (secCtx.deviceHash) state.security.deviceHash = secCtx.deviceHash;

  const capDiskSnapshot = loadDiskStore();
  const capLookupFn = (id) => capDiskSnapshot[getCanonicalUserKey(id)] || capDiskSnapshot[id] || null;
  const capSignals = collectTrustedRiskSignals({
    userState: state,
    lookupUser: capLookupFn,
    nowMs: now
  });
  const risk = assessReferralRisk({
    store: secStore,
    userState: state,
    ipHash: secCtx.ipHash,
    deviceHash: secCtx.deviceHash,
    botConfigured: Boolean(resolveTelegramBotToken()),
    tgVerified: auth.verifiedTelegram,
    turnstileConfigured: tsCfg.enabled,
    captchaVerified: true,
    freshInteractiveChallenge: interactive,
    allowMultiAccount: true,
    botAccount: capSignals.botAccount,
    identityConflict: capSignals.identityConflict,
    unusualChainPattern: capSignals.unusualChainPattern,
    circularReferral: capSignals.circularReferral,
    rewardClaimCount: capSignals.rewardClaimCount,
    nowMs: now
  });
  const grantFullDailyWindow = !risk.blockedByRisk && !risk.requiresAdditionalCaptcha;
  const captchaSession = createCaptchaSession({
    userId: cleanId,
    tokenHash: verifyRes.tokenHash,
    secStore,
    nowMs: now,
    ttlMs: grantFullDailyWindow ? DEFAULT_ANTI_FRAUD_CONFIG.captchaSessionTtlMs : (5 * 60 * 1000),
    interactive
  });

  applyRiskAssessmentToUserState(state, risk, secCtx, now);
  let savedDailyVerification = null;
  if (grantFullDailyWindow) {
    recordUserDailyVerification(state, {
      nowMs: now,
      ttlMs: DEFAULT_ANTI_FRAUD_CONFIG.captchaSessionTtlMs,
      sessionHash: captchaSession.sessionHash,
      challengeType: interactive ? 'interactive' : 'managed'
    });
    savedDailyVerification = {
      captchaVerified: true,
      captchaVerifiedAt: state.security.captchaVerifiedAt,
      dailyVerificationExpiresAt: state.security.dailyVerificationExpiresAt,
      dailyVerificationSessionHash: state.security.dailyVerificationSessionHash,
      lastChallengeType: state.security.lastChallengeType
    };
  } else {
    state.security.dailyVerificationExpiresAt = 0;
    state.security.dailyVerificationSessionHash = null;
  }
  saveUserState(cleanId, state);
  saveSecurityState(secStore, now);

  let autoResult = { autoVerified: false };
  if (state.referralData?.referredBy && state.referralData?.verified !== true) {
    autoResult = tryAutoVerifyPendingReferral(state, {
      secStore,
      secCtx,
      botConfigured: Boolean(resolveTelegramBotToken()),
      tgVerified: auth.verifiedTelegram,
      freshInteractiveChallenge: interactive,
      now
    });
  }

  const freshState = getUserState(cleanId);
  if (
    savedDailyVerification &&
    !autoResult.blockedByRisk &&
    !freshState.security?.blockedByRisk &&
    (freshState.security?.captchaVerified !== true ||
      Number(freshState.security?.dailyVerificationExpiresAt) !== Number(savedDailyVerification.dailyVerificationExpiresAt))
  ) {
    freshState.security = freshState.security || {};
    freshState.security.captchaVerified = true;
    freshState.security.captchaVerifiedAt = savedDailyVerification.captchaVerifiedAt;
    freshState.security.dailyVerificationExpiresAt = savedDailyVerification.dailyVerificationExpiresAt;
    freshState.security.dailyVerificationSessionHash = savedDailyVerification.dailyVerificationSessionHash;
    freshState.security.lastChallengeType = savedDailyVerification.lastChallengeType;
    saveUserState(cleanId, freshState);
  }
  return res.json({
    ok: true,
    success: true,
    verified: true,
    captchaVerified: true,
    userId: cleanId,
    captchaSessionToken: captchaSession.sessionToken,
    captchaSessionExpiresAt: captchaSession.expiresAt,
    captchaSessionTtlSec: captchaSession.ttlSec,
    referralAutoVerified: Boolean(autoResult.autoVerified),
    blockedByRisk: Boolean(autoResult.blockedByRisk || freshState.security?.blockedByRisk),
    requiresAdditionalCaptcha: Boolean(autoResult.requiresAdditionalCaptcha || freshState.security?.requiresAdditionalCaptcha),
    riskLevel: freshState.security?.riskLevel || 'LOW',
    packsAwarded: autoResult.outcome?.packsAwarded || 0,
    message: autoResult.autoVerified
      ? 'Security check passed and your referral is now verified!'
      : (autoResult.message || 'Cloudflare security check verified.'),
    referralVerification: getReferralVerificationStatusPayload(freshState, getTasksConfig(), {
      botConfigured: Boolean(resolveTelegramBotToken()),
      turnstileEnabled: tsCfg.enabled
    }),
    serverTime: now
  });
}

app.post('/api/captcha/verify', handleTurnstileVerifyRequest);
app.post('/api/referrals/captcha/verify', handleTurnstileVerifyRequest);

function authenticateReferralRequest(req) {
  const botToken = resolveTelegramBotToken();
  const initDataHeader = req.headers['x-telegram-init-data'] || req.query?.initData || req.body?.initData || '';
  const tgCheck = botToken ? verifyTelegramInitData(initDataHeader, botToken) : null;
  return authorizeReferralCaller({
    queryUserId: req.query?.userId,
    bodyUserId: req.body?.userId,
    targetUserId: req.query?.targetUserId || req.query?.target || req.query?.memberUserId,
    headerUserId: req.headers['x-zenivora-user-id'],
    initDataRaw: initDataHeader,
    tgCheck,
    botConfigured: Boolean(botToken)
  });
}

app.get('/api/referrals/verification-status', async (req, res) => {
  const auth = authenticateReferralRequest(req);
  if (!auth.ok) {
    return res.status(auth.statusCode || 401).json({
      ok: false,
      success: false,
      error: auth.error,
      message: auth.message
    });
  }

  try {
    const now = Date.now();
    const cachedParam = String(req.query?.cached || req.query?.mode || '').trim().toLowerCase();
    const cachedOnly = cachedParam === '1' || cachedParam === 'true' || cachedParam === 'cached';
    let state = getUserState(auth.userId);
    if (!cachedOnly) {
      syncUserProfileFromHeaders(req, state);
    }
    const tasksConfig = getTasksConfig();
    const botConfigured = Boolean(resolveTelegramBotToken());
    const turnstileEnabled = resolveTurnstileConfig().enabled;
    if (cachedOnly) {
      const referralVerification = getReferralVerificationStatusPayload(state, tasksConfig, {
        botConfigured,
        turnstileEnabled,
        liveChecked: false,
        liveCheckOk: false
      });
      return res.json({
        ok: true,
        success: true,
        cached: true,
        liveChecked: false,
        verified: Boolean(referralVerification.verified),
        userId: state.userId,
        referralVerification,
        serverTime: now
      });
    }

    const membershipApiCheck = await verifyBothMandatoryTelegramMemberships(tasksConfig, auth.userId);
    if (!membershipApiCheck.ok || membershipApiCheck.channel?.ok === false || membershipApiCheck.group?.ok === false) {
      const failed = !membershipApiCheck.ok
        ? membershipApiCheck
        : (membershipApiCheck.channel?.ok === false ? membershipApiCheck.channel : membershipApiCheck.group);
      const errCode = failed.error || failed.status || 'TELEGRAM_ERROR';
      const statusCode = (errCode === 'CONFIG_ERROR' || errCode === 'BOT_PERMISSION_ERROR' || errCode === 'MISSING_MANDATORY_DESTINATION')
        ? 503
        : (failed.statusCode || 502);
      const referralVerification = getReferralVerificationStatusPayload(state, tasksConfig, {
        botConfigured,
        turnstileEnabled,
        liveChecked: false,
        liveCheckOk: false,
        liveCheckError: errCode
      });
      return res.status(statusCode).json({
        ok: false,
        success: false,
        verified: Boolean(referralVerification.verified),
        liveChecked: false,
        error: errCode,
        message: failed.message || 'Unable to verify current Telegram membership.',
        referralVerification,
        serverTime: now
      });
    }

    const applied = applyReferralMembershipCheckToState(state, {
      channel: { ...membershipApiCheck.channel, checkedAt: now },
      group: { ...membershipApiCheck.group, checkedAt: now },
      checkedAt: now
    }, now);
    // Preserve historical task rewards, claimed flags, balances, and rewardHistory untouched.
    if (applied.changed) {
      saveUserState(auth.userId, state);
    }
    const refParentId = cleanReferralUserId(state.referralData?.referredBy);
    if (applied.eligibleForAutoVerify && isValidNumericUserId(refParentId)) {
      try {
        tryAutoVerifyPendingReferral(state, {
          botConfigured,
          tgVerified: Boolean(auth.verifiedTelegram),
          now
        });
        state = getUserState(auth.userId);
      } catch (autoErr) {
        console.warn('[Express verification-status auto-verify skipped]:', autoErr?.message || autoErr);
      }
    } else if (applied.changed && (applied.restored || applied.revoked) && isValidNumericUserId(refParentId)) {
      try {
        const parentState = getUserState(refParentId);
        const syncRes = syncAllReferralMirrorEntries(parentState, auth.userId, {
          verified: Boolean(state.referralData.verified),
          status: state.referralData.status || (applied.restored ? 'verified' : 'reverification_required'),
          commissionEligible: state.referralData.commissionEligible !== false,
          membershipRevokedAt: state.referralData.membershipRevokedAt || null,
          ...(state.referralData.verifiedAt ? { verifiedAt: state.referralData.verifiedAt } : {}),
          updatedAt: now
        });
        if (syncRes.changed) {
          saveUserState(refParentId, parentState);
        }
        refreshReferrerTotalCountBestEffortDisk(refParentId);
      } catch (syncErr) {
        console.warn('[Express verification-status parent mirror sync skipped]:', syncErr?.message || syncErr);
      }
    }

    const referralVerification = getReferralVerificationStatusPayload(state, tasksConfig, {
      botConfigured,
      turnstileEnabled,
      liveChecked: true,
      liveCheckOk: true
    });
    return res.json({
      ok: true,
      success: true,
      liveChecked: true,
      userId: state.userId,
      referralVerification,
      serverTime: now
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      success: false,
      liveChecked: false,
      error: 'REFERRAL_VERIFICATION_STATUS_ERROR',
      message: 'Failed to load referral verification status.'
    });
  }
});

app.post('/api/referrals/verify-membership', async (req, res) => {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      verified: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  const auth = authenticateReferralRequest(req);
  if (!auth.ok) {
    return res.status(auth.statusCode || 401).json({
      ok: false,
      success: false,
      verified: false,
      error: auth.error,
      message: auth.message
    });
  }

  const cleanId = cleanUserIdStr(auth.userId);
  if (referralRegisterLocks.has(cleanId)) {
    return res.status(429).json({
      ok: false,
      success: false,
      verified: false,
      error: 'VERIFICATION_IN_PROGRESS',
      message: 'Membership verification already in progress. Please wait.'
    });
  }

  referralRegisterLocks.add(cleanId);
  try {
    const now = Date.now();
    const secStore = loadSecurityState(now);
    const secCtx = extractRequestSecurityContext(req, req.body || {}, secStore);
    const rateLimit = checkAndRecordIpRateLimit(secStore, secCtx.ipHash, now);
    if (!rateLimit.allowed) {
      saveSecurityState(secStore, now);
      return res.status(429).json({
        ok: false,
        success: false,
        verified: false,
        error: 'RATE_LIMITED',
        retryAfterSec: rateLimit.retryAfterSec,
        message: 'Too many verification attempts. Please wait a moment.'
      });
    }

    const tasksConfig = getTasksConfig();
    const referredState = getUserState(cleanId);
    syncUserProfileFromHeaders(req, referredState);
    if (!referredState.security || typeof referredState.security !== 'object') referredState.security = {};
    linkAccountToSecurityBuckets(secStore, {
      userId: cleanId,
      ipHash: secCtx.ipHash,
      deviceHash: secCtx.deviceHash,
      nowMs: now
    });

    if (referredState.status === 'suspended') {
      saveSecurityState(secStore, now);
      return res.status(403).json({
        ok: false,
        success: false,
        verified: false,
        error: 'USER_SUSPENDED',
        message: 'Your account is suspended.'
      });
    }

    const tsCfg = resolveTurnstileConfig(getRequestHostname(req));
    if (req.body?.turnstileToken && tsCfg.configuredSecret) {
      const { expectedHostname, expectedAction } = resolveServerReferralTurnstileExpectations(tsCfg);
      const capRes = await verifyTurnstileServerSide({
        token: req.body.turnstileToken,
        secretKey: tsCfg.secretKey,
        remoteIp: secCtx.rawIp,
        expectedHostname,
        expectedAction,
        userId: cleanId,
        replayStore: secStore.usedTokens,
        rejectTestKeyResult: !tsCfg.isTestKey && tsCfg.environment === 'production',
        nowMs: now
      });
      if (capRes.ok) {
        referredState.security.captchaVerified = true;
        referredState.security.captchaVerifiedAt = now;
      } else {
        incrementFailedCaptchaCounters(secStore, {
          userState: referredState,
          ipHash: secCtx.ipHash,
          deviceHash: secCtx.deviceHash,
          nowMs: now
        });
        saveUserState(cleanId, referredState);
        saveSecurityState(secStore, now);
        return res.status(capRes.statusCode || 403).json({
          ok: false,
          success: false,
          verified: false,
          error: capRes.error,
          message: capRes.message,
          referralVerification: getReferralVerificationStatusPayload(referredState, tasksConfig, {
            botConfigured: Boolean(resolveTelegramBotToken()),
            turnstileEnabled: tsCfg.enabled
          })
        });
      }
    }

    const membershipApiCheck = await verifyBothMandatoryTelegramMemberships(tasksConfig, cleanId);
    if (!membershipApiCheck.ok || membershipApiCheck.channel?.ok === false || membershipApiCheck.group?.ok === false) {
      const failed = !membershipApiCheck.ok
        ? membershipApiCheck
        : (membershipApiCheck.channel?.ok === false ? membershipApiCheck.channel : membershipApiCheck.group);
      const errCode = failed.error || failed.status || 'TELEGRAM_ERROR';
      const errStatus = (errCode === 'CONFIG_ERROR' || errCode === 'BOT_PERMISSION_ERROR' || errCode === 'MISSING_MANDATORY_DESTINATION')
        ? 503
        : (failed.statusCode || 502);
      saveSecurityState(secStore, now);
      return res.status(errStatus).json({
        ok: false,
        success: false,
        verified: false,
        error: errCode,
        message: failed.message || 'Unable to verify current Telegram membership.',
        referralVerification: getReferralVerificationStatusPayload(referredState, tasksConfig, {
          botConfigured: Boolean(resolveTelegramBotToken()),
          turnstileEnabled: tsCfg.enabled,
          liveChecked: false,
          liveCheckOk: false,
          liveCheckError: errCode
        })
      });
    }

    if (referredState.referralData?.status === 'rejected_risk') {
      saveSecurityState(secStore, now);
      return res.status(403).json({
        ok: false,
        success: false,
        verified: false,
        blockedByRisk: true,
        error: 'ADMIN_REJECTED',
        message: 'This referral was rejected by an administrator review.',
        referralVerification: getReferralVerificationStatusPayload(referredState, tasksConfig, {
          botConfigured: Boolean(resolveTelegramBotToken()),
          turnstileEnabled: tsCfg.enabled
        })
      });
    }

    // Record task join status regardless before risk/CAPTCHA gate
    const bothJoined = Boolean(membershipApiCheck.channel?.joined && membershipApiCheck.group?.joined);
    if (bothJoined && referredState.referralData?.referredBy && referredState.referralData?.riskOverriddenByAdmin !== true) {
      const verifyDiskSnapshot = loadDiskStore();
      const verifyLookupFn = (id) => verifyDiskSnapshot[getCanonicalUserKey(id)] || verifyDiskSnapshot[id] || null;
      const verifySignals = collectTrustedRiskSignals({
        userState: referredState,
        membershipCheck: membershipApiCheck,
        lookupUser: verifyLookupFn,
        nowMs: now
      });
      if (verifySignals.botAccount) {
        referredState.security.telegramIsBot = true;
      }
      const risk = assessReferralRisk({
        store: secStore,
        userState: referredState,
        ipHash: secCtx.ipHash,
        deviceHash: secCtx.deviceHash,
        botConfigured: Boolean(resolveTelegramBotToken()),
        tgVerified: auth.verifiedTelegram,
        turnstileConfigured: tsCfg.enabled,
        requireCaptchaForLowRisk: false,
        captchaVerified: Boolean(referredState.security.captchaVerified),
        freshInteractiveChallenge: Boolean(req.body?.interactive),
        allowMultiAccount: true,
        botAccount: verifySignals.botAccount,
        identityConflict: verifySignals.identityConflict,
        unusualChainPattern: verifySignals.unusualChainPattern,
        circularReferral: verifySignals.circularReferral,
        rewardClaimCount: verifySignals.rewardClaimCount,
        nowMs: now
      });
      const isAlreadyVerified = Boolean(
        referredState.referralData?.verified === true ||
        (Number(referredState.referralData?.verifiedAt) > 0 && referredState.referralData?.status !== 'pending')
      );
      const canDowngradeRisk = !isAlreadyVerified || canRiskDowngradeVerifiedReferral(risk);

      if (canDowngradeRisk) {
        applyRiskAssessmentToUserState(referredState, risk, secCtx, now);
      }

      if (risk.blockedByRisk && canDowngradeRisk) {
        referredState.referralData.verified = false;
        referredState.referralData.status = 'flagged_high_risk';
        referredState.referralData.commissionEligible = false;
        referredState.referralData.blockedByRisk = true;
        saveUserState(cleanId, referredState);
        saveSecurityState(secStore, now);
        return res.status(403).json({
          ok: false,
          success: false,
          verified: false,
          blockedByRisk: true,
          error: 'RISK_BLOCKED',
          message: 'Your referral is under security review by an administrator.',
          referralVerification: getReferralVerificationStatusPayload(referredState, tasksConfig, {
            botConfigured: Boolean(resolveTelegramBotToken()),
            turnstileEnabled: tsCfg.enabled
          })
        });
      }
      if (risk.requiresAdditionalCaptcha && !isAlreadyVerified) {
        referredState.referralData.verified = false;
        referredState.referralData.status = 'pending';
        referredState.referralData.commissionEligible = false;
        referredState.security.captchaVerified = false;
        saveUserState(cleanId, referredState);
        saveSecurityState(secStore, now);
        return res.status(403).json({
          ok: false,
          success: false,
          verified: false,
          requiresAdditionalCaptcha: true,
          error: 'CAPTCHA_ADDITIONAL_REQUIRED',
          message: 'Please complete an additional Cloudflare Turnstile challenge to finalize verification.',
          referralVerification: getReferralVerificationStatusPayload(referredState, tasksConfig, {
            botConfigured: Boolean(resolveTelegramBotToken()),
            turnstileEnabled: tsCfg.enabled
          })
        });
      }
    }

    const referrerId = cleanUserIdStr(referredState.referralData?.referredBy);
    let outcome;
    let finalReferredState = referredState;

    if (referrerId && bothJoined) {
      const atomicResult = awardReferralGiftAtomicallyDisk({
        referredId: cleanId,
        referrerId,
        source: 'verify_membership',
        now,
        fallbackReferredState: referredState,
        mutate: ({ freshReferredState, freshReferrerState, suppressPackAward }) => {
          if (referredState.security) {
            freshReferredState.security = { ...(freshReferredState.security || {}), ...referredState.security };
          }
          if (referredState.tasks) {
            freshReferredState.tasks = referredState.tasks;
          }
          const snap = loadDiskStore();
          const resOutcome = verifyMandatoryReferralMembership(
            freshReferrerState,
            freshReferredState,
            {
              channel: { ...membershipApiCheck.channel, checkedAt: now },
              group: { ...membershipApiCheck.group, checkedAt: now },
              checkedAt: now
            },
            {
              now,
              lookupUser: (id) => snap[getCanonicalUserKey(id)] || snap[id] || null
            }
          );
          let packsAwarded = Number(resOutcome.packsAwarded) || 0;
          if (suppressPackAward && packsAwarded > 0 && freshReferrerState) {
            rollbackAwardedGiftPackOnReferrerDisk(freshReferrerState, cleanId, packsAwarded);
            packsAwarded = 0;
            resOutcome.packsAwarded = 0;
            resOutcome.credited = false;
            resOutcome.newlyVerified = false;
            resOutcome.alreadyVerified = true;
          }
          if (resOutcome.ok && resOutcome.verified) {
            if (!freshReferredState.referralData || typeof freshReferredState.referralData !== 'object') {
              freshReferredState.referralData = {};
            }
            freshReferredState.referralData.blockedByRisk = false;
          }
          return {
            outcome: resOutcome,
            shouldPersistReferred: true,
            shouldPersistReferrer: Boolean(freshReferrerState && (resOutcome.newlyVerified || (resOutcome.ok && resOutcome.verified))),
            packsAwarded: (resOutcome.newlyVerified && packsAwarded > 0) ? packsAwarded : 0
          };
        },
        afterPersist: ({ packsAwarded, outcome: resOutcome }) => {
          if (resOutcome.ok && resOutcome.verified && referrerId) {
            refreshReferrerTotalCountBestEffortDisk(referrerId);
          }
          if (packsAwarded > 0) {
            triggerMysteryPackNotificationDisk({
              userId: referrerId,
              source: 'referral',
              grantId: cleanId,
              now
            });
          }
        }
      });

      if (!atomicResult.ok) {
        saveSecurityState(secStore, now);
        return res.status(atomicResult.statusCode || 503).json({
          ok: false,
          success: false,
          verified: false,
          inProgress: Boolean(atomicResult.inProgress),
          error: atomicResult.error,
          message: atomicResult.message
        });
      }

      outcome = atomicResult.outcome;
      finalReferredState = atomicResult.referredState || referredState;
      saveSecurityState(secStore, now);
    } else {
      const referrerState = (referrerId && userExistsInDisk(referrerId))
        ? getUserState(referrerId)
        : null;
      const diskSnapshot = loadDiskStore();
      outcome = verifyMandatoryReferralMembership(
        referrerState,
        referredState,
        {
          channel: { ...membershipApiCheck.channel, checkedAt: now },
          group: { ...membershipApiCheck.group, checkedAt: now },
          checkedAt: now
        },
        {
          now,
          lookupUser: (id) => diskSnapshot[getCanonicalUserKey(id)] || diskSnapshot[id] || null
        }
      );

      if (outcome.ok && outcome.verified) {
        referredState.referralData.blockedByRisk = false;
      }
      saveUserState(cleanId, referredState);
      if (outcome?.reverificationRequired && referrerId && referrerState) {
        saveUserState(referrerId, referrerState);
        refreshReferrerTotalCountBestEffortDisk(referrerId);
      }
      saveSecurityState(secStore, now);
    }

    const referralVerification = getReferralVerificationStatusPayload(finalReferredState, tasksConfig, {
      botConfigured: Boolean(resolveTelegramBotToken()),
      turnstileEnabled: tsCfg.enabled,
      liveChecked: true,
      liveCheckOk: true
    });

    return res.status(outcome.statusCode || 200).json({
      ...outcome,
      success: outcome.ok,
      tasks: finalReferredState.tasks,
      giftPacks: getGiftPackStatus(finalReferredState, now, cfg.giftPackConfig),
      referralVerification,
      serverTime: now
    });
  } catch (err) {
    console.error('[Referral Verify Membership Error]:', err);
    return res.status(500).json({
      ok: false,
      success: false,
      verified: false,
      error: 'SERVER_ERROR',
      message: 'Failed to verify Telegram membership. Please try again.'
    });
  } finally {
    referralRegisterLocks.delete(cleanId);
  }
});

app.get('/api/referrals/dashboard', (req, res) => {
  const auth = authenticateReferralRequest(req);
  if (!auth.ok) {
    return res.status(auth.statusCode || 401).json({
      ok: false,
      success: false,
      error: auth.error,
      message: auth.message
    });
  }

  try {
    const state = getUserState(auth.userId);
    syncUserProfileFromHeaders(req, state);
    const cfg = getAppConfig();
    const allUsers = listAllUsersFromDisk();
    const graph = buildReferralGraph(allUsers);
    const payload = buildReferralDashboardPayload(state, allUsers, cfg, {
      now: Date.now(),
      graph,
      historyPage: req.query.historyPage,
      historyLimit: req.query.historyLimit
    });
    payload.initialMembers = buildReferralMembersPagePayload(auth.userId, allUsers, {
      level: 1,
      page: 1,
      limit: 10,
      includePending: true,
      status: 'all',
      graph,
      config: cfg
    });
    return res.json(payload);
  } catch (err) {
    return res.status(500).json({
      ok: false,
      success: false,
      error: 'REFERRAL_DASHBOARD_ERROR',
      message: 'Failed to load referral dashboard.'
    });
  }
});

app.get('/api/referrals/members', (req, res) => {
  const auth = authenticateReferralRequest(req);
  if (!auth.ok) {
    return res.status(auth.statusCode || 401).json({
      ok: false,
      success: false,
      error: auth.error,
      message: auth.message
    });
  }

  try {
    getUserState(auth.userId);
    const cfg = getAppConfig();
    const allUsers = listAllUsersFromDisk();
    const graph = buildReferralGraph(allUsers);
    const payload = buildReferralMembersPagePayload(auth.userId, allUsers, {
      level: req.query.level ?? 1,
      page: req.query.page ?? 1,
      limit: req.query.limit ?? 10,
      includePending: req.query.includePending,
      status: req.query.status,
      search: req.query.search,
      graph,
      config: cfg
    });
    if (!payload.ok) {
      return res.status(payload.statusCode || 400).json({ ...payload, success: false });
    }
    return res.json(payload);
  } catch (err) {
    return res.status(500).json({
      ok: false,
      success: false,
      error: 'REFERRAL_MEMBERS_ERROR',
      message: 'Failed to load referral members.'
    });
  }
});

async function handleTelegramBotWebhook(req, res) {
  const configuredWebhookSecret = String(process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  if (configuredWebhookSecret) {
    const headerToken = String(req.headers['x-telegram-bot-api-secret-token'] || '').trim();
    if (!safeTimingEqual(headerToken, configuredWebhookSecret)) {
      console.warn('[Telegram Webhook Rejected]:', JSON.stringify({
        reason: 'INVALID_WEBHOOK_SECRET',
        hasHeader: Boolean(headerToken)
      }));
      return res.status(401).json({ ok: false, error: 'INVALID_WEBHOOK_SECRET' });
    }
  }

  const update = req.body || {};
  const msg = update.message || update.edited_message || null;
  const from = msg?.from || null;
  const text = typeof msg?.text === 'string' ? msg.text.trim() : '';

  let referralResult = null;
  if (msg && from && from.id && from.is_bot !== true && /^\/start(?:@[a-zA-Z0-9_]+)?(?:\s+|$)/i.test(text)) {
    const referredId = cleanUserIdStr(from.id);
    const match = text.match(/^\/start(?:@[a-zA-Z0-9_]+)?\s+([A-Za-z0-9_-]+)/i);
    const rawPayload = match ? match[1] : '';
    const referrerId = cleanUserIdStr(rawPayload.replace(/^ref_/i, ''));

    if (/^\d+$/.test(referredId)) {
      try {
        getUserState(referredId, {
          username: from.username || null,
          firstName: from.first_name || null
        });
      } catch (err) {
        console.warn('[Telegram Webhook User State Error]:', JSON.stringify({
          reason: 'USER_STATE_ERROR',
          error: redactTelegramSecrets(err?.message || 'State error')
        }));
      }

      if (/^\d+$/.test(referrerId) && !referralRegisterLocks.has(referredId)) {
        referralRegisterLocks.add(referredId);
        try {
          referralResult = handlePendingReferralAttribution(referredId, referrerId, {
            username: from.username || null,
            firstName: from.first_name || null
          });
        } catch (err) {
          console.warn('[Telegram Webhook Referral Error]:', JSON.stringify({
            reason: 'REFERRAL_ERROR',
            error: redactTelegramSecrets(err?.message || 'Referral error')
          }));
        } finally {
          referralRegisterLocks.delete(referredId);
        }
      }

      const botToken = resolveTelegramBotToken();
      const chatId = msg.chat?.id;
      const miniAppUrl = (process.env.WEBAPP_URL || process.env.APP_URL || 'https://zenithearn.github.io/zenith-dashboard/').trim();
      let welcomeNotification = null;
      if (update.edited_message) {
        welcomeNotification = { sent: false, reason: 'EDITED_MESSAGE_SKIPPED' };
      } else if (!botToken) {
        console.warn('[Telegram Welcome Photo Skipped]:', JSON.stringify({ reason: 'MISSING_BOT_TOKEN' }));
        welcomeNotification = { sent: false, reason: 'MISSING_BOT_TOKEN' };
      } else if (!chatId) {
        console.warn('[Telegram Welcome Photo Skipped]:', JSON.stringify({ reason: 'MISSING_CHAT_ID' }));
        welcomeNotification = { sent: false, reason: 'MISSING_CHAT_ID' };
      } else {
        welcomeNotification = await sendTelegramStartWelcomePhoto({
          botToken,
          chatId,
          miniAppUrl,
          updateId: update.update_id,
          messageId: msg.message_id
        });
      }
      return res.json({ ok: true, referralResult, welcomeNotification });
    }
  }

  res.json({ ok: true, referralResult });
}

app.post('/api/telegram/webhook', handleTelegramBotWebhook);
app.post('/webhook', handleTelegramBotWebhook);

// Withdrawal Routes
app.get('/api/withdrawals', (req, res) => {
  try {
    const userId = req.query.userId;
    const cleanId = cleanUserIdStr(userId);
    if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_USER_ID',
        message: 'Valid Telegram user ID is required.'
      });
    }
    const cfg = getAppConfig();
    const state = getUserState(cleanId);
    const now = Date.now();
    unlockMatureDepositsForUser(state, now);
    const miningSync = syncDepositMiningForUser(state, cfg, now, { accrueOnly: true });
    const { minWithdrawal, withdrawalFee } = getWithdrawalConfig(cfg);
    const balances = calculateUserBalances(state);
    const globalWithdrawals = getGlobalWithdrawals();
    const eligibility = getWithdrawalEligibility(state, globalWithdrawals, NY_WITHDRAWAL_MIN_DEPOSIT_USDT, {
      newYearCampaign: cfg.newYearCampaign,
      lookupUser: (id) => (userExistsInDisk(id) ? getUserState(id) : null)
    });
    res.json({
      ok: true,
      success: true,
      userId: state.userId,
      balance: balances.withdrawableBalance,
      withdrawableBalance: balances.withdrawableBalance,
      lockedBalance: balances.lockedBalance,
      totalBalance: balances.totalBalance,
      lockedDeposits: getActiveLockedDeposits(state.deposits),
      serverTime: now,
      reservedBalance: state.reservedBalance || 0.00,
      totalEarned: state.totalEarned,
      miningEarnings: state.miningEarnings || 0.00,
      miningPower: state.miningPower || 0.00,
      depositMining: miningSync.depositMining,
      miningSummary: miningSync.miningSummary,
      wallet: state.wallet || null,
      minWithdrawal,
      withdrawalFee,
      hasQualifiedDeposit: eligibility.hasQualifiedDeposit,
      hasLegacyDeposit3: Boolean(eligibility.hasLegacyDeposit3),
      hasQualifiedCampaignDeposit: Boolean(eligibility.hasQualifiedCampaignDeposit),
      requiredDepositAmount: eligibility.requiredDepositAmount,
      suggestedDepositAmount: eligibility.suggestedDepositAmount,
      withdrawalLockMessage: eligibility.message,
      withdrawalLockCta: eligibility.ctaLabel,
      hasQualifiedDirectReferralDeposit: eligibility.hasQualifiedDirectReferralDeposit,
      withdrawalUnlocked: eligibility.withdrawalUnlocked,
      withdrawalUnlockSource: eligibility.withdrawalUnlockSource,
      withdrawalLimit: eligibility.withdrawalLimit,
      usedLifetimeWithdrawals: eligibility.usedLifetimeWithdrawals,
      usedFreeWithdrawals: eligibility.usedFreeWithdrawals,
      remainingFreeWithdrawals: eligibility.remainingFreeWithdrawals,
      canWithdraw: eligibility.canWithdraw,
      withdrawalEligibilityReason: eligibility.reason,
      milestoneRewardEarned: eligibility.milestoneRewardEarned,
      milestoneRewardUsedTotal: eligibility.milestoneRewardUsedTotal,
      milestoneRewardRemaining: eligibility.milestoneRewardRemaining,
      milestoneRewardWithdrawable: eligibility.milestoneRewardWithdrawable,
      milestoneRewardBreakdown: eligibility.milestoneRewardBreakdown,
      withdrawals: normalizeWithdrawals(state.withdrawals)
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to load withdrawal data.'
    });
  }
});

app.post('/api/withdrawals/request', async (req, res) => {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  const { userId, amount: rawAmount, wallet: rawWallet, requestId } = req.body || {};
  const cleanId = cleanUserIdStr(userId);
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'INVALID_USER_ID',
      message: 'Valid Telegram user ID is required.'
    });
  }

  if (withdrawalRequestLocks.has(cleanId)) {
    return res.status(429).json({
      ok: false,
      success: false,
      error: 'WITHDRAWAL_IN_PROGRESS',
      message: 'Another withdrawal request is currently processing. Please wait.'
    });
  }

  withdrawalRequestLocks.add(cleanId);
  try {
    const state = getUserState(cleanId);
    if (state.status === 'suspended') {
      return res.status(403).json({
        ok: false,
        success: false,
        error: 'USER_SUSPENDED',
        message: 'Your account is suspended. Withdrawals are disabled.'
      });
    }
    syncUserProfileFromHeaders(req, state);
    const nowPre = Date.now();
    unlockMatureDepositsForUser(state, nowPre);
    syncDepositMiningForUser(state, cfg, nowPre, { accrueOnly: true });
    const { minWithdrawal, withdrawalFee } = getWithdrawalConfig(cfg);
    const cleanRequestId = requestId ? String(requestId).trim().slice(0, 80) : null;

    const globalWithdrawals = getGlobalWithdrawals();
    if (cleanRequestId) {
      const existingByReq = state.withdrawals.find(w => w.requestId && w.requestId === cleanRequestId)
        || globalWithdrawals.find(w => w.requestId && w.requestId === cleanRequestId && cleanUserIdStr(w.userId) === cleanId);
      if (existingByReq) {
        const balances = calculateUserBalances(state);
        const dupMining = calculateDepositMiningSnapshot(state, cfg, nowPre);
        return res.status(200).json({
          ok: true,
          success: true,
          duplicate: true,
          message: 'Withdrawal request already submitted.',
          balance: balances.withdrawableBalance,
          withdrawableBalance: balances.withdrawableBalance,
          lockedBalance: balances.lockedBalance,
          totalBalance: balances.totalBalance,
          lockedDeposits: getActiveLockedDeposits(state.deposits),
          serverTime: nowPre,
          reservedBalance: state.reservedBalance || 0.00,
          miningPower: state.miningPower || 0.00,
          depositMining: dupMining.depositMining,
          miningSummary: dupMining.miningSummary,
          minWithdrawal,
          withdrawalFee,
          withdrawal: existingByReq,
          withdrawals: normalizeWithdrawals(state.withdrawals)
        });
      }
    }

    const eligibility = getWithdrawalEligibility(state, globalWithdrawals, NY_WITHDRAWAL_MIN_DEPOSIT_USDT, {
      hasQualifiedDirectReferralDeposit: false,
      newYearCampaign: cfg.newYearCampaign
    });
    if (!eligibility.hasQualifiedDeposit || !eligibility.canWithdraw) {
      return res.status(403).json({
        ok: false,
        success: false,
        error: 'CAMPAIGN_DEPOSIT_REQUIRED',
        message: NY_WITHDRAWAL_LOCK_MESSAGE,
        ctaLabel: NY_WITHDRAWAL_LOCK_CTA,
        suggestedDepositAmount: NY_WITHDRAWAL_MIN_DEPOSIT_USDT,
        requiredDepositAmount: NY_WITHDRAWAL_MIN_DEPOSIT_USDT,
        hasQualifiedDeposit: false,
        hasLegacyDeposit3: Boolean(eligibility.hasLegacyDeposit3),
        hasQualifiedCampaignDeposit: false,
        hasQualifiedDirectReferralDeposit: Boolean(eligibility.hasQualifiedDirectReferralDeposit),
        withdrawalUnlocked: false,
        withdrawalUnlockSource: null,
        withdrawalLimit: 0,
        usedLifetimeWithdrawals: eligibility.usedLifetimeWithdrawals,
        usedFreeWithdrawals: eligibility.usedFreeWithdrawals,
        remainingFreeWithdrawals: 0,
        milestoneRewardEarned: eligibility.milestoneRewardEarned,
        milestoneRewardUsedTotal: eligibility.milestoneRewardUsedTotal,
        milestoneRewardRemaining: eligibility.milestoneRewardRemaining,
        milestoneRewardWithdrawable: 0,
        milestoneRewardBreakdown: eligibility.milestoneRewardBreakdown,
        canWithdraw: false
      });
    }

    const trimmedWallet = typeof rawWallet === 'string' ? rawWallet.trim() : '';
    if (!/^0x[a-fA-F0-9]{40}$/.test(trimmedWallet)) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_WALLET',
        message: 'Invalid BEP20 wallet address. Must start with 0x and be 42 characters long.'
      });
    }

    const validation = validateWithdrawalRequestAmount(state, rawAmount, { minWithdrawal, withdrawalFee });
    if (!validation.ok) {
      return res.status(validation.statusCode || 400).json({
        ok: false,
        success: false,
        error: validation.error,
        message: validation.message,
        balance: validation.balances.withdrawableBalance,
        withdrawableBalance: validation.balances.withdrawableBalance,
        lockedBalance: validation.balances.lockedBalance,
        totalBalance: validation.balances.totalBalance,
        lockedDeposits: getActiveLockedDeposits(state.deposits),
        serverTime: nowPre
      });
    }

    const amount = validation.amount;
    // Free withdrawals and referral-deposit unlocking are disabled; only personal qualifying deposits unlock withdrawals.
    const withdrawalSource = 'personal_deposit';
    const consumesFreeWithdrawal = false;
    const milestoneRewardUsed = 0;
    const milestoneRewardAllocations = [];

    const now = Date.now();
    const rapidDup = state.withdrawals.find(w =>
      w.status === 'Pending' &&
      w.amount === amount &&
      w.wallet.toLowerCase() === trimmedWallet.toLowerCase() &&
      (now - w.createdAt) < 10000
    );
    if (rapidDup) {
      return res.status(409).json({
        ok: false,
        success: false,
        error: 'DUPLICATE_WITHDRAWAL',
        message: 'A matching pending withdrawal was just submitted. Please wait before retrying.',
        withdrawal: rapidDup
      });
    }

    // Commit any deposit mining accrued at the pre-withdrawal tier up to the exact transaction timestamp
    syncDepositMiningForUser(state, cfg, now, { accrueOnly: true, forceCommitAccrual: true, skipSave: true });

    const netAmount = roundUsd(amount - withdrawalFee);
    const existingWithdrawalIds = new Set(globalWithdrawals.map(w => w.referenceId || w.id));
    const withdrawalRefId = generateTransactionReferenceId('withdraw', now, existingWithdrawalIds);
    state.balance = roundBalanceUsd(state.balance - amount);
    state.reservedBalance = roundUsd((state.reservedBalance || 0) + amount);

    // Reduce unlocked eligible deposit package principal if withdrawal dips into deposit principal
    const principalReduction = applyWithdrawalPrincipalReduction(state, state.balance);

    // Immediately recalculate the highest single qualifying mining package (automatic downgrade / deactivation)
    const miningSync = syncDepositMiningForUser(state, cfg, now, {
      accrueOnly: true,
      forceCommitAccrual: true,
      skipSave: true
    });

    const withdrawal = {
      id: withdrawalRefId,
      referenceId: withdrawalRefId,
      requestId: cleanRequestId,
      userId: state.userId,
      amount,
      fee: withdrawalFee,
      netAmount,
      wallet: trimmedWallet,
      status: 'Pending',
      txHash: null,
      adminNote: null,
      createdAt: now,
      updatedAt: now,
      paidAt: null,
      refunded: false,
      withdrawnPrincipalDelta: principalReduction.reducedTotal || 0,
      principalReductions: principalReduction.reductions || [],
      withdrawalSource,
      consumesFreeWithdrawal,
      milestoneRewardUsed,
      milestoneRewardAllocations
    };

    if (!state.wallet) {
      state.wallet = trimmedWallet;
    }
    state.withdrawals = [withdrawal, ...normalizeWithdrawals(state.withdrawals)];

    saveUserState(cleanId, state);
    upsertGlobalWithdrawal(withdrawal);
    const balances = calculateUserBalances(state);
    const postEligibility = getWithdrawalEligibility(state, [...globalWithdrawals, withdrawal], NY_WITHDRAWAL_MIN_DEPOSIT_USDT, {
      hasQualifiedDirectReferralDeposit: eligibility.hasQualifiedDirectReferralDeposit,
      newYearCampaign: cfg.newYearCampaign
    });

    res.status(201).json({
      ok: true,
      hasQualifiedDeposit: postEligibility.hasQualifiedDeposit,
      hasQualifiedDirectReferralDeposit: postEligibility.hasQualifiedDirectReferralDeposit,
      withdrawalUnlocked: postEligibility.withdrawalUnlocked,
      withdrawalUnlockSource: postEligibility.withdrawalUnlockSource,
      withdrawalLimit: postEligibility.withdrawalLimit,
      usedLifetimeWithdrawals: postEligibility.usedLifetimeWithdrawals,
      usedFreeWithdrawals: postEligibility.usedFreeWithdrawals,
      remainingFreeWithdrawals: postEligibility.remainingFreeWithdrawals,
      canWithdraw: postEligibility.canWithdraw,
      withdrawalEligibilityReason: postEligibility.reason,
      milestoneRewardEarned: postEligibility.milestoneRewardEarned,
      milestoneRewardUsedTotal: postEligibility.milestoneRewardUsedTotal,
      milestoneRewardRemaining: postEligibility.milestoneRewardRemaining,
      milestoneRewardWithdrawable: postEligibility.milestoneRewardWithdrawable,
      milestoneRewardBreakdown: postEligibility.milestoneRewardBreakdown,
      success: true,
      message: 'Withdrawal request submitted and pending review.',
      balance: balances.withdrawableBalance,
      withdrawableBalance: balances.withdrawableBalance,
      lockedBalance: balances.lockedBalance,
      totalBalance: balances.totalBalance,
      lockedDeposits: getActiveLockedDeposits(state.deposits),
      serverTime: now,
      reservedBalance: state.reservedBalance,
      miningPower: state.miningPower || 0.00,
      depositMining: miningSync.depositMining,
      miningSummary: miningSync.miningSummary,
      wallet: state.wallet,
      minWithdrawal,
      withdrawalFee,
      withdrawal,
      withdrawals: state.withdrawals,
      notification: {
        sent: false,
        reason: 'PENDING_NOTIFICATIONS_DISABLED'
      }
    });
  } catch (err) {
    console.error('[Withdrawal Request Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to process withdrawal request. Please try again.'
    });
  } finally {
    withdrawalRequestLocks.delete(cleanId);
  }
});

// Deposit Routes (BEP20 USDT)
app.get('/api/deposits', (req, res) => {
  try {
    const userId = req.query.userId;
    const cleanId = cleanUserIdStr(userId);
    if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_USER_ID',
        message: 'Valid Telegram user ID is required.'
      });
    }

    const cfg = getAppConfig();
    const state = getUserState(cleanId);
    const now = Date.now();
    unlockMatureDepositsForUser(state, now);
    const miningSync = syncDepositMiningForUser(state, cfg, now, { accrueOnly: true });
    syncCampaignBonusMiningState(state, cfg, now, { accrueOnly: true });
    const newYearCampaign = buildPublicNewYearCampaignPayload(state, cfg.newYearCampaign, now, cfg);
    const campaignRewardHistory = getCampaignRewardHistorySliceDisk(state, 50);
    const balances = calculateUserBalances(state);

    res.json({
      ok: true,
      success: true,
      userId: state.userId,
      balance: balances.withdrawableBalance,
      withdrawableBalance: balances.withdrawableBalance,
      lockedBalance: balances.lockedBalance,
      totalBalance: balances.totalBalance,
      lockedDeposits: getActiveLockedDeposits(state.deposits),
      lockedBonusBalance: newYearCampaign.lockedBonusBalance,
      campaignBonuses: newYearCampaign.bonuses,
      campaignRewardHistory,
      newYearCampaign,
      reservedBalance: state.reservedBalance || 0.00,
      totalEarned: state.totalEarned,
      miningEarnings: state.miningEarnings || 0.00,
      miningPower: state.miningPower || 0.00,
      depositMining: miningSync.depositMining,
      miningSummary: miningSync.miningSummary,
      depositAddress: cfg.depositAddress,
      network: 'BNB Smart Chain (BEP20)',
      token: 'USDT',
      minDeposit: cfg.minDeposit,
      lockHours: 120,
      serverTime: now,
      deposits: normalizeDeposits(state.deposits, cfg.depositAddress)
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to load deposit data.'
    });
  }
});

app.post('/api/deposits/request', async (req, res) => {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  const { userId, amount: rawAmount, txid: rawTxid } = req.body || {};
  const cleanId = cleanUserIdStr(userId);
  if (!cleanId || cleanId === 'anonymous' || cleanId === 'undefined' || cleanId === 'null') {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'INVALID_USER_ID',
      message: 'Valid Telegram user ID is required.'
    });
  }

  const trimmedTxid = typeof rawTxid === 'string' ? rawTxid.trim().toLowerCase() : '';
  if (!/^0x[a-f0-9]{64}$/.test(trimmedTxid)) {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'INVALID_TXID',
      message: 'Invalid TXID. Must be a 66-character BNB Smart Chain transaction hash starting with 0x.'
    });
  }

  const parsedAmount = Number(rawAmount);
  if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'INVALID_AMOUNT',
      message: 'Please enter a valid USDT deposit amount.'
    });
  }

  const amount = roundUsd(parsedAmount);
  if (Math.abs(parsedAmount - amount) > 0.0001) {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'INVALID_AMOUNT_PRECISION',
      message: 'Deposit amount can have at most 2 decimal places.'
    });
  }

  const minDeposit = cfg.minDeposit || MIN_DEPOSIT_AMOUNT;
  if (amount < minDeposit) {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'BELOW_MINIMUM_DEPOSIT',
      message: `Minimum deposit amount is $${minDeposit.toFixed(2)} USDT.`
    });
  }

  if (depositTxLocks.has(trimmedTxid)) {
    return res.status(429).json({
      ok: false,
      success: false,
      error: 'DEPOSIT_IN_PROGRESS',
      message: 'This transaction is already being processed. Please wait.'
    });
  }

  depositTxLocks.add(trimmedTxid);
  try {
    const state = getUserState(cleanId);
    if (state.status === 'suspended') {
      return res.status(403).json({
        ok: false,
        success: false,
        error: 'USER_SUSPENDED',
        message: 'Your account is suspended. Deposits are disabled.'
      });
    }
    syncUserProfileFromHeaders(req, state);

    const disk = loadDiskStore();
    const existingTxId = disk[`zenivora:deposit:tx:${trimmedTxid}`];
    const alreadyCredited = disk[`zenivora:deposit:credited:${trimmedTxid}`];
    const allDeposits = getGlobalDeposits();
    const existingGlobal = existingTxId
      ? allDeposits.find(d => d.id === existingTxId)
      : allDeposits.find(d => d.txid === trimmedTxid);
    if (existingGlobal || alreadyCredited) {
      return res.status(409).json({
        ok: false,
        success: false,
        error: 'DUPLICATE_TXID',
        message: 'This TXID has already been submitted.',
        deposit: existingGlobal || null
      });
    }

    const targetDepositAddress = cfg.depositAddress || SHARED_DEPOSIT_ADDRESS;
    const chainCheck = await verifyBscUsdtDepositOnChain(trimmedTxid, amount, targetDepositAddress);

    // Re-check persistent duplicate/credit state after async blockchain RPC completes
    const freshDiskAfterRpc = loadDiskStore();
    const raceTxId = freshDiskAfterRpc[`zenivora:deposit:tx:${trimmedTxid}`];
    const raceCredited = freshDiskAfterRpc[`zenivora:deposit:credited:${trimmedTxid}`];
    const raceDeposits = getGlobalDeposits();
    const raceExisting = raceTxId
      ? raceDeposits.find(d => d.id === raceTxId)
      : raceDeposits.find(d => d.txid === trimmedTxid);
    if (raceExisting || raceCredited) {
      return res.status(409).json({
        ok: false,
        success: false,
        error: 'DUPLICATE_TXID',
        message: 'This TXID has already been submitted.',
        deposit: raceExisting || null
      });
    }

    const freshState = getUserState(cleanId);
    const now = Date.now();
    const existingDepositIds = new Set(raceDeposits.map(d => d.referenceId || d.id));
    const depositId = generateTransactionReferenceId('deposit', now, existingDepositIds);

    if (chainCheck.ok && roundUsd(chainCheck.verifiedAmount) >= minDeposit) {
      const verifiedAmt = roundUsd(chainCheck.verifiedAmount);
      const prevLocked = roundUsd(freshState.lockedBalance || 0);
      const unlockAt = now + DEPOSIT_LOCK_MS;
      const deposit = {
        id: depositId,
        referenceId: depositId,
        userId: freshState.userId,
        amount: verifiedAmt,
        txid: trimmedTxid,
        depositAddress: targetDepositAddress,
        network: 'BNB Smart Chain (BEP20)',
        token: 'USDT',
        tokenContract: chainCheck.tokenContract || BSC_USDT_CONTRACT,
        tokenDecimals: chainCheck.tokenDecimals || 18,
        status: 'Locked (120h)',
        createdAt: now,
        updatedAt: now,
        approvedAt: now,
        unlockAt,
        unlockedAt: null,
        credited: true,
        unlocked: false,
        confirmations: chainCheck.confirmations,
        blockNumber: chainCheck.blockNumber,
        verifiedAmount: verifiedAmt,
        fromAddress: chainCheck.fromAddress,
        verificationMethod: 'auto_bsc_rpc',
        autoVerifyAttempted: true,
        autoVerifyError: null,
        autoVerifyReason: null,
        adminNote: 'Automatically verified on BNB Smart Chain'
      };

      const guardDisk = loadDiskStore();
      if (guardDisk[`zenivora:deposit:credited:${trimmedTxid}`]) {
        return res.status(409).json({
          ok: false,
          success: false,
          error: 'TXID_ALREADY_CREDITED',
          message: 'This TXID has already been credited.'
        });
      }
      guardDisk[`zenivora:deposit:credited:${trimmedTxid}`] = {
        depositId,
        userId: freshState.userId,
        amount: verifiedAmt,
        creditedAt: now,
        method: 'auto_bsc_rpc'
      };
      guardDisk[`zenivora:deposit:tx:${trimmedTxid}`] = depositId;
      writeDiskStore(guardDisk);

      // Commit any prior tier accrual up to exact deposit approval timestamp before upgrading tier
      syncDepositMiningForUser(freshState, cfg, now, {
        accrueOnly: true,
        forceCommitAccrual: true,
        skipSave: true
      });
      freshState.lockedBalance = roundUsd(prevLocked + verifiedAmt);
      freshState.deposits = [deposit, ...normalizeDeposits(freshState.deposits, targetDepositAddress)];
      const miningSync = syncDepositMiningForUser(freshState, cfg, now, {
        accrueOnly: true,
        forceCommitAccrual: true,
        activationTime: now,
        initialAccrualAnchor: now,
        skipSave: true
      });
      const nyCfg = normalizeNewYearCampaignConfig(cfg.newYearCampaign);
      let campaignBonusGranted = null;
      let campaignBonusIneligibilityReason = null;
      const bonusEval = evaluateBonusForCreditedDeposit(freshState, deposit, nyCfg, now, { userId: cleanId, miningTiers: cfg.miningTiers });
      if (bonusEval.eligible && bonusEval.bonus) {
        const existingBonuses = normalizeCampaignBonuses(freshState.campaignBonuses);
        if (!existingBonuses.some(b => b.id === bonusEval.bonus.id || b.campaignId === nyCfg.campaignId)) {
          existingBonuses.push(bonusEval.bonus);
          freshState.campaignBonuses = existingBonuses;
          if (!Array.isArray(freshState.rewardHistory)) freshState.rewardHistory = [];
          if (!freshState.rewardHistory.some(r => r && r.id === bonusEval.historyEntry.id)) {
            freshState.rewardHistory.push(bonusEval.historyEntry);
          }
          campaignBonusGranted = bonusEval.bonus;
        }
      } else {
        campaignBonusIneligibilityReason = bonusEval.reason || null;
      }

      saveUserState(cleanId, freshState);
      upsertGlobalDeposit(deposit);
      if (campaignBonusGranted) {
        recordNewYearCampaignLedgerDisk({ kind: 'issued', bonus: campaignBonusGranted });
      } else if (nyCfg.enabled && isCampaignWindowActive(nyCfg, now) && campaignBonusIneligibilityReason) {
        recordNewYearCampaignLedgerDisk({ kind: 'ineligible', reason: campaignBonusIneligibilityReason });
      }
      if (roundUsd(verifiedAmt) >= MIN_DEPOSIT_AMOUNT) {
        distributeReferralCommissionsForUserEvent(
          cleanId,
          verifiedAmt,
          `DEP-${depositId}`,
          cfg,
          now,
          { sourceType: 'deposit', minDeposit: MIN_DEPOSIT_AMOUNT }
        );
      }

      appendAuditLog({
        adminId: 'system:bsc_auto_verify',
        authMethod: 'bsc_rpc',
        action: 'DEPOSIT_AUTO_APPROVE',
        target: `deposit:${depositId} (user:${freshState.userId})`,
        previousValue: { lockedBalance: prevLocked },
        newValue: {
          status: deposit.status,
          lockedBalance: freshState.lockedBalance,
          amount: verifiedAmt,
          txid: trimmedTxid,
          tier: miningSync.depositMining?.tierName || null,
          campaignBonusId: campaignBonusGranted ? campaignBonusGranted.id : null,
          campaignBonusAmount: campaignBonusGranted ? campaignBonusGranted.amount : 0
        },
        reason: `Automatically verified on BNB Smart Chain (${chainCheck.confirmations} confirmations)`
      });

      const notificationResult = await sendDepositSuccessNotification(deposit, freshState);
      const balances = calculateUserBalances(freshState);
      const nyPayload = buildPublicNewYearCampaignPayload(freshState, nyCfg, now, cfg);

      return res.status(201).json({
        ok: true,
        success: true,
        autoApproved: true,
        message: campaignBonusGranted
          ? `Deposit verified! You also received a $${campaignBonusGranted.amount.toFixed(2)} USDT 2027 New Year Bonus (locked 120h).`
          : 'Deposit verified automatically on BNB Smart Chain and locked for 120 hours.',
        balance: balances.withdrawableBalance,
        withdrawableBalance: balances.withdrawableBalance,
        lockedBalance: balances.lockedBalance,
        totalBalance: balances.totalBalance,
        lockedDeposits: getActiveLockedDeposits(freshState.deposits),
        totalEarned: freshState.totalEarned,
        miningEarnings: freshState.miningEarnings || 0.00,
        miningPower: freshState.miningPower || 0.00,
        depositMining: miningSync.depositMining,
        miningSummary: miningSync.miningSummary,
        campaignBonusGranted,
        campaignBonusIneligibilityReason,
        newYearCampaign: nyPayload,
        serverTime: now,
        deposit,
        deposits: freshState.deposits,
        notification: {
          sent: Boolean(notificationResult?.sent),
          duplicate: Boolean(notificationResult?.duplicate),
          reason: notificationResult?.sent ? null : (notificationResult?.reason || 'FAILED')
        }
      });
    }

    // Safe fallback to manual Admin review whenever automatic verification cannot confirm safely
    const deposit = {
      id: depositId,
      referenceId: depositId,
      userId: freshState.userId,
      amount,
      txid: trimmedTxid,
      depositAddress: targetDepositAddress,
      network: 'BNB Smart Chain (BEP20)',
      token: 'USDT',
      tokenContract: BSC_USDT_CONTRACT,
      tokenDecimals: null,
      status: 'Pending Review',
      createdAt: now,
      updatedAt: now,
      approvedAt: null,
      unlockAt: null,
      unlockedAt: null,
      credited: false,
      unlocked: false,
      confirmations: null,
      blockNumber: null,
      verifiedAmount: null,
      fromAddress: null,
      verificationMethod: 'manual_fallback',
      autoVerifyAttempted: true,
      autoVerifyError: chainCheck?.error || 'VERIFICATION_PENDING',
      autoVerifyReason: chainCheck?.message || 'Pending manual admin review.',
      adminNote: null
    };

    freshState.deposits = [deposit, ...normalizeDeposits(freshState.deposits, targetDepositAddress)];
    const pendingSnap = syncDepositMiningForUser(freshState, cfg, now, { accrueOnly: true, skipSave: true });
    saveUserState(cleanId, freshState);
    upsertGlobalDeposit(deposit);
    const balances = calculateUserBalances(freshState);

    res.status(201).json({
      ok: true,
      success: true,
      autoApproved: false,
      verificationStatus: chainCheck?.error || 'VERIFICATION_PENDING',
      message: 'Deposit submitted and pending verification.',
      balance: balances.withdrawableBalance,
      withdrawableBalance: balances.withdrawableBalance,
      lockedBalance: balances.lockedBalance,
      totalBalance: balances.totalBalance,
      lockedDeposits: getActiveLockedDeposits(freshState.deposits),
      totalEarned: freshState.totalEarned,
      miningEarnings: freshState.miningEarnings || 0.00,
      miningPower: freshState.miningPower || 0.00,
      depositMining: pendingSnap.depositMining,
      miningSummary: pendingSnap.miningSummary,
      serverTime: now,
      deposit,
      deposits: freshState.deposits,
      notification: {
        sent: false,
        reason: 'PENDING_NOTIFICATIONS_DISABLED'
      }
    });
  } catch (err) {
    console.error('[Deposit Request Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to submit deposit request. Please try again.'
    });
  } finally {
    depositTxLocks.delete(trimmedTxid);
  }
});

// Task Verify Route (supports dynamic admin tasks)
function resolveTaskDefinition(rawKey) {
  const key = String(rawKey || '').trim();
  const aliasMap = { '1': 'task_channel', '2': 'task_group' };
  const resolvedId = aliasMap[key] || key || 'task_channel';
  const milestoneDef = getReferralMilestoneTask(resolvedId);
  if (milestoneDef) return milestoneDef;
  const tasks = getTasksConfig();
  return tasks.find(t => t.id === resolvedId) || null;
}

app.post('/api/tasks/verify', async (req, res) => {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      verified: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  try {
    const auth = authenticateReferralRequest(req);
    if (!auth.ok) {
      return res.status(auth.statusCode || 401).json({
        ok: false,
        success: false,
        verified: false,
        error: auth.error,
        message: auth.message
      });
    }

    const { taskId, task_id } = req.body || {};
    const verifiedUserId = auth.userId;
    const taskDef = resolveTaskDefinition(taskId || (task_id ? String(task_id) : 'task_channel'));
    if (!taskDef || !taskDef.enabled) {
      return res.status(400).json({
        ok: false,
        success: false,
        verified: false,
        error: 'INVALID_TASK',
        message: 'Task not found or currently disabled.'
      });
    }

    const now = Date.now();
    const secStore = loadSecurityState(now);
    const secCtx = extractRequestSecurityContext(req, req.body || {}, secStore);
    const rateLimit = checkAndRecordIpRateLimit(secStore, secCtx.ipHash, now);
    if (!rateLimit.allowed) {
      saveSecurityState(secStore, now);
      return res.status(429).json({
        ok: false,
        success: false,
        verified: false,
        error: 'RATE_LIMITED',
        retryAfterSec: rateLimit.retryAfterSec,
        message: 'Too many verification requests. Please wait a moment.'
      });
    }

    const state = getUserState(verifiedUserId);
    syncUserProfileFromHeaders(req, state);
    if (!state.security || typeof state.security !== 'object') state.security = {};
    linkAccountToSecurityBuckets(secStore, {
      userId: verifiedUserId,
      ipHash: secCtx.ipHash,
      deviceHash: secCtx.deviceHash,
      nowMs: now
    });
    if (secCtx.ipHash && secCtx.ipHash !== 'unknown') state.security.ipHash = secCtx.ipHash;
    if (secCtx.deviceHash) state.security.deviceHash = secCtx.deviceHash;

    if (state.status === 'suspended') {
      saveSecurityState(secStore, now);
      return res.status(403).json({
        ok: false,
        success: false,
        verified: false,
        error: 'USER_SUSPENDED',
        message: 'Your account is suspended.'
      });
    }

    const targetKey = taskDef.id;
    if (!state.tasks[targetKey]) {
      state.tasks[targetKey] = { verified: false, claimed: false };
    }

    const botConfigured = Boolean(resolveTelegramBotToken());
    const turnstileEnabled = resolveTurnstileConfig().enabled;
    const mandatoryKind = (targetKey === 'task_channel' || taskDef.verificationType === 'telegram_channel')
      ? 'channel'
      : ((targetKey === 'task_group' || taskDef.verificationType === 'telegram_group') ? 'group' : null);

    if (state.tasks[targetKey].verified || state.tasks[targetKey].claimed || (Array.isArray(state.claimedTasks) && state.claimedTasks.includes(targetKey))) {
      let autoResult = { autoVerified: false };
      let liveCheckedEarly = false;
      if (mandatoryKind) {
        const channel = taskDef.chatTarget || extractChatTargetFromUrl(taskDef.url);
        const liveCheck = await verifyTelegramMembership(channel, verifiedUserId);
        if (liveCheck.status === 'SUCCESS' && liveCheck.joined) {
          liveCheckedEarly = true;
          if (!state.referralData || typeof state.referralData !== 'object') state.referralData = { referredBy: null, referrals: [] };
          if (!state.referralData.mandatoryTasks || typeof state.referralData.mandatoryTasks !== 'object') state.referralData.mandatoryTasks = {};
          const hasRef = Boolean(state.referralData?.referredBy && /^\d+$/.test(String(state.referralData.referredBy).trim()));
          const taskVerifiedFlag = hasRef
            ? Boolean(state.referralData.verified === true && state.referralData.status !== 'reverification_required' && !isReferralAdminOrRiskHeld(state))
            : true;
          const prevTaskRec = state.referralData.mandatoryTasks[mandatoryKind] || {};
          const prevTaskTs = Number(prevTaskRec.checkedAt || prevTaskRec.lastCheckedAt) || 0;
          if (!(prevTaskTs > 0 && now < prevTaskTs)) {
            state.referralData.mandatoryTasks[mandatoryKind] = {
              ...prevTaskRec,
              status: taskVerifiedFlag ? 'verified' : 'joined',
              joined: true,
              verified: taskVerifiedFlag,
              telegramStatus: liveCheck.telegramStatus || 'member',
              source: 'telegram_bot_api',
              ...(liveCheck.is_member !== undefined ? { is_member: Boolean(liveCheck.is_member) } : {}),
              checkedAt: now
            };
            state.referralData.membershipUpdatedAt = Math.max(Number(state.referralData.membershipUpdatedAt) || 0, now);
            saveUserState(verifiedUserId, state);
          }
          const otherKind = mandatoryKind === 'channel' ? 'group' : 'channel';
          if (
            hasRef &&
            (state.referralData.verified !== true || state.referralData.status === 'reverification_required') &&
            hasConfirmedTelegramJoin(state.referralData.mandatoryTasks[otherKind]) &&
            !isReferralAdminOrRiskHeld(state)
          ) {
            autoResult = tryAutoVerifyPendingReferral(state, {
              secStore,
              secCtx,
              botConfigured,
              tgVerified: auth.verifiedTelegram,
              now
            });
          }
        } else if (liveCheck.status === 'NOT_JOINED') {
          if (!state.referralData || typeof state.referralData !== 'object') state.referralData = { referredBy: null, referrals: [] };
          if (!state.referralData.mandatoryTasks || typeof state.referralData.mandatoryTasks !== 'object') state.referralData.mandatoryTasks = {};
          const hasRef = Boolean(state.referralData?.referredBy && /^\d+$/.test(String(state.referralData.referredBy).trim()));
          const prevRefVerified = Boolean(hasRef && (state.referralData.verified === true || Number(state.referralData.verifiedAt) > 0));
          const adminHeld = isReferralAdminOrRiskHeld(state);
          const prevTaskRec = state.referralData.mandatoryTasks[mandatoryKind] || {};
          const prevTaskTs = Number(prevTaskRec.checkedAt || prevTaskRec.lastCheckedAt) || 0;
          if (!(prevTaskTs > 0 && now < prevTaskTs)) {
            state.referralData.mandatoryTasks[mandatoryKind] = {
              ...prevTaskRec,
              status: 'not_joined',
              joined: false,
              verified: false,
              telegramStatus: liveCheck.telegramStatus || 'left',
              source: 'telegram_bot_api',
              ...(liveCheck.is_member !== undefined ? { is_member: Boolean(liveCheck.is_member) } : {}),
              checkedAt: now
            };
            let revoked = false;
            if (prevRefVerified) {
              if (!adminHeld) state.referralData.status = 'reverification_required';
              state.referralData.commissionEligible = false;
              state.referralData.membershipRevokedAt = state.referralData.membershipRevokedAt || now;
              revoked = true;
            } else if (hasRef && !adminHeld) {
              state.referralData.verified = false;
              state.referralData.commissionEligible = false;
            }
            state.referralData.membershipUpdatedAt = Math.max(Number(state.referralData.membershipUpdatedAt) || 0, now);
            saveUserState(verifiedUserId, state);
            if (revoked) {
              const parentId = cleanReferralUserId(state.referralData.referredBy);
              if (isValidNumericUserId(parentId)) {
                try {
                  const parentState = getUserState(parentId);
                  const syncRes = syncAllReferralMirrorEntries(parentState, verifiedUserId, {
                    verified: Boolean(state.referralData.verified),
                    status: state.referralData.status || 'reverification_required',
                    commissionEligible: false,
                    membershipRevokedAt: state.referralData.membershipRevokedAt || now,
                    updatedAt: now
                  });
                  if (syncRes.changed) saveUserState(parentId, parentState);
                  refreshReferrerTotalCountBestEffortDisk(parentId);
                } catch (syncErr) {
                  console.warn('[Express task verify parent mirror sync skipped]:', syncErr?.message || syncErr);
                }
              }
            }
          }
          saveSecurityState(secStore, now);
          const latestNotJoined = getUserState(verifiedUserId);
          return res.status(403).json({
            ok: false,
            success: false,
            verified: false,
            joined: false,
            claimed: Boolean(latestNotJoined.tasks[targetKey]?.claimed || (Array.isArray(latestNotJoined.claimedTasks) && latestNotJoined.claimedTasks.includes(targetKey))),
            error: 'NOT_JOINED',
            message: liveCheck.message || 'Please join the Telegram destination first.',
            referralVerification: getReferralVerificationStatusPayload(latestNotJoined, getTasksConfig(), {
              botConfigured,
              turnstileEnabled
            })
          });
        } else {
          saveSecurityState(secStore, now);
          const latestErr = getUserState(verifiedUserId);
          const errStatus = (liveCheck.status === 'CONFIG_ERROR' || liveCheck.status === 'BOT_PERMISSION_ERROR') ? 503 : 502;
          return res.status(errStatus).json({
            ok: false,
            success: false,
            verified: false,
            joined: false,
            claimed: Boolean(latestErr.tasks[targetKey]?.claimed || (Array.isArray(latestErr.claimedTasks) && latestErr.claimedTasks.includes(targetKey))),
            status: liveCheck.status || 'TELEGRAM_ERROR',
            error: liveCheck.error || liveCheck.status || 'TELEGRAM_ERROR',
            message: liveCheck.message || 'Unable to verify current Telegram membership.',
            referralVerification: getReferralVerificationStatusPayload(latestErr, getTasksConfig(), {
              botConfigured,
              turnstileEnabled,
              liveChecked: false,
              liveCheckOk: false,
              liveCheckError: liveCheck.error || liveCheck.status || 'TELEGRAM_ERROR'
            })
          });
        }
      }
      saveSecurityState(secStore, now);
      const latestState = getUserState(verifiedUserId);
      return res.json({
        ok: true,
        success: true,
        verified: true,
        joined: true,
        liveChecked: liveCheckedEarly,
        claimed: Boolean(latestState.tasks[targetKey]?.claimed || (Array.isArray(latestState.claimedTasks) && latestState.claimedTasks.includes(targetKey))),
        referralAutoVerified: Boolean(autoResult.autoVerified),
        packsAwarded: autoResult.outcome?.packsAwarded || 0,
        referralVerification: getReferralVerificationStatusPayload(latestState, getTasksConfig(), {
          botConfigured,
          turnstileEnabled
        })
      });
    }

    if (!mandatoryKind && (taskDef.verificationType === 'link_visit' || taskDef.verificationType === 'manual')) {
      state.tasks[targetKey].verified = true;
      saveUserState(verifiedUserId, state);
      saveSecurityState(secStore, now);
      return res.json({
        ok: true,
        success: true,
        verified: true,
        joined: true,
        claimed: Boolean(state.tasks[targetKey].claimed)
      });
    }

    const channel = taskDef.chatTarget || extractChatTargetFromUrl(taskDef.url);
    const result = await verifyTelegramMembership(channel, verifiedUserId);

    if (result.status === 'SUCCESS' && result.joined) {
      state.tasks[targetKey].verified = true;
      if (mandatoryKind) {
        if (!state.referralData || typeof state.referralData !== 'object') state.referralData = { referredBy: null, referrals: [] };
        if (!state.referralData.mandatoryTasks || typeof state.referralData.mandatoryTasks !== 'object') state.referralData.mandatoryTasks = {};
        const hasRef = Boolean(state.referralData?.referredBy && /^\d+$/.test(String(state.referralData.referredBy).trim()));
        const taskVerifiedFlag = hasRef
          ? Boolean(state.referralData.verified === true && state.referralData.status !== 'reverification_required' && !isReferralAdminOrRiskHeld(state))
          : true;
        const prevTaskRec = state.referralData.mandatoryTasks[mandatoryKind] || {};
        const prevTaskTs = Number(prevTaskRec.checkedAt || prevTaskRec.lastCheckedAt) || 0;
        if (!(prevTaskTs > 0 && now < prevTaskTs)) {
          state.referralData.mandatoryTasks[mandatoryKind] = {
            ...prevTaskRec,
            status: taskVerifiedFlag ? 'verified' : 'joined',
            joined: true,
            verified: taskVerifiedFlag,
            telegramStatus: result.telegramStatus || 'member',
            source: 'telegram_bot_api',
            ...(result.is_member !== undefined ? { is_member: Boolean(result.is_member) } : {}),
            checkedAt: now
          };
          state.referralData.membershipUpdatedAt = Math.max(Number(state.referralData.membershipUpdatedAt) || 0, now);
        }
      }
      saveUserState(verifiedUserId, state);

      let autoResult = { autoVerified: false };
      if (
        mandatoryKind &&
        state.referralData?.referredBy &&
        (state.referralData?.verified !== true || state.referralData?.status === 'reverification_required') &&
        !isReferralAdminOrRiskHeld(state)
      ) {
        autoResult = tryAutoVerifyPendingReferral(state, {
          secStore,
          secCtx,
          botConfigured,
          tgVerified: auth.verifiedTelegram,
          now
        });
      }
      saveSecurityState(secStore, now);

      const latestState = getUserState(verifiedUserId);
      return res.json({
        ok: true,
        success: true,
        verified: true,
        joined: true,
        claimed: Boolean(latestState.tasks[targetKey]?.claimed),
        referralAutoVerified: Boolean(autoResult.autoVerified),
        packsAwarded: autoResult.outcome?.packsAwarded || 0,
        referralVerification: getReferralVerificationStatusPayload(latestState, getTasksConfig(), {
          botConfigured,
          turnstileEnabled
        })
      });
    }

    if (result.status === 'NOT_JOINED') {
      const wasClaimed = Boolean(state.tasks[targetKey]?.claimed || (Array.isArray(state.claimedTasks) && state.claimedTasks.includes(targetKey)));
      if (!wasClaimed) {
        state.tasks[targetKey].verified = false;
      }
      if (mandatoryKind) {
        if (!state.referralData || typeof state.referralData !== 'object') state.referralData = { referredBy: null, referrals: [] };
        if (!state.referralData.mandatoryTasks || typeof state.referralData.mandatoryTasks !== 'object') state.referralData.mandatoryTasks = {};
        const hasRef = Boolean(state.referralData?.referredBy && /^\d+$/.test(String(state.referralData.referredBy).trim()));
        const prevRefVerified = Boolean(hasRef && (state.referralData.verified === true || Number(state.referralData.verifiedAt) > 0));
        const adminHeld = isReferralAdminOrRiskHeld(state);
        const prevTaskRec = state.referralData.mandatoryTasks[mandatoryKind] || {};
        const prevTaskTs = Number(prevTaskRec.checkedAt || prevTaskRec.lastCheckedAt) || 0;
        if (!(prevTaskTs > 0 && now < prevTaskTs)) {
          state.referralData.mandatoryTasks[mandatoryKind] = {
            ...prevTaskRec,
            status: 'not_joined',
            joined: false,
            verified: false,
            telegramStatus: result.telegramStatus || 'left',
            source: 'telegram_bot_api',
            ...(result.is_member !== undefined ? { is_member: Boolean(result.is_member) } : {}),
            checkedAt: now
          };
          let revoked = false;
          if (prevRefVerified) {
            if (!adminHeld) state.referralData.status = 'reverification_required';
            state.referralData.commissionEligible = false;
            state.referralData.membershipRevokedAt = state.referralData.membershipRevokedAt || now;
            revoked = true;
          } else if (hasRef && !adminHeld) {
            state.referralData.verified = false;
            state.referralData.commissionEligible = false;
          }
          state.referralData.membershipUpdatedAt = Math.max(Number(state.referralData.membershipUpdatedAt) || 0, now);
          saveUserState(verifiedUserId, state);
          if (revoked) {
            const parentId = cleanReferralUserId(state.referralData.referredBy);
            if (isValidNumericUserId(parentId)) {
              try {
                const parentState = getUserState(parentId);
                const syncRes = syncAllReferralMirrorEntries(parentState, verifiedUserId, {
                  verified: Boolean(state.referralData.verified),
                  status: state.referralData.status || 'reverification_required',
                  commissionEligible: false,
                  membershipRevokedAt: state.referralData.membershipRevokedAt || now,
                  updatedAt: now
                });
                if (syncRes.changed) saveUserState(parentId, parentState);
                refreshReferrerTotalCountBestEffortDisk(parentId);
              } catch (syncErr) {
                console.warn('[Express task verify parent mirror sync skipped]:', syncErr?.message || syncErr);
              }
            }
          }
        }
      }
      saveSecurityState(secStore, now);
      return res.status(403).json({
        ok: false,
        success: false,
        verified: false,
        joined: false,
        error: 'NOT_JOINED',
        message: result.message || 'Please join the Telegram destination first.'
      });
    }

    saveSecurityState(secStore, now);
    if (result.status === 'CONFIG_ERROR') {
      return res.status(503).json({
        ok: false,
        success: false,
        verified: false,
        status: 'CONFIG_ERROR',
        error: 'CONFIG_ERROR',
        message: result.message
      });
    }

    if (result.status === 'INVALID_USER') {
      return res.status(400).json({
        ok: false,
        success: false,
        verified: false,
        status: 'INVALID_USER',
        error: 'INVALID_USER',
        message: result.message || 'Valid Telegram numeric user ID is required for verification.'
      });
    }

    return res.status(502).json({
      ok: false,
      success: false,
      verified: false,
      status: result.status || 'TELEGRAM_ERROR',
      error: result.error || 'TELEGRAM_ERROR',
      message: result.message || 'Telegram verification failed',
      details: result.details || 'Unable to verify membership at this time.'
    });
  } catch (err) {
    console.error('[Verify Route Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      verified: false,
      error: 'SERVER_ERROR',
      message: 'Verification server is temporarily unavailable. Please try again.'
    });
  }
});

// Task Claim Route
app.post('/api/tasks/claim', (req, res) => {
  const cfg = getAppConfig();
  if (cfg.maintenanceMode) {
    return res.status(503).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'MAINTENANCE_MODE',
      message: cfg.maintenanceMessage
    });
  }

  try {
    const auth = authenticateReferralRequest(req);
    if (!auth.ok) {
      return res.status(auth.statusCode || 401).json({
        ok: false,
        success: false,
        claimed: false,
        error: auth.error,
        message: auth.message
      });
    }

    const { taskId, task_id } = req.body || {};
    const verifiedUserId = auth.userId;
    const taskDef = resolveTaskDefinition(taskId || (task_id ? String(task_id) : 'task_channel'));
    if (!taskDef || !taskDef.enabled) {
      return res.status(400).json({
        ok: false,
        success: false,
        claimed: false,
        error: 'INVALID_TASK',
        message: 'Task not found or disabled.'
      });
    }

    const targetKey = taskDef.id;
    if (isReferralMilestoneTaskId(targetKey)) {
      const mileRes = awardReferralMilestoneAtomicallyDisk({
        userId: verifiedUserId,
        taskId: targetKey,
        now: Date.now()
      });
      if (!mileRes.ok) {
        return res.status(mileRes.statusCode || 400).json({
          ok: false,
          success: false,
          claimed: false,
          error: mileRes.error,
          currentCount: mileRes.currentCount,
          requiredCount: mileRes.requiredCount,
          message: mileRes.message
        });
      }
      const updatedState = mileRes.userState;
      const allUsersAfter = listAllUsersFromDisk();
      const milestoneStatus = buildReferralMilestoneStatus(updatedState, allUsersAfter);
      const balances = calculateUserBalances(updatedState);
      return res.json({
        ok: true,
        success: true,
        claimed: true,
        alreadyClaimed: Boolean(mileRes.alreadyClaimed),
        reward: Number(mileRes.reward) || 0,
        verifiedDirectReferralCount: milestoneStatus.verifiedDirectReferralCount,
        referralMilestones: milestoneStatus.milestones,
        newBalance: balances.withdrawableBalance,
        balance: balances.withdrawableBalance,
        withdrawableBalance: balances.withdrawableBalance,
        lockedBalance: balances.lockedBalance,
        totalBalance: balances.totalBalance,
        totalEarned: updatedState.totalEarned,
        tasks: { ...(updatedState.tasks || {}), ...milestoneStatus.tasksPatch },
        claimedTasks: updatedState.claimedTasks || [],
        message: mileRes.alreadyClaimed ? 'Task reward has already been claimed.' : `Milestone reward of $${roundUsd(taskDef.reward).toFixed(2)} credited!`
      });
    }

    const state = getUserState(verifiedUserId);
    syncUserProfileFromHeaders(req, state);
    if (state.status === 'suspended') {
      return res.status(403).json({
        ok: false,
        success: false,
        claimed: false,
        error: 'USER_SUSPENDED',
        message: 'Your account is suspended.'
      });
    }

    if (!state.tasks[targetKey]) {
      state.tasks[targetKey] = { verified: false, claimed: false };
    }

    if (!state.tasks[targetKey].verified && !state.tasks[targetKey].claimed) {
      return res.status(400).json({
        ok: false,
        success: false,
        claimed: false,
        error: 'NOT_VERIFIED',
        message: 'Please verify task completion before claiming reward.'
      });
    }

    if (state.tasks[targetKey].claimed || (Array.isArray(state.claimedTasks) && state.claimedTasks.includes(targetKey))) {
      const balances = calculateUserBalances(state);
      return res.json({
        ok: true,
        success: true,
        claimed: true,
        alreadyClaimed: true,
        newBalance: balances.withdrawableBalance,
        balance: balances.withdrawableBalance,
        withdrawableBalance: balances.withdrawableBalance,
        lockedBalance: balances.lockedBalance,
        totalBalance: balances.totalBalance,
        totalEarned: state.totalEarned,
        tasks: state.tasks,
        claimedTasks: state.claimedTasks
      });
    }

    const reward = roundUsd(taskDef.reward >= 0 ? taskDef.reward : 0.01);
    state.tasks[targetKey].claimed = true;
    state.tasks[targetKey].verified = true;
    if (!Array.isArray(state.claimedTasks)) state.claimedTasks = [];
    if (!state.claimedTasks.includes(targetKey)) {
      state.claimedTasks.push(targetKey);
    }
    state.balance = roundBalanceUsd(state.balance + reward);
    state.totalEarned = roundBalanceUsd((state.totalEarned || 0) + reward);
    if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
    state.rewardHistory.push({
      type: 'task',
      taskId: targetKey,
      amount: reward,
      claimedAt: Date.now()
    });

    saveUserState(verifiedUserId, state);
    const balances = calculateUserBalances(state);

    res.json({
      ok: true,
      success: true,
      claimed: true,
      reward,
      newBalance: balances.withdrawableBalance,
      balance: balances.withdrawableBalance,
      withdrawableBalance: balances.withdrawableBalance,
      lockedBalance: balances.lockedBalance,
      totalBalance: balances.totalBalance,
      totalEarned: state.totalEarned,
      tasks: state.tasks,
      claimedTasks: state.claimedTasks
    });
  } catch (err) {
    console.error('[Claim Route Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      claimed: false,
      error: 'SERVER_ERROR',
      message: 'Failed to claim task reward. Please try again.'
    });
  }
});

// =====================================================
// ADMIN API ROUTES (All protected by verifyAdminRequest)
// =====================================================

function sendAuthFail(res, auth) {
  return res.status(auth.status).json({
    ok: false,
    success: false,
    error: auth.error,
    message: auth.message
  });
}

// 1. Admin Session Check
app.get('/api/admin/session', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) {
    if (auth.error === 'FORBIDDEN_ADMIN') {
      return sendAuthFail(res, auth);
    }
    const configuredSecret = Boolean((process.env.ADMIN_SECRET || '').trim());
    const botTokenConfigured = Boolean((process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim());
    const rawAdminIdsEnv = String(process.env.ADMIN_TELEGRAM_IDS ?? process.env.ADMIN_TELEGRAM_ID ?? '').trim();
    const parsedAdminIds = getConfiguredAdminIds();
    const telegramAdminConfigured = parsedAdminIds.length > 0;
    return res.status(auth.status).json({
      ok: false,
      success: false,
      authorized: false,
      error: auth.error,
      message: auth.message,
      telegramCheckReason: auth.telegramCheckReason || null,
      telegramInitProvided: Boolean(req.headers['x-telegram-init-data']),
      secretAuthAvailable: configuredSecret,
      telegramAuthAvailable: Boolean(botTokenConfigured && telegramAdminConfigured),
      adminIdsConfigured: telegramAdminConfigured,
      diagnostics: {
        hasAdminSecret: configuredSecret,
        hasTelegramBotToken: botTokenConfigured,
        hasNotificationChatId: Boolean(resolveNotificationChatId()),
        hasAdminTelegramIds: Boolean(rawAdminIdsEnv),
        adminIdsCount: parsedAdminIds.length,
        telegramAuthAvailable: Boolean(botTokenConfigured && telegramAdminConfigured),
        serverVersion: '2026-12-08-admin-v2'
      }
    });
  }
  res.json({
    ok: true,
    success: true,
    authorized: true,
    adminId: auth.adminId,
    username: auth.username || null,
    authMethod: auth.authMethod,
    diagnostics: {
      hasAdminSecret: Boolean((process.env.ADMIN_SECRET || '').trim()),
      hasTelegramBotToken: Boolean((process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim()),
      hasNotificationChatId: Boolean(resolveNotificationChatId()),
      hasAdminTelegramIds: Boolean(String(process.env.ADMIN_TELEGRAM_IDS ?? process.env.ADMIN_TELEGRAM_ID ?? '').trim()),
      adminIdsCount: getConfiguredAdminIds().length,
      telegramAuthAvailable: true,
      serverVersion: '2026-12-08-admin-v2'
    }
  });
});

// 2. Admin Dashboard Live Overview
app.get('/api/admin/dashboard', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    processAllMatureDeposits();
    const users = listAllUsersFromDisk();
    const deposits = getGlobalDeposits();
    const withdrawals = getGlobalWithdrawals();
    const auditLogs = getAuditLogs();

    const activeUsers = users.filter(u => u.status !== 'suspended').length;
    const suspendedUsers = users.filter(u => u.status === 'suspended').length;

    const pendingDeposits = deposits.filter(d => d.status === 'Pending Review');
    const approvedDeposits = deposits.filter(d => d.status === 'Locked (120h)' || d.status === 'Completed');
    const pendingWithdrawals = withdrawals.filter(w => w.status === 'Pending' || w.status === 'Approved');
    const completedWithdrawals = withdrawals.filter(w => w.status === 'Paid');

    const totalMainBalance = roundUsd(users.reduce((s, u) => s + (Number(u.balance) || 0), 0));
    const totalLockedBalance = roundUsd(users.reduce((s, u) => s + (Number(u.lockedBalance) || 0), 0));
    const totalReservedBalance = roundUsd(users.reduce((s, u) => s + (Number(u.reservedBalance) || 0), 0));
    const totalMiningEarnings = roundUsd(users.reduce((s, u) => s + (Number(u.miningEarnings) || 0), 0));
    const totalReferralEarnings = roundUsd(users.reduce((s, u) => s + (Number(u.referralEarnings) || 0), 0));

    res.json({
      ok: true,
      success: true,
      stats: {
        totalUsers: users.length,
        activeUsers,
        suspendedUsers,
        pendingDepositsCount: pendingDeposits.length,
        pendingDepositsAmount: roundUsd(pendingDeposits.reduce((s, d) => s + (Number(d.amount) || 0), 0)),
        approvedDepositsCount: approvedDeposits.length,
        approvedDepositsAmount: roundUsd(approvedDeposits.reduce((s, d) => s + (Number(d.verifiedAmount ?? d.amount) || 0), 0)),
        pendingWithdrawalsCount: pendingWithdrawals.length,
        pendingWithdrawalsAmount: roundUsd(pendingWithdrawals.reduce((s, w) => s + (Number(w.amount) || 0), 0)),
        completedWithdrawalsCount: completedWithdrawals.length,
        completedWithdrawalsAmount: roundUsd(completedWithdrawals.reduce((s, w) => s + (Number(w.amount) || 0), 0)),
        totalMainBalance,
        totalLockedBalance,
        totalCombinedBalance: roundUsd(totalMainBalance + totalLockedBalance),
        totalReservedBalance,
        totalMiningEarnings,
        totalReferralEarnings
      },
      recent: {
        registrations: users.slice(0, 6).map(u => {
          const b = calculateUserBalances(u);
          return {
            userId: u.userId,
            username: u.username,
            firstName: u.firstName,
            status: u.status,
            balance: b.withdrawableBalance,
            withdrawableBalance: b.withdrawableBalance,
            lockedBalance: b.lockedBalance,
            totalBalance: b.totalBalance,
            createdAt: u.createdAt
          };
        }),
        deposits: deposits.slice(0, 6),
        withdrawals: withdrawals.slice(0, 6),
        adminActions: auditLogs.slice(0, 8)
      },
      serverTime: Date.now()
    });
  } catch (err) {
    console.error('[Admin Dashboard Error]:', err);
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load admin dashboard.' });
  }
});

// 3. User Management Routes
app.get('/api/admin/users', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    processAllMatureDeposits();
    const search = String(req.query.search || '').trim().toLowerCase();
    const statusFilter = String(req.query.status || '').trim().toLowerCase();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit, 10) || 20));

    let users = listAllUsersFromDisk();
    if (statusFilter === 'active' || statusFilter === 'suspended') {
      users = users.filter(u => u.status === statusFilter);
    }
    if (search) {
      users = users.filter(u =>
        u.userId.toLowerCase().includes(search) ||
        (u.username && u.username.toLowerCase().includes(search)) ||
        (u.firstName && u.firstName.toLowerCase().includes(search))
      );
    }

    const total = users.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const offset = (safePage - 1) * limit;
    const cfg = getAppConfig();
    const allUsersForGraph = listAllUsersFromDisk();
    const refGraph = buildReferralGraph(allUsersForGraph);
    const paged = users.slice(offset, offset + limit).map(u => {
      const b = calculateUserBalances(u);
      const dmSnap = calculateDepositMiningSnapshot(u, cfg);
      const t = buildReferralTreeForUser(u.userId, refGraph, MAX_REFERRAL_LEVELS);
      return {
        userId: u.userId,
        username: u.username,
        firstName: u.firstName,
        status: u.status,
        miningDisabled: u.miningDisabled,
        balance: b.withdrawableBalance,
        withdrawableBalance: b.withdrawableBalance,
        lockedBalance: b.lockedBalance,
        totalBalance: b.totalBalance,
        reservedBalance: u.reservedBalance,
        totalEarned: u.totalEarned,
        miningEarnings: u.miningEarnings,
        miningPower: dmSnap.miningSummary.miningPower || u.miningPower || 0,
        depositMining: dmSnap.depositMining,
        referralEarnings: u.referralEarnings,
        totalReferrals: t.totalVerifiedReferrals,
        totalVerifiedReferrals: t.totalVerifiedReferrals,
        lifetimeTotalReferrals: t.lifetimeTotalReferrals,
        verifiedDirectReferralCount: t.verifiedDirectReferralCount ?? t.verifiedDirectReferrals ?? 0,
        pendingDirectReferralCount: t.pendingDirectReferralCount ?? t.totalPendingDirectReferrals ?? 0,
        levelCounts: t.levelCounts,
        referralCountsApproximate: false,
        wallet: u.wallet,
        depositCount: u.deposits.length,
        withdrawalCount: u.withdrawals.length,
        createdAt: u.createdAt
      };
    });

    res.json({
      ok: true,
      success: true,
      total,
      page: safePage,
      limit,
      totalPages,
      users: paged
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load users.' });
  }
});

app.get('/api/admin/users/:userId', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cleanId = cleanUserIdStr(req.params.userId);
    const disk = loadDiskStore();
    if (!disk[getCanonicalUserKey(cleanId)] && !disk[cleanId]) {
      return res.status(404).json({ ok: false, success: false, error: 'USER_NOT_FOUND', message: 'User not found.' });
    }
    const cfg = getAppConfig();
    const state = getUserState(cleanId);
    const now = Date.now();
    unlockMatureDepositsForUser(state, now);
    const miningSync = syncDepositMiningForUser(state, cfg, now, { accrueOnly: true });
    const refGraph = buildReferralGraph(listAllUsersFromDisk());
    const userTree = buildReferralTreeForUser(cleanId, refGraph, MAX_REFERRAL_LEVELS);
    res.json({
      ok: true,
      success: true,
      user: {
        ...state,
        totalReferrals: userTree.totalVerifiedReferrals,
        totalVerifiedReferrals: userTree.totalVerifiedReferrals,
        lifetimeTotalReferrals: userTree.lifetimeTotalReferrals,
        verifiedDirectReferralCount: userTree.verifiedDirectReferralCount ?? userTree.verifiedDirectReferrals ?? 0,
        pendingDirectReferralCount: userTree.pendingDirectReferralCount ?? userTree.totalPendingDirectReferrals ?? 0,
        levelCounts: userTree.levelCounts,
        depositMining: miningSync.depositMining,
        miningSummary: miningSync.miningSummary
      }
    });
  } catch (err) {
    res.status(400).json({ ok: false, success: false, error: 'INVALID_USER_ID', message: err.message });
  }
});

app.post('/api/admin/users/status', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { userId, status, miningDisabled, reason } = req.body || {};
    const cleanId = cleanUserIdStr(userId);
    if (!cleanId) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_USER_ID', message: 'userId is required.' });
    }
    const state = getUserState(cleanId);
    const previous = { status: state.status, miningDisabled: state.miningDisabled };

    if (status !== undefined) {
      if (status !== 'active' && status !== 'suspended') {
        return res.status(400).json({ ok: false, success: false, error: 'INVALID_STATUS', message: 'Status must be active or suspended.' });
      }
      state.status = status;
    }
    if (miningDisabled !== undefined) {
      state.miningDisabled = Boolean(miningDisabled);
    }

    saveUserState(cleanId, state);
    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: status !== undefined ? 'USER_STATUS_UPDATE' : 'USER_MINING_TOGGLE',
      target: `user:${cleanId}`,
      previousValue: previous,
      newValue: { status: state.status, miningDisabled: state.miningDisabled },
      reason: reason || (status === 'suspended' ? 'Suspended by admin' : 'Updated by admin')
    });

    res.json({ ok: true, success: true, user: state });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to update user status.' });
  }
});

app.post('/api/admin/users/balance', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { userId, balanceType, operation, amount: rawAmount, reason, idempotencyKey } = req.body || {};
    const cleanId = cleanUserIdStr(userId);
    if (!cleanId) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_USER_ID', message: 'userId is required.' });
    }
    if (balanceType !== 'main' && balanceType !== 'locked') {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_BALANCE_TYPE', message: 'balanceType must be main or locked.' });
    }
    if (operation !== 'credit' && operation !== 'debit') {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_OPERATION', message: 'operation must be credit or debit.' });
    }
    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 3) {
      return res.status(400).json({ ok: false, success: false, error: 'REASON_REQUIRED', message: 'A clear adjustment reason (min 3 characters) is required.' });
    }

    const parsedAmount = Number(rawAmount);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_AMOUNT', message: 'Amount must be a positive number.' });
    }
    const amount = roundUsd(parsedAmount);
    if (Math.abs(parsedAmount - amount) > 0.0001 || amount <= 0) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_AMOUNT_PRECISION', message: 'Amount can have at most 2 decimal places.' });
    }

    const cleanIdem = idempotencyKey ? String(idempotencyKey).trim().slice(0, 80) : '';
    const disk = loadDiskStore();
    if (cleanIdem && disk[`zenivora:admin:adj:${cleanIdem}`]) {
      const existing = disk[`zenivora:admin:adj:${cleanIdem}`];
      if (!existing.userId || cleanUserIdStr(existing.userId) === cleanId) {
        const currentState = getUserState(cleanId);
        return res.json({
          ok: true,
          success: true,
          duplicate: true,
          adjustment: existing,
          user: currentState
        });
      }
    }

    const state = getUserState(cleanId);
    if (cleanIdem && Array.isArray(state.balanceAdjustments)) {
      const existingOnUser = state.balanceAdjustments.find(a => a && a.idempotencyKey === cleanIdem);
      if (existingOnUser) {
        const freshDisk = loadDiskStore();
        freshDisk[`zenivora:admin:adj:${cleanIdem}`] = { ...existingOnUser, userId: cleanId };
        writeDiskStore(freshDisk);
        return res.json({
          ok: true,
          success: true,
          duplicate: true,
          adjustment: existingOnUser,
          user: state
        });
      }
    }
    const field = balanceType === 'locked' ? 'lockedBalance' : 'balance';
    const previousBalance = roundBalanceUsd(state[field] || 0);
    const delta = operation === 'credit' ? amount : -amount;
    const newBalance = roundBalanceUsd(previousBalance + delta);

    if (newBalance < 0) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'NEGATIVE_BALANCE_FORBIDDEN',
        message: `Cannot deduct $${amount.toFixed(2)}: user only has $${previousBalance.toFixed(2)} in ${balanceType === 'locked' ? 'Locked Balance' : 'Main Balance'}.`
      });
    }

    const nowAdj = Date.now();
    const cfgAdj = getAppConfig();
    syncDepositMiningForUser(state, cfgAdj, nowAdj, { accrueOnly: true, forceCommitAccrual: true, skipSave: true });

    state[field] = newBalance;

    const adjRecord = {
      id: `ADJ-${nowAdj}-${Math.random().toString(36).slice(2, 7).toUpperCase()}`,
      idempotencyKey: cleanIdem || null,
      balanceType,
      operation,
      amount,
      previousBalance,
      newBalance,
      reason: cleanReason,
      adminId: auth.adminId,
      ...(req.body?.excludeFromMining === true ? { excludeFromMining: true } : {}),
      ...(req.body?.source ? { source: String(req.body.source).trim().slice(0, 48) } : {}),
      createdAt: nowAdj
    };
    if (!Array.isArray(state.balanceAdjustments)) state.balanceAdjustments = [];
    state.balanceAdjustments.unshift(adjRecord);

    if (operation === 'debit') {
      reconcileDepositPrincipalsWithBalances(state, { scope: balanceType === 'locked' ? 'locked' : 'unlocked' });
    }
    const miningSyncAdj = syncDepositMiningForUser(state, cfgAdj, nowAdj, { accrueOnly: true, forceCommitAccrual: true, skipSave: true });
    const balancesAdj = calculateUserBalances(state);
    state.withdrawableBalance = balancesAdj.withdrawableBalance;
    state.lockedBalance = balancesAdj.lockedBalance;
    state.totalBalance = balancesAdj.totalBalance;

    saveUserState(cleanId, state);
    if (cleanIdem) {
      const freshDisk = loadDiskStore();
      freshDisk[`zenivora:admin:adj:${cleanIdem}`] = { ...adjRecord, userId: cleanId };
      writeDiskStore(freshDisk);
    }

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: balanceType === 'locked' ? 'ADMIN_LOCKED_BALANCE_ADJUST' : 'ADMIN_MAIN_BALANCE_ADJUST',
      target: `user:${cleanId}`,
      previousValue: { [field]: previousBalance },
      newValue: { [field]: newBalance, operation, amount, tier: miningSyncAdj.depositMining?.tierName || null },
      reason: cleanReason
    });

    res.json({
      ok: true,
      success: true,
      adjustment: adjRecord,
      user: {
        ...state,
        withdrawableBalance: balancesAdj.withdrawableBalance,
        lockedBalance: balancesAdj.lockedBalance,
        totalBalance: balancesAdj.totalBalance,
        miningReservedMain: state.miningReservedMain || 0,
        miningReservedLocked: state.miningReservedLocked || 0,
        depositMining: miningSyncAdj.depositMining,
        miningSummary: miningSyncAdj.miningSummary
      }
    });
  } catch (err) {
    console.error('[Admin Balance Adjust Error]:', err);
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to adjust balance.' });
  }
});

// 4. Admin Deposit Review Routes
app.get('/api/admin/deposits', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    processAllMatureDeposits();
    const cfg = getAppConfig();
    const statusFilter = req.query.status ? String(req.query.status).trim() : '';
    const search = req.query.search ? String(req.query.search).trim().toLowerCase() : '';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit, 10) || 50));

    const all = getGlobalDeposits();
    const statusCounts = {
      total: all.length,
      pendingReview: all.filter(d => d.status === 'Pending Review').length,
      locked: all.filter(d => d.status === 'Locked (120h)').length,
      completed: all.filter(d => d.status === 'Completed').length,
      rejected: all.filter(d => d.status === 'Rejected').length
    };

    let list = all;
    if (statusFilter) {
      if (!ALLOWED_DEPOSIT_STATUSES.includes(statusFilter)) {
        return res.status(400).json({
          ok: false,
          success: false,
          error: 'INVALID_STATUS',
          message: `Status must be one of: ${ALLOWED_DEPOSIT_STATUSES.join(', ')}.`
        });
      }
      list = list.filter(d => d.status === statusFilter);
    }
    if (search) {
      list = list.filter(d =>
        String(d.userId || '').toLowerCase().includes(search) ||
        String(d.txid || '').toLowerCase().includes(search) ||
        String(d.id || '').toLowerCase().includes(search) ||
        String(d.referenceId || '').toLowerCase().includes(search)
      );
    }

    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const paged = list.slice((safePage - 1) * limit, safePage * limit);

    res.json({
      ok: true,
      success: true,
      count: total,
      page: safePage,
      limit,
      totalPages,
      statusCounts,
      depositAddress: cfg.depositAddress,
      serverTime: Date.now(),
      deposits: paged
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to load admin deposits.'
    });
  }
});

app.post('/api/admin/deposits/approve', async (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  const { depositId, adminNote } = req.body || {};
  const cleanDepositId = String(depositId || '').trim();
  if (!cleanDepositId) {
    return res.status(400).json({
      ok: false,
      success: false,
      error: 'MISSING_DEPOSIT_ID',
      message: 'depositId is required.'
    });
  }

  if (adminDepositLocks.has(cleanDepositId)) {
    return res.status(429).json({
      ok: false,
      success: false,
      error: 'APPROVAL_IN_PROGRESS',
      message: 'This deposit is currently being processed.'
    });
  }

  adminDepositLocks.add(cleanDepositId);
  let lockedTxid = null;
  try {
    const allDeposits = getGlobalDeposits();
    const record = allDeposits.find(d => d.id === cleanDepositId || d.referenceId === cleanDepositId);
    if (!record) {
      return res.status(404).json({
        ok: false,
        success: false,
        error: 'DEPOSIT_NOT_FOUND',
        message: 'Deposit request not found.'
      });
    }

    if (record.status !== 'Pending Review' || record.credited) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'ALREADY_PROCESSED',
        message: `Deposit is already in status ${record.status}.`
      });
    }

    const txidLower = String(record.txid || '').trim().toLowerCase();
    if (txidLower) {
      if (depositTxLocks.has(txidLower)) {
        return res.status(429).json({
          ok: false,
          success: false,
          error: 'APPROVAL_IN_PROGRESS',
          message: 'This transaction is currently being processed.'
        });
      }
      depositTxLocks.add(txidLower);
      lockedTxid = txidLower;
    }

    const disk = loadDiskStore();
    if (txidLower && (disk[`zenivora:deposit:credited:${txidLower}`] || disk[`zenivora:deposit:credited:${record.txid}`])) {
      return res.status(409).json({
        ok: false,
        success: false,
        error: 'TXID_ALREADY_CREDITED',
        message: 'This TXID has already been credited.'
      });
    }

    const chainCheck = await verifyBscUsdtDepositOnChain(record.txid, record.amount, record.depositAddress || SHARED_DEPOSIT_ADDRESS);
    if (!chainCheck.ok) {
      return res.status(chainCheck.status || 400).json({
        ok: false,
        success: false,
        error: chainCheck.error,
        message: chainCheck.message
      });
    }

    // Re-check persistent deposit status & credit guard synchronously after async RPC completes
    const postRpcDisk = loadDiskStore();
    const postRpcDeposit = getGlobalDeposits().find(d => d.id === cleanDepositId || d.referenceId === cleanDepositId) || record;
    if (
      postRpcDeposit.status !== 'Pending Review' ||
      postRpcDeposit.credited ||
      (txidLower && (postRpcDisk[`zenivora:deposit:credited:${txidLower}`] || postRpcDisk[`zenivora:deposit:credited:${record.txid}`]))
    ) {
      return res.status(409).json({
        ok: false,
        success: false,
        error: 'TXID_ALREADY_CREDITED',
        message: 'This deposit or TXID has already been credited.'
      });
    }

    const state = getUserState(record.userId);
    const prevLocked = roundUsd(state.lockedBalance || 0);
    const now = Date.now();
    const unlockAt = now + DEPOSIT_LOCK_MS;
    const updatedRecord = {
      ...record,
      status: 'Locked (120h)',
      credited: true,
      unlocked: false,
      approvedAt: now,
      unlockAt,
      updatedAt: now,
      confirmations: chainCheck.confirmations,
      blockNumber: chainCheck.blockNumber,
      verifiedAmount: chainCheck.verifiedAmount,
      fromAddress: chainCheck.fromAddress,
      tokenContract: chainCheck.tokenContract || BSC_USDT_CONTRACT,
      tokenDecimals: chainCheck.tokenDecimals || 18,
      verificationMethod: 'admin_bsc_rpc',
      adminNote: adminNote !== undefined && adminNote !== null ? String(adminNote).trim() : (record.adminNote || null)
    };

    const cfg = getAppConfig();
    // Commit any prior tier accrual up to exact deposit approval timestamp before upgrading tier
    syncDepositMiningForUser(state, cfg, now, {
      accrueOnly: true,
      forceCommitAccrual: true,
      skipSave: true
    });

    state.lockedBalance = roundUsd(prevLocked + chainCheck.verifiedAmount);
    const idx = state.deposits.findIndex(d => d.id === cleanDepositId);
    if (idx >= 0) {
      state.deposits[idx] = updatedRecord;
    } else {
      state.deposits.unshift(updatedRecord);
    }

    const miningSync = syncDepositMiningForUser(state, cfg, now, {
      accrueOnly: true,
      forceCommitAccrual: true,
      activationTime: now,
      initialAccrualAnchor: now,
      skipSave: true
    });
    const finalDepositRecord = state.deposits.find(d => d.id === cleanDepositId) || updatedRecord;

    const freshDisk = loadDiskStore();
    const guardKey = txidLower ? `zenivora:deposit:credited:${txidLower}` : `zenivora:deposit:credited:${record.txid}`;
    freshDisk[guardKey] = {
      depositId: cleanDepositId,
      userId: record.userId,
      amount: chainCheck.verifiedAmount,
      creditedAt: now
    };
    writeDiskStore(freshDisk);

    const nyCfg = normalizeNewYearCampaignConfig(cfg.newYearCampaign);
    let campaignBonusGranted = null;
    let campaignBonusIneligibilityReason = null;
    const bonusEval = evaluateBonusForCreditedDeposit(state, finalDepositRecord, nyCfg, now, { userId: record.userId, miningTiers: cfg.miningTiers });
    if (bonusEval.eligible && bonusEval.bonus) {
      const existingBonuses = normalizeCampaignBonuses(state.campaignBonuses);
      if (!existingBonuses.some(b => b.id === bonusEval.bonus.id || b.campaignId === nyCfg.campaignId)) {
        existingBonuses.push(bonusEval.bonus);
        state.campaignBonuses = existingBonuses;
        if (!Array.isArray(state.rewardHistory)) state.rewardHistory = [];
        if (!state.rewardHistory.some(r => r && r.id === bonusEval.historyEntry.id)) {
          state.rewardHistory.push(bonusEval.historyEntry);
        }
        campaignBonusGranted = bonusEval.bonus;
      }
    } else {
      campaignBonusIneligibilityReason = bonusEval.reason || null;
    }

    saveUserState(record.userId, state);
    upsertGlobalDeposit(finalDepositRecord);
    if (campaignBonusGranted) {
      recordNewYearCampaignLedgerDisk({ kind: 'issued', bonus: campaignBonusGranted });
    } else if (nyCfg.enabled && isCampaignWindowActive(nyCfg, now) && campaignBonusIneligibilityReason) {
      recordNewYearCampaignLedgerDisk({ kind: 'ineligible', reason: campaignBonusIneligibilityReason });
    }
    if (roundUsd(chainCheck.verifiedAmount) >= MIN_DEPOSIT_AMOUNT) {
      distributeReferralCommissionsForUserEvent(
        record.userId,
        chainCheck.verifiedAmount,
        `DEP-${cleanDepositId}`,
        cfg,
        now,
        { sourceType: 'deposit', minDeposit: MIN_DEPOSIT_AMOUNT }
      );
    }

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'DEPOSIT_APPROVE',
      target: `deposit:${cleanDepositId} (user:${record.userId})`,
      previousValue: { status: record.status, lockedBalance: prevLocked },
      newValue: {
        status: finalDepositRecord.status,
        lockedBalance: state.lockedBalance,
        amount: chainCheck.verifiedAmount,
        tier: miningSync.depositMining?.tierName || null,
        campaignBonusId: campaignBonusGranted ? campaignBonusGranted.id : null,
        campaignBonusAmount: campaignBonusGranted ? campaignBonusGranted.amount : 0
      },
      reason: finalDepositRecord.adminNote || 'BSC on-chain verified and approved'
    });

    const notificationResult = await sendDepositSuccessNotification(finalDepositRecord, state);
    const balances = calculateUserBalances(state);
    const nyPayload = buildPublicNewYearCampaignPayload(state, nyCfg, now, cfg);

    res.json({
      ok: true,
      success: true,
      deposit: finalDepositRecord,
      userBalance: balances.withdrawableBalance,
      userWithdrawableBalance: balances.withdrawableBalance,
      userLockedBalance: balances.lockedBalance,
      userTotalBalance: balances.totalBalance,
      userMiningPower: state.miningPower || 0.00,
      userMiningEarnings: state.miningEarnings || 0.00,
      depositMining: miningSync.depositMining,
      miningSummary: miningSync.miningSummary,
      campaignBonusGranted,
      campaignBonusIneligibilityReason,
      newYearCampaign: nyPayload,
      notification: {
        sent: Boolean(notificationResult?.sent),
        duplicate: Boolean(notificationResult?.duplicate),
        reason: notificationResult?.sent ? null : (notificationResult?.reason || 'FAILED')
      }
    });
  } catch (err) {
    console.error('[Admin Deposit Approve Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to approve deposit.'
    });
  } finally {
    if (lockedTxid) depositTxLocks.delete(lockedTxid);
    adminDepositLocks.delete(cleanDepositId);
  }
});

app.post('/api/admin/deposits/reject', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { depositId, adminNote, reason } = req.body || {};
    const cleanDepositId = String(depositId || '').trim();
    if (!cleanDepositId) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'MISSING_DEPOSIT_ID',
        message: 'depositId is required.'
      });
    }

    const rejectionReason = String(reason !== undefined ? reason : (adminNote || '')).trim();
    if (rejectionReason.length < 3) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'REASON_REQUIRED',
        message: 'Rejection reason (minimum 3 characters) is required.'
      });
    }

    const allDeposits = getGlobalDeposits();
    const record = allDeposits.find(d => d.id === cleanDepositId || d.referenceId === cleanDepositId);
    if (!record) {
      return res.status(404).json({
        ok: false,
        success: false,
        error: 'DEPOSIT_NOT_FOUND',
        message: 'Deposit request not found.'
      });
    }

    if (record.status !== 'Pending Review' || record.credited) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'ALREADY_PROCESSED',
        message: `Deposit is already in status ${record.status}.`
      });
    }

    const state = getUserState(record.userId);
    const now = Date.now();
    const updatedRecord = {
      ...record,
      status: 'Rejected',
      updatedAt: now,
      adminNote: rejectionReason
    };

    const idx = state.deposits.findIndex(d => d.id === cleanDepositId);
    if (idx >= 0) {
      state.deposits[idx] = updatedRecord;
    } else {
      state.deposits.unshift(updatedRecord);
    }

    saveUserState(record.userId, state);
    upsertGlobalDeposit(updatedRecord);

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'DEPOSIT_REJECT',
      target: `deposit:${cleanDepositId} (user:${record.userId})`,
      previousValue: { status: record.status },
      newValue: { status: 'Rejected' },
      reason: rejectionReason
    });

    const balances = calculateUserBalances(state);
    res.json({
      ok: true,
      success: true,
      deposit: updatedRecord,
      userBalance: balances.withdrawableBalance,
      userWithdrawableBalance: balances.withdrawableBalance,
      userLockedBalance: balances.lockedBalance,
      userTotalBalance: balances.totalBalance
    });
  } catch (err) {
    console.error('[Admin Deposit Reject Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to reject deposit.'
    });
  }
});

// 5. Admin Withdrawal Review Routes
app.get('/api/admin/withdrawals', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const statusFilter = req.query.status ? String(req.query.status).trim() : '';
    const search = req.query.search ? String(req.query.search).trim().toLowerCase() : '';
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit, 10) || 50));

    const all = getGlobalWithdrawals();
    const statusCounts = {
      total: all.length,
      pending: all.filter(w => w.status === 'Pending').length,
      approved: all.filter(w => w.status === 'Approved').length,
      paid: all.filter(w => w.status === 'Paid').length,
      rejected: all.filter(w => w.status === 'Rejected').length
    };

    let list = all;
    if (statusFilter) {
      if (!ALLOWED_WITHDRAWAL_STATUSES.includes(statusFilter)) {
        return res.status(400).json({
          ok: false,
          success: false,
          error: 'INVALID_STATUS',
          message: `Status must be one of: ${ALLOWED_WITHDRAWAL_STATUSES.join(', ')}.`
        });
      }
      list = list.filter(w => w.status === statusFilter);
    }
    if (search) {
      list = list.filter(w =>
        String(w.userId || '').toLowerCase().includes(search) ||
        String(w.wallet || '').toLowerCase().includes(search) ||
        String(w.id || '').toLowerCase().includes(search) ||
        String(w.referenceId || '').toLowerCase().includes(search) ||
        String(w.txHash || '').toLowerCase().includes(search)
      );
    }

    const total = list.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const paged = list.slice((safePage - 1) * limit, safePage * limit);

    res.json({
      ok: true,
      success: true,
      count: total,
      page: safePage,
      limit,
      totalPages,
      statusCounts,
      withdrawals: paged
    });
  } catch (err) {
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to load admin withdrawal list.'
    });
  }
});

app.post('/api/admin/withdrawals/status', async (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { withdrawalId, status: nextStatus, txHash, adminNote, reason } = req.body || {};
    const cleanWithdrawalId = String(withdrawalId || '').trim();
    if (!cleanWithdrawalId) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'MISSING_WITHDRAWAL_ID',
        message: 'withdrawalId is required.'
      });
    }

    if (!ALLOWED_WITHDRAWAL_STATUSES.includes(nextStatus)) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_STATUS',
        message: `Status must be one of: ${ALLOWED_WITHDRAWAL_STATUSES.join(', ')}.`
      });
    }

    const noteStr = String(reason !== undefined ? reason : (adminNote || '')).trim();
    if (nextStatus === 'Rejected' && noteStr.length < 3) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'REASON_REQUIRED',
        message: 'Rejection reason (minimum 3 characters) is required.'
      });
    }

    const cleanTxHash = txHash !== undefined && txHash !== null ? String(txHash).trim() : '';
    if (cleanTxHash && !/^0x[a-fA-F0-9]{64}$/.test(cleanTxHash)) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_TXHASH',
        message: 'Invalid transaction hash. Must start with 0x and be 66 hex characters.'
      });
    }

    if (adminWithdrawalLocks.has(cleanWithdrawalId)) {
      return res.status(429).json({
        ok: false,
        success: false,
        error: 'WITHDRAWAL_UPDATE_IN_PROGRESS',
        message: 'This withdrawal is currently being processed.'
      });
    }

    adminWithdrawalLocks.add(cleanWithdrawalId);
    try {
      const allWithdrawals = getGlobalWithdrawals();
      const record = allWithdrawals.find(w => w.id === cleanWithdrawalId || w.referenceId === cleanWithdrawalId);
      if (!record) {
        return res.status(404).json({
          ok: false,
          success: false,
          error: 'WITHDRAWAL_NOT_FOUND',
          message: 'Withdrawal request not found.'
        });
      }

      const allowedNext = WITHDRAWAL_TRANSITIONS[record.status] || [];
      if (!allowedNext.includes(nextStatus)) {
        return res.status(400).json({
          ok: false,
          success: false,
          error: 'INVALID_STATUS_TRANSITION',
          message: `Cannot change withdrawal status from ${record.status} to ${nextStatus}.`
        });
      }

      const state = getUserState(record.userId);
      const cfgWdPolicy = getAppConfig();
      // Policy enforcement: Admin approval/payout MUST NOT bypass New Year 2027 $15 campaign deposit requirement.
      // Leave existing Pending/Processing withdrawals untouched so Admin can review or explicitly Reject/Refund.
      if ((nextStatus === 'Approved' || nextStatus === 'Paid') && !hasQualifyingCampaignDeposit(state, cfgWdPolicy.newYearCampaign, { minAmount: NY_WITHDRAWAL_MIN_DEPOSIT_USDT })) {
        return res.status(403).json({
          ok: false,
          success: false,
          error: 'CAMPAIGN_DEPOSIT_REQUIRED',
          message: NY_WITHDRAWAL_LOCK_MESSAGE,
          requiredDepositAmount: NY_WITHDRAWAL_MIN_DEPOSIT_USDT
        });
      }
      const prevBal = state.balance;
      const prevRes = state.reservedBalance;
      const now = Date.now();
      const updatedRecord = {
        ...record,
        status: nextStatus,
        txHash: cleanTxHash || (record.txHash || null),
        adminNote: noteStr || (record.adminNote || null),
        updatedAt: now,
        paidAt: nextStatus === 'Paid' ? now : (record.paidAt || null)
      };

      const cfgWd = getAppConfig();
      let miningSyncWd = null;
      if (nextStatus === 'Rejected') {
        if (!updatedRecord.refunded) {
          syncDepositMiningForUser(state, cfgWd, now, { accrueOnly: true, forceCommitAccrual: true, skipSave: true });
          state.balance = roundBalanceUsd(state.balance + updatedRecord.amount);
          state.reservedBalance = roundUsd(Math.max(0, (state.reservedBalance || 0) - updatedRecord.amount));
          updatedRecord.refunded = true;
          restoreWithdrawalPrincipalReductions(state, updatedRecord);
          miningSyncWd = syncDepositMiningForUser(state, cfgWd, now, { accrueOnly: true, forceCommitAccrual: true, skipSave: true });
        }
      } else if (nextStatus === 'Paid') {
        state.reservedBalance = roundUsd(Math.max(0, (state.reservedBalance || 0) - updatedRecord.amount));
      }

      const userIdx = state.withdrawals.findIndex(w =>
        w.id === record.id ||
        w.id === cleanWithdrawalId ||
        (record.referenceId && w.referenceId === record.referenceId)
      );
      if (userIdx >= 0) {
        state.withdrawals[userIdx] = updatedRecord;
      } else {
        state.withdrawals.unshift(updatedRecord);
      }

      saveUserState(record.userId, state);
      upsertGlobalWithdrawal(updatedRecord);

      appendAuditLog({
        adminId: auth.adminId,
        authMethod: auth.authMethod,
        action: `WITHDRAWAL_${nextStatus.toUpperCase()}`,
        target: `withdrawal:${cleanWithdrawalId} (user:${record.userId})`,
        previousValue: { status: record.status, balance: prevBal, reservedBalance: prevRes },
        newValue: { status: nextStatus, balance: state.balance, reservedBalance: state.reservedBalance, txHash: updatedRecord.txHash },
        reason: noteStr || `Withdrawal marked ${nextStatus}`
      });

      let notificationResult = null;
      if (nextStatus === 'Paid') {
        notificationResult = await sendWithdrawalSuccessPhotoNotification(updatedRecord, state);
      }

      const balances = calculateUserBalances(state);
      const dmSnapshot = miningSyncWd || calculateDepositMiningSnapshot(state, cfgWd, now);
      res.json({
        ok: true,
        success: true,
        withdrawal: updatedRecord,
        userBalance: balances.withdrawableBalance,
        userWithdrawableBalance: balances.withdrawableBalance,
        userLockedBalance: balances.lockedBalance,
        userTotalBalance: balances.totalBalance,
        userReservedBalance: state.reservedBalance,
        userMiningPower: state.miningPower || 0.00,
        depositMining: dmSnapshot.depositMining,
        miningSummary: dmSnapshot.miningSummary,
        notification: notificationResult
          ? {
              sent: Boolean(notificationResult.sent),
              duplicate: Boolean(notificationResult.duplicate),
              reason: notificationResult.sent ? null : (notificationResult.reason || 'FAILED')
            }
          : null
      });
    } finally {
      adminWithdrawalLocks.delete(cleanWithdrawalId);
    }
  } catch (err) {
    console.error('[Admin Withdrawal Status Error]:', err);
    res.status(500).json({
      ok: false,
      success: false,
      error: 'STORAGE_ERROR',
      message: 'Failed to update withdrawal status.'
    });
  }
});

app.post('/api/admin/withdrawals/txhash', async (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { withdrawalId, txHash } = req.body || {};
    const cleanId = String(withdrawalId || '').trim();
    if (!cleanId) {
      return res.status(400).json({ ok: false, success: false, error: 'MISSING_WITHDRAWAL_ID', message: 'withdrawalId is required.' });
    }
    const cleanTxHash = String(txHash || '').trim();
    if (cleanTxHash && !/^0x[a-fA-F0-9]{64}$/.test(cleanTxHash)) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_TXHASH',
        message: 'Invalid transaction hash. Must start with 0x and be 66 hex characters.'
      });
    }

    if (adminWithdrawalLocks.has(cleanId)) {
      return res.status(429).json({
        ok: false,
        success: false,
        error: 'WITHDRAWAL_UPDATE_IN_PROGRESS',
        message: 'This withdrawal is currently being processed.'
      });
    }

    adminWithdrawalLocks.add(cleanId);
    try {
      const allWithdrawals = getGlobalWithdrawals();
      const record = allWithdrawals.find(w => w.id === cleanId || w.referenceId === cleanId);
      if (!record) {
        return res.status(404).json({ ok: false, success: false, error: 'WITHDRAWAL_NOT_FOUND', message: 'Withdrawal not found.' });
      }

      const prevHash = record.txHash || null;
      const updatedRecord = {
        ...record,
        txHash: cleanTxHash || null,
        updatedAt: Date.now()
      };

      const state = getUserState(record.userId);
      const userIdx = state.withdrawals.findIndex(w => w.id === cleanId);
      if (userIdx >= 0) state.withdrawals[userIdx] = updatedRecord;
      saveUserState(record.userId, state);
      upsertGlobalWithdrawal(updatedRecord);

      appendAuditLog({
        adminId: auth.adminId,
        authMethod: auth.authMethod,
        action: 'WITHDRAWAL_TXHASH_UPDATE',
        target: `withdrawal:${cleanId}`,
        previousValue: { txHash: prevHash },
        newValue: { txHash: updatedRecord.txHash },
        reason: 'Updated payout transaction hash'
      });

      let notificationResult = null;
      if (updatedRecord.status === 'Paid' && updatedRecord.txHash) {
        notificationResult = await sendWithdrawalSuccessPhotoNotification(updatedRecord, state);
      }

      res.json({
        ok: true,
        success: true,
        withdrawal: updatedRecord,
        notification: notificationResult
          ? {
              sent: Boolean(notificationResult.sent),
              duplicate: Boolean(notificationResult.duplicate),
              reason: notificationResult.sent ? null : (notificationResult.reason || 'FAILED')
            }
          : null
      });
    } finally {
      adminWithdrawalLocks.delete(cleanId);
    }
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to update txHash.' });
  }
});

// 6. Admin Mining & Farm Settings
app.post('/api/admin/mining-settings', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { miningEnabled, freeMiningReward, miningTiers } = req.body || {};
    const cfg = getAppConfig();
    const previous = {
      miningEnabled: cfg.miningEnabled,
      freeMiningReward: cfg.freeMiningReward,
      miningTiers: cfg.miningTiers
    };

    const nextMiningEnabled = miningEnabled !== undefined ? Boolean(miningEnabled) : cfg.miningEnabled;
    const nextFreeReward = freeMiningReward !== undefined ? Number(freeMiningReward) : cfg.freeMiningReward;
    if (!Number.isFinite(nextFreeReward) || nextFreeReward < 0 || nextFreeReward > 100) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_REWARD', message: 'Daily free mining amount must be between $0.00 and $100.00.' });
    }

    if (!Array.isArray(miningTiers) || miningTiers.length === 0) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_TIERS', message: 'At least one mining tier is required.' });
    }

    const sanitizedTiers = [];
    for (let i = 0; i < miningTiers.length; i++) {
      const t = miningTiers[i] || {};
      const name = String(t.name || '').trim();
      const minAmount = Number(t.minAmount);
      const maxAmount = t.maxAmount === null || t.maxAmount === undefined || t.maxAmount === '' ? null : Number(t.maxAmount);
      const dailyRate = Number(t.dailyRate);

      if (!name) {
        return res.status(400).json({ ok: false, success: false, error: 'INVALID_TIER_NAME', message: `Tier #${i + 1} must have a name.` });
      }
      if (!Number.isFinite(minAmount) || minAmount <= 0) {
        return res.status(400).json({ ok: false, success: false, error: 'INVALID_TIER_MIN', message: `Tier "${name}" minimum amount must be greater than 0.` });
      }
      if (maxAmount !== null && (!Number.isFinite(maxAmount) || maxAmount <= minAmount)) {
        return res.status(400).json({ ok: false, success: false, error: 'INVALID_TIER_MAX', message: `Tier "${name}" max amount must exceed min amount.` });
      }
      if (!Number.isFinite(dailyRate) || dailyRate <= 0 || dailyRate > 100) {
        return res.status(400).json({ ok: false, success: false, error: 'INVALID_TIER_RATE', message: `Tier "${name}" daily rate must be between 0.01% and 100%.` });
      }

      sanitizedTiers.push({
        id: String(t.id || name.toLowerCase().replace(/[^a-z0-9]+/g, '_')).trim(),
        name,
        minAmount: roundUsd(minAmount),
        maxAmount: maxAmount !== null ? roundUsd(maxAmount) : null,
        dailyRate: Math.round(dailyRate * 100) / 100,
        enabled: t.enabled !== false
      });
    }

    // Check overlapping ranges among enabled tiers
    const enabledSorted = sanitizedTiers.filter(t => t.enabled).sort((a, b) => a.minAmount - b.minAmount);
    for (let i = 0; i < enabledSorted.length - 1; i++) {
      const cur = enabledSorted[i];
      const next = enabledSorted[i + 1];
      if (cur.maxAmount === null || cur.maxAmount >= next.minAmount) {
        return res.status(400).json({
          ok: false,
          success: false,
          error: 'OVERLAPPING_TIERS',
          message: `Enabled tier "${cur.name}" overlaps with "${next.name}". Set non-overlapping min/max ranges.`
        });
      }
    }

    const updated = saveAppConfig({
      ...cfg,
      miningEnabled: nextMiningEnabled,
      freeMiningReward: roundUsd(nextFreeReward),
      miningTiers: sanitizedTiers.sort((a, b) => a.minAmount - b.minAmount)
    });

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'MINING_SETTINGS_UPDATE',
      target: 'config:mining',
      previousValue: previous,
      newValue: {
        miningEnabled: updated.miningEnabled,
        freeMiningReward: updated.freeMiningReward,
        miningTiers: updated.miningTiers
      },
      reason: 'Updated mining & farm configuration'
    });

    res.json({ ok: true, success: true, config: updated });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to save mining settings.' });
  }
});

// 7. Admin Task Management Routes
app.get('/api/admin/tasks', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const tasks = getTasksConfig();
    res.json({ ok: true, success: true, tasks });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load tasks.' });
  }
});

app.post('/api/admin/tasks/save', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { id, title, description, reward, url, verificationType, chatTarget, enabled } = req.body || {};
    const cleanTitle = String(title || '').trim();
    const cleanDesc = String(description || '').trim();
    const cleanUrl = String(url || '').trim();
    const parsedReward = Number(reward);

    if (!cleanTitle) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_TITLE', message: 'Task title is required.' });
    }
    if (!cleanUrl || !/^https?:\/\/.+/i.test(cleanUrl)) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_URL', message: 'Valid http/https destination URL is required.' });
    }
    if (!Number.isFinite(parsedReward) || parsedReward < 0 || parsedReward > 100) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_REWARD', message: 'Task reward must be between 0 and 100 USDT.' });
    }

    const tasks = getTasksConfig();
    const cleanId = id ? String(id).trim() : `task_${Date.now().toString(36)}`;
    const idx = tasks.findIndex(t => t.id === cleanId);
    const vType = ['telegram_channel', 'telegram_group', 'link_visit', 'manual'].includes(verificationType)
      ? verificationType
      : 'telegram_channel';
    const resolvedChat = String(chatTarget || extractChatTargetFromUrl(cleanUrl) || '').trim();

    if ((vType === 'telegram_channel' || vType === 'telegram_group') && !resolvedChat) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: 'INVALID_CHAT_TARGET',
        message: 'A Telegram @channel/group handle or t.me link is required for Telegram verification.'
      });
    }

    const now = Date.now();
    const prevTask = idx >= 0 ? { ...tasks[idx] } : null;
    const savedTask = {
      id: cleanId,
      title: cleanTitle,
      description: cleanDesc,
      reward: roundUsd(parsedReward),
      url: cleanUrl,
      verificationType: vType,
      chatTarget: resolvedChat,
      enabled: enabled !== false,
      createdAt: prevTask ? prevTask.createdAt : now,
      updatedAt: now
    };

    if (idx >= 0) {
      tasks[idx] = savedTask;
    } else {
      tasks.push(savedTask);
    }

    const allSaved = saveTasksConfig(tasks);
    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: prevTask ? 'TASK_UPDATE' : 'TASK_CREATE',
      target: `task:${cleanId}`,
      previousValue: prevTask,
      newValue: savedTask,
      reason: prevTask ? `Updated task "${cleanTitle}"` : `Created task "${cleanTitle}"`
    });

    res.json({ ok: true, success: true, task: savedTask, tasks: allSaved });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to save task.' });
  }
});

app.post('/api/admin/tasks/delete', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cleanId = String(req.body?.id || '').trim();
    if (!cleanId) {
      return res.status(400).json({ ok: false, success: false, error: 'MISSING_TASK_ID', message: 'Task id is required.' });
    }
    const tasks = getTasksConfig();
    const existing = tasks.find(t => t.id === cleanId);
    if (!existing) {
      return res.status(404).json({ ok: false, success: false, error: 'TASK_NOT_FOUND', message: 'Task not found.' });
    }
    const remaining = tasks.filter(t => t.id !== cleanId);
    saveTasksConfig(remaining);

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'TASK_DELETE',
      target: `task:${cleanId}`,
      previousValue: existing,
      newValue: null,
      reason: `Deleted task "${existing.title}"`
    });

    res.json({ ok: true, success: true, tasks: remaining });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to delete task.' });
  }
});

// 8. Admin Referral Settings & Stats
app.get('/api/admin/referrals', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cfg = getAppConfig();
    const users = listAllUsersFromDisk();
    const graph = buildReferralGraph(users);
    const search = String(req.query.search || '').trim().toLowerCase();
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit, 10) || 50));

    const treeStatsByUser = new Map();
    const networkSlotLevels = {
      1: { level: 1, total: 0, verified: 0, pending: 0, strictlyPending: 0, needsVerify: 0, reverify: 0, onHold: 0, rejected: 0 },
      2: { level: 2, total: 0, verified: 0, pending: 0, strictlyPending: 0, needsVerify: 0, reverify: 0, onHold: 0, rejected: 0 },
      3: { level: 3, total: 0, verified: 0, pending: 0, strictlyPending: 0, needsVerify: 0, reverify: 0, onHold: 0, rejected: 0 },
      4: { level: 4, total: 0, verified: 0, pending: 0, strictlyPending: 0, needsVerify: 0, reverify: 0, onHold: 0, rejected: 0 },
      5: { level: 5, total: 0, verified: 0, pending: 0, strictlyPending: 0, needsVerify: 0, reverify: 0, onHold: 0, rejected: 0 }
    };
    let totalSlotVerifiedCount = 0;
    let totalSlotHistoryCount = 0;
    let totalSlotPendingCount = 0;
    let totalSlotStrictlyPendingCount = 0;
    let totalSlotNeedsVerifyCount = 0;
    let totalSlotReverifyCount = 0;

    for (const u of users) {
      const uid = cleanReferralUserId(u.userId);
      const t = buildReferralTreeForUser(u.userId, graph);
      treeStatsByUser.set(uid, t);
      totalSlotVerifiedCount += t.totalVerifiedReferrals || 0;
      totalSlotHistoryCount += t.totalHistoryReferrals || 0;
      totalSlotPendingCount += t.totalPendingReferrals || 0;
      totalSlotStrictlyPendingCount += t.totalStrictlyPendingReferrals || 0;
      totalSlotNeedsVerifyCount += t.totalNeedsVerifyReferrals || 0;
      totalSlotReverifyCount += t.totalReverifyReferrals || 0;
      for (let lvl = 1; lvl <= 5; lvl++) {
        const lc = t.levelCounts?.[lvl];
        if (!lc) continue;
        networkSlotLevels[lvl].total += lc.total || 0;
        networkSlotLevels[lvl].verified += lc.verified || 0;
        networkSlotLevels[lvl].pending += lc.pending || 0;
        networkSlotLevels[lvl].strictlyPending += lc.strictlyPending || 0;
        networkSlotLevels[lvl].needsVerify += lc.needsVerify || 0;
        networkSlotLevels[lvl].reverify += lc.reverify || 0;
        networkSlotLevels[lvl].onHold += lc.onHold || 0;
        networkSlotLevels[lvl].rejected += lc.rejected || 0;
      }
    }

    // Count unique canonical parent->child referral relationships so L2-L5 descendants
    // are never double-counted in global admin headline totals (exact parity with Worker).
    const seenCanonicalChildren = new Set();
    let uniqueLifetimeCount = 0;
    let uniqueVerifiedCount = 0;
    let uniquePendingCount = 0;
    let uniqueStrictlyPendingCount = 0;
    let uniqueNeedsVerifyCount = 0;
    let uniqueReverifyCount = 0;
    let uniqueOnHoldCount = 0;
    let uniqueRejectedCount = 0;
    for (const bucket of graph.childrenByParent.values()) {
      for (const edge of bucket.values()) {
        if (!edge || !isValidNumericUserId(edge.childId)) continue;
        if (seenCanonicalChildren.has(edge.childId)) continue;
        seenCanonicalChildren.add(edge.childId);
        uniqueLifetimeCount += 1;
        if (edge.verified) {
          uniqueVerifiedCount += 1;
          continue;
        }
        uniquePendingCount += 1;
        const statusMeta = resolveReferralHistoryStatus(edge);
        const st = String(statusMeta?.status || '').toLowerCase();
        if (st === 'legacy_unconfirmed' || edge.legacyUnconfirmed) {
          uniqueNeedsVerifyCount += 1;
        } else if (st === 'reverification_required') {
          uniqueReverifyCount += 1;
        } else if (st === 'rejected_risk' || st === 'rejected') {
          uniqueRejectedCount += 1;
        } else if (st === 'flagged_high_risk' || st === 'on_hold' || st === 'suspicious') {
          uniqueOnHoldCount += 1;
        } else {
          uniqueStrictlyPendingCount += 1;
        }
      }
    }

    const totalReferralEarnings = roundUsd(users.reduce((s, u) => s + (Number(u.referralEarnings) || 0), 0));

    const allReferrers = users
      .filter(u => {
        const t = treeStatsByUser.get(cleanReferralUserId(u.userId));
        return (t && t.totalHistoryReferrals > 0) || (u.referralEarnings || 0) > 0 || (u.referralData?.referrals?.length || 0) > 0;
      })
      .sort((a, b) => {
        const ta = treeStatsByUser.get(cleanReferralUserId(a.userId))?.totalVerifiedReferrals || 0;
        const tb = treeStatsByUser.get(cleanReferralUserId(b.userId))?.totalVerifiedReferrals || 0;
        return (b.referralEarnings || 0) - (a.referralEarnings || 0) || tb - ta || String(a.userId).localeCompare(String(b.userId));
      });

    const filteredReferrers = search
      ? allReferrers.filter(u =>
          String(u.userId || '').toLowerCase().includes(search) ||
          String(u.username || '').toLowerCase().includes(search) ||
          String(u.firstName || '').toLowerCase().includes(search)
        )
      : allReferrers;

    const totalPages = Math.max(1, Math.ceil(filteredReferrers.length / limit));
    const safePage = Math.min(page, totalPages);
    const referrers = filteredReferrers
      .slice((safePage - 1) * limit, safePage * limit)
      .map(u => {
        const t = treeStatsByUser.get(cleanReferralUserId(u.userId));
        return {
          userId: u.userId,
          username: u.username,
          totalReferrals: t ? t.totalVerifiedReferrals : 0,
          totalVerifiedReferrals: t ? t.totalVerifiedReferrals : 0,
          verifiedDirectReferralCount: t ? (t.verifiedDirectReferralCount ?? t.verifiedDirectReferrals ?? 0) : 0,
          pendingDirectReferralCount: t ? (t.pendingDirectReferralCount ?? t.totalPendingDirectReferrals ?? 0) : 0,
          lifetimeTotalReferrals: t ? t.lifetimeTotalReferrals : 0,
          totalHistoryReferrals: t ? t.totalHistoryReferrals : 0,
          totalPendingReferrals: t ? t.totalPendingReferrals : 0,
          totalStrictlyPendingReferrals: t ? (t.totalStrictlyPendingReferrals || 0) : 0,
          totalNeedsVerifyReferrals: t ? (t.totalNeedsVerifyReferrals || 0) : 0,
          totalReverifyReferrals: t ? (t.totalReverifyReferrals || 0) : 0,
          levelCounts: t ? t.levelCounts : null,
          referralEarnings: roundUsd(u.referralEarnings || 0),
          referredBy: u.referralData?.referredBy || null,
          referrals: Array.isArray(u.referralData?.referrals) ? u.referralData.referrals.slice(0, 20) : []
        };
      });

    res.json({
      ok: true,
      success: true,
      referralRates: cfg.referralRates,
      stats: {
        countingGrain: 'unique_canonical_relationships',
        totalReferrers: allReferrers.length,
        filteredReferrers: filteredReferrers.length,
        totalReferrals: uniqueVerifiedCount,
        totalVerifiedReferrals: uniqueVerifiedCount,
        verifiedDirectReferralCount: uniqueVerifiedCount,
        pendingDirectReferralCount: uniquePendingCount,
        lifetimeTotalReferrals: uniqueLifetimeCount,
        totalHistoryReferrals: uniqueLifetimeCount,
        totalPendingReferrals: uniquePendingCount,
        totalStrictlyPendingReferrals: uniqueStrictlyPendingCount,
        totalNeedsVerifyReferrals: uniqueNeedsVerifyCount,
        totalReverifyReferrals: uniqueReverifyCount,
        totalOnHoldReferrals: uniqueOnHoldCount,
        totalRejectedReferrals: uniqueRejectedCount,
        totalReferralEarnings,
        levels: [1, 2, 3, 4, 5].map(l => ({
          ...networkSlotLevels[l],
          countingGrain: l === 1 ? 'unique_canonical_relationships' : 'tree_slots'
        })),
        networkSlotTotals: {
          countingGrain: 'tree_slots',
          totalVerifiedSlots: totalSlotVerifiedCount,
          lifetimeSlots: totalSlotHistoryCount,
          totalPendingSlots: totalSlotPendingCount,
          totalStrictlyPendingSlots: totalSlotStrictlyPendingCount,
          totalNeedsVerifySlots: totalSlotNeedsVerifyCount,
          totalReverifySlots: totalSlotReverifyCount,
          levels: [1, 2, 3, 4, 5].map(l => ({ ...networkSlotLevels[l] }))
        }
      },
      page: safePage,
      limit,
      totalPages,
      referrers
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load referral stats.' });
  }
});

app.post('/api/admin/referral-settings', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { level1, level2, level3, level4, level5 } = req.body || {};
    const rates = {
      level1: Number(level1),
      level2: Number(level2),
      level3: Number(level3),
      level4: Number(level4),
      level5: Number(level5)
    };
    for (const [k, v] of Object.entries(rates)) {
      if (!Number.isFinite(v) || v < 0 || v > 100) {
        return res.status(400).json({ ok: false, success: false, error: 'INVALID_RATE', message: `${k} rate must be between 0% and 100%.` });
      }
      rates[k] = Math.round(v * 100) / 100;
    }

    const cfg = getAppConfig();
    const prevRates = { ...cfg.referralRates };
    const updated = saveAppConfig({ ...cfg, referralRates: rates });

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'REFERRAL_SETTINGS_UPDATE',
      target: 'config:referrals',
      previousValue: prevRates,
      newValue: updated.referralRates,
      reason: 'Updated 5-level referral commission rates'
    });

    res.json({ ok: true, success: true, referralRates: updated.referralRates });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to update referral settings.' });
  }
});

app.get('/api/admin/anti-fraud', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const now = Date.now();
    const users = listAllUsersFromDisk();
    const secStore = loadSecurityState(now);
    const summary = buildAdminAntiFraudSummary(users, secStore, now);
    const ts = resolveTurnstileConfig();
    res.json({
      ok: true,
      success: true,
      turnstileEnabled: ts.enabled,
      turnstileConfiguredSecret: ts.configuredSecret,
      stats: summary.stats,
      flaggedReferrals: summary.flaggedReferrals,
      heldCommissions: summary.heldCommissions || [],
      serverTime: now
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load anti-fraud summary.' });
  }
});

app.post('/api/admin/anti-fraud/commission-decision', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { userId, recipientId, commissionId, decision, reason } = req.body || {};
    const cleanUid = cleanUserIdStr(userId || recipientId);
    if (!/^\d+$/.test(cleanUid) || !userExistsInDisk(cleanUid)) {
      return res.status(404).json({ ok: false, success: false, error: 'USER_NOT_FOUND', message: 'Recipient account not found.' });
    }

    const now = Date.now();
    const recipientState = getUserState(cleanUid);
    const outcome = resolveHeldCommission(recipientState, commissionId, decision, {
      now,
      adminId: auth.adminId,
      reason
    });
    if (!outcome.ok) {
      return res.status(outcome.statusCode || 400).json({
        ok: false,
        success: false,
        error: outcome.error,
        message: outcome.message
      });
    }

    if (!outcome.alreadyResolved) {
      saveUserState(cleanUid, recipientState);
      appendAuditLog({
        adminId: auth.adminId,
        authMethod: auth.authMethod,
        action: outcome.decision === 'released' ? 'ANTI_FRAUD_COMMISSION_RELEASE' : 'ANTI_FRAUD_COMMISSION_REJECT',
        target: `user:${cleanUid}`,
        newValue: { commissionId, decision: outcome.decision, amount: outcome.amount || 0 },
        reason: reason || outcome.message
      });
    }

    res.json({ ok: true, success: true, ...outcome });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to resolve held commission.' });
  }
});

app.post('/api/admin/referrals/reconcile', async (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  try {
    const body = req.body || {};
    const dryRun = body.dryRun !== false;
    const result = await reconcilePendingReferralsBatch({
      cursor: body.cursor,
      batchSize: body.batchSize,
      dryRun,
      includeFlagged: body.includeFlagged !== false,
      now: Date.now()
    });
    if (!dryRun && result.ok) {
      appendAuditLog({
        adminId: auth.adminId,
        authMethod: auth.authMethod,
        action: 'REFERRAL_BATCH_RECONCILE',
        target: 'referrals',
        newValue: { cursor: result.cursor, processed: result.processed, stats: result.stats },
        reason: body.reason || 'Batched pending referral reconciliation'
      });
    }
    res.status(result.ok ? 200 : 503).json(result);
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to reconcile pending referrals.' });
  }
});

app.get('/api/admin/referrals/audit', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  try {
    const cfg = getAppConfig();
    const users = listAllUsersFromDisk();
    const report = buildReferralVerificationAuditReport(users, cfg);
    return res.json({ ...report, success: true });
  } catch (err) {
    return res.status(500).json({ ok: false, success: false, error: 'AUDIT_ERROR', message: 'Failed to generate referral verification audit report.' });
  }
});

app.post('/api/admin/anti-fraud/decision', async (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { userId, decision, reason } = req.body || {};
    const cleanUid = cleanUserIdStr(userId);
    if (!/^\d+$/.test(cleanUid) || !userExistsInDisk(cleanUid)) {
      return res.status(404).json({ ok: false, success: false, error: 'USER_NOT_FOUND', message: 'Referred user account not found.' });
    }

    const now = Date.now();
    const referredState = getUserState(cleanUid);
    const referrerId = cleanUserIdStr(referredState?.referralData?.referredBy);
    const referrerState = (referrerId && userExistsInDisk(referrerId)) ? getUserState(referrerId) : null;
    const diskSnapshot = loadDiskStore();

    const rawDecision = String(decision || '').trim().toLowerCase();
    const isApproveDecision = rawDecision === 'approve' || rawDecision === 'approved';
    let outcome;

    if (isApproveDecision && referrerId) {
      const tasksConfig = getTasksConfig();
      const membershipApiCheck = await verifyBothMandatoryTelegramMemberships(tasksConfig, cleanUid);
      if (!membershipApiCheck.ok || membershipApiCheck.channel?.ok === false || membershipApiCheck.group?.ok === false) {
        const failed = !membershipApiCheck.ok
          ? membershipApiCheck
          : (membershipApiCheck.channel?.ok === false ? membershipApiCheck.channel : membershipApiCheck.group);
        const errCode = failed.error || failed.status || 'TELEGRAM_ERROR';
        const errStatus = (errCode === 'CONFIG_ERROR' || errCode === 'BOT_PERMISSION_ERROR' || errCode === 'MISSING_MANDATORY_DESTINATION')
          ? 503
          : (failed.statusCode || 502);
        return res.status(errStatus).json({
          ok: false,
          success: false,
          verified: false,
          error: errCode,
          message: failed.message || 'Unable to confirm both mandatory Telegram memberships before approving referral.'
        });
      }
      const atomicResult = awardReferralGiftAtomicallyDisk({
        referredId: cleanUid,
        referrerId,
        source: 'admin_approve',
        now,
        fallbackReferredState: referredState,
        mutate: ({ freshReferredState, freshReferrerState, suppressPackAward }) => {
          const snap = loadDiskStore();
          const resOutcome = adminResolveFlaggedReferral(freshReferrerState, freshReferredState, decision, {
            now,
            adminId: auth.adminId,
            reason,
            requireLiveMembership: true,
            membershipResult: {
              channel: membershipApiCheck.channel,
              group: membershipApiCheck.group
            },
            lookupUser: (id) => snap[getCanonicalUserKey(id)] || snap[id] || null
          });
          if (!resOutcome.ok) {
            return { outcome: resOutcome, shouldPersistReferred: false, shouldPersistReferrer: false, packsAwarded: 0 };
          }
          let packsAwarded = Number(resOutcome.packsAwarded) || 0;
          if (suppressPackAward && packsAwarded > 0 && freshReferrerState) {
            rollbackAwardedGiftPackOnReferrerDisk(freshReferrerState, cleanUid, packsAwarded);
            packsAwarded = 0;
            resOutcome.packsAwarded = 0;
            resOutcome.newlyVerified = false;
          }
          return {
            outcome: resOutcome,
            shouldPersistReferred: true,
            shouldPersistReferrer: Boolean(freshReferrerState && (resOutcome.newlyVerified || resOutcome.decision === 'approved')),
            packsAwarded: (resOutcome.newlyVerified && packsAwarded > 0) ? packsAwarded : 0
          };
        },
        afterPersist: ({ packsAwarded, outcome: resOutcome }) => {
          if (resOutcome.ok && resOutcome.decision === 'approved' && referrerId) {
            refreshReferrerTotalCountBestEffortDisk(referrerId);
          }
          if (packsAwarded > 0) {
            triggerMysteryPackNotificationDisk({
              userId: referrerId,
              source: 'referral',
              grantId: cleanUid,
              now
            });
          }
        }
      });

      if (!atomicResult.ok) {
        return res.status(atomicResult.statusCode || 503).json({
          ok: false,
          success: false,
          error: atomicResult.error,
          inProgress: Boolean(atomicResult.inProgress),
          message: atomicResult.message
        });
      }
      outcome = atomicResult.outcome;
      if (!outcome.ok) {
        return res.status(outcome.statusCode || 400).json({
          ok: false,
          success: false,
          error: outcome.error,
          message: outcome.message
        });
      }
    } else {
      outcome = adminResolveFlaggedReferral(referrerState, referredState, decision, {
        now,
        adminId: auth.adminId,
        reason,
        lookupUser: (id) => diskSnapshot[getCanonicalUserKey(id)] || diskSnapshot[id] || null
      });

      if (!outcome.ok) {
        return res.status(outcome.statusCode || 400).json({
          ok: false,
          success: false,
          error: outcome.error,
          message: outcome.message
        });
      }

      saveUserState(cleanUid, referredState);
    }

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: outcome.decision === 'approved' ? 'ANTI_FRAUD_APPROVE' : 'ANTI_FRAUD_REJECT',
      target: `user:${cleanUid}`,
      newValue: { decision: outcome.decision, referrerId: outcome.referrerId, verified: outcome.verified, packsAwarded: outcome.packsAwarded },
      reason: reason || outcome.message
    });

    res.json({
      ok: true,
      success: true,
      ...outcome
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to process anti-fraud decision.' });
  }
});

// 9. Admin Gift & Promotion Management
app.get('/api/admin/gifts', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const gifts = getGiftsConfig();
    const cfg = getAppConfig();
    res.json({
      ok: true,
      success: true,
      gifts,
      giftPackConfig: normalizeGiftPackConfig(cfg.giftPackConfig)
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load gift codes.' });
  }
});

app.post('/api/admin/gifts/pack-settings', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const validation = validateGiftPackConfig(req.body || {});
    if (!validation.ok) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: validation.error,
        message: validation.message
      });
    }

    const cfg = getAppConfig();
    const prevPackConfig = normalizeGiftPackConfig(cfg.giftPackConfig);
    const updated = saveAppConfig({
      ...cfg,
      giftPackConfig: validation.config
    });

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'GIFT_PACK_SETTINGS_UPDATE',
      target: 'config:giftPacks',
      previousValue: prevPackConfig,
      newValue: updated.giftPackConfig,
      reason: 'Updated Mystery Pack daily limit and hidden reward probabilities'
    });

    res.json({
      ok: true,
      success: true,
      giftPackConfig: updated.giftPackConfig
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to save Gift Pack probability settings.' });
  }
});

// 9b. Admin Special Event Management
app.get('/api/admin/events', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cfg = getAppConfig();
    res.json({
      ok: true,
      success: true,
      events: normalizeSpecialEventsList(cfg.specialEvents),
      serverTime: Date.now()
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load special events.' });
  }
});

app.post('/api/admin/events/save', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const body = req.body || {};
    const cfg = getAppConfig();
    const events = normalizeSpecialEventsList(cfg.specialEvents);
    const cleanId = body.id ? String(body.id).trim() : '';
    const existing = cleanId ? events.find(e => e.id === cleanId) || null : null;
    const now = Date.now();
    const checked = validateSpecialEventPayload(body, existing, now);
    if (!checked.ok) {
      return res.status(400).json({
        ok: false,
        success: false,
        error: checked.error,
        message: checked.message
      });
    }

    const nextList = existing
      ? events.map(e => (e.id === existing.id ? checked.event : e))
      : [checked.event, ...events];
    const normalized = normalizeSpecialEventsList(nextList);
    saveAppConfig({ ...cfg, specialEvents: normalized });

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: existing ? 'SPECIAL_EVENT_UPDATE' : 'SPECIAL_EVENT_CREATE',
      target: `event:${checked.event.id}`,
      previousValue: existing ? { id: existing.id, title: existing.title, enabled: existing.enabled } : null,
      newValue: { id: checked.event.id, title: checked.event.title, enabled: checked.event.enabled, startDate: checked.event.startDate, endDate: checked.event.endDate },
      reason: existing ? `Updated special event "${checked.event.title}"` : `Created special event "${checked.event.title}"`
    });

    res.json({
      ok: true,
      success: true,
      event: checked.event,
      events: normalized
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to save special event.' });
  }
});

app.post('/api/admin/events/delete', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cleanId = String(req.body?.id || '').trim();
    if (!cleanId) {
      return res.status(400).json({ ok: false, success: false, error: 'MISSING_EVENT_ID', message: 'Event id is required.' });
    }
    const cfg = getAppConfig();
    const events = normalizeSpecialEventsList(cfg.specialEvents);
    const existing = events.find(e => e.id === cleanId);
    if (!existing) {
      return res.status(404).json({ ok: false, success: false, error: 'EVENT_NOT_FOUND', message: 'Special event not found.' });
    }
    const remaining = events.filter(e => e.id !== cleanId);
    saveAppConfig({ ...cfg, specialEvents: remaining });

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'SPECIAL_EVENT_DELETE',
      target: `event:${cleanId}`,
      previousValue: { id: existing.id, title: existing.title },
      newValue: null,
      reason: `Deleted special event "${existing.title}"`
    });

    res.json({ ok: true, success: true, events: remaining });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to delete special event.' });
  }
});

app.post('/api/admin/gifts/save', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { id, code: rawCode, reward, maxUses, expiresAt, enabled } = req.body || {};
    const code = String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    if (!code || code.length < 3 || code.length > 32) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_CODE', message: 'Gift code must be 3–32 alphanumeric characters.' });
    }
    const parsedReward = Number(reward);
    if (!Number.isFinite(parsedReward) || parsedReward <= 0 || parsedReward > 10000) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_REWARD', message: 'Gift reward must be greater than $0.00.' });
    }
    const parsedMax = parseInt(maxUses, 10);
    if (!Number.isFinite(parsedMax) || parsedMax < 1) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_MAX_USES', message: 'Max uses must be at least 1.' });
    }
    const parsedExpiry = expiresAt ? Number(expiresAt) : null;
    if (parsedExpiry !== null && !Number.isFinite(parsedExpiry)) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_EXPIRY', message: 'Invalid expiry timestamp.' });
    }

    const gifts = getGiftsConfig();
    const targetId = id ? String(id).trim() : code;
    const existingIdx = gifts.findIndex(g => g.id === targetId || g.code === code);
    const prev = existingIdx >= 0 ? { ...gifts[existingIdx] } : null;
    const now = Date.now();

    const savedGift = {
      id: prev ? prev.id : `GIFT-${now.toString(36).toUpperCase()}`,
      code,
      reward: roundUsd(parsedReward),
      maxUses: parsedMax,
      usedCount: prev ? prev.usedCount : 0,
      expiresAt: parsedExpiry,
      enabled: enabled !== false,
      redeemedBy: prev ? prev.redeemedBy : [],
      createdAt: prev ? prev.createdAt : now,
      updatedAt: now
    };

    if (existingIdx >= 0) {
      gifts[existingIdx] = savedGift;
    } else {
      gifts.unshift(savedGift);
    }

    const allSaved = saveGiftsConfig(gifts);
    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: prev ? 'GIFT_UPDATE' : 'GIFT_CREATE',
      target: `gift:${savedGift.code}`,
      previousValue: prev ? { code: prev.code, reward: prev.reward, maxUses: prev.maxUses, enabled: prev.enabled } : null,
      newValue: { code: savedGift.code, reward: savedGift.reward, maxUses: savedGift.maxUses, enabled: savedGift.enabled },
      reason: prev ? `Updated gift code ${savedGift.code}` : `Created gift code ${savedGift.code}`
    });

    res.json({ ok: true, success: true, gift: savedGift, gifts: allSaved });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to save gift code.' });
  }
});

app.post('/api/admin/gifts/delete', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cleanId = String(req.body?.id || '').trim();
    const gifts = getGiftsConfig();
    const existing = gifts.find(g => g.id === cleanId || g.code === cleanId);
    if (!existing) {
      return res.status(404).json({ ok: false, success: false, error: 'GIFT_NOT_FOUND', message: 'Gift code not found.' });
    }
    const remaining = gifts.filter(g => g.id !== existing.id);
    saveGiftsConfig(remaining);
    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'GIFT_DELETE',
      target: `gift:${existing.code}`,
      previousValue: { code: existing.code, reward: existing.reward, usedCount: existing.usedCount },
      newValue: null,
      reason: `Deleted gift code ${existing.code}`
    });
    res.json({ ok: true, success: true, gifts: remaining });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to delete gift code.' });
  }
});

app.get('/api/admin/notifications/check', async (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const verification = await verifyTelegramNotificationChannel();
    res.json({ ok: true, success: true, verification });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to verify notification channel.' });
  }
});

app.post('/api/admin/notifications/resolve-chat', async (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const result = await resolveTelegramChannelChatInfo(req.body?.channel || req.body?.username || '@zenivorapay');
    res.status(result.ok ? 200 : (result.status || 400)).json({
      ok: result.ok,
      success: result.ok,
      ...result
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to resolve channel chat ID.' });
  }
});

// 10. Admin App Settings & Announcements
app.get('/api/admin/settings', async (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cfg = getAppConfig();
    const rawChatId = resolveNotificationChatId();
    const verifyTelegram = req.query.verifyTelegram === '1';
    const telegramVerification = verifyTelegram ? await verifyTelegramNotificationChannel() : null;
    res.json({
      ok: true,
      success: true,
      config: cfg,
      integrations: {
        telegramBotConfigured: Boolean(resolveTelegramBotToken()),
        notificationChatConfigured: Boolean(rawChatId),
        notificationChatMasked: rawChatId ? `${rawChatId.slice(0, 3)}***${rawChatId.slice(-2)}` : '',
        adminIdsCount: getConfiguredAdminIds().length,
        bscMinConfirmations: Math.max(1, parseInt(process.env.BSC_MIN_CONFIRMATIONS, 10) || DEFAULT_BSC_MIN_CONFIRMATIONS),
        telegramVerification
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load settings.' });
  }
});

app.post('/api/admin/settings', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cfg = getAppConfig();
    const {
      maintenanceMode,
      maintenanceMessage,
      minDeposit,
      minWithdrawal,
      withdrawalFee,
      depositAddress,
      payoutChannelUrl,
      supportUrl,
      telegramNotifications
    } = req.body || {};

    const nextMinDep = minDeposit !== undefined ? Number(minDeposit) : cfg.minDeposit;
    const nextMinWd = minWithdrawal !== undefined ? Number(minWithdrawal) : cfg.minWithdrawal;
    const nextFeeWd = withdrawalFee !== undefined ? Number(withdrawalFee) : cfg.withdrawalFee;
    const nextAddress = depositAddress !== undefined ? String(depositAddress).trim() : cfg.depositAddress;

    if (!Number.isFinite(nextMinDep) || nextMinDep <= 0) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_MIN_DEPOSIT', message: 'Minimum deposit must exceed $0.00.' });
    }
    if (!Number.isFinite(nextMinWd) || nextMinWd <= 0) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_MIN_WITHDRAWAL', message: 'Minimum withdrawal must exceed $0.00.' });
    }
    if (!Number.isFinite(nextFeeWd) || nextFeeWd < 0) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_WITHDRAWAL_FEE', message: 'Withdrawal fee cannot be negative.' });
    }
    if (!/^0x[a-fA-F0-9]{40}$/.test(nextAddress)) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_DEPOSIT_ADDRESS', message: 'Deposit BEP20 address must be valid 42-char 0x address.' });
    }

    const prevSnapshot = {
      maintenanceMode: cfg.maintenanceMode,
      minDeposit: cfg.minDeposit,
      minWithdrawal: cfg.minWithdrawal,
      withdrawalFee: cfg.withdrawalFee,
      depositAddress: cfg.depositAddress,
      payoutChannelUrl: cfg.payoutChannelUrl,
      supportUrl: cfg.supportUrl
    };

    const updated = saveAppConfig({
      ...cfg,
      maintenanceMode: maintenanceMode !== undefined ? Boolean(maintenanceMode) : cfg.maintenanceMode,
      maintenanceMessage: maintenanceMessage !== undefined ? String(maintenanceMessage).trim() : cfg.maintenanceMessage,
      minDeposit: roundUsd(nextMinDep),
      minWithdrawal: roundUsd(nextMinWd),
      withdrawalFee: roundUsd(nextFeeWd),
      depositAddress: nextAddress,
      payoutChannelUrl: payoutChannelUrl !== undefined ? String(payoutChannelUrl).trim() : cfg.payoutChannelUrl,
      supportUrl: supportUrl !== undefined ? String(supportUrl).trim() : cfg.supportUrl,
      telegramNotifications: telegramNotifications && typeof telegramNotifications === 'object'
        ? {
            deposits: telegramNotifications.deposits !== false,
            withdrawals: telegramNotifications.withdrawals !== false,
            adminActions: telegramNotifications.adminActions !== false
          }
        : cfg.telegramNotifications
    });

    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'APP_SETTINGS_UPDATE',
      target: 'config:app',
      previousValue: prevSnapshot,
      newValue: {
        maintenanceMode: updated.maintenanceMode,
        minDeposit: updated.minDeposit,
        minWithdrawal: updated.minWithdrawal,
        withdrawalFee: updated.withdrawalFee,
        depositAddress: updated.depositAddress,
        payoutChannelUrl: updated.payoutChannelUrl,
        supportUrl: updated.supportUrl
      },
      reason: 'Updated global application settings'
    });

    res.json({ ok: true, success: true, config: updated });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to update settings.' });
  }
});

app.get('/api/admin/campaign/new-year-2027', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  try {
    const cfg = getAppConfig();
    const now = Date.now();
    const ny = normalizeNewYearCampaignConfig(cfg.newYearCampaign);
    const ledger = getNewYearCampaignLedgerDisk();
    const activeIssuances = ledger.issuances.filter(x => x && x.status !== 'Reversed');
    const reversedIssuances = ledger.issuances.filter(x => x && x.status === 'Reversed');
    const totalBonusIssuedMicro = activeIssuances.reduce((acc, x) => acc + toMicroUsd(x.bonusAmount || 0), 0n);
    const totalQualifyingDepositsMicro = activeIssuances.reduce((acc, x) => acc + toMicroUsd(x.sourceDepositAmount || 0), 0n);
    res.json({
      ok: true,
      success: true,
      serverTime: now,
      config: ny,
      status: {
        enabled: ny.enabled,
        active: isCampaignWindowActive(ny, now),
        expired: isCampaignExpired(ny, now),
        lockedAfterStart: hasCampaignStarted(ny, now),
        durationHours: 120,
        extended: true,
        extendedHours: 48,
        remainingMs: isCampaignWindowActive(ny, now) && ny.endsAt ? Math.max(0, ny.endsAt - now) : 0
      },
      stats: {
        rewardedUsersCount: activeIssuances.length,
        reversedCount: reversedIssuances.length,
        rejectedCount: ledger.rejectedCount || 0,
        rejectedReasons: ledger.rejectedReasons || {},
        totalBonusIssued: fromMicroUsd(totalBonusIssuedMicro),
        totalQualifyingDeposits: fromMicroUsd(totalQualifyingDepositsMicro)
      },
      issuances: ledger.issuances.slice(0, 100)
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load campaign status.' });
  }
});

app.post('/api/admin/campaign/new-year-2027', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  try {
    const cfg = getAppConfig();
    const now = Date.now();
    const prevNy = normalizeNewYearCampaignConfig(cfg.newYearCampaign);
    const check = validateAdminCampaignUpdate(prevNy, req.body || {}, now, auth.adminId || 'admin');
    if (!check.ok) {
      return res.status(check.statusCode || 400).json({ ok: false, success: false, error: check.error, message: check.message });
    }
    const updated = saveAppConfig({ ...cfg, newYearCampaign: check.config });
    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: check.action === 'emergency_disable' ? 'CAMPAIGN_NY2027_EMERGENCY_DISABLE' : 'CAMPAIGN_NY2027_UPDATE',
      target: `campaign:${check.config.campaignId}`,
      previousValue: prevNy,
      newValue: check.config,
      reason: req.body?.reason ? String(req.body.reason).trim().slice(0, 200) : `New Year 2027 campaign ${check.action}`
    });
    res.json({
      ok: true,
      success: true,
      action: check.action,
      serverTime: now,
      config: updated.newYearCampaign,
      status: {
        enabled: updated.newYearCampaign.enabled,
        active: isCampaignWindowActive(updated.newYearCampaign, now),
        expired: isCampaignExpired(updated.newYearCampaign, now),
        lockedAfterStart: hasCampaignStarted(updated.newYearCampaign, now),
        durationHours: 120,
        extended: true,
        extendedHours: 48,
        remainingMs: isCampaignWindowActive(updated.newYearCampaign, now) && updated.newYearCampaign.endsAt ? Math.max(0, updated.newYearCampaign.endsAt - now) : 0
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to update campaign.' });
  }
});

app.post('/api/admin/campaign/new-year-2027/activate', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  try {
    const cfg = getAppConfig();
    const now = Date.now();
    const check = resolveAtomicCampaignActivation(cfg.newYearCampaign, now, auth.adminId || 'admin', {
      campaignId: req.body?.campaignId
    });
    if (check.created) {
      saveAppConfig({ ...cfg, newYearCampaign: check.config });
      appendAuditLog({
        adminId: auth.adminId,
        authMethod: auth.authMethod,
        action: 'CAMPAIGN_NY2027_ATOMIC_ACTIVATE',
        target: `campaign:${check.config.campaignId}`,
        previousValue: null,
        newValue: check.config,
        reason: req.body?.reason ? String(req.body.reason).trim().slice(0, 200) : 'Atomic first-time 120h New Year 2027 campaign activation'
      });
    }
    res.json({
      ok: true,
      success: true,
      ...check,
      serverTime: now,
      status: {
        enabled: check.config.enabled,
        active: isCampaignWindowActive(check.config, now),
        expired: isCampaignExpired(check.config, now),
        lockedAfterStart: hasCampaignStarted(check.config, now),
        remainingMs: isCampaignWindowActive(check.config, now) && check.config.endsAt ? Math.max(0, check.config.endsAt - now) : 0
      }
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to activate campaign.' });
  }
});

app.post('/api/admin/mining/reconcile-balances', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  try {
    const dryRun = req.body?.dryRun !== false;
    const targetUserId = req.body?.userId ? cleanUserIdStr(req.body.userId) : '';
    const cursor = Math.max(0, parseInt(req.body?.cursor, 10) || 0);
    const limit = Math.min(100, Math.max(1, parseInt(req.body?.limit, 10) || 25));
    const cfg = getAppConfig();
    const now = Date.now();
    const allUsers = listAllUsersFromDisk();
    const userIds = targetUserId
      ? (/^\d+$/.test(targetUserId) ? [targetUserId] : [])
      : [...new Set(allUsers.map(u => cleanUserIdStr(u && u.userId)).filter(id => /^\d+$/.test(id)))];
    if (targetUserId && userIds.length === 0) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_USER_ID' });
    }
    const slice = targetUserId ? userIds : userIds.slice(cursor, cursor + limit);
    const nextCursor = (!targetUserId && (cursor + slice.length) < userIds.length) ? (cursor + slice.length) : null;
    let migratedCount = 0;
    let skippedCount = 0;
    const details = [];
    for (const uid of slice) {
      const state = getUserState(uid);
      const targetState = dryRun ? JSON.parse(JSON.stringify(state)) : state;
      const mig = migrateBalanceBasedMiningForUser(targetState, cfg, now);
      if (!dryRun && mig.changed) {
        const b = calculateUserBalances(targetState);
        targetState.withdrawableBalance = b.withdrawableBalance;
        targetState.lockedBalance = b.lockedBalance;
        targetState.totalBalance = b.totalBalance;
        saveUserState(uid, targetState);
      }
      if (mig.migrated || mig.changed) migratedCount += 1;
      else skippedCount += 1;
      if (details.length < 50 && (mig.changed || targetUserId)) {
        details.push({
          userId: uid,
          previousTierId: mig.previousTierId || null,
          nextTierId: mig.nextTierId || null,
          depositAllocatedPrincipal: mig.depositAllocatedPrincipal || 0,
          balanceAllocatedPrincipal: mig.balanceAllocatedPrincipal || 0,
          activePrincipal: mig.activePrincipal || 0
        });
      }
    }
    res.json({
      ok: true,
      success: true,
      dryRun,
      totalUsers: userIds.length,
      cursor,
      processed: slice.length,
      nextCursor,
      migratedCount,
      skippedCount,
      failedCount: 0,
      details
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to reconcile balance-based mining.' });
  }
});

app.all('/api/admin/withdrawals/policy-refund/dry-run', (req, res) => {
  if (req.method !== 'GET' && req.method !== 'POST') return res.status(405).json({ ok: false, error: 'METHOD_NOT_ALLOWED' });
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  try {
    const allUsers = listAllUsersFromDisk();
    const globalWds = getGlobalWithdrawals();
    const plan = buildPendingWithdrawalRefundPlan(allUsers, globalWds);
    res.json({ ok: true, success: true, dryRun: true, totalUsersScanned: allUsers.length, ...plan });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to run withdrawal refund dry run.' });
  }
});

app.post('/api/admin/withdrawals/policy-refund/execute', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  try {
    const dryRun = req.body?.dryRun !== false || req.body?.confirmExecute !== true;
    const targetUserId = req.body?.userId ? cleanUserIdStr(req.body.userId) : '';
    const allUsers = listAllUsersFromDisk();
    const globalWds = getGlobalWithdrawals();
    const targetUsers = targetUserId
      ? allUsers.filter(u => cleanUserIdStr(u && u.userId) === targetUserId)
      : allUsers;
    if (dryRun) {
      const plan = buildPendingWithdrawalRefundPlan(targetUsers, globalWds);
      return res.json({ ok: true, success: true, dryRun: true, confirmRequired: req.body?.confirmExecute !== true, totalUsersScanned: targetUsers.length, ...plan });
    }
    const now = Date.now();
    const targetIds = Array.isArray(req.body?.withdrawalIds) && req.body.withdrawalIds.length > 0
      ? new Set(req.body.withdrawalIds.map(x => String(x || '').trim()).filter(Boolean))
      : null;
    const cfgRef = getAppConfig();
    let refundedWithdrawals = 0;
    let skippedWithdrawals = 0;
    let totalRefundedAmount = 0;
    const userResults = [];
    for (const rawU of targetUsers) {
      const uid = cleanUserIdStr(rawU && rawU.userId);
      if (!/^\d+$/.test(uid)) continue;
      const state = getUserState(uid);
      if (!hasQualifyingPersonalLegacyDeposit(state, MIN_DEPOSIT_AMOUNT)) continue;
      let userRefunded = 0;
      let userSkipped = 0;
      let userRefundedAmt = 0;
      const updatedRecords = [];
      const wds = Array.isArray(state.withdrawals) ? [...state.withdrawals] : [];
      for (const wd of wds) {
        const wid = String(wd.id || wd.referenceId || '').trim();
        if (targetIds && !targetIds.has(wid)) continue;
        syncDepositMiningForUser(state, cfgRef, now, { accrueOnly: true, forceCommitAccrual: true, skipSave: true });
        const out = applyAtomicPolicyRefundToUserState(state, wd, now, { adminId: auth.adminId, reason: POLICY_REFUND_REASON });
        if (!out.ok) {
          userSkipped += 1;
          continue;
        }
        restoreWithdrawalPrincipalReductions(state, out.withdrawal);
        syncDepositMiningForUser(state, cfgRef, now, { accrueOnly: true, forceCommitAccrual: true, skipSave: true });
        updatedRecords.push(out.withdrawal);
        userRefunded += 1;
        userRefundedAmt = roundUsd(userRefundedAmt + out.amount);
      }
      if (userRefunded > 0) {
        saveUserState(uid, state);
        for (const rec of updatedRecords) upsertGlobalWithdrawal(rec);
        refundedWithdrawals += userRefunded;
        totalRefundedAmount = roundUsd(totalRefundedAmount + userRefundedAmt);
        userResults.push({ userId: uid, refundedCount: userRefunded, skippedCount: userSkipped, refundedAmount: userRefundedAmt });
      }
      skippedWithdrawals += userSkipped;
    }
    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'WITHDRAWAL_POLICY_BULK_REFUND',
      target: targetUserId ? `user:${targetUserId}` : 'all_eligible_users',
      newValue: { refundedWithdrawals, skippedWithdrawals, totalRefundedAmount },
      reason: POLICY_REFUND_REASON
    });
    res.json({ ok: true, success: true, dryRun: false, reason: POLICY_REFUND_REASON, refundedWithdrawals, skippedWithdrawals, totalRefundedAmount, userResults });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to execute policy refunds.' });
  }
});

app.get('/api/admin/withdrawals/policy-refund/migration/status', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  res.json({
    ok: true,
    success: true,
    envAuthorized: false,
    migration: {
      migrationId: POLICY_REFUND_MIGRATION_ID,
      status: 'worker_managed',
      note: 'Automatic one-time refund migration executes exclusively on the Cloudflare Worker Durable Object coordinator.'
    }
  });
});

app.post('/api/admin/deposits/reverse-bonus', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  try {
    const cleanUserId = cleanUserIdStr(req.body?.userId);
    const cleanDepositId = String(req.body?.depositId || '').trim();
    const txid = req.body?.txid ? String(req.body.txid).trim().toLowerCase() : '';
    const reason = String(req.body?.reason || 'Qualifying deposit reversed/refunded').trim();
    if (!cleanUserId || !/^\d+$/.test(cleanUserId) || (!cleanDepositId && !txid)) {
      return res.status(400).json({ ok: false, success: false, error: 'INVALID_INPUT', message: 'userId and depositId (or txid) are required.' });
    }
    const state = getUserState(cleanUserId);
    const now = Date.now();
    const rev = reverseCampaignBonusForDeposit(state, { depositId: cleanDepositId, txid }, now, reason);
    if (!rev.reversed) {
      return res.status(404).json({ ok: false, success: false, error: 'BONUS_NOT_FOUND', message: 'No active campaign bonus found for this deposit.' });
    }
    saveUserState(cleanUserId, state);
    recordNewYearCampaignLedgerDisk({ kind: 'reversed', bonus: rev.bonus });
    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: 'CAMPAIGN_NY2027_BONUS_REVERSE',
      target: `deposit:${cleanDepositId || txid} (user:${cleanUserId})`,
      previousValue: { status: 'Active/Locked' },
      newValue: { status: 'Reversed', bonusId: rev.bonus?.id || null, amount: rev.bonus?.amount || 0 },
      reason
    });
    const cfg = getAppConfig();
    res.json({
      ok: true,
      success: true,
      bonus: rev.bonus,
      newYearCampaign: buildPublicNewYearCampaignPayload(state, cfg.newYearCampaign, now, cfg)
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to reverse bonus.' });
  }
});

app.get('/api/admin/announcements', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const cfg = getAppConfig();
    res.json({ ok: true, success: true, announcement: cfg.announcement });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load announcement.' });
  }
});

// --- ADMIN-ONLY ONE-TIME NY 2027 TELEGRAM BROADCAST ROUTES (LOCAL EXPRESS PARITY) ---
function readLocalBroadcastState() {
  const store = readStore();
  return store[NY2027_BROADCAST_STATUS_KEY] || createInitialBroadcastState();
}

function writeLocalBroadcastState(nextState) {
  const store = readStore();
  store[NY2027_BROADCAST_STATUS_KEY] = nextState;
  writeStore(store);
}

app.get('/api/admin/broadcast/ny2027/status', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  const state = readLocalBroadcastState();
  const botTokenConfigured = Boolean((process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim());
  res.json({ ok: true, success: true, broadcast: sanitizeBroadcastState(state, { botTokenConfigured }) });
});

app.post('/api/admin/broadcast/ny2027/prepare', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  const prev = readLocalBroadcastState();
  const botTokenConfigured = Boolean((process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim());
  if (prev.status === 'completed') {
    return res.status(409).json({ ok: false, success: false, error: 'ALREADY_COMPLETED', message: 'One-time broadcast has already completed.', broadcast: sanitizeBroadcastState(prev, { botTokenConfigured }) });
  }
  if (prev.status === 'running') {
    return res.status(409).json({ ok: false, success: false, error: 'ALREADY_RUNNING', message: 'Broadcast is currently running.', broadcast: sanitizeBroadcastState(prev, { botTokenConfigured }) });
  }
  const allUsers = listAllUsersFromDisk();
  const { recipients, stats } = collectEligibleBroadcastRecipients(allUsers);
  const miniAppUrl = (process.env.WEBAPP_URL || process.env.APP_URL || 'https://zenithearn.github.io/zenith-dashboard/').trim();
  const [bannerUrl] = resolveBroadcastBannerUrls(miniAppUrl);
  const now = Date.now();
  const next = {
    ...prev,
    status: 'prepared',
    authorized: false,
    authorization: null,
    bannerUrl,
    recipients,
    totalRecipients: recipients.length,
    recipientStats: stats,
    prepareStatus: 'ready',
    prepareMethod: 'local_indexed_fast',
    prepareCursor: recipients.length,
    prepareTotal: recipients.length,
    prepareProgress: { scanned: recipients.length, total: recipients.length, percent: 100 },
    cursor: 0,
    preparedAt: now,
    updatedAt: now,
    lastError: null
  };
  writeLocalBroadcastState(next);
  res.json({ ok: true, success: true, broadcast: sanitizeBroadcastState(next, { botTokenConfigured }) });
});

app.post('/api/admin/broadcast/ny2027/prepare-step', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  const state = readLocalBroadcastState();
  const botTokenConfigured = Boolean((process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim());
  const stepSize = Math.min(NY2027_BROADCAST_PREPARE_STEP_SIZE, Math.max(1, parseInt(req.body?.stepSize, 10) || NY2027_BROADCAST_PREPARE_STEP_SIZE));
  res.json({ ok: true, success: true, done: true, stepSize, broadcast: sanitizeBroadcastState(state, { botTokenConfigured }) });
});

app.post('/api/admin/broadcast/ny2027/start', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  const state = readLocalBroadcastState();
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim();
  if (state.status === 'completed') {
    return res.status(409).json({ ok: false, success: false, error: 'ALREADY_COMPLETED', broadcast: sanitizeBroadcastState(state, { botTokenConfigured: Boolean(botToken) }) });
  }
  if (req.body?.confirmSend !== true || String(req.body?.campaignId || '') !== NY2027_BROADCAST_ID) {
    return res.status(400).json({ ok: false, success: false, error: 'CONFIRMATION_REQUIRED', message: `Explicit confirmation required for ${NY2027_BROADCAST_ID}.`, broadcast: sanitizeBroadcastState(state, { botTokenConfigured: Boolean(botToken) }) });
  }
  if (!botToken) {
    return res.status(503).json({ ok: false, success: false, error: 'MISSING_BOT_TOKEN', message: 'Telegram Bot token is not configured.' });
  }
  if (state.status === 'idle' || Number(state.totalRecipients) <= 0) {
    return res.status(400).json({ ok: false, success: false, error: 'NOT_PREPARED', message: 'Prepare eligible recipients first.' });
  }
  const now = Date.now();
  state.authorized = true;
  state.status = 'running';
  state.authorization = { authorizedBy: auth.adminId || 'admin', authMethod: auth.authMethod || 'admin_api', confirmedAt: now };
  if (!state.startedAt) state.startedAt = now;
  state.pausedAt = null;
  state.updatedAt = now;
  writeLocalBroadcastState(state);
  appendAuditLog({
    adminId: auth.adminId,
    authMethod: auth.authMethod,
    action: 'NY2027_BROADCAST_STARTED',
    target: `broadcast:${NY2027_BROADCAST_ID}`,
    newValue: { totalRecipients: state.totalRecipients },
    reason: 'Admin confirmed one-time New Year 2027 Telegram broadcast'
  });
  res.json({ ok: true, success: true, broadcast: sanitizeBroadcastState(state, { botTokenConfigured: true }) });
});

app.post('/api/admin/broadcast/ny2027/pause', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  const state = readLocalBroadcastState();
  if (state.status === 'running') {
    state.status = 'paused';
    state.pausedAt = Date.now();
    state.updatedAt = Date.now();
    writeLocalBroadcastState(state);
  }
  res.json({ ok: true, success: true, broadcast: sanitizeBroadcastState(state, { botTokenConfigured: Boolean((process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim()) }) });
});

app.post('/api/admin/broadcast/ny2027/resume', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  const state = readLocalBroadcastState();
  if (state.status === 'completed') return res.status(409).json({ ok: false, success: false, error: 'ALREADY_COMPLETED', broadcast: sanitizeBroadcastState(state) });
  if (!state.authorized || state.status !== 'paused') return res.status(400).json({ ok: false, success: false, error: 'NOT_PAUSED', broadcast: sanitizeBroadcastState(state) });
  state.status = 'running';
  state.pausedAt = null;
  state.updatedAt = Date.now();
  writeLocalBroadcastState(state);
  res.json({ ok: true, success: true, broadcast: sanitizeBroadcastState(state, { botTokenConfigured: Boolean((process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim()) }) });
});

app.post('/api/admin/broadcast/ny2027/run-batch', async (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);
  const state = readLocalBroadcastState();
  const botToken = (process.env.TELEGRAM_BOT_TOKEN || process.env.BOT_TOKEN || '').trim();
  if (state.status !== 'running' || !state.authorized) {
    return res.json({ ok: true, success: true, skipped: true, reason: 'NOT_RUNNING', broadcast: sanitizeBroadcastState(state, { botTokenConfigured: Boolean(botToken) }) });
  }
  if (!botToken) return res.status(503).json({ ok: false, success: false, error: 'MISSING_BOT_TOKEN' });
  const recipients = Array.isArray(state.recipients) ? state.recipients : [];
  if (!state.receipts || typeof state.receipts !== 'object') state.receipts = {};
  const miniAppUrl = (process.env.WEBAPP_URL || process.env.APP_URL || 'https://zenithearn.github.io/zenith-dashboard/').trim();
  const batchSize = Math.min(25, Math.max(1, parseInt(req.body?.batchSize, 10) || 10));
  const localBannerPath = fs.existsSync(NY2027_BROADCAST_BANNER_PATH) ? NY2027_BROADCAST_BANNER_PATH : NY2027_BROADCAST_BANNER_AISTUDIO_PATH;
  const replyMarkup = buildBroadcastReplyMarkup(miniAppUrl);
  let sent = 0;
  let failed = 0;
  let rateLimited = false;
  let cursor = Number(state.cursor) || 0;
  while (sent + failed < batchSize && cursor < recipients.length) {
    const chatId = String(recipients[cursor]);
    if (state.receipts[chatId] && ['sent', 'blocked', 'unavailable', 'failed'].includes(state.receipts[chatId].status)) {
      state.skippedDuplicateCount = (Number(state.skippedDuplicateCount) || 0) + 1;
      cursor += 1;
      continue;
    }
    try {
      let tgRes;
      if (state.photoFileId) {
        tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId, photo: state.photoFileId, caption: NY2027_BROADCAST_CAPTION, ...(replyMarkup ? { reply_markup: replyMarkup } : {}) })
        });
      } else {
        const form = new FormData();
        form.append('chat_id', chatId);
        form.append('photo', new Blob([fs.readFileSync(localBannerPath)], { type: 'image/png' }), 'ny2027-broadcast-banner.png');
        form.append('caption', NY2027_BROADCAST_CAPTION);
        if (replyMarkup) form.append('reply_markup', JSON.stringify(replyMarkup));
        tgRes = await fetch(`https://api.telegram.org/bot${botToken}/sendPhoto`, { method: 'POST', body: form });
      }
      const tgJson = await tgRes.json().catch(() => null);
      if (tgRes.ok && tgJson?.ok) {
        const photos = Array.isArray(tgJson.result?.photo) ? tgJson.result.photo : [];
        if (!state.photoFileId && photos.length > 0) state.photoFileId = photos[photos.length - 1].file_id;
        state.receipts[chatId] = { status: 'sent', messageId: tgJson.result?.message_id || null, at: Date.now() };
        state.sentCount = (Number(state.sentCount) || 0) + 1;
        sent += 1;
        cursor += 1;
      } else {
        const errInfo = classifyTelegramBroadcastError(tgRes.status, tgJson, botToken);
        if (errInfo.kind === 'rate_limited') {
          state.rateLimitHits = (Number(state.rateLimitHits) || 0) + 1;
          state.rateLimitUntil = Date.now() + errInfo.retryAfterMs;
          rateLimited = true;
          break;
        }
        state.receipts[chatId] = { status: errInfo.kind === 'blocked' ? 'blocked' : (errInfo.kind === 'chat_unavailable' ? 'unavailable' : 'failed'), at: Date.now(), error: errInfo.description };
        if (errInfo.kind === 'blocked') state.blockedCount = (Number(state.blockedCount) || 0) + 1;
        else if (errInfo.kind === 'chat_unavailable') state.unavailableCount = (Number(state.unavailableCount) || 0) + 1;
        else state.failedCount = (Number(state.failedCount) || 0) + 1;
        failed += 1;
        cursor += 1;
      }
    } catch (err) {
      state.lastError = sanitizeTelegramBroadcastError(err?.message, botToken);
      break;
    }
    state.cursor = cursor;
    state.updatedAt = Date.now();
    writeLocalBroadcastState(state);
  }
  state.cursor = cursor;
  if (cursor >= recipients.length && !rateLimited) {
    state.status = 'completed';
    state.completedAt = Date.now();
  }
  state.updatedAt = Date.now();
  writeLocalBroadcastState(state);
  res.json({ ok: true, success: true, rateLimited, batch: { sent, failed }, broadcast: sanitizeBroadcastState(state, { botTokenConfigured: true }) });
});

app.post('/api/admin/announcements/save', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const { title, text, published, expiresAt } = req.body || {};
    const cleanText = String(text || '').trim();
    if (published && !cleanText) {
      return res.status(400).json({ ok: false, success: false, error: 'TEXT_REQUIRED', message: 'Announcement text is required before publishing.' });
    }
    const cfg = getAppConfig();
    const prevAnn = { ...cfg.announcement };
    const nextAnn = {
      title: String(title || '').trim(),
      text: cleanText,
      published: Boolean(published),
      expiresAt: expiresAt ? Number(expiresAt) : null,
      updatedAt: Date.now()
    };

    saveAppConfig({ ...cfg, announcement: nextAnn });
    appendAuditLog({
      adminId: auth.adminId,
      authMethod: auth.authMethod,
      action: nextAnn.published ? 'ANNOUNCEMENT_PUBLISH' : 'ANNOUNCEMENT_UNPUBLISH',
      target: 'config:announcement',
      previousValue: prevAnn,
      newValue: nextAnn,
      reason: nextAnn.published ? 'Published announcement banner' : 'Unpublished/saved announcement'
    });

    res.json({ ok: true, success: true, announcement: nextAnn });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to save announcement.' });
  }
});

// 11. Admin Audit Log Route
app.get('/api/admin/audit-logs', (req, res) => {
  const auth = verifyAdminRequest(req);
  if (!auth.ok) return sendAuthFail(res, auth);

  try {
    const actionFilter = String(req.query.action || '').trim().toUpperCase();
    const adminFilter = String(req.query.adminId || '').trim().toLowerCase();
    const fromDate = req.query.fromDate ? Date.parse(String(req.query.fromDate)) : null;
    const toDate = req.query.toDate ? Date.parse(String(req.query.toDate)) : null;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(5, parseInt(req.query.limit, 10) || 25));

    let logs = getAuditLogs();
    if (actionFilter) {
      logs = logs.filter(l => String(l.action || '').toUpperCase().includes(actionFilter));
    }
    if (adminFilter) {
      logs = logs.filter(l => String(l.adminId || '').toLowerCase().includes(adminFilter));
    }
    if (fromDate && Number.isFinite(fromDate)) {
      logs = logs.filter(l => (Number(l.timestamp) || 0) >= fromDate);
    }
    if (toDate && Number.isFinite(toDate)) {
      logs = logs.filter(l => (Number(l.timestamp) || 0) <= (toDate + 86399999));
    }

    const total = logs.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const paged = logs.slice((safePage - 1) * limit, safePage * limit);

    res.json({
      ok: true,
      success: true,
      total,
      page: safePage,
      limit,
      totalPages,
      logs: paged
    });
  } catch (err) {
    res.status(500).json({ ok: false, success: false, error: 'SERVER_ERROR', message: 'Failed to load audit logs.' });
  }
});

app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

setInterval(() => {
  try {
    processAllMatureDeposits();
  } catch (e) {}
  const now = Date.now();
  if ((now - lastScheduledUserNotifyRunAt) >= 5 * 60 * 1000) {
    lastScheduledUserNotifyRunAt = now;
    processScheduledUserNotificationsDisk({ now }).catch(() => {});
  }
}, 60000);

migrateExistingAccountsWelcomePack();
migrateExistingAccountsSingleMiningPackage();

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running at http://0.0.0.0:${PORT}`);
});
