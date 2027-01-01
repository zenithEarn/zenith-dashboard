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
  buildBroadcastReplyMarkup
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
        body: JSON.stringify({ batchSize: 10, now, skipDelayForTest: true })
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
