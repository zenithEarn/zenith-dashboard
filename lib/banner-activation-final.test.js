import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import {
  NY_CAMPAIGN_DEFAULT_ID,
  NY_CAMPAIGN_DURATION_MS,
  resolveAtomicCampaignActivation
} from './new-year-campaign.js';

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
    async list({ prefix = '' } = {}) {
      const keys = [];
      for (const k of map.keys()) {
        if (k.startsWith(prefix)) keys.push({ name: k });
      }
      return { keys, list_complete: true };
    }
  };
}

test('banner assets exist on disk and index.html wires GitHub Pages fallback cleanly for both banners', () => {
  assert.ok(fs.existsSync('./public/assets/new-year-2027-banner.jpg'));
  assert.ok(fs.existsSync('./public/assets/deposit-promo-banner.jpg'));

  const html = fs.readFileSync('./index.html', 'utf8');
  assert.ok(html.includes('data-fallback-src="./public/assets/new-year-2027-banner.jpg"'));
  assert.ok(html.includes('data-fallback-src="./public/assets/deposit-promo-banner.jpg"'));
  assert.ok(html.includes('onerror="handleZenivoraBannerImgError(this)"'));
  assert.ok(html.includes('function initPromoBannerAssetPaths()'));
  assert.ok(html.includes('host.endsWith(".github.io")'));
  assert.ok(html.includes('applyPublicNewYearCampaignFallback(cfg.newYearCampaign, cfg.serverTime)'));
});

test('public banner fallback shows NY slide immediately when active, ignores expired/disabled, yields to user payload, and prevents duplicate init', () => {
  const html = fs.readFileSync('./index.html', 'utf8');
  const startIdx = html.indexOf('const ny2027ClientState = {');
  const endIdx = html.indexOf('function renderNy2027HomeBonusCard()');
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const snippet = html.slice(startIdx, endIdx);

  const elements = new Map();
  const makeEl = (id) => {
    const classes = new Set();
    const attrs = new Map();
    return {
      id,
      style: {},
      textContent: '',
      classList: {
        toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c)
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      addEventListener: () => {}
    };
  };
  for (const id of ['promoBannerCarousel', 'promoCarouselTrack', 'legacyPromoCarouselSlide', 'depositPromoBanner', 'ny2027CarouselSlide', 'ny2027PromoBanner', 'ny2027BannerCountdown', 'ny2027DepositNotice', 'promoCarouselViewport']) {
    elements.set(id, makeEl(id));
  }
  const dots = [makeEl('dot0'), makeEl('dot1')];
  const imgFallback = makeEl('nyImg');
  imgFallback.setAttribute('data-fallback-src', './public/assets/new-year-2027-banner.jpg');
  imgFallback.src = './assets/new-year-2027-banner.jpg';

  const ctx = {
    console,
    Date,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Set,
    URLSearchParams,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
    window: {
      __DISABLE_NY2027_PREVIEW_OVERRIDE: true,
      location: { hostname: 'zenithearn.github.io', search: '' },
      addEventListener: () => {},
      matchMedia: () => ({ matches: false, addEventListener: () => {} })
    },
    document: {
      hidden: false,
      readyState: 'loading',
      getElementById: (id) => elements.get(id) || null,
      querySelectorAll: (sel) => {
        if (sel === '#promoCarouselDots .promo-carousel-dot') return dots;
        if (sel === 'img[data-fallback-src]') return [imgFallback];
        return [];
      },
      addEventListener: () => {}
    },
    renderNy2027HomeBonusCard: () => {},
    renderNy2027HistorySection: () => {}
  };
  vm.createContext(ctx);
  vm.runInContext(snippet, ctx);

  // 1. GitHub Pages path swap immediately avoids 404
  assert.equal(imgFallback.src, './public/assets/new-year-2027-banner.jpg');

  // 2. Fallback error handler tries data-fallback-src once, hides only if second attempt fails
  const genericImg = makeEl('gImg');
  genericImg.setAttribute('data-fallback-src', './public/assets/new-year-2027-banner.jpg');
  genericImg.src = './assets/new-year-2027-banner.jpg';
  ctx.handleZenivoraBannerImgError(genericImg);
  assert.equal(genericImg.src, './public/assets/new-year-2027-banner.jpg');
  assert.notEqual(genericImg.style.display, 'none');
  ctx.handleZenivoraBannerImgError(genericImg);
  assert.equal(genericImg.style.display, 'none');

  // 3. Active public config shows NY banner immediately as Slide 0, without claiming user bonus notice yet
  const now = Date.now();
  ctx.applyPublicNewYearCampaignFallback({
    enabled: true,
    active: true,
    expired: false,
    campaignId: NY_CAMPAIGN_DEFAULT_ID,
    activatedAt: now - 1000,
    endsAt: now + NY_CAMPAIGN_DURATION_MS - 1000
  }, now);
  assert.equal(elements.get('ny2027CarouselSlide').style.display, '');
  assert.equal(elements.get('promoBannerCarousel').classList.contains('is-single'), false);
  assert.equal(elements.get('promoCarouselTrack').style.transform, 'translateX(0%)');
  assert.equal(elements.get('ny2027DepositNotice').style.display, 'none');

  // 4. Authoritative user payload with alreadyRewarded=true hides NY banner immediately
  ctx.applyNewYearCampaignPayload({
    enabled: true,
    active: true,
    expired: false,
    eligible: false,
    eligibleForBanner: false,
    alreadyRewarded: true,
    serverTime: now,
    endsAt: now + NY_CAMPAIGN_DURATION_MS - 1000,
    bonuses: []
  });
  assert.equal(elements.get('ny2027CarouselSlide').style.display, 'none');
  assert.equal(elements.get('promoBannerCarousel').classList.contains('is-single'), true);

  // 5. Subsequent public config refresh does NOT overwrite already-loaded authoritative user payload
  ctx.applyPublicNewYearCampaignFallback({
    enabled: true,
    active: true,
    expired: false,
    campaignId: NY_CAMPAIGN_DEFAULT_ID,
    activatedAt: now - 1000,
    endsAt: now + NY_CAMPAIGN_DURATION_MS - 1000
  }, now + 5000);
  assert.equal(elements.get('ny2027CarouselSlide').style.display, 'none');
});

test('atomic campaign activation sets immutable 120h UTC window once under concurrent calls and never resets on redeploy/retry', async () => {
  const t0 = Date.UTC(2026, 11, 30, 12, 0, 0);
  const first = resolveAtomicCampaignActivation({ enabled: false, activatedAt: null, endsAt: null }, t0, 'ops');
  assert.equal(first.created, true);
  assert.equal(first.config.activatedAt, t0);
  assert.equal(first.config.endsAt, t0 + NY_CAMPAIGN_DURATION_MS);

  const second = resolveAtomicCampaignActivation(first.config, t0 + 3600000, 'ops2');
  assert.equal(second.created, false);
  assert.equal(second.alreadyActivated, true);
  assert.equal(second.config.activatedAt, t0);
  assert.equal(second.config.endsAt, t0 + NY_CAMPAIGN_DURATION_MS);

  // Full Worker DO concurrency test
  const kv = createMockKV({
    'zenivora:config:app': JSON.stringify({
      maintenanceMode: false,
      newYearCampaign: { enabled: false, campaignId: NY_CAMPAIGN_DEFAULT_ID, activatedAt: null, endsAt: null }
    })
  });
  const env = { ZENIVORA_KV: kv, ADMIN_SECRET: 'test-admin-secret-xyz' };
  env.REFERRAL_GIFT_DO = createDurableObjectNamespace(ReferralGiftCoordinator, { env });

  const responses = await Promise.all([1, 2, 3, 4].map(() =>
    worker.fetch(new Request('https://worker.test/api/admin/campaign/new-year-2027/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-admin-secret': env.ADMIN_SECRET },
      body: JSON.stringify({ reason: 'Concurrent activation race test' })
    }), env).then(r => r.json())
  ));

  const createdCount = responses.filter(r => r.created === true).length;
  assert.equal(createdCount, 1);
  const activatedAts = new Set(responses.map(r => r.config.activatedAt));
  const endsAts = new Set(responses.map(r => r.config.endsAt));
  assert.equal(activatedAts.size, 1);
  assert.equal(endsAts.size, 1);
  const [act] = [...activatedAts];
  const [end] = [...endsAts];
  assert.equal(end - act, NY_CAMPAIGN_DURATION_MS);
});
