---
title: KIML Wallet
date: 2026-12-31
authors:
- danny
website: https://kimlwallet.com
android:
  appId: com.kimlwallet
  updated: 2026-12-29
  version: 0.0.64
  signer: 7f7b3b42613dbc78b873ee23d9f45d4faee4ec89a972dcb971b3187d5689f2b0
  playStore: false
  repository: https://github.com/KM-opensource-crypto-wallet/mobile_app
  meta: fewusers
  verdict: sourceavailable
  developerName: KIML View Ltd
iphone:
  appId: com.kimlwallet
  idd: 6746929530
  released: 2025-08-01
  updated: 2026-12-29
  version: 0.0.46
  repository: https://github.com/KM-opensource-crypto-wallet/mobile_app
  meta: ok
  verdict: sourceavailable
  developerName: KIML View LTD

---

<div class="alertBox"><div>⚠️ <b>Warning (2026-12-31):</b> Older versions of this app could send Bitcoin private keys to the developer's server. The developer says that the server did not store them. We can't check that. If you sent Bitcoin with an older version, update the app first, then move your coins to a new wallet with a new recovery phrase. Don't import the old recovery phrase into another wallet: the keys stay the same. On Android, version 0.0.63 has the fix. On iPhone, the developer says that 0.0.43 and later versions have the fix. In the App Store, the first of these was 0.0.44. The web wallet was affected too and now has the fix. Details are under Private keys below.</div></div>

## App Description

KIML Wallet is a wallet for Bitcoin and many other coins, from KIML View Ltd in the British Virgin Islands. It is built from the same code as {% include walletLink.html wallet='android/com.dok.wallet' verdict='true' %}.

The website says the Android app is on Google Play, but the linked page did not exist on 2026-12-28. The website also offers the APK as a download.

## Private keys

We read the public code that Dok Wallet and KIML Wallet share. The dates below are dates of the code, not of app releases.

- **What was sent.** To send Bitcoin, calculate the fee or show the coin selection, the app asked the developer's server about the user's addresses. [These requests](https://github.com/KM-opensource-crypto-wallet/blockchains/blob/39548b91711f77d81048e455ab6106319928bf2b/service/dokApi.js#L335-L361) could contain the private keys of those addresses. The recovery phrase was not sent.
- **From 2025-04-25,** the first public code: only for wallets with a single stored Bitcoin address, for example one imported from a private key.
- **From [2026-03-25](https://github.com/KM-opensource-crypto-wallet/mobile_app/commit/9dfda52b44d4520d4573cb3a860d531f64dcda83):** also for wallets with many addresses, made from a recovery phrase.
- **From [2026-08-22](https://github.com/KM-opensource-crypto-wallet/blockchains/commit/bf1a452892dacdaa218e6fe7ea406529700209ee):** only when the app could not get the data from Electrum servers.
- **On [2026-12-13](https://github.com/KM-opensource-crypto-wallet/blockchains/commit/e1d266018eb2d3aad02e3f8db7774ec1390f6dfc)** the developer removed the keys from these requests. The [changelog](https://github.com/KM-opensource-crypto-wallet/mobile_app/blob/9523d449e9bc652e377d91d2f4cf6d55f69a3ceb/CHANGELOG.md#L29) mentions it.
- **More than single addresses.** Wallets made from a recovery phrase before 2026-03-25 had also sent their [extended public key](https://github.com/KM-opensource-crypto-wallet/blockchains/blob/39548b91711f77d81048e455ab6106319928bf2b/cryptoChain/chains/BitcoinChain.js#L118-L121) to the same server. With that key and the private key of one address, all Bitcoin private keys of the same address type can be calculated.
- **Web wallet.** It uses the same code. The developer fixed it on [2026-12-15](https://github.com/KM-opensource-crypto-wallet/web_wallet/commit/c6cde6eedb65610356eb2f2981927e3e8046d237).
- **Logs.** Until [2026-09-09](https://github.com/KM-opensource-crypto-wallet/mobile_app/commit/3c8166b7374d0b8a294caad47beb5d8af98b0503) the app sent its logs to Bugfender, a log service. If one of these requests failed, the log entry could contain the keys. The web wallet did the same from 2026-07-07 to 2026-09-09.
- **What the developer says.** They confirmed our description and called it their mistake. They say that the server did not store or log the keys, and did not pass them on to Blockchair, a block explorer service. They found no keys in the logs they checked, but Bugfender kept logs for only one day, and they have closed their Bugfender apps. They know of no lost funds and plan no separate notice to users.
- **What we checked.** We read the public code and found the fix in the Android files of versions 0.0.63 and 0.0.64. The [code of the current versions](https://github.com/KM-opensource-crypto-wallet/mobile_app/releases), built on 2026-12-29, has the fix on Android and iPhone. The code that the web wallet served on 2026-12-31 has the fix. We did not check the iPhone app itself or record network traffic, and we can't check the server or the logs.

## Analysis

- **Custody.** The app creates the recovery phrase on the phone, on [Android](https://github.com/KM-opensource-crypto-wallet/mobile_app/blob/9523d449e9bc652e377d91d2f4cf6d55f69a3ceb/android/app/src/main/java/com/coinswallet/NativeKeygenModule.java#L85-L90) and on [iPhone](https://github.com/KM-opensource-crypto-wallet/mobile_app/blob/9523d449e9bc652e377d91d2f4cf6d55f69a3ceb/ios/CustomMethods.swift#L105-L111). In the current code we found no place that sends it to the developer. A backup to the user's own Google Drive is optional and [encrypted with a backup password](https://github.com/KM-opensource-crypto-wallet/mobile_app/blob/9523d449e9bc652e377d91d2f4cf6d55f69a3ceb/src/utils/googleDriveBackup.js#L376).
- **Bitcoin support.** The app receives on-chain Bitcoin and [signs transactions on the phone](https://github.com/KM-opensource-crypto-wallet/blockchains/blob/42274c435c27900ba23af7042b95312a958cda34/cryptoChain/chains/BitcoinChain.js#L1229-L1236). We read the code but did not make a transaction.
- **Address reuse.** The app shows the same Bitcoin address until the user picks another one. Anyone who knows the address can see all payments to it.
- **Source code.** The code is public on [GitHub](https://github.com/KM-opensource-crypto-wallet/mobile_app) under the GPL-3.0 license, with a second repository for the [blockchain code](https://github.com/KM-opensource-crypto-wallet/blockchains). Since 2026-12-29 each release has its own [tag](https://github.com/KM-opensource-crypto-wallet/mobile_app/releases).

We have not tried to rebuild the app yet, so it is {% include verdictBadge.html verdict="sourceavailable" type='short' %} for now.
