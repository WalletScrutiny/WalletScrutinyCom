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

Get the board ending in -C, the RP2350-Touch-LCD-2-C: it comes with the camera.
The version without the -C has no camera, and Goldfish needs one to scan QR codes.

## Can the private keys be created offline?

Yes. A new seed is made on the device, but only from what you enter: dice rolls,
coin flips or drawn words. There is no random number generator in the firmware.

An existing seed can be loaded by scanning a SeedQR or the written words with the
camera, or by typing the words.

## Are the private keys shared?

No. They are not shared with the wallet app for signing: it gets only QR codes
of transactions and public keys, and the firmware has no Wi-Fi, no Bluetooth and
no USB stack.

A seed leaves the device only if you choose to export it. "Back up as QR" shows
the loaded seed as a SeedQR to copy onto paper, and "Child seed" can export a
BIP-85 child seed to another wallet as words or a SeedQR.

## Does the device display the receive address for confirmation?

Yes, under "Verify address".

## Does the interface have a display screen and buttons which allows the user to confirm transaction details?

It has a 2" touch screen, and every PSBT is reviewed on it before signing.

## Code and Reproducibility

This is a DIY project: you flash the firmware yourself, from Alby's release or
from your own build. The firmware is MIT-licensed. Alby states the build is
reproducible and publishes a SHA-256 and a build attestation with each release.
We have not verified this yet. There has been no paid security audit, and Alby
says there won't be one. The device has no secure boot and accepts any
firmware, so checking the file before flashing is up to you.
