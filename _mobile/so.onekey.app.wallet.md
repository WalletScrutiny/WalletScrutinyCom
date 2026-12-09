---
title: 'OneKey: Bitcoin & Stocks'
date: 2026-12-09
authors:
- danny
website: https://onekey.so
twitter: OneKeyHQ
social:
- https://discord.com/invite/nwUJaTzjzv#deadLink
features:
- companion
- airGapped
- batching
- buyWithCC
- camera
- customNode
- fingerprint
- secEl
- tradeAlts
redirect_from:
- /android/so.onekey.app.wallet/
- /iphone/so.onekey.wallet/
android:
  appId: so.onekey.app.wallet
  users: 100000
  appCountry: us
  released: 2022-04-27
  updated: 2026-10-10
  version: 6.6.1
  reviews: 100
  meta: ok
  verdict: obfuscated
  developerName: ONEKEY LIMITED
  repository: https://github.com/OneKeyHQ/app-monorepo
iphone:
  appId: so.onekey.wallet
  idd: '1609559473'
  appCountry: us
  released: 2022-04-27
  updated: 2026-10-10
  version: 6.6.1
  reviews: 680
  meta: ok
  verdict: sourceavailable
  developerName: ONEKEY LIMITED
  repository: https://github.com/OneKeyHQ/app-monorepo

---

## Verdict Change 2026-12-09

The Android app's verdict changes from **source available** to **obfuscated**.

Starting with version 6.8.0, OneKey compiles its Android release with code
shrinking and obfuscation (R8) turned on. Most of the app's Java and Kotlin
code now ships under meaningless names, which makes the binary much harder to
audit. We accept obfuscation only from apps whose build we can reproduce, and
this app's build is not reproducible.

**Evidence:**

- In the source, `apps/mobile/android/app/build.gradle` at tag `v6.8.0` now
  defaults `android.enableProguardInReleaseBuilds` to `true` (line 157). At
  `v6.6.4` the default was `false`.
- The new `proguard-rules.pro` says: "build.gradle enables shrinking,
  obfuscation, and optimization".
- In the 6.8.0 Google Play `base.apk` (SHA-256
  `db6520a60ebc6df7387ef160a0de53cea8bbcac49fab8070809fa8ab544c5e37`),
  11,963 of 18,938 classes have no package and names like `Lzza;` or `La01;`.
- In the 6.6.4 GitHub release APK, 14 of 63,741 classes looked like that.
- OneKey's own `so.onekey` classes: 80 kept their names in 6.6.4, only 17 in
  6.8.0.
- The build is not reproducible: our 6.6.4 verification
  (`3bcbb17bf009b541b9346e91213268ed85d1a67bbab0bd4aee5a5226fe6e6a0e`) is
  **not reproducible**, because `lib/arm64-v8a/libkeys.so` is built from a
  private secret only OneKey's CI has.
- 6.8.0 still ships `libkeys.so`, and the upstream `release-android.yml` at
  `v6.8.0` still has its "Setup keys secret" step.

The wallet logic itself lives in the JavaScript (Hermes) bundle, which is not
obfuscated beyond normal minification. The obfuscation affects the Android code
around it.

The iPhone verdict is unchanged.

## Previous Review 2026-10-30

## Android

{% include featureEvidence.html feature="companion" source="Review" quote="None of these three products can be used without our APP." %}

## Updated Analysis 2025-07-21

**Key Finding:**  
As of version 5.10.0, the OneKey Android app allows users to create a new wallet and access all wallet functions without connecting a hardware device. This was confirmed by video testing ([see demonstration](https://x.com/dannybuntu/status/1947142524147249221)), where a seed phrase was generated and wallet operations were performed with no hardware present.

**Implications:**  
- The app is no longer solely a hardware companion; it is now a fully functional non-custodial wallet.
- The previous verdict of `nowallet` is outdated and has been updated to reflect the app's current capabilities.

**Evidence:**  
- Video demonstration (see link above).
- Seed phrases were generated and provided during the test.
- We were able to access BTC send/receive functions.

## Possible Build Specifications

After analyzing the repository we find:

**Tech Stack Summary:**
- React Native (JavaScript/TypeScript)
- Yarn Workspaces (monorepo management)
- Gradle (Android build system)
- Node.js (>=20 required)
- Java JDK (>=11 required)
- Expo SDK (for development)
- Android SDK & Android Studio (for building/running)

This app is now **source available** and **for verification**.

## App Description from Google Play 

> All new designed and open source project of OneKey Wallet.

> MULTI-CHAIN SUPPORT
>
> Solana, Aptos, Near, STC, BTC, DOGE, LTC, Tron, EVM Chains (BSC, ETH, Arbitrum, Avalanche, Optimism, Polygon, CELO, CRO, FTM, HECO, OEC, xDai, and customized EVM Network).

## Analysis 

- The app claims to be Open Source and has provided the repository
- That app claims to support BTC sending and receiving 
- There is a presumption that it is non-custodial because of the reliance on the hardware wallets for the storage of private keys. Such as:

> BACK UP WITH ONEKEY LITE
> 
> Back up and restore your wallet without typing a word.

We tried installing the app on several of our devices: 

- On a Samsung phone with Android 12 
- On BlueStacks 5 Nougat 32-bit
- On BlueStacks 5 Pie 64-bit 
- APKCombo on BlueStacks5 Pie 64-bit
- Android Studio Emulator Pixel 5 API 29 Android 10 

And all failed. 

As [@loatheb1](https://gitlab.com/loatheb1) has explained on [GitLab](https://gitlab.com/walletscrutiny/walletScrutinyCom/-/issues/469): 

> "None of these three products can be used without our APP. We all need our APP to send data, process the received information inside the hardware, and then return it. This ensures that the private key in our hardware must be is safe." 

As a **companion app** to OneKey's hardware wallets, the app does not function as a wallet itself.

---

## iPhone

## Update 2025-07-21

The Android App's verdict is now **source available** and is **for verification**. 

The iPhone app remains non-verifiable because all apps distributed through the Apple App Store are re-signed and encrypted by Apple before delivery to users. This process alters the original binary, making it impossible to directly compare the published app with a version built from source code. As a result, researchers and users cannot independently verify that the code released by developers matches the app actually installed on iOS devices.

The Android analysis above applies to the iPhone app too.

{% include featureEvidence.html feature="fingerprint" quote="Multiple protection layers: App password, biometrics, and hardware wallet integration" source="Store" %}

{% include featureEvidence.html feature="secEl" quote="Our hardware wallets use EAL6+ secure elements, supporting offline signing, Bluetooth, or QR code communication for real air-gapping." source="Store" %}

{% include featureEvidence.html feature="tradeAlts" quote="OneKey Swap aggregates liquidity across multiple chains and DEXs to find the best rates and lowest slippage." source="Store" %}

{% include featureEvidence.html feature="buyWithCC" quote="The system automatically compares quotes from multiple trusted providers to get you the best price." source="Store" %}

{% include featureEvidence.html feature="airGapped" quote="Our hardware wallets use EAL6+ secure elements, supporting offline signing, Bluetooth, or QR code communication for real air-gapping." source="Store" %}

{% include featureEvidence.html feature="camera" quote="supporting offline signing, Bluetooth, or QR code communication for real air-gapping." source="Store" %}

{% include featureEvidence.html feature="customNode" quote="Custom RPC networks, batch address import, instant balance preview." source="Store" %}

{% include featureEvidence.html feature="companion" quote="qr-wallet-sdk/ # QR-code hardware wallet SDK" source="GitHub README" %}

{% include featureEvidence.html feature="batching" quote="batch address import, instant balance preview." source="Store" %}
