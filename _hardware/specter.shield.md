---
title: Specter Shield
appId: specter.shield
authors:
- danny
released: 2020-11-27
discontinued: 
updated: 2026-09-06
version: 1.10.5
binaries: 
dimensions: 
weight: 
provider: Specter Solutions
providerWebsite: https://specter.solutions
website: 
shop: https://specter.solutions/vendors
country: 
price: 350 EUR
repository: https://github.com/cryptoadvance/specter-diy
bugbounty: 
meta: ok
verdict: sourceavailable
date: 2026-10-30
signer: 
twitter: specterwallet
social:
- https://www.linkedin.com/company/specterlabs
builds:
- arch: arm
  types:
    firmware:
    - specter_upgrade_v*.bin
features:
- selfBuild
- airGapped
- camera
- multiSig
- secEl

---

**Update 2026-10-30:** Specter no longer runs its own shop; the old Specter Shield shop page is gone. The [Specter website](https://specter.solutions/hardware) now sends buyers to [third-party vendors](https://specter.solutions/vendors) that sell the Shield preassembled or as parts, and the [firmware](https://github.com/cryptoadvance/specter-diy/releases) is still maintained (v1.10.5, September 2026).

## Product Description 

Specter Solutions was acquired by Swan in 2022. 

> - Open source extension board with QR Code Scanner, Battery and Smart Card Reader. 
> - Extension board for F469-Discovery board by STMicroelectronics
> - It includes a QR scanner, smartcard slot and a battery. All elements are not security-critical - QR scanner only captures images and sends scanned data to the main MCU over dead-simple serial interface, smartcard controller learns nothing about the data transmitted to the secure element as communication with it is encrypted.

This product being a copy of the open hardware and open source {% include walletLink.html wallet='hardware/specterdiy' verdict='true' %}, you can find the source code there.

### [BitcoinMagazine Description by Moritz Wietersheim](https://bitcoinmagazine.com/business/moritz-wietersheim-specter-bitcoin)

> In addition to the basic Specter DIY, an extended version called Specter Shield is a major increase in physical security. This is a custom extension board for the main STM32 Discovery board that the base model is built around. The files necessary to have one produced by a PCB board manufacturer are available on their Github repository. The Shield board has a QR code scanner, a battery and a smart card reader slot. This last feature is really what makes this extension board important. With the extension board and a smart card equipped with a secure element, the wallet can function with the same security model as something like a Coldcard. The key material can be stored on the secure element in a smart card and loaded onto the device during use, but only persistently stored on the smart card. Communication between the MCU and the secure element on the card are encrypted, so the information passed between them is not accessible to the microcontroller handling the smart card interface.

## Analysis 

Although this product can be bought entirely assembled from Specter Solutions website, we still list it as a **do it yourself** project as it is out of stock but can be assembled from off-the-shelf components.

{% include featureEvidence.html feature="airGapped" quote="QR codes are a default way for Specter to communicate with the host. QR codes are pretty convenient and allow the user to be in control of the data transmission - every QR code has a very limited capacity and communication happens unidirectionally. And it's airgapped - you don't need to connect the wallet to the computer at any time." source="GitHub README" %}

{% include featureEvidence.html feature="camera" quote="Open source extension board with QR Code Scanner, Battery and Smart Card Reader." source="Product Description" %}

{% include featureEvidence.html feature="multiSig" quote="Our main focus is multisignature setup with other hardware wallets, but wallet can also work as a single signer." source="GitHub README" %}

{% include featureEvidence.html feature="secEl" quote="With the extension board and a smart card equipped with a secure element, the wallet can function with the same security model as something like a Coldcard. The key material can be stored on the secure element in a smart card and loaded onto the device during use, but only persistently stored on the smart card." source="Product Description" %}
