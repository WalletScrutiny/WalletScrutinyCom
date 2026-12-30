---
title: BTCPay Server
appId: btcpayserver
authors:
- danny
released: 2017-09-29
discontinued: 
updated: 2026-12-17
version: 2.5.1
binaries: https://hub.docker.com/r/btcpayserver/btcpayserver
provider: BTCPay Server Foundation
providerWebsite: https://foundation.btcpayserver.org/
website: https://btcpayserver.org/
repository: https://github.com/btcpayserver/btcpayserver
bugbounty: 
meta: ok
verdict: sourceavailable
date: 2026-12-29
twitter: BtcpayServer
social: 
builds:
- arch: x86_64-linux
features:
- foss
- ln
- ownFullNode
- TOR

---

**⚠️ Warning:** On 2026-11-01, BTCPay Server received reports of bitcoin and litecoin stolen from hot wallets on servers that merchants run with its software. The attacks targeted version 2.4.1 or earlier, and used a flaw that version 2.4.2 had fixed on 2026-08-07. If your server still ran 2.4.1 or earlier when the warning went out on 2026-11-01, BTCPay strongly recommends moving to a fresh server with a new wallet, even if you noticed no theft or have updated since. Updating alone does not remove access an attacker may already have. ([BTCPay Server's report](https://blog.btcpayserver.org/btcpay-server-security-incident-2-4-1-and-earlier/))

BTCPay saw no impact from these attacks on servers that already ran 2.4.2 or later at that time. Wallets whose spending keys are kept off the server were not affected. BTCPay's report does not say when the attacks began, gives no total of the losses, and does not say that the investigation is closed. In August 2026, attackers had already used a flaw fixed in 2.4.2 to take LND credentials and drain the Lightning nodes of BTCPay merchants. ([CoinDesk](https://www.coindesk.com/tech/2026/08/08/another-bitcoin-infrastructure-exploit-hits-this-time-draining-merchant-lightning-nodes))

## App Description

BTCPay Server is a self-hosted payment processor that merchants run on their own server, usually through the official Docker deployment, which also installs Bitcoin Core, Tor and optionally a Lightning node. It creates invoices, shows the checkout page to customers and tracks incoming payments. Payments go straight to the merchant's wallet; BTCPay "does not hold funds as a payment intermediary" ([user guide](https://github.com/btcpayserver/btcpayserver/blob/master/docs/users/README.md#overview)).

Each store gets its own wallet, set up in one of three ways ([user guide](https://github.com/btcpayserver/btcpayserver/blob/master/docs/users/README.md#set-up-a-wallet)):

- **Connect an existing wallet** by importing its public keys, for example from a hardware wallet. The private keys never reach the server.
- **Create a new watch-only wallet.** The server generates a seed, shows it once and erases the private key. Spending needs the seed or an external signer.
- **Create a new hot wallet.** The private key stays on the server, and the merchant can send coins from the BTCPay interface. BTCPay itself warns that this "exposes funds if either the account or server is compromised".

## Analysis

BTCPay Server receives and sends bitcoin, so it is a wallet. With a hot wallet, the seed and the spending happen on the server. With the other two setups, BTCPay is the receiving and watching half of a wallet whose keys live elsewhere.

On a server the merchant runs, nobody but the merchant holds the keys. Many merchants instead use a store on somebody else's instance: one BTCPay server can host many users and stores, and hosting providers sell exactly that. There, the operator controls the software. They can spend from any hot wallet, make the checkout show their own addresses so payments land with them even when the store is watch-only, and they run the Lightning node that receives the store's Lightning payments. Treat a store on a hosted instance as custodial, whatever verdict this page gives. The verdict, and any reproducibility result we add later, only protects you on an installation you run on your own hardware.

The code is on [GitHub](https://github.com/btcpayserver/btcpayserver) under the MIT license, and releases ship as Docker images. That makes BTCPay Server {% include verdictBadge.html verdict="sourceavailable" type='short' %}, and we can look into reproducibility next. A reproducible build would not have stopped the attacks above: they abused flaws in the published code, not tampered binaries.

### What a test of BTCPay Server does not cover

**The seed of a hot wallet is made and stored by another program, NBXplorer, and our test of BTCPay Server does not cover it.** NBXplorer has [its own page](/desktop/nbxplorer/). The official setup runs NBXplorer next to BTCPay Server, from its own Docker image. When a merchant creates a hot wallet, BTCPay Server asks NBXplorer for it. NBXplorer generates the seed and saves it together with the private keys ([NBXplorer source](https://github.com/btcpayserver/NBXplorer/blob/v2.6.27/NBXplorer/Controllers/DerivationSchemesController.cs#L230-L266)). To spend, BTCPay Server reads the key back from NBXplorer ([BTCPay Server source](https://github.com/btcpayserver/btcpayserver/blob/v2.5.1/BTCPayServer/Plugins/Wallets/HotwalletSafe.cs#L41-L44)).

Any reproducibility result on this page is only about the image `btcpayserver/btcpayserver` for x86_64 Linux. It says nothing about the program that holds the hot wallet seed, nor about Bitcoin Core, the Lightning node or plugins.

{% include featureEvidence.html feature="foss" quote="BTCPay Server is available under the MIT License." source="[GitHub README](https://github.com/btcpayserver/btcpayserver/blob/master/README.md)" comment="MIT is an OSI-approved license." %}

{% include featureEvidence.html feature="ln" quote="Lightning is a separate payment method with different liquidity and backup requirements." source="[User guide](https://github.com/btcpayserver/btcpayserver/blob/master/docs/users/README.md#set-up-a-wallet)" comment="Lightning payments are a built-in payment method next to on-chain." %}

{% include featureEvidence.html feature="ownFullNode" quote="The standard Bitcoin deployment includes: BTCPay Server, PostgreSQL, NBXplorer, Bitcoin Core" source="[btcpayserver-docker README](https://github.com/btcpayserver/btcpayserver-docker/blob/master/README.md)" comment="The official deployment runs its own Bitcoin Core node." %}

{% include featureEvidence.html feature="TOR" quote="Tor hidden services and selected Tor connectivity" source="[btcpayserver-docker README](https://github.com/btcpayserver/btcpayserver-docker/blob/master/README.md)" comment="The official deployment includes Tor." %}
