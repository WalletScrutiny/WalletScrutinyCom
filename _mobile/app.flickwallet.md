---
title: Flick Wallet
date: 2026-12-28
authors:
- danny
website: https://flickwallet.app
android:
  appId: app.flickwallet
  released: 2026-12-26
  updated: 2026-12-28
  version: 0.6.30
  signer: 0f7beb1e2b280cbd6be28921c91436197e5e0c8caea8024f66aedd63e943d667
  playStore: false
  meta: fewusers
  verdict: sourceavailable
  developerName: Xianwen Chen
  repository: https://github.com/xianwen/flickwallet

---

## App Description

Flick Wallet is an Android wallet for Bitcoin, Ethereum, Tron and Solana. It is not on Google Play. The developer publishes the signed APK on GitHub and on the project website.

## Analysis

- **Custody.** The app creates the recovery phrase on the phone, [from the system's random generator](https://github.com/xianwen/flickwallet/blob/v0.6.30/rust/core/src/mnemonic.rs#L30-L33), and stores it encrypted. We found no code that sends it anywhere, so the app is self-custodial.
- **Bitcoin support.** The app receives on-chain Bitcoin and [builds and signs transactions on the phone](https://github.com/xianwen/flickwallet/blob/v0.6.30/rust/core/src/btc/tx.rs#L269). We read the code but did not make a transaction.
- **Address reuse.** Each account has [one Bitcoin receive address](https://github.com/xianwen/flickwallet/blob/v0.6.30/rust/core/src/btc/mod.rs#L52-L54), and the app does not make a new one for each payment. Anyone who knows the address can see all payments to it.
- **Source code.** The code is public on [GitHub](https://github.com/xianwen/flickwallet/tree/v0.6.30) under the GPL-3.0 license. The repository starts with a release commit from 2026-12-26, so the earlier development is not public.

The developer documents [how to rebuild the released APK](https://github.com/xianwen/flickwallet/blob/v0.6.30/README.md#reproducible-build). We have not tested this yet, so the app is {% include verdictBadge.html verdict="sourceavailable" type='short' %} for now.
