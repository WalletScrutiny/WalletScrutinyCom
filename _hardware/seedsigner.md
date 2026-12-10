---
title: SeedSigner
appId: seedsigner
bitcoinOrgId: seedsigner
authors:
- danny
- leo
released: 2020-12-20
discontinued: 
updated: 2026-07-08
version: 0.8.7
binaries: https://github.com/SeedSigner/seedsigner/releases
dimensions: 
weight: 
provider: Seed Signer
providerWebsite: 
website: https://seedsigner.com/
shop: https://btc-hardware-solutions.square.site/product/orange_pill_kit/6?cs=true&cst=custom
country: US
price: 93USD
repository: https://github.com/SeedSigner/seedsigner
bugbounty: 
meta: ok
verdict: sourceavailable
date: 2026-12-10
signer: 
twitter: SeedSigner
social:
- https://t.me/joinchat/GHNuc_nhNQjLPWsS
- https://snort.social/p/npub17tyke9lkgxd98ruyeul6wt3pj3s9uxzgp9hxu5tsenjmweue6sqq4y3mgl
builds:
- arch: pi0
  types:
    img:
    - seedsigner_os.*.pi0.img
- arch: pi02w
  types:
    img:
    - seedsigner_os.*.pi02w.img
- arch: pi2
  types:
    img:
    - seedsigner_os.*.pi2.img
- arch: pi4
  types:
    img:
    - seedsigner_os.*.pi4.img
features:
- selfBuild
- airGapped
- camera
- foss
- hd
- multiSig
- segwit

---

**Update 2023-09-14**: Seedsigner
[announced reproducibility](https://twitter.com/SeedSigner/status/1701600348136436134)
with their latest release that they even gave the promising name
**The "It's reproducible forever, Laura" Release**. So we went and had a look
how reproducible it is. After some
[initial hurdles](https://twitter.com/LeoWandersleb/status/1702070495615611148),
we were
[pointed](https://twitter.com/KeithMukai/status/1702094039984595388) to the
[correct build instructions](https://github.com/SeedSigner/seedsigner-os/blob/main/docs/building.md).
That looks easy. Let's see how it goes ... crossing fingers the public wifi in
a café in the Bavarian countryside holds up ...

## Old Analysis

The Seed Signer is a truly Open Source project that lowers the barrier for entry for airgapped multi-signature cryptocurrency hardware wallets. The code is publicly available as are the instructions for assembly. 

It claims to [solve the following problems](https://seedsigner.com/faqs/):

> - Creates a secure, air-gapped environment for private key generation
> - Enforces strict separation between private key storage and protocol software / internet
> - Lowers the barrier cost of multi-sig security (from several hundred to < $50)

## Can the private keys be created offline? 

Yes. The seed signer is airgapped.

## Are the private keys shared? 

No. The companion apps only get signed transactions and no keys.

## Does the device display the receive address for confirmation?

Yes. 

## Does the interface have a display screen and buttons which allows the user to confirm transaction details?

Yes. 

We had a little
[back-and-forth with the provider on Twitter](https://twitter.com/WalletScrutiny/status/1507201398735220736).

{% include featureEvidence.html feature="hd" quote="Calculate the final word (aka checksum) of a 12- or 24-word BIP39 seed phrase" source="GitHub README" %}

{% include featureEvidence.html feature="multiSig" quote="The goal of SeedSigner is to lower the cost and complexity of Bitcoin multi-signature wallet use." source="GitHub README" %}

{% include featureEvidence.html feature="airGapped" quote="SeedSigner offers anyone the opportunity to build a verifiably air-gapped, stateless Bitcoin signing device using inexpensive, publicly available hardware components" source="GitHub README" %}

{% include featureEvidence.html feature="segwit" quote="Native Segwit Multisig XPUB generation" source="GitHub README" %}

{% include featureEvidence.html feature="camera" quote="Sign transactions & transfer XPUB data using animated QR codes" source="GitHub README" %}


{% include featureEvidence.html feature="foss" quote="Starting with v0.7.0, the images distributed via GitHub are reproducible. This means you and others can verify the released images are byte-for-byte the same when built from source." source="GitHub README" %}
{% include featureEvidence.html feature="selfBuild" quote="SeedSigner offers anyone the opportunity to build a verifiably air-gapped, stateless Bitcoin signing device using inexpensive, publicly available hardware components (Raspberry Pi Zero, a display HAT, and a camera module)." source="[GitHub README](https://github.com/SeedSigner/seedsigner)" comment="Hardware is entirely off-the-shelf (Raspberry Pi Zero, Waveshare display, camera module). Full assembly instructions published. No custom PCB required." %}
