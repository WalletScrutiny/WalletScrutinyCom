---
title: Dok Wallet
date: 2026-12-31
authors:
- danny
website: https://dokwallet.com/
features:
- buyWithCC
- foss
- hd
- multiAccount
- tradeAlts
appCountry: il
redirect_from:
- /android/com.dok.wallet/
- /iphone/com.dok.wallet/
android:
  appId: com.dok.wallet
  users: 5000
  appCountry: il
  released: 2020-09-28
  updated: 2026-10-10
  version: '3.33'
  reviews: 15
  repository: https://github.com/KM-opensource-crypto-wallet/mobile_app
  meta: ok
  verdict: sourceavailable
  developerName: Dok wallet
iphone:
  appId: com.dok.wallet
  idd: 1533065700
  appCountry: il
  released: 2020-10-08
  updated: 2026-10-10
  version: '2.53'
  reviews: 2
  repository: https://github.com/KM-opensource-crypto-wallet/mobile_app
  meta: ok
  verdict: sourceavailable
  developerName: Moreover4u2 Ltd

---

<div class="alertBox"><div>⚠️ <b>Warning (2026-12-31):</b> Older versions of this app could send Bitcoin private keys to the developer's server. The developer says that the server did not store them. We can't check that. If you sent Bitcoin with an older version, update the app first, then move your coins to a new wallet with a new recovery phrase. Don't import the old recovery phrase into another wallet: the keys stay the same. On Android, version 3.46 has the fix. On iPhone, the developer says that 2.63 is the first version with the fix. The web wallet was affected too and now has the fix. Details are under Private keys below.</div></div>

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
- **What we checked.** We read the public code and found the fix in the Android file of version 3.46. The [code of the current versions](https://github.com/KM-opensource-crypto-wallet/mobile_app/releases), built on 2026-12-29, has the fix on Android and iPhone. The code that the web wallet served on 2026-12-31 has the fix. We did not check the iPhone app itself or record network traffic, and we can't check the server or the logs.

KIML Wallet uses the same code: {% include walletLink.html wallet='mobile/com.kimlwallet' verdict='true' %}

**Update 2026-10-30:** Dok Wallet now calls itself open source on its [website](https://dokwallet.com/) and has published the code of both apps under the GPL-3.0 in [KM-opensource-crypto-wallet/mobile_app](https://github.com/KM-opensource-crypto-wallet/mobile_app), which builds the app ID `com.dok.wallet`. The repository was created in April 2025. The verdict changes from {% include verdictBadge.html verdict="nosource" type='short' %} to {% include verdictBadge.html verdict="sourceavailable" type='short' %}. As this wallet turns out to be source-available, we can look into reproducibility next.

## Android

## Update 2024-07-24

We find no evidence that it has changed its policy concerning its source's availability.

## App Description 2023-10-06

> - RESTORE any existing ETH wallet
> - Easily MANAGE all your crypto assets
> - PAY IN CRYPTO simply by scanning a QR-code
> - STORE, RECEIVE, and EXCHANGE a wide variety of cryptocurrencies, such as Bitcoin (BTC), Ethereum (ETH), Bitcoin Cash (BCH), Litecoin (LTD), as well as all other ERC20 tokens.

This app claims to be a non-custodial app that provides users with private keys.

> It is your sole responsibility to keep your 12-word seed phrase in a safe place where you can access it in the future.

## [Terms](https://dokwallet.com/terms.html)

> Moreover4u2 enables You to create one or more digital multi-signature, non-custodial, cryptocurrency wallets for certain supported cryptocurrencies and digital assets (the “Wallet”) that lets You store, send, request and receive supported cryptocurrencies and digital assets. All transactions requested and/or made through the Wallet are irreversible

## Google Play Critical reviews

> [Praveen Panna](https://play.google.com/store/apps/details?id=com.dok.wallet&reviewId=gp%3AAOqpTOFkw6nvFkYV9vsQcoF9sG9bcd9EXYG1S7vZwF34CxBIBuOApFxTZLVL1Q4zMp-HQ7HuEQ7F42CGruq1g0g)<br>
  ★☆☆☆☆ September 7, 2021 <br>
       cant withdraw my assets occurring error please resolve this problem

> [Gregory Johnson](https://play.google.com/store/apps/details?id=com.dok.wallet&reviewId=gp%3AAOqpTOHtnorwBtnmT1hoqjUHdFpEwIMHnGqOJ1vHbYynbiIr1kExzPAu-lvnsEJTTYJeVDm40GOLG9CzolLaAig)<br>
  ★☆☆☆☆ October 20, 2020 <br>
       Can't send Bitcoin out of wallet? App keeps crashing when I try to do so

## Termination Clause 

Section 8 of its Terms and Conditions state that:

> Moreover4u2 may terminate these Terms or suspend Your access to the Services at any time, including, without limitation, in the event of Your alleged or actual misuse of the Services or breach of these Terms.

## App

We downloaded the app and registered. We were then given the choices to "Create a Wallet" or "Import". Choosing "Create a Wallet" displays a 12-word seed phrase. 

We were able to import the wallet using the mnemonics.

Note: When installed on an Android Emulator, its tab name is 'PumaPay' which is the name of another wallet:

{% include walletLink.html wallet='android/com.pumapay.pumawallet' %}

This could hint at the app being a copy of a competitor's product, which would at best be a licensed copy and at worst a fake wallet by hackers too lazy to code their own product.

## Verdict

DokWallet **does not refer to the project as an open-source project** in its website or in any of its documentation. We also [could not find any relevant or related code](https://github.com/search?p=1&q=com.dok.wallet&type=Code) with the appID 'com.dok.wallet' on Github.

{% include featureEvidence.html feature="hd" quote="Most modern Bitcoin wallets, like Dok Wallet, use Hierarchical Deterministic (HD) technology. This means they automatically generate a new receiving address for each incoming transaction." source="Website" %}

{% include featureEvidence.html feature="multiAccount" quote="Can I create multiple wallets on a single device? Certainly, to create an additional wallet, please follow these steps: 1. Navigate to the &quot;Wallets&quot; option located in the menu bar. 2. Click on the plus sign icon. 3. Proceed to create a new wallet using the provided options." source="Website" %}

{% include featureEvidence.html feature="buyWithCC" quote="To purchase cryptocurrencies using a credit card, click the &quot;Buy Crypto&quot; in the main menu or drawer. Select Credit Card , choose your desired asset, enter the amount in EUR or USD , and then click the &quot;Check Best Price&quot; button." source="Website" %}

{% include featureEvidence.html feature="tradeAlts" quote="BUY CRYPTO SWAP CRYPTO" source="Website" %}

{% include featureEvidence.html feature="foss" quote="Dokwallet is a non-custodial, open-source, and secure wallet. Our code is fully transparent and available for review: Mobile App: https://github.com/KM-opensource-crypto-wallet/mobile_app Web App: https://github.com/KM-opensource-crypto-wallet/web_wallet" source="Website" %}

---

## iPhone

The Android analysis above applies to the iPhone app too.

{% include featureEvidence.html feature="hd" quote="Most modern Bitcoin wallets, like Dok Wallet, use Hierarchical Deterministic (HD) technology. This means they automatically generate a new receiving address for each incoming transaction." source="Website" %}

{% include featureEvidence.html feature="multiAccount" quote="Certainly, to create an additional wallet, please follow these steps: 1. Navigate to the &quot;Wallets&quot; option located in the menu bar. 2. Click on the plus sign icon. 3. Proceed to create a new wallet using the provided options." source="Website" %}

{% include featureEvidence.html feature="buyWithCC" quote="To purchase cryptocurrencies using a credit card, click the &quot;Buy Crypto&quot; in the main menu or drawer. Select Credit Card, choose your desired asset, enter the amount in EUR or USD, and then click the &quot;Check Best Price&quot; button." source="Website" %}

{% include featureEvidence.html feature="tradeAlts" quote="Utilize our multi-currency support to STORE, RECEIVE, and EXCHANGE a wide variety of cryptocurrencies, including Bitcoin (BTC), Ethereum (ETH), Binance Smart Chain (BNB), Tron (TRX), as well as all other ERC/BEP/TRC-20 tokens." source="Store" %}

{% include featureEvidence.html feature="foss" quote="Dokwallet is a non-custodial, open-source, and secure wallet. Our code is fully transparent and available for review: Mobile App: https://github.com/KM-opensource-crypto-wallet/mobile_app Web App: https://github.com/KM-opensource-crypto-wallet/web_wallet" source="Website" %}
