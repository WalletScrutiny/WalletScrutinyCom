---
title: 'Cupcake: Security, Made Easy'
date: 2026-12-21
website: https://cakewallet.com
appCountry: us
redirect_from:
- /android/com.cakewallet.cupcake/
- /iphone/com.cakewallet.cupcake/
android:
  appId: com.cakewallet.cupcake
  users: 5000
  appCountry: us
  released: 2024-11-04
  updated: 2025-11-25
  version: 1.1.0
  reviews: 4
  meta: ok
  verdict: sourceavailable
  developerName: Cake Labs
  repository: https://github.com/cake-tech/cupcake
iphone:
  appId: com.cakewallet.cupcake
  idd: '6737430272'
  appCountry: us
  released: 2024-11-16
  updated: 2025-12-03
  version: 1.1.1
  reviews: 11
  meta: ok
  verdict: sourceavailable
  developerName: Cake Technologies, LLC
  repository: https://github.com/cake-tech/cupcake

---


## App Description

Cupcake turns a spare phone into an offline signing device for Bitcoin and Monero. It is made by Cake Labs, the team behind Cake Wallet. You keep the phone offline and pair it with Cake Wallet or Monero.com on a phone that is online. The online wallet prepares a transaction, Cupcake signs it, and the two apps pass it back and forth by QR code. Without one of those online wallets, Cupcake cannot send anything on its own.

## Analysis

- **Is it the original?** The app is published on Play by Cake Labs, and its source builds the same app ID, `com.cakewallet.cupcake`. The APKs on the [GitHub release page](https://github.com/cake-tech/cupcake/releases/tag/v1.2.1) are signed by "CN=Vik Sharma, OU=Cake Labs".
- **Is it a wallet?** Cupcake creates the seed and holds the private keys. On a new wallet it makes a 12-word seed on the phone ([`new_wallet.dart`](https://github.com/cake-tech/cupcake/blob/v1.2.1/lib/coins/bitcoin/creation/new_wallet.dart)) and shows it for backup. It does not show balances or broadcast transactions. Like a hardware wallet, it controls the funds, so we review it as a wallet.
- **Bitcoin support.** Bitcoin is turned on by default next to Monero, Litecoin and Zcash ([`list.dart`](https://github.com/cake-tech/cupcake/blob/v1.2.1/lib/coins/list.dart)). It uses BDK and derives BIP-44, BIP-49, BIP-84 and BIP-86 (Taproot) accounts ([`coin.dart`](https://github.com/cake-tech/cupcake/blob/v1.2.1/lib/coins/bitcoin/coin.dart)).
- **Send and receive.** Cupcake shows a QR code with the xpub, which the online wallet scans to make a watch-only copy. That copy shows receive addresses and builds a PSBT. Cupcake scans the PSBT, signs it and shows the signed PSBT as a QR code ([`wallet.dart`](https://github.com/cake-tech/cupcake/blob/v1.2.1/lib/coins/bitcoin/wallet.dart)).
- **Custody.** The keys never leave the phone. The release APK asks for no internet access at all. Its permissions are only camera, vibration and fingerprint, so it cannot send the seed anywhere.
- **Source code.** The source is public under GPL-3.0 at [cake-tech/cupcake](https://github.com/cake-tech/cupcake). Tag [v1.2.1](https://github.com/cake-tech/cupcake/tree/v1.2.1) sets version `1.2.1+14` and is dated 2026-12-16, the day the Play release was updated. The build also pulls code from Cake Wallet and several other public repositories.

Cupcake is self-custodial and its source is public. We can look into reproducibility next. For now it is {% include verdictBadge.html verdict="sourceavailable" type='short' %}.

## iPhone

The iPhone app is published by Cake Technologies, LLC, the same provider, and it is the same wallet, so the same verdict applies to it. The iOS project is in the same repository, under [`ios/`](https://github.com/cake-tech/cupcake/tree/v1.2.1/ios).
