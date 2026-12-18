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

