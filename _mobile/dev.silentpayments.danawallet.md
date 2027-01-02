---
title: Dana Wallet
date: 2027-01-02
authors:
- danny
website: https://danawallet.app
android:
  appId: dev.silentpayments.danawallet
  released: 2024-09-11
  updated: 2026-12-02
  version: 0.8.5
  signer: bbbfff2dada93d4bbac1eabb48594623576338931140ebedb1bf91c278c44066
  playStore: false
  alternativeStores:
  - zapstore
  meta: fewusers
  verdict: sourceavailable
  developerName: cygnet3
  repository: https://github.com/cygnet3/dana

---

**⚠️ This wallet is experimental.** The developers write in the [README](https://github.com/cygnet3/dana/blob/v0.8.5/README.md): "Dana wallet is currently still considered 'experimental'. Don't use funds you aren't willing to lose." Their [website](https://danawallet.app) says it is "still under development and at an early stage".

## App Description

Dana is a Bitcoin wallet for Android, built for silent payments. You share one code with everyone, and each payment still goes to a different Bitcoin address. Others can't see from the blockchain that these payments belong together. It is on GitHub, on Zapstore and in the developers' [own F-Droid repository](https://fdroid.danawallet.app/fdroid/repo/), but not on Google Play.

## Analysis

- **Custody.** The app [creates the recovery phrase on the phone](https://github.com/cygnet3/dana/blob/v0.8.5/rust/src/api/wallet/setup.rs#L42-L57) and [keeps it in the phone's secure storage](https://github.com/cygnet3/dana/blob/v0.8.5/lib/repositories/wallet_repository.dart#L63-L65). We found no code that sends it anywhere, so the app is self-custodial.
- **Receiving.** The app receives with a [silent payment code](https://github.com/cygnet3/dana/blob/v0.8.5/rust/src/api/wallet/info.rs#L10-L12), not with a normal Bitcoin address. The sender's wallet must support silent payments too.
- **Sending.** The app can [pay silent payment codes and normal Bitcoin addresses](https://github.com/cygnet3/dana/blob/v0.8.5/rust/src/api/structs/recipient.rs#L40-L46). It [signs on the phone](https://github.com/cygnet3/dana/blob/v0.8.5/rust/src/api/wallet/transaction.rs#L50-L62) and [sends the transaction itself](https://github.com/cygnet3/dana/blob/v0.8.5/rust/src/api/wallet/transaction.rs#L81-L100). We read the code but did not make a transaction.
- **Source code.** The code is public on [GitHub](https://github.com/cygnet3/dana/tree/v0.8.5) under the MIT license.
- **Few users.** This is our own estimate, because there is no Google Play count. Version 0.8.5 was downloaded about 50 times from GitHub by 2027-01-02, and no version more than about 430 times. We have no numbers for Zapstore and the F-Droid repository.

We have not tried to rebuild the app yet, so it is {% include verdictBadge.html verdict="sourceavailable" type='short' %} for now.
