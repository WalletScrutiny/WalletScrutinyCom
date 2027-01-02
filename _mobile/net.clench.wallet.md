---
title: Clench Wallet
date: 2027-01-02
authors:
- danny
website: https://clench.net
android:
  appId: net.clench.wallet
  released: 2026-05-05
  updated: 2026-12-22
  version: 0.3.37
  signer: d161d82d633347948079cb5bbae0560c2f85622a51c69f3b4a0d283eefc853ca
  playStore: false
  alternativeStores:
  - fdroid
  meta: fewusers
  verdict: sourceavailable
  developerName: Clench Wallet
  repository: https://github.com/clenchwallet/clench-wallet

---

**This is a new wallet.** The repository was created on 2026-03-14. Its public history starts on 2026-05-05 with one commit named "Initial public release", so the earlier development is not public. The first APK came out on the same day. The developer doesn't give a personal name. Some hardware wallet connections have not been tested with a real device, says the [README](https://github.com/clenchwallet/clench-wallet/blob/v0.3.37/README.md#hardware-wallet-signing--without-usb-or-bluetooth): those for OneKey Pro, Krux, Specter DIY and TAPSIGNER multisig.

## App Description

Clench is a Bitcoin-only wallet for Android. It makes single-signature, multisig and watch-only wallets, and it works with hardware wallets over QR code, NFC or a file. It is on GitHub and F-Droid, but not on Google Play.

## Analysis

- **Custody.** The app creates the recovery phrase on the phone, [from the system's secure random generator](https://github.com/clenchwallet/clench-wallet/blob/v0.3.37/app/src/main/java/net/clench/wallet/security/WalletMnemonicGenerator.kt#L23-L57). We found no code that sends it anywhere, so the app is self-custodial.
- **Bitcoin support.** The app [makes receiving addresses](https://github.com/clenchwallet/clench-wallet/blob/v0.3.37/app/src/main/java/net/clench/wallet/data/repository/BdkBitcoinRepository.kt#L1564-L1569), [signs on the phone](https://github.com/clenchwallet/clench-wallet/blob/v0.3.37/app/src/main/java/net/clench/wallet/data/repository/BdkBitcoinRepository.kt#L1617-L1620) and [sends the transaction](https://github.com/clenchwallet/clench-wallet/blob/v0.3.37/app/src/main/java/net/clench/wallet/data/repository/BdkBitcoinRepository.kt#L1730) through an Electrum server. We read the code but did not make a transaction.
- **Privacy.** The Electrum server can see which addresses belong to the same wallet, says the [privacy policy](https://github.com/clenchwallet/clench-wallet/blob/v0.3.37/PRIVACY_POLICY.md). You can use your own server.
- **Source code.** The code is public on [GitHub](https://github.com/clenchwallet/clench-wallet/tree/v0.3.37) under the MIT license.
- **Few users.** This is our own estimate, because there is no Google Play count. Version 0.3.37 was downloaded about 50 times from GitHub by 2027-01-02. We have no number for F-Droid.

GitHub and F-Droid offer exactly the same file for version 0.3.37. The developer documents [how to rebuild it](https://github.com/clenchwallet/clench-wallet/blob/v0.3.37/docs/release/reproducible-builds.md). We have not tested this yet, so the app is {% include verdictBadge.html verdict="sourceavailable" type='short' %} for now.
