import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import worker from '../worker.js';
import { WELCOME_START_CAPTION, WELCOME_OPEN_APP_BUTTON_TEXT } from './notifications.js';

const EXPECTED_BANNER_SHA256 = '2437aa73cddc709ff69bf4c08a01705bb765f61ac288f16232e5b7df0244f64d';
const EXPECTED_BANNER_BYTES = 436403;
const EXPECTED_MINI_APP_URL = 'https://zenithearn.github.io/zenith-dashboard/';
const FAKE_BOT_TOKEN = '123456789:TEST_SECRET_TOKEN_DO_NOT_LEAK';
const WEBHOOK_SECRET = 'test_webhook_secret_abc123';

function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function createMemoryKV(seed = {}) {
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

function makeWebhookRequest(body, { secret, pathName = '/api/telegram/webhook' } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (secret !== undefined) {
    headers['X-Telegram-Bot-Api-Secret-Token'] = secret;
  }
  return new Request(`https://zenith-backend.example.workers.dev${pathName}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body)
  });
}

async function withMockFetch(handler, fn) {
  const origFetch = globalThis.fetch;
  globalThis.fetch = handler;
  try {
    return await fn();
  } finally {
    globalThis.fetch = origFetch;
  }
}

async function withCapturedWarnings(fn) {
  const logs = [];
  const origWarn = console.warn;
  console.warn = (...args) => logs.push(args.map(a => String(a)).join(' '));
  try {
    const result = await fn(logs);
    return { result, logs };
  } finally {
    console.warn = origWarn;
  }
}

test('worker.js and _worker.js are byte-for-byte identical and embed exact original banner', () => {
  const root = process.cwd();
  const workerBytes = fs.readFileSync(path.join(root, 'worker.js'));
  const underscoreWorkerBytes = fs.readFileSync(path.join(root, '_worker.js'));
  const publicBannerBytes = fs.readFileSync(path.join(root, 'public', 'assets', 'welcome-banner.jpg'));

  assert.equal(sha256Hex(workerBytes), sha256Hex(underscoreWorkerBytes));
  assert.equal(publicBannerBytes.length, EXPECTED_BANNER_BYTES);
  assert.equal(sha256Hex(publicBannerBytes), EXPECTED_BANNER_SHA256);
});

test('Worker GET /assets/welcome-banner.jpg serves exact original JPEG bytes', async () => {
  const res = await worker.fetch(
    new Request('https://zenith-backend.example.workers.dev/assets/welcome-banner.jpg'),
    { ZENIVORA_KV: createMemoryKV() },
    {}
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  const buf = Buffer.from(await res.arrayBuffer());
  assert.equal(buf.length, EXPECTED_BANNER_BYTES);
  assert.equal(sha256Hex(buf), EXPECTED_BANNER_SHA256);
});

test('Worker /start sends original banner, exact caption, and Open Zenivora App button for new user', async () => {
  const kv = createMemoryKV();
  const captured = [];
  await withMockFetch(async (url, init) => {
    captured.push({ url: String(url), form: init.body });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 501 } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }, async () => {
    const res = await worker.fetch(
      makeWebhookRequest({
        update_id: 900101,
        message: {
          message_id: 11,
          chat: { id: 700101, type: 'private' },
          from: { id: 700101, is_bot: false, first_name: 'NewUser', username: 'new_u' },
          text: '/start'
        }
      }),
      { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN, WEBAPP_URL: EXPECTED_MINI_APP_URL },
      {}
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.welcomeNotification.sent, true);
    assert.equal(data.welcomeNotification.messageId, 501);
  });

  assert.equal(captured.length, 1);
  assert.equal(captured[0].url, `https://api.telegram.org/bot${FAKE_BOT_TOKEN}/sendPhoto`);
  assert.equal(captured[0].form.get('chat_id'), '700101');
  assert.equal(captured[0].form.get('caption'), WELCOME_START_CAPTION);

  const markup = JSON.parse(captured[0].form.get('reply_markup'));
  assert.deepEqual(markup, {
    inline_keyboard: [[{ text: WELCOME_OPEN_APP_BUTTON_TEXT, web_app: { url: EXPECTED_MINI_APP_URL } }]]
  });

  const photoBlob = captured[0].form.get('photo');
  const photoBuf = Buffer.from(await photoBlob.arrayBuffer());
  assert.equal(photoBuf.length, EXPECTED_BANNER_BYTES);
  assert.equal(sha256Hex(photoBuf), EXPECTED_BANNER_SHA256);
});

test('Worker /start works for existing user and bare /start@ZenivoraBot command', async () => {
  const existingUserId = '700202';
  const kv = createMemoryKV({
    [`zenivora:user:${existingUserId}`]: JSON.stringify({
      userId: existingUserId,
      username: 'existing_u',
      firstName: 'Existing',
      miningPackageMigrationV1: true,
      welcomePackGranted: true
    })
  });

  const calls = [];
  await withMockFetch(async (url, init) => {
    calls.push({ url: String(url), chatId: init.body.get('chat_id') });
    return new Response(JSON.stringify({ ok: true, result: { message_id: 600 + calls.length } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }, async () => {
    const res1 = await worker.fetch(
      makeWebhookRequest({
        update_id: 900201,
        message: {
          message_id: 21,
          chat: { id: 700202, type: 'private' },
          from: { id: 700202, is_bot: false, first_name: 'Existing' },
          text: '/start'
        }
      }),
      { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN },
      {}
    );
    const data1 = await res1.json();
    assert.equal(data1.welcomeNotification.sent, true);

    const res2 = await worker.fetch(
      makeWebhookRequest({
        update_id: 900202,
        message: {
          message_id: 22,
          chat: { id: 700202, type: 'private' },
          from: { id: 700202, is_bot: false, first_name: 'Existing' },
          text: '/start@ZenivoraBot'
        }
      }),
      { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN },
      {}
    );
    const data2 = await res2.json();
    assert.equal(data2.welcomeNotification.sent, true);
  });

  assert.equal(calls.length, 2);
});

test('Worker /start ref_<id> attributes pending referral and still sends welcome banner', async () => {
  const referrerId = '700300';
  const referredId = '700301';
  const kv = createMemoryKV({
    [`zenivora:user:${referrerId}`]: JSON.stringify({
      userId: referrerId,
      username: 'ref_owner',
      firstName: 'Owner',
      miningPackageMigrationV1: true,
      welcomePackGranted: true
    })
  });

  let sendPhotoCount = 0;
  await withMockFetch(async () => {
    sendPhotoCount += 1;
    return new Response(JSON.stringify({ ok: true, result: { message_id: 701 } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }, async () => {
    const res = await worker.fetch(
      makeWebhookRequest({
        update_id: 900301,
        message: {
          message_id: 31,
          chat: { id: 700301, type: 'private' },
          from: { id: 700301, is_bot: false, first_name: 'Invitee', username: 'invitee_u' },
          text: `/start ref_${referrerId}`
        }
      }),
      { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN, WEBAPP_URL: EXPECTED_MINI_APP_URL },
      {}
    );
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.referralResult.ok, true);
    assert.equal(data.referralResult.pending, true);
    assert.equal(data.welcomeNotification.sent, true);
  });

  assert.equal(sendPhotoCount, 1);
  const saved = JSON.parse(await kv.get(`zenivora:user:${referredId}`));
  assert.equal(saved.referralData.referredBy, referrerId);
});

test('Worker suppresses duplicate update_id/message_id and skips edited_message welcome photo', async () => {
  const kv = createMemoryKV();
  let sendPhotoCount = 0;

  await withMockFetch(async () => {
    sendPhotoCount += 1;
    return new Response(JSON.stringify({ ok: true, result: { message_id: 801 } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  }, async () => {
    const payload = {
      update_id: 900401,
      message: {
        message_id: 41,
        chat: { id: 700401, type: 'private' },
        from: { id: 700401, is_bot: false, first_name: 'DupUser' },
        text: '/start'
      }
    };
    const r1 = await (await worker.fetch(makeWebhookRequest(payload), { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN }, {})).json();
    const r2 = await (await worker.fetch(makeWebhookRequest(payload), { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN }, {})).json();
    const r3 = await (await worker.fetch(makeWebhookRequest({
      update_id: 900402,
      message: { ...payload.message, message_id: 41 }
    }), { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN }, {})).json();
    const r4 = await (await worker.fetch(makeWebhookRequest({
      update_id: 900403,
      edited_message: { ...payload.message, message_id: 42 }
    }), { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN }, {})).json();

    assert.equal(r1.welcomeNotification.sent, true);
    assert.equal(r2.welcomeNotification.duplicate, true);
    assert.equal(r3.welcomeNotification.duplicate, true);
    assert.equal(r4.welcomeNotification.sent, false);
    assert.equal(r4.welcomeNotification.reason, 'EDITED_MESSAGE_SKIPPED');
  });

  assert.equal(sendPhotoCount, 1);
});

test('Worker redacts bot token on Telegram API failure and allows retry without stuck dedup key', async () => {
  const kv = createMemoryKV();
  let attempt = 0;

  const { logs } = await withCapturedWarnings(async () => {
    await withMockFetch(async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response(JSON.stringify({
          ok: false,
          error_code: 400,
          description: `Bad Request: failed via https://api.telegram.org/bot${FAKE_BOT_TOKEN}/sendPhoto`
        }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 901 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }, async () => {
      const payload = {
        update_id: 900501,
        message: {
          message_id: 51,
          chat: { id: 700501, type: 'private' },
          from: { id: 700501, is_bot: false, first_name: 'RetryUser' },
          text: '/start'
        }
      };
      const failRes = await (await worker.fetch(makeWebhookRequest(payload), { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN }, {})).json();
      assert.equal(failRes.welcomeNotification.sent, false);
      assert.equal(failRes.welcomeNotification.reason, 'TELEGRAM_API_ERROR');
      assert.equal(failRes.welcomeNotification.errorCode, 400);
      assert.equal(failRes.welcomeNotification.error.includes(FAKE_BOT_TOKEN), false);

      const retryRes = await (await worker.fetch(makeWebhookRequest(payload), { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN }, {})).json();
      assert.equal(retryRes.welcomeNotification.sent, true);
    });
  });

  assert.equal(attempt, 2);
  assert.ok(logs.some(l => l.includes('Telegram Welcome Photo Failed')));
  assert.ok(logs.every(l => !l.includes(FAKE_BOT_TOKEN)));
});

test('Worker enforces webhook secret authentication when TELEGRAM_WEBHOOK_SECRET is configured', async () => {
  const kv = createMemoryKV();
  let sendPhotoCount = 0;

  await withCapturedWarnings(async (logs) => {
    await withMockFetch(async () => {
      sendPhotoCount += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 951 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }, async () => {
      const payload = {
        update_id: 900601,
        message: {
          message_id: 61,
          chat: { id: 700601, type: 'private' },
          from: { id: 700601, is_bot: false, first_name: 'AuthUser' },
          text: '/start'
        }
      };
      const env = { ZENIVORA_KV: kv, TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET };

      const missingRes = await worker.fetch(makeWebhookRequest(payload), env, {});
      assert.equal(missingRes.status, 401);

      const wrongRes = await worker.fetch(makeWebhookRequest(payload, { secret: 'wrong_secret' }), env, {});
      assert.equal(wrongRes.status, 401);

      const validRes = await worker.fetch(makeWebhookRequest(payload, { secret: WEBHOOK_SECRET }), env, {});
      assert.equal(validRes.status, 200);
      const validData = await validRes.json();
      assert.equal(validData.welcomeNotification.sent, true);

      assert.ok(logs.every(l => !l.includes(WEBHOOK_SECRET)));
    });
  });

  assert.equal(sendPhotoCount, 1);
});

test('Worker still sends welcome banner if KV read/write throws transiently during /start', async () => {
  const brokenKV = {
    async get() { throw new Error('Simulated KV outage'); },
    async put() { throw new Error('Simulated KV outage'); }
  };

  let sendPhotoCount = 0;
  const { logs } = await withCapturedWarnings(async () => {
    await withMockFetch(async () => {
      sendPhotoCount += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: 991 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }, async () => {
      const res = await worker.fetch(
        makeWebhookRequest({
          update_id: 900701,
          message: {
            message_id: 71,
            chat: { id: 700701, type: 'private' },
            from: { id: 700701, is_bot: false, first_name: 'KvOutageUser' },
            text: '/start'
          }
        }),
        { ZENIVORA_KV: brokenKV, TELEGRAM_BOT_TOKEN: FAKE_BOT_TOKEN, WEBAPP_URL: EXPECTED_MINI_APP_URL },
        {}
      );
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.equal(data.welcomeNotification.sent, true);
    });
  });

  assert.equal(sendPhotoCount, 1);
  assert.ok(logs.some(l => l.includes('Telegram Webhook User State Error')));
});
