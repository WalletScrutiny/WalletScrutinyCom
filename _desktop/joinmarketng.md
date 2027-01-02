---
title: JoinMarket NG (JAM-NG)
appId: joinmarketng
authors:
- danny
released: 2026-03-29
discontinued: 
updated: 2026-12-17
version: 0.45.0
binaries: https://github.com/joinmarket-ng/joinmarket-ng/releases
provider: JoinMarket NG
providerWebsite: https://github.com/joinmarket-ng
website: https://joinmarket-ng.github.io/joinmarket-ng/
repository: https://github.com/joinmarket-ng/joinmarket-ng
bugbounty: 
meta: fewusers
verdict: sourceavailable
date: 2027-01-02
twitter: 
social: 
builds: 
features:

---

**⚠️ This desktop program is experimental.** The developers call it an "experimental Flatpak package" that is "intended for testing the integration" ([documentation](https://github.com/joinmarket-ng/joinmarket-ng/blob/0.45.0/docs/flatpak.md)). For normal use they recommend the command line version. They also write: "start with an amount you are prepared to risk" ([getting started](https://github.com/joinmarket-ng/joinmarket-ng/blob/0.45.0/docs/getting-started.md#3-get-a-deposit-address)).

## App Description

JoinMarket NG is a Bitcoin wallet for CoinJoin. In a CoinJoin, several people put their coins into one transaction, so that others can't easily see who owns which coins afterwards. You can pay others to join your transaction, or offer your own coins and earn fees.

It is a new program, separate from the original JoinMarket, but both can take part in the same CoinJoins. The code has been public since 2025-11-15.

This page is about the **Linux desktop program**, a Flatpak file named `org.joinmarketng.JamNG`. It puts the wallet, the JAM screens, Tor and a small Bitcoin client into one package. There are no desktop programs for Windows or macOS among the releases.

## Analysis

- **Custody.** The program [creates the recovery phrase on your computer](https://github.com/joinmarket-ng/joinmarket-ng/blob/0.45.0/jmwalletd/src/jmwalletd/wallet_ops.py#L146-L152), from the [system's secure random generator](https://github.com/joinmarket-ng/joinmarket-ng/blob/0.45.0/jmwallet/src/jmwallet/mnemonic.py#L16-L28). We found no code that sends it to others, so the wallet is self-custodial. During a CoinJoin, [your own program signs for your coins](https://github.com/joinmarket-ng/joinmarket-ng/blob/0.45.0/docs/faq.md#does-joinmarket-ever-take-custody-of-my-bitcoin).
- **Bitcoin support.** The program [makes receiving addresses](https://github.com/joinmarket-ng/joinmarket-ng/blob/0.45.0/jmwalletd/src/jmwalletd/routers/wallet_data.py#L302-L323). It also [signs](https://github.com/joinmarket-ng/joinmarket-ng/blob/0.45.0/jmwallet/src/jmwallet/wallet/spend.py#L682-L740) and [sends normal payments](https://github.com/joinmarket-ng/joinmarket-ng/blob/0.45.0/jmwallet/src/jmwallet/wallet/spend.py#L1034) without a CoinJoin. We read the code but did not make a transaction.
- **Source code.** The code is public on [GitHub](https://github.com/joinmarket-ng/joinmarket-ng/tree/0.45.0) under the MIT license. The [build file](https://github.com/joinmarket-ng/joinmarket-ng/blob/0.45.0/flatpak/org.joinmarketng.JamNG.yml) names the exact version of JAM and Tor. The Bitcoin client is [downloaded ready-made](https://github.com/joinmarket-ng/joinmarket-ng/blob/0.45.0/flatpak/org.joinmarketng.JamNG.yml#L130-L137) from its own public project.
- **Few users.** This is our own estimate, because there is no Google Play count for a desktop program. The Flatpak file of version 0.45.0 was downloaded about 10 times from GitHub by 2027-01-02. The command line version is not in this number.

The developers say that their Docker rebuild "does not verify" what is inside the Flatpak file ([documentation](https://github.com/joinmarket-ng/joinmarket-ng/blob/0.45.0/docs/flatpak.md)). We have not tried to rebuild it ourselves yet, so the program is {% include verdictBadge.html verdict="sourceavailable" type='short' %} for now.
