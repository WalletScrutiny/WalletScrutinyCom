---
title: 'Vexo Wallet: USDT, BTC & TRON'
date: 2026-12-09
authors:
- leo
website: https://vexowallet.com
android:
  appId: com.vexowallet.app
  users: 10
  appCountry: us
  released: Nov 2, 2026
  updated: 2026-12-08
  version: 1.3.5
  meta: fewusers
  verdict: nosource
  developerName: Vexo International LLC

---

**⚠️ Warning:** This app has almost no users. Google Play reports only about 10 installs, five weeks after its release in November 2026. The source code is closed, so we have not analyzed it.

Vexo Wallet is a stablecoin-first multi-chain wallet by Vexo International LLC. The developer [asked us](https://gitlab.com/walletscrutiny/walletScrutinyCom/-/work_items/1035) to list it. Besides Android, the [website](https://vexowallet.com) offers desktop apps for Windows, macOS and Linux and says an iPhone app is coming soon.

## Android

## App Description

The app focuses on USDT and USDC, with gasless transfers on TRON, Solana and EVM networks where the fee is paid in the stablecoin. It also holds Bitcoin, including Spark / Lightning, and about 20 other networks from one recovery phrase.

## Analysis

The Play description says:

> You generate your own recovery phrase, it is stored in your phone's hardware-backed keystore, and it never leaves your device or reaches our servers. We cannot access, move, or recover your funds — only you can.

So the wallet claims to be **self-custodial**.

The developer told us the source code is not public. Their [GitHub account](https://github.com/vexo-wallet) publishes a few helper libraries, such as a payment URI parser and Cardano key derivation, but not the wallet itself. Without the source, nobody can check that the keys really stay on the device. So the app is {% include verdictBadge.html verdict="nosource" type='short' %}.
