import {
  collectEligibleBroadcastRecipients,
  normalizeBroadcastChatId,
  sanitizeTelegramBroadcastError,
  classifyTelegramBroadcastError,
  computeNextBroadcastAdaptiveState
} from './ny2027-broadcast.js';

export {
  collectEligibleBroadcastRecipients,
  normalizeBroadcastChatId,
  sanitizeTelegramBroadcastError,
  classifyTelegramBroadcastError,
  computeNextBroadcastAdaptiveState
};

export const NY2027_FINAL_REMINDER_ID = 'ZENIVORA_NY2027_FINAL_REMINDER_48H';
export const NY2027_FINAL_REMINDER_STATUS_KEY = `zenivora:broadcast:${NY2027_FINAL_REMINDER_ID}:state`;
export const NY2027_FINAL_REMINDER_DO_NAME = `broadcast:${NY2027_FINAL_REMINDER_ID}`;
export const NY2027_FINAL_REMINDER_DEADLINE_ISO = '2027-01-04T10:15:48Z';
export const NY2027_FINAL_REMINDER_DEADLINE_MS = Date.parse(NY2027_FINAL_REMINDER_DEADLINE_ISO);
export const NY2027_FINAL_REMINDER_DEADLINE_DISPLAY = '4 JANUARY 2027 — 10:15:48 UTC';
export const NY2027_FINAL_REMINDER_EVENT_ENDED_TEXT = 'EVENT ENDED';
export const NY2027_FINAL_REMINDER_BANNER_PATH = 'public/assets/ny2027-final-reminder-banner.jpg';
export const NY2027_FINAL_REMINDER_MAX_CAPTION_LENGTH = 1024;
export const NY2027_FINAL_REMINDER_EDIT_INTERVAL_MS = 5 * 60 * 1000;

export const NY2027_FINAL_REMINDER_QUEUE_CHUNK_SIZE = 500;
export const NY2027_FINAL_REMINDER_PREPARE_STEP_SIZE = 50;
export const NY2027_FINAL_REMINDER_CRON_BATCH_SIZE = 120;
export const NY2027_FINAL_REMINDER_CRON_MAX_BATCH_SIZE = 200;
export const NY2027_FINAL_REMINDER_ADMIN_BATCH_SIZE = 25;
export const NY2027_FINAL_REMINDER_MAX_BATCH_SIZE = 60;
export const NY2027_FINAL_REMINDER_MIN_BATCH_SIZE = 5;
export const NY2027_FINAL_REMINDER_ADMIN_CONCURRENCY = 5;
export const NY2027_FINAL_REMINDER_ADMIN_MAX_CONCURRENCY = 6;
export const NY2027_FINAL_REMINDER_CRON_CONCURRENCY = 6;
export const NY2027_FINAL_REMINDER_EDIT_ADMIN_BATCH_SIZE = 30;
export const NY2027_FINAL_REMINDER_EDIT_CRON_BATCH_SIZE = 80;
export const NY2027_FINAL_REMINDER_EDIT_MAX_BATCH_SIZE = 120;
export const NY2027_FINAL_REMINDER_EDIT_CONCURRENCY = 6;
export const NY2027_FINAL_REMINDER_MAX_CONCURRENCY = 8;
export const NY2027_FINAL_REMINDER_ADMIN_BUDGET_MS = 9500;
export const NY2027_FINAL_REMINDER_CRON_BUDGET_MS = 22000;
export const NY2027_FINAL_REMINDER_EDIT_CRON_BUDGET_MS = 10000;
export const NY2027_FINAL_REMINDER_SEND_TIMEOUT_ADMIN_MS = 5500;
export const NY2027_FINAL_REMINDER_SEND_TIMEOUT_CRON_MS = 8000;
export const NY2027_FINAL_REMINDER_BANNER_TIMEOUT_ADMIN_MS = 5000;
export const NY2027_FINAL_REMINDER_BANNER_TIMEOUT_CRON_MS = 8000;
export const NY2027_FINAL_REMINDER_KV_ELIG_TIMEOUT_MS = 1500;
export const NY2027_FINAL_REMINDER_LEASE_MS = 3 * 60 * 1000;
export const NY2027_FINAL_REMINDER_EDIT_LEASE_MS = 3 * 60 * 1000;
export const NY2027_FINAL_REMINDER_MAX_TRANSIENT_RETRIES = 3;
export const NY2027_FINAL_REMINDER_MIN_DELAY_MS = 50;
export const NY2027_FINAL_REMINDER_MIN_MS_PER_MSG = 50; // ~20 msg/sec sustained ceiling (safely under Telegram ~30 msg/sec)
export const NY2027_FINAL_REMINDER_MAX_WAVE_DELAY_MS = 1500;

export const NY2027_FINAL_REMINDER_CAPTION_TEMPLATE = [
  '🎉 ZENIVORA NEW YEAR EVENT 2027 🎉',
  '⏳ FINAL HOURS! TIME IS RUNNING OUT!',
  '💰 Deposit $15 USDT or more',
  '🎁 GET AN EXTRA $15 NEW YEAR BONUS!',
  '⚡ $15 Deposit + $15 Bonus = $30 TOTAL MINING POWER!',
  '📈 33.33% Daily Mining Rate',
  '👥 5-Level Referral Rewards',
  '🎁 More exciting rewards and features are coming!',
  '💸 WITHDRAWAL ELIGIBILITY:',
  'Complete the $15 minimum deposit and New Year Event requirement to become eligible for withdrawal under the existing platform rules.',
  '⚠️ BONUS NOTICE:',
  'The $15 New Year Bonus is non-withdrawable and non-transferable. It increases your Mining Power, not your withdrawable cash balance.',
  '⏳ LIVE TIME REMAINING:',
  '[DYNAMIC COUNTDOWN]',
  '🗓 FINAL DEADLINE:',
  NY2027_FINAL_REMINDER_DEADLINE_DISPLAY,
  '🚀 Don\'t miss this opportunity!',
  'ZENIVORA — Mine • Earn • Grow'
].join('\n');

export function resolveFinalReminderBannerUrls(miniAppUrl = 'https://zenithearn.github.io/zenith-dashboard/') {
  const base = String(miniAppUrl || 'https://zenithearn.github.io/zenith-dashboard/').trim().replace(/\/+$/, '');
  return [`${base}/${NY2027_FINAL_REMINDER_BANNER_PATH}`];
}

export function formatFinalReminderCountdown(deadlineMs = NY2027_FINAL_REMINDER_DEADLINE_MS, nowMs = Date.now()) {
  const safeDeadline = Number.isFinite(Number(deadlineMs)) ? Number(deadlineMs) : NY2027_FINAL_REMINDER_DEADLINE_MS;
  const safeNow = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
  const remainingMs = safeDeadline - safeNow;
  if (remainingMs <= 0) {
    return NY2027_FINAL_REMINDER_EVENT_ENDED_TEXT;
  }
  const totalSeconds = Math.floor(remainingMs / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return days > 0 ? `${days}d ${hh}:${mm}:${ss}` : `${hh}:${mm}:${ss}`;
}

export function buildFinalReminderCaption(nowMs = Date.now(), deadlineMs = NY2027_FINAL_REMINDER_DEADLINE_MS) {
  const countdownText = formatFinalReminderCountdown(deadlineMs, nowMs);
  const caption = NY2027_FINAL_REMINDER_CAPTION_TEMPLATE.replace('[DYNAMIC COUNTDOWN]', countdownText);
  if (caption.length >= NY2027_FINAL_REMINDER_MAX_CAPTION_LENGTH) {
    throw new Error(`Final reminder caption exceeds Telegram 1024-char limit (${caption.length})`);
  }
  return caption;
}

export function classifyTelegramEditCaptionError(httpStatus, tgJson = null, botToken = '') {
  const status = Number(httpStatus) || 0;
  const errorCode = Number(tgJson?.error_code) || status;
  const safeDesc = sanitizeTelegramBroadcastError(tgJson?.description || `HTTP ${status || 'ERR'}`, botToken);
  const lower = safeDesc.toLowerCase();

  if (status === 429 || errorCode === 429) {
    const rawRetry = Number(tgJson?.parameters?.retry_after);
    const retryAfterSec = Number.isFinite(rawRetry) && rawRetry > 0 ? Math.min(3600, Math.ceil(rawRetry)) : 5;
    return { kind: 'rate_limited', retryable: true, disableEdit: false, retryAfterMs: retryAfterSec * 1000, errorCode: 429, description: safeDesc };
  }
  if (errorCode === 400 && lower.includes('message is not modified')) {
    return { kind: 'not_modified', retryable: false, disableEdit: false, retryAfterMs: 0, errorCode, description: safeDesc };
  }
  if (
    errorCode === 400 && (
      lower.includes('message to edit not found') ||
      lower.includes('message can\'t be edited') ||
      lower.includes('message cannot be edited') ||
      lower.includes('message identifier is not specified') ||
      lower.includes('message_id_invalid') ||
      lower.includes('message is deleted')
    )
  ) {
    return { kind: 'message_gone', retryable: false, disableEdit: true, retryAfterMs: 0, errorCode, description: safeDesc };
  }
  if (errorCode === 403 && (lower.includes('blocked') || lower.includes('deactivated') || lower.includes('forbidden') || lower.includes('can\'t initiate') || lower.includes('bot was kicked'))) {
    return { kind: 'blocked', retryable: false, disableEdit: true, retryAfterMs: 0, errorCode, description: safeDesc };
  }
  if (errorCode === 400 && (lower.includes('chat not found') || lower.includes('user not found') || lower.includes('peer_id_invalid') || lower.includes('bot was kicked'))) {
    return { kind: 'chat_unavailable', retryable: false, disableEdit: true, retryAfterMs: 0, errorCode, description: safeDesc };
  }
  if (status >= 500 || errorCode >= 500 || status === 0) {
    return { kind: 'transient', retryable: true, disableEdit: false, retryAfterMs: 3000, errorCode, description: safeDesc };
  }
  return { kind: 'failed', retryable: false, disableEdit: true, retryAfterMs: 0, errorCode, description: safeDesc };
}

export function createInitialFinalReminderState() {
  return {
    broadcastId: NY2027_FINAL_REMINDER_ID,
    version: 1,
    deadlineIso: NY2027_FINAL_REMINDER_DEADLINE_ISO,
    deadlineMs: NY2027_FINAL_REMINDER_DEADLINE_MS,
    deadlineDisplay: NY2027_FINAL_REMINDER_DEADLINE_DISPLAY,
    editIntervalMs: NY2027_FINAL_REMINDER_EDIT_INTERVAL_MS,
    status: 'idle',
    authorized: false,
    authorization: null,
    lock: null,
    editLock: null,
    photoFileId: null,
    bannerUrl: null,
    totalRecipients: 0,
    queueChunks: 0,
    recipientStats: null,
    prepareStatus: 'idle',
    prepareMethod: null,
    prepareCursor: 0,
    prepareTotal: 0,
    prepareProgress: null,
    cursor: 0,
    sentCount: 0,
    deliveredMessageCount: 0,
    failedCount: 0,
    blockedCount: 0,
    unavailableCount: 0,
    timeoutUnconfirmedCount: 0,
    skippedDuplicateCount: 0,
    rateLimitHits: 0,
    rateLimitUntil: 0,
    editCursor: 0,
    editPassNumber: 0,
    editPassMode: 'countdown',
    editRateLimitUntil: 0,
    lastEditPassStartedAt: null,
    lastEditPassAt: null,
    editStats: {
      totalEditsAttempted: 0,
      editedCount: 0,
      notModifiedCount: 0,
      goneCount: 0,
      blockedCount: 0,
      unavailableCount: 0,
      failedCount: 0,
      rateLimitHits: 0,
      endedUpdatedCount: 0
    },
    endedBroadcastUpdated: false,
    preparedAt: null,
    startedAt: null,
    pausedAt: null,
    completedAt: null,
    updatedAt: null,
    lastRunAt: null,
    lastError: null,
    lastEditError: null,
    sampleFailures: []
  };
}

export function computeFinalReminderProgress(raw) {
  const s = raw && typeof raw === 'object' ? raw : createInitialFinalReminderState();
  const total = Math.max(0, Number(s.totalRecipients) || 0);
  const sent = Math.max(0, Number(s.sentCount) || 0);
  const failed = Math.max(0, Number(s.failedCount) || 0);
  const blocked = Math.max(0, Number(s.blockedCount) || 0);
  const unavailable = Math.max(0, Number(s.unavailableCount) || 0);
  const timeoutUnconfirmed = Math.max(0, Number(s.timeoutUnconfirmedCount) || 0);
  const terminalFailed = failed + blocked + unavailable + timeoutUnconfirmed;
  const processed = Math.min(total, sent + terminalFailed);
  const pending = Math.max(0, total - processed);
  const progressPercent = total > 0 ? Math.min(100, Math.round((processed / total) * 1000) / 10) : (s.status === 'completed' ? 100 : 0);
  return {
    totalRecipients: total,
    sentCount: sent,
    deliveredMessageCount: Math.max(0, Number(s.deliveredMessageCount) || 0),
    pendingCount: pending,
    failedCount: terminalFailed,
    errorFailedCount: failed,
    blockedCount: blocked,
    unavailableCount: unavailable,
    timeoutUnconfirmedCount: timeoutUnconfirmed,
    processedCount: processed,
    progressPercent
  };
}

export function shouldRunFinalReminderEditPass(state, nowMs = Date.now()) {
  if (!state || typeof state !== 'object') return { shouldRun: false, mode: null, reason: 'NO_STATE' };
  const delivered = Math.max(0, Number(state.deliveredMessageCount) || Number(state.sentCount) || 0);
  if (delivered <= 0) return { shouldRun: false, mode: null, reason: 'NO_DELIVERED_MESSAGES' };
  if (Number(state.editRateLimitUntil) > nowMs) return { shouldRun: false, mode: null, reason: 'EDIT_RATE_LIMITED' };
  const deadlineMs = Number(state.deadlineMs) || NY2027_FINAL_REMINDER_DEADLINE_MS;
  if (nowMs >= deadlineMs) {
    if (state.endedBroadcastUpdated === true) {
      return { shouldRun: false, mode: 'ended', reason: 'ENDED_PASS_COMPLETE' };
    }
    return { shouldRun: true, mode: 'ended', reason: 'DEADLINE_REACHED_FINAL_PASS' };
  }
  const intervalMs = Math.max(60 * 1000, Number(state.editIntervalMs) || NY2027_FINAL_REMINDER_EDIT_INTERVAL_MS);
  const editCursor = Math.max(0, Number(state.editCursor) || 0);
  if (editCursor > 0 && editCursor < delivered) {
    return { shouldRun: true, mode: 'countdown', reason: 'CONTINUE_ACTIVE_PASS' };
  }
  const lastPassAt = Number(state.lastEditPassAt) || 0;
  if (lastPassAt > 0 && (nowMs - lastPassAt) < intervalMs) {
    return { shouldRun: false, mode: 'countdown', reason: 'INTERVAL_NOT_ELAPSED' };
  }
  return { shouldRun: true, mode: 'countdown', reason: 'INTERVAL_DUE' };
}

/**
 * Dedicated adaptive throughput controller for ZENIVORA_NY2027_FINAL_REMINDER_48H.
 * Keeps V1 computeNextBroadcastAdaptiveState completely untouched while allowing
 * safe progressive ramp-up up to Final Reminder's bounded batch/concurrency caps.
 */
export function computeNextFinalReminderAdaptiveState(prev, sample = {}) {
  const isCron = Boolean(sample.isCron);
  const maxConcurrency = isCron
    ? NY2027_FINAL_REMINDER_MAX_CONCURRENCY
    : NY2027_FINAL_REMINDER_ADMIN_MAX_CONCURRENCY;
  const maxBatch = isCron
    ? NY2027_FINAL_REMINDER_CRON_MAX_BATCH_SIZE
    : NY2027_FINAL_REMINDER_MAX_BATCH_SIZE;
  const baseConcurrency = isCron
    ? NY2027_FINAL_REMINDER_CRON_CONCURRENCY
    : NY2027_FINAL_REMINDER_ADMIN_CONCURRENCY;
  const baseBatch = isCron
    ? NY2027_FINAL_REMINDER_CRON_BATCH_SIZE
    : NY2027_FINAL_REMINDER_ADMIN_BATCH_SIZE;

  let concurrency = Math.max(1, Math.min(maxConcurrency, Number(prev?.concurrency) || baseConcurrency));
  let recommendedBatchSize = Math.max(NY2027_FINAL_REMINDER_MIN_BATCH_SIZE, Math.min(maxBatch, Number(prev?.recommendedBatchSize) || baseBatch));
  let waveDelayMs = Number.isFinite(Number(prev?.waveDelayMs))
    ? Math.max(25, Math.min(NY2027_FINAL_REMINDER_MAX_WAVE_DELAY_MS, Number(prev.waveDelayMs)))
    : NY2027_FINAL_REMINDER_MIN_DELAY_MS;
  const prevAvg = Number(prev?.avgLatencyMs) || 0;
  const sampleLatency = Number(sample.avgLatencyMs) || 0;
  const avgLatencyMs = sampleLatency > 0
    ? (prevAvg > 0 ? Math.round(prevAvg * 0.6 + sampleLatency * 0.4) : Math.round(sampleLatency))
    : prevAvg;

  if (sample.rateLimited) {
    concurrency = Math.max(1, Math.floor(concurrency / 2));
    recommendedBatchSize = Math.max(NY2027_FINAL_REMINDER_MIN_BATCH_SIZE, Math.floor(recommendedBatchSize / 2));
    waveDelayMs = Math.min(NY2027_FINAL_REMINDER_MAX_WAVE_DELAY_MS, Math.max(250, waveDelayMs * 2));
  } else if ((Number(sample.transientErrors) || 0) > 0 || (Number(sample.timeouts) || 0) > 0 || avgLatencyMs > 900) {
    concurrency = Math.max(1, concurrency - 1);
    recommendedBatchSize = Math.max(NY2027_FINAL_REMINDER_MIN_BATCH_SIZE, recommendedBatchSize - 5);
    waveDelayMs = Math.min(NY2027_FINAL_REMINDER_MAX_WAVE_DELAY_MS, waveDelayMs + 75);
  } else if ((Number(sample.sentCount) || 0) > 0 && (avgLatencyMs === 0 || avgLatencyMs <= 450)) {
    concurrency = Math.min(maxConcurrency, concurrency + 1);
    recommendedBatchSize = Math.min(maxBatch, recommendedBatchSize + 5);
    waveDelayMs = Math.max(25, waveDelayMs - 20);
  }

  return {
    concurrency,
    recommendedBatchSize,
    waveDelayMs,
    avgLatencyMs,
    updatedAt: Date.now()
  };
}

export function sanitizeFinalReminderState(raw, options = {}) {
  const s = raw && typeof raw === 'object' ? raw : createInitialFinalReminderState();
  const progress = computeFinalReminderProgress(s);
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const sampleCaption = buildFinalReminderCaption(now, Number(s.deadlineMs) || NY2027_FINAL_REMINDER_DEADLINE_MS);
  const es = s.editStats && typeof s.editStats === 'object' ? s.editStats : {};
  return {
    broadcastId: s.broadcastId || NY2027_FINAL_REMINDER_ID,
    version: s.version || 1,
    deadlineIso: s.deadlineIso || NY2027_FINAL_REMINDER_DEADLINE_ISO,
    deadlineMs: Number(s.deadlineMs) || NY2027_FINAL_REMINDER_DEADLINE_MS,
    deadlineDisplay: s.deadlineDisplay || NY2027_FINAL_REMINDER_DEADLINE_DISPLAY,
    editIntervalMs: Number(s.editIntervalMs) || NY2027_FINAL_REMINDER_EDIT_INTERVAL_MS,
    countdownPreview: formatFinalReminderCountdown(Number(s.deadlineMs) || NY2027_FINAL_REMINDER_DEADLINE_MS, now),
    eventEnded: now >= (Number(s.deadlineMs) || NY2027_FINAL_REMINDER_DEADLINE_MS),
    inlineButtons: false,
    status: s.status || 'idle',
    authorized: Boolean(s.authorized),
    authorization: s.authorization ? {
      authorizedBy: String(s.authorization.authorizedBy || ''),
      authMethod: String(s.authorization.authMethod || ''),
      confirmedAt: Number(s.authorization.confirmedAt) || null
    } : null,
    locked: Boolean(s.lock && Number(s.lock.expiresAt) > now),
    editLocked: Boolean(s.editLock && Number(s.editLock.expiresAt) > now),
    hasCachedPhotoFileId: Boolean(s.photoFileId),
    bannerUrl: s.bannerUrl || null,
    bannerAssetPath: NY2027_FINAL_REMINDER_BANNER_PATH,
    caption: sampleCaption,
    captionLength: sampleCaption.length,
    ...progress,
    recipientStats: s.recipientStats || null,
    prepareStatus: s.prepareStatus || (['prepared', 'running', 'paused', 'completed'].includes(s.status) ? 'ready' : 'idle'),
    prepareMethod: s.prepareMethod || null,
    prepareCursor: Number(s.prepareCursor) || 0,
    prepareTotal: Number(s.prepareTotal) || 0,
    prepareProgress: s.prepareProgress || null,
    cursor: Number(s.cursor) || 0,
    skippedDuplicateCount: Number(s.skippedDuplicateCount) || 0,
    rateLimitHits: Number(s.rateLimitHits) || 0,
    rateLimitUntil: Number(s.rateLimitUntil) > now ? Number(s.rateLimitUntil) : 0,
    editCursor: Math.max(0, Number(s.editCursor) || 0),
    editPassNumber: Math.max(0, Number(s.editPassNumber) || 0),
    editPassMode: s.editPassMode || 'countdown',
    editRateLimitUntil: Number(s.editRateLimitUntil) > now ? Number(s.editRateLimitUntil) : 0,
    lastEditPassStartedAt: s.lastEditPassStartedAt || null,
    lastEditPassAt: s.lastEditPassAt || null,
    endedBroadcastUpdated: Boolean(s.endedBroadcastUpdated),
    editStats: {
      totalEditsAttempted: Number(es.totalEditsAttempted) || 0,
      editedCount: Number(es.editedCount) || 0,
      notModifiedCount: Number(es.notModifiedCount) || 0,
      goneCount: Number(es.goneCount) || 0,
      blockedCount: Number(es.blockedCount) || 0,
      unavailableCount: Number(es.unavailableCount) || 0,
      failedCount: Number(es.failedCount) || 0,
      rateLimitHits: Number(es.rateLimitHits) || 0,
      endedUpdatedCount: Number(es.endedUpdatedCount) || 0
    },
    preparedAt: s.preparedAt || null,
    startedAt: s.startedAt || null,
    pausedAt: s.pausedAt || null,
    completedAt: s.completedAt || null,
    updatedAt: s.updatedAt || null,
    lastRunAt: s.lastRunAt || null,
    lastError: s.lastError ? sanitizeTelegramBroadcastError(s.lastError) : null,
    lastEditError: s.lastEditError ? sanitizeTelegramBroadcastError(s.lastEditError) : null,
    sampleFailures: Array.isArray(s.sampleFailures) ? s.sampleFailures.slice(0, 25) : [],
    adaptive: s.adaptive && typeof s.adaptive === 'object' ? {
      concurrency: Math.max(1, Math.min(NY2027_FINAL_REMINDER_MAX_CONCURRENCY, Number(s.adaptive.concurrency) || NY2027_FINAL_REMINDER_ADMIN_CONCURRENCY)),
      recommendedBatchSize: Math.max(NY2027_FINAL_REMINDER_MIN_BATCH_SIZE, Math.min(NY2027_FINAL_REMINDER_CRON_MAX_BATCH_SIZE, Number(s.adaptive.recommendedBatchSize) || NY2027_FINAL_REMINDER_ADMIN_BATCH_SIZE)),
      waveDelayMs: Math.max(0, Math.min(NY2027_FINAL_REMINDER_MAX_WAVE_DELAY_MS, Number(s.adaptive.waveDelayMs) || NY2027_FINAL_REMINDER_MIN_DELAY_MS)),
      avgLatencyMs: Math.max(0, Math.round(Number(s.adaptive.avgLatencyMs) || 0))
    } : null,
    botTokenConfigured: options.botTokenConfigured !== undefined ? Boolean(options.botTokenConfigured) : undefined
  };
}
