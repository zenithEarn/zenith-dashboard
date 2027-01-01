import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {
  NY_CAMPAIGN_DEFAULT_ID,
  NY_CAMPAIGN_ORIGINAL_DURATION_MS,
  NY_CAMPAIGN_EXTENSION_MS,
  NY_CAMPAIGN_DURATION_HOURS,
  NY_CAMPAIGN_DURATION_MS,
  NY_CAMPAIGN_MIN_DEPOSIT_USDT,
  NY_CAMPAIGN_BONUS_LOCK_MS,
  NY_CAMPAIGN_FALLBACK_DAILY_RATE,
  DEFAULT_NEW_YEAR_CAMPAIGN_CONFIG,
  normalizeNewYearCampaignConfig,
  isCampaignWindowActive,
  isCampaignExpired,
  validateAdminCampaignUpdate,
  calculateOneTimeBonusMicro,
  evaluateNewYearCampaignEligibility,
  evaluateBonusForCreditedDeposit,
  unlockMatureCampaignBonusesSync,
  syncCampaignBonusMiningState,
  reverseCampaignBonusForDeposit,
  buildPublicNewYearCampaignPayload,
  resolveBonusDailyRate,
  maskUserIdForCampaignAdmin
} from './new-year-campaign.js';
import crypto from 'node:crypto';
import worker, { ReferralGiftCoordinator } from '../worker.js';
import { createDurableObjectNamespace } from './test-do-helper.js';
import { DEFAULT_MINING_TIERS, syncDepositMiningState, calculateDepositMiningSnapshot, claimUnifiedDailyMining } from './mining.js';
import { calculateUserBalances, validateWithdrawalRequestAmount, toMicroUsd, fromMicroUsd } from './balances.js';

const BASE_TIME = Date.UTC(2026, 11, 29, 0, 0, 0); // 2026-12-29T00:00:00Z
const ACTIVE_CFG = normalizeNewYearCampaignConfig({
  enabled: true,
  campaignId: NY_CAMPAIGN_DEFAULT_ID,
  activatedAt: BASE_TIME,
  endsAt: BASE_TIME + NY_CAMPAIGN_DURATION_MS
});

// Existing live configured mining rate across Zenivora (33.33% daily)
const CONFIGURED_3333_TIERS = [
  { id: 'starter', name: 'Starter', minAmount: 3, maxAmount: 14.99, dailyRate: 33.33, enabled: true },
  { id: 'bronze', name: 'Bronze', minAmount: 15, maxAmount: 24.99, dailyRate: 33.33, enabled: true },
  { id: 'silver', name: 'Silver', minAmount: 25, maxAmount: 49.99, dailyRate: 33.33, enabled: true },
  { id: 'gold', name: 'Gold', minAmount: 50, maxAmount: 99.99, dailyRate: 33.33, enabled: true },
  { id: 'vip', name: 'VIP', minAmount: 100, maxAmount: null, dailyRate: 33.33, enabled: true }
];

function makeUserState(overrides = {}) {
  return {
    userId: '123456789',
    balance: 0,
    lockedBalance: 0,
    totalEarned: 0,
    miningEarnings: 0,
    deposits: [],
    campaignBonuses: [],
    rewardHistory: [],
    ...overrides
  };
}

function makeDeposit(overrides = {}) {
  return {
    id: 'DEP-1001',
    userId: '123456789',
    amount: 15,
    verifiedAmount: 15,
    txid: '0x' + 'a'.repeat(64),
    status: 'Locked (120h)',
    credited: true,
    unlocked: false,
    approvedAt: BASE_TIME + 1000,
    createdAt: BASE_TIME + 1000,
    unlockAt: BASE_TIME + 1000 + NY_CAMPAIGN_BONUS_LOCK_MS,
    ...overrides
  };
}

test('default campaign config is disabled and strictly 120h (72h + 48h ext) / $15 / 100% / immediate activation / 33.33% fallback', () => {
  assert.equal(DEFAULT_NEW_YEAR_CAMPAIGN_CONFIG.enabled, false);
  assert.equal(NY_CAMPAIGN_ORIGINAL_DURATION_MS, 72 * 3600 * 1000);
  assert.equal(NY_CAMPAIGN_EXTENSION_MS, 48 * 3600 * 1000);
  assert.equal(NY_CAMPAIGN_DURATION_HOURS, 120);
  assert.equal(DEFAULT_NEW_YEAR_CAMPAIGN_CONFIG.durationMs, 120 * 3600 * 1000);
  assert.equal(DEFAULT_NEW_YEAR_CAMPAIGN_CONFIG.minDeposit, 15);
  assert.equal(DEFAULT_NEW_YEAR_CAMPAIGN_CONFIG.bonusPercent, 100);
  assert.equal(DEFAULT_NEW_YEAR_CAMPAIGN_CONFIG.bonusLockMs, 0);
  assert.equal(NY_CAMPAIGN_BONUS_LOCK_MS, 0);
  assert.equal(NY_CAMPAIGN_FALLBACK_DAILY_RATE, 33.33);
  assert.equal(isCampaignWindowActive(DEFAULT_NEW_YEAR_CAMPAIGN_CONFIG, BASE_TIME), false);
});

test('exact 100% one-time bonus BigInt calculation for $15, $25, $50, $100, $200 as immediately active non-withdrawable mining power', () => {
  for (const amt of [15, 25, 50, 100, 200]) {
    const bonusMicro = calculateOneTimeBonusMicro(amt, 100);
    assert.equal(bonusMicro, toMicroUsd(amt));
    assert.equal(fromMicroUsd(bonusMicro), amt);
  }
  const state = makeUserState();
  for (const amt of [15, 25, 50, 100, 200]) {
    const dep = makeDeposit({ id: `DEP-${amt}`, amount: amt, verifiedAmount: amt });
    const res = evaluateBonusForCreditedDeposit(state, dep, ACTIVE_CFG, BASE_TIME + 2000, { miningTiers: CONFIGURED_3333_TIERS });
    assert.equal(res.eligible, true);
    assert.equal(res.bonus.amount, amt);
    assert.equal(res.bonus.nonWithdrawable, true);
    assert.equal(res.bonus.dailyRate, 33.33);
    assert.equal(res.bonus.status, 'Active Mining Power');
    assert.equal(res.bonus.unlocked, true);
    assert.equal(res.bonus.miningEligible, true);
    assert.equal(res.bonus.lockDurationMs, 0);
    assert.equal(res.bonus.unlockAt, dep.approvedAt);
  }
});

test('bonus principal is strictly non-withdrawable and separated from cash balance & deposit lockedBalance while tracked in combinedTotalBalance', () => {
  const dep = makeDeposit({ id: 'DEP-15', amount: 15, verifiedAmount: 15, approvedAt: BASE_TIME + 1000 });
  const state = makeUserState({ deposits: [dep], lockedBalance: 15, balance: 0 });
  const res = evaluateBonusForCreditedDeposit(state, dep, ACTIVE_CFG, BASE_TIME + 1000, { miningTiers: CONFIGURED_3333_TIERS });
  assert.equal(res.eligible, true);
  state.campaignBonuses.push(res.bonus);
  state.rewardHistory.push(res.historyEntry);

  const bals = calculateUserBalances(state);
  assert.equal(bals.withdrawableBalance, 0);
  assert.equal(bals.lockedBalance, 15);
  assert.equal(bals.totalBalance, 15);
  assert.equal(bals.bonusPrincipal, 15);
  assert.equal(bals.combinedTotalBalance, 30);

  const wdAttempt = validateWithdrawalRequestAmount(state, 1.00, { minWithdrawal: 0.10, withdrawalFee: 0 });
  assert.equal(wdAttempt.ok, false);
  assert.equal(wdAttempt.error, 'INSUFFICIENT_BALANCE');

  const wdFullBonus = validateWithdrawalRequestAmount(state, 15.00, { minWithdrawal: 0.10, withdrawalFee: 0 });
  assert.equal(wdFullBonus.ok, false);
  assert.equal(wdFullBonus.error, 'INSUFFICIENT_BALANCE');

  const pub = buildPublicNewYearCampaignPayload(state, ACTIVE_CFG, BASE_TIME + 1500, { miningTiers: CONFIGURED_3333_TIERS });
  assert.equal(pub.nonWithdrawable, true);
  assert.equal(pub.bonusMiningPower, 15);
  assert.equal(pub.lockedBonusBalance, 0);
  assert.equal(pub.activeBonusPrincipal, 15);
  assert.equal(pub.bonusConfiguredRate, 33.33);
  assert.equal(pub.bonusProjectedDailyReward, 4.9995);
  assert.equal(pub.bonusDailyReward, 4.9995);
});

test('eligible: existing depositor with prior credited deposit before activatedAt receives one-time bonus', () => {
  const prior = makeDeposit({ id: 'DEP-OLD', approvedAt: BASE_TIME - 60000, createdAt: BASE_TIME - 60000 });
  const state = makeUserState({ deposits: [prior] });
  const elig = evaluateNewYearCampaignEligibility(state, ACTIVE_CFG, BASE_TIME + 1000);
  assert.equal(elig.eligible, true);
  assert.equal(elig.reason, 'ELIGIBLE');
  const pub = buildPublicNewYearCampaignPayload(state, ACTIVE_CFG, BASE_TIME + 1000);
  assert.equal(pub.eligibleForBanner, true);
});

test('ineligible: $3 deposit, pending deposit, rejected deposit, refunded deposit', () => {
  const state = makeUserState();
  assert.equal(
    evaluateBonusForCreditedDeposit(state, makeDeposit({ amount: 3, verifiedAmount: 3 }), ACTIVE_CFG, BASE_TIME + 1000).reason,
    'BELOW_MIN_DEPOSIT'
  );
  assert.equal(
    evaluateBonusForCreditedDeposit(state, makeDeposit({ status: 'Pending Review', credited: false }), ACTIVE_CFG, BASE_TIME + 1000).reason,
    'DEPOSIT_NOT_CREDITED'
  );
  assert.equal(
    evaluateBonusForCreditedDeposit(state, makeDeposit({ status: 'Rejected', credited: false }), ACTIVE_CFG, BASE_TIME + 1000).reason,
    'DEPOSIT_NOT_CREDITED'
  );
  assert.equal(
    evaluateBonusForCreditedDeposit(state, makeDeposit({ refunded: true }), ACTIVE_CFG, BASE_TIME + 1000).reason,
    'DEPOSIT_NOT_CREDITED'
  );
  assert.equal(
    evaluateBonusForCreditedDeposit(state, makeDeposit({ reversed: true }), ACTIVE_CFG, BASE_TIME + 1000).reason,
    'DEPOSIT_NOT_CREDITED'
  );
});

test('eligible: after below-minimum $3 or failed/refunded attempt during campaign, later credited $15 qualifies once', () => {
  const firstSmall = makeDeposit({ id: 'DEP-SMALL', amount: 3, verifiedAmount: 3, txid: '0x' + '1'.repeat(64), approvedAt: BASE_TIME + 1000 });
  const failedAttempt = makeDeposit({ id: 'DEP-FAIL', amount: 25, verifiedAmount: 25, status: 'Rejected', credited: false, txid: '0x' + '3'.repeat(64), approvedAt: BASE_TIME + 2000 });
  const refundedAttempt = makeDeposit({ id: 'DEP-REF', amount: 50, verifiedAmount: 50, status: 'Refunded', credited: false, refunded: true, txid: '0x' + '4'.repeat(64), approvedAt: BASE_TIME + 3000 });
  const secondBig = makeDeposit({ id: 'DEP-BIG', amount: 15, verifiedAmount: 15, txid: '0x' + '2'.repeat(64), approvedAt: BASE_TIME + 5000 });
  const state = makeUserState({ deposits: [firstSmall, failedAttempt, refundedAttempt, secondBig] });
  const res = evaluateBonusForCreditedDeposit(state, secondBig, ACTIVE_CFG, BASE_TIME + 5000, { miningTiers: CONFIGURED_3333_TIERS });
  assert.equal(res.eligible, true);
  assert.equal(res.bonus.amount, 15);
  assert.equal(res.bonus.dailyRate, 33.33);
  state.campaignBonuses.push(res.bonus);
  // Subsequent deposit after bonus issued must NOT receive a second bonus
  const thirdBig = makeDeposit({ id: 'DEP-THIRD', amount: 50, verifiedAmount: 50, txid: '0x' + '5'.repeat(64), approvedAt: BASE_TIME + 9000 });
  state.deposits.push(thirdBig);
  const res2 = evaluateBonusForCreditedDeposit(state, thirdBig, ACTIVE_CFG, BASE_TIME + 9000, { miningTiers: CONFIGURED_3333_TIERS });
  assert.equal(res2.eligible, false);
  assert.equal(res2.alreadyRewarded, true);
});

test('ineligible: expired window and fail-closed on missing deposit history', () => {
  const state = makeUserState();
  const afterEnd = BASE_TIME + NY_CAMPAIGN_DURATION_MS;
  assert.equal(isCampaignExpired(ACTIVE_CFG, afterEnd), true);
  assert.equal(isCampaignWindowActive(ACTIVE_CFG, afterEnd), false);
  assert.equal(evaluateNewYearCampaignEligibility(state, ACTIVE_CFG, afterEnd).reason, 'CAMPAIGN_EXPIRED');

  const brokenState = { userId: '999', deposits: null };
  assert.equal(evaluateNewYearCampaignEligibility(brokenState, ACTIVE_CFG, BASE_TIME + 1000).reason, 'DEPOSIT_HISTORY_UNAVAILABLE');
});

test('one-time issuance prevents duplicate callback, repeated deposits, and keeps principal locked separately', () => {
  const dep1 = makeDeposit({ id: 'DEP-1', amount: 50, verifiedAmount: 50, txid: '0x' + 'a'.repeat(64) });
  const state = makeUserState({ deposits: [dep1], lockedBalance: 50 });
  const first = evaluateBonusForCreditedDeposit(state, dep1, ACTIVE_CFG, BASE_TIME + 2000, { miningTiers: CONFIGURED_3333_TIERS });
  assert.equal(first.eligible, true);
  state.campaignBonuses.push(first.bonus);
  state.rewardHistory.push(first.historyEntry);

  // Duplicate callback for same deposit
  const dup = evaluateBonusForCreditedDeposit(state, dep1, ACTIVE_CFG, BASE_TIME + 3000, { miningTiers: CONFIGURED_3333_TIERS });
  assert.equal(dup.eligible, false);
  assert.equal(dup.alreadyRewarded, true);

  // Second deposit during campaign
  const dep2 = makeDeposit({ id: 'DEP-2', amount: 100, verifiedAmount: 100, txid: '0x' + 'b'.repeat(64) });
  state.deposits.push(dep2);
  const second = evaluateBonusForCreditedDeposit(state, dep2, ACTIVE_CFG, BASE_TIME + 4000, { miningTiers: CONFIGURED_3333_TIERS });
  assert.equal(second.eligible, false);
  assert.equal(second.alreadyRewarded, true);

  assert.equal(state.balance, 0);
  assert.equal(state.lockedBalance, 50);
  const pub = buildPublicNewYearCampaignPayload(state, ACTIVE_CFG, BASE_TIME + 4000, { miningTiers: CONFIGURED_3333_TIERS });
  assert.equal(pub.lockedBonusBalance, 0);
  assert.equal(pub.activeBonusPrincipal, 50);
  assert.equal(pub.bonusMiningPower, 50);
  assert.equal(pub.eligibleForBanner, false);
});

test('bonus mining activates immediately at configured 33.33% daily rate (never 100%), migrates legacy locked records idempotently, and prevents duplicate claims', () => {
  const dep = makeDeposit({ id: 'DEP-15-RATE', amount: 15, verifiedAmount: 15, approvedAt: BASE_TIME + 1000 });
  const state = makeUserState({ deposits: [dep], lockedBalance: 15 });
  const granted = evaluateBonusForCreditedDeposit(state, dep, ACTIVE_CFG, BASE_TIME + 1000, { miningTiers: CONFIGURED_3333_TIERS });
  state.campaignBonuses.push(granted.bonus);

  // Immediately active right after credit (0ms waiting)
  const rightAfter = BASE_TIME + 1000;
  const activeNow = syncCampaignBonusMiningState(state, { miningEnabled: true, miningTiers: CONFIGURED_3333_TIERS }, rightAfter, { accrueOnly: true });
  assert.equal(activeNow.lockedBonusBalance, 0);
  assert.equal(activeNow.activeBonusPrincipal, 15);
  assert.equal(activeNow.dailyReward, 4.9995);
  assert.equal(state.balance, 0);

  // Omitted miningTiers also falls back to configured 33.33% rate (never 100% and never reduced)
  const fallbackRate = resolveBonusDailyRate(state, state.campaignBonuses[0], undefined);
  assert.equal(fallbackRate.dailyRate, 33.33);

  // Exactly 24h after grant -> 1 full day earned immediately at 33.33% daily = $4.9995 (NOT 100% = $15!)
  const afterOneDayPostUnlock = dep.approvedAt + 24 * 3600 * 1000;
  const claim1 = syncCampaignBonusMiningState(state, { miningEnabled: true, miningTiers: CONFIGURED_3333_TIERS }, afterOneDayPostUnlock, {
    accrueOnly: false,
    historyId: 'TEST-CLAIM-1'
  });
  // Settlement rounds down to 0.001 increments (4.999 settled, 0.0005 remains pending)
  assert.equal(claim1.claimedAmount, 4.999);
  assert.equal(claim1.pendingAccrued, 0.0005);
  assert.equal(claim1.totalEarned, 4.9995);
  assert.equal(claim1.dailyReward, 4.9995);
  assert.equal(claim1.dailyRate, 33.33);
  assert.equal(state.balance, 4.999);
  assert.equal(state.miningEarnings, 4.999);
  assert.equal(state.totalEarned, 4.999);
  assert.equal(state.lockedBalance, 15);
  assert.equal(state.rewardHistory.some(r => r.type === 'campaign_bonus_mining' && r.amount === 4.999), true);

  // Immediate duplicate claim attempt at same timestamp -> 0 claimed
  const claimDup = syncCampaignBonusMiningState(state, { miningEnabled: true, miningTiers: CONFIGURED_3333_TIERS }, afterOneDayPostUnlock, {
    accrueOnly: false,
    historyId: 'TEST-CLAIM-DUP'
  });
  assert.equal(claimDup.claimedAmount, 0);
  assert.equal(state.balance, 4.999);

  // $50 bonus check: $50 * 33.33% = $16.665/day (never $50/day)
  const dep50 = makeDeposit({ id: 'DEP-50-RATE', amount: 50, verifiedAmount: 50, approvedAt: BASE_TIME + 1000 });
  const state50 = makeUserState({ deposits: [dep50], lockedBalance: 50 });
  const granted50 = evaluateBonusForCreditedDeposit(state50, dep50, ACTIVE_CFG, BASE_TIME + 1000, {});
  state50.campaignBonuses.push(granted50.bonus);
  const res50 = syncCampaignBonusMiningState(state50, { miningEnabled: true }, dep50.approvedAt + 24 * 3600 * 1000, { accrueOnly: true });
  assert.equal(res50.dailyRate, 33.33);
  assert.equal(res50.dailyReward, 16.665);
  assert.equal(res50.pendingAccrued, 16.665);
});

test('bonus reversal stops accrual and appends immutable audit entry', () => {
  const dep = makeDeposit({ id: 'DEP-REV', amount: 25, verifiedAmount: 25 });
  const state = makeUserState({ deposits: [dep], lockedBalance: 25 });
  const granted = evaluateBonusForCreditedDeposit(state, dep, ACTIVE_CFG, BASE_TIME + 1000, { miningTiers: CONFIGURED_3333_TIERS });
  state.campaignBonuses.push(granted.bonus);

  const rev = reverseCampaignBonusForDeposit(state, { depositId: 'DEP-REV' }, BASE_TIME + 5000, 'Deposit refunded');
  assert.equal(rev.reversed, true);
  assert.equal(state.campaignBonuses[0].status, 'Reversed');
  assert.equal(state.campaignBonuses[0].refunded, true);
  assert.equal(state.rewardHistory.some(r => r.type === 'campaign_bonus_reversal'), true);

  const wayLater = dep.approvedAt + NY_CAMPAIGN_BONUS_LOCK_MS + 48 * 3600 * 1000;
  unlockMatureCampaignBonusesSync(state, wayLater);
  const res = syncCampaignBonusMiningState(state, { miningEnabled: true, miningTiers: CONFIGURED_3333_TIERS }, wayLater, { accrueOnly: false });
  assert.equal(res.claimedAmount, 0);
  assert.equal(state.balance, 0);
});

test('admin config locks timing/rules after start and permits only emergency disable', () => {
  assert.equal(
    validateAdminCampaignUpdate(DEFAULT_NEW_YEAR_CAMPAIGN_CONFIG, { enabled: true, activatedAt: BASE_TIME, durationMs: 3600 * 1000 }, BASE_TIME - 5000).ok,
    false
  );
  const sched = validateAdminCampaignUpdate(DEFAULT_NEW_YEAR_CAMPAIGN_CONFIG, { enabled: true, activatedAt: BASE_TIME }, BASE_TIME - 5000);
  assert.equal(sched.ok, true);
  assert.equal(sched.config.endsAt, BASE_TIME + NY_CAMPAIGN_DURATION_MS);

  const lockCheck1 = validateAdminCampaignUpdate(ACTIVE_CFG, { activatedAt: BASE_TIME + 10000 }, BASE_TIME + 5000);
  assert.equal(lockCheck1.ok, false);
  assert.equal(lockCheck1.statusCode, 409);
  assert.equal(lockCheck1.error, 'CAMPAIGN_LOCKED_AFTER_START');

  const lockCheck2 = validateAdminCampaignUpdate(ACTIVE_CFG, { minDeposit: 5 }, BASE_TIME + 5000);
  assert.equal(lockCheck2.ok, false);
  assert.equal(lockCheck2.statusCode, 409);

  const dis = validateAdminCampaignUpdate(ACTIVE_CFG, { enabled: false }, BASE_TIME + 5000, 'admin:1');
  assert.equal(dis.ok, true);
  assert.equal(dis.action, 'emergency_disable');
  assert.equal(dis.config.enabled, false);
  assert.equal(maskUserIdForCampaignAdmin('123456789'), '123***789');
});

test('carousel JS runtime: shows Slide 2 only when backend active+eligible, swipes both ways, opens deposit modal, auto-hides at expiry, and renders Home bonus card', () => {
  const html = fs.readFileSync('index.html', 'utf8');
  const startMarker = '// === 2027 NEW YEAR 100% ONE-TIME BONUS CAROUSEL & STATE ===';
  const endMarker = 'function openDepositFromNewYearBanner(event) {';
  const sIdx = html.indexOf(startMarker);
  const eStart = html.indexOf(endMarker, sIdx);
  const eIdx = html.indexOf('\n}', eStart) + 2;
  assert.ok(sIdx > 0 && eIdx > sIdx);
  const carouselCode = html.slice(sIdx, eIdx);

  function makeEl(id) {
    const classes = new Set();
    const attrs = {};
    const listeners = {};
    return {
      id,
      style: { display: '', transform: '' },
      textContent: '',
      innerHTML: '',
      classList: {
        toggle(cls, force) {
          if (force === undefined) {
            if (classes.has(cls)) classes.delete(cls);
            else classes.add(cls);
          } else if (force) classes.add(cls);
          else classes.delete(cls);
        },
        add(cls) { classes.add(cls); },
        remove(cls) { classes.delete(cls); },
        contains(cls) { return classes.has(cls); }
      },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] ?? null; },
      addEventListener(type, fn) {
        if (!listeners[type]) listeners[type] = [];
        listeners[type].push(fn);
      },
      dispatch(type, ev = {}) {
        (listeners[type] || []).forEach(fn => fn(ev));
      }
    };
  }

  const els = {
    promoBannerCarousel: makeEl('promoBannerCarousel'),
    promoCarouselViewport: makeEl('promoCarouselViewport'),
    promoCarouselTrack: makeEl('promoCarouselTrack'),
    legacyPromoCarouselSlide: makeEl('legacyPromoCarouselSlide'),
    depositPromoBanner: makeEl('depositPromoBanner'),
    ny2027CarouselSlide: makeEl('ny2027CarouselSlide'),
    ny2027PromoBanner: makeEl('ny2027PromoBanner'),
    ny2027BannerCountdown: makeEl('ny2027BannerCountdown'),
    ny2027DepositCountdown: makeEl('ny2027DepositCountdown'),
    ny2027DepositNotice: makeEl('ny2027DepositNotice'),
    ny2027ExtendedStrip: makeEl('ny2027ExtendedStrip'),
    ny2027ExtendedDeadline: makeEl('ny2027ExtendedDeadline'),
    ny2027DepositDeadlineText: makeEl('ny2027DepositDeadlineText'),
    ny2027HomeBonusCard: makeEl('ny2027HomeBonusCard'),
    depositHistBonusSection: makeEl('depositHistBonusSection')
  };
  els.promoCarouselViewport.clientWidth = 360;
  els.promoBannerCarousel.classList.toggle('is-single', true);
  els.ny2027CarouselSlide.style.display = 'none';
  const dots = [makeEl('dot0'), makeEl('dot1')];

  const depositCalls = [];
  let fakeNow = BASE_TIME + 1000;
  const ctx = {
    Date: Object.assign(function() { return new Date(fakeNow); }, { now: () => fakeNow }),
    document: {
      hidden: false,
      getElementById: (id) => els[id] || null,
      querySelectorAll: (sel) => (sel.includes('promo-carousel-dot') ? dots : [])
    },
    window: {},
    setInterval: () => 999,
    clearInterval: () => {},
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    escapeHtml: (s) => String(s ?? ''),
    formatDepositDate: () => '2026-12-29',
    openDepositModal: (amt, tag) => depositCalls.push({ amt, tag }),
    console
  };
  vm.createContext(ctx);
  vm.runInContext(carouselCode, ctx);

  // 1) Disabled / ineligible shows ONLY original 33.33% banner at 0%
  ctx.applyNewYearCampaignPayload({
    enabled: false,
    active: false,
    eligibleForBanner: false,
    alreadyRewarded: false,
    serverTime: fakeNow,
    endsAt: null,
    bonuses: []
  }, []);
  assert.equal(els.promoBannerCarousel.classList.contains('is-single'), true);
  assert.equal(els.ny2027CarouselSlide.style.display, 'none');
  assert.equal(els.legacyPromoCarouselSlide.style.display, '');
  assert.equal(els.promoCarouselTrack.style.transform, 'translateX(0%)');
  assert.equal(els.ny2027DepositNotice.style.display, 'none');
  assert.equal(els.ny2027HomeBonusCard.style.display, 'none');

  // 2) Active & eligible shows New Year banner FIRST (Slide 0, left slot at translateX(0%))
  const endsAt = BASE_TIME + NY_CAMPAIGN_DURATION_MS;
  ctx.applyNewYearCampaignPayload({
    enabled: true,
    active: true,
    eligibleForBanner: true,
    alreadyRewarded: false,
    serverTime: fakeNow,
    endsAt,
    bonuses: []
  }, []);
  assert.equal(els.promoBannerCarousel.classList.contains('is-single'), false);
  assert.equal(els.promoBannerCarousel.classList.contains('is-at-ny'), true);
  assert.equal(els.ny2027CarouselSlide.style.display, '');
  assert.equal(els.ny2027CarouselSlide.getAttribute('aria-hidden'), 'false');
  assert.equal(els.legacyPromoCarouselSlide.getAttribute('aria-hidden'), 'true');
  assert.equal(els.promoCarouselTrack.style.transform, 'translateX(0%)');
  assert.equal(dots[0].classList.contains('is-active'), true);
  assert.equal(els.ny2027DepositNotice.style.display, 'block');
  assert.equal(els.ny2027ExtendedStrip.style.display, 'flex');
  assert.match(els.ny2027BannerCountdown.textContent, /^4d 23:59:59$/);

  // 3) From New Year (Slide 0): Swipe LEFT -> reveals Original 33.33% banner (translateX(-100%))
  els.promoCarouselViewport.dispatch('touchstart', { touches: [{ clientX: 240, clientY: 50 }] });
  els.promoCarouselViewport.dispatch('touchmove', { touches: [{ clientX: 90, clientY: 52 }], cancelable: true, preventDefault() {} });
  els.promoCarouselViewport.dispatch('touchend', { changedTouches: [{ clientX: 90, clientY: 52 }] });
  assert.equal(els.promoCarouselTrack.style.transform, 'translateX(-100%)');
  assert.equal(els.promoBannerCarousel.classList.contains('is-at-legacy'), true);
  assert.equal(els.legacyPromoCarouselSlide.getAttribute('aria-hidden'), 'false');
  assert.equal(els.ny2027CarouselSlide.getAttribute('aria-hidden'), 'true');
  assert.equal(dots[1].classList.contains('is-active'), true);

  // 4) From Original (Slide 1): Swipe RIGHT -> returns to New Year banner (translateX(0%))
  els.promoCarouselViewport.dispatch('touchstart', { touches: [{ clientX: 70, clientY: 50 }] });
  els.promoCarouselViewport.dispatch('touchmove', { touches: [{ clientX: 220, clientY: 52 }], cancelable: true, preventDefault() {} });
  els.promoCarouselViewport.dispatch('touchend', { changedTouches: [{ clientX: 220, clientY: 52 }] });
  assert.equal(els.promoCarouselTrack.style.transform, 'translateX(0%)');
  assert.equal(els.promoBannerCarousel.classList.contains('is-at-ny'), true);
  assert.equal(dots[0].classList.contains('is-active'), true);

  // 5) From New Year (Slide 0): Swipe RIGHT -> ALSO reveals Original 33.33% banner (translateX(-100%))
  els.promoCarouselViewport.dispatch('touchstart', { touches: [{ clientX: 70, clientY: 50 }] });
  els.promoCarouselViewport.dispatch('touchmove', { touches: [{ clientX: 230, clientY: 52 }], cancelable: true, preventDefault() {} });
  els.promoCarouselViewport.dispatch('touchend', { changedTouches: [{ clientX: 230, clientY: 52 }] });
  assert.equal(els.promoCarouselTrack.style.transform, 'translateX(-100%)');
  assert.equal(els.promoBannerCarousel.classList.contains('is-at-legacy'), true);
  assert.equal(dots[1].classList.contains('is-active'), true);

  // 6) From Original (Slide 1): Swipe LEFT -> ALSO returns to New Year banner (translateX(0%))
  els.promoCarouselViewport.dispatch('touchstart', { touches: [{ clientX: 240, clientY: 50 }] });
  els.promoCarouselViewport.dispatch('touchmove', { touches: [{ clientX: 80, clientY: 52 }], cancelable: true, preventDefault() {} });
  els.promoCarouselViewport.dispatch('touchend', { changedTouches: [{ clientX: 80, clientY: 52 }] });
  assert.equal(els.promoCarouselTrack.style.transform, 'translateX(0%)');
  assert.equal(els.promoBannerCarousel.classList.contains('is-at-ny'), true);
  assert.equal(dots[0].classList.contains('is-active'), true);

  // Pointer drag: ALL 4 directions switch cleanly between slides
  els.promoCarouselViewport.dispatch('pointerdown', { pointerType: 'mouse', button: 0, pointerId: 1, clientX: 240, clientY: 40 });
  els.promoCarouselViewport.dispatch('pointermove', { pointerId: 1, clientX: 90, clientY: 42 });
  els.promoCarouselViewport.dispatch('pointerup', { pointerId: 1, clientX: 90, clientY: 42 });
  assert.equal(els.promoCarouselTrack.style.transform, 'translateX(-100%)');

  els.promoCarouselViewport.dispatch('pointerdown', { pointerType: 'mouse', button: 0, pointerId: 2, clientX: 70, clientY: 40 });
  els.promoCarouselViewport.dispatch('pointermove', { pointerId: 2, clientX: 210, clientY: 42 });
  els.promoCarouselViewport.dispatch('pointerup', { pointerId: 2, clientX: 210, clientY: 42 });
  assert.equal(els.promoCarouselTrack.style.transform, 'translateX(0%)');

  els.promoCarouselViewport.dispatch('pointerdown', { pointerType: 'mouse', button: 0, pointerId: 3, clientX: 70, clientY: 40 });
  els.promoCarouselViewport.dispatch('pointermove', { pointerId: 3, clientX: 220, clientY: 42 });
  els.promoCarouselViewport.dispatch('pointerup', { pointerId: 3, clientX: 220, clientY: 42 });
  assert.equal(els.promoCarouselTrack.style.transform, 'translateX(-100%)');

  els.promoCarouselViewport.dispatch('pointerdown', { pointerType: 'mouse', button: 0, pointerId: 4, clientX: 240, clientY: 40 });
  els.promoCarouselViewport.dispatch('pointermove', { pointerId: 4, clientX: 80, clientY: 42 });
  els.promoCarouselViewport.dispatch('pointerup', { pointerId: 4, clientX: 80, clientY: 42 });
  assert.equal(els.promoCarouselTrack.style.transform, 'translateX(0%)');

  // Arrow controls wrap smoothly both ways
  ctx.movePromoCarousel(1, { preventDefault() {}, stopPropagation() {} });
  assert.equal(els.promoCarouselTrack.style.transform, 'translateX(-100%)');
  ctx.movePromoCarousel(-1, { preventDefault() {}, stopPropagation() {} });
  assert.equal(els.promoCarouselTrack.style.transform, 'translateX(0%)');

  // 7) Clicking New Year banner opens existing Deposit Modal with $15 default
  ctx.openDepositFromNewYearBanner({ preventDefault() {}, stopPropagation() {} });
  assert.deepEqual(depositCalls, [{ amt: 15, tag: '2027 Bonus' }]);

  // 6) Expiry auto-hides New Year banner and falls back strictly to Original 33.33% banner at 0%
  fakeNow = endsAt + 1000;
  ctx.tickNy2027Countdowns();
  assert.equal(els.promoBannerCarousel.classList.contains('is-single'), true);
  assert.equal(els.ny2027CarouselSlide.style.display, 'none');
  assert.equal(els.legacyPromoCarouselSlide.getAttribute('aria-hidden'), 'false');
  assert.equal(els.promoCarouselTrack.style.transform, 'translateX(0%)');
  assert.equal(els.ny2027DepositNotice.style.display, 'none');
  assert.equal(els.ny2027ExtendedStrip.style.display, 'none');

  // 6) Redundant Home/Farm bonus event card stays hidden (no-op); bonus & total mining power live in Main Balance and Deposit History
  ctx.applyNewYearCampaignPayload({
    enabled: true,
    active: false,
    eligibleForBanner: false,
    alreadyRewarded: true,
    serverTime: fakeNow,
    endsAt,
    bonusConfiguredRate: 33.33,
    bonuses: [{
      id: 'NY2027-BONUS-1',
      amount: 15,
      sourceDepositAmount: 15,
      sourceDepositId: 'DEP-15',
      nonWithdrawable: true,
      unlocked: true,
      unlockAt: fakeNow,
      status: 'Active Mining Power',
      dailyRate: 33.33,
      pendingAccrued: 0,
      totalEarned: 0,
      totalClaimed: 0,
      reversed: false
    }]
  }, []);
  assert.equal(els.ny2027HomeBonusCard.style.display, 'none');
  assert.equal(els.ny2027HomeBonusCard.innerHTML, '');
  assert.equal(els.ny2027CarouselSlide.style.display, 'none');
});

test('frontend preserves Slide 1, Light Mode default, backend-gated Slide 2, required copy, removes redundant Home bonus card, keeps Main Balance bonus display, and NO pink colors in NY2027 CSS', () => {
  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(html, /id="depositPromoBanner"/);
  assert.match(html, /33\.33/);
  assert.match(html, /id="promoBannerCarousel" class="promo-carousel is-single"/);
  assert.match(html, /id="ny2027CarouselSlide" class="promo-carousel-slide" style="display:none;"/);
  assert.doesNotMatch(html, /id="ny2027HomeBonusCard"/);
  assert.match(html, /id="mainBalanceBonusRow"/);
  assert.match(html, /id="mainBalanceTotalMiningRow"/);
  assert.match(html, /id="depositHistBonusSummary"/);
  assert.match(html, /id="depositHistBonusSection"/);
  assert.match(html, /family=Cinzel:wght@700;800/);
  assert.match(html, /family=Outfit:wght@700;800;900/);
  assert.match(html, /family=Montserrat:/);
  assert.match(html, /family=Barlow\+Condensed:/);
  assert.match(html, /ny2027-brand-wm/);
  assert.match(html, /ny2027-side-wm/);
  assert.match(html, /ny2027-hero-pct">100%</);
  assert.match(html, /ny2027-gold-plaque/);
  assert.match(html, /ny2027-plaque-line1">ONE-TIME</);
  assert.match(html, /ny2027-plaque-line2">DEPOSIT BONUS</);
  assert.match(html, /2027.*NEW YEAR.*SPECIAL/);
  assert.match(html, /100% ONE-TIME DEPOSIT BONUS/);
  assert.match(html, /BONUS MINING POWER/);
  assert.match(html, /Bonus adds mining power only\. It is not withdrawable or transferable\./);
  assert.match(html, /33\.33% daily rate/);
  assert.match(html, /\$15<\/b> DEPOSIT[\s\S]*?\$15 BONUS/);
  assert.match(html, /\$25<\/b> DEPOSIT[\s\S]*?\$25 BONUS/);
  assert.match(html, /\$50<\/b> DEPOSIT[\s\S]*?\$50 BONUS/);
  assert.match(html, /\$100<\/b> DEPOSIT[\s\S]*?\$100 BONUS/);
  assert.match(html, /NEW &amp; EXISTING USERS/);
  assert.match(html, /For eligible new and existing users &bull; One bonus per user/);
  assert.match(html, /EXTENDED \+48H &bull; 4 JAN 2027/);
  assert.match(html, /NEW YEAR EVENT EXTENDED BY 48 HOURS!/);
  assert.match(html, /NEW DEADLINE: 4 JANUARY 2027/);
  assert.match(html, /ACTIVE \(120h Extended Window\)/);
  assert.match(html, /Enabled \(Strict 120h\)/);
  assert.match(html, /Ends At \(Fixed \+120h\)/);
  assert.doesNotMatch(html, /LIMITED 72-HOUR CAMPAIGN/);
  assert.match(html, /\.\/assets\/new-year-2027-banner\.jpg/);
  assert.match(html, /data-theme="day"/);
  assert.match(html, /const PROMO_CAROUSEL_AUTO_MS = 5000;/);
  assert.match(html, /function isPromoCarouselAutoAllowed\(\)/);
  assert.match(html, /id="zvWinterCanvas" class="zv-winter-canvas"/);
  assert.match(html, /function initZenivoraWinterAtmosphere\(\)/);

  // Verify no pink colors in NY2027 CSS section
  const cssStart = html.indexOf('/* === 2027 NEW YEAR 100% ONE-TIME BONUS CAROUSEL === */');
  const cssEnd = html.indexOf('.free-card {');
  assert.ok(cssStart > 0 && cssEnd > cssStart);
  const nyCss = html.slice(cssStart, cssEnd);
  assert.doesNotMatch(nyCss, /pink|magenta|#f472b6|#ec4899|#db2777|#ff69b4/i);
});

test('worker.js and _worker.js are byte-for-byte identical and contain 33.33% campaign fallback & bonusMiningPower', () => {
  const w = fs.readFileSync('worker.js');
  const w2 = fs.readFileSync('_worker.js');
  assert.equal(Buffer.compare(w, w2), 0);
  const wText = w.toString('utf8');
  assert.match(wText, /NY_CAMPAIGN_FALLBACK_DAILY_RATE = 33\.33/);
  assert.match(wText, /bonusMiningPower:/);
  assert.match(wText, /nonWithdrawable: true/);
});

// === END-TO-END FINANCIAL AUDIT: ALL 15 MANDATORY BACKEND VERIFICATION SCENARIOS ===
const AUDIT_BOT_TOKEN = '123456:TEST_NY2027_AUDIT_BOT_TOKEN_XYZ';
const AUDIT_ADMIN_SECRET = 'test_ny2027_audit_admin_secret_012345';
const AUDIT_WALLET = '0x3333333333333333333333333333333333333333';
const LOCK_120H_MS = 120 * 60 * 60 * 1000;

function makeAuditKV(initial = {}) {
  const store = new Map(
    Object.entries(initial).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])
  );
  return {
    store,
    async get(key) { return store.has(key) ? store.get(key) : null; },
    async put(key, val) { store.set(key, String(val)); },
    async delete(key) { store.delete(key); },
    async list({ prefix = '', limit = 1000, cursor } = {}) {
      const keys = [...store.keys()].filter(k => !prefix || k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) || 0 : 0;
      const page = keys.slice(start, start + limit);
      const next = start + limit < keys.length ? String(start + limit) : undefined;
      return { keys: page.map(name => ({ name })), list_complete: !next, cursor: next };
    }
  };
}

function makeAuditEnv(kv) {
  const env = {
    ZENIVORA_KV: kv,
    TELEGRAM_BOT_TOKEN: AUDIT_BOT_TOKEN,
    ADMIN_SECRET: AUDIT_ADMIN_SECRET,
    APP_URL: 'https://zenithearn.github.io/zenith-dashboard/'
  };
  env.REFERRAL_GIFT_DO = createDurableObjectNamespace(ReferralGiftCoordinator, { env });
  return env;
}

const AUDIT_DEPOSIT_ADDR = '0x3cCe1f7643f8FbB427c2439e712FA95550178Cf1';
const AUDIT_USDT_CONTRACT = '0x55d398326f99059ff775485246999027b3197955';
const AUDIT_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

async function withMockedBscReceipt(amountUsdt, txid, fn) {
  const origFetch = globalThis.fetch;
  const weiHex = '0x' + (BigInt(Math.round(amountUsdt * 1e6)) * 10n ** 12n).toString(16).padStart(64, '0');
  const toTopic = '0x' + AUDIT_DEPOSIT_ADDR.toLowerCase().replace(/^0x/, '').padStart(64, '0');
  const fromTopic = '0x' + '9'.repeat(40).padStart(64, '0');
  globalThis.fetch = async (url, opts) => {
    const body = opts && opts.body ? JSON.parse(opts.body) : {};
    const method = body.method;
    let result = null;
    if (method === 'eth_chainId') result = '0x38';
    else if (method === 'eth_call') result = '0x' + (18).toString(16).padStart(64, '0');
    else if (method === 'eth_blockNumber') result = '0x2000000';
    else if (method === 'eth_getTransactionByHash') {
      result = {
        hash: txid,
        from: '0x' + '9'.repeat(40),
        to: AUDIT_USDT_CONTRACT,
        blockNumber: '0x1ffff00'
      };
    } else if (method === 'eth_getTransactionReceipt') {
      result = {
        status: '0x1',
        blockNumber: '0x1ffff00',
        transactionHash: txid,
        logs: [{
          address: AUDIT_USDT_CONTRACT,
          topics: [AUDIT_TRANSFER_TOPIC, fromTopic, toTopic],
          data: weiHex
        }]
      };
    }
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id || 1, result }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' }
    });
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = origFetch;
  }
}

function signAuditTelegram(userId, authDate = Math.floor(Date.now() / 1000)) {
  const params = new URLSearchParams();
  params.set('auth_date', String(authDate));
  params.set('user', JSON.stringify({ id: Number(userId), username: `audit_${userId}` }));
  const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(AUDIT_BOT_TOKEN).digest();
  params.set('hash', crypto.createHmac('sha256', secret).update(check).digest('hex'));
  return params.toString();
}

function makeLiveAuditCfg(now) {
  return {
    maintenanceMode: false,
    minDeposit: 3,
    minWithdrawal: 0.1,
    withdrawalFee: 0,
    depositAddress: '0x3cCe1f7643f8FbB427c2439e712FA95550178Cf1',
    miningEnabled: true,
    freeMiningReward: 0.01,
    miningTiers: DEFAULT_MINING_TIERS.map(t => ({ ...t })),
    referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 },
    newYearCampaign: {
      enabled: true,
      campaignId: NY_CAMPAIGN_DEFAULT_ID,
      campaignName: 'ZENIVORA 2027 HAPPY NEW YEAR SPECIAL BONUS',
      activatedAt: now - 3600 * 1000,
      endsAt: now + 71 * 3600 * 1000,
      minDeposit: 15,
      bonusPercent: 100,
      bonusLockMs: LOCK_120H_MS
    }
  };
}

function makePendingDeposit(id, userId, amount, txHexChar, createdAt) {
  return {
    id,
    userId: String(userId),
    amount,
    verifiedAmount: amount,
    txid: '0x' + txHexChar.repeat(64),
    status: 'Pending Review',
    credited: false,
    unlocked: false,
    createdAt
  };
}

test('Audit Scenarios 1-3, 12-14: First-time $15 depositor via real Worker approve endpoint gets $15 bonus, $30 mining power at 33.33% ($9.999/day), 120h lock, zero double-count', async () => {
  const now = Date.now();
  const uid = '910001';
  const dep = makePendingDeposit('DEP-AUD-15', uid, 15, '1', now - 1000);
  const kv = makeAuditKV({
    'zenivora:config:app': makeLiveAuditCfg(now),
    'zenivora:users:index': [uid],
    [`zenivora:user:${uid}`]: { userId: uid, status: 'active', balance: 0, lockedBalance: 0, deposits: [dep], withdrawals: [], campaignBonuses: [], rewardHistory: [] },
    [`zenivora:deposit:${dep.id}`]: dep,
    'zenivora:deposits:index': [dep]
  });
  const env = makeAuditEnv(kv);

  const approveRes = await withMockedBscReceipt(15, dep.txid, () =>
    worker.fetch(new Request('https://test.local/api/admin/deposits/approve', {
      method: 'POST',
      headers: { 'X-Admin-Secret': AUDIT_ADMIN_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify({ depositId: dep.id })
    }), env, { waitUntil() {} })
  );
  assert.equal(approveRes.status, 200);
  const data = await approveRes.json();
  assert.equal(data.ok, true);

  const user = JSON.parse(kv.store.get(`zenivora:user:${uid}`));
  // 1. Exact $15 bonus issued once, strictly separate from cash & lockedBalance
  assert.equal(user.lockedBalance, 15);
  assert.equal(user.balance, 0);
  assert.equal(user.campaignBonuses.length, 1);
  const bonus = user.campaignBonuses[0];
  assert.equal(bonus.amount, 15);
  assert.equal(bonus.nonWithdrawable, true);
  assert.equal(bonus.dailyRate, 33.33);
  assert.equal(bonus.unlocked, true);
  assert.equal(bonus.lockDurationMs, 0);
  assert.equal(bonus.status, 'Active Mining Power');

  // 12. Original personal deposit STILL remains locked for exact 120 hours (untouched!)
  const savedDep = user.deposits.find(d => d.id === dep.id);
  assert.equal(savedDep.status, 'Locked (120h)');
  assert.equal(savedDep.unlocked, false);
  assert.equal(savedDep.unlockAt - savedDep.approvedAt, LOCK_120H_MS);

  // 2 & 3. Combined mining power is $30 ($15 deposit + $15 bonus) ACTIVE IMMEDIATELY at 33.33% daily = $9.9990/day (no double-count)
  const cfg = makeLiveAuditCfg(now);
  assert.equal(bonus.unlockAt, bonus.grantedAt);
  const oneDayLater = bonus.grantedAt + 24 * 3600 * 1000;
  const depSync = syncDepositMiningState(user, cfg, bonus.grantedAt, { accrueOnly: true, forceCommitAccrual: true });
  assert.equal(depSync.depositMining.dailyRate, 33.33);
  assert.equal(depSync.depositMining.dailyReward, 4.9995);

  syncCampaignBonusMiningState(user, cfg, bonus.grantedAt, { accrueOnly: true });
  assert.equal(user.campaignBonuses[0].unlocked, true);
  assert.equal(user.campaignBonuses[0].miningEligible, true);

  syncCampaignBonusMiningState(user, cfg, oneDayLater, { accrueOnly: true });
  assert.equal(user.campaignBonuses[0].pendingAccrued, 4.9995);
  assert.equal(fromMicroUsd(toMicroUsd(depSync.depositMining.dailyReward) + toMicroUsd(user.campaignBonuses[0].pendingAccrued)), 9.999);

  // Verify deposit tiers ($15, $25, $50, $100) all double accurately at 33.33%
  for (const amt of [15, 25, 50, 100]) {
    const res = evaluateBonusForCreditedDeposit(
      { userId: `tier_${amt}`, deposits: [], campaignBonuses: [] },
      { id: `D-${amt}`, txid: '0x' + 'a'.repeat(64), amount: amt, verifiedAmount: amt, status: 'Locked (120h)', credited: true, approvedAt: now },
      cfg.newYearCampaign,
      now,
      { userId: `tier_${amt}`, miningTiers: DEFAULT_MINING_TIERS }
    );
    assert.equal(res.eligible, true);
    assert.equal(res.bonus.amount, amt);
    assert.equal(res.bonus.dailyRate, 33.33);
    assert.equal(res.bonus.amount + amt, amt * 2);
  }
});

test('Audit Scenarios 4-7: Existing depositors DO qualify once, missing deposit array fails closed, <$15 and uncredited/rejected/refunded receive zero bonus', async () => {
  const now = Date.now();
  const cfg = makeLiveAuditCfg(now);

  // 4 & 5. Existing depositor with pre-campaign deposit making a brand-new $15 deposit during campaign MUST receive $15 bonus
  const oldUid = '910004';
  const oldDep = { id: 'DEP-OLD', txid: '0x' + '2'.repeat(64), amount: 3, verifiedAmount: 3, status: 'Completed', credited: true, approvedAt: cfg.newYearCampaign.activatedAt - 86400 * 1000 };
  const new15 = makePendingDeposit('DEP-NEW-15', oldUid, 15, '3', now - 1000);
  const kvOld = makeAuditKV({
    'zenivora:config:app': cfg,
    'zenivora:users:index': [oldUid],
    [`zenivora:user:${oldUid}`]: { userId: oldUid, status: 'active', balance: 3, lockedBalance: 0, deposits: [new15, oldDep], withdrawals: [], campaignBonuses: [], rewardHistory: [] },
    [`zenivora:deposit:${new15.id}`]: new15,
    'zenivora:deposits:index': [new15]
  });
  const resOld = await withMockedBscReceipt(15, new15.txid, () =>
    worker.fetch(new Request('https://test.local/api/admin/deposits/approve', {
      method: 'POST',
      headers: { 'X-Admin-Secret': AUDIT_ADMIN_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify({ depositId: new15.id })
    }), makeAuditEnv(kvOld), { waitUntil() {} })
  );
  assert.equal(resOld.status, 200);
  const bodyOld = await resOld.json();
  assert.ok(bodyOld.campaignBonusGranted, 'Approve response must include campaignBonusGranted immediately');
  assert.equal(bodyOld.campaignBonusGranted.amount, 15);
  assert.equal(bodyOld.newYearCampaign.bonusMiningPower, 15);
  const afterOld = JSON.parse(kvOld.store.get(`zenivora:user:${oldUid}`));
  assert.equal(afterOld.balance, 3, 'Existing cash balance must be untouched by bonus');
  assert.equal(afterOld.lockedBalance, 15, 'Original deposit lockedBalance must be exact $15');
  assert.equal(afterOld.campaignBonuses.length, 1);
  assert.equal(afterOld.campaignBonuses[0].amount, 15);
  assert.equal(afterOld.campaignBonuses[0].nonWithdrawable, true);
  assert.equal(afterOld.campaignBonuses[0].dailyRate, 33.33);

  // Fail closed when deposit history array is unavailable
  const missingHist = evaluateNewYearCampaignEligibility({ userId: '910004c' }, cfg.newYearCampaign, now);
  assert.equal(missingHist.eligible, false);
  assert.equal(missingHist.reason, 'DEPOSIT_HISTORY_UNAVAILABLE');

  // 6. First deposit below $15 receives no bonus
  const lowRes = evaluateBonusForCreditedDeposit(
    { userId: '910006', deposits: [], campaignBonuses: [] },
    { id: 'DEP-1499', txid: '0x' + '4'.repeat(64), amount: 14.99, verifiedAmount: 14.99, status: 'Locked (120h)', credited: true, approvedAt: now },
    cfg.newYearCampaign,
    now,
    { userId: '910006', miningTiers: DEFAULT_MINING_TIERS }
  );
  assert.equal(lowRes.eligible, false);
  assert.equal(lowRes.reason, 'BELOW_MIN_DEPOSIT');

  // 7. Pending, rejected, refunded, failed, uncredited deposits receive zero bonus
  for (const status of ['Pending Review', 'Rejected', 'Refunded', 'Reversed', 'Failed']) {
    const r = evaluateBonusForCreditedDeposit(
      { userId: '910007', deposits: [], campaignBonuses: [] },
      { id: `DEP-${status}`, txid: '0x' + '5'.repeat(64), amount: 50, verifiedAmount: 50, status, credited: status === 'Refunded' || status === 'Reversed', approvedAt: now },
      cfg.newYearCampaign,
      now,
      { userId: '910007', miningTiers: DEFAULT_MINING_TIERS }
    );
    assert.equal(r.eligible, false);
    assert.equal(r.reason, 'DEPOSIT_NOT_CREDITED');
  }
});

test('Audit Scenarios 8 & 9: Repeated approval callbacks and concurrent requests never duplicate bonus', async () => {
  const now = Date.now();
  const uid = '910008';
  const dep = makePendingDeposit('DEP-CONC-15', uid, 15, '6', now - 1000);
  const kv = makeAuditKV({
    'zenivora:config:app': makeLiveAuditCfg(now),
    'zenivora:users:index': [uid],
    [`zenivora:user:${uid}`]: { userId: uid, status: 'active', balance: 0, lockedBalance: 0, deposits: [dep], withdrawals: [], campaignBonuses: [], rewardHistory: [] },
    [`zenivora:deposit:${dep.id}`]: dep,
    'zenivora:deposits:index': [dep]
  });
  const env = makeAuditEnv(kv);

  // Fire 5 concurrent approve requests
  const results = await withMockedBscReceipt(15, dep.txid, () =>
    Promise.all(
      Array.from({ length: 5 }, () =>
        worker.fetch(new Request('https://test.local/api/admin/deposits/approve', {
          method: 'POST',
          headers: { 'X-Admin-Secret': AUDIT_ADMIN_SECRET, 'Content-Type': 'application/json' },
          body: JSON.stringify({ depositId: dep.id })
        }), env, { waitUntil() {} })
      )
    )
  );
  assert.equal(results.filter(r => r.status === 200).length, 1);

  // Repeated sequential callback also rejected cleanly
  const replay = await withMockedBscReceipt(15, dep.txid, () =>
    worker.fetch(new Request('https://test.local/api/admin/deposits/approve', {
      method: 'POST',
      headers: { 'X-Admin-Secret': AUDIT_ADMIN_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify({ depositId: dep.id })
    }), env, { waitUntil() {} })
  );
  assert.ok(replay.status === 409 || replay.status === 400);

  const user = JSON.parse(kv.store.get(`zenivora:user:${uid}`));
  assert.equal(user.lockedBalance, 15);
  assert.equal(user.campaignBonuses.length, 1);
  assert.equal(user.campaignBonuses[0].amount, 15);
});

test('Audit Scenarios 10, 11 & 13: Bonus principal cannot be withdrawn or transferred; original deposit withdrawal rules stay unchanged', async () => {
  const now = Date.now();
  const uid = '910010';
  const cfg = makeLiveAuditCfg(now);
  const unlockedDep = {
    id: 'DEP-UNL-15',
    txid: '0x' + '7'.repeat(64),
    amount: 15,
    verifiedAmount: 15,
    status: 'Completed',
    credited: true,
    unlocked: true,
    approvedAt: now - LOCK_120H_MS - 3600000,
    unlockedAt: now - 3600000
  };
  cfg.newYearCampaign.activatedAt = unlockedDep.approvedAt - 3600000;
  cfg.newYearCampaign.endsAt = cfg.newYearCampaign.activatedAt + 72 * 3600000;
  const bonus = {
    id: `NY2027-BONUS-${NY_CAMPAIGN_DEFAULT_ID}-${uid}`,
    campaignId: NY_CAMPAIGN_DEFAULT_ID,
    userId: uid,
    sourceDepositId: unlockedDep.id,
    sourceDepositAmount: 15,
    amount: 15,
    amountMicro: '15000000',
    nonWithdrawable: true,
    grantedAt: unlockedDep.approvedAt,
    lockDurationMs: LOCK_120H_MS,
    unlockAt: unlockedDep.unlockedAt,
    unlocked: true,
    status: 'Unlocked & Mining',
    miningEligible: true,
    dailyRate: 33.33
  };
  const userState = {
    userId: uid,
    status: 'active',
    balance: 15, // Only unlocked deposit principal; $15 bonus is NOT here
    lockedBalance: 0,
    deposits: [unlockedDep],
    withdrawals: [],
    campaignBonuses: [bonus],
    rewardHistory: []
  };
  const kv = makeAuditKV({
    'zenivora:config:app': cfg,
    'zenivora:users:index': [uid],
    [`zenivora:user:${uid}`]: userState
  });
  const env = makeAuditEnv(kv);

  // 10. Trying to withdraw $15.01 (dipping into bonus principal) MUST fail
  const overRes = await worker.fetch(new Request('https://test.local/api/withdrawals/request', {
    method: 'POST',
    headers: { 'X-Telegram-Init-Data': signAuditTelegram(uid), 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: uid, amount: 15.01, wallet: AUDIT_WALLET, requestId: 'REQ-OVER-1' })
  }), env, { waitUntil() {} });
  assert.ok(overRes.status >= 400);

  // Trying to withdraw $30 (deposit + bonus) MUST fail
  const fullRes = await worker.fetch(new Request('https://test.local/api/withdrawals/request', {
    method: 'POST',
    headers: { 'X-Telegram-Init-Data': signAuditTelegram(uid), 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: uid, amount: 30, wallet: AUDIT_WALLET, requestId: 'REQ-FULL-1' })
  }), env, { waitUntil() {} });
  assert.ok(fullRes.status >= 400);

  // 11. User-to-user transfer route does not exist anywhere in Worker or Express
  const transferRes = await worker.fetch(new Request('https://test.local/api/transfer', {
    method: 'POST',
    headers: { 'X-Telegram-Init-Data': signAuditTelegram(uid), 'Content-Type': 'application/json' },
    body: JSON.stringify({ toUserId: '999999', amount: 15 })
  }), env, { waitUntil() {} });
  assert.equal(transferRes.status, 404);
  const workerText = fs.readFileSync('worker.js', 'utf8');
  const serverText = fs.readFileSync('server.js', 'utf8');
  assert.doesNotMatch(workerText, /pathname\s*===\s*'\/api\/[^']*transfer/i);
  assert.doesNotMatch(serverText, /app\.post\([^)]*transfer/i);

  // 13. Original unlocked deposit ($15) remains withdrawable under normal rules while bonus stays intact & non-withdrawable
  const okRes = await worker.fetch(new Request('https://test.local/api/withdrawals/request', {
    method: 'POST',
    headers: { 'X-Telegram-Init-Data': signAuditTelegram(uid), 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: uid, amount: 15, wallet: AUDIT_WALLET, requestId: 'REQ-DEP-OK' })
  }), env, { waitUntil() {} });
  assert.ok(okRes.status === 200 || okRes.status === 201);
  const after = JSON.parse(kv.store.get(`zenivora:user:${uid}`));
  assert.equal(after.balance, 0);
  assert.equal(after.reservedBalance, 15);
  assert.equal(after.campaignBonuses[0].amount, 15);
  assert.equal(after.campaignBonuses[0].nonWithdrawable, true);
  assert.equal(calculateUserBalances(after).withdrawableBalance, 0);
});

test('Audit Scenario 15: Campaign expiry blocks new bonus issuance but preserves already-issued bonuses and mining', () => {
  const now = Date.now();
  const expiredCfg = normalizeNewYearCampaignConfig({
    enabled: true,
    campaignId: NY_CAMPAIGN_DEFAULT_ID,
    activatedAt: now - 128 * 3600 * 1000,
    endsAt: now - 8 * 3600 * 1000,
    minDeposit: 15,
    bonusPercent: 100,
    bonusLockMs: LOCK_120H_MS
  });

  // New deposit after expiry receives NO bonus
  const lateEval = evaluateBonusForCreditedDeposit(
    { userId: '910015-late', deposits: [], campaignBonuses: [] },
    { id: 'DEP-LATE', txid: '0x' + '8'.repeat(64), amount: 50, verifiedAmount: 50, status: 'Locked (120h)', credited: true, approvedAt: now },
    expiredCfg,
    now,
    { userId: '910015-late', miningTiers: DEFAULT_MINING_TIERS }
  );
  assert.equal(lateEval.eligible, false);
  assert.equal(lateEval.reason, 'CAMPAIGN_EXPIRED');

  // Already-issued bonus before expiry remains intact, unlocks after 120h, and mines at 33.33%
  const grantedAt = expiredCfg.activatedAt + 3600 * 1000;
  const existingState = {
    userId: '910015-early',
    deposits: [{ id: 'DEP-EARLY', txid: '0x' + '9'.repeat(64), amount: 15, verifiedAmount: 15, status: 'Locked (120h)', credited: true, approvedAt: grantedAt }],
    campaignBonuses: [{
      id: `NY2027-BONUS-${NY_CAMPAIGN_DEFAULT_ID}-910015-early`,
      campaignId: NY_CAMPAIGN_DEFAULT_ID,
      userId: '910015-early',
      sourceDepositId: 'DEP-EARLY',
      sourceDepositAmount: 15,
      amount: 15,
      amountMicro: '15000000',
      nonWithdrawable: true,
      grantedAt,
      lockDurationMs: LOCK_120H_MS,
      unlockAt: grantedAt + LOCK_120H_MS,
      unlocked: false,
      status: 'Locked (120h)',
      dailyRate: 33.33,
      pendingAccrued: 0,
      totalEarned: 0
    }],
    rewardHistory: []
  };
  const migrateAt = grantedAt + 1000;
  const migChanged1 = unlockMatureCampaignBonusesSync(existingState, migrateAt);
  assert.equal(migChanged1, true);
  assert.equal(existingState.campaignBonuses[0].unlocked, true);
  assert.equal(existingState.campaignBonuses[0].lockDurationMs, 0);
  assert.equal(existingState.campaignBonuses[0].status, 'Active Mining Power');
  assert.equal(existingState.campaignBonuses[0].nonWithdrawable, true);
  assert.equal(existingState.campaignBonuses[0].migratedImmediateV1, true);
  assert.equal(existingState.campaignBonuses[0].amount, 15, 'Migration must never double-credit bonus principal');
  // Second migration call is strictly idempotent
  const migChanged2 = unlockMatureCampaignBonusesSync(existingState, migrateAt + 5000);
  assert.equal(migChanged2, false);

  const mineAfter24h = migrateAt + 24 * 3600 * 1000;
  syncCampaignBonusMiningState(existingState, { miningEnabled: true, miningTiers: DEFAULT_MINING_TIERS, newYearCampaign: expiredCfg }, mineAfter24h, { accrueOnly: true });
  assert.equal(existingState.campaignBonuses[0].unlocked, true);
  assert.equal(existingState.campaignBonuses[0].dailyRate, 33.33);
  assert.equal(existingState.campaignBonuses[0].pendingAccrued, 4.9995);
});

test('All-Users One-Time Bonus E2E Audit: existing & new depositors ($15->$30, $25->$50, $50->$100, $100->$200), one bonus max, failed-first retry, concurrent claim safety, refresh persistence, and bonus withdrawal block', async () => {
  const now = Date.now();
  const cfg = makeLiveAuditCfg(now);
  const preCampaignTs = cfg.newYearCampaign.activatedAt - 30 * 24 * 3600 * 1000;

  // Existing depositors with prior deposits ($3, $15, $100, Rejected, Refunded, Reversed, Failed) ALL receive exact 100% bonus on first eligible deposit during campaign
  const priorCases = [
    { uid: '920001', oldAmt: 3, newAmt: 15, oldStatus: 'Completed', txChar: 'a' },
    { uid: '920002', oldAmt: 15, newAmt: 25, oldStatus: 'Completed', txChar: 'b' },
    { uid: '920003', oldAmt: 100, newAmt: 50, oldStatus: 'Completed', txChar: 'c' },
    { uid: '920004', oldAmt: 15, newAmt: 100, oldStatus: 'Rejected', txChar: 'd' },
    { uid: '920005', oldAmt: 15, newAmt: 15, oldStatus: 'Refunded', txChar: 'e' },
    { uid: '920006', oldAmt: 15, newAmt: 25, oldStatus: 'Reversed', txChar: 'f' },
    { uid: '920007', oldAmt: 15, newAmt: 50, oldStatus: 'Failed', txChar: '1' }
  ];

  for (const c of priorCases) {
    const oldDep = {
      id: `DEP-HIST-${c.uid}`,
      txid: '0x' + c.txChar.repeat(63) + '0',
      amount: c.oldAmt,
      verifiedAmount: c.oldAmt,
      status: c.oldStatus,
      credited: c.oldStatus === 'Completed',
      refunded: c.oldStatus === 'Refunded',
      reversed: c.oldStatus === 'Reversed',
      approvedAt: c.oldStatus === 'Rejected' || c.oldStatus === 'Failed' ? null : preCampaignTs,
      createdAt: preCampaignTs
    };
    const newDep = makePendingDeposit(`DEP-CAMP-${c.uid}`, c.uid, c.newAmt, c.txChar, now - 1000);
    const kv = makeAuditKV({
      'zenivora:config:app': cfg,
      'zenivora:users:index': [c.uid],
      [`zenivora:user:${c.uid}`]: {
        userId: c.uid,
        status: 'active',
        balance: 0,
        lockedBalance: 0,
        deposits: [newDep, oldDep],
        withdrawals: [],
        campaignBonuses: [],
        rewardHistory: []
      },
      [`zenivora:deposit:${newDep.id}`]: newDep,
      'zenivora:deposits:index': [newDep]
    });
    const env = makeAuditEnv(kv);
    const res = await withMockedBscReceipt(c.newAmt, newDep.txid, () =>
      worker.fetch(new Request('https://test.local/api/admin/deposits/approve', {
        method: 'POST',
        headers: { 'X-Admin-Secret': AUDIT_ADMIN_SECRET, 'Content-Type': 'application/json' },
        body: JSON.stringify({ depositId: newDep.id })
      }), env, { waitUntil() {} })
    );
    assert.equal(res.status, 200, `Deposit approve should succeed for ${c.uid}`);
    const body = await res.json();
    assert.ok(body.campaignBonusGranted, `Existing/historical user ${c.uid} MUST receive bonus on $${c.newAmt} deposit`);
    assert.equal(body.campaignBonusGranted.amount, c.newAmt);
    assert.equal(body.campaignBonusGranted.nonWithdrawable, true);
    assert.equal(body.campaignBonusGranted.dailyRate, 33.33);
    assert.equal(body.newYearCampaign.bonusMiningPower, c.newAmt);

    const saved = JSON.parse(kv.store.get(`zenivora:user:${c.uid}`));
    assert.equal(saved.lockedBalance, c.newAmt, `Original deposit lockedBalance must be exact $${c.newAmt} for ${c.uid}`);
    assert.equal(saved.balance, 0, 'Bonus principal MUST never enter withdrawable cash balance');
    assert.equal(saved.campaignBonuses.length, 1);
    assert.equal(saved.lockedBalance + saved.campaignBonuses[0].amount, c.newAmt * 2, 'Total mining power = 2x qualifying deposit');

    // Attempt a SECOND qualifying deposit ($50) by the SAME user during the campaign -> MUST NOT issue a second bonus
    const secondDep = makePendingDeposit(`DEP-SECOND-${c.uid}`, c.uid, 50, c.txChar === '9' ? '8' : '9', now - 500);
    secondDep.txid = '0x' + c.txChar.repeat(62) + 'fe';
    kv.store.set(`zenivora:deposit:${secondDep.id}`, JSON.stringify(secondDep));
    kv.store.set('zenivora:deposits:index', JSON.stringify([secondDep, ...JSON.parse(kv.store.get('zenivora:deposits:index'))]));
    const res2 = await withMockedBscReceipt(50, secondDep.txid, () =>
      worker.fetch(new Request('https://test.local/api/admin/deposits/approve', {
        method: 'POST',
        headers: { 'X-Admin-Secret': AUDIT_ADMIN_SECRET, 'Content-Type': 'application/json' },
        body: JSON.stringify({ depositId: secondDep.id })
      }), env, { waitUntil() {} })
    );
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.equal(body2.campaignBonusGranted, null, `User ${c.uid} MUST NOT receive a second bonus`);
    const saved2 = JSON.parse(kv.store.get(`zenivora:user:${c.uid}`));
    assert.equal(saved2.campaignBonuses.length, 1, 'Strictly one bonus per user per campaign');
    assert.equal(saved2.lockedBalance, c.newAmt + 50);

    // Bonus principal cannot be withdrawn even with valid signed Telegram auth
    const wdRes = await worker.fetch(new Request('https://test.local/api/withdrawals/request', {
      method: 'POST',
      headers: { 'X-Telegram-Init-Data': signAuditTelegram(c.uid), 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: c.uid, amount: 1, wallet: AUDIT_WALLET, requestId: `REQ-BONUS-${c.uid}` })
    }), env, { waitUntil() {} });
    assert.equal(wdRes.status, 400, `Withdrawing bonus principal must be rejected with 400 for ${c.uid}`);
    const wdBody = await wdRes.json();
    assert.equal(wdBody.error, 'INSUFFICIENT_BALANCE');
  }

  // Real-time mining claim, concurrent claim, and refresh persistence for new user ($15 + $15 = $30 at 33.33% = $9.999/day)
  const mUid = '920099';
  const mDep = makePendingDeposit('DEP-MINING-15', mUid, 15, '4', now - 1000);
  const mKv = makeAuditKV({
    'zenivora:config:app': cfg,
    'zenivora:users:index': [mUid],
    [`zenivora:user:${mUid}`]: { userId: mUid, status: 'active', balance: 0, lockedBalance: 0, deposits: [mDep], withdrawals: [], campaignBonuses: [], rewardHistory: [] },
    [`zenivora:deposit:${mDep.id}`]: mDep,
    'zenivora:deposits:index': [mDep]
  });
  const mEnv = makeAuditEnv(mKv);
  const mAppRes = await withMockedBscReceipt(15, mDep.txid, () =>
    worker.fetch(new Request('https://test.local/api/admin/deposits/approve', {
      method: 'POST',
      headers: { 'X-Admin-Secret': AUDIT_ADMIN_SECRET, 'Content-Type': 'application/json' },
      body: JSON.stringify({ depositId: mDep.id })
    }), mEnv, { waitUntil() {} })
  );
  assert.equal(mAppRes.status, 200);

  // Move timestamps back 144h (120h lock expired + 24h mining earned)
  const uAfter = JSON.parse(mKv.store.get(`zenivora:user:${mUid}`));
  const elapsed144h = 144 * 3600 * 1000;
  const elapsed24h = 24 * 3600 * 1000;
  const lockExpiredAt = now - elapsed24h;
  uAfter.deposits[0].approvedAt = now - elapsed144h;
  uAfter.deposits[0].unlockAt = lockExpiredAt;
  uAfter.deposits[0].unlocked = false;
  uAfter.depositMining = { ...(uAfter.depositMining || {}), lastAccruedAt: lockExpiredAt, startedAt: now - elapsed144h };
  uAfter.campaignBonuses[0].grantedAt = now - elapsed144h;
  uAfter.campaignBonuses[0].lockDurationMs = 0;
  uAfter.campaignBonuses[0].unlockAt = now - elapsed144h;
  uAfter.campaignBonuses[0].unlocked = true;
  uAfter.campaignBonuses[0].miningEligible = true;
  uAfter.campaignBonuses[0].status = 'Active Mining Power';
  uAfter.campaignBonuses[0].lastAccruedAt = lockExpiredAt;
  mKv.store.set(`zenivora:user:${mUid}`, JSON.stringify(uAfter));

  const mAuthHeaders = { 'X-Telegram-Init-Data': signAuditTelegram(mUid), 'Content-Type': 'application/json' };
  // Concurrent mining claims via real Worker DO endpoint
  const [c1, c2] = await Promise.all([
    worker.fetch(new Request('https://test.local/api/mining/claim', {
      method: 'POST',
      headers: mAuthHeaders,
      body: JSON.stringify({ userId: mUid })
    }), mEnv, { waitUntil() {} }),
    worker.fetch(new Request('https://test.local/api/mining/claim', {
      method: 'POST',
      headers: mAuthHeaders,
      body: JSON.stringify({ userId: mUid })
    }), mEnv, { waitUntil() {} })
  ]);
  const statuses = [c1.status, c2.status].sort();
  assert.deepEqual(statuses, [200, 429], 'Exactly one concurrent mining claim must succeed; the other must hit cooldown/idempotency');
  const winBody = await (c1.status === 200 ? c1 : c2).json();
  assert.ok(Math.abs(Number(winBody.depositClaimed) - 4.9995) < 0.01, `Expected ~$4.9995 deposit mining, got ${winBody.depositClaimed}`);
  assert.ok(Math.abs(Number(winBody.campaignBonusClaimed) - 4.9995) < 0.01, `Expected ~$4.9995 bonus mining, got ${winBody.campaignBonusClaimed}`);
  const combinedDepAndBonus = Number(winBody.depositClaimed) + Number(winBody.campaignBonusClaimed);
  assert.ok(Math.abs(combinedDepAndBonus - 9.999) < 0.02, `Combined 24h mining on $30 at 33.33% must be ~$9.999, got ${combinedDepAndBonus}`);

  // Refreshing /api/deposits preserves exact balance, bonus mining power, and claimed earnings
  const refreshRes = await worker.fetch(new Request(`https://test.local/api/deposits?userId=${mUid}`, {
    headers: { 'X-Telegram-Init-Data': signAuditTelegram(mUid) }
  }), mEnv, { waitUntil() {} });
  assert.equal(refreshRes.status, 200);
  const refreshBody = await refreshRes.json();
  assert.equal(refreshBody.lockedBalance, 0, 'Original 120h deposit lock completed and unlocked to withdrawable balance');
  assert.equal(refreshBody.newYearCampaign.bonusMiningPower, 15, 'Bonus mining power remains $15 and separate from cash balance');
  assert.equal(refreshBody.newYearCampaign.alreadyRewarded, true);
  assert.ok(Math.abs(refreshBody.balance - winBody.balanceAfter) < 0.001, 'Balance survives refresh accurately');
  assert.ok(Math.abs(refreshBody.newYearCampaign.bonusTotalClaimed - winBody.campaignBonusClaimed) < 0.001, 'Separate bonus earnings persist across refresh');
});

test('New Year 2027 banner mounts dedicated gift-box fireworks & gentle golden firefall canvas and shows instant bonus toast on backend confirmation', () => {
  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(html, /id="ny2027GiftFxCanvas" class="ny2027-fx-canvas"/);
  assert.match(html, /function initNy2027GiftBoxAtmosphere\(\)/);
  assert.match(html, /function maskBehindForegroundArtwork\(\)/);
  assert.match(html, /function renderFirefall\(/);
  assert.match(html, /2027 Bonus Credited:/);
  assert.match(html, /NEW &amp; EXISTING USERS/);
});

test('Main Balance UI displays Personal Balance prominently, subtle + Bonus label, and separate Total Mining Power (with privacy mask & zero-bonus hiding)', () => {
  const html = fs.readFileSync('index.html', 'utf8');
  assert.match(html, /<span>Personal Balance<\/span>/);
  assert.match(html, /id="mainBalanceBonusRow" class="balance-bonus-row"/);
  assert.match(html, /\+ Bonus:/);
  assert.match(html, /id="mainBalanceTotalMiningRow" class="balance-mining-power-row"/);
  assert.match(html, /<span class="balance-mining-power-label">Total Mining Power<\/span>/);
  assert.match(html, /<small>Personal Balance<\/small>/);
  assert.match(html, /id="depositHistBonusSummary"/);

  // Extract and execute live renderTotalBalanceUI + getActiveNewYearBonusPrincipalClient + toggleBalanceVisibility in VM
  const fnStart = html.indexOf('function getActiveNewYearBonusPrincipalClient()');
  const fnEnd = html.indexOf('function updateDisplayedLockedBalance(', fnStart);
  const visStart = html.indexOf('function toggleBalanceVisibility()');
  const visEnd = html.indexOf('// Persistent Free Mining Countdown Timer Logic', visStart);
  assert.ok(fnStart > 0 && fnEnd > fnStart && visStart > 0 && visEnd > visStart);

  function mkEl() {
    return { textContent: '', style: { display: '' }, getAttribute: () => '0.00' };
  }
  const els = {
    balance: mkEl(),
    usdBalance: mkEl(),
    mainBalanceBonusRow: mkEl(),
    mainBalanceBonusVal: mkEl(),
    mainBalanceTotalMiningRow: mkEl(),
    mainBalanceTotalMiningVal: mkEl(),
    depositHistBonusSummary: mkEl(),
    depositHistBonusAmt: mkEl(),
    depositHistTotalMiningPower: mkEl()
  };

  const ctx = {
    balanceVisible: true,
    currentBalanceVal: '0.00',
    currentLockedBalanceVal: '15.00',
    currentTotalBalanceVal: '15.00',
    currentUsdVal: '15.00',
    ny2027ClientState: { payload: { bonuses: [{ id: 'B1', amount: 15, reversed: false, refunded: false }] } },
    roundClientUsd: (v) => Math.round((Number(v) + 1e-12) * 100) / 100,
    formatClientUsdValue: (v) => (Number(v) || 0).toFixed(2),
    computeTotalBalanceNum: (a, b) => (Number(a) || 0) + (Number(b) || 0),
    document: {
      getElementById: (id) => els[id] || null,
      querySelectorAll: () => []
    }
  };
  vm.createContext(ctx);
  vm.runInContext(html.slice(fnStart, fnEnd) + '\n' + html.slice(visStart, visEnd), ctx);

  // With $15 personal + $15 active bonus
  ctx.renderTotalBalanceUI(15);
  assert.equal(els.balance.textContent, '15.00');
  assert.equal(els.mainBalanceBonusRow.style.display, 'flex');
  assert.equal(els.mainBalanceBonusVal.textContent, '$15.00');
  assert.equal(els.mainBalanceTotalMiningRow.style.display, 'flex');
  assert.equal(els.mainBalanceTotalMiningVal.textContent, '$30.00');
  assert.equal(els.depositHistBonusSummary.style.display, 'flex');
  assert.equal(els.depositHistBonusAmt.textContent, '$15.00');
  assert.equal(els.depositHistTotalMiningPower.textContent, '$30.00');

  // Privacy eye toggle hides Personal Balance, Bonus, and Total Mining Power together
  ctx.toggleBalanceVisibility();
  assert.equal(els.balance.textContent, '••••••');
  assert.equal(els.mainBalanceBonusVal.textContent, '••••••');
  assert.equal(els.mainBalanceTotalMiningVal.textContent, '••••••');
  ctx.toggleBalanceVisibility();
  assert.equal(els.balance.textContent, '15.00');
  assert.equal(els.mainBalanceBonusVal.textContent, '$15.00');
  assert.equal(els.mainBalanceTotalMiningVal.textContent, '$30.00');

  // Reversed bonus or no bonus hides Bonus & Total Mining Power rows cleanly
  ctx.ny2027ClientState.payload.bonuses = [{ id: 'B1', amount: 15, reversed: true }];
  ctx.renderTotalBalanceUI(15);
  assert.equal(els.mainBalanceBonusRow.style.display, 'none');
  assert.equal(els.mainBalanceTotalMiningRow.style.display, 'none');
  assert.equal(els.depositHistBonusSummary.style.display, 'none');
});

test('Combined Mining Power: $19.62 personal + $15.00 NY2027 bonus = $34.62, ~$11.54/day principal ($11.55 w/ free), exact claim settlement, deduplication, non-withdrawability, 120h lock, 5 tiers at 33.33%', async () => {
  // 1. Verify all five mining tiers retain 33.33% daily rate
  assert.equal(DEFAULT_MINING_TIERS.length, 5);
  for (const tier of DEFAULT_MINING_TIERS) {
    assert.equal(tier.dailyRate, 33.33, `Tier ${tier.id} must retain 33.33% daily rate`);
  }

  const t0 = BASE_TIME + 1000;
  const DAY = 24 * 60 * 60 * 1000;
  const LOCK_MS = 120 * 60 * 60 * 1000;
  const cfg = { miningEnabled: true, freeMiningReward: 0.01, miningTiers: DEFAULT_MINING_TIERS };

  const user = {
    userId: '777001',
    status: 'active',
    balance: 0,
    lockedBalance: 19.62,
    reservedBalance: 0,
    totalEarned: 0,
    miningEarnings: 0,
    lastFreeMiningClaimAt: t0,
    nextFreeMiningClaimAt: t0 + DAY,
    deposits: [{
      id: 'DEP-1962',
      txid: '0xdep1962',
      amount: 19.62,
      verifiedAmount: 19.62,
      credited: true,
      status: 'Locked (120h)',
      unlocked: false,
      approvedAt: t0,
      createdAt: t0,
      unlockAt: t0 + LOCK_MS
    }],
    campaignBonuses: [
      {
        id: 'NY2027-BONUS-777001',
        campaignId: NY_CAMPAIGN_DEFAULT_ID,
        sourceDepositId: 'DEP-1962',
        sourceDepositAmount: 19.62,
        sourceDepositMicro: '19620000',
        amount: 15.00,
        amountMicro: '15000000',
        nonWithdrawable: true,
        grantedAt: t0,
        lockDurationMs: 0,
        unlockAt: t0,
        unlocked: true,
        unlockedAt: t0,
        status: 'Active Mining Power',
        miningEligible: true,
        lastAccruedAt: t0,
        pendingAccruedMicro: '0',
        pendingAccrued: 0,
        totalEarnedMicro: '0',
        totalEarned: 0,
        totalClaimedMicro: '0',
        totalClaimed: 0,
        dailyRate: 33.33,
        reversed: false,
        refunded: false
      },
      // Intentional duplicate ID — must NEVER double-count bonus principal or reward
      {
        id: 'NY2027-BONUS-777001',
        campaignId: NY_CAMPAIGN_DEFAULT_ID,
        sourceDepositId: 'DEP-1962',
        sourceDepositAmount: 19.62,
        amount: 15.00,
        amountMicro: '15000000',
        nonWithdrawable: true,
        unlocked: true,
        unlockAt: t0,
        lastAccruedAt: t0,
        status: 'Active Mining Power',
        miningEligible: true,
        dailyRate: 33.33,
        reversed: false,
        refunded: false
      }
    ],
    rewardHistory: []
  };

  syncDepositMiningState(user, cfg, t0, { accrueOnly: true, initialAccrualAnchor: t0 });
  const snap = calculateDepositMiningSnapshot(user, cfg, t0);

  // 2. Principal accounting: $19.62 personal + $15.00 bonus = $34.62 (bonus included EXACTLY ONCE)
  assert.equal(snap.depositMining.activePrincipal, 19.62);
  assert.equal(snap.depositMining.bonusPrincipal, 15.00);
  assert.equal(snap.depositMining.combinedPrincipal, 34.62);
  assert.equal(snap.miningSummary.combinedMiningPrincipal, 34.62);

  // 3. Daily mining reward: $34.62 * 33.33% = $11.538846 (~$11.54/day); + $0.01 free = $11.548846 (~$11.55/day)
  assert.equal(snap.depositMining.dailyReward, 6.539346);
  assert.equal(snap.depositMining.bonusDailyReward, 4.9995);
  assert.equal(snap.depositMining.combinedDailyReward, 11.538846);
  assert.equal(snap.miningSummary.combinedPrincipalDailyReward, 11.538846);
  assert.equal(snap.miningSummary.freeDailyReward, 0.01);
  assert.equal(snap.miningSummary.combinedDailyReward, 11.548846);

  // 4. Hourly and monthly match the exact same combined calculation
  assert.equal(snap.miningSummary.combinedHourlyReward, Number((11.548846 / 24).toFixed(6)));
  assert.equal(snap.miningSummary.combinedMonthlyReward, Number((11.548846 * 30).toFixed(6)));

  // 5. Bonus principal remains non-withdrawable and non-transferable; 120h personal deposit lock stays intact
  const bal = calculateUserBalances(user);
  assert.equal(bal.withdrawableBalance, 0);
  assert.equal(bal.lockedBalance, 19.62);
  assert.equal(bal.totalBalance, 19.62);
  assert.equal(user.deposits[0].unlocked, false);
  assert.equal(user.deposits[0].unlockAt - user.deposits[0].approvedAt, LOCK_MS);
  const wdAttempt = validateWithdrawalRequestAmount(user, 15.00, 3);
  assert.equal(wdAttempt.ok, false);

  // 6. After exactly 24h, preview and actual claim match identically ($0.01 free + $6.539 personal + $4.999 bonus = $11.548)
  const t24 = t0 + DAY;
  const pre24 = calculateDepositMiningSnapshot(user, cfg, t24);
  assert.equal(pre24.miningSummary.freeClaimableReward, 0.01);
  assert.equal(pre24.miningSummary.depositClaimableReward, 6.539);
  assert.equal(pre24.miningSummary.bonusClaimableReward, 4.999);
  assert.equal(pre24.miningSummary.totalClaimableReward, 11.548);

  const claimRes = claimUnifiedDailyMining(user, cfg, t24);
  assert.equal(claimRes.ok, true);
  assert.equal(claimRes.freeClaimed, 0.01);
  assert.equal(claimRes.depositClaimed, 6.539);
  assert.equal(claimRes.campaignBonusClaimed, 4.999);
  assert.equal(claimRes.reward, 11.548);
  assert.equal(calculateUserBalances(user).withdrawableBalance, 11.548);
  assert.equal(calculateUserBalances(user).lockedBalance, 19.62);

  // 7. Duplicate/immediate repeat claim is blocked (idempotency)
  const dupClaim = claimUnifiedDailyMining(user, cfg, t24 + 5000);
  assert.equal(dupClaim.ok, false);
  assert.equal(dupClaim.error, 'COOLDOWN_ACTIVE');
  assert.equal(calculateUserBalances(user).withdrawableBalance, 11.548);

  // 8. Frontend renderDepositMiningSummaryUI & renderTotalBalanceUI reflect the exact authoritative combined calculation
  const html = fs.readFileSync('index.html', 'utf8');
  assert.doesNotMatch(html, /id="ny2027HomeBonusCard"/);
  const startFmt = html.indexOf('function formatMiningRateUsd(');
  const endApply = html.indexOf('function getActiveTelegramUserId()');
  const startBal = html.indexOf('function getActiveNewYearBonusPrincipalClient()');
  const endBal = html.indexOf('function updateDisplayedLockedBalance(');
  const makeEl = () => ({ textContent: '', innerHTML: '', style: {}, dataset: {} });
  const els = {
    balance: makeEl(),
    usdBalance: makeEl(),
    mainBalanceBonusRow: makeEl(),
    mainBalanceBonusVal: makeEl(),
    mainBalanceTotalMiningRow: makeEl(),
    mainBalanceTotalMiningVal: makeEl(),
    depositHistBonusSummary: makeEl(),
    depositHistBonusAmt: makeEl(),
    depositHistTotalMiningPower: makeEl(),
    hourlyProfit: makeEl(),
    dailyProfit: makeEl(),
    monthlyProfit: makeEl(),
    freeMiningRewardDisplay: makeEl(),
    freeMiningCardDesc: makeEl(),
    depositMiningRateBox: makeEl(),
    depositMiningRateTier: makeEl(),
    depositMiningRateVal: makeEl(),
    depositMiningSub: makeEl()
  };
  const uiCtx = {
    balanceVisible: true,
    currentBalanceVal: '0.00',
    currentLockedBalanceVal: '19.62',
    currentTotalBalanceVal: '19.62',
    currentUsdVal: '19.62',
    freeMiningStatusLoaded: true,
    liveAppConfig: { freeMiningReward: 0.01 },
    activeDepositMiningState: pre24.depositMining,
    activeMiningSummaryState: pre24.miningSummary,
    ny2027ClientState: { payload: { bonuses: [{ id: 'NY2027-BONUS-777001', amount: 15, reversed: false, refunded: false }] } },
    roundClientUsd: (v) => Math.round((Number(v) + 1e-12) * 100) / 100,
    formatClientUsdValue: (v) => (Number(v) || 0).toFixed(2),
    computeTotalBalanceNum: (a, b) => (Number(a) || 0) + (Number(b) || 0),
    escapeHtml: (s) => String(s),
    window: {},
    document: { getElementById: (id) => els[id] || null, querySelectorAll: () => [] }
  };
  vm.createContext(uiCtx);
  vm.runInContext(
    html.slice(startBal, endBal) + '\n' + html.slice(startFmt, endApply),
    uiCtx
  );
  uiCtx.renderTotalBalanceUI(19.62);
  uiCtx.renderDepositMiningSummaryUI();

  assert.equal(els.balance.textContent, '19.62');
  assert.equal(els.mainBalanceBonusRow.style.display, 'flex');
  assert.equal(els.mainBalanceBonusVal.textContent, '$15.00');
  assert.equal(els.mainBalanceTotalMiningRow.style.display, 'flex');
  assert.equal(els.mainBalanceTotalMiningVal.textContent, '$34.62');
  assert.equal(els.dailyProfit.textContent, '$11.549');
  assert.equal(els.hourlyProfit.textContent, '$0.48');
  assert.equal(els.monthlyProfit.textContent, '$346.465');
  assert.equal(els.depositMiningRateBox.style.display, 'block');
  assert.match(els.depositMiningRateTier.textContent, /BRONZE \+ BONUS · 33\.33%/);
  assert.match(els.depositMiningRateVal.innerHTML, /\$11\.539<span>\/day<\/span>/);
  assert.match(els.depositMiningSub.textContent, /\$34\.62 USDT \(\$19\.62 \+ \$15\.00 Bonus\)/);
  assert.match(els.freeMiningRewardDisplay.innerHTML, /\$11\.55/);

  // 9. Verify real Worker DO /user/mining-claim matches lib/mining.js identically
  const kvStore = new Map();
  const mockKV = {
    async get(k, type) {
      const v = kvStore.get(k);
      if (v === undefined) return null;
      return type === 'json' ? JSON.parse(v) : v;
    },
    async put(k, v) { kvStore.set(k, typeof v === 'string' ? v : JSON.stringify(v)); },
    async delete(k) { kvStore.delete(k); },
    async list({ prefix = '' } = {}) {
      const keys = [...kvStore.keys()].filter(k => k.startsWith(prefix)).map(name => ({ name }));
      return { keys, list_complete: true, cursor: '' };
    }
  };
  const env = { ZENIVORA_KV: mockKV, ADMIN_API_KEY: 'test-admin-key-1234' };
  const doNs = createDurableObjectNamespace(ReferralGiftCoordinator, { env });
  env.REFERRAL_GIFT_DO = doNs;
  const tW0 = Date.now() - DAY;
  const tW24 = tW0 + DAY;
  const workerUser = {
    userId: '777002',
    status: 'active',
    balance: 0,
    lockedBalance: 19.62,
    reservedBalance: 0,
    totalEarned: 0,
    miningEarnings: 0,
    lastFreeMiningClaimAt: tW0,
    nextFreeMiningClaimAt: tW24,
    deposits: [{
      id: 'DEP-W-1962',
      txid: '0xwdep1962',
      amount: 19.62,
      verifiedAmount: 19.62,
      credited: true,
      status: 'Locked (120h)',
      unlocked: false,
      approvedAt: tW0,
      createdAt: tW0,
      unlockAt: tW0 + LOCK_MS
    }],
    campaignBonuses: [{
      id: 'NY2027-BONUS-777002',
      campaignId: NY_CAMPAIGN_DEFAULT_ID,
      sourceDepositId: 'DEP-W-1962',
      sourceDepositAmount: 19.62,
      sourceDepositMicro: '19620000',
      amount: 15.00,
      amountMicro: '15000000',
      nonWithdrawable: true,
      grantedAt: tW0,
      lockDurationMs: 0,
      unlockAt: tW0,
      unlocked: true,
      unlockedAt: tW0,
      status: 'Active Mining Power',
      miningEligible: true,
      lastAccruedAt: tW0,
      pendingAccruedMicro: '0',
      pendingAccrued: 0,
      totalEarnedMicro: '0',
      totalEarned: 0,
      totalClaimedMicro: '0',
      totalClaimed: 0,
      dailyRate: 33.33,
      reversed: false,
      refunded: false
    }],
    depositMining: {
      active: true,
      tierId: 'bronze',
      tierName: 'Bronze',
      dailyRate: 33.33,
      activePrincipal: 19.62,
      activatedAt: tW0,
      lastAccruedAt: tW0,
      pendingAccrued: 0,
      pendingAccruedRem: 0,
      totalEarned: 0,
      activatedDepositIds: ['DEP-W-1962']
    },
    rewardHistory: []
  };
  await mockKV.put('zenivora:user:777002', workerUser);
  await mockKV.put('zenivora:config:app', {
    miningEnabled: true,
    freeMiningReward: 0.01,
    miningTiers: DEFAULT_MINING_TIERS,
    newYearCampaign: ACTIVE_CFG
  });

  const doStub = doNs.get(doNs.idFromName('user:777002'));
  const claimResp = await doStub.fetch(new Request('https://internal/user/mining-claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: '777002', now: tW24, idempotencyKey: 'idem-777002-1' })
  }));
  const claimBody = await claimResp.json();
  assert.equal(claimResp.status, 200);
  assert.equal(claimBody.claimed, true);
  assert.equal(claimBody.freeClaimed, 0.01);
  assert.equal(claimBody.depositClaimed, 6.539);
  assert.equal(claimBody.campaignBonusClaimed, 4.999);
  assert.equal(claimBody.reward, 11.548);
  assert.equal(claimBody.miningSummary.combinedMiningPrincipal, 34.62);
  assert.equal(claimBody.miningSummary.combinedDailyReward, 11.548846);
  assert.equal(claimBody.miningSummary.combinedPrincipalDailyReward, 11.538846);
  assert.equal(claimBody.withdrawableBalance, 11.548);
  assert.equal(claimBody.lockedBalance, 19.62);
});

test('48-hour extension: exact UTC deadline 2026-12-30T10:15:48Z -> 2027-01-04T10:15:48Z (120h), legacy KV/DO normalization without mutation, eligibility, expiry, and duplicate protection', async () => {
  const ACTIVATED_AT = Date.parse('2026-12-30T10:15:48Z');
  const ORIGINAL_ENDS_AT = Date.parse('2027-01-02T10:15:48Z');
  const NEW_ENDS_AT = Date.parse('2027-01-04T10:15:48Z');

  assert.equal(ORIGINAL_ENDS_AT - ACTIVATED_AT, 72 * 3600 * 1000);
  assert.equal(NEW_ENDS_AT - ORIGINAL_ENDS_AT, 48 * 3600 * 1000);
  assert.equal(NEW_ENDS_AT - ACTIVATED_AT, 120 * 3600 * 1000);
  assert.equal(NEW_ENDS_AT - ACTIVATED_AT, NY_CAMPAIGN_DURATION_MS);

  // Legacy KV record still storing old 72h endsAt & durationMs
  const storedLegacyCfg = {
    enabled: true,
    campaignId: 'ny_2027_deposit_bonus',
    campaignName: 'ZENIVORA 2027 HAPPY NEW YEAR SPECIAL BONUS',
    activatedAt: ACTIVATED_AT,
    endsAt: ORIGINAL_ENDS_AT,
    durationMs: 72 * 3600 * 1000,
    minDeposit: 15,
    bonusPercent: 100,
    bonusLockMs: 0,
    dailyRateSource: 'existing_tier_config',
    updatedAt: ACTIVATED_AT,
    updatedBy: 'admin'
  };
  const storedLegacyJson = JSON.stringify(storedLegacyCfg);

  const normalized = normalizeNewYearCampaignConfig(storedLegacyCfg);
  assert.equal(normalized.campaignId, 'ny_2027_deposit_bonus');
  assert.equal(normalized.activatedAt, ACTIVATED_AT, 'Original activation timestamp must NOT change');
  assert.equal(normalized.endsAt, NEW_ENDS_AT, 'New deadline must be exact 2027-01-04T10:15:48Z');
  assert.equal(normalized.durationMs, 120 * 3600 * 1000);
  assert.equal(JSON.stringify(storedLegacyCfg), storedLegacyJson, 'Normalization must NOT mutate stored KV object');

  // Active throughout the extra 48h window (at old deadline, mid-extension, and 1ms before new deadline)
  for (const ts of [ORIGINAL_ENDS_AT, ORIGINAL_ENDS_AT + 24 * 3600 * 1000, NEW_ENDS_AT - 1]) {
    assert.equal(isCampaignWindowActive(storedLegacyCfg, ts), true);
    assert.equal(isCampaignExpired(storedLegacyCfg, ts), false);
    const pub = buildPublicNewYearCampaignPayload(makeUserState(), storedLegacyCfg, ts, { miningTiers: CONFIGURED_3333_TIERS });
    assert.equal(pub.active, true);
    assert.equal(pub.expired, false);
    assert.equal(pub.extended, true);
    assert.equal(pub.extendedHours, 48);
    assert.equal(pub.durationHours, 120);
    assert.equal(pub.originalDurationMs, 72 * 3600 * 1000);
    assert.equal(pub.extensionMs, 48 * 3600 * 1000);
    assert.equal(pub.activatedAt, ACTIVATED_AT);
    assert.equal(pub.endsAt, NEW_ENDS_AT);
    assert.equal(pub.remainingMs, NEW_ENDS_AT - ts);
  }

  // Expired immediately at NEW_ENDS_AT and after
  for (const ts of [NEW_ENDS_AT, NEW_ENDS_AT + 1, NEW_ENDS_AT + 60000]) {
    assert.equal(isCampaignWindowActive(storedLegacyCfg, ts), false);
    assert.equal(isCampaignExpired(storedLegacyCfg, ts), true);
    const eligExp = evaluateNewYearCampaignEligibility(makeUserState(), storedLegacyCfg, ts);
    assert.equal(eligExp.eligible, false);
    assert.equal(eligExp.reason, 'CAMPAIGN_EXPIRED');
    const pubExp = buildPublicNewYearCampaignPayload(makeUserState(), storedLegacyCfg, ts, { miningTiers: CONFIGURED_3333_TIERS });
    assert.equal(pubExp.remainingMs, 0);
    assert.equal(pubExp.eligibleForBanner, false);
  }

  // New user depositing $15 during the additional 48h qualifies for $15 non-withdrawable mining power at 33.33%
  const extraWindowTs = ORIGINAL_ENDS_AT + 18 * 3600 * 1000;
  const newUserState = makeUserState({ userId: '880001', deposits: [] });
  const newDep = makeDeposit({ id: 'DEP-EXT-NEW', userId: '880001', amount: 15, verifiedAmount: 15, approvedAt: extraWindowTs, createdAt: extraWindowTs });
  const newEval = evaluateBonusForCreditedDeposit(newUserState, newDep, storedLegacyCfg, extraWindowTs, { userId: '880001', miningTiers: CONFIGURED_3333_TIERS });
  assert.equal(newEval.eligible, true);
  assert.equal(newEval.bonus.amount, 15);
  assert.equal(newEval.bonus.nonWithdrawable, true);
  assert.equal(newEval.bonus.dailyRate, 33.33);
  assert.equal(newEval.bonus.unlocked, true);

  // Existing user with prior pre-campaign deposit qualifies once during the extra 48h
  const oldDep = makeDeposit({ id: 'DEP-PRE', userId: '880002', amount: 10, verifiedAmount: 10, approvedAt: ACTIVATED_AT - 86400 * 1000, createdAt: ACTIVATED_AT - 86400 * 1000 });
  const existingState = makeUserState({ userId: '880002', deposits: [oldDep] });
  const extDep = makeDeposit({ id: 'DEP-EXT-OLD', userId: '880002', amount: 15, verifiedAmount: 15, txid: '0x' + 'c'.repeat(64), approvedAt: extraWindowTs, createdAt: extraWindowTs });
  const existingEval = evaluateBonusForCreditedDeposit(existingState, extDep, storedLegacyCfg, extraWindowTs, { userId: '880002', miningTiers: CONFIGURED_3333_TIERS });
  assert.equal(existingEval.eligible, true);
  assert.equal(existingEval.bonus.amount, 15);

  // User already rewarded during original 72h CANNOT receive a duplicate bonus during the extra 48h
  const origWinTs = ACTIVATED_AT + 12 * 3600 * 1000;
  const dupUser = makeUserState({ userId: '880003', deposits: [] });
  const origDep = makeDeposit({ id: 'DEP-ORIG-72', userId: '880003', amount: 15, verifiedAmount: 15, txid: '0x' + 'd'.repeat(64), approvedAt: origWinTs, createdAt: origWinTs });
  const firstGrant = evaluateBonusForCreditedDeposit(dupUser, origDep, storedLegacyCfg, origWinTs, { userId: '880003', miningTiers: CONFIGURED_3333_TIERS });
  assert.equal(firstGrant.eligible, true);
  dupUser.deposits.push(origDep);
  dupUser.campaignBonuses.push(firstGrant.bonus);
  const secondDepInExt = makeDeposit({ id: 'DEP-EXT-DUP', userId: '880003', amount: 50, verifiedAmount: 50, txid: '0x' + 'e'.repeat(64), approvedAt: extraWindowTs, createdAt: extraWindowTs });
  dupUser.deposits.push(secondDepInExt);
  const dupEval = evaluateBonusForCreditedDeposit(dupUser, secondDepInExt, storedLegacyCfg, extraWindowTs, { userId: '880003', miningTiers: CONFIGURED_3333_TIERS });
  assert.equal(dupEval.eligible, false);
  assert.equal(dupEval.alreadyRewarded, true);
  assert.equal(dupEval.reason, 'ALREADY_REWARDED');

  // Admin validation rejects wrong duration (72h) or wrong endsAt, accepts exact 120h
  const badDur = validateAdminCampaignUpdate(DEFAULT_NEW_YEAR_CAMPAIGN_CONFIG, { enabled: true, activatedAt: ACTIVATED_AT, durationMs: 72 * 3600 * 1000 }, ACTIVATED_AT - 1000);
  assert.equal(badDur.ok, false);
  assert.equal(badDur.error, 'INVALID_DURATION');
  const goodEnd = validateAdminCampaignUpdate(DEFAULT_NEW_YEAR_CAMPAIGN_CONFIG, { enabled: true, activatedAt: ACTIVATED_AT, endsAt: NEW_ENDS_AT }, ACTIVATED_AT - 1000);
  assert.equal(goodEnd.ok, true);
  assert.equal(goodEnd.config.endsAt, NEW_ENDS_AT);

  // Worker /api/config, /api/admin/campaign/new-year-2027, and /activate all agree on exact 120h expiry without mutating stored KV
  const kv = makeAuditKV({
    'zenivora:config:app': {
      maintenanceMode: false,
      minDeposit: 3,
      minWithdrawal: 0.1,
      withdrawalFee: 0,
      miningEnabled: true,
      freeMiningReward: 0.01,
      miningTiers: DEFAULT_MINING_TIERS.map(t => ({ ...t })),
      referralRates: { level1: 10, level2: 5, level3: 3, level4: 2, level5: 1 },
      newYearCampaign: storedLegacyCfg
    }
  });
  const env = makeAuditEnv(kv);
  const rawBefore = kv.store.get('zenivora:config:app');

  const cfgRes = await worker.fetch(new Request('https://test.local/api/app/config'), env, { waitUntil() {} });
  assert.equal(cfgRes.status, 200);
  const cfgData = await cfgRes.json();
  assert.equal(cfgData.newYearCampaign.campaignId, 'ny_2027_deposit_bonus');
  assert.equal(cfgData.newYearCampaign.activatedAt, ACTIVATED_AT);
  assert.equal(cfgData.newYearCampaign.endsAt, NEW_ENDS_AT);
  assert.equal(cfgData.newYearCampaign.durationMs, 120 * 3600 * 1000);
  assert.equal(cfgData.newYearCampaign.durationHours, 120);
  assert.equal(cfgData.newYearCampaign.extended, true);
  assert.equal(cfgData.newYearCampaign.extendedHours, 48);

  const adminRes = await worker.fetch(new Request('https://test.local/api/admin/campaign/new-year-2027', {
    headers: { 'X-Admin-Secret': AUDIT_ADMIN_SECRET }
  }), env, { waitUntil() {} });
  assert.equal(adminRes.status, 200);
  const adminData = await adminRes.json();
  assert.equal(adminData.config.activatedAt, ACTIVATED_AT);
  assert.equal(adminData.config.endsAt, NEW_ENDS_AT);
  assert.equal(adminData.config.durationMs, 120 * 3600 * 1000);
  assert.equal(adminData.status.durationHours, 120);
  assert.equal(adminData.status.extended, true);
  assert.equal(adminData.status.extendedHours, 48);

  // Calling /activate preserves existing activatedAt, returns alreadyActivated=true, created=false, and exact NEW_ENDS_AT
  const actRes = await worker.fetch(new Request('https://test.local/api/admin/campaign/new-year-2027/activate', {
    method: 'POST',
    headers: { 'X-Admin-Secret': AUDIT_ADMIN_SECRET, 'Content-Type': 'application/json' },
    body: JSON.stringify({ campaignId: 'ny_2027_deposit_bonus' })
  }), env, { waitUntil() {} });
  assert.equal(actRes.status, 200);
  const actData = await actRes.json();
  assert.equal(actData.created, false);
  assert.equal(actData.alreadyActivated, true);
  assert.equal(actData.config.activatedAt, ACTIVATED_AT);
  assert.equal(actData.config.endsAt, NEW_ENDS_AT);
  assert.equal(kv.store.get('zenivora:config:app'), rawBefore, 'Read/activate checks must NEVER rewrite stored KV app config');
});



