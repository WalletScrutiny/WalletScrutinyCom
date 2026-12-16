---
title: Alby Goldfish
appId: albygoldfish
authors:
- danny
released: 2026-11-23
discontinued: 
updated: 2026-12-11
version: 0.5.2
binaries: https://github.com/getAlby/goldfish/releases
dimensions: 
weight: 
provider: Alby
providerWebsite: https://getalby.com
website: https://goldfish.getalby.com
shop: 
country: 
price: 20USD
repository: https://github.com/getAlby/goldfish
bugbounty: 
meta: ok
verdict: sourceavailable
date: 2026-12-16
signer: 
twitter: getAlby
social:
- https://www.youtube.com/@getalbycom
builds:
- arch: rp2350
  types:
    firmware:
    - firmware.uf2
features:
- selfBuild
- airGapped
- camera
- foss
- hd
- multiSig
- segwit

---

Goldfish is open-source firmware from Alby that turns an off-the-shelf Waveshare
RP2350-Touch-LCD-2 board (about $20) into a stateless, air-gapped Bitcoin signer.
It talks to wallet apps only through QR codes, and the seed lives in RAM only: it
is gone when the board is unplugged.

## Can the private keys be created offline?

Yes. New seeds are made on the device, or loaded from a photo of the written
words, typed words or a SeedQR.

## Are the private keys shared?

No. They never leave the device, and the board has no Wi-Fi, no Bluetooth and no
USB stack in the firmware.

## Does the device display the receive address for confirmation?

Yes, under "Verify address".

## Does the interface have a display screen and buttons which allows the user to confirm transaction details?

It has a 2" touch screen, and every PSBT is reviewed on it before signing.

## Code and Reproducibility

This is a DIY project: you flash the firmware yourself, from Alby's release or
from your own build. The firmware is MIT-licensed. Alby states the build is
reproducible and publishes a SHA-256 and a build attestation with each release.
We have not verified this yet. The device has no secure boot and accepts any
firmware, so checking the file before flashing is up to you.
