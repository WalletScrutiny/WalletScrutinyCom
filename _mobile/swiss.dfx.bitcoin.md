---
title: DFX BTC Taro Wallet
date: 2026-12-30
authors:
- danny
website: https://dfx.swiss/
twitter: DFX_Swiss
social:
- https://www.linkedin.com/company/dfxswiss
features:
- ln
- ownLN
- multiSig
- foss
- hd
- segwit
- spark
redirect_from:
- /android/swiss.dfx.bitcoin/
- /iphone/swiss.dfx.bitcoin/
android:
  appId: swiss.dfx.bitcoin
  users: 1000
  appCountry: us
  released: 2023-09-25
  updated: 2026-09-04
  version: 2.0.27
  meta: ok
  verdict: custodial
  developerName: DFX AG
  repository: https://github.com/DFXswiss/btc-wallet
iphone:
  appId: swiss.dfx.bitcoin
  idd: '6466037617'
  appCountry: ch
  released: 2023-10-03
  updated: 2026-12-29
  version: 2.0.41
  reviews: 8
  meta: ok
  verdict: custodial
  developerName: DFX AG
  repository: https://github.com/DFXswiss/btc-wallet

---

<div class="alertBox"><div>🚨 <b>Warning:</b> Do not send Bitcoin to a lightning.space account or an @lightning.space address. The provider <a href="https://lightning.space/">shut down permanently</a> after a hack on 15 November 2026. It says it paid out all balances on 8 December 2026, to the Bitcoin address each user signed in with. We did not verify this. The Android version on Google Play (2.0.27) still offers this account.<br><br>Do not use deposit addresses you received from DFX before 18 November 2026 either: DFX <a href="https://dfx.swiss/security-incident">was hacked that day and replaced them</a>.</div></div>

## Update 2026-12-30 Verdict Change

The verdict changes from `sourceavailable` to `custodial` on both platforms. The reason is the Lightning balance. The on-chain and multisig wallets are not the concern: their keys are on the user's device.

**Android 2.0.27: an unmarked custodial account.** Right after a wallet is created, the app opens a screen to add Lightning ([`add.js`](https://github.com/DFXswiss/btc-wallet/blob/fcefc3b39fbd29a91be89edc2b91b91d4c7a56cb/screen/wallets/add.js#L125-L132)). The preselected provider is lightning.space ([`add-lightning.tsx`](https://github.com/DFXswiss/btc-wallet/blob/fcefc3b39fbd29a91be89edc2b91b91d4c7a56cb/screen/wallets/dfx/add-lightning.tsx#L140-L149)). This is an LNDHub account, so the provider holds the coins. Users can skip the step, but nothing on the screen says that the account is custodial. It only says that users accept "the terms and conditions of the corresponding provider" ([`en.json`](https://github.com/DFXswiss/btc-wallet/blob/fcefc3b39fbd29a91be89edc2b91b91d4c7a56cb/loc/en.json#L399)). The app calls itself a "self-custodial wallet" ([`en.json`](https://github.com/DFXswiss/btc-wallet/blob/fcefc3b39fbd29a91be89edc2b91b91d4c7a56cb/loc/en.json#L405)), and Google Play says "You own your private keys at all times." We found no custody notice for this account on the DFX web pages we read either.

**iPhone 2.0.41: a Spark balance without an advertised exit.** This version no longer offers lightning.space and marks old accounts as "discontinued" ([`en.json`](https://github.com/DFXswiss/btc-wallet/blob/f61e54e86d29794a93e903df869492b2c0926822/loc/en.json#L404-L405)). Its Lightning wallet now runs on Spark, through the Breez SDK ([`package.json`](https://github.com/DFXswiss/btc-wallet/blob/f61e54e86d29794a93e903df869492b2c0926822/package.json#L100)). On Spark, payments and withdrawals need the operators to sign alongside the user. We found no advertised way to move this balance to the Bitcoin blockchain without them, neither in the app's texts nor in its documentation. The app shows a recovery phrase for using the Lightning wallet "in a different app" ([`en.json`](https://github.com/DFXswiss/btc-wallet/blob/f61e54e86d29794a93e903df869492b2c0926822/loc/en.json#L386)), but it does not present this as such an exit. The app does not mark this balance as depending on the operators either. It labels the wallet "Lightning" ([`en.json`](https://github.com/DFXswiss/btc-wallet/blob/f61e54e86d29794a93e903df869492b2c0926822/loc/en.json#L385)) and still calls itself a "self-custodial wallet" ([`en.json`](https://github.com/DFXswiss/btc-wallet/blob/f61e54e86d29794a93e903df869492b2c0926822/loc/en.json#L429)). The wallet details say "Connected to" "Breez Spark" ([`details.js`](https://github.com/DFXswiss/btc-wallet/blob/f61e54e86d29794a93e903df869492b2c0926822/screen/wallets/details.js#L466-L471), [`spark-wallet.ts`](https://github.com/DFXswiss/btc-wallet/blob/f61e54e86d29794a93e903df869492b2c0926822/class/wallets/spark-wallet.ts#L320-L322)), but we found no text that explains what this means for custody. We read the published source code of this version, not the App Store file.

Our [rules](/methodology/#custodial) rate a product that claims to be non-custodial but contains an unmarked custodial account as custodial as a whole. They also count a Spark balance as custodial unless an exit without the operators is clearly advertised.

We would review the verdict again if a released version no longer offers a custodial account, or clearly marks it, and also advertises an exit for the Spark balance or clearly marks that it depends on the operators.

## Android

{% include featureEvidence.html feature="ln" source="[README](https://github.com/DFXswiss/btc-wallet#readme)" quote="Lightning Network supported" %}
{% include featureEvidence.html feature="ownLN" source="Review" quote="connect to an external Lightning service (e.g., DFX.swiss or lightning.space) and manage Lightning funds through provider-issued credentials" %}
{% include featureEvidence.html feature="multiSig" source="[Website](https://dfx.swiss/)" quote="Eine self-custody Bitcoin-Wallet mit Lightning und Multisig Feature – für Unternehmen und private Nutzer" %}

## App Description

DFX Bitcoin Wallet is an Android Bitcoin-only wallet that allows users to create an on-chain HD SegWit (BIP84) wallet, send and receive Bitcoin, and connect to a Lightning wallet via an LNDHub provider.

The app provides an exportable recovery phrase for the on-chain wallet and supports Lightning connectivity through selectable providers such as DFX.swiss, lightning.space, or a custom LNDHub endpoint.

It also integrates bank-to-wallet and wallet-to-bank functionality, enabling Bitcoin purchases and sales via linked fiat bank transfers.

## Analysis

Based on [in-app testing shown in the shared screenshots](https://x.com/BitcoinWalletz/status/2007370345687498753), the DFX Bitcoin Wallet generates an on-chain HD SegWit (BIP84) wallet with a user-visible and exportable recovery phrase, confirming local key generation for on-chain Bitcoin.

The app also includes Lightning support implemented via LNDHub, where users connect to an external Lightning service (e.g., DFX.swiss or lightning.space) and manage Lightning funds through provider-issued credentials rather than the on-chain seed.

DFX’s website and [FAQ](https://dfx.swiss/faq.html) describe a separation between the wallet software and fiat on/off-ramp services, where bank transfers and buy/sell operations are handled by DFX, while Bitcoin received into the wallet is controlled through the wallet application.

The published [GitHub repository](https://github.com/DFXswiss/btc-wallet) and tagged release correspond to the Google Play release of the same version, with source code and Android build artifacts made publicly available on the same date.

The verdict was `sourceavailable` until our 2026-12-30 update above.

{% include featureEvidence.html feature="foss" quote="LICENSE MIT" source="GitHub README" %}

{% include featureEvidence.html feature="segwit" comment="(no justification provided by LLM)" %}

{% include featureEvidence.html feature="hd" comment="(no justification provided by LLM)" %}

An issue has been opened at [https://github.com/DFXswiss/btc-wallet/issues/167](https://github.com/DFXswiss/btc-wallet/issues/167)

---

## iPhone

The on-chain part of the Android analysis applies to the iPhone app too. Its Lightning wallet differs since version 2.0.34: see the 2026-12-30 update above.

{% include featureEvidence.html feature="spark" source="[Product documentation](https://github.com/DFXswiss/btc-wallet/blob/f61e54e86d29794a93e903df869492b2c0926822/docs/product/features/lightning-wallets.md)" quote="Spark wallet (self-custodial Lightning)" %}

{% include featureEvidence.html feature="ln" quote="Lightning Network supported" source="GitHub README" %}

{% include featureEvidence.html feature="segwit" quote="SegWit-first. Replace-By-Fee support" source="GitHub README" %}

{% include featureEvidence.html feature="foss" quote="LICENSE MIT" source="GitHub README" %}

An issue has been opened at [https://github.com/DFXswiss/btc-wallet/issues/167](https://github.com/DFXswiss/btc-wallet/issues/167)
