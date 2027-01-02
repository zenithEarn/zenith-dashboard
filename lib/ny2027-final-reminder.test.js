import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  NY2027_FINAL_REMINDER_ID,
  NY2027_FINAL_REMINDER_STATUS_KEY,
  NY2027_FINAL_REMINDER_DEADLINE_ISO,
  NY2027_FINAL_REMINDER_DEADLINE_MS,
  NY2027_FINAL_REMINDER_DEADLINE_DISPLAY,
  NY2027_FINAL_REMINDER_EVENT_ENDED_TEXT,
  NY2027_FINAL_REMINDER_BANNER_PATH,
  NY2027_FINAL_REMINDER_EDIT_INTERVAL_MS,
  formatFinalReminderCountdown,
  buildFinalReminderCaption,
  classifyTelegramEditCaptionError,
  shouldRunFinalReminderEditPass
} from './ny2027-final-reminder.js';
import { NY2027_BROADCAST_ID, NY2027_BROADCAST_STATUS_KEY } from './ny2027-broadcast.js';

const TEST_ADMIN_SECRET = 'test-ny2027-final-reminder-admin-secret';
const TEST_BOT_TOKEN = '888888:MOCK_FINAL_REMINDER_TOKEN_SAFE';

const EXPECTED_TEMPLATE = [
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
  '4 JANUARY 2027 — 10:15:48 UTC',
  '🚀 Don\'t miss this opportunity!',
  'ZENIVORA — Mine • Earn • Grow'
].join('\n');

function createMockKV(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]));
  return {
    async get(key, type) {
      if (!map.has(key)) return null;
      const val = map.get(key);
      if (type === 'json') return JSON.parse(val);
      return val;
    },
    async put(key, value) {
      map.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    },
    async delete(key) {
      map.delete(key);
    },
    async list({ prefix = '', cursor } = {}) {
      const keys = [];
      for (const k of map.keys()) {
        if (k.startsWith(prefix)) keys.push({ name: k });
      }
      return { keys, list_complete: true, cursor: cursor || '' };
    }
  };
}

function makeEnv(kvInitial = {}, extra = {}) {
  const kv = createMockKV(kvInitial);
  const env = {
    ZENIVORA_KV: kv,
    ADMIN_SECRET: TEST_ADMIN_SECRET,
    TELEGRAM_BOT_TOKEN: TEST_BOT_TOKEN,
    WEBAPP_URL: 'https://zenithearn.github.io/zenith-dashboard/',
    ...extra
  };
  env.REFERRAL_GIFT_DO = createDurableObjectNamespace(ReferralGiftCoordinator, { env });
  return { env, kv };
}

function adminReq(path, { method = 'GET', body, auth = true } = {}) {
  const headers = {};
  if (auth) headers['X-Admin-Secret'] = TEST_ADMIN_SECRET;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  return new Request(`https://zenith-backend.hamidalipq.workers.dev${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
}

function mockResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

async function callDO(env, path, body = {}) {
  const id = env.REFERRAL_GIFT_DO.idFromName(`broadcast:${NY2027_FINAL_REMINDER_ID}`);
  const stub = env.REFERRAL_GIFT_DO.get(id);
  const res = await stub.fetch(new Request(`https://do.internal${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  }));
  return { status: res.status, data: await res.json() };
}

test('Final reminder constants, banner JPEG asset, and caption match exact spec (<1024 chars, no buttons)', () => {
  assert.equal(NY2027_FINAL_REMINDER_ID, 'ZENIVORA_NY2027_FINAL_REMINDER_48H');
  assert.notEqual(NY2027_FINAL_REMINDER_ID, NY2027_BROADCAST_ID);
  assert.notEqual(NY2027_FINAL_REMINDER_STATUS_KEY, NY2027_BROADCAST_STATUS_KEY);
  assert.equal(NY2027_FINAL_REMINDER_DEADLINE_ISO, '2027-01-04T10:15:48Z');
  assert.equal(NY2027_FINAL_REMINDER_DEADLINE_MS, Date.parse('2027-01-04T10:15:48Z'));
  assert.equal(NY2027_FINAL_REMINDER_DEADLINE_DISPLAY, '4 JANUARY 2027 — 10:15:48 UTC');
  assert.equal(NY2027_FINAL_REMINDER_EDIT_INTERVAL_MS, 5 * 60 * 1000);

  assert.ok(fs.existsSync(NY2027_FINAL_REMINDER_BANNER_PATH), `Missing ${NY2027_FINAL_REMINDER_BANNER_PATH}`);
  const buf = fs.readFileSync(NY2027_FINAL_REMINDER_BANNER_PATH);
  assert.ok(buf.length > 10_000, 'Banner JPEG must be non-empty');
  assert.equal(buf[0], 0xff);
  assert.equal(buf[1], 0xd8);
  assert.equal(buf[2], 0xff);

  const t1 = Date.parse('2027-01-02T00:55:22Z');
  const cap1 = buildFinalReminderCaption(t1);
  assert.equal(cap1, EXPECTED_TEMPLATE.replace('[DYNAMIC COUNTDOWN]', '2d 09:20:26'));
  assert.ok(cap1.length < 1024, `Caption length ${cap1.length} must be < 1024`);
  assert.ok(!cap1.includes('[DYNAMIC COUNTDOWN]'));

  const capEnded = buildFinalReminderCaption(NY2027_FINAL_REMINDER_DEADLINE_MS + 1000);
  assert.equal(capEnded, EXPECTED_TEMPLATE.replace('[DYNAMIC COUNTDOWN]', 'EVENT ENDED'));
  assert.ok(capEnded.length < 1024);
});

test('Countdown formatting covers >24h, <24h, exact deadline, and post-expiry', () => {
  assert.equal(formatFinalReminderCountdown(NY2027_FINAL_REMINDER_DEADLINE_MS, NY2027_FINAL_REMINDER_DEADLINE_MS - (2 * 86400 + 9 * 3600 + 20 * 60 + 26) * 1000), '2d 09:20:26');
  assert.equal(formatFinalReminderCountdown(NY2027_FINAL_REMINDER_DEADLINE_MS, NY2027_FINAL_REMINDER_DEADLINE_MS - (5 * 3600 + 4 * 60 + 9) * 1000), '05:04:09');
  assert.equal(formatFinalReminderCountdown(NY2027_FINAL_REMINDER_DEADLINE_MS, NY2027_FINAL_REMINDER_DEADLINE_MS), NY2027_FINAL_REMINDER_EVENT_ENDED_TEXT);
  assert.equal(formatFinalReminderCountdown(NY2027_FINAL_REMINDER_DEADLINE_MS, NY2027_FINAL_REMINDER_DEADLINE_MS + 60_000), NY2027_FINAL_REMINDER_EVENT_ENDED_TEXT);
});

test('editMessageCaption error classifier handles 429, not modified, gone, blocked, unavailable, and 5xx', () => {
  const rl = classifyTelegramEditCaptionError(429, { error_code: 429, description: 'Too Many Requests: retry after 12', parameters: { retry_after: 12 } }, TEST_BOT_TOKEN);
  assert.equal(rl.kind, 'rate_limited');
  assert.equal(rl.retryAfterMs, 12000);
  assert.equal(rl.disableEdit, false);

  const nm = classifyTelegramEditCaptionError(400, { error_code: 400, description: 'Bad Request: message is not modified' }, TEST_BOT_TOKEN);
  assert.equal(nm.kind, 'not_modified');
  assert.equal(nm.disableEdit, false);

  const gone = classifyTelegramEditCaptionError(400, { error_code: 400, description: 'Bad Request: message to edit not found' }, TEST_BOT_TOKEN);
  assert.equal(gone.kind, 'message_gone');
  assert.equal(gone.disableEdit, true);

  const blocked = classifyTelegramEditCaptionError(403, { error_code: 403, description: 'Forbidden: bot was blocked by the user' }, TEST_BOT_TOKEN);
  assert.equal(blocked.kind, 'blocked');
  assert.equal(blocked.disableEdit, true);

  const unavail = classifyTelegramEditCaptionError(400, { error_code: 400, description: 'Bad Request: chat not found' }, TEST_BOT_TOKEN);
  assert.equal(unavail.kind, 'chat_unavailable');
  assert.equal(unavail.disableEdit, true);

  const tr = classifyTelegramEditCaptionError(502, { error_code: 502, description: `Bad Gateway ${TEST_BOT_TOKEN}` }, TEST_BOT_TOKEN);
  assert.equal(tr.kind, 'transient');
  assert.equal(tr.retryable, true);
  assert.ok(!tr.description.includes(TEST_BOT_TOKEN));
});

test('shouldRunFinalReminderEditPass enforces 5-minute interval and stops after final EVENT ENDED pass', () => {
  const t0 = NY2027_FINAL_REMINDER_DEADLINE_MS - 30 * 60 * 1000;
  assert.equal(shouldRunFinalReminderEditPass({ deliveredMessageCount: 0 }, t0).shouldRun, false);
  assert.equal(shouldRunFinalReminderEditPass({ deliveredMessageCount: 5, lastEditPassAt: 0 }, t0).shouldRun, true);
  assert.equal(shouldRunFinalReminderEditPass({ deliveredMessageCount: 5, lastEditPassAt: t0 }, t0 + 4 * 60 * 1000).shouldRun, false);
  assert.equal(shouldRunFinalReminderEditPass({ deliveredMessageCount: 5, lastEditPassAt: t0 }, t0 + 5 * 60 * 1000).shouldRun, true);
  assert.equal(shouldRunFinalReminderEditPass({ deliveredMessageCount: 5, lastEditPassAt: t0, editCursor: 2 }, t0 + 10_000).shouldRun, true);
  assert.equal(shouldRunFinalReminderEditPass({ deliveredMessageCount: 5, lastEditPassAt: t0, editRateLimitUntil: t0 + 120_000 }, t0 + 60_000).shouldRun, false);
  assert.equal(shouldRunFinalReminderEditPass({ deliveredMessageCount: 5, lastEditPassAt: NY2027_FINAL_REMINDER_DEADLINE_MS - 10_000, endedBroadcastUpdated: false }, NY2027_FINAL_REMINDER_DEADLINE_MS).mode, 'ended');
  assert.equal(shouldRunFinalReminderEditPass({ deliveredMessageCount: 5, lastEditPassAt: NY2027_FINAL_REMINDER_DEADLINE_MS, endedBroadcastUpdated: true }, NY2027_FINAL_REMINDER_DEADLINE_MS + 600_000).shouldRun, false);
});

test('All new /api/admin/broadcast/ny2027-final-reminder/* routes require admin auth', async () => {
  const { env } = makeEnv();
  const routes = [
    ['/api/admin/broadcast/ny2027-final-reminder/status', 'GET'],
    ['/api/admin/broadcast/ny2027-final-reminder/prepare', 'POST'],
    ['/api/admin/broadcast/ny2027-final-reminder/prepare-step', 'POST'],
    ['/api/admin/broadcast/ny2027-final-reminder/start', 'POST'],
    ['/api/admin/broadcast/ny2027-final-reminder/pause', 'POST'],
    ['/api/admin/broadcast/ny2027-final-reminder/resume', 'POST'],
    ['/api/admin/broadcast/ny2027-final-reminder/run-batch', 'POST'],
    ['/api/admin/broadcast/ny2027-final-reminder/run-countdown-edits', 'POST']
  ];
  for (const [path, method] of routes) {
    const res = await worker.fetch(adminReq(path, { method, body: method === 'POST' ? {} : undefined, auth: false }), env);
    assert.equal(res.status, 401, `${method} ${path} must reject unauthenticated requests`);
  }
});

test('Full flow: prepare, confirm gate, sendPhoto WITHOUT buttons, photoFileId caching, messageId persistence, duplicate prevention, live editMessageCaption updates, 429/blocked/gone/not_modified handling, EVENT ENDED pass & stop, and V1 isolation', async () => {
  const users = ['100001', '100002', '100003', '100004', '100005'];
  const { env, kv } = makeEnv({
    'zenivora:users:index': users,
    [NY2027_BROADCAST_STATUS_KEY]: {
      broadcastId: NY2027_BROADCAST_ID,
      status: 'running',
      authorized: true,
      totalRecipients: 2670,
      sentCount: 86
    }
  });

  const tSend = Date.parse('2027-01-03T10:15:48Z'); // exactly 1d 00:00:00 before deadline
  const sendCalls = [];
  const editCalls = [];
  let nextMsgId = 500;
  let editPhase = 'pass1';

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const urlStr = String(url);
    if (urlStr.includes('ny2027-final-reminder-banner.jpg')) {
      const bytes = fs.readFileSync(NY2027_FINAL_REMINDER_BANNER_PATH);
      return new Response(bytes, { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
    }
    if (urlStr.endsWith('/sendPhoto')) {
      const isFormData = init.body instanceof FormData;
      let payload;
      if (isFormData) {
        payload = {
          chat_id: init.body.get('chat_id'),
          caption: init.body.get('caption'),
          reply_markup: init.body.get('reply_markup'),
          uploadedBlob: true
        };
      } else {
        payload = JSON.parse(init.body);
      }
      sendCalls.push(payload);
      const msgId = ++nextMsgId;
      return mockResponse({
        ok: true,
        result: {
          message_id: msgId,
          photo: [{ file_id: 'CACHED_FR_FILE_ID_123' }]
        }
      });
    }
    if (urlStr.endsWith('/editMessageCaption')) {
      const payload = JSON.parse(init.body);
      editCalls.push({ phase: editPhase, ...payload });
      if (editPhase === 'rate_limit_once' && payload.chat_id === '100002') {
        editPhase = 'pass1_resume';
        return mockResponse({ ok: false, error_code: 429, description: 'Too Many Requests: retry after 10', parameters: { retry_after: 10 } }, 429);
      }
      if (payload.chat_id === '100003') {
        return mockResponse({ ok: false, error_code: 400, description: 'Bad Request: message to edit not found' }, 400);
      }
      if (payload.chat_id === '100004') {
        return mockResponse({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }, 403);
      }
      if (payload.chat_id === '100005') {
        return mockResponse({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' }, 400);
      }
      return mockResponse({ ok: true, result: { message_id: payload.message_id } });
    }
    throw new Error(`Unexpected external fetch: ${urlStr}`);
  };

  try {
    // 1. Prepare
    const prepRes = await worker.fetch(adminReq('/api/admin/broadcast/ny2027-final-reminder/prepare', { method: 'POST', body: { mode: 'fast' } }), env);
    assert.equal(prepRes.status, 200);
    const prepJson = await prepRes.json();
    assert.equal(prepJson.broadcast.broadcastId, NY2027_FINAL_REMINDER_ID);
    assert.equal(prepJson.broadcast.totalRecipients, 5);
    assert.equal(prepJson.broadcast.inlineButtons, false);

    // 2. Confirmation gate rejects missing/wrong campaignId
    const badStart = await worker.fetch(adminReq('/api/admin/broadcast/ny2027-final-reminder/start', {
      method: 'POST',
      body: { confirmSend: true, campaignId: NY2027_BROADCAST_ID }
    }), env);
    assert.equal(badStart.status, 400);

    // 3. Valid start
    const goodStart = await worker.fetch(adminReq('/api/admin/broadcast/ny2027-final-reminder/start', {
      method: 'POST',
      body: { confirmSend: true, campaignId: NY2027_FINAL_REMINDER_ID }
    }), env);
    assert.equal(goodStart.status, 200);

    // 4. Send batch via DO at exact tSend (1d 00:00:00 left)
    const sendBatch = await callDO(env, '/broadcast/final-reminder/run-batch', {
      now: tSend,
      batchSize: 10,
      skipDelayForTest: true
    });
    assert.equal(sendBatch.status, 200);
    assert.equal(sendBatch.data.batch.sent, 5);
    assert.equal(sendBatch.data.broadcast.status, 'completed');
    assert.equal(sendBatch.data.broadcast.deliveredMessageCount, 5);
    assert.equal(sendBatch.data.broadcast.hasCachedPhotoFileId, true);
    assert.equal(sendCalls.length, 5);

    // First send uploads banner blob; subsequent 4 reuse cached photoFileId
    assert.equal(sendCalls[0].uploadedBlob, true);
    for (let i = 1; i < 5; i++) {
      assert.equal(sendCalls[i].photo, 'CACHED_FR_FILE_ID_123');
    }
    // Verify ZERO inline buttons and exact countdown caption on every send
    for (const c of sendCalls) {
      assert.ok(!c.reply_markup, 'Must NOT attach reply_markup / Open Now button');
      assert.ok(c.caption.includes('1d 00:00:00'));
      assert.ok(c.caption.includes('4 JANUARY 2027 — 10:15:48 UTC'));
      assert.ok(c.caption.length < 1024);
    }

    // Re-running send batch never sends duplicates
    const dupRun = await callDO(env, '/broadcast/final-reminder/run-batch', { now: tSend + 60_000, batchSize: 10, skipDelayForTest: true });
    assert.equal(dupRun.data.skipped, true);
    assert.equal(dupRun.data.reason, 'ALREADY_COMPLETED');
    assert.equal(sendCalls.length, 5);

    // 5. Countdown edit at SAME timestamp skips all 5 (no duplicate edits)
    const sameTsEdit = await callDO(env, '/broadcast/final-reminder/run-countdown-edits', {
      now: tSend,
      batchSize: 10,
      skipDelayForTest: true,
      forceEditPass: true
    });
    assert.equal(sameTsEdit.status, 200);
    assert.equal(sameTsEdit.data.batch.skipped, 5);
    assert.equal(editCalls.length, 0);

    // 6. Countdown edit pass 5 min later hits 429 on 100002, persists editCursor cleanly
    const tEdit1 = tSend + 5 * 60 * 1000;
    editPhase = 'rate_limit_once';
    const editRl = await callDO(env, '/broadcast/final-reminder/run-countdown-edits', {
      now: tEdit1,
      batchSize: 10,
      concurrency: 1,
      skipDelayForTest: true
    });
    assert.equal(editRl.status, 200);
    assert.equal(editRl.data.rateLimited, true);
    assert.equal(editRl.data.broadcast.editCursor, 1); // stopped AT 100002
    assert.equal(editRl.data.broadcast.editStats.rateLimitHits, 1);

    // Retry while rate-limited skips cleanly
    const editBlockedByRl = await callDO(env, '/broadcast/final-reminder/run-countdown-edits', {
      now: tEdit1 + 1000,
      batchSize: 10,
      skipDelayForTest: true
    });
    assert.equal(editBlockedByRl.data.skipped, true);
    assert.equal(editBlockedByRl.data.reason, 'EDIT_RATE_LIMITED');

    // Resume after 10s retry_after finishes 100002..100005 (handles gone, blocked, not_modified)
    const editResume = await callDO(env, '/broadcast/final-reminder/run-countdown-edits', {
      now: tEdit1 + 15_000,
      batchSize: 10,
      concurrency: 2,
      skipDelayForTest: true
    });
    assert.equal(editResume.status, 200);
    assert.equal(editResume.data.rateLimited, false);
    assert.equal(editResume.data.broadcast.editCursor, 5);
    assert.equal(editResume.data.broadcast.editStats.goneCount, 1);
    assert.equal(editResume.data.broadcast.editStats.blockedCount, 1);
    assert.equal(editResume.data.broadcast.editStats.notModifiedCount, 1);
    assert.equal(sendCalls.length, 5, 'Countdown edits must NEVER resend sendPhoto');

    // 7. Post-deadline pass updates active messages to EVENT ENDED (skips gone/blocked)
    const tAfter = NY2027_FINAL_REMINDER_DEADLINE_MS + 60_000;
    editPhase = 'ended';
    const endedPass = await callDO(env, '/broadcast/final-reminder/run-countdown-edits', {
      now: tAfter,
      batchSize: 10,
      skipDelayForTest: true
    });
    assert.equal(endedPass.status, 200);
    assert.equal(endedPass.data.mode, 'ended');
    assert.equal(endedPass.data.countdownText, 'EVENT ENDED');
    assert.equal(endedPass.data.broadcast.endedBroadcastUpdated, true);
    const endedTargets = editCalls.filter(c => c.phase === 'ended').map(c => c.chat_id).sort();
    assert.deepEqual(endedTargets, ['100001', '100002', '100005']); // 100003 gone, 100004 blocked skipped permanently
    for (const c of editCalls.filter(x => x.phase === 'ended')) {
      assert.ok(c.caption.includes('EVENT ENDED'));
    }

    // Subsequent edit pass after deadline is permanently skipped
    const afterEndedCount = editCalls.length;
    const noopEnded = await callDO(env, '/broadcast/final-reminder/run-countdown-edits', {
      now: tAfter + 10 * 60 * 1000,
      batchSize: 10,
      skipDelayForTest: true
    });
    assert.equal(noopEnded.data.skipped, true);
    assert.equal(noopEnded.data.reason, 'ENDED_PASS_COMPLETE');
    assert.equal(editCalls.length, afterEndedCount);

    // Scheduled cron after ended pass also performs zero Telegram calls
    await worker.scheduled({ scheduledTime: tAfter + 15 * 60 * 1000 }, env, null);
    assert.equal(sendCalls.length, 5);
    assert.equal(editCalls.length, afterEndedCount);

    // 8. Verify V1 broadcast KV mirror is completely untouched
    const v1Raw = await kv.get(NY2027_BROADCAST_STATUS_KEY, 'json');
    assert.equal(v1Raw.broadcastId, NY2027_BROADCAST_ID);
    assert.equal(v1Raw.status, 'running');
    assert.equal(v1Raw.totalRecipients, 2670);
    assert.equal(v1Raw.sentCount, 86);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('worker.js and _worker.js remain byte-for-byte identical', () => {
  const wHash = crypto.createHash('sha256').update(fs.readFileSync('worker.js')).digest('hex');
  const _wHash = crypto.createHash('sha256').update(fs.readFileSync('_worker.js')).digest('hex');
  assert.equal(wHash, _wHash, 'worker.js and _worker.js SHA-256 mismatch');
});
