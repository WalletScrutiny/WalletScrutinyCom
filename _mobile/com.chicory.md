---
title: Chicory
date: 2027-01-02
authors:
- danny
website: https://github.com/coreyphillips/chicory
android:
  appId: com.chicory
  released: 2026-10-01
  updated: 2027-01-01
  version: 0.7.34
  signer: 280440ee8ed092330a44b644baab0ae5a6590d524b1751779530043985d247fd
  playStore: false
  alternativeStores:
  - zapstore
  meta: fewusers
  verdict: sourceavailable
  developerName: Corey Phillips
  repository: https://github.com/coreyphillips/chicory

---

**This is a very new wallet.** The code has been public since 2026-09-17, and the first APK came out on 2026-10-01.

**⚠️ Your recovery phrase does not bring back Lightning money.** The [README](https://github.com/coreyphillips/chicory/blob/v0.7.34/README.md#how-the-phone-wallet-works) says: "It restores your keys and on-chain funds. Open Lightning channels also need the current data on this phone." A confirmed deposit of 25,000 sats or more [moves into the Lightning channel](https://github.com/coreyphillips/chicory/blob/v0.7.34/README.md#features). If you lose the phone, that money [can be lost for good](https://github.com/coreyphillips/chicory/blob/v0.7.34/docs/RECOVERY.md#if-you-lose-the-phone-or-its-data). Move your funds out before you change phones or delete the app.

## App Description

Chicory is a Bitcoin wallet for Android that uses Lightning first. It shows one balance for Lightning and on-chain money. It is on GitHub and Zapstore, but not on Google Play. The code also has an iPhone version, but the developer offers no download for it.

## Analysis

- **Custody.** The app [creates the recovery phrase on the phone](https://github.com/coreyphillips/beignet-portable-engine/blob/e31fa9aa68325d90efb9819203a90c574c0c8b2c/portable/runtime.ts#L2186). We found no code that sends it anywhere without the user asking for a backup, so the app is self-custodial.
- **Trust in the Lightning node.** The wallet opens its channel with one Lightning node, and the app comes with a default one. That node "is trusted for instant funding", says the [documentation](https://github.com/coreyphillips/chicory/blob/v0.7.34/docs/ARCHITECTURE.md#the-default-primary-node). You can choose another node.
- **Bitcoin support.** The app [makes receiving addresses](https://github.com/coreyphillips/beignet-portable-engine/blob/e31fa9aa68325d90efb9819203a90c574c0c8b2c/portable/runtime.ts#L1820-L1829), [pays Lightning invoices](https://github.com/coreyphillips/beignet-portable-engine/blob/e31fa9aa68325d90efb9819203a90c574c0c8b2c/portable/runtime.ts#L1888-L1900) and [signs on-chain transactions on the phone](https://github.com/coreyphillips/beignet-portable-engine/blob/e31fa9aa68325d90efb9819203a90c574c0c8b2c/src/transaction/index.ts#L586). We read the code but did not make a payment.
- **Pairing with Umbrel.** The app can also control a wallet on your own Umbrel server. The keys then [stay on the Umbrel](https://github.com/coreyphillips/chicory/blob/v0.7.34/README.md#chicory), not on the phone.
- **Old versions.** Versions up to 0.7.24 were [signed with a public test key](https://github.com/coreyphillips/chicory/blob/v0.7.34/README.md#verifying-a-download) "which anyone can sign with". If you have one, follow the developer's [steps for moving](https://github.com/coreyphillips/chicory/blob/v0.7.34/README.md#moving-from-a-test-build) and empty it before you delete it.
- **Source code.** The code is public on GitHub under the MIT license: the [app](https://github.com/coreyphillips/chicory/tree/v0.7.34) and the [wallet engine](https://github.com/coreyphillips/beignet-portable-engine/tree/e31fa9aa68325d90efb9819203a90c574c0c8b2c) it uses.
- **Few users.** This is our own estimate, because there is no Google Play count. All APKs together were downloaded about 150 times from GitHub by 2027-01-02. We have no number for Zapstore.

The developer documents [how to rebuild the released APK](https://github.com/coreyphillips/chicory/blob/v0.7.34/README.md#rebuilding-a-release). We have not tested this yet, so the app is {% include verdictBadge.html verdict="sourceavailable" type='short' %} for now.
