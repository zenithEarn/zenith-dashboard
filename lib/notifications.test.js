import test from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeTelegramHtml,
  buildBscScanTxUrl,
  maskWalletAddress,
  maskTelegramProfileName,
  generateTransactionReferenceId,
  buildWithdrawChannelCaption,
  buildDepositChannelCaption,
  buildPrivateWithdrawDmMessage,
  buildPrivateDepositDmMessage,
  validateSafeSpecialEventUrl,
  validateSpecialEventPayload,
  getActiveSpecialEvents,
  WELCOME_START_CAPTION,
  WELCOME_OPEN_APP_BUTTON_TEXT,
  buildStartWelcomeReplyMarkup
} from './notifications.js';

const VALID_TX = '0x' + 'a1b2c3d4'.repeat(8);
const VALID_WALLET = '0x1234567890abcdef1234567890abcdef1234568f';

test('escapeTelegramHtml escapes HTML special characters', () => {
  assert.equal(
    escapeTelegramHtml(`<script>"a" & 'b'</script>`),
    '&lt;script&gt;&quot;a&quot; &amp; &#39;b&#39;&lt;/script&gt;'
  );
});

test('buildBscScanTxUrl only accepts valid 66-character 0x hex hashes', () => {
  assert.equal(buildBscScanTxUrl(VALID_TX), `https://bscscan.com/tx/${VALID_TX}`);
  assert.equal(buildBscScanTxUrl('0x1234'), null);
  assert.equal(buildBscScanTxUrl('javascript:alert(1)'), null);
  assert.equal(buildBscScanTxUrl(''), null);
  assert.equal(buildBscScanTxUrl(null), null);
});

test('maskWalletAddress keeps prefix and last two chars masked', () => {
  assert.equal(maskWalletAddress(VALID_WALLET), '0x**********8f');
  assert.equal(maskWalletAddress('0x12'), null);
  assert.equal(maskWalletAddress(''), null);
});

test('maskTelegramProfileName masks real profile name and hides username/ID', () => {
  assert.equal(maskTelegramProfileName({ firstName: 'Karim', username: 'karim_secret', userId: '12345' }), 'Ka**m');
  assert.equal(maskTelegramProfileName({ firstName: 'Ali' }), 'A*i');
  assert.equal(maskTelegramProfileName({ firstName: 'Al' }), 'A*');
  assert.equal(maskTelegramProfileName({ firstName: '123456789', username: 'realuser' }), 'Me**r');
  assert.equal(maskTelegramProfileName({ firstName: 'Zenivora Member' }), 'Me**r');
});

test('generateTransactionReferenceId produces unique ZNV-W / ZNV-D IDs', () => {
  const fixedNow = Date.UTC(2026, 11, 18, 12, 0, 0);
  const wIds = new Set();
  const dIds = new Set();
  for (let i = 0; i < 50; i++) {
    const w = generateTransactionReferenceId('withdraw', fixedNow, wIds);
    const d = generateTransactionReferenceId('deposit', fixedNow, dIds);
    assert.match(w, /^ZNV-W-261218-[A-HJ-NP-Z2-9]{8}$/);
    assert.match(d, /^ZNV-D-261218-[A-HJ-NP-Z2-9]{8}$/);
    wIds.add(w);
    dIds.add(d);
  }
  assert.equal(wIds.size, 50);
  assert.equal(dIds.size, 50);
});

test('buildWithdrawChannelCaption matches exact required format', () => {
  const caption = buildWithdrawChannelCaption({
    state: { firstName: 'Karim', username: 'should_not_appear', userId: '8734361538' },
    record: { wallet: VALID_WALLET, txHash: VALID_TX },
    amount: 0.10,
    wallet: VALID_WALLET,
    txHash: VALID_TX
  });
  assert.equal(
    caption,
    [
      '<b>🎉 Withdraw Successful</b>',
      'User: Ka**m',
      'Amount: $0.10 USDT',
      'Address: 0x**********8f',
      `🔗 TXID: <a href="https://bscscan.com/tx/${VALID_TX}">View on BSC Scan</a>`,
      '━━━━━━━━━━━━━━━━━━',
      '✅ Payment has been completed successfully.',
      '',
      '👉 Join Now: @ZenivoraBot'
    ].join('\n')
  );
  assert.equal(caption.includes('should_not_appear'), false);
  assert.equal(caption.includes('8734361538'), false);
  assert.equal(caption.includes(VALID_WALLET), false);
  assert.equal(buildWithdrawChannelCaption({ state: { firstName: 'Karim' }, amount: 1, wallet: VALID_WALLET, txHash: 'bad' }), null);
});

test('buildDepositChannelCaption includes optional masked sender address only when valid', () => {
  const withAddr = buildDepositChannelCaption({
    state: { firstName: 'Karim' },
    record: { txid: VALID_TX, fromAddress: VALID_WALLET },
    amount: 3.5,
    fromAddress: VALID_WALLET,
    txHash: VALID_TX
  });
  assert.equal(
    withAddr,
    [
      '<b>🎉 Deposit Successful</b>',
      'User: Ka**m',
      'Amount: $3.50 USDT',
      'Address: 0x**********8f',
      `🔗 TXID: <a href="https://bscscan.com/tx/${VALID_TX}">View on BSC Scan</a>`,
      '━━━━━━━━━━━━━━━━━━',
      '✅ Deposit has been completed successfully.',
      '',
      '👉 Join Now: @ZenivoraBot'
    ].join('\n')
  );

  const withoutAddr = buildDepositChannelCaption({
    state: { firstName: 'Karim' },
    record: { txid: VALID_TX },
    amount: 3.5,
    txHash: VALID_TX
  });
  assert.equal(withoutAddr.includes('Address:'), false);
  assert.equal(withoutAddr.includes('View on BSC Scan'), true);
  assert.equal(withoutAddr.includes('✅ Deposit has been completed successfully.\n\n👉 Join Now: @ZenivoraBot'), true);
});

test('private DM builders include status, reference ID, amount, masked address, and BscScan link', () => {
  const wdDm = buildPrivateWithdrawDmMessage({
    record: { referenceId: 'ZNV-W-261218-ABCD2345', status: 'Paid', wallet: VALID_WALLET, txHash: VALID_TX },
    amount: 1.25
  });
  assert.ok(wdDm.includes('Status: ✅ Paid'));
  assert.ok(wdDm.includes('ZNV-W-261218-ABCD2345'));
  assert.ok(wdDm.includes('$1.25 USDT'));
  assert.ok(wdDm.includes('0x**********8f'));
  assert.ok(wdDm.includes(`href="https://bscscan.com/tx/${VALID_TX}"`));
  assert.equal(wdDm.includes(VALID_WALLET), false);

  const depDm = buildPrivateDepositDmMessage({
    record: { referenceId: 'ZNV-D-261218-EFGH6789', status: 'Locked (120h)', fromAddress: '', txid: VALID_TX },
    amount: 5.0
  });
  assert.ok(depDm.includes('Status: ✅ Locked (120h)'));
  assert.ok(depDm.includes('ZNV-D-261218-EFGH6789'));
  assert.ok(depDm.includes('$5.00 USDT'));
  assert.equal(depDm.includes('Address:'), false);
  assert.ok(depDm.includes(`href="https://bscscan.com/tx/${VALID_TX}"`));
});

test('special event URL validation rejects XSS and filters active/scheduled/expired/disabled events', () => {
  assert.equal(validateSafeSpecialEventUrl('javascript:alert(1)', { allowDataImage: false }).ok, false);
  assert.equal(validateSafeSpecialEventUrl('data:text/html,<h1>x</h1>', { allowDataImage: true }).ok, false);
  assert.equal(validateSafeSpecialEventUrl('http://insecure.example/a.png', { allowDataImage: true }).ok, false);
  assert.equal(validateSafeSpecialEventUrl('https://cdn.example.com/banner.png', { allowDataImage: true }).ok, true);
  assert.equal(validateSafeSpecialEventUrl('data:image/png;base64,iVBORw0KGgo=', { allowDataImage: true }).ok, true);
  assert.equal(validateSafeSpecialEventUrl('https://t.me/ZenivoraBot', { allowDataImage: false }).ok, true);

  const now = 1_700_000_000_000;
  const bad = validateSpecialEventPayload({ title: 'X', ctaUrl: 'javascript:alert(1)' }, null, now);
  assert.equal(bad.ok, false);

  const badRange = validateSpecialEventPayload({
    title: 'Bad Range',
    startDate: now + 10000,
    endDate: now + 1000
  }, null, now);
  assert.equal(badRange.ok, false);

  const activeEv = validateSpecialEventPayload({
    title: 'Live Event',
    description: 'Join now',
    ctaUrl: 'https://t.me/ZenivoraBot',
    ctaText: 'Open',
    startDate: now - 1000,
    endDate: now + 60000,
    enabled: true
  }, null, now);
  assert.equal(activeEv.ok, true);

  const disabledEv = validateSpecialEventPayload({ title: 'Off Event', enabled: false }, null, now).event;
  const futureEv = validateSpecialEventPayload({ title: 'Future Event', startDate: now + 60000, enabled: true }, null, now).event;
  const expiredEv = validateSpecialEventPayload({ title: 'Past Event', endDate: now - 1000, enabled: true }, null, now).event;

  const activeList = getActiveSpecialEvents({
    specialEvents: [activeEv.event, disabledEv, futureEv, expiredEv]
  }, now);
  assert.deepEqual(activeList.map(e => e.title), ['Live Event']);
});

test('Telegram /start welcome caption and inline Web App button match exact spec', () => {
  assert.equal(
    WELCOME_START_CAPTION,
    [
      '🎉 Registration is almost complete! Open the app to launch your personal AI agent 🤖 📈',
      '',
      '💵 Top up your balance in USDT to raise the agent level and increase daily income 🚀',
      '',
      '👥 Invite partners and friends — get generous rewards for their registration and trading activity! 🎁 ✨'
    ].join('\n')
  );
  assert.ok(WELCOME_START_CAPTION.length < 1024);
  assert.equal(WELCOME_OPEN_APP_BUTTON_TEXT, '🚀 Open Zenivora App');

  assert.deepEqual(buildStartWelcomeReplyMarkup('https://app.zenivora.example/'), {
    inline_keyboard: [[{ text: '🚀 Open Zenivora App', web_app: { url: 'https://app.zenivora.example/' } }]]
  });
  assert.equal(buildStartWelcomeReplyMarkup(''), null);
  assert.equal(buildStartWelcomeReplyMarkup('http://insecure.example'), null);
  assert.equal(buildStartWelcomeReplyMarkup('javascript:alert(1)'), null);
  assert.equal(buildStartWelcomeReplyMarkup('not-a-url'), null);
});

// ---------------------------------------------------------------------------
// Automatic Telegram Notifications: Daily Profit & New Mystery Pack
// ---------------------------------------------------------------------------
import fs from 'node:fs';
import path from 'node:path';
import worker from '../worker.js';
import {
  DEFAULT_OFFICIAL_MINI_APP_URL,
  DAILY_PROFIT_READY_MESSAGE,
  DAILY_PROFIT_BUTTON_TEXT,
  MYSTERY_PACK_AVAILABLE_MESSAGE,
  MYSTERY_PACK_BUTTON_TEXT,
  NOTIFY_RETRY_QUEUE_KEY,
  NOTIFY_KEY_PREFIX,
  MAX_NOTIFY_RETRY_ATTEMPTS,
  resolveOfficialMiniAppUrl,
  isValidPrivateTelegramChatId,
  normalizePrivateTelegramChatId,
  buildDailyProfitEventId,
  buildMysteryPackEventId,
  buildDailyProfitNotificationPayload,
  buildMysteryPackNotificationPayload,
  classifyTelegramDeliveryError,
  computeNotifyRetryDelayMs,
  evaluateDailyProfitNotificationEligibility
} from './notifications.js';

const TEST_BOT_TOKEN = '987654321:NOTIFY_SECRET_DO_NOT_LEAK';
const TEST_APP_URL = 'https://zenithearn.github.io/zenith-dashboard/';
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function createNotifyMemoryKV(seed = {}) {
  const store = new Map(Object.entries(seed));
  return {
    store,
    async get(key) {
      return store.has(key) ? store.get(key) : null;
    },
    async put(key, val) {
      store.set(key, String(val));
    },
    async delete(key) {
      store.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = [...store.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name }));
      return { keys, list_complete: true };
    }
  };
}

async function withMockNotifyFetch(handler, fn) {
  const orig = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

test('resolveOfficialMiniAppUrl prefers WEBAPP_URL, then APP_URL, then HTTPS fallback', () => {
  assert.equal(resolveOfficialMiniAppUrl({ WEBAPP_URL: 'https://custom.app/' }), 'https://custom.app/');
  assert.equal(resolveOfficialMiniAppUrl({ WEBAPP_URL: 'http://insecure.app/', APP_URL: 'https://app.ok/' }), 'https://app.ok/');
  assert.equal(resolveOfficialMiniAppUrl({ WEBAPP_URL: 'javascript:alert(1)' }), DEFAULT_OFFICIAL_MINI_APP_URL);
  assert.equal(resolveOfficialMiniAppUrl({}), DEFAULT_OFFICIAL_MINI_APP_URL);
});

test('private Telegram chat ID validation allows only positive numeric user IDs', () => {
  assert.equal(isValidPrivateTelegramChatId('123456789'), true);
  assert.equal(isValidPrivateTelegramChatId(123456789), true);
  assert.equal(normalizePrivateTelegramChatId('tg_98765_tg'), '98765');

  // Reject negative group/channel IDs, handles, zero, and malformed values
  assert.equal(isValidPrivateTelegramChatId('-1001234567890'), false);
  assert.equal(isValidPrivateTelegramChatId('-12345'), false);
  assert.equal(isValidPrivateTelegramChatId('@ZenivoraUpdate'), false);
  assert.equal(isValidPrivateTelegramChatId('0'), false);
  assert.equal(isValidPrivateTelegramChatId(''), false);
  assert.equal(isValidPrivateTelegramChatId('anonymous'), false);
  assert.equal(normalizePrivateTelegramChatId('-100999'), null);
});

test('Daily Profit and Mystery Pack payloads contain exact copy and official Web App button', () => {
  const dp = buildDailyProfitNotificationPayload({
    userId: '555001',
    nextClaimAt: 1700000000000,
    miniAppUrl: TEST_APP_URL
  });
  assert.equal(dp.chat_id, '555001');
  assert.equal(dp.eventId, 'daily_profit:555001:1700000000000');
  assert.equal(
    dp.text,
    '🎉 Your Daily Profit Is Ready!\nYour daily profit is now available. Open Zenivora and claim your reward!'
  );
  assert.equal(dp.text, DAILY_PROFIT_READY_MESSAGE);
  assert.deepEqual(dp.reply_markup, {
    inline_keyboard: [[{ text: '🚀 Open Zenivora', web_app: { url: TEST_APP_URL } }]]
  });
  assert.equal(DAILY_PROFIT_BUTTON_TEXT, '🚀 Open Zenivora');

  const mp = buildMysteryPackNotificationPayload({
    userId: '555002',
    source: 'referral',
    grantId: '999001',
    miniAppUrl: TEST_APP_URL
  });
  assert.equal(mp.chat_id, '555002');
  assert.equal(mp.eventId, 'mystery_pack:555002:referral:999001');
  assert.equal(
    mp.text,
    '🎁 Mystery Pack Available!\nYou have received a new Mystery Pack. Open Zenivora and enjoy your reward!'
  );
  assert.equal(mp.text, MYSTERY_PACK_AVAILABLE_MESSAGE);
  assert.deepEqual(mp.reply_markup, {
    inline_keyboard: [[{ text: '🎁 Open Zenivora', web_app: { url: TEST_APP_URL } }]]
  });
  assert.equal(MYSTERY_PACK_BUTTON_TEXT, '🎁 Open Zenivora');

  // Reject group/channel IDs and insecure URLs
  assert.equal(buildDailyProfitNotificationPayload({ userId: '-100123', nextClaimAt: 1700000000000, miniAppUrl: TEST_APP_URL }), null);
  assert.equal(buildMysteryPackNotificationPayload({ userId: '555002', source: 'welcome', grantId: 'W1', miniAppUrl: 'http://bad.example' }), null);
  assert.notEqual(buildDailyProfitEventId('555001', 1000), buildDailyProfitEventId('555001', 2000));
  assert.notEqual(buildMysteryPackEventId('555001', 'referral', 'A'), buildMysteryPackEventId('555001', 'referral', 'B'));
});

test('evaluateDailyProfitNotificationEligibility respects 24h cooldown, prior cycle, and pause/suspend state', () => {
  const t0 = Date.UTC(2026, 11, 20, 10, 0, 0);
  const nextClaimAt = t0 + DAY_MS;

  // No prior claim cycle -> not eligible
  assert.equal(
    evaluateDailyProfitNotificationEligibility(
      { userId: '10001' },
      { eligible: true, canClaim: true, lastFreeMiningClaimAt: 0, nextFreeMiningClaimAt: 0 },
      {},
      t0
    ).eligible,
    false
  );

  // Cooldown active (1 second before expiry) -> not eligible
  assert.equal(
    evaluateDailyProfitNotificationEligibility(
      { userId: '10001' },
      { eligible: false, canClaim: false, lastFreeMiningClaimAt: t0, nextFreeMiningClaimAt: nextClaimAt },
      {},
      nextClaimAt - 1000
    ).reason,
    'COOLDOWN_ACTIVE'
  );

  // Cooldown expired -> eligible
  const okRes = evaluateDailyProfitNotificationEligibility(
    { userId: '10001' },
    { eligible: true, canClaim: true, lastFreeMiningClaimAt: t0, nextFreeMiningClaimAt: nextClaimAt },
    {},
    nextClaimAt
  );
  assert.equal(okRes.eligible, true);
  assert.equal(okRes.eventId, `daily_profit:10001:${nextClaimAt}`);

  // Suspended or paused -> blocked
  assert.equal(
    evaluateDailyProfitNotificationEligibility(
      { userId: '10001', status: 'suspended' },
      { eligible: true, canClaim: true, lastFreeMiningClaimAt: t0, nextFreeMiningClaimAt: nextClaimAt },
      {},
      nextClaimAt
    ).reason,
    'USER_SUSPENDED'
  );
  assert.equal(
    evaluateDailyProfitNotificationEligibility(
      { userId: '10001', miningDisabled: true },
      { eligible: true, canClaim: true, lastFreeMiningClaimAt: t0, nextFreeMiningClaimAt: nextClaimAt },
      {},
      nextClaimAt
    ).reason,
    'MINING_DISABLED'
  );
  assert.equal(
    evaluateDailyProfitNotificationEligibility(
      { userId: '10001' },
      { eligible: true, canClaim: true, lastFreeMiningClaimAt: t0, nextFreeMiningClaimAt: nextClaimAt },
      { miningEnabled: false },
      nextClaimAt
    ).reason,
    'MINING_DISABLED'
  );
});

test('classifyTelegramDeliveryError distinguishes permanent vs retryable errors and backoff respects retry_after', () => {
  assert.equal(classifyTelegramDeliveryError({ statusCode: 403, description: 'Forbidden: bot was blocked by the user' }).permanent, true);
  assert.equal(classifyTelegramDeliveryError({ statusCode: 400, description: 'Bad Request: chat not found' }).permanent, true);
  assert.equal(classifyTelegramDeliveryError({ statusCode: 400, description: 'Bad Request: user is deactivated' }).permanent, true);
  assert.equal(classifyTelegramDeliveryError({ statusCode: 429, description: 'Too Many Requests' }).permanent, false);
  assert.equal(classifyTelegramDeliveryError({ statusCode: 502, description: 'Bad Gateway' }).permanent, false);
  assert.equal(classifyTelegramDeliveryError({ reason: 'TIMEOUT' }).permanent, false);
  assert.equal(classifyTelegramDeliveryError({ reason: 'NETWORK_ERROR' }).permanent, false);

  assert.equal(computeNotifyRetryDelayMs(1, 120), 120 * 1000);
  assert.ok(computeNotifyRetryDelayMs(2, 0) > computeNotifyRetryDelayMs(1, 0));
  assert.ok(computeNotifyRetryDelayMs(10, 0) <= 60 * 60 * 1000);
});

test('Worker scheduled() delivers Daily Profit once per 24h cycle and never spams unclaimed old packs', async () => {
  // Run with timestamps strictly relative to live Date.now()
  const liveNow = Date.now();
  const liveClaimAt = liveNow - DAY_MS - 60_000;
  const liveReadyAt = liveClaimAt + DAY_MS;
  const liveKv = createNotifyMemoryKV({
    'zenivora:users:index': JSON.stringify(['820001', '820002', '820003']),
    'zenivora:user:820001': JSON.stringify({
      userId: '820001',
      firstName: 'ReadyLive',
      welcomePackGranted: true,
      giftPacksAvailable: 4,
      giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_820001', totalAwarded: 4 },
      miningPackageMigrationV1: true,
      lastFreeMiningClaimAt: liveClaimAt,
      nextFreeMiningClaimAt: liveReadyAt
    }),
    'zenivora:user:820002': JSON.stringify({
      userId: '820002',
      firstName: 'CoolingLive',
      welcomePackGranted: true,
      giftPacksAvailable: 2,
      giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_820002', totalAwarded: 2 },
      miningPackageMigrationV1: true,
      lastFreeMiningClaimAt: liveNow - HOUR_MS,
      nextFreeMiningClaimAt: liveNow + 23 * HOUR_MS
    }),
    'zenivora:user:820003': JSON.stringify({
      userId: '820003',
      status: 'suspended',
      welcomePackGranted: true,
      miningPackageMigrationV1: true,
      lastFreeMiningClaimAt: liveClaimAt,
      nextFreeMiningClaimAt: liveReadyAt
    })
  });

  const liveSent = [];
  await withMockNotifyFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    liveSent.push({ url: String(url), body });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 200 + liveSent.length } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }, async () => {
    const env = { ZENIVORA_KV: liveKv, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, WEBAPP_URL: TEST_APP_URL };
    const runCron = async () => {
      const ps = [];
      await worker.scheduled({}, env, { waitUntil: (p) => ps.push(p) });
      await Promise.all(ps);
    };

    await runCron();
    // Repeated cron tick must NOT resend
    await runCron();
    // Simulate next completed claim cycle -> new nextFreeMiningClaimAt -> sends again once
    const u1 = JSON.parse(await liveKv.get('zenivora:user:820001'));
    u1.lastFreeMiningClaimAt = liveNow - DAY_MS - 30_000;
    u1.nextFreeMiningClaimAt = liveNow - 30_000;
    await liveKv.put('zenivora:user:820001', JSON.stringify(u1));
    await runCron();
    await runCron();
  });

  assert.equal(liveSent.length, 2);
  assert.equal(liveSent[0].body.chat_id, '820001');
  assert.equal(liveSent[0].body.text, DAILY_PROFIT_READY_MESSAGE);
  assert.deepEqual(liveSent[0].body.reply_markup, {
    inline_keyboard: [[{ text: '🚀 Open Zenivora', web_app: { url: TEST_APP_URL } }]]
  });
  assert.equal(liveSent[1].body.chat_id, '820001');
  assert.equal(liveSent[1].body.text, DAILY_PROFIT_READY_MESSAGE);
});

test('Worker scheduled() grants UTC daily deposit bonus pack DM (not Asia/Dhaka midnight) and handles retry/403 permanently', async () => {
  const liveNow = Date.now();
  const prevUtcDay = new Date(liveNow - DAY_MS).toISOString().slice(0, 10);

  const kv = createNotifyMemoryKV({
    'zenivora:users:index': JSON.stringify(['830001', '830002', '830003']),
    // Qualifies for today's UTC daily deposit bonus pack
    'zenivora:user:830001': JSON.stringify({
      userId: '830001',
      firstName: 'Depositor',
      welcomePackGranted: true,
      giftPacksAvailable: 0,
      giftPackStats: {
        welcomePackGranted: true,
        welcomePackGrantId: 'WELCOME_830001',
        dailyDepositBonusDate: prevUtcDay,
        totalAwarded: 1
      },
      deposits: [{ id: 'dep1', amount: 5, status: 'Locked (120h)', credited: true, timestamp: liveNow - 2 * DAY_MS }],
      miningPackageMigrationV1: true
    }),
    // User whose bot is blocked (403 -> permanent_failure, removed from retry queue)
    'zenivora:user:830002': JSON.stringify({
      userId: '830002',
      firstName: 'Blocked',
      welcomePackGranted: true,
      giftPacksAvailable: 0,
      giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_830002', totalAwarded: 1 },
      miningPackageMigrationV1: true
    }),
    // User whose first attempt hits 429 retry_after -> retried on later tick once
    'zenivora:user:830003': JSON.stringify({
      userId: '830003',
      firstName: 'RateLimited',
      welcomePackGranted: true,
      giftPacksAvailable: 0,
      giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_830003', totalAwarded: 1 },
      miningPackageMigrationV1: true
    }),
    [NOTIFY_RETRY_QUEUE_KEY]: JSON.stringify([
      'mystery_pack:830002:referral:refA',
      'mystery_pack:830003:referral:refB'
    ]),
    [`${NOTIFY_KEY_PREFIX}mystery_pack:830002:referral:refA`]: JSON.stringify({
      eventId: 'mystery_pack:830002:referral:refA',
      eventType: 'mystery_pack_available',
      source: 'referral',
      userId: '830002',
      text: MYSTERY_PACK_AVAILABLE_MESSAGE,
      replyMarkup: { inline_keyboard: [[{ text: '🎁 Open Zenivora', web_app: { url: TEST_APP_URL } }]] },
      status: 'pending',
      attempts: 0,
      nextRetryAt: liveNow - 1000
    }),
    [`${NOTIFY_KEY_PREFIX}mystery_pack:830003:referral:refB`]: JSON.stringify({
      eventId: 'mystery_pack:830003:referral:refB',
      eventType: 'mystery_pack_available',
      source: 'referral',
      userId: '830003',
      text: MYSTERY_PACK_AVAILABLE_MESSAGE,
      replyMarkup: { inline_keyboard: [[{ text: '🎁 Open Zenivora', web_app: { url: TEST_APP_URL } }]] },
      status: 'pending',
      attempts: 0,
      nextRetryAt: liveNow - 1000
    })
  });

  const calls = [];
  let user830003Attempts = 0;

  await withMockNotifyFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body });

    if (body.chat_id === '830002') {
      return new Response(JSON.stringify({
        ok: false,
        error_code: 403,
        description: `Forbidden: bot was blocked by https://api.telegram.org/bot${TEST_BOT_TOKEN}/sendMessage`
      }), { status: 403, headers: { 'Content-Type': 'application/json' } });
    }
    if (body.chat_id === '830003') {
      user830003Attempts += 1;
      if (user830003Attempts === 1) {
        return new Response(JSON.stringify({
          ok: false,
          error_code: 429,
          description: 'Too Many Requests',
          parameters: { retry_after: 120 }
        }), { status: 429, headers: { 'Content-Type': 'application/json' } });
      }
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 300 + calls.length } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }, async () => {
    const env = { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, WEBAPP_URL: TEST_APP_URL };
    const runCron = async () => {
      const ps = [];
      await worker.scheduled({}, env, { waitUntil: (p) => ps.push(p) });
      await Promise.all(ps);
    };

    await runCron();

    // Verify 403 user marked permanent_failure & token redacted & removed from queue
    const rec830002 = JSON.parse(await kv.get(`${NOTIFY_KEY_PREFIX}mystery_pack:830002:referral:refA`));
    assert.equal(rec830002.status, 'permanent_failure');
    assert.equal(rec830002.lastError.includes(TEST_BOT_TOKEN), false);

    // Verify 429 user scheduled retry_pending with backoff >= 120s
    const rec830003 = JSON.parse(await kv.get(`${NOTIFY_KEY_PREFIX}mystery_pack:830003:referral:refB`));
    assert.equal(rec830003.status, 'retry_pending');
    assert.ok(rec830003.nextRetryAt >= liveNow + 115_000);

    // Running immediately again does NOT retry 830003 prematurely or resend 830001
    await runCron();
    assert.equal(user830003Attempts, 1);

    // Make retry due -> succeeds on next tick and clears queue
    rec830003.nextRetryAt = Date.now() - 1000;
    await kv.put(`${NOTIFY_KEY_PREFIX}mystery_pack:830003:referral:refB`, JSON.stringify(rec830003));
    await runCron();
    assert.equal(user830003Attempts, 2);

    const finalRec830003 = JSON.parse(await kv.get(`${NOTIFY_KEY_PREFIX}mystery_pack:830003:referral:refB`));
    assert.equal(finalRec830003.status, 'sent');
    const finalQueue = JSON.parse(await kv.get(NOTIFY_RETRY_QUEUE_KEY));
    assert.deepEqual(finalQueue, []);

    // Verify depositor 830001 received exact Mystery Pack message & button ONCE
    const depCalls = calls.filter(c => c.body.chat_id === '830001');
    assert.equal(depCalls.length, 1);
    assert.equal(depCalls[0].body.text, MYSTERY_PACK_AVAILABLE_MESSAGE);
    assert.deepEqual(depCalls[0].body.reply_markup, {
      inline_keyboard: [[{ text: '🎁 Open Zenivora', web_app: { url: TEST_APP_URL } }]]
    });

    // Ensure max retry cap constant stays bounded
    assert.ok(MAX_NOTIFY_RETRY_ATTEMPTS >= 3 && MAX_NOTIFY_RETRY_ATTEMPTS <= 10);
  });
});

test('Referral inline Turnstile verification in worker.js and server.js enforces expectedHostname and expectedAction', () => {
  const root = process.cwd();
  const workerSrc = fs.readFileSync(path.join(root, 'worker.js'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(root, 'server.js'), 'utf8');

  // Both runtimes must merge referral_verify when TURNSTILE_EXPECTED_ACTION is set
  assert.ok(workerSrc.includes("...new Set([...envActions, 'referral_verify'])"));
  assert.ok(serverSrc.includes("...new Set([...envActions, 'referral_verify'])"));
  assert.ok(serverSrc.includes('resolveServerReferralTurnstileExpectations(tsCfg)'));

  // worker.js and _worker.js remain byte-for-byte identical
  const underscoreSrc = fs.readFileSync(path.join(root, '_worker.js'), 'utf8');
  assert.equal(workerSrc, underscoreSrc);
});

import { isAmbiguousDeliveryError } from './notifications.js';

test('isAmbiguousDeliveryError flags AbortError/timeout/expired lease but not explicit HTTP errors', () => {
  assert.equal(isAmbiguousDeliveryError({ name: 'AbortError' }), true);
  assert.equal(isAmbiguousDeliveryError({ reason: 'TIMEOUT' }), true);
  assert.equal(isAmbiguousDeliveryError({ reason: 'NETWORK_ERROR' }), true);
  assert.equal(isAmbiguousDeliveryError({ reason: 'EXPIRED_SENDING_LEASE' }), true);
  assert.equal(isAmbiguousDeliveryError({ statusCode: 429 }), false);
  assert.equal(isAmbiguousDeliveryError({ statusCode: 500 }), false);
  assert.equal(isAmbiguousDeliveryError({ statusCode: 403 }), false);
  assert.equal(classifyTelegramDeliveryError({ reason: 'TIMEOUT' }).ambiguous, true);
  assert.equal(classifyTelegramDeliveryError({ statusCode: 502 }).ambiguous, false);
});

test('Worker scheduled() marks AbortError timeout as ambiguous_timeout and suppresses duplicate retries', async () => {
  const liveNow = Date.now();
  const liveClaimAt = liveNow - DAY_MS - 60_000;
  const liveReadyAt = liveClaimAt + DAY_MS;

  const kv = createNotifyMemoryKV({
    'zenivora:users:index': JSON.stringify(['840001']),
    'zenivora:user:840001': JSON.stringify({
      userId: '840001',
      firstName: 'TimeoutUser',
      welcomePackGranted: true,
      giftPacksAvailable: 0,
      giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_840001', totalAwarded: 1 },
      miningPackageMigrationV1: true,
      lastFreeMiningClaimAt: liveClaimAt,
      nextFreeMiningClaimAt: liveReadyAt
    })
  });

  let fetchAttempts = 0;
  await withMockNotifyFetch(async () => {
    fetchAttempts += 1;
    const err = new Error('The operation was aborted');
    err.name = 'AbortError';
    throw err;
  }, async () => {
    const env = { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, WEBAPP_URL: TEST_APP_URL };
    const runCron = async () => {
      const ps = [];
      await worker.scheduled({}, env, { waitUntil: (p) => ps.push(p) });
      await Promise.all(ps);
    };
    await runCron();
    // Second and third cron ticks must NOT blindly retry the ambiguous timeout
    await runCron();
    await runCron();
  });

  assert.equal(fetchAttempts, 1);
  const eventId = `daily_profit:840001:${liveReadyAt}`;
  const rec = JSON.parse(await kv.get(`${NOTIFY_KEY_PREFIX}${eventId}`));
  assert.equal(rec.status, 'ambiguous_timeout');
  assert.equal(rec.reason, 'AMBIGUOUS_DELIVERY_TIMEOUT');
  const queue = JSON.parse((await kv.get(NOTIFY_RETRY_QUEUE_KEY)) || '[]');
  assert.deepEqual(queue, []);
});

test('Worker scheduled() suppresses blind re-send when a sending lease expires mid-request', async () => {
  const liveNow = Date.now();
  const eventId = 'mystery_pack:840002:referral:staleLease1';
  const kv = createNotifyMemoryKV({
    'zenivora:users:index': JSON.stringify(['840002']),
    'zenivora:user:840002': JSON.stringify({
      userId: '840002',
      firstName: 'StaleLeaseUser',
      welcomePackGranted: true,
      giftPacksAvailable: 0,
      giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_840002', totalAwarded: 1 },
      miningPackageMigrationV1: true
    }),
    [NOTIFY_RETRY_QUEUE_KEY]: JSON.stringify([eventId]),
    [`${NOTIFY_KEY_PREFIX}${eventId}`]: JSON.stringify({
      eventId,
      eventType: 'mystery_pack_available',
      source: 'referral',
      userId: '840002',
      text: MYSTERY_PACK_AVAILABLE_MESSAGE,
      replyMarkup: { inline_keyboard: [[{ text: '🎁 Open Zenivora', web_app: { url: TEST_APP_URL } }]] },
      status: 'sending',
      startedAt: liveNow - 10 * 60 * 1000, // lease expired (> 2 min)
      attempts: 1
    })
  });

  let fetchCalls = 0;
  await withMockNotifyFetch(async () => {
    fetchCalls += 1;
    return new Response(JSON.stringify({ ok: true, result: { message_id: 999 } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }, async () => {
    const env = { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, WEBAPP_URL: TEST_APP_URL };
    const ps = [];
    await worker.scheduled({}, env, { waitUntil: (p) => ps.push(p) });
    await Promise.all(ps);
  });

  assert.equal(fetchCalls, 0);
  const rec = JSON.parse(await kv.get(`${NOTIFY_KEY_PREFIX}${eventId}`));
  assert.equal(rec.status, 'ambiguous_timeout');
  assert.equal(rec.reason, 'EXPIRED_SENDING_LEASE');
  const queue = JSON.parse((await kv.get(NOTIFY_RETRY_QUEUE_KEY)) || '[]');
  assert.deepEqual(queue, []);
});

test('Overlapping concurrent Worker scheduled() runs deliver Daily Profit exactly once', async () => {
  const liveNow = Date.now();
  const liveClaimAt = liveNow - DAY_MS - 60_000;
  const liveReadyAt = liveClaimAt + DAY_MS;
  const kv = createNotifyMemoryKV({
    'zenivora:users:index': JSON.stringify(['840003']),
    'zenivora:user:840003': JSON.stringify({
      userId: '840003',
      firstName: 'ConcurrentUser',
      welcomePackGranted: true,
      giftPacksAvailable: 0,
      giftPackStats: { welcomePackGranted: true, welcomePackGrantId: 'WELCOME_840003', totalAwarded: 1 },
      miningPackageMigrationV1: true,
      lastFreeMiningClaimAt: liveClaimAt,
      nextFreeMiningClaimAt: liveReadyAt
    })
  });

  let sendCount = 0;
  await withMockNotifyFetch(async () => {
    sendCount += 1;
    await new Promise(r => setTimeout(r, 25));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }, async () => {
    const env = { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN, WEBAPP_URL: TEST_APP_URL };
    const runCron = async () => {
      const ps = [];
      await worker.scheduled({}, env, { waitUntil: (p) => ps.push(p) });
      await Promise.all(ps);
    };
    await Promise.all([runCron(), runCron(), runCron()]);
  });

  assert.equal(sendCount, 1);
});



