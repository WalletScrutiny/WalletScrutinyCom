---
title: NBXplorer
appId: nbxplorer
authors:
- danny
released: 2017-08-22
discontinued: 
updated: 2026-12-16
version: 2.6.27
binaries: https://hub.docker.com/r/nicolasdorier/nbxplorer
provider: BTCPay Server Foundation
providerWebsite: https://foundation.btcpayserver.org/
website: https://btcpayserver.github.io/NBXplorer/
repository: https://github.com/btcpayserver/NBXplorer
bugbounty: 
meta: ok
verdict: sourceavailable
date: 2026-12-30
twitter: BtcpayServer
social: 
features:
- foss

---

**NBXplorer is not a wallet: it is the part of [BTCPay Server](/desktop/btcpayserver/) that makes and keeps the seeds of hot wallets.**

## App Description

NBXplorer calls itself "a minimalist Bitcoin UTXO tracker for HD wallets" ([README](https://github.com/btcpayserver/NBXplorer/blob/v2.6.27/README.md)). It has no screens for the user. Other programs ask it which addresses to use next, which payments came in and which coins a wallet can spend.

Whoever installs BTCPay Server with the official Docker setup gets NBXplorer with it, as a separate Docker image named `nicolasdorier/nbxplorer` ([deployment file](https://github.com/btcpayserver/btcpayserver-docker/blob/master/docker-compose-generator/docker-fragments/nbxplorer.yml)).

## Analysis

We list NBXplorer because the private keys of BTCPay Server's hot wallets depend on it:

- **It makes the seed.** When a merchant creates a wallet in BTCPay Server, NBXplorer generates the seed words and derives the keys ([source](https://github.com/btcpayserver/NBXplorer/blob/v2.6.27/NBXplorer/Controllers/DerivationSchemesController.cs#L230-L266)). If the merchant enters an existing seed instead, BTCPay Server passes it on to NBXplorer.
- **It keeps the seed of a hot wallet.** NBXplorer saves the seed words and the private keys in its PostgreSQL database, without encrypting them itself ([source](https://github.com/btcpayserver/NBXplorer/blob/v2.6.27/NBXplorer/Backend/DbConnectionHelper.cs#L195-L201)). For a watch-only wallet, BTCPay Server asks it not to save them ([source](https://github.com/btcpayserver/btcpayserver/blob/v2.5.1/BTCPayServer/Plugins/Wallets/Controllers/UIStoreOnChainWalletsController.cs#L275-L294)).
- **It hands the key back.** To spend from a hot wallet, BTCPay Server reads the private key from NBXplorer and signs the transaction itself ([source](https://github.com/btcpayserver/btcpayserver/blob/v2.5.1/BTCPayServer/Plugins/Wallets/HotwalletSafe.cs#L41-L44)).

A manipulated NBXplorer image could therefore make weak seeds or leak the keys, even if BTCPay Server itself is clean. A wallet that is connected by its public keys only, for example from a hardware wallet, never gives NBXplorer a private key.

The code is on [GitHub](https://github.com/btcpayserver/NBXplorer) under the MIT license, and releases ship as Docker images. That makes NBXplorer {% include verdictBadge.html verdict="sourceavailable" type='short' %}. We have not tested yet whether the image can be rebuilt from this code.

A result on this page will only be about the image `nicolasdorier/nbxplorer` for x86_64 Linux. It will say nothing about BTCPay Server, which has its own page, nor about the PostgreSQL database that stores the seeds.

{% include featureEvidence.html feature="foss" quote="NBXplorer is licensed under the MIT License." source="[GitHub README](https://github.com/btcpayserver/NBXplorer/blob/v2.6.27/README.md#license)" comment="MIT is an OSI-approved license." %}
