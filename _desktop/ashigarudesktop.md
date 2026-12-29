---
title: Ashigaru Desktop (unofficial)
appId: ashigarudesktop
authors:
- danny
released: 2025-07-02
discontinued: 
updated: 2026-12-27
version: 2.1.1
binaries: https://github.com/linkinparkrulz/ashigaru-desktop/releases
provider: linkinparkrulz (not the Ashigaru Open Source Project)
providerWebsite: https://github.com/linkinparkrulz
website: https://github.com/linkinparkrulz/ashigaru-desktop
repository: https://github.com/linkinparkrulz/ashigaru-desktop
bugbounty: 
meta: ok
verdict: sourceavailable
date: 2026-12-28
twitter: 
social: 
builds:
- arch: x86_64-linux-gnu
  types:
    appimage:
    - Ashigaru-*-x86_64.AppImage
features:
- foss
- mix
- TOR

---

<div class="alertBox"><div>⚠️ This app is <b>not</b> made by the Ashigaru Open Source Project. It is an unofficial app published on GitHub by <code>linkinparkrulz</code>. The project's published <a href="https://ashigaru.rs/proof-of-ownership/">Proof of Ownership</a> lists its websites, services and Tor code repositories; this GitHub repository is not listed. The official desktop app is <a href="/desktop/ashigaruterminal/">Ashigaru Terminal</a>.</div></div>

<div class="alertBox"><div>⚠️ <b>If you use swaps, update to version 2.1.1.</b> In versions 2.0.0, 2.0.1 and 2.1.0 a swap can miss its refund, and the bitcoin in it can be lost. If a swap is stuck now, act soon: the refund has a deadline. The <a href="https://github.com/linkinparkrulz/ashigaru-desktop/releases/tag/v2.1.1">2.1.1 release notes</a> say what to do.</div></div>

## App Description

Ashigaru Desktop is a self-custodial Bitcoin wallet with a graphical interface, built around Whirlpool coinjoin. Its README calls it "the graphical companion to Ashigaru Terminal and Ashigaru Mobile: receive here, mix through Premix and Postmix, and spend from mobile."

Like Ashigaru Terminal, it is a fork of Sparrow Wallet v1.8.4. It receives and mixes coins and offers "Mix To" to send mixed outputs to another wallet; its README says ordinary spending happens on mobile.

Since version 2.0.0 it can also swap bitcoin to Monero, using the eigenwallet swap engine over Tor. Swaps are off by default.

The installers and the app itself are named just "Ashigaru" (for example `Ashigaru-2.1.1.exe`), so it is easy to mistake for an official release.

## Analysis

Version 2.1.1 was released on 2026-12-27 on GitHub for:

- Linux: `.AppImage` (x86_64 and 64-bit ARM)
- macOS: `.dmg` for Intel and for Apple M-series
- Windows: `.exe`

The source is public under GPLv3, and tag `v2.1.1` points to commit `7d6a038840be`. Its license note still says changes are made "under this Ashigaru Open Source Project code repository", text copied from the official README.

In the v2.1.1 source, the Whirlpool coordinator addresses are the same as in the official Ashigaru Terminal v1.0.0. The PayNym server matches the one on the project's Proof of Ownership.

The release checksums are signed with a Bitcoin message signature tied to the fork's BIP47 payment code, separate from the project's PGP release key (`445F 8079 96F7 0586 B715 C7B8 A138 06B1 FA2A 676B`). We checked the signature of v2.1.1: it is valid for the address `1K8CDoBYWBuaeAhejLAk5hiACAgbbPnDCJ`, which the release notes name as the signer.

We built the Linux x86_64 AppImages of versions **2.1.0** and **2.1.1** from their source. Both are **not reproducible** (see "Build Verifications" above), but the differences are small: the times when the files were packed, and one license text. We [reported both causes](https://github.com/linkinparkrulz/ashigaru-desktop/issues/87) to the developer. In our 2.1.1 build, some file permissions differ too, because of a folder setting on our build server. In both versions, the swap engine we built is identical to the official one. We have not built the files for Windows, macOS and ARM.

{% include featureEvidence.html feature="foss" quote="Ashigaru Desktop is released under the Free and Open Source license GNU GPLv3" source="[README](https://github.com/linkinparkrulz/ashigaru-desktop)" %}

{% include featureEvidence.html feature="mix" quote="A privacy-first Bitcoin wallet for the desktop, built around Whirlpool coinjoin." source="[README](https://github.com/linkinparkrulz/ashigaru-desktop)" %}

{% include featureEvidence.html feature="TOR" quote="Built-in Tor." source="[README](https://github.com/linkinparkrulz/ashigaru-desktop)" %}

This app is **source available**: the GPLv3 source is published and tagged for the current release. Our build results above are only for the Linux x86_64 AppImage.
