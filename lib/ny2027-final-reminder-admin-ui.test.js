import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const FR_ID = 'ZENIVORA_NY2027_FINAL_REMINDER_48H';
const V1_ID = 'ZENIVORA_NY2027_BROADCAST_V1';
const FR_DEADLINE_ISO = '2027-01-04T10:15:48Z';
const FR_DEADLINE_DISPLAY = '2027-01-04 10:15:48 UTC';
const FR_BANNER_PATH = './public/assets/ny2027-final-reminder-banner.jpg';

const html = fs.readFileSync('index.html', 'utf8');

function extractSection(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start !== -1, `Missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end !== -1, `Missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

function createHarness(options = {}) {
  const elements = new Map();
  const makeEl = (id) => {
    const el = {
      id,
      innerHTML: '',
      textContent: '',
      className: '',
      style: { display: 'none', color: '' },
      disabled: false,
      checked: false,
      scrollIntoView() {}
    };
    elements.set(id, el);
    return el;
  };
  makeEl('adminActionFeedback');
  makeEl('adminWorkspaceBody');
  makeEl('ny2027FrRefreshBtn');
  makeEl('ny2027FrConfirmChk');
  makeEl('ny2027FrConfirmSendBtn');

  let lockedCalls = 0;
  let lastLockMessage = '';
  const fetchCalls = [];
  let fetchImpl = options.fetchImpl || (async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'srv_fr_1' },
    json: async () => ({ ok: true, broadcast: makeFrStatus() })
  }));

  const sandbox = {
    API_BASE: 'https://zenith-backend.hamidalipq.workers.dev',
    _adminApiCache: new Map(),
    _adminApiInFlight: new Map(),
    _adminTabReqSeq: 0,
    activeAdminTab: 'ny2027_final_reminder',
    adminUnlocked: true,
    escapeHtml: (s) => String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;'),
    getAdminAuthHeaders: () => ({ 'X-Admin-Secret': 'mock-admin-secret' }),
    invalidateAdminClientCache: () => {},
    lockAdminPanel: (msg) => {
      lockedCalls += 1;
      lastLockMessage = String(msg || '');
      sandbox.adminUnlocked = false;
      if (typeof sandbox._stopNy2027FinalReminderLoop === 'function') {
        sandbox._stopNy2027FinalReminderLoop();
      }
    },
    document: { getElementById: (id) => elements.get(id) || null },
    fetch: (url, init = {}) => {
      let parsedBody = null;
      if (typeof init.body === 'string') {
        try { parsedBody = JSON.parse(init.body); } catch { parsedBody = init.body; }
      }
      fetchCalls.push({
        url: String(url),
        method: String(init.method || 'GET').toUpperCase(),
        headers: init.headers || {},
        body: parsedBody
      });
      return fetchImpl(url, init);
    },
    AbortController,
    setTimeout,
    clearTimeout,
    setInterval: () => 9991,
    clearInterval: () => {},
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
  const fetchBlock = extractSection(
    html,
    'function _createAdminRequestId()',
    'function renderAdminNav()'
  );
  const fbBlock = extractSection(
    html,
    'let _adminFeedbackSource = "";',
    'async function unlockAdminPanel()'
  );
  const bcAndFrBlock = extractSection(
    html,
    'const NY2027_BC_CAMPAIGN_ID =',
    '// 11. AUDIT LOG'
  );

  vm.runInContext(fetchBlock, sandbox);
  vm.runInContext(fbBlock, sandbox);
  vm.runInContext(bcAndFrBlock, sandbox);

  return {
    sandbox,
    elements,
    fetchCalls,
    setFetchImpl: (fn) => { fetchImpl = fn; },
    getLockedCalls: () => lockedCalls,
    getLastLockMessage: () => lastLockMessage
  };
}

function makeFrStatus(overrides = {}) {
  return {
    broadcastId: FR_ID,
    deadlineIso: FR_DEADLINE_ISO,
    deadlineMs: Date.parse(FR_DEADLINE_ISO),
    status: 'prepared',
    authorized: false,
    botTokenConfigured: true,
    inlineButtons: false,
    hasCachedPhotoFileId: false,
    totalRecipients: 2670,
    prepareStatus: 'ready',
    prepareMethod: 'fast',
    prepareProgress: null,
    sentCount: 0,
    deliveredMessageCount: 0,
    pendingCount: 2670,
    failedCount: 0,
    errorFailedCount: 0,
    blockedCount: 0,
    unavailableCount: 0,
    timeoutUnconfirmedCount: 0,
    skippedDuplicateCount: 0,
    rateLimitHits: 0,
    progressPercent: 0,
    editCursor: 0,
    editPassNumber: 0,
    editPassMode: 'countdown',
    endedBroadcastUpdated: false,
    editStats: {
      editedCount: 0,
      notModifiedCount: 0,
      goneCount: 0,
      blockedCount: 0,
      unavailableCount: 0,
      failedCount: 0,
      rateLimitHits: 0,
      endedUpdatedCount: 0
    },
    sampleFailures: [],
    recipientStats: { excludedInvalid: 0, excludedDuplicate: 2, excludedBlocked: 5, excludedBot: 1 },
    ...overrides
  };
}

test('Admin navigation, CSS responsiveness, route wiring, and Mini App isolation', () => {
  // Desktop & mobile nav button styles exist
  assert.ok(html.includes('.admin-nav-btn[data-tab-id="ny2027_final_reminder"]'));
  assert.ok(html.includes('.admin-mobile-nav-btn[data-tab-id="ny2027_final_reminder"]'));

  // Exact single ADMIN_NAV_ITEMS entry positioned after ny2027_broadcast and before users
  const navBlock = extractSection(html, 'const ADMIN_NAV_ITEMS = [', '];');
  const frMatches = navBlock.match(/id:\s*"ny2027_final_reminder"/g) || [];
  assert.equal(frMatches.length, 1, 'Expected exactly one ny2027_final_reminder nav entry');
  assert.ok(navBlock.includes('label: "NEW YEAR FINAL REMINDER"'));
  const posV1 = navBlock.indexOf('id: "ny2027_broadcast"');
  const posFr = navBlock.indexOf('id: "ny2027_final_reminder"');
  const posUsers = navBlock.indexOf('id: "users"');
  assert.ok(posV1 !== -1 && posFr > posV1 && posFr < posUsers, 'Tab must sit after V1 Broadcast and before Users');

  // Admin lifecycle hooks stop loop & route tab refresh
  assert.ok(html.includes('if (typeof _stopNy2027FinalReminderLoop === "function") _stopNy2027FinalReminderLoop();'));
  assert.ok(html.includes('if (activeAdminTab === "ny2027_final_reminder") return loadAdminNy2027FinalReminder();'));

  // All 8 backend routes wired in isolated 10C section
  const frBlock = extractSection(
    html,
    '// 10C. NEW YEAR FINAL REMINDER 48H TELEGRAM INBOX BROADCAST',
    '// 11. AUDIT LOG'
  );
  const expectedRoutes = [
    '/api/admin/broadcast/ny2027-final-reminder/status',
    '/api/admin/broadcast/ny2027-final-reminder/prepare',
    '/api/admin/broadcast/ny2027-final-reminder/prepare-step',
    '/api/admin/broadcast/ny2027-final-reminder/start',
    '/api/admin/broadcast/ny2027-final-reminder/pause',
    '/api/admin/broadcast/ny2027-final-reminder/resume',
    '/api/admin/broadcast/ny2027-final-reminder/run-batch',
    '/api/admin/broadcast/ny2027-final-reminder/run-countdown-edits'
  ];
  for (const route of expectedRoutes) {
    assert.ok(frBlock.includes(route), `Missing route in 10C block: ${route}`);
  }
  assert.ok(!frBlock.includes('/api/admin/broadcast/ny2027/'), '10C block must never call V1 broadcast endpoints');
  assert.ok(!frBlock.includes('_ny2027Bc'), '10C block must never touch V1 broadcast state variables');

  // No Final Reminder countdown or campaign logic added to Mini App outside Admin Panel
  const beforeFr = html.slice(0, html.indexOf('const ADMIN_NAV_ITEMS = ['));
  assert.ok(!beforeFr.includes(FR_ID), 'Mini App must not contain final reminder campaign ID');
  assert.ok(!beforeFr.includes('ny2027-final-reminder'), 'Mini App must not reference final reminder endpoints');
  assert.ok(!beforeFr.includes('ny2027FrLiveCountdown'), 'Mini App must not render final reminder countdown');
});

test('Countdown helper formats remaining time and transitions to EVENT ENDED', () => {
  const { sandbox } = createHarness();
  const d = Date.parse(FR_DEADLINE_ISO);
  assert.equal(sandbox._ny2027FrFormatCountdown(d, d - (2 * 86400 + 3 * 3600 + 4 * 60 + 5) * 1000), '2d 03:04:05');
  assert.equal(sandbox._ny2027FrFormatCountdown(d, d - (7 * 3600 + 8 * 60 + 9) * 1000), '07:08:09');
  assert.equal(sandbox._ny2027FrFormatCountdown(d, d), 'EVENT ENDED');
  assert.equal(sandbox._ny2027FrFormatCountdown(d, d + 5000), 'EVENT ENDED');
});

test('Refresh Status deduplicates GETs, never auto-starts/resets, and renders all required metrics', async () => {
  const statusPayload = makeFrStatus({
    status: 'running',
    authorized: true,
    totalRecipients: 2670,
    sentCount: 120,
    deliveredMessageCount: 120,
    pendingCount: 2530,
    failedCount: 20,
    errorFailedCount: 4,
    unavailableCount: 2,
    timeoutUnconfirmedCount: 1,
    blockedCount: 13,
    progressPercent: 5.2,
    editCursor: 60,
    editPassNumber: 3
  });
  let releaseStatus;
  const h = createHarness({
    fetchImpl: () => new Promise((resolve) => {
      releaseStatus = () => resolve({
        ok: true,
        status: 200,
        headers: { get: () => 'srv_status_1' },
        json: async () => ({ ok: true, broadcast: statusPayload })
      });
    })
  });

  const p1 = h.sandbox.loadAdminNy2027FinalReminder({ force: true });
  const p2 = h.sandbox.loadAdminNy2027FinalReminder({ force: true });
  assert.equal(h.fetchCalls.length, 1, 'Concurrent Refresh Status calls must deduplicate');
  assert.equal(h.fetchCalls[0].method, 'GET');
  assert.ok(h.fetchCalls[0].url.endsWith('/api/admin/broadcast/ny2027-final-reminder/status'));
  releaseStatus();
  await Promise.all([p1, p2]);

  assert.equal(h.fetchCalls.length, 1, 'Loading status must NOT auto-call start, pause, resume, prepare, or run-batch');
  const rendered = h.elements.get('adminWorkspaceBody').innerHTML;
  for (const expected of [
    'NEW YEAR FINAL REMINDER',
    FR_ID,
    FR_DEADLINE_DISPLAY,
    'RUNNING',
    '2,670',
    '2,530',
    '120',
    '13',
    '5.2%',
    '50.0%',
    '60 / 120',
    'Pass #3',
    FR_BANNER_PATH
  ]) {
    assert.ok(rendered.includes(expected), `Rendered panel missing: ${expected}`);
  }
});

test('Preview toggle hides/shows banner & message card with caption < 1024 chars', async () => {
  const h = createHarness();
  await h.sandbox.loadAdminNy2027FinalReminder();
  assert.ok(h.elements.get('adminWorkspaceBody').innerHTML.includes('ny2027FrPreviewCard'));
  assert.ok(h.elements.get('adminWorkspaceBody').innerHTML.includes(FR_BANNER_PATH));
  h.sandbox.toggleNy2027FrPreview();
  assert.ok(!h.elements.get('adminWorkspaceBody').innerHTML.includes('ny2027FrPreviewCard'));
  h.sandbox.toggleNy2027FrPreview();
  assert.ok(h.elements.get('adminWorkspaceBody').innerHTML.includes('ny2027FrPreviewCard'));
  const defaultTemplate = vm.runInContext('NY2027_FR_DEFAULT_CAPTION_TEMPLATE', h.sandbox);
  const defaultLen = defaultTemplate.replace('[DYNAMIC COUNTDOWN]', '2d 00:00:00').length;
  assert.ok(defaultLen < 1024, `Caption preview length ${defaultLen} must be < 1024`);
});

test('Prepare handles paginated prepare-step loop and timeout recovery via /status', async () => {
  const h = createHarness();
  let stepCalls = 0;
  h.setFetchImpl(async (url) => {
    const u = String(url);
    if (u.endsWith('/prepare')) {
      return {
        ok: true, status: 200, headers: { get: () => 'p1' },
        json: async () => ({ ok: true, broadcast: makeFrStatus({ status: 'idle', prepareStatus: 'preparing', prepareProgress: { scanned: 50, total: 100, percent: 50 }, totalRecipients: 0 }) })
      };
    }
    if (u.endsWith('/prepare-step')) {
      stepCalls += 1;
      return {
        ok: true, status: 200, headers: { get: () => 'p2' },
        json: async () => ({ ok: true, done: true, broadcast: makeFrStatus({ status: 'prepared', prepareStatus: 'ready', totalRecipients: 100, pendingCount: 100 }) })
      };
    }
    throw new Error(`Unexpected URL: ${u}`);
  });
  await h.sandbox.prepareNy2027FinalReminder();
  assert.equal(stepCalls, 1);
  assert.ok(h.elements.get('adminWorkspaceBody').innerHTML.includes('Campaign prepared: 100 eligible users.'));

  // Timeout during /prepare recovers cleanly if /status confirms prepared
  h.setFetchImpl(async (url) => {
    const u = String(url);
    if (u.endsWith('/prepare')) {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }
    if (u.endsWith('/status')) {
      return {
        ok: true, status: 200, headers: { get: () => 'p3' },
        json: async () => ({ ok: true, broadcast: makeFrStatus({ status: 'prepared', prepareStatus: 'ready', totalRecipients: 250, pendingCount: 250 }) })
      };
    }
    throw new Error(`Unexpected URL: ${u}`);
  });
  await h.sandbox.prepareNy2027FinalReminder();
  assert.ok(h.elements.get('adminWorkspaceBody').innerHTML.includes('Campaign prepared: 250 eligible users.'));
});

test('Start Broadcast requires explicit confirmation checkbox, sends exact payload, and blocks duplicate clicks', async () => {
  const h = createHarness();
  await h.sandbox.loadAdminNy2027FinalReminder();
  h.sandbox.openNy2027FrConfirm();
  const confirmHtml = h.elements.get('adminWorkspaceBody').innerHTML;
  assert.ok(confirmHtml.includes('ny2027FrConfirmBox'));
  assert.ok(confirmHtml.includes('real Telegram photo messages'));
  assert.ok(confirmHtml.includes(FR_ID));
  assert.ok(confirmHtml.includes('confirmSend: true'));

  // Unchecked box rejected without hitting /start
  h.fetchCalls.length = 0;
  h.elements.get('ny2027FrConfirmChk').checked = false;
  await h.sandbox.confirmStartNy2027FinalReminder();
  assert.equal(h.fetchCalls.length, 0);
  assert.ok(h.elements.get('adminActionFeedback').textContent.includes('Check the confirmation box'));

  // Checked box + double-click fires /start exactly once with required body
  h.elements.get('ny2027FrConfirmChk').checked = true;
  let releaseStart;
  h.setFetchImpl(async (url) => {
    const u = String(url);
    if (u.endsWith('/start')) {
      return new Promise((resolve) => {
        releaseStart = () => resolve({
          ok: true, status: 200, headers: { get: () => 's1' },
          json: async () => ({ ok: true, broadcast: makeFrStatus({ status: 'running', authorized: true }) })
        });
      });
    }
    if (u.endsWith('/run-batch')) {
      return {
        ok: true, status: 200, headers: { get: () => 'b1' },
        json: async () => ({ ok: true, broadcast: makeFrStatus({ status: 'completed', authorized: true, sentCount: 2670, pendingCount: 0, progressPercent: 100 }) })
      };
    }
    throw new Error(`Unexpected URL: ${u}`);
  });
  const s1 = h.sandbox.confirmStartNy2027FinalReminder();
  const s2 = h.sandbox.confirmStartNy2027FinalReminder();
  const startCalls = h.fetchCalls.filter((c) => c.url.endsWith('/start'));
  assert.equal(startCalls.length, 1, 'Duplicate Start click must be blocked while in flight');
  assert.deepEqual(startCalls[0].body, { confirmSend: true, campaignId: FR_ID });
  releaseStart();
  await Promise.all([s1, s2]);
  await new Promise((r) => setTimeout(r, 20));
});

test('Pause, Resume, and Run Countdown Edit call exact endpoints and isolate V1 state', async () => {
  const h = createHarness();
  await h.sandbox.loadAdminNy2027FinalReminder();

  // Seed V1 state to prove complete isolation
  vm.runInContext(`_ny2027BcState = { broadcastId: "${V1_ID}", status: "running", totalRecipients: 2670, sentCount: 86 };`, h.sandbox);

  h.fetchCalls.length = 0;
  h.setFetchImpl(async (url) => {
    const u = String(url);
    if (u.endsWith('/pause')) {
      return { ok: true, status: 200, headers: { get: () => 'pa' }, json: async () => ({ ok: true, broadcast: makeFrStatus({ status: 'paused', authorized: true }) }) };
    }
    if (u.endsWith('/resume')) {
      return { ok: true, status: 200, headers: { get: () => 're' }, json: async () => ({ ok: true, broadcast: makeFrStatus({ status: 'running', authorized: true }) }) };
    }
    if (u.endsWith('/run-batch')) {
      return { ok: true, status: 200, headers: { get: () => 'rb' }, json: async () => ({ ok: true, broadcast: makeFrStatus({ status: 'paused', authorized: true, sentCount: 10, pendingCount: 2660 }) }) };
    }
    if (u.endsWith('/run-countdown-edits')) {
      return { ok: true, status: 200, headers: { get: () => 'ed' }, json: async () => ({ ok: true, batch: { edited: 12, skipped: 3 }, broadcast: makeFrStatus({ status: 'paused', authorized: true, deliveredMessageCount: 15, editCursor: 15 }) }) };
    }
    throw new Error(`Unexpected URL: ${u}`);
  });

  await h.sandbox.pauseNy2027FinalReminder();
  await h.sandbox.resumeNy2027FinalReminder();
  await new Promise((r) => setTimeout(r, 20));
  await h.sandbox.runNy2027FrCountdownEdits();

  const calledPaths = h.fetchCalls.map((c) => new URL(c.url).pathname);
  assert.ok(calledPaths.includes('/api/admin/broadcast/ny2027-final-reminder/pause'));
  assert.ok(calledPaths.includes('/api/admin/broadcast/ny2027-final-reminder/resume'));
  assert.ok(calledPaths.includes('/api/admin/broadcast/ny2027-final-reminder/run-countdown-edits'));
  assert.ok(calledPaths.every((p) => !p.includes('/api/admin/broadcast/ny2027/')));

  const v1State = vm.runInContext('_ny2027BcState', h.sandbox);
  assert.equal(v1State.broadcastId, V1_ID);
  assert.equal(v1State.status, 'running');
  assert.equal(v1State.sentCount, 86);
});

test('401 auth failure locks Admin Panel and timeout preserves previously rendered metrics', async () => {
  const h = createHarness();
  await h.sandbox.loadAdminNy2027FinalReminder();
  assert.ok(h.elements.get('adminWorkspaceBody').innerHTML.includes('2,670'));

  // Timeout keeps existing rendered progress and shows endpoint notice
  h.setFetchImpl(async () => {
    const e = new Error('aborted');
    e.name = 'AbortError';
    throw e;
  });
  await h.sandbox.loadAdminNy2027FinalReminder({ force: true });
  const afterTimeout = h.elements.get('adminWorkspaceBody').innerHTML;
  assert.ok(afterTimeout.includes('2,670'), 'Timeout must preserve existing metrics');
  assert.ok(afterTimeout.includes('/api/admin/broadcast/ny2027-final-reminder/status'));

  // Successful retry clears stale inline notice
  h.setFetchImpl(async () => ({
    ok: true, status: 200, headers: { get: () => 'ok2' },
    json: async () => ({ ok: true, broadcast: makeFrStatus({ sentCount: 55, pendingCount: 2615, progressPercent: 2.1 }) })
  }));
  await h.sandbox.loadAdminNy2027FinalReminder({ force: true });
  assert.ok(!h.elements.get('adminWorkspaceBody').innerHTML.includes('ny2027FrInlineNotice'));
  assert.ok(h.elements.get('adminWorkspaceBody').innerHTML.includes('2,615'));

  // 401 locks admin panel
  h.setFetchImpl(async () => ({
    ok: false, status: 401, headers: { get: () => 'unauth' },
    json: async () => ({ error: 'Unauthorized admin request' })
  }));
  await h.sandbox.loadAdminNy2027FinalReminder({ force: true });
  assert.equal(h.getLockedCalls(), 1);
  assert.equal(h.sandbox.adminUnlocked, false);
});

test('Shows Running (background) instead of Idle, enables Continue Sending, blocks duplicate Resume taps, and stops cleanly on fatal 503', async () => {
  const h = createHarness({
    fetchImpl: async () => ({
      ok: true, status: 200, headers: { get: () => 'bg1' },
      json: async () => ({
        ok: true,
        broadcast: makeFrStatus({
          status: 'running',
          authorized: true,
          totalRecipients: 2676,
          sentCount: 365,
          deliveredMessageCount: 365,
          pendingCount: 2241,
          errorFailedCount: 1,
          blockedCount: 69,
          failedCount: 70,
          progressPercent: 16.3,
          editCursor: 365
        })
      })
    })
  });
  await h.sandbox.loadAdminNy2027FinalReminder();
  const rendered = h.elements.get('adminWorkspaceBody').innerHTML;
  assert.ok(rendered.includes('Running (background)'), 'Must NOT show misleading Idle when backend status is running');
  assert.ok(rendered.includes('Continue Sending'), 'Must offer Continue Sending when authorized & running with pending recipients');
  assert.ok(rendered.includes('2,241'));
  assert.ok(rendered.includes('365'));
  assert.ok(rendered.includes('69'));

  // Rapid double-tap on Resume fires /resume once; 503 stops live loop immediately without retrying 3x
  h.fetchCalls.length = 0;
  let releaseResume;
  let runBatchCalls = 0;
  h.setFetchImpl(async (url) => {
    const u = String(url);
    if (u.endsWith('/resume')) {
      return new Promise((resolve) => {
        releaseResume = () => resolve({
          ok: true, status: 200, headers: { get: () => 'res1' },
          json: async () => ({ ok: true, broadcast: makeFrStatus({ status: 'running', authorized: true, totalRecipients: 2676, sentCount: 365, pendingCount: 2241 }) })
        });
      });
    }
    if (u.endsWith('/run-batch')) {
      runBatchCalls += 1;
      return {
        ok: false, status: 503, headers: { get: () => 'cfg' },
        json: async () => ({ error: 'MISSING_BOT_TOKEN', message: 'Telegram Bot token is not configured.' })
      };
    }
    throw new Error(`Unexpected URL: ${u}`);
  });

  const p1 = h.sandbox.resumeNy2027FinalReminder();
  const p2 = h.sandbox.resumeNy2027FinalReminder();
  assert.equal(h.fetchCalls.filter(c => c.url.endsWith('/resume')).length, 1, 'Duplicate rapid Resume taps must be ignored');
  releaseResume();
  await Promise.all([p1, p2]);
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(runBatchCalls, 1, 'Fatal 503 must stop live loop immediately instead of retrying 3 times');
  assert.ok(h.elements.get('adminWorkspaceBody').innerHTML.includes('Telegram Bot token is not configured.'));
});
