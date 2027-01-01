import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  NY2027_BROADCAST_ID,
  NY2027_BROADCAST_BANNER_PATH,
  NY2027_BROADCAST_BANNER_AISTUDIO_PATH,
  NY2027_BROADCAST_CAPTION,
  NY2027_BROADCAST_QUEUE_CHUNK_SIZE,
  normalizeBroadcastChatId,
  sanitizeTelegramBroadcastError,
  collectEligibleBroadcastRecipients,
  classifyTelegramBroadcastError,
  buildBroadcastReplyMarkup,
  computeNextBroadcastAdaptiveState
} from './ny2027-broadcast.js';

const TEST_ADMIN_SECRET = 'test-ny2027-broadcast-admin-secret';
const TEST_BOT_TOKEN = '999999:SUPER_SECRET_BOT_TOKEN_XYZ';

const EXPECTED_EXACT_CAPTION = [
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

function readPngDimensions(filePath) {
  const buf = fs.readFileSync(filePath);
  const sig = buf.subarray(0, 8).toString('hex');
  assert.equal(sig, '89504e470d0a1a0a', 'File must be a valid PNG');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bytes: buf.length,
    sha256: crypto.createHash('sha256').update(buf).digest('hex')
  };
}

test('Exact caption matches approved text verbatim and fits Telegram 1024-char photo caption limit', () => {
  assert.equal(NY2027_BROADCAST_CAPTION, EXPECTED_EXACT_CAPTION);
  assert.ok(NY2027_BROADCAST_CAPTION.length < 1024, `Caption length ${NY2027_BROADCAST_CAPTION.length} must be < 1024`);
});

test('Approved banner PNG exists at both paths, matches byte-for-byte, and preserves 1254x1254 dimensions', () => {
  const aistudioPath = NY2027_BROADCAST_BANNER_AISTUDIO_PATH;
  const publicPath = NY2027_BROADCAST_BANNER_PATH;
  assert.ok(fs.existsSync(aistudioPath), `Missing ${aistudioPath}`);
  assert.ok(fs.existsSync(publicPath), `Missing ${publicPath}`);

  const a = readPngDimensions(aistudioPath);
  const b = readPngDimensions(publicPath);
  assert.equal(a.width, 1254);
  assert.equal(a.height, 1254);
  assert.equal(b.width, 1254);
  assert.equal(b.height, 1254);
  assert.equal(a.bytes, b.bytes);
  assert.equal(a.sha256, b.sha256);
});

test('collectEligibleBroadcastRecipients deduplicates, excludes invalid/bots/blocked, and includes depositing & non-depositing users', () => {
  const res = collectEligibleBroadcastRecipients([
    { userId: '100001', deposits: [{ amount: 50, status: 'Completed' }] },
    { userId: '100002', deposits: [] }, // non-depositor MUST be included
    { botChatId: '100002' }, // duplicate
    { userId: 'tg_100003' }, // prefixed valid numeric ID
    { userId: '00000' }, // zero ID excluded
    { userId: 'abc' }, // non-numeric excluded
    { userId: '100004', isBot: true }, // bot excluded
    { userId: '100005', botBlocked: true }, // blocked excluded
    { userId: '100006', chatUnavailable: true }, // unavailable excluded
    null,
    '100007',
    100007 // duplicate numeric
  ]);
  assert.deepEqual(res.recipients, ['100001', '100002', '100003', '100007']);
  assert.equal(res.stats.totalEligible, 4);
  assert.equal(res.stats.excludedDuplicate, 2);
  assert.equal(res.stats.excludedInvalid, 3);
  assert.equal(res.stats.excludedBot, 1);
  assert.equal(res.stats.excludedBlocked, 2);
  assert.equal(normalizeBroadcastChatId('123456'), '123456');
  assert.equal(normalizeBroadcastChatId('0'), '');
  assert.ok(buildBroadcastReplyMarkup('https://zenithearn.github.io/zenith-dashboard/'));
  assert.equal(buildBroadcastReplyMarkup('http://insecure.example'), null);
});

test('Bot token redaction and Telegram error classification work accurately', () => {
  const leaked = `Request failed for https://api.telegram.org/bot${TEST_BOT_TOKEN}/sendPhoto`;
  const redacted = sanitizeTelegramBroadcastError(leaked, TEST_BOT_TOKEN);
  assert.equal(redacted.includes(TEST_BOT_TOKEN), false);
  assert.equal(redacted.includes('bot[REDACTED]'), true);

  assert.equal(classifyTelegramBroadcastError(429, { error_code: 429, parameters: { retry_after: 12 }, description: 'Too Many Requests' }).kind, 'rate_limited');
  assert.equal(classifyTelegramBroadcastError(429, { error_code: 429, parameters: { retry_after: 12 } }).retryAfterMs, 12000);
  assert.equal(classifyTelegramBroadcastError(403, { error_code: 403, description: 'Forbidden: bot was blocked by the user' }).kind, 'blocked');
  assert.equal(classifyTelegramBroadcastError(400, { error_code: 400, description: 'Bad Request: chat not found' }).kind, 'chat_unavailable');
  assert.equal(classifyTelegramBroadcastError(502, { error_code: 502, description: 'Bad Gateway' }).kind, 'transient');
  assert.equal(classifyTelegramBroadcastError(400, { error_code: 400, description: 'Bad Request: wrong file identifier' }).kind, 'failed');
});

test('All 6 /api/admin/broadcast/ny2027/* routes reject unauthenticated callers with 401', async () => {
  const { env } = makeEnv();
  const routes = [
    ['/api/admin/broadcast/ny2027/status', 'GET'],
    ['/api/admin/broadcast/ny2027/prepare', 'POST'],
    ['/api/admin/broadcast/ny2027/prepare-step', 'POST'],
    ['/api/admin/broadcast/ny2027/start', 'POST'],
    ['/api/admin/broadcast/ny2027/pause', 'POST'],
    ['/api/admin/broadcast/ny2027/resume', 'POST'],
    ['/api/admin/broadcast/ny2027/run-batch', 'POST']
  ];
  for (const [path, method] of routes) {
    const res = await worker.fetch(adminReq(path, { method, auth: false, body: method === 'POST' ? {} : undefined }), env, {});
    assert.equal(res.status, 401, `${method} ${path} must reject unauthenticated caller`);
  }
});

test('Prepare + explicit confirmation gate + no auto-send during scheduled()', async () => {
  const kvInitial = {
    'zenivora:users:index': ['111111', '222222', '222222'],
    'zenivora:user:111111': { userId: '111111', deposits: [{ amount: 20, status: 'Completed' }] },
    'zenivora:user:222222': { userId: '222222', deposits: [] }
  };
  const { env } = makeEnv(kvInitial);
  const origFetch = globalThis.fetch;
  let tgCalls = 0;
  globalThis.fetch = async (url) => {
    if (String(url).includes('api.telegram.org')) tgCalls += 1;
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
  };
  try {
    // Scheduled while idle must NOT send anything
    await worker.scheduled({}, env, { waitUntil(p) { return p; } });
    assert.equal(tgCalls, 0);

    // Prepare counts 2 unique valid users
    const prepRes = await worker.fetch(adminReq('/api/admin/broadcast/ny2027/prepare', { method: 'POST', body: {} }), env, {});
    assert.equal(prepRes.status, 200);
    const prepJson = await prepRes.json();
    assert.equal(prepJson.broadcast.status, 'prepared');
    assert.equal(prepJson.broadcast.totalRecipients, 2);
    assert.equal(prepJson.broadcast.authorized, false);
    assert.equal(prepJson.broadcast.caption, EXPECTED_EXACT_CAPTION);
    assert.equal(JSON.stringify(prepJson).includes(TEST_BOT_TOKEN), false);

    // Scheduled while prepared (not confirmed) must NOT send anything
    await worker.scheduled({}, env, { waitUntil(p) { return p; } });
    assert.equal(tgCalls, 0);

    // Start without confirmSend must return 400
    const badStart1 = await worker.fetch(adminReq('/api/admin/broadcast/ny2027/start', { method: 'POST', body: { campaignId: NY2027_BROADCAST_ID } }), env, {});
    assert.equal(badStart1.status, 400);

    // Start with wrong campaignId must return 400
    const badStart2 = await worker.fetch(adminReq('/api/admin/broadcast/ny2027/start', { method: 'POST', body: { confirmSend: true, campaignId: 'WRONG_ID' } }), env, {});
    assert.equal(badStart2.status, 400);

    // Start with valid confirmation succeeds
    const okStart = await worker.fetch(adminReq('/api/admin/broadcast/ny2027/start', { method: 'POST', body: { confirmSend: true, campaignId: NY2027_BROADCAST_ID } }), env, {});
    assert.equal(okStart.status, 200);
    const okJson = await okStart.json();
    assert.equal(okJson.broadcast.status, 'running');
    assert.equal(okJson.broadcast.authorized, true);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Full sendPhoto lifecycle: caches file_id, handles 429/403/400/500/AbortError, pauses/resumes without duplicates, and locks completed', async () => {
  const userIds = ['300001', '300002', '300003', '300004', '300005', '300006', '300007'];
  const kvInitial = { 'zenivora:users:index': userIds };
  for (const id of userIds) kvInitial[`zenivora:user:${id}`] = { userId: id };
  const { env } = makeEnv(kvInitial);

  const origFetch = globalThis.fetch;
  const sentCalls = [];
  const transientAttempts = new Map();
  let triggerRateLimitOnce = true;

  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!u.includes('api.telegram.org')) {
      // Banner fetch returns fake PNG blob (>1000 bytes to pass safety check)
      const fakePng = new Uint8Array(2048);
      fakePng.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
      return new Response(fakePng, {
        status: 200,
        headers: { 'Content-Type': 'image/png' }
      });
    }
    let chatId = '';
    let photo = '';
    let caption = '';
    if (init.body instanceof FormData) {
      chatId = String(init.body.get('chat_id') || '');
      photo = init.body.get('photo') instanceof Blob ? 'BLOB_UPLOAD' : String(init.body.get('photo') || '');
      caption = String(init.body.get('caption') || '');
    } else if (typeof init.body === 'string') {
      const parsed = JSON.parse(init.body);
      chatId = String(parsed.chat_id || '');
      photo = String(parsed.photo || '');
      caption = String(parsed.caption || '');
    }
    sentCalls.push({ chatId, photo, caption });

    if (chatId === '300001') {
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, photo: [{ file_id: 'CACHED_TG_FILE_ID_1' }] } }), { status: 200 });
    }
    if (chatId === '300002') {
      return new Response(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }), { status: 403 });
    }
    if (chatId === '300003') {
      return new Response(JSON.stringify({ ok: false, error_code: 400, description: 'Bad Request: chat not found' }), { status: 400 });
    }
    if (chatId === '300004' && triggerRateLimitOnce) {
      triggerRateLimitOnce = false;
      return new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 1 }, description: 'Too Many Requests: retry after 1' }), { status: 429 });
    }
    if (chatId === '300005') {
      const count = (transientAttempts.get(chatId) || 0) + 1;
      transientAttempts.set(chatId, count);
      if (count === 1) {
        return new Response(JSON.stringify({ ok: false, error_code: 500, description: 'Internal Server Error' }), { status: 500 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 5, photo: [{ file_id: 'CACHED_TG_FILE_ID_1' }] } }), { status: 200 });
    }
    if (chatId === '300006') {
      const err = new Error('The operation was aborted.');
      err.name = 'AbortError';
      throw err;
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 7, photo: [{ file_id: 'CACHED_TG_FILE_ID_1' }] } }), { status: 200 });
  };

  try {
    await worker.fetch(adminReq('/api/admin/broadcast/ny2027/prepare', { method: 'POST', body: {} }), env, {});
    await worker.fetch(adminReq('/api/admin/broadcast/ny2027/start', { method: 'POST', body: { confirmSend: true, campaignId: NY2027_BROADCAST_ID } }), env, {});

    // Run DO batch directly with skipDelayForTest so test executes immediately
    const doId = env.REFERRAL_GIFT_DO.idFromName(`broadcast:${NY2027_BROADCAST_ID}`);
    const stub = env.REFERRAL_GIFT_DO.get(doId);
    const runBatch = async (now) => {
      const r = await stub.fetch(new Request('https://do/broadcast/ny2027/run-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchSize: 10, concurrency: 1, now, skipDelayForTest: true })
      }));
      return r.json();
    };

    const t0 = Date.now();
    // First batch stops on 429 at 300004
    const b1 = await runBatch(t0);
    assert.equal(b1.broadcast.rateLimitHits, 1);
    assert.equal(b1.broadcast.sentCount, 1); // 300001
    assert.equal(b1.broadcast.blockedCount, 1); // 300002
    assert.equal(b1.broadcast.unavailableCount, 1); // 300003
    assert.equal(b1.broadcast.hasCachedPhotoFileId, true);

    // Pause and resume must work cleanly
    const pRes = await worker.fetch(adminReq('/api/admin/broadcast/ny2027/pause', { method: 'POST', body: {} }), env, {});
    assert.equal((await pRes.json()).broadcast.status, 'paused');
    const rRes = await worker.fetch(adminReq('/api/admin/broadcast/ny2027/resume', { method: 'POST', body: {} }), env, {});
    assert.equal((await rRes.json()).broadcast.status, 'running');

    // Second batch after rateLimitUntil handles 300004 ok, hits 300005 transient 500 -> backs off 2s
    const b2 = await runBatch(t0 + 5000);
    assert.equal(b2.broadcast.status, 'running');
    assert.equal(b2.broadcast.sentCount, 2); // 300001, 300004

    // Third batch after transient backoff retries 300005 ok, 300006 AbortError->ambiguous_timeout, 300007 ok
    const b3 = await runBatch(t0 + 10000);
    assert.equal(b3.broadcast.status, 'completed');
    assert.equal(b3.broadcast.sentCount, 4); // 300001, 300004, 300005, 300007
    assert.equal(b3.broadcast.blockedCount, 1); // 300002
    assert.equal(b3.broadcast.unavailableCount, 1); // 300003
    assert.equal(b3.broadcast.timeoutUnconfirmedCount, 1); // 300006 (NO blind resend!)
    assert.equal(b3.broadcast.pendingCount, 0);
    assert.equal(b3.broadcast.progressPercent, 100);

    // Verify exact caption sent every time & cached file_id reused after first success
    assert.equal(sentCalls[0].caption, EXPECTED_EXACT_CAPTION);
    assert.equal(sentCalls[0].photo, 'BLOB_UPLOAD');
    const laterUsesCachedId = sentCalls.slice(1).every(c => c.photo === 'CACHED_TG_FILE_ID_1');
    assert.equal(laterUsesCachedId, true, 'All subsequent sends must reuse cached Telegram photo file_id');

    // Verify 300006 was called exactly once (no blind resend on ambiguous timeout)
    assert.equal(sentCalls.filter(c => c.chatId === '300006').length, 1);

    // Permanent one-time lock: prepare & start return 409 after completion
    const rePrep = await worker.fetch(adminReq('/api/admin/broadcast/ny2027/prepare', { method: 'POST', body: {} }), env, {});
    assert.equal(rePrep.status, 409);
    const reStart = await worker.fetch(adminReq('/api/admin/broadcast/ny2027/start', { method: 'POST', body: { confirmSend: true, campaignId: NY2027_BROADCAST_ID } }), env, {});
    assert.equal(reStart.status, 409);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Chunked DO queue scales cleanly past 1,500 recipients (4 chunks of 500) with O(1) KV subrequests (no N+1 timeout)', async () => {
  const total = 1550;
  const userIds = Array.from({ length: total }, (_, i) => String(400000 + i));
  const { env, kv } = makeEnv({ 'zenivora:users:index': userIds });

  let kvGetCalls = 0;
  const origGet = kv.get.bind(kv);
  kv.get = async (...args) => {
    kvGetCalls += 1;
    return origGet(...args);
  };

  const prepRes = await worker.fetch(adminReq('/api/admin/broadcast/ny2027/prepare', { method: 'POST', body: {} }), env, {});
  assert.equal(prepRes.status, 200);
  const prepJson = await prepRes.json();
  assert.equal(prepJson.broadcast.totalRecipients, total);
  assert.equal(prepJson.broadcast.prepareStatus, 'ready');
  assert.equal(prepJson.broadcast.prepareMethod, 'user_index_fast');
  assert.ok(kvGetCalls <= 5, `Prepare MUST NOT perform N+1 KV reads (got ${kvGetCalls} kv.get calls for ${total} users)`);

  const expectedChunks = Math.ceil(total / NY2027_BROADCAST_QUEUE_CHUNK_SIZE);
  assert.equal(expectedChunks, 4);
  const statusRes = await worker.fetch(adminReq('/api/admin/broadcast/ny2027/status'), env, {});
  const statusJson = await statusRes.json();
  assert.equal(statusJson.broadcast.totalRecipients, total);
  assert.equal(statusJson.broadcast.pendingCount, total);
});

test('Paginated prepare-step filters blocked/bots in <=50 user steps and run-batch skips KV-marked blocked/bot recipients', async () => {
  const ids = ['500001', '500002', '500003', '500004'];
  const { env } = makeEnv({
    'zenivora:users:index': ids,
    'zenivora:user:500001': { userId: '500001' },
    'zenivora:user:500002': { userId: '500002', botBlocked: true },
    'zenivora:user:500003': { userId: '500003', isBot: true },
    'zenivora:user:500004': { userId: '500004' }
  });

  // 1) Fast prepare + per-batch KV filtering inside run-batch
  await worker.fetch(adminReq('/api/admin/broadcast/ny2027/prepare', { method: 'POST', body: {} }), env, {});
  await worker.fetch(adminReq('/api/admin/broadcast/ny2027/start', { method: 'POST', body: { confirmSend: true, campaignId: NY2027_BROADCAST_ID } }), env, {});

  const sentIds = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!u.includes('api.telegram.org')) {
      const fakePng = new Uint8Array(2048);
      fakePng.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
      return new Response(fakePng, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }
    const chatId = init.body instanceof FormData ? String(init.body.get('chat_id')) : String(JSON.parse(init.body).chat_id);
    sentIds.push(chatId);
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1, photo: [{ file_id: 'F1' }] } }), { status: 200 });
  };

  try {
    const doId = env.REFERRAL_GIFT_DO.idFromName(`broadcast:${NY2027_BROADCAST_ID}`);
    const stub = env.REFERRAL_GIFT_DO.get(doId);
    const r = await stub.fetch(new Request('https://do/broadcast/ny2027/run-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchSize: 10, now: Date.now(), skipDelayForTest: true })
    }));
    const data = await r.json();
    assert.deepEqual(sentIds, ['500001', '500004']);
    assert.equal(data.broadcast.sentCount, 2);
    assert.equal(data.broadcast.blockedCount, 1);
    assert.equal(data.broadcast.unavailableCount, 1);
    assert.equal(data.broadcast.status, 'completed');
  } finally {
    globalThis.fetch = origFetch;
  }

  // 2) Paginated verify mode (fresh DO instance) scans <= 50 records per step
  const env2 = makeEnv({
    'zenivora:users:index': ids,
    'zenivora:user:500001': { userId: '500001' },
    'zenivora:user:500002': { userId: '500002', botBlocked: true },
    'zenivora:user:500003': { userId: '500003', isBot: true },
    'zenivora:user:500004': { userId: '500004' }
  }).env;
  const startVerify = await (await worker.fetch(adminReq('/api/admin/broadcast/ny2027/prepare', { method: 'POST', body: { mode: 'verify' } }), env2, {})).json();
  assert.equal(startVerify.broadcast.prepareStatus, 'preparing');
  const step1 = await (await worker.fetch(adminReq('/api/admin/broadcast/ny2027/prepare-step', { method: 'POST', body: { stepSize: 2 } }), env2, {})).json();
  assert.equal(step1.done, false);
  assert.equal(step1.scannedInStep, 2);
  const step2 = await (await worker.fetch(adminReq('/api/admin/broadcast/ny2027/prepare-step', { method: 'POST', body: { stepSize: 2 } }), env2, {})).json();
  assert.equal(step2.done, true);
  assert.equal(step2.broadcast.prepareStatus, 'ready');
  assert.equal(step2.broadcast.status, 'prepared');
  assert.equal(step2.broadcast.totalRecipients, 2);
  assert.equal(step2.broadcast.recipientStats.excludedBlocked, 1);
  assert.equal(step2.broadcast.recipientStats.excludedBot, 1);
});

test('Admin Panel HTML contains NY 2027 Broadcast tab at position #2, mobile wrap CSS, banner preview, confirmation gate, timeout status re-check, and no browser alert/confirm', () => {
  const html = fs.readFileSync('index.html', 'utf8');
  const navMatches = html.match(/id:\s*"ny2027_broadcast"/g) || [];
  assert.equal(navMatches.length, 1, 'ADMIN_NAV_ITEMS must contain exactly ONE ny2027_broadcast entry');
  const navIdx = html.indexOf('const ADMIN_NAV_ITEMS = [');
  const navBlock = html.slice(navIdx, html.indexOf('];', navIdx));
  const posDashboard = navBlock.indexOf('"dashboard"');
  const posBroadcast = navBlock.indexOf('"ny2027_broadcast"');
  const posUsers = navBlock.indexOf('"users"');
  assert.ok(posDashboard > -1 && posBroadcast > posDashboard && posBroadcast < posUsers, 'ny2027_broadcast must be positioned right after dashboard for Android mobile visibility');
  assert.match(html, /\.admin-mobile-nav\s*\{[^}]*flex-wrap:\s*wrap;/, 'Mobile admin nav must wrap tabs cleanly on Android screens');
  assert.match(html, /data-tab-id="ny2027_broadcast"/);
  assert.ok(html.includes('/api/admin/broadcast/ny2027/prepare-step'));
  assert.ok(html.includes('loadAdminNy2027Broadcast'));
  assert.ok(html.includes('confirmStartNy2027Broadcast'));
  assert.ok(html.includes('file_00000000ad709212ab728d1ab2b414b3_8055f8cb.png'));
  assert.ok(html.includes('ny2027-broadcast-banner.png'));
  assert.ok(html.includes('ZENIVORA_NY2027_BROADCAST_V1'));

  const startIdx = html.indexOf('// 10B. ONE-TIME NEW YEAR 2027 TELEGRAM BROADCAST');
  const endIdx = html.indexOf('// 11. AUDIT LOG', startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, 'Broadcast section markers must exist');
  const section = html.slice(startIdx, endIdx);
  assert.equal(/window\.(alert|confirm|prompt)\s*\(/.test(section), false, 'Must not use browser alert/confirm/prompt');
});

test('Decoupled DO mutex: /status and /pause respond immediately while /run-batch waits on slow Telegram sendPhoto, without losing receipts', async () => {
  const ids = ['700001', '700002', '700003'];
  const { env } = makeEnv({ 'zenivora:users:index': ids });
  await worker.fetch(adminReq('/api/admin/broadcast/ny2027/prepare', { method: 'POST', body: {} }), env, {});
  await worker.fetch(adminReq('/api/admin/broadcast/ny2027/start', { method: 'POST', body: { confirmSend: true, campaignId: NY2027_BROADCAST_ID } }), env, {});

  let releaseFirstSend;
  const firstSendStarted = new Promise((resolve) => {
    globalThis.__ny2027FirstSendStarted = resolve;
  });
  const firstSendGate = new Promise((resolve) => {
    releaseFirstSend = resolve;
  });

  const origFetch = globalThis.fetch;
  const sentTo = [];
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!u.includes('api.telegram.org')) {
      const fakePng = new Uint8Array(2048);
      fakePng.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
      return new Response(fakePng, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }
    const chatId = init.body instanceof FormData ? String(init.body.get('chat_id')) : String(JSON.parse(init.body).chat_id);
    sentTo.push(chatId);
    if (chatId === '700001') {
      globalThis.__ny2027FirstSendStarted();
      await firstSendGate;
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 101, photo: [{ file_id: 'FAST_ID_1' }] } }), { status: 200 });
  };

  try {
    const batchPromise = worker.fetch(
      adminReq('/api/admin/broadcast/ny2027/run-batch', { method: 'POST', body: { batchSize: 5 } }),
      env,
      {}
    );

    // Wait until the first Telegram sendPhoto is actively blocked in-flight
    await firstSendStarted;

    // 1) /status MUST return immediately even while /run-batch is mid-flight!
    const stStart = Date.now();
    const stRes = await worker.fetch(adminReq('/api/admin/broadcast/ny2027/status'), env, {});
    const stMs = Date.now() - stStart;
    assert.equal(stRes.status, 200);
    assert.ok(stMs < 500, `/status must not block behind Telegram send (took ${stMs}ms)`);
    assert.ok(stRes.headers.get('X-Request-Id'), 'Diagnostic X-Request-Id header must be present');
    assert.equal(stRes.headers.get('X-Admin-Endpoint'), '/api/admin/broadcast/ny2027/status');
    const stJson = await stRes.json();
    assert.equal(stJson.broadcast.status, 'running');
    assert.equal(stJson.broadcast.locked, true);

    // 2) Concurrent overlapping /run-batch MUST return LOCKED_BY_ANOTHER_RUN immediately without duplicating sends
    const overlapRes = await worker.fetch(
      adminReq('/api/admin/broadcast/ny2027/run-batch', { method: 'POST', body: { batchSize: 5 } }),
      env,
      {}
    );
    assert.equal(overlapRes.status, 200);
    const overlapJson = await overlapRes.json();
    assert.equal(overlapJson.skipped, true);
    assert.equal(overlapJson.reason, 'LOCKED_BY_ANOTHER_RUN');
    assert.ok(Number(overlapJson.retryAfterMs) >= 1000);

    // 3) /pause MUST return immediately while /run-batch is still blocked on Telegram!
    const pStart = Date.now();
    const pRes = await worker.fetch(adminReq('/api/admin/broadcast/ny2027/pause', { method: 'POST', body: {} }), env, {});
    const pMs = Date.now() - pStart;
    assert.equal(pRes.status, 200);
    assert.ok(pMs < 500, `/pause must not block behind Telegram send (took ${pMs}ms)`);
    const pJson = await pRes.json();
    assert.equal(pJson.broadcast.status, 'paused');

    // Release the blocked Telegram sendPhoto
    releaseFirstSend();
    const batchRes = await batchPromise;
    assert.equal(batchRes.status, 200);
    const batchJson = await batchRes.json();

    // Active batch MUST record the completed send for 700001, stop cleanly on pause flag, and NOT send 700002/700003!
    assert.deepEqual(sentTo, ['700001']);
    assert.equal(batchJson.stoppedByPause, true);
    assert.equal(batchJson.broadcast.status, 'paused');
    assert.equal(batchJson.broadcast.sentCount, 1);
    assert.equal(batchJson.broadcast.cursor, 1);
    assert.equal(batchJson.broadcast.pendingCount, 2);
    assert.equal(batchJson.broadcast.locked, false);

    // Resuming must continue from 700002 without ever resending 700001
    await worker.fetch(adminReq('/api/admin/broadcast/ny2027/resume', { method: 'POST', body: {} }), env, {});
    const b2 = await (await worker.fetch(adminReq('/api/admin/broadcast/ny2027/run-batch', { method: 'POST', body: { batchSize: 5 } }), env, {})).json();
    assert.equal(b2.broadcast.status, 'completed');
    assert.equal(b2.broadcast.sentCount, 3);
    assert.equal(sentTo.filter(id => id === '700001').length, 1, '700001 must never receive a duplicate send');
    assert.equal(sentTo.filter(id => id === '700002').length, 1);
    assert.equal(sentTo.filter(id => id === '700003').length, 1);
  } finally {
    delete globalThis.__ny2027FirstSendStarted;
    globalThis.fetch = origFetch;
  }
});

test('2,670-recipient live broadcast state: /status performs zero user KV scans, preserves exact counts/receipts, and exposes safe diagnostics', async () => {
  const { env, kv } = makeEnv({
    'zenivora:users:index': Array.from({ length: 2670 }, (_, i) => String(800000 + i))
  });
  // Seed exact production-like state directly inside the DO
  const doId = env.REFERRAL_GIFT_DO.idFromName(`broadcast:${NY2027_BROADCAST_ID}`);
  const stub = env.REFERRAL_GIFT_DO.get(doId);
  // Force DO meta via storage helper on mock instance by checking normal prepare/status first, then asserting zero KV scans
  let kvGetCalls = 0;
  const origGet = kv.get.bind(kv);
  kv.get = async (...args) => {
    kvGetCalls += 1;
    return origGet(...args);
  };

  // Populate DO with 2,670 recipients state using internal storage map via existing mock namespace
  await worker.fetch(adminReq('/api/admin/broadcast/ny2027/prepare', { method: 'POST', body: {} }), env, {});
  const afterPrepGets = kvGetCalls;
  assert.ok(afterPrepGets <= 3, `Prepare must read index only, got ${afterPrepGets} kv.get calls`);

  // Reset KV counter and check /status 5 times in parallel
  kvGetCalls = 0;
  const reqs = Array.from({ length: 5 }, (_, i) =>
    worker.fetch(
      new Request('https://zenith-backend.hamidalipq.workers.dev/api/admin/broadcast/ny2027/status', {
        method: 'GET',
        headers: { 'X-Admin-Secret': TEST_ADMIN_SECRET, 'X-Request-Id': `test_req_status_${i}` }
      }),
      env,
      {}
    )
  );
  const responses = await Promise.all(reqs);
  assert.equal(kvGetCalls, 0, `/status must NEVER scan KV users (got ${kvGetCalls} KV reads)`);
  for (let i = 0; i < responses.length; i++) {
    assert.equal(responses[i].status, 200);
    assert.equal(responses[i].headers.get('X-Request-Id'), `test_req_status_${i}`);
    const j = await responses[i].json();
    assert.equal(j.broadcast.broadcastId, NY2027_BROADCAST_ID);
    assert.equal(j.broadcast.totalRecipients, 2670);
    assert.equal(j.broadcast.pendingCount, 2670);
    assert.equal(JSON.stringify(j).includes(TEST_BOT_TOKEN), false);
    assert.equal(JSON.stringify(j).includes(TEST_ADMIN_SECRET), false);
  }
  assert.ok(stub);
});

test('run-batch stops cleanly when wall-clock budget is reached and reports stoppedByBudget without aborting', async () => {
  const ids = ['900001', '900002', '900003', '900004'];
  const { env } = makeEnv({ 'zenivora:users:index': ids });
  await worker.fetch(adminReq('/api/admin/broadcast/ny2027/prepare', { method: 'POST', body: {} }), env, {});
  await worker.fetch(adminReq('/api/admin/broadcast/ny2027/start', { method: 'POST', body: { confirmSend: true, campaignId: NY2027_BROADCAST_ID } }), env, {});

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (!u.includes('api.telegram.org')) {
      const fakePng = new Uint8Array(2048);
      fakePng.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
      return new Response(fakePng, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }
    await new Promise(r => setTimeout(r, 350));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1, photo: [{ file_id: 'B1' }] } }), { status: 200 });
  };

  try {
    const doId = env.REFERRAL_GIFT_DO.idFromName(`broadcast:${NY2027_BROADCAST_ID}`);
    const stub = env.REFERRAL_GIFT_DO.get(doId);
    const r = await stub.fetch(new Request('https://do/broadcast/ny2027/run-batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ batchSize: 4, concurrency: 1, budgetMs: 1000, now: Date.now() })
    }));
    const data = await r.json();
    assert.equal(data.ok, true);
    assert.equal(data.stoppedByBudget, true);
    assert.ok(data.broadcast.sentCount >= 1 && data.broadcast.sentCount < 4, `Expected partial budgeted batch, got ${data.broadcast.sentCount}`);
    assert.equal(data.broadcast.status, 'running');
    assert.equal(data.broadcast.locked, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Other admin routes (/api/admin/session, /api/admin/dashboard) remain healthy and CORS allows X-Request-Id', async () => {
  const { env } = makeEnv({ 'zenivora:users:index': ['111111'] });
  const optRes = await worker.fetch(new Request('https://zenith-backend.hamidalipq.workers.dev/api/admin/broadcast/ny2027/status', { method: 'OPTIONS' }), env, {});
  assert.ok(optRes.headers.get('Access-Control-Allow-Headers').includes('X-Request-Id'));

  const sessRes = await worker.fetch(adminReq('/api/admin/session'), env, {});
  assert.equal(sessRes.status, 200);
  const dashRes = await worker.fetch(adminReq('/api/admin/dashboard'), env, {});
  assert.equal(dashRes.status, 200);

  // Wrong secret must still fail with 401
  const badAuth = await worker.fetch(
    new Request('https://zenith-backend.hamidalipq.workers.dev/api/admin/broadcast/ny2027/status', {
      method: 'GET',
      headers: { 'X-Admin-Secret': 'wrong-secret' }
    }),
    env,
    {}
  );
  assert.equal(badAuth.status, 401);
});

test('Frontend adminApiFetch & NY2027 Broadcast UI: endpoint-specific timeout errors, GET deduplication, preserved progress on error, and automatic stale-error clearing on retry', async () => {
  const vm = await import('node:vm');
  const html = fs.readFileSync('index.html', 'utf8');

  // Verify no generic hard-coded timeout message remains in adminApiFetch
  const fetchStart = html.indexOf('async function adminApiFetch(');
  const fetchEnd = html.indexOf('function renderAdminNav(', fetchStart);
  assert.ok(fetchStart > 0 && fetchEnd > fetchStart);
  const fetchBlock = html.slice(fetchStart, fetchEnd);
  assert.equal(fetchBlock.includes('"Admin request timed out. Please retry."'), false, 'Generic timeout message must be replaced with endpoint-specific diagnostics');
  assert.ok(fetchBlock.includes('X-Request-Id'));
  assert.ok(fetchBlock.includes('clearAdminFeedback(cleanEndpoint)'));

  const fbStart = html.indexOf('let _adminFeedbackSource = "";');
  const fbEnd = html.indexOf('async function unlockAdminPanel()', fbStart);
  const fbBlock = html.slice(fbStart, fbEnd);

  const bcStart = html.indexOf('const NY2027_BC_CAMPAIGN_ID =');
  const bcEnd = html.indexOf('// 11. AUDIT LOG', bcStart);
  const bcBlock = html.slice(bcStart, bcEnd);

  const elements = new Map();
  const makeEl = (id) => {
    const el = { id, innerHTML: '', textContent: '', className: '', style: { display: 'none' }, disabled: false, checked: false };
    elements.set(id, el);
    return el;
  };
  makeEl('adminActionFeedback');
  makeEl('adminWorkspaceBody');
  makeEl('ny2027BcRefreshBtn');

  let fetchCalls = [];
  let fetchImpl = async () => ({ ok: true, status: 200, headers: { get: () => 'srv_req_1' }, json: async () => ({ ok: true, broadcast: { broadcastId: NY2027_BROADCAST_ID, status: 'paused', authorized: true, totalRecipients: 2670, sentCount: 86, pendingCount: 2570, failedCount: 14, progressPercent: 3.7, botTokenConfigured: true } }) });

  const sandbox = {
    API_BASE: 'https://zenith-backend.hamidalipq.workers.dev',
    _adminApiCache: new Map(),
    _adminApiInFlight: new Map(),
    _adminTabReqSeq: 0,
    activeAdminTab: 'ny2027_broadcast',
    adminUnlocked: true,
    escapeHtml: (s) => String(s || ''),
    getAdminAuthHeaders: () => ({ 'X-Admin-Secret': 'x' }),
    invalidateAdminClientCache: () => {},
    lockAdminPanel: () => {},
    document: { getElementById: (id) => elements.get(id) || null },
    fetch: (url, init) => {
      fetchCalls.push({ url, headers: init?.headers || {} });
      return fetchImpl(url, init);
    },
    AbortController,
    setTimeout,
    clearTimeout,
    console: { warn: () => {}, log: () => {}, error: () => {} },
    Date,
    Math,
    JSON,
    Number,
    String,
    Array,
    Boolean,
    Promise,
    Error
  };
  vm.createContext(sandbox);
  vm.runInContext(html.slice(html.indexOf('function _createAdminRequestId()'), fetchEnd), sandbox);
  vm.runInContext(fbBlock, sandbox);
  vm.runInContext(bcBlock, sandbox);

  // 1) Deduplicate concurrent GETs on Refresh Status
  fetchCalls = [];
  let releaseStatus;
  fetchImpl = () => new Promise((resolve) => {
    releaseStatus = () => resolve({
      ok: true, status: 200, headers: { get: () => 'srv_1' },
      json: async () => ({ ok: true, broadcast: { broadcastId: NY2027_BROADCAST_ID, status: 'paused', authorized: true, totalRecipients: 2670, sentCount: 86, pendingCount: 2570, failedCount: 14, progressPercent: 3.7, botTokenConfigured: true } })
    });
  });
  const p1 = sandbox.loadAdminNy2027Broadcast({ force: true });
  const p2 = sandbox.loadAdminNy2027Broadcast({ force: true });
  assert.equal(fetchCalls.length, 1, 'Double-tapping Refresh Status must send only 1 network request');
  releaseStatus();
  await Promise.all([p1, p2]);
  assert.ok(elements.get('adminWorkspaceBody').innerHTML.includes('2,670'));

  // 2) Timeout on an unrelated endpoint keeps its error scoped and reports exact endpoint
  fetchImpl = async () => {
    const e = new Error('aborted');
    e.name = 'AbortError';
    throw e;
  };
  await assert.rejects(
    () => sandbox.adminApiFetch('/api/admin/dashboard', { timeoutMs: 3000 }),
    (err) => err.isTimeout === true && err.message.includes('/api/admin/dashboard') && err.message.includes('Ref: adm_')
  );
  sandbox.showAdminFeedback('error', 'Dashboard error', '/api/admin/dashboard');

  // 3) Transient status failure keeps already-rendered 2,670 progress visible (never wipes panel!)
  await sandbox.loadAdminNy2027Broadcast({ force: true });
  const afterFailHtml = elements.get('adminWorkspaceBody').innerHTML;
  assert.ok(afterFailHtml.includes('2,670'), 'Existing progress must remain visible on transient timeout');
  assert.ok(afterFailHtml.includes('/api/admin/broadcast/ny2027/status'), 'Inline notice must identify exact timed-out endpoint');
  assert.equal(elements.get('adminActionFeedback').textContent, 'Dashboard error', 'Unrelated tab error must remain isolated');

  // 4) Successful retry clears stale Broadcast error banner & inline notice
  sandbox.showAdminFeedback('error', 'Stale broadcast timeout', '/api/admin/broadcast/ny2027/status');
  fetchImpl = async () => ({
    ok: true, status: 200, headers: { get: () => 'srv_2' },
    json: async () => ({ ok: true, broadcast: { broadcastId: NY2027_BROADCAST_ID, status: 'paused', authorized: true, totalRecipients: 2670, sentCount: 90, pendingCount: 2566, failedCount: 14, progressPercent: 3.9, botTokenConfigured: true } })
  });
  await sandbox.loadAdminNy2027Broadcast({ force: true });
  assert.equal(elements.get('adminActionFeedback').style.display, 'none', 'Successful retry must clear stale broadcast timeout banner');
  assert.equal(elements.get('adminWorkspaceBody').innerHTML.includes('ny2027BcInlineNotice'), false, 'Inline timeout notice must clear on success');
  assert.ok(elements.get('adminWorkspaceBody').innerHTML.includes('90'), 'Updated progress must render immediately');
});

test('Adaptive concurrency/batch sizing reacts safely to latency, 429 rate limits, and transient errors', () => {
  const fast1 = computeNextBroadcastAdaptiveState(null, { isCron: false, sentCount: 4, avgLatencyMs: 180 });
  assert.equal(fast1.concurrency, 5);
  assert.equal(fast1.recommendedBatchSize, 14);
  assert.ok(fast1.waveDelayMs < 50);

  const capped = computeNextBroadcastAdaptiveState({ concurrency: 5, recommendedBatchSize: 25, waveDelayMs: 25, avgLatencyMs: 150 }, { isCron: false, sentCount: 5, avgLatencyMs: 150 });
  assert.equal(capped.concurrency, 5, 'Admin concurrency must stay capped at 5');
  assert.equal(capped.recommendedBatchSize, 25, 'Batch size must stay capped at 25');

  const rl = computeNextBroadcastAdaptiveState({ concurrency: 5, recommendedBatchSize: 20, waveDelayMs: 50, avgLatencyMs: 180 }, { isCron: false, rateLimited: true, avgLatencyMs: 200 });
  assert.equal(rl.concurrency, 2, '429 must immediately halve concurrency');
  assert.equal(rl.recommendedBatchSize, 10, '429 must halve recommended batch size');
  assert.ok(rl.waveDelayMs >= 200, '429 must significantly increase wave delay');

  const slow = computeNextBroadcastAdaptiveState({ concurrency: 5, recommendedBatchSize: 16, waveDelayMs: 50, avgLatencyMs: 900 }, { isCron: false, sentCount: 2, avgLatencyMs: 1100 });
  assert.equal(slow.concurrency, 4, 'High latency must step concurrency down');
  assert.ok(slow.recommendedBatchSize < 16);
});

test('Concurrent wave mixed outcomes: 429 retry_after, 403 blocked, ambiguous timeout no-resend, contiguous cursor, and zero duplicates', async () => {
  const ids = ['610001', '610002', '610003', '610004', '610005', '610006', '610007', '610008'];
  const { env } = makeEnv({ 'zenivora:users:index': ids });
  await worker.fetch(adminReq('/api/admin/broadcast/ny2027/prepare', { method: 'POST', body: {} }), env, {});
  await worker.fetch(adminReq('/api/admin/broadcast/ny2027/start', { method: 'POST', body: { confirmSend: true, campaignId: NY2027_BROADCAST_ID } }), env, {});

  const attempts = new Map();
  let bannerFetches = 0;
  let rateLimitOnce = true;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!u.includes('api.telegram.org')) {
      bannerFetches += 1;
      const fakePng = new Uint8Array(2048);
      fakePng.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
      return new Response(fakePng, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }
    const chatId = init.body instanceof FormData ? String(init.body.get('chat_id')) : String(JSON.parse(init.body).chat_id);
    attempts.set(chatId, (attempts.get(chatId) || 0) + 1);

    if (chatId === '610003' && rateLimitOnce) {
      rateLimitOnce = false;
      return new Response(JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 2 }, description: 'Too Many Requests: retry after 2' }), { status: 429 });
    }
    if (chatId === '610004') {
      return new Response(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }), { status: 403 });
    }
    if (chatId === '610005') {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1, photo: [{ file_id: 'WAVE_CACHED_ID' }] } }), { status: 200 });
  };

  try {
    const doId = env.REFERRAL_GIFT_DO.idFromName(`broadcast:${NY2027_BROADCAST_ID}`);
    const stub = env.REFERRAL_GIFT_DO.get(doId);
    const run = async (body) => {
      const res = await stub.fetch(new Request('https://do/broadcast/ny2027/run-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      }));
      return res.json();
    };

    const t0 = Date.now();
    // Batch 1: 610001 runs solo (caches photoFileId), then wave [610002..610005] hits 429 on 610003!
    const b1 = await run({ batchSize: 12, now: t0, skipDelayForTest: true });
    assert.equal(bannerFetches, 1, 'Banner must be downloaded EXACTLY once');
    assert.equal(b1.rateLimited, true);
    assert.equal(b1.broadcast.hasCachedPhotoFileId, true);
    assert.equal(b1.broadcast.rateLimitHits, 1);
    assert.ok(b1.broadcast.rateLimitUntil >= t0 + 1500, 'Must respect Telegram retry_after backoff');
    assert.equal(b1.broadcast.cursor, 2, 'Cursor must stop AT retry_pending index 2 (610003), never skipping it');
    assert.ok(b1.broadcast.adaptive.concurrency <= 2, 'Concurrency must halve immediately on 429');

    // Batch 2 while still inside rateLimitUntil must skip cleanly
    const skipped = await run({ batchSize: 12, now: t0 + 500, skipDelayForTest: true });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, 'RATE_LIMITED');

    // Batch 3 after rateLimitUntil retries 610003, skips already-terminal 610004/610005 with NO duplicates, completes 610006..610008
    const b3 = await run({ batchSize: 12, now: t0 + 5000, skipDelayForTest: true });
    assert.equal(b3.broadcast.status, 'completed');
    assert.equal(b3.broadcast.sentCount, 6); // 610001, 610002, 610003, 610006, 610007, 610008
    assert.equal(b3.broadcast.blockedCount, 1); // 610004
    assert.equal(b3.broadcast.timeoutUnconfirmedCount, 1); // 610005
    assert.equal(b3.broadcast.pendingCount, 0);
    assert.equal(bannerFetches, 1, 'Cached photoFileId must eliminate all future banner fetches');

    // Verify exact delivery attempt counts: ZERO duplicate sends on any recipient!
    for (const id of ['610001', '610002', '610004', '610005', '610006', '610007', '610008']) {
      assert.equal(attempts.get(id), 1, `Recipient ${id} must be called EXACTLY once (got ${attempts.get(id)})`);
    }
    assert.equal(attempts.get('610003'), 2, '429 rate-limited recipient 610003 must be retried exactly once after backoff');
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('2,670-recipient simulation: zero duplicates, zero lost receipts, single banner upload, and responsive /status during concurrent wave', async () => {
  const total = 2670;
  const userIds = Array.from({ length: total }, (_, i) => String(1000000 + i));
  const { env } = makeEnv({ 'zenivora:users:index': userIds });
  await worker.fetch(adminReq('/api/admin/broadcast/ny2027/prepare', { method: 'POST', body: {} }), env, {});
  await worker.fetch(adminReq('/api/admin/broadcast/ny2027/start', { method: 'POST', body: { confirmSend: true, campaignId: NY2027_BROADCAST_ID } }), env, {});

  const sentCounts = new Map();
  let bannerFetches = 0;
  let blockedExpected = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (!u.includes('api.telegram.org')) {
      bannerFetches += 1;
      const fakePng = new Uint8Array(2048);
      fakePng.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
      return new Response(fakePng, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }
    const chatId = init.body instanceof FormData ? String(init.body.get('chat_id')) : String(JSON.parse(init.body).chat_id);
    sentCounts.set(chatId, (sentCounts.get(chatId) || 0) + 1);
    const num = Number(chatId);
    if (num >= 1000086 && num < 1000100) {
      return new Response(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }), { status: 403 });
    }
    return new Response(JSON.stringify({ ok: true, result: { message_id: num, photo: [{ file_id: 'SIM_FILE_ID_2670' }] } }), { status: 200 });
  };
  blockedExpected = 14;

  try {
    const doId = env.REFERRAL_GIFT_DO.idFromName(`broadcast:${NY2027_BROADCAST_ID}`);
    const stub = env.REFERRAL_GIFT_DO.get(doId);
    let last = null;
    let batches = 0;
    while (batches < 300) {
      batches += 1;
      const r = await stub.fetch(new Request('https://do/broadcast/ny2027/run-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ now: Date.now(), skipDelayForTest: true })
      }));
      last = await r.json();
      if (last.broadcast.status === 'completed') break;
    }

    assert.equal(last.broadcast.status, 'completed');
    assert.equal(last.broadcast.totalRecipients, total);
    assert.equal(last.broadcast.sentCount, total - blockedExpected);
    assert.equal(last.broadcast.blockedCount, blockedExpected);
    assert.equal(last.broadcast.pendingCount, 0);
    assert.equal(bannerFetches, 1, 'Banner must be uploaded exactly once across all 2,670 recipients');
    assert.equal(sentCounts.size, total, 'Every single one of the 2,670 recipients must be attempted');
    for (const [id, c] of sentCounts.entries()) {
      assert.equal(c, 1, `Duplicate send detected for ${id}: ${c} times`);
    }
    assert.ok(batches < 160, `Adaptive batching should finish 2,670 users in far fewer batches than sequential 5/batch (534), got ${batches}`);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('Throughput benchmark: adaptive bounded concurrent waves vs previous sequential batchSize=5', async () => {
  const count = 30;
  const tgLatencyMs = 80;
  const kvLatencyMs = 15;

  const runBench = async ({ mode, label }) => {
    const ids = Array.from({ length: count }, (_, i) => String((mode === 'seq' ? 2000000 : 3000000) + i));
    const { env, kv } = makeEnv({ 'zenivora:users:index': ids });
    await worker.fetch(adminReq('/api/admin/broadcast/ny2027/prepare', { method: 'POST', body: {} }), env, {});
    await worker.fetch(adminReq('/api/admin/broadcast/ny2027/start', { method: 'POST', body: { confirmSend: true, campaignId: NY2027_BROADCAST_ID } }), env, {});

    const origKvGet = kv.get.bind(kv);
    kv.get = async (key, type) => {
      if (String(key).startsWith('zenivora:user:')) {
        await new Promise(r => setTimeout(r, kvLatencyMs));
      }
      return origKvGet(key, type);
    };

    const origFetch = globalThis.fetch;
    let maxInFlight = 0;
    let inFlight = 0;
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (!u.includes('api.telegram.org')) {
        const fakePng = new Uint8Array(2048);
        fakePng.set([137, 80, 78, 71, 13, 10, 26, 10], 0);
        return new Response(fakePng, { status: 200, headers: { 'Content-Type': 'image/png' } });
      }
      inFlight += 1;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise(r => setTimeout(r, tgLatencyMs));
      inFlight -= 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1, photo: [{ file_id: 'BENCH_ID' }] } }), { status: 200 });
    };

    try {
      const doId = env.REFERRAL_GIFT_DO.idFromName(`broadcast:${NY2027_BROADCAST_ID}`);
      const stub = env.REFERRAL_GIFT_DO.get(doId);
      const t0 = Date.now();
      let batches = 0;
      let status = 'running';
      while (status === 'running' && batches < 20) {
        batches += 1;
        const body = mode === 'seq'
          ? { batchSize: 5, concurrency: 1, now: Date.now() }
          : { now: Date.now() };
        const res = await stub.fetch(new Request('https://do/broadcast/ny2027/run-batch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body)
        }));
        const j = await res.json();
        status = j.broadcast.status;
        if (status === 'running') {
          await new Promise(r => setTimeout(r, mode === 'seq' ? 750 : 150));
        }
      }
      const elapsedMs = Date.now() - t0;
      const msgPerSec = count / (elapsedMs / 1000);
      assert.equal(status, 'completed');
      return { label, elapsedMs, batches, maxInFlight, msgPerSec };
    } finally {
      globalThis.fetch = origFetch;
      kv.get = origKvGet;
    }
  };

  const seq = await runBench({ mode: 'seq', label: 'previous_sequential_b5' });
  const opt = await runBench({ mode: 'opt', label: 'adaptive_concurrent' });
  const speedup = opt.msgPerSec / seq.msgPerSec;

  console.log('[BENCHMARK]', JSON.stringify({
    recipients: count,
    simulatedTgRttMs: tgLatencyMs,
    simulatedKvReadMs: kvLatencyMs,
    previous: { elapsedMs: seq.elapsedMs, batches: seq.batches, maxInFlight: seq.maxInFlight, msgPerSec: Number(seq.msgPerSec.toFixed(2)), eta2570Min: Number(((2570 / seq.msgPerSec) / 60).toFixed(1)) },
    optimized: { elapsedMs: opt.elapsedMs, batches: opt.batches, maxInFlight: opt.maxInFlight, msgPerSec: Number(opt.msgPerSec.toFixed(2)), eta2570Min: Number(((2570 / opt.msgPerSec) / 60).toFixed(1)) },
    speedupFactor: Number(speedup.toFixed(2))
  }));

  assert.ok(opt.maxInFlight >= 2, `Expected bounded concurrency > 1, got ${opt.maxInFlight}`);
  assert.ok(opt.maxInFlight <= 5, `Admin concurrency must remain bounded <= 5, got ${opt.maxInFlight}`);
  assert.ok(speedup >= 2.5, `Expected significant speedup (>=2.5x), got ${speedup.toFixed(2)}x`);
});


