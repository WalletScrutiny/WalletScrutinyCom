---
title: 'Bitriel: digital wallet'
date: 2026-12-31
authors:
- danny
website: https://bitriel.com/
social:
- https://www.linkedin.com/company/selendrachain
redirect_from:
- /android/com.selendra.secure_wallet/
- /iphone/com.selendra.secure.wallet/
android:
  appId: com.selendra.secure_wallet
  users: 10000
  released: 2021-02-22
  updated: 2024-04-29
  version: 1.0.0
  reviews: 4
  meta: obsolete
  verdict: nosource
  developerName: KOOMPI
  repository: https://github.com/bitriel/bitriel-wallet
iphone:
  appId: com.selendra.secure.wallet
  idd: '6499311851'
  appCountry: kh
  released: 2024-04-28
  updated: 2024-04-28
  version: 1.0.0
  reviews: 0
  meta: obsolete
  verdict: nosource
  developerName: KOOMPI CO., LTD.

---

**Update 2026-12-31:** The verdict changes from source available to {% include verdictBadge.html verdict="nosource" type='short' %} for Android and iPhone. Both stores still offer version 1.0.0 from April 2024, and we found no public source code for it:

- The old repository, [bitriel/bitriel-wallet](https://github.com/bitriel/bitriel-wallet), ends in December 2023 with version 9.0.3. It holds a Flutter app, but the Android app 1.0.0 is built with React Native.
- The new repository, [bitriel/bitriel-monorepo](https://github.com/bitriel/bitriel-monorepo), starts in June 2025 with version 1.0.3.

The app was not updated for more than 720 days, so we also mark it as obsolete. This is about the app in the stores: the [v2 branch](https://github.com/bitriel/bitriel-monorepo/tree/v2) of the new repository has newer changes, the latest from December 2025.

**Update 2026-10-30:** The app is back on Google Play as "Bitriel: digital wallet" by KOOMPI, so it is no longer defunct. The repository we reviewed, [bitriel/bitriel-wallet](https://github.com/bitriel/bitriel-wallet), was archived in December 2023. Newer code for the same app ID lives in [bitriel/bitriel-monorepo](https://github.com/bitriel/bitriel-monorepo), which has no license file. The iPhone app, Bitriel by KOOMPI, is the same wallet and the monorepo holds its mobile app code, so we added it to this listing with the same verdict.

**Update 2022-02-26**: This app is not available anymore.

## App Description

> Digital wallet management for cross-chain assets, staking and governance operations, collection and self-owned private key.

### Google Play Critical Reviews

> [Adenu Godspower](https://play.google.com/store/apps/details?id=com.selendra.secure_wallet&reviewId=gp%3AAOqpTOEPf6mSunioeulwLguo3ysu2Lao7g05WS0I-H72TUETkXEcOZQyLeXImbbHkMVRJfh72nUmBjkrt7SszKk)<br>
  ★☆☆☆☆ April 21, 2021 <br>
       Hello BITRIEL, I have downloaded wallet and done all the needful but I am not seen any sel token each I claim. If you guys are not real then don't allow someone waste his/her time and resources referring friends to download your app. I am still waiting for the airdrop but if i didn't get it then I will delete your app and move on.

> [childish forever](https://play.google.com/store/apps/details?id=com.selendra.secure_wallet&reviewId=gp%3AAOqpTOFWCzaksmVnzqozch6fqafOB8F8a0mqSbOvNQdZxJjuViVPVt-fC-oEFvBDSGx6AwZ7WHQDBL3hkaBPot4)<br>
  ★★☆☆☆ May 14, 2021 <br>
       Everytime, I'm trying to get my free token but it always says 👉Failed to connect to Selendra remote node "" What this mean? I do submitted the required info to get the free airdrops,! I will edit my reviews soon.

## The Site

**Experience the Power of DeFi with Bitriel**

- Launch App button - redirects to app.bitriel.com (This site can't be reached)
- Read More button - does not elicit any response from the browser

### [About Us Section](https://bitriel.com/about)

> The Selendra platform is used to build, deploy, and employ decentralized, peer-2-peer applications, as simple as the web and mobile applications we use today.

### [Terms of Use](https://bitriel.com/termofuse)

The company is based in Cambodia.

Bitriel describes the wallet as "Selendra"

> Selendra wallet, the Wallet: an **open source, non-custodial** (meaning the cryptographic keys of the user is stored on user’s own device) wallet software to be used for transactions on the Stellar network.

### External references

The service facilitated an airdrop for their token called SEL and this was [documented on Youtube.](https://www.youtube.com/watch?v=dWmTA_0LHnc)

## The App

Once we downloaded the app, we are presented with the option to create or import a wallet. We were provided with a 12-word seed phrase. We were then asked to provide a username and a pin. 

The dashboard shows at least 5 cryptocurrencies and tokens in this order:

- SEL
- SEL (v2 - BEP-20)
- KGO
- BNB 
- BTC

### The BTC Wallet

There are only two options for the BTC Wallet: Transfer and Recieved (sic)

#### Transfer

Allows the user to transfer assets. The fields for Transfer are: Scan wallet, Fill wallet, Invite friend.

**Fill Wallet**
- Receiver address
- Asset (includes a dropdown menu with options: SEL, DOT, BNB, ETH, SEL (BEP-20), KGO (BEP-20) and BTC
- Amount
- Button for "Request Code"

#### Received

Once clicked it displays a QR code with a Native SegWith Bech32 Address that is prefixed by bc1.

The mnemonic provided upon opening the app seems to be for the entire wallet which supports multiple cryptocurrencies and tokens. It is not exclusive for the Bitcoin wallet.

## Verdict

The bitriel repository seems to have been forked from Selendra which explains why in some cases bitriel is referred to as Selendra. We were only able to find the repository on github by searching as we were not able to find a direct link from the app's homepage. 

### Verification
[We were **not able to verify** this app.](https://github.com/bitriel/bitriel-wallet/issues/26)

An issue has been opened at [https://github.com/bitriel/bitriel-wallet/issues/26](https://github.com/bitriel/bitriel-wallet/issues/26)
