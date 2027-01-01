export const NY2027_BROADCAST_ID = 'ZENIVORA_NY2027_BROADCAST_V1';
export const NY2027_BROADCAST_STATUS_KEY = `zenivora:broadcast:${NY2027_BROADCAST_ID}:state`;
export const NY2027_BROADCAST_BANNER_PATH = 'public/assets/ny2027-broadcast-banner.png';
export const NY2027_BROADCAST_BANNER_AISTUDIO_PATH = 'public/assets/aistudio/file_00000000ad709212ab728d1ab2b414b3_8055f8cb.png';
export const NY2027_BROADCAST_QUEUE_CHUNK_SIZE = 500;
export const NY2027_BROADCAST_PREPARE_STEP_SIZE = 50;
export const NY2027_BROADCAST_CRON_BATCH_SIZE = 20;
export const NY2027_BROADCAST_ADMIN_BATCH_SIZE = 12;
export const NY2027_BROADCAST_MAX_BATCH_SIZE = 25;
export const NY2027_BROADCAST_MIN_BATCH_SIZE = 5;
export const NY2027_BROADCAST_ADMIN_CONCURRENCY = 4;
export const NY2027_BROADCAST_CRON_CONCURRENCY = 5;
export const NY2027_BROADCAST_MAX_CONCURRENCY = 8;
export const NY2027_BROADCAST_ADMIN_BUDGET_MS = 6500;
export const NY2027_BROADCAST_CRON_BUDGET_MS = 18000;
export const NY2027_BROADCAST_SEND_TIMEOUT_ADMIN_MS = 5000;
export const NY2027_BROADCAST_SEND_TIMEOUT_CRON_MS = 8000;
export const NY2027_BROADCAST_BANNER_TIMEOUT_ADMIN_MS = 5000;
export const NY2027_BROADCAST_BANNER_TIMEOUT_CRON_MS = 8000;
export const NY2027_BROADCAST_LEASE_MS = 3 * 60 * 1000;
export const NY2027_BROADCAST_MAX_TRANSIENT_RETRIES = 3;
export const NY2027_BROADCAST_MIN_DELAY_MS = 50;
export const NY2027_BROADCAST_MIN_MS_PER_MSG = 50; // ~20 msg/sec sustained ceiling (safely under Telegram ~30 msg/sec)
export const NY2027_BROADCAST_MAX_WAVE_DELAY_MS = 500;

export const NY2027_BROADCAST_CAPTION = [
  '🎉 ZENIVORA NEW YEAR 2027 BONUS!',
  '🔥 Get 100% ONE-TIME DEPOSIT BONUS!',
  '💎 Deposit → Bonus → Est. Daily Earnings',
  '$15 → $15 → ≈ $10/day',
  '$25 → $25 → ≈ $16.67/day',
  '$50 → $50 → ≈ $33.33/day',
  '$100 → $100 → ≈ $66.66/day',
  '✅ 33.33% Daily Mining Rate',
  '🎁 One Bonus Per User',
  '⚡ Bonus = Extra Mining Power',
  '⏳ Limited 72-Hour Campaign!',
  '🚀 Open Zenivora & Join Now!',
  'Estimated earnings only. Bonus principal is non-withdrawable.'
].join('\n');

export function normalizeBroadcastChatId(raw) {
  if (raw === null || raw === undefined) return '';
  const cleaned = String(raw).trim().replace(/^tg_/, '').replace(/_tg$/, '');
  if (!/^\d{5,20}$/.test(cleaned)) return '';
  if (/^0+$/.test(cleaned)) return '';
  return cleaned;
}

export function sanitizeTelegramBroadcastError(raw, botToken = '') {
  let msg = String(raw || 'Unknown Telegram error');
  if (botToken) {
    msg = msg.split(String(botToken)).join('[REDACTED]');
  }
  msg = msg.replace(/bot\d+:[a-zA-Z0-9_-]+/gi, 'bot[REDACTED]');
  return msg.slice(0, 240);
}

export function resolveBroadcastBannerUrls(miniAppUrl = 'https://zenithearn.github.io/zenith-dashboard/') {
  const base = String(miniAppUrl || 'https://zenithearn.github.io/zenith-dashboard/').trim().replace(/\/+$/, '');
  return [
    `${base}/${NY2027_BROADCAST_BANNER_PATH}`,
    `${base}/${NY2027_BROADCAST_BANNER_AISTUDIO_PATH}`
  ];
}

export function buildBroadcastReplyMarkup(miniAppUrl = 'https://zenithearn.github.io/zenith-dashboard/') {
  const url = String(miniAppUrl || '').trim();
  if (!/^https:\/\//i.test(url)) return null;
  return {
    inline_keyboard: [[{
      text: '🚀 Open Zenivora & Join Now',
      web_app: { url }
    }]]
  };
}

/**
 * Deduplicates and filters stored bot user records into valid Telegram chat IDs.
 * Includes both existing and newly registered users regardless of deposit status.
 * Excludes invalid IDs, bots, duplicates, and explicitly blocked/unavailable chats.
 */
export function collectEligibleBroadcastRecipients(userRecords = []) {
  const seen = new Set();
  const recipients = [];
  let excludedInvalid = 0;
  let excludedDuplicate = 0;
  let excludedBlocked = 0;
  let excludedBot = 0;

  for (const item of (Array.isArray(userRecords) ? userRecords : [])) {
    if (typeof item === 'string' || typeof item === 'number') {
      const id = normalizeBroadcastChatId(item);
      if (!id) {
        excludedInvalid += 1;
        continue;
      }
      if (seen.has(id)) {
        excludedDuplicate += 1;
        continue;
      }
      seen.add(id);
      recipients.push(id);
      continue;
    }
    if (!item || typeof item !== 'object') {
      excludedInvalid += 1;
      continue;
    }
    if (item.isBot === true || item.is_bot === true) {
      excludedBot += 1;
      continue;
    }
    if (item.botBlocked === true || item.telegramBlocked === true || item.chatUnavailable === true) {
      excludedBlocked += 1;
      continue;
    }
    const candidate = item.botChatId ?? item.telegramChatId ?? item.chatId ?? item.userId ?? item.telegramId;
    const id = normalizeBroadcastChatId(candidate);
    if (!id) {
      excludedInvalid += 1;
      continue;
    }
    if (seen.has(id)) {
      excludedDuplicate += 1;
      continue;
    }
    seen.add(id);
    recipients.push(id);
  }

  return {
    recipients,
    stats: {
      totalEligible: recipients.length,
      excludedInvalid,
      excludedDuplicate,
      excludedBlocked,
      excludedBot
    }
  };
}

/**
 * Classifies a Telegram Bot API sendPhoto failure into permanent skip,
 * rate-limit backoff (HTTP 429), retryable transient failure, or permanent failure.
 */
export function classifyTelegramBroadcastError(httpStatus, tgJson = null, botToken = '') {
  const status = Number(httpStatus) || 0;
  const errorCode = Number(tgJson?.error_code) || status;
  const safeDesc = sanitizeTelegramBroadcastError(tgJson?.description || `HTTP ${status || 'ERR'}`, botToken);
  const lower = safeDesc.toLowerCase();

  if (status === 429 || errorCode === 429) {
    const rawRetry = Number(tgJson?.parameters?.retry_after);
    const retryAfterSec = Number.isFinite(rawRetry) && rawRetry > 0
      ? Math.min(3600, Math.ceil(rawRetry))
      : 5;
    return {
      kind: 'rate_limited',
      retryable: true,
      retryAfterMs: retryAfterSec * 1000,
      errorCode: 429,
      description: safeDesc
    };
  }

  if (
    errorCode === 403 &&
    (lower.includes('blocked') || lower.includes('deactivated') || lower.includes('forbidden') || lower.includes('can\'t initiate'))
  ) {
    return {
      kind: 'blocked',
      retryable: false,
      retryAfterMs: 0,
      errorCode,
      description: safeDesc
    };
  }

  if (
    errorCode === 400 &&
    (lower.includes('chat not found') || lower.includes('user not found') || lower.includes('peer_id_invalid') || lower.includes('bot was kicked'))
  ) {
    return {
      kind: 'chat_unavailable',
      retryable: false,
      retryAfterMs: 0,
      errorCode,
      description: safeDesc
    };
  }

  if (status >= 500 || errorCode >= 500 || status === 0) {
    return {
      kind: 'transient',
      retryable: true,
      retryAfterMs: 3000,
      errorCode,
      description: safeDesc
    };
  }

  return {
    kind: 'failed',
    retryable: false,
    retryAfterMs: 0,
    errorCode,
    description: safeDesc
  };
}

export function createInitialBroadcastState() {
  return {
    broadcastId: NY2027_BROADCAST_ID,
    version: 1,
    status: 'idle', // idle | prepared | running | paused | completed
    authorized: false,
    authorization: null,
    lock: null,
    photoFileId: null,
    bannerUrl: null,
    totalRecipients: 0,
    queueChunks: 0,
    recipientStats: null,
    prepareStatus: 'idle', // idle | preparing | ready
    prepareMethod: null,
    prepareCursor: 0,
    prepareTotal: 0,
    prepareProgress: null,
    cursor: 0,
    sentCount: 0,
    failedCount: 0,
    blockedCount: 0,
    unavailableCount: 0,
    timeoutUnconfirmedCount: 0,
    skippedDuplicateCount: 0,
    rateLimitHits: 0,
    rateLimitUntil: 0,
    preparedAt: null,
    startedAt: null,
    pausedAt: null,
    completedAt: null,
    updatedAt: null,
    lastRunAt: null,
    lastError: null,
    sampleFailures: []
  };
}

export function computeBroadcastProgress(raw) {
  const s = raw && typeof raw === 'object' ? raw : createInitialBroadcastState();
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

export function sanitizeBroadcastState(raw, options = {}) {
  const s = raw && typeof raw === 'object' ? raw : createInitialBroadcastState();
  const progress = computeBroadcastProgress(s);
  const now = Date.now();
  return {
    broadcastId: s.broadcastId || NY2027_BROADCAST_ID,
    version: s.version || 1,
    status: s.status || 'idle',
    authorized: Boolean(s.authorized),
    authorization: s.authorization ? {
      authorizedBy: String(s.authorization.authorizedBy || ''),
      authMethod: String(s.authorization.authMethod || ''),
      confirmedAt: Number(s.authorization.confirmedAt) || null
    } : null,
    locked: Boolean(s.lock && Number(s.lock.expiresAt) > now),
    hasCachedPhotoFileId: Boolean(s.photoFileId),
    bannerUrl: s.bannerUrl || null,
    bannerPreviewPaths: [
      `./${NY2027_BROADCAST_BANNER_AISTUDIO_PATH}`,
      `./${NY2027_BROADCAST_BANNER_PATH}`
    ],
    caption: NY2027_BROADCAST_CAPTION,
    captionLength: NY2027_BROADCAST_CAPTION.length,
    ...progress,
    recipientStats: s.recipientStats || null,
    prepareStatus: s.prepareStatus || (s.status === 'prepared' || s.status === 'running' || s.status === 'paused' || s.status === 'completed' ? 'ready' : 'idle'),
    prepareMethod: s.prepareMethod || null,
    prepareCursor: Number(s.prepareCursor) || 0,
    prepareTotal: Number(s.prepareTotal) || 0,
    prepareProgress: s.prepareProgress || null,
    cursor: Number(s.cursor) || 0,
    skippedDuplicateCount: Number(s.skippedDuplicateCount) || 0,
    rateLimitHits: Number(s.rateLimitHits) || 0,
    rateLimitUntil: Number(s.rateLimitUntil) > now ? Number(s.rateLimitUntil) : 0,
    preparedAt: s.preparedAt || null,
    startedAt: s.startedAt || null,
    pausedAt: s.pausedAt || null,
    completedAt: s.completedAt || null,
    updatedAt: s.updatedAt || null,
    lastRunAt: s.lastRunAt || null,
    lastError: s.lastError ? sanitizeTelegramBroadcastError(s.lastError) : null,
    sampleFailures: Array.isArray(s.sampleFailures) ? s.sampleFailures.slice(0, 25) : [],
    adaptive: s.adaptive && typeof s.adaptive === 'object' ? {
      concurrency: Math.max(1, Math.min(NY2027_BROADCAST_MAX_CONCURRENCY, Number(s.adaptive.concurrency) || NY2027_BROADCAST_ADMIN_CONCURRENCY)),
      recommendedBatchSize: Math.max(NY2027_BROADCAST_MIN_BATCH_SIZE, Math.min(NY2027_BROADCAST_MAX_BATCH_SIZE, Number(s.adaptive.recommendedBatchSize) || NY2027_BROADCAST_ADMIN_BATCH_SIZE)),
      waveDelayMs: Math.max(0, Math.min(NY2027_BROADCAST_MAX_WAVE_DELAY_MS, Number(s.adaptive.waveDelayMs) || NY2027_BROADCAST_MIN_DELAY_MS)),
      avgLatencyMs: Math.max(0, Math.round(Number(s.adaptive.avgLatencyMs) || 0))
    } : null,
    botTokenConfigured: options.botTokenConfigured !== undefined ? Boolean(options.botTokenConfigured) : undefined
  };
}

/**
 * Computes the next safe concurrency, batch size, and inter-wave delay from
 * real Telegram response latency and error signals.
 * - Immediately halves concurrency & increases delay on HTTP 429 rate limits.
 * - Steps down on high latency (>800ms) or transient 5xx/timeouts.
 * - Gently ramps up (capped at maxConcurrency) when latency is healthy and error-free.
 */
export function computeNextBroadcastAdaptiveState(prev, sample = {}) {
  const isCron = Boolean(sample.isCron);
  const maxConcurrency = isCron ? Math.min(6, NY2027_BROADCAST_MAX_CONCURRENCY) : Math.min(5, NY2027_BROADCAST_MAX_CONCURRENCY);
  const baseConcurrency = isCron ? NY2027_BROADCAST_CRON_CONCURRENCY : NY2027_BROADCAST_ADMIN_CONCURRENCY;
  const baseBatch = isCron ? NY2027_BROADCAST_CRON_BATCH_SIZE : NY2027_BROADCAST_ADMIN_BATCH_SIZE;

  let concurrency = Math.max(1, Math.min(maxConcurrency, Number(prev?.concurrency) || baseConcurrency));
  let recommendedBatchSize = Math.max(NY2027_BROADCAST_MIN_BATCH_SIZE, Math.min(NY2027_BROADCAST_MAX_BATCH_SIZE, Number(prev?.recommendedBatchSize) || baseBatch));
  let waveDelayMs = Number.isFinite(Number(prev?.waveDelayMs)) ? Math.max(25, Math.min(NY2027_BROADCAST_MAX_WAVE_DELAY_MS, Number(prev.waveDelayMs))) : NY2027_BROADCAST_MIN_DELAY_MS;
  const prevAvg = Number(prev?.avgLatencyMs) || 0;
  const sampleLatency = Number(sample.avgLatencyMs) || 0;
  const avgLatencyMs = sampleLatency > 0
    ? (prevAvg > 0 ? Math.round(prevAvg * 0.6 + sampleLatency * 0.4) : Math.round(sampleLatency))
    : prevAvg;

  if (sample.rateLimited) {
    concurrency = Math.max(1, Math.floor(concurrency / 2));
    recommendedBatchSize = Math.max(NY2027_BROADCAST_MIN_BATCH_SIZE, Math.floor(recommendedBatchSize / 2));
    waveDelayMs = Math.min(NY2027_BROADCAST_MAX_WAVE_DELAY_MS, Math.max(200, waveDelayMs * 2));
  } else if ((Number(sample.transientErrors) || 0) > 0 || (Number(sample.timeouts) || 0) > 0 || avgLatencyMs > 800) {
    concurrency = Math.max(1, concurrency - 1);
    recommendedBatchSize = Math.max(NY2027_BROADCAST_MIN_BATCH_SIZE, recommendedBatchSize - 3);
    waveDelayMs = Math.min(NY2027_BROADCAST_MAX_WAVE_DELAY_MS, waveDelayMs + 75);
  } else if ((Number(sample.sentCount) || 0) > 0 && (avgLatencyMs === 0 || avgLatencyMs <= 400)) {
    concurrency = Math.min(maxConcurrency, concurrency + 1);
    recommendedBatchSize = Math.min(NY2027_BROADCAST_MAX_BATCH_SIZE, recommendedBatchSize + 2);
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
