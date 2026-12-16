---
title: COINCUBE Desktop
appId: coincube
authors:
- leo
released: 2026-12-10
discontinued: 
updated: 2026-12-15
version: 1.1.2
binaries: https://github.com/coincubetech/coincube-desktop/releases
provider: Coincube Technology LLC
providerWebsite: https://coincube.io
website: https://coincube.tech
repository: https://github.com/coincubetech/coincube-desktop
bugbounty: 
meta: fewusers
verdict: sourceavailable
date: 2026-12-16
twitter: coincube
social:
- https://www.linkedin.com/company/coin_cube/
- https://github.com/coincubetech
builds: 
features:
- multiSig
- spark
- foss

---

## App Description

COINCUBE Desktop is a self-custodial Bitcoin wallet for macOS, Windows and Linux. Its main part is the **Vault**, a multisig wallet with time-locked recovery paths for inheritance: the owner's keys can always spend, and other keys (family, a "safety net" key) can spend only after the coins have sat untouched for a chosen time. ([Source](https://coincube.tech/))

The project says it is "built on a hard fork of" Liana and keeps Liana's BSD 3-Clause license:

{% include walletLink.html wallet='desktop/liana' verdict='true' %}

Like Liana, it has a daemon (`coincubed`) and an iced GUI, and it works with Ledger, BitBox02, Jade, Coldcard and Specter hardware wallets. ([Source](https://github.com/coincubetech/coincube-desktop/blob/master/README.md))

On top of the Liana base it adds:

- A **Spark** wallet for Lightning payments, through the Breez Spark SDK, derived from the same seed as the Vault.
- A built-in **Border Wallet** to rebuild a safety-net key from a memorized pattern on a word grid.
- **Connect**, the provider's closed-source service for accounts, billing, Recovery Kits and collaborative signing with COINCUBE Mobile. The provider says it never sees a private key. ([Source](https://coincube.tech/))

Paid "Estate" plans unlock the hosted and collaborative features. The provider says plans never affect access to funds, and that the time-locks are enforced on-chain. ([Source](https://coincube.tech/))

## Analysis

The source code is public on [GitHub](https://github.com/coincubetech/coincube-desktop). Every release comes with a `SHA256SUMS` file and a PGP signature for it.

This desktop program is **source-available** and **for verification**. We have not tried to reproduce a build yet.

The repository was created on 2026-11-26 and the first non-beta release, v1.1.0, came out on 2026-12-10. Each release so far has only a handful of downloads on GitHub, so for now we list it with **few users**.

The Vault is the part inherited from Liana. The Spark balance is a different matter: payments from it need the Spark operators' signature, as explained in the Spark feature below.

## Mobile

COINCUBE Mobile turns a phone into one signing key of a Vault. It is only in beta, through TestFlight on iOS and closed testing on Google Play, so there is no public app to list yet. ([Source](https://coincube.tech/))

{% include featureEvidence.html feature="multiSig" quote="VAULT - Secure multisig custody with time-locked inheritance paths." source="[GitHub README](https://github.com/coincubetech/coincube-desktop/blob/master/README.md)" %}

{% include featureEvidence.html feature="spark" quote="SPARK WALLET - Lightning-enabled wallet powered by the Breez Spark SDK, alongside the Vault." source="[GitHub README](https://github.com/coincubetech/coincube-desktop/blob/master/README.md)" %}

{% include featureEvidence.html feature="foss" quote="Released under the BSD 3-Clause Licence. See the LICENCE file." source="[GitHub README](https://github.com/coincubetech/coincube-desktop/blob/master/README.md)" %}
