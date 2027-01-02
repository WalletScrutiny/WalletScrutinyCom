import './setup.mjs';
import { describe, test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { shouldProcessAppId, shouldForceRebuild, DEBUG_APP_IDS, isTrustedVerifierEvent, PINNED_VERIFIER_EVENT_IDS, SCOPED_VERIFIER_APP_IDS } from '../config/config.mjs';

// Restore DEBUG_APP_IDS to its baseline after every test so the mutations
// don't leak into other suites.
afterEach(() => {
  DEBUG_APP_IDS.include = [];
  DEBUG_APP_IDS.exclude = [];
  DEBUG_APP_IDS.forceRebuild = [];
});

describe('shouldProcessAppId', () => {
  test('returns true for any appId when include and exclude are empty', () => {
    assert.equal(shouldProcessAppId('com.example.one'), true);
    assert.equal(shouldProcessAppId('com.example.two'), true);
  });

  test('returns false for appIds present in the exclude list', () => {
    DEBUG_APP_IDS.exclude = ['com.blocked'];
    assert.equal(shouldProcessAppId('com.blocked'), false);
    assert.equal(shouldProcessAppId('com.allowed'), true);
  });

  test('when include is non-empty, only those appIds pass', () => {
    DEBUG_APP_IDS.include = ['com.only.this'];
    assert.equal(shouldProcessAppId('com.only.this'), true);
    assert.equal(shouldProcessAppId('com.something.else'), false);
  });

  test('exclude wins over include when an appId is in both', () => {
    DEBUG_APP_IDS.include = ['com.shared'];
    DEBUG_APP_IDS.exclude = ['com.shared'];
    assert.equal(shouldProcessAppId('com.shared'), false);
  });
});

describe('shouldForceRebuild', () => {
  test('returns false when the list is empty', () => {
    assert.equal(shouldForceRebuild('com.example', '1.0.0'), false);
  });

  test('returns true only for an exact appId and version match', () => {
    DEBUG_APP_IDS.forceRebuild = [
      { appId: 'com.example', version: '1.2.3' },
      { appId: 'com.other', version: '2.0.0' },
    ];
    assert.equal(shouldForceRebuild('com.example', '1.2.3'), true);
    assert.equal(shouldForceRebuild('com.example', '1.2.4'), false);
    assert.equal(shouldForceRebuild('com.other', '2.0.0'), true);
    assert.equal(shouldForceRebuild('com.other', '1.0.0'), false);
  });
});

describe('isTrustedVerifierEvent', () => {
  const keraliss = '6274e238b289e1b2e98e4e6ce600dcc0cb2e2c03db9b850260ff8bdd6bbf2a45';

  test('keeps any event from a verifier without a pin list', () => {
    assert.equal(isTrustedVerifierEvent({ pubkey: 'a'.repeat(64), id: 'b'.repeat(64) }), true);
  });

  test('keeps a pinned verifier only on the listed events', () => {
    const pinned = { [keraliss]: new Set(['x'.repeat(64)]) };
    assert.equal(isTrustedVerifierEvent({ pubkey: keraliss, id: 'x'.repeat(64) }, pinned), true);
    assert.equal(isTrustedVerifierEvent({ pubkey: keraliss, id: 'y'.repeat(64), created_at: 1 }, pinned), false);
  });

  test('pins keraliss to his existing verifications', () => {
    assert.equal(PINNED_VERIFIER_EVENT_IDS[keraliss].size, 436);
    assert.equal(isTrustedVerifierEvent({ pubkey: keraliss, id: '23750b9d716a20392e4d1da12f9c47df7d5a217ac2d615f0de2926288901e3ca' }), true);
    assert.equal(isTrustedVerifierEvent({ pubkey: keraliss, id: '0'.repeat(64) }), false);
  });
});

describe('isTrustedVerifierEvent with an app scope', () => {
  const bitforbit = '54790a499115f63e32536aadab43f62c0cf3922cd1653b3a74846fe2f6573f5d';
  const event = appId => ({ pubkey: bitforbit, id: 'c'.repeat(64), tags: [['i', appId]] });

  test('keeps a scoped verifier only for the listed apps', () => {
    const scoped = { [bitforbit]: ['co.edgesecure.app'] };
    assert.equal(isTrustedVerifierEvent(event('co.edgesecure.app'), {}, scoped), true);
    assert.equal(isTrustedVerifierEvent(event('to.bitkit'), {}, scoped), false);
  });

  test('scopes BitForBit to Carol’s approved apps', () => {
    assert.deepEqual(SCOPED_VERIFIER_APP_IDS[bitforbit], ['com.coinspace.app', 'world.bitkey.app', 'io.horizontalsystems.bankwallet', 'keystone3.pro', 'io.bluewallet.bluewallet', 'to.bitkit',
      'ch.swissbitcoinpay.checkout', 'com.tangem.wallet', 'co.edgesecure.app', 'com.mycelium.wallet', 'com.bitpay.wallet', 'de.schildbach.wallet',
      'bitcoinknots', 'specter', 'trezorSafe7', 'io.metamask', 'com.getalby.mobile', 'frostsnap', 'bitBox2', 'nunchuk', 'freewallet', 'electrum',
      'com.dok.wallet', 'com.shapeshift.droid_shapeshift',
      'cash.p.terminal', 'keycard-shell', 'com.blitzwallet', 'com.avaxwallet', 'app.zeusln.zeus', 'onekey.pro', 'onekey.classic.1s', 'com.bullbitcoin.mobile',
      'veruswallet', 'albygoldfish', 'io.runonflux.sspkey', 'com.greenaddress.greenbits_android_wallet', 'com.cakewallet.cupcake', 'trezorSafe5',
      'io.nunchuk.android', 'specterdiy', 'specter.shield', 'wannabit.io.cosmostaion', 'ashigarudesktop', 'com.cypherstack.stackwallet', 'icebox', 'onl.coconut.wallet', 'gocoin', 'btcpayserver', 'passportb2', 'arcbtc.lnbits.hww']);
    assert.equal(isTrustedVerifierEvent(event('com.coinspace.app')), true);
    assert.equal(isTrustedVerifierEvent(event('world.bitkey.app')), true);
    assert.equal(isTrustedVerifierEvent(event('keystone3.pro')), true);
    assert.equal(isTrustedVerifierEvent(event('io.bluewallet.bluewallet')), true);
    assert.equal(isTrustedVerifierEvent(event('to.bitkit')), true);
    assert.equal(isTrustedVerifierEvent(event('ch.swissbitcoinpay.checkout')), true);
    assert.equal(isTrustedVerifierEvent(event('co.edgesecure.app')), true);
    assert.equal(isTrustedVerifierEvent(event('de.schildbach.wallet')), true);
    assert.equal(isTrustedVerifierEvent(event('com.getalby.mobile')), true);
    assert.equal(isTrustedVerifierEvent(event('frostsnap')), true);
    assert.equal(isTrustedVerifierEvent(event('bitBox2')), true);
    assert.equal(isTrustedVerifierEvent(event('nunchuk')), true);
    assert.equal(isTrustedVerifierEvent(event('freewallet')), true);
    assert.equal(isTrustedVerifierEvent(event('electrum')), true);
    assert.equal(isTrustedVerifierEvent(event('com.dok.wallet')), true);
    assert.equal(isTrustedVerifierEvent(event('com.shapeshift.droid_shapeshift')), true);
    assert.equal(isTrustedVerifierEvent(event('cash.p.terminal')), true);
    assert.equal(isTrustedVerifierEvent(event('keycard-shell')), true);
    assert.equal(isTrustedVerifierEvent(event('com.blitzwallet')), true);
    assert.equal(isTrustedVerifierEvent(event('com.avaxwallet')), true);
    assert.equal(isTrustedVerifierEvent(event('app.zeusln.zeus')), true);
    assert.equal(isTrustedVerifierEvent(event('onekey.pro')), true);
    assert.equal(isTrustedVerifierEvent(event('onekey.classic.1s')), true);
    assert.equal(isTrustedVerifierEvent(event('com.bullbitcoin.mobile')), true);
    assert.equal(isTrustedVerifierEvent(event('veruswallet')), true);
    assert.equal(isTrustedVerifierEvent(event('albygoldfish')), true);
    assert.equal(isTrustedVerifierEvent(event('io.runonflux.sspkey')), true);
    assert.equal(isTrustedVerifierEvent(event('com.greenaddress.greenbits_android_wallet')), true);
    assert.equal(isTrustedVerifierEvent(event('com.cakewallet.cupcake')), true);
    assert.equal(isTrustedVerifierEvent(event('trezorSafe5')), true);
    assert.equal(isTrustedVerifierEvent(event('io.nunchuk.android')), true);
    assert.equal(isTrustedVerifierEvent(event('specterdiy')), true);
    assert.equal(isTrustedVerifierEvent(event('specter.shield')), true);
    assert.equal(isTrustedVerifierEvent(event('wannabit.io.cosmostaion')), true);
    assert.equal(isTrustedVerifierEvent(event('ashigarudesktop')), true);
    assert.equal(isTrustedVerifierEvent(event('com.cypherstack.stackwallet')), true);
    assert.equal(isTrustedVerifierEvent(event('icebox')), true);
    assert.equal(isTrustedVerifierEvent(event('onl.coconut.wallet')), true);
    assert.equal(isTrustedVerifierEvent(event('gocoin')), true);
    assert.equal(isTrustedVerifierEvent(event('btcpayserver')), true);
    assert.equal(isTrustedVerifierEvent(event('passportb2')), true);
    assert.equal(isTrustedVerifierEvent(event('arcbtc.lnbits.hww')), true);
    assert.equal(isTrustedVerifierEvent(event('org.electrum.electrum')), false);
    assert.equal(isTrustedVerifierEvent(event('com.wallet.crypto.trustapp')), false);
  });
});
